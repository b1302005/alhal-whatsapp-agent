// Kapso function (Cloudflare Worker) behind the agent's tools: lookup_customer, check_availability, save_booking,
// record_receipt, update_booking, notify_owner. Plus driver_digest, called by the nightly scheduler, never by the agent.
// Sheet: the bot-only spreadsheet (NOT the main AppSheet one).
// Reads Customers, Prices, Workers, Leave, Schedule, Availability, Settings.
// Writes only BotBookings: appends rows and updates a few columns of the sender's own rows. Never deletes anything.
// WhatsApp goes only to DriverWhatsApp and OwnerWhatsApp from Settings. Never to workers.
// Secrets: GOOGLE_SA_JSON (service account key), KAPSO_API_KEY (project API key, for driver/owner messages).

const SHEET_ID = "1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc";
const BOT_PHONE_ID = "1613571115167110"; // production bot number; driver/owner messages go out from it
const TEMPLATES = { driver: { name: "driver_booking", lang: "en" }, owner: { name: "owner_alert", lang: "en" } };
const DRIVER_SENT = "أُرسل للسواق"; // Notes marker so the nightly run never sends a booking twice
const MIN_HOURS = 1;
const MAX_HOURS = 12;
const MAX_WORKERS = 10;
const BUFFER_MIN = 60; // a worker stays busy one hour after each booking ends
const MIN = 60000;
const DAY = 1440; // all times are Dubai wall-clock minutes since epoch
const UPDATABLE = new Set(["Status", "Notes", "PaymentStatus", "PaymentMethod", "ReceiptLink", "PaymentDate"]);
const BOOKING_TABS = ["Customers", "Prices", "Settings", "Workers", "Availability", "Leave", "Schedule", "BotBookings"];

let cachedToken = null; // { token, exp }

async function handler(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  try {
    const input = body.input || {};
    const actions = {
      lookup_customer: () => lookupCustomer(body, env),
      check_availability: () => checkAvailability(input, body, env),
      record_receipt: () => recordReceipt(input, body, env),
      update_booking: () => updateBooking(input, body, env),
      notify_owner: () => ownerAlert(input, body, env),
      driver_digest: () => driverDigest(body, env),
    };
    return json(await (actions[input.action] || (() => saveBooking(input, body, env)))());
  } catch (e) {
    return json({ ok: false, error: "internal_error", detail: String((e && e.message) || e).slice(0, 300) }, 500);
  }
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

// ---------- Google auth (service account JWT -> access token) ----------

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function googleToken(saJson) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;
  if (!saJson) throw new Error("GOOGLE_SA_JSON secret is not set");
  const sa = JSON.parse(saJson);
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${claims}`));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${header}.${claims}.${b64url(sig)}`,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`google_auth_failed: ${data.error || res.status}`);
  cachedToken = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return cachedToken.token;
}

async function sheets(token, path, init = {}) {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`sheets_api_${res.status}: ${(data.error && data.error.message) || ""}`);
  return data;
}

// One request for all tabs: { TabName: rows }
async function readTabs(token, names) {
  const data = await sheets(token, `/values:batchGet?${names.map((n) => `ranges=${encodeURIComponent(n)}`).join("&")}`);
  return Object.fromEntries(names.map((n, i) => [n, ((data.valueRanges || [])[i] || {}).values || []]));
}

// rows -> [{ Header: "value", _row: sheet row number }]
function records(rows) {
  const h = rows[0] || [];
  return rows.slice(1).map((r, i) => ({ ...Object.fromEntries(h.map((k, j) => [k, String(r[j] == null ? "" : r[j]).trim()])), _row: i + 2 }));
}

const settingsOf = (rows) => Object.fromEntries(records(rows).filter((r) => r.Key).map((r) => [r.Key, r.Value]));
const paymentAccounts = (cfg) => Object.fromEntries(Object.entries(cfg).filter(([k]) => k.startsWith("Bank")));

// ---------- Time (Dubai, UTC+4, no DST) ----------

const pad = (n) => String(n).padStart(2, "0");
const nowMin = () => Math.floor((Date.now() + 4 * 3600 * 1000) / MIN);
const dayOf = (min) => Math.floor(min / DAY) * DAY;

function parseDate(s) { // DD/MM/YYYY or YYYY-MM-DD -> minutes at 00:00
  const str = String(s || "").trim();
  let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]) / MIN;
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) / MIN : NaN;
}
function parseTime(s) { // "9:00 am", "12:00 pm", "13:00", "8:00:00" -> minutes after midnight
  const m = String(s || "").trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?$/i);
  if (!m) return NaN;
  let h = +m[1];
  const ap = (m[3] || "").toLowerCase();
  if (ap === "p" && h < 12) h += 12;
  if (ap === "a" && h === 12) h = 0;
  return h * 60 + +m[2];
}
function parseDateTime(s) { // a date alone means the end of that day
  const str = String(s || "").trim();
  const rest = str.replace(/^\S+\s*/, "");
  return parseDate(str) + (rest ? parseTime(rest) : DAY);
}
function fmtDate(min) {
  const d = new Date(min * MIN);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}
function fmtTime(min) { // 1020 -> 5:00 pm
  const t = ((min % DAY) + DAY) % DAY;
  const h = Math.floor(t / 60);
  return `${h % 12 || 12}:${pad(t % 60)} ${h < 12 ? "am" : "pm"}`;
}
const fmtDateTime = (min) => `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(min * MIN).getUTCDay()]} ${fmtDate(min)} ${fmtTime(min)}`;
function dubaiNow() { // DD/MM/YYYY HH:mm
  const n = nowMin();
  return `${fmtDate(n)} ${pad(Math.floor((n % DAY) / 60))}:${pad(n % 60)}`;
}

// ---------- Customers ----------

// Sender phone comes from WhatsApp, never from the model, so a customer can only ever see or change their own records.
function senderPhone(body) {
  const ctx = (body.execution_context && body.execution_context.context) || {};
  const conv = (body.whatsapp_context && body.whatsapp_context.conversation) || {};
  return normPhone(ctx.phone_number || conv.phone_number || "");
}

function waName(body) {
  const conv = (body.whatsapp_context && body.whatsapp_context.conversation) || {};
  const contact = (body.execution_context && body.execution_context.context && body.execution_context.context.contact) || {};
  return conv.contact_name || contact.profile_name || "";
}

// -> 9715xxxxxxxx (sheet format). Accepts +971.., 00971.., 05..
function normPhone(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (/^05\d{8}$/.test(d)) d = "971" + d.slice(1);
  return d;
}

function findCustomer(rows, phone) {
  if (!phone) return null;
  return records(rows).find((r) => normPhone(r.Phone) === phone || normPhone(r.WhatsApp) === phone) || null;
}

async function lookupCustomer(body, env) {
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["Customers", "Prices", "Settings"]);
  const prices = loadPrices(tabs.Prices);
  const c = findCustomer(tabs.Customers, senderPhone(body));
  // No CustomerID, status or PreferredWorker: the model only gets what it may use with this customer.
  const customer = c
    ? { found: true, customer_name: c.FullName, address: c.Address, house_number: c.HouseNumber, location_link: c.LocationLink, bot_note: c.BotNote || "" }
    : { found: false };
  return { ok: true, ...customer, prices: prices.rules, payment_accounts: paymentAccounts(settingsOf(tabs.Settings)) };
}

// ---------- Prices ----------

const norm = (s) => String(s || "").trim().toLowerCase();
const timeIn = (s) => parseTime((String(s).match(/\d{1,2}:\d{2}/) || [])[0]);

function loadPrices(rows) {
  const rules = rows.slice(1).filter((r) => r[0]).map(([rule, area = "", value = "", notes = ""]) => ({ rule, area, value, notes }));
  const num = (r) => Number(String(r.value).trim());
  const one = (name) => num(rules.find((r) => r.rule === name) || {});
  const hourly = rules.filter((r) => r.rule === "HourlyRate").map((r) => ({ area: r.area, rate: num(r) })).filter((r) => r.rate > 0);
  const sameDay = hourly.find((r) => /same-day/i.test(r.area));
  const areaRates = hourly.filter((r) => r !== sameDay);
  const other = areaRates.find((r) => /other/i.test(r.area));
  const cutoffRule = rules.find((r) => r.rule === "CutOff");
  // "Bani Yas / Shakhbout: min 40; Khalifa City: min 35"
  const floors = [];
  for (const part of String((rules.find((r) => r.rule === "Discounts") || {}).value || "").split(";")) {
    const m = part.match(/^(.*):\s*min\s*(\d+)/i);
    if (m) for (const name of m[1].split("/")) floors.push({ name: name.trim(), min: Number(m[2]) });
  }
  const p = {
    rules,
    areaRates,
    floors,
    otherRate: other && other.rate,
    sameDayRate: sameDay && sameDay.rate,
    sameDayFrom: sameDay ? timeIn(sameDay.area) : NaN,
    cutoff: cutoffRule ? timeIn(`${cutoffRule.area} ${cutoffRule.value}`) : NaN,
    standardHours: one("StandardHours"),
    deliveryFee: one("DeliveryFee"),
    toolsFee: one("ToolsFee"),
  };
  p.priceAreas = [...areaRates.map((a) => a.area), ...floors.map((f) => f.name)];
  // Refuse to price anything if the tab is broken; the agent hands off instead.
  if (!other || !sameDay || isNaN(p.sameDayFrom) || isNaN(p.cutoff) || !(p.standardHours > 0) || !(p.deliveryFee >= 0) || !(p.toolsFee >= 0)) {
    throw new Error("Prices tab is missing a row: HourlyRate (an 'Other' area and a 'Same-day ... HH:MM' row), CutOff HH:MM, StandardHours, DeliveryFee or ToolsFee");
  }
  return p;
}

// Allowed hourly price for this area and moment. Discounts only down to the Discounts floor, never same-day after the same-day time.
function checkPrice(input, prices, { sameDayLate, botNote }) {
  const rate = Number(input.hourly_price);
  if (sameDayLate) {
    return rate === prices.sameDayRate ? { rate, base: rate } : { error: `same-day request after ${fmtTime(prices.sameDayFrom)}: hourly_price must be ${prices.sameDayRate} (no discount)` };
  }
  const key = norm(input.price_area);
  const exact = prices.areaRates.find((a) => norm(a.area) === key);
  const floor = prices.floors.find((f) => norm(f.name) === key);
  if (!exact && !floor) return { error: `price_area must be one of: ${prices.priceAreas.join(", ")}` };
  const base = exact ? exact.rate : prices.otherRate;
  const min = floor ? floor.min : base;
  // A special price written in the customer's BotNote is honoured as-is.
  const special = rate > 0 && (String(botNote || "").match(/\d+/g) || []).map(Number).includes(rate);
  if (!special && !(rate >= min && rate <= base)) {
    return { error: `hourly_price for ${input.price_area} must be ${min === base ? base : `between ${min} and ${base}`}` };
  }
  return { rate, base, special };
}

// Delivery applies when worker-hours (hours x workers) are below StandardHours.
const needsDelivery = ({ hours, workers }, prices) => hours * workers < prices.standardHours;

// Delivery and tools are per booking, not per worker.
function computeTotal(b, prices) {
  return b.rate * b.hours * b.workers + (needsDelivery(b, prices) ? prices.deliveryFee : 0) + (b.withTools ? prices.toolsFee : 0);
}

// ---------- Workers and availability ----------

const tokens = (s) => String(s || "").split(/[,/&+]/).map((t) => t.trim()).filter(Boolean);
const cancelled = (s) => /cancel/i.test(s);
// Settings TestWhatsApp: numbers whose bookings are tests (Status Test: no driver message, no worker held).
const isTest = (cfg, phone) => !!phone && String(cfg.TestWhatsApp || "").split(/[\s,;]+/).map(normPhone).includes(phone);

function workerIndex(tabs) {
  const workers = records(tabs.Workers).filter((w) => w.WorkerID && w.ShortName);
  const byKey = new Map();
  for (const w of workers) {
    byKey.set(w.WorkerID.toUpperCase(), w);
    byKey.set(w.ShortName.toUpperCase(), w);
  }
  return { workers, find: (s) => byKey.get(String(s || "").trim().toUpperCase()) };
}

// WorkerID -> [{ s, e }]: times a new booking (including its buffer) may not overlap.
function blockers(tabs, idx) {
  const out = new Map(idx.workers.map((w) => [w.WorkerID, []]));
  const add = (key, s, e) => {
    const w = idx.find(key);
    if (w) out.get(w.WorkerID).push({ s, e });
  };
  for (const a of records(tabs.Availability)) {
    if (String(a.Available).toUpperCase() !== "FALSE") continue;
    const until = a.Until ? parseDateTime(a.Until) : Infinity;
    add(a.WorkerID || a.ShortName, -Infinity, isNaN(until) ? Infinity : until); // unreadable Until: treat as off
  }
  for (const l of records(tabs.Leave)) {
    if (/cancel|reject/i.test(l.Status)) continue;
    const s = parseDate(l.StartDate);
    const e = parseDate(l.EndDate || l.StartDate) + DAY;
    if (!isNaN(s) && !isNaN(e)) add(l.WorkerID, s, e);
  }
  const booked = (date, time, hours, who) => {
    const s = parseDate(date) + parseTime(time);
    const h = Number(hours);
    if (!isNaN(s) && h > 0) for (const t of tokens(who)) add(t, s, s + h * 60 + BUFFER_MIN);
  };
  for (const r of records(tabs.Schedule)) if (!cancelled(r.BookingStatus)) booked(r.BookingDate, r.BookingTime, r.Hours, r.WorkerIDs);
  for (const r of records(tabs.BotBookings)) if (!cancelled(r.Status) && r.Status !== "Test") booked(r.BookingDate, r.BookingTime, r.Hours, r.AssignedWorker);
  return out;
}

// First start in 30-minute steps within the booking hours, over the next 14 days, where fits(start).
function nextSlot(from, fits, cfg) {
  const first = parseTime(cfg.FirstBookingTime) || 8 * 60;
  const last = parseTime(cfg.LastBookingTime) || 20 * 60;
  const earliest = Math.max(from, nowMin());
  for (let d = dayOf(from); d < dayOf(from) + 14 * DAY; d += DAY) {
    for (let t = first; t <= last; t += 30) if (d + t >= earliest && fits(d + t)) return d + t;
  }
  return null;
}

// Picks free workers for the slot: the requested worker first, then the customer's usual worker, then the Workers tab order.
// shortcut: two simultaneous bookings can pick the same worker; fine at this volume, add a lock if bookings get busy.
function plan(tabs, cfg, { start, hours, workers, preferred, usual }) {
  const idx = workerIndex(tabs);
  const busy = blockers(tabs, idx);
  const fits = (w, s) => busy.get(w.WorkerID).every((b) => s + hours * 60 + BUFFER_MIN <= b.s || s >= b.e);
  const freeAt = (s) => idx.workers.filter((w) => fits(w, s));
  const requested = preferred ? idx.find(preferred) : null;
  if (preferred && !requested) return { ok: false, error: "worker_not_found", requested: String(preferred) };
  const free = freeAt(start);
  const when = (min) => (min == null ? null : fmtDateTime(min));
  if (requested && !free.includes(requested)) {
    return {
      ok: false,
      error: "worker_unavailable",
      requested: requested.ShortName,
      free_from: when(nextSlot(start, (s) => fits(requested, s), cfg)),
      alternatives: free.slice(0, 3).map((w) => w.ShortName),
    };
  }
  if (free.length < workers) {
    return { ok: false, error: "no_worker_available", next_available: when(nextSlot(start + 1, (s) => freeAt(s).length >= workers, cfg)) };
  }
  const first = [requested, idx.find(usual)].filter((w) => w && free.includes(w));
  return { ok: true, assigned: [...new Set([...first, ...free])].slice(0, workers).map((w) => w.ShortName) };
}

// ---------- Booking ----------

const clean = (s, max) => String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

function validateSlot(input) {
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || "")) errors.push("date must be YYYY-MM-DD");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time || "")) errors.push("time must be HH:MM (24h)");
  const workers = Number(input.workers_count);
  const hours = Number(input.hours);
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) errors.push(`workers_count must be 1-${MAX_WORKERS}`);
  if (!Number.isInteger(hours) || hours < MIN_HOURS || hours > MAX_HOURS) errors.push(`hours must be ${MIN_HOURS}-${MAX_HOURS}`);
  const day = parseDate(input.date);
  return { errors, workers, hours, day, start: day + parseTime(input.time) };
}

// Past times are refused; same-day requests after CutOff go to the team.
function timingError(slot, prices, now) {
  if (slot.start < now - 15) return "time_in_past";
  if (slot.day === dayOf(now) && now % DAY >= prices.cutoff) return "after_cutoff";
  return null;
}

async function checkAvailability(input, body, env) {
  const slot = validateSlot(input);
  if (slot.errors.length) return { ok: false, error: "invalid_input", details: slot.errors };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, BOOKING_TABS);
  const timeErr = timingError(slot, loadPrices(tabs.Prices), nowMin());
  if (timeErr) return { ok: false, error: timeErr };
  const c = findCustomer(tabs.Customers, senderPhone(body));
  const p = plan(tabs, settingsOf(tabs.Settings), { ...slot, preferred: input.preferred_worker, usual: c && c.PreferredWorker });
  return p.ok ? { ok: true, available: true } : p;
}

async function saveBooking(input, body, env) {
  const slot = validateSlot(input);
  if (!String(input.area || "").trim()) slot.errors.push("area is required");
  if (slot.errors.length) return { ok: false, error: "invalid_input", details: slot.errors };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, BOOKING_TABS);
  const prices = loadPrices(tabs.Prices);
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  const timeErr = timingError(slot, prices, now);
  if (timeErr) return { ok: false, error: timeErr };

  const phone = senderPhone(body);
  const customer = findCustomer(tabs.Customers, phone);
  const sameDayLate = slot.day === dayOf(now) && now % DAY >= prices.sameDayFrom;
  const price = checkPrice(input, prices, { sameDayLate, botNote: customer && customer.BotNote });
  if (price.error) return { ok: false, error: "invalid_input", details: [price.error] };
  const p = plan(tabs, cfg, { ...slot, preferred: input.preferred_worker, usual: customer && customer.PreferredWorker });
  if (!p.ok) return p;

  const header = tabs.BotBookings[0] || [];
  for (const col of ["BotBookingID", "Status", "AssignedWorker", "WorkersCount", "PaymentStatus", "Notes"]) {
    if (!header.includes(col)) throw new Error(`BotBookings header is missing ${col}`);
  }
  const b = { rate: price.rate, hours: slot.hours, workers: slot.workers, withTools: input.with_tools === true };
  const delivery = needsDelivery(b, prices) ? prices.deliveryFee : 0;
  const total = computeTotal(b, prices);
  const test = isTest(cfg, phone);
  const notes = [
    test ? "تجربة" : "",
    delivery ? `توصيل ${delivery}` : "",
    price.rate < price.base ? (price.special ? "سعر خاص" : "خصم") : "",
    input.address ? `العنوان: ${input.address}` : "",
    input.notes || "",
  ].filter(Boolean).join(" | ");
  const values = {
    BotBookingID: `WA-${Date.now().toString(36).toUpperCase()}`,
    CreatedAt: dubaiNow(),
    CustomerPhone: phone,
    // The bot never asks for a name: sheet name for known customers, else what the model passed, else the WhatsApp profile name.
    CustomerName: clean((customer && customer.FullName) || input.customer_name || waName(body), 80),
    CustomerID: customer ? customer.CustomerID : "",
    Area: clean(input.area, 80),
    HouseNumber: clean(input.house_number, 40),
    LocationLink: clean(input.location_link, 300),
    BookingDate: fmtDate(slot.day),
    BookingTime: fmtTime(slot.start),
    Hours: slot.hours,
    Tools: b.withTools ? "Yes" : "No",
    HourlyPrice: price.rate,
    TotalAmount: total,
    Status: test ? "Test" : "Confirmed",
    Notes: clean(notes, 300),
    AssignedWorker: p.assigned.join(", "),
    WorkersCount: slot.workers,
    PaymentStatus: "Unpaid",
  };
  // RAW: stored exactly as sent, so dates stay DD/MM/YYYY text and customer text can never become a formula.
  const res = await sheets(token, `/values/${encodeURIComponent("BotBookings!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: [header.map((h) => (h in values ? values[h] : ""))] }),
  });

  // Owner gets the driver message on every new booking, ready to forward. Test numbers: only the owner gets it, never the driver.
  const owner = await notifyDriver(env, cfg, values, normPhone(cfg.OwnerWhatsApp));
  // Driver: today's bookings now, tomorrow's once tonight's send time has passed; the rest go in the nightly run.
  const today = dayOf(now);
  let driver = test ? "test_owner_only" : "scheduled";
  if (!test && (slot.day === today || (slot.day === today + DAY && now % DAY >= dayBeforeTime(cfg)))) {
    driver = await notifyDriver(env, cfg, values);
    const row = Number((((res.updates || {}).updatedRange || "").match(/(\d+)$/) || [])[1]);
    if (driver.startsWith("sent") && row) await updateRow(token, header, row, { Notes: clean(`${values.Notes ? values.Notes + " | " : ""}${DRIVER_SENT}`, 400) });
  }
  return {
    ok: true,
    status: "Confirmed",
    total_aed: total,
    delivery_aed: delivery,
    tools_aed: b.withTools ? prices.toolsFee : 0,
    assigned_workers: p.assigned,
    payment_accounts: paymentAccounts(cfg),
    driver,
    owner_copy: owner,
  };
}

// ---------- Updates to the sender's own bookings ----------

const colName = (i) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : "") + String.fromCharCode(65 + (i % 26));

// shortcut: row numbers come from the read just before; a row deleted by hand in that second would shift them.
async function updateRow(token, header, rowNum, values) {
  const data = Object.entries(values).map(([k, v]) => {
    const i = header.indexOf(k);
    if (!UPDATABLE.has(k) || i < 0) throw new Error(`BotBookings column ${k} is not updatable or missing`);
    return { range: `BotBookings!${colName(i)}${rowNum}`, values: [[v]] };
  });
  await sheets(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data }) });
}

const mine = (rows, phone) => records(rows).filter((r) => phone && normPhone(r.CustomerPhone) === phone && !cancelled(r.Status));

async function recordReceipt(input, body, env) {
  const url = String(input.receipt_url || "").trim();
  if (!/^https:\/\/\S+$/.test(url)) return { ok: false, error: "invalid_input", details: ["receipt_url must be the https link of the receipt image"] };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings"]);
  const row = mine(tabs.BotBookings, senderPhone(body)).filter((r) => r.PaymentStatus !== "Paid").at(-1);
  if (!row) return { ok: false, error: "no_booking" };
  await updateRow(token, tabs.BotBookings[0], row._row, { PaymentStatus: "Paid", PaymentMethod: "Transfer", ReceiptLink: url, PaymentDate: dubaiNow() });
  return { ok: true };
}

async function updateBooking(input, body, env) {
  const status = { cancel: "Cancelled", change: "Changed" }[input.kind];
  const details = clean(input.details, 300);
  if (!status || !details) return { ok: false, error: "invalid_input", details: ["kind must be cancel or change, and details is required"] };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings"]);
  const phone = senderPhone(body);
  const now = nowMin();
  let rows = mine(tabs.BotBookings, phone).filter((r) => parseDate(r.BookingDate) + parseTime(r.BookingTime) + Number(r.Hours || 0) * 60 >= now);
  if (input.booking_date) rows = rows.filter((r) => parseDate(r.BookingDate) === parseDate(input.booking_date));
  if (!rows.length) return { ok: false, error: "no_booking" };
  if (rows.length > 1) return { ok: false, error: "multiple_bookings", bookings: rows.map((r) => `${r.BookingDate} ${r.BookingTime}`) };
  const r = rows[0];
  const label = status === "Cancelled" ? "إلغاء" : "تعديل";
  await updateRow(token, tabs.BotBookings[0], r._row, { Status: status, Notes: clean(`${r.Notes ? r.Notes + " | " : ""}${label} ${dubaiNow()}: ${details}`, 1000) });
  const cfg = settingsOf(tabs.Settings);
  const kind = (isTest(cfg, phone) ? "TEST " : "") + (status === "Cancelled" ? "Booking cancelled" : "Booking change request");
  const owner = await notifyOwner(env, cfg, kind, `${r.CustomerName || "-"} +${phone}`, `${r.BookingDate} ${r.BookingTime} - ${r.Area}`, details);
  return { ok: true, status, owner_notified: owner };
}

async function ownerAlert(input, body, env) {
  const message = clean(input.message, 500);
  if (!message) return { ok: false, error: "invalid_input", details: ["message is required"] };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["Settings"]);
  const phone = senderPhone(body);
  const cfg = settingsOf(tabs.Settings);
  const owner = await notifyOwner(env, cfg, (isTest(cfg, phone) ? "TEST " : "") + "Customer needs attention", `${waName(body) || "-"} +${phone || "-"}`, "-", message);
  return { ok: true, owner_notified: owner };
}

// ---------- WhatsApp to the driver and the owner only ----------

const dayBeforeTime = (cfg) => parseTime(cfg.DriverDayBeforeTime) || 21 * 60;

async function sendWA(env, to, tpl, params, text) {
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  const post = (msg) => fetch(`https://api.kapso.ai/meta/whatsapp/v24.0/${BOT_PHONE_ID}/messages`, {
    method: "POST",
    headers: { "X-API-Key": env.KAPSO_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, ...msg }),
  });
  try {
    const res = await post({
      type: "template",
      template: { name: tpl.name, language: { code: tpl.lang }, components: [{ type: "body", parameters: params.map((p) => ({ type: "text", text: clean(p, 500) || "-" })) }] },
    });
    if (res.ok) return "sent";
    // Until Meta approves the template, plain text still reaches someone who messaged the bot in the last 24h.
    return (await post({ type: "text", text: { body: text } })).ok ? "sent_as_text" : `failed_${res.status}`;
  } catch (e) {
    return "failed";
  }
}

const DRIVER_LABELS = ["Date and time", "Worker", "Area and house", "Location", "Hours", "Hourly rate", "Cleaning tools", "Customer phone"];
function notifyDriver(env, cfg, v, to = normPhone(cfg.DriverWhatsApp)) {
  const p = [
    fmtDateTime(parseDate(v.BookingDate) + parseTime(v.BookingTime)),
    v.AssignedWorker,
    [v.Area, v.HouseNumber && `house ${v.HouseNumber}`].filter(Boolean).join(", "),
    v.LocationLink,
    String(v.Hours),
    `${v.HourlyPrice} AED`,
    v.Tools,
    v.CustomerPhone ? `+${v.CustomerPhone}` : "",
  ];
  const text = ["New booking", ...DRIVER_LABELS.map((l, i) => `${l}: ${p[i] || "-"}`)].join("\n");
  return sendWA(env, to, TEMPLATES.driver, p, text);
}

function notifyOwner(env, cfg, kind, who, booking, details) {
  const text = `WhatsApp bot alert: ${kind}\nCustomer: ${who}\nBooking: ${booking}\nDetails: ${details}`;
  return sendWA(env, normPhone(cfg.OwnerWhatsApp), TEMPLATES.owner, [kind, who, booking, details], text);
}

// Called daily at 21:00 Asia/Dubai by the Kapso agent "Driver 9PM scheduler" (trigger driver-9pm-dubai): sends tomorrow's confirmed bookings not sent yet.
async function driverDigest(body, env) {
  if (senderPhone(body)) return { ok: false, error: "not_allowed" }; // agent calls always carry the customer's phone
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings"]);
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  if (now % DAY < dayBeforeTime(cfg)) return { ok: true, sent: 0, skipped: "before_send_time" };
  const due = records(tabs.BotBookings).filter((r) => r.Status === "Confirmed" && parseDate(r.BookingDate) === dayOf(now) + DAY && !r.Notes.includes(DRIVER_SENT));
  const results = [];
  for (const r of due) {
    const res = await notifyDriver(env, cfg, r);
    if (res.startsWith("sent")) await updateRow(token, tabs.BotBookings[0], r._row, { Notes: clean(`${r.Notes ? r.Notes + " | " : ""}${DRIVER_SENT}`, 1000) });
    results.push(res);
  }
  return { ok: true, sent: results.filter((x) => x.startsWith("sent")).length, due: due.length, results };
}
