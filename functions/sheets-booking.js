// Kapso function (Cloudflare Worker) behind the agent's tools: lookup_customer, check_availability, save_booking,
// record_receipt, update_booking, notify_owner. driver_update (driver only).
// Plus driver_digest (nightly) and driver_followup (every 5 minutes), called by schedulers, never by the agent.
// Sheet: the bot-only spreadsheet (NOT the main AppSheet one).
// Reads Customers, Prices, Workers, Leave, Schedule, Availability, Settings.
// Writes only BotBookings: appends rows and updates a few columns of the sender's own rows. Never deletes anything.
// WhatsApp goes only to DriverWhatsApp, OwnerWhatsApp and DriverAlertWhatsApp (plus TestDriverWhatsApp for tests) from Settings. Never to workers.
// Secrets: GOOGLE_SA_JSON (service account key), KAPSO_API_KEY (project API key, for driver/owner messages).

const SHEET_ID = "1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc";
const BOT_PHONE_ID = "727326063807304"; // production bot number; driver/owner messages go out from it
const TEMPLATES = {
  driver: { name: "driver_booking", lang: "en" },
  driverButtons: { name: "driver_booking_buttons", lang: "en" },
  driverCheck: { name: "driver_finish_check", lang: "en" },
  driverCancel: { name: "driver_booking_cancelled", lang: "en" },
  owner: { name: "owner_alert", lang: "en" },
};
const DRIVER_SENT = "أُرسل للسواق"; // Notes marker so the nightly run never sends a booking twice
const MIN_HOURS = 1;
const MAX_HOURS = 12;
const MAX_WORKERS = 10;
const BUFFER_MIN = 60; // a worker stays busy one hour after each booking ends
const MIN = 60000;
const DAY = 1440; // all times are Dubai wall-clock minutes since epoch
const ASK_AFTER = 15; // minutes after the booking ends before the driver is asked
const ALERT_AFTER = 15; // minutes after asking before the owner is alerted
const WINDOW_MIN = 23 * 60 + 30; // WhatsApp free-form window is 24h; keep a margin
const DRIVER_COLS = ["DroppedOffAt", "EndTime", "FinishedAt", "DriverAskedAt", "DriverAlertedAt"];
const UPDATABLE = new Set(["Status", "Notes", "PaymentStatus", "PaymentMethod", "ReceiptLink", "PaymentDate", ...DRIVER_COLS]);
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
      driver_update: () => driverUpdate(input, body, env),
      driver_digest: () => driverDigest(body, env),
      driver_followup: () => driverFollowup(body, env),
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
const stamp = (min) => `${fmtDate(min)} ${fmtTime(min)}`; // DD/MM/YYYY h:mm am, read back by parseDateTime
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
  const cfg = settingsOf(tabs.Settings);
  const phone = senderPhone(body);
  if (phone && phone === normPhone(cfg.DriverWhatsApp)) {
    await markSeen(env, phone);
    return { ok: true, role: "driver" };
  }
  const prices = loadPrices(tabs.Prices);
  const c = findCustomer(tabs.Customers, phone);
  // No CustomerID, status or PreferredWorker: the model only gets what it may use with this customer.
  const customer = c
    ? { found: true, customer_name: c.FullName, address: c.Address, house_number: c.HouseNumber, location_link: c.LocationLink, bot_note: c.BotNote || "" }
    : { found: false };
  const testDriver = phone && phone === normPhone(cfg.TestDriverWhatsApp) ? { test_driver: true } : {};
  return { ok: true, ...testDriver, ...customer, prices: prices.rules, payment_accounts: paymentAccounts(cfg) };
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
// The owner waives delivery for a small studio in MBZ (one worker); the agent marks it in notes.
const needsDelivery = ({ hours, workers, waive }, prices) => !waive && hours * workers < prices.standardHours;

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

// Start and end of a BotBookings row. EndTime moves when the driver reports an extension.
function span(r) {
  const start = parseDate(r.BookingDate) + parseTime(r.BookingTime);
  const end = r.EndTime ? parseDateTime(r.EndTime) : NaN;
  return { start, end: isNaN(end) ? start + (Number(r.Hours) || 4) * 60 : end };
}

// FinishedAt is "ANA @ 25/12/2026 6:05 pm; BEA @ ..."; a plain date and time typed by hand counts for every worker.
function finishedAt(r, worker) {
  for (const part of String(r.FinishedAt || "").split(";")) {
    const [a, b] = part.split("@").map((x) => x.trim());
    if (!a || (b && a.toUpperCase() !== worker.toUpperCase())) continue;
    const t = parseDateTime(b || a);
    if (!isNaN(t)) return t;
  }
  return null;
}
const unfinished = (r) => tokens(r.AssignedWorker).filter((t) => finishedAt(r, t) == null);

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
    const h = Number(hours) || 4; // blank hours in the sheet: assume the usual 4
    if (!isNaN(s) && h > 0) for (const t of tokens(who)) add(t, s, s + h * 60 + BUFFER_MIN);
  };
  for (const r of records(tabs.Schedule)) if (!cancelled(r.BookingStatus)) booked(r.BookingDate, r.BookingTime, r.Hours, r.WorkerIDs);
  for (const r of records(tabs.BotBookings)) {
    if (cancelled(r.Status) || r.Status === "Test") continue;
    const { start, end } = span(r);
    if (isNaN(start) || isNaN(end)) continue;
    for (const t of tokens(r.AssignedWorker)) {
      const done = finishedAt(r, t);
      // Driver never confirmed: she is not available again that day until FinishedAt is filled.
      const unknown = r.DriverAlertedAt ? dayOf(end) + DAY : 0;
      add(t, start, done != null ? done + BUFFER_MIN : Math.max(end + BUFFER_MIN, unknown));
    }
  }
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
  const b = { rate: price.rate, hours: slot.hours, workers: slot.workers, withTools: input.with_tools === true, waive: slot.workers === 1 && norm(input.price_area) === norm("Mohamed Bin Zayed City") && /مراعاة/.test(String(input.notes || "")) };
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
    EndTime: stamp(slot.start + slot.hours * 60),
  };
  // RAW: stored exactly as sent, so dates stay DD/MM/YYYY text and customer text can never become a formula.
  const res = await sheets(token, `/values/${encodeURIComponent("BotBookings!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: [header.map((h) => (h in values ? values[h] : ""))] }),
  });

  // Owner gets the driver message on every new booking, ready to forward. Test numbers: only the owner gets it, never the driver.
  const owner = await ownerCopy(env, cfg, values);
  // Driver: today's bookings now, tomorrow's once tonight's send time has passed; the rest go in the nightly run.
  const today = dayOf(now);
  const testDriver = test ? normPhone(cfg.TestDriverWhatsApp) : "";
  let driver = test ? "test_owner_only" : "scheduled";
  if (testDriver || (!test && (slot.day === today || (slot.day === today + DAY && now % DAY >= dayBeforeTime(cfg))))) {
    driver = await sendToDriver(env, testDriver || normPhone(cfg.DriverWhatsApp), values);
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
  // The driver hears about a cancellation only if he already received this booking.
  let driver;
  if (status === "Cancelled" && r.Notes.includes(DRIVER_SENT)) {
    const to = normPhone(r.Status === "Test" ? cfg.TestDriverWhatsApp : cfg.DriverWhatsApp);
    driver = await tellDriverCancelled(env, to, r);
    // He could be on his way: if the message failed, the owner has to call him.
    if (!driver.startsWith("sent")) await alertDriver(env, cfg, r, "Driver NOT told about cancellation", "The cancellation message to the driver failed. Please call him now.");
  }
  return { ok: true, status, owner_notified: owner, driver_notified: driver };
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

const waPost = (env, to, msg) => fetch(`https://api.kapso.ai/meta/whatsapp/v24.0/${BOT_PHONE_ID}/messages`, {
  method: "POST",
  headers: { "X-API-Key": env.KAPSO_API_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({ messaging_product: "whatsapp", to, ...msg }),
});

async function sendWA(env, to, tpl, params, text) {
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  const post = (msg) => waPost(env, to, msg);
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
function driverParams(v) {
  return [
    fmtDateTime(parseDate(v.BookingDate) + parseTime(v.BookingTime)),
    v.AssignedWorker,
    [v.Area, v.HouseNumber && `house ${v.HouseNumber}`].filter(Boolean).join(", "),
    v.LocationLink,
    String(v.Hours),
    `${v.HourlyPrice} AED`,
    v.Tools,
    v.CustomerPhone ? `+${normPhone(v.CustomerPhone)}` : "",
  ];
}
const driverText = (p) => ["New booking", ...DRIVER_LABELS.map((l, i) => `${l}: ${p[i] || "-"}`)].join("\n");
const ownerCopy = (env, cfg, v) => sendWA(env, normPhone(cfg.OwnerWhatsApp), TEMPLATES.driver, driverParams(v), driverText(driverParams(v)));

// ---------- Driver: buttons, updates, follow-up ----------

const refOf = (r) => String(r.BotBookingID).slice(-4).toUpperCase(); // short code shown on the buttons and typed by the driver
const EVENTS = { dropped_off: "Dropped off", finished: "Finished", extended: "Extended" };

// When the driver last wrote to the bot. No record means "outside the window", so the template is used.
async function markSeen(env, phone) {
  try { await env.KV.put(`seen:${phone}`, String(nowMin()), { expirationTtl: 2 * 86400 }); } catch {}
}
async function inWindow(env, phone) {
  try {
    const t = Number(await env.KV.get(`seen:${phone}`));
    return t > 0 && nowMin() - t < WINDOW_MIN;
  } catch {
    return false;
  }
}

// Inside 24h: message with reply buttons that carry the booking code. Outside: approved template with the same buttons.
async function sendButtons(env, to, r, events, tpl, params, text, fallback) {
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  const id = (e) => `${e}:${r.BotBookingID}`;
  try {
    if (await inWindow(env, to)) {
      const buttons = events.map((e) => ({ type: "reply", reply: { id: id(e), title: `${EVENTS[e]} ${refOf(r)}` } }));
      const res = await waPost(env, to, { type: "interactive", interactive: { type: "button", body: { text: text.slice(0, 1024) }, action: { buttons } } });
      if (res.ok) return "sent_buttons";
    }
    const components = [
      { type: "body", parameters: params.map((p) => ({ type: "text", text: clean(p, 500) || "-" })) },
      ...events.map((e, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: id(e) }] })),
    ];
    const res = await waPost(env, to, { type: "template", template: { name: tpl.name, language: { code: tpl.lang }, components } });
    if (res.ok) return "sent_template";
  } catch {
    return "failed";
  }
  return fallback ? fallback() : "failed";
}

function sendToDriver(env, to, r) {
  const p = driverParams(r);
  const text = `${driverText(p)}\nBooking code: ${refOf(r)}`;
  // Until driver_booking_buttons is approved, the old template still delivers the booking (no buttons).
  return sendButtons(env, to, r, ["dropped_off", "finished", "extended"], TEMPLATES.driverButtons, [...p, refOf(r)], text, () => sendWA(env, to, TEMPLATES.driver, p, text));
}

// Inside 24h plain text; outside it the approved template. If the template fails, plain text is still tried.
async function tellDriverCancelled(env, to, r) {
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  const p = [fmtDateTime(span(r).start), r.AssignedWorker, [r.Area, r.HouseNumber && `house ${r.HouseNumber}`].filter(Boolean).join(", "), refOf(r)];
  const text = `Booking CANCELLED\nDate and time: ${p[0]}\nWorker: ${p[1]}\nArea and house: ${p[2]}\nBooking code: ${p[3]}\nPlease do not go.`;
  if (await inWindow(env, to)) {
    try {
      if ((await waPost(env, to, { type: "text", text: { body: text } })).ok) return "sent_text";
    } catch {}
  }
  return sendWA(env, to, TEMPLATES.driverCancel, p, text);
}

const brief = (r) => ({ code: refOf(r), workers: unfinished(r), area: [r.Area, r.HouseNumber].filter(Boolean).join(", "), start: fmtDateTime(span(r).start), end: fmtDateTime(span(r).end) });
const driverRows = (rows, test) => records(rows).filter((r) => (test ? r.Status === "Test" : r.Status === "Confirmed" || r.Status === "Changed") && r.Notes.includes(DRIVER_SENT) && !isNaN(span(r).start));
const alertDriver = (env, cfg, r, kind, details) =>
  notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, (r.Status === "Test" ? "TEST " : "") + kind, `${r.CustomerName || "-"} +${normPhone(r.CustomerPhone)}`, `${refOf(r)} - ${r.BookingDate} ${r.BookingTime} - ${r.Area}`, details);

// Other bookings of these workers that start before the new end plus the travel hour.
function nextConflicts(tabs, idx, row, workers, newEnd) {
  const { start } = span(row);
  const ids = new Set(workers.map((w) => (idx.find(w) || {}).WorkerID).filter(Boolean));
  const others = [
    ...records(tabs.Schedule).filter((r) => !cancelled(r.BookingStatus)).map((r) => ({ id: r.BookingID, who: r.WorkerIDs, area: r.Area, s: parseDate(r.BookingDate) + parseTime(r.BookingTime) })),
    ...records(tabs.BotBookings).filter((r) => !cancelled(r.Status) && r.Status !== "Test").map((r) => ({ id: r.BotBookingID, who: r.AssignedWorker, area: r.Area, s: span(r).start })),
  ];
  return others
    .filter((o) => o.id !== row.BotBookingID && o.s > start && o.s < newEnd + BUFFER_MIN)
    .flatMap((o) => tokens(o.who).map((t) => idx.find(t)).filter((w) => w && ids.has(w.WorkerID)).map((w) => `${w.ShortName}: ${fmtDateTime(o.s)}${o.area ? ` ${o.area}` : ""}`));
}

// The driver reports a drop-off, a finish or an extension. The sender's number decides who may do this, never the model.
async function driverUpdate(input, body, env) {
  const phone = senderPhone(body);
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings", "Workers", "Schedule"]);
  const cfg = settingsOf(tabs.Settings);
  const test = !!phone && phone !== normPhone(cfg.DriverWhatsApp) && phone === normPhone(cfg.TestDriverWhatsApp);
  if (!phone || (!test && phone !== normPhone(cfg.DriverWhatsApp))) return { ok: false, error: "not_allowed" };
  await markSeen(env, phone);
  if (!EVENTS[input.event]) return { ok: false, error: "invalid_input", details: ["event must be dropped_off, finished or extended"] };
  const header = tabs.BotBookings[0] || [];
  if (DRIVER_COLS.some((c) => !header.includes(c))) throw new Error("BotBookings is missing the driver columns");

  const now = nowMin();
  const idx = workerIndex(tabs);
  const recent = driverRows(tabs.BotBookings, test).filter((r) => span(r).start <= now + (input.event === "dropped_off" ? 180 : 0) && span(r).end >= now - DAY);
  let rows = recent.filter((r) => unfinished(r).length);
  const open = rows;
  const code = String(input.code || "").trim().toUpperCase().slice(-4);
  if (code) {
    rows = rows.filter((r) => refOf(r) === code);
    if (!rows.length && recent.some((r) => refOf(r) === code)) return { ok: false, error: "already_finished" };
  }
  let worker = null;
  if (input.worker) {
    const w = idx.find(input.worker);
    if (!w) return { ok: false, error: "worker_not_found", open_bookings: open.map(brief) };
    const name = (r) => unfinished(r).find((t) => idx.find(t) === w);
    rows = rows.filter(name);
    worker = rows.length === 1 ? name(rows[0]) : null;
  }
  if (!rows.length) return { ok: false, error: "no_open_booking", open_bookings: open.map(brief) };
  if (rows.length > 1) return { ok: false, error: "multiple_bookings", open_bookings: rows.map(brief) };
  const r = rows[0];
  const { start, end } = span(r);
  const note = (t) => clean(`${r.Notes} | ${t}`, 1000);

  if (input.event === "dropped_off") {
    if (!r.DroppedOffAt) await updateRow(token, header, r._row, { DroppedOffAt: stamp(now) });
    return { ok: true, event: "dropped_off", booking: brief(r) };
  }

  if (input.event === "finished") {
    let at = now;
    if (input.time) {
      at = dayOf(now) + parseTime(input.time);
      if (isNaN(at) || at > now || at < start) return { ok: false, error: "invalid_input", details: ["time must be HH:MM (24h), after the start and not in the future"] };
    }
    const done = worker ? [worker] : unfinished(r);
    await updateRow(token, header, r._row, { FinishedAt: [r.FinishedAt, ...done.map((t) => `${t} @ ${stamp(at)}`)].filter(Boolean).join("; ") });
    const left = unfinished(r).filter((t) => !done.includes(t));
    return { ok: true, event: "finished", code: refOf(r), finished: done, finished_at: fmtTime(at), available_from: fmtTime(at + BUFFER_MIN), still_working: left };
  }

  const hours = Number(input.hours);
  if (!input.hours) return { ok: false, error: "hours_required", booking: brief(r) };
  if (!(hours >= 0.5 && hours <= 8)) return { ok: false, error: "invalid_input", details: ["hours must be 0.5-8 (extra hours only)"] };
  const newEnd = end + Math.round(hours * 60);
  // A new end time restarts the 15-minute follow-up.
  await updateRow(token, header, r._row, { EndTime: stamp(newEnd), DriverAskedAt: "", DriverAlertedAt: "", Notes: note(`تمديد ${hours} ساعة ${dubaiNow()}`) });
  const conflicts = nextConflicts(tabs, idx, r, unfinished(r), newEnd);
  const owner = conflicts.length ? await alertDriver(env, cfg, r, "Extension conflict", `Extended ${hours}h to ${fmtTime(newEnd)}. Next booking: ${conflicts.join("; ")}`) : undefined;
  return { ok: true, event: "extended", code: refOf(r), new_end: fmtTime(newEnd), conflict: conflicts.length > 0, owner_notified: owner };
}

// Scheduler, every 5 minutes: ask the driver 15 minutes after the end, alert the owner 15 minutes after asking.
async function driverFollowup(body, env) {
  if (senderPhone(body)) return { ok: false, error: "not_allowed" };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings"]);
  const header = tabs.BotBookings[0] || [];
  if (DRIVER_COLS.some((c) => !header.includes(c))) throw new Error("BotBookings is missing the driver columns");
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  const out = { ok: true, asked: [], alerted: [] };
  const due = [false, true].flatMap((test) => driverRows(tabs.BotBookings, test)).filter((r) => unfinished(r).length && !r.DriverAlertedAt && now >= span(r).end + ASK_AFTER && now < span(r).end + DAY);
  for (const r of due) {
    const who = unfinished(r).join(", ");
    if (!r.DriverAskedAt) {
      const to = normPhone(r.Status === "Test" ? cfg.TestDriverWhatsApp : cfg.DriverWhatsApp);
      const text = `Is ${who} finished?\nBooking ${refOf(r)}: ${r.Area}, end time ${fmtTime(span(r).end)}`;
      const res = await sendButtons(env, to, r, ["finished", "extended"], TEMPLATES.driverCheck, [who, refOf(r), r.Area, fmtTime(span(r).end)], text);
      // Marked even if sending failed, so the owner still hears about it 15 minutes later.
      await updateRow(token, header, r._row, { DriverAskedAt: stamp(now) });
      out.asked.push(`${refOf(r)}:${res}`);
    } else if (now >= parseDateTime(r.DriverAskedAt) + ALERT_AFTER) {
      const res = await alertDriver(env, cfg, r, "Driver did not confirm finish", `${who} should have finished at ${fmtTime(span(r).end)}. Not counted as available today until confirmed.`);
      if (res.startsWith("sent")) await updateRow(token, header, r._row, { DriverAlertedAt: stamp(now) });
      out.alerted.push(`${refOf(r)}:${res}`);
    }
  }
  return out;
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
    const res = await sendToDriver(env, normPhone(cfg.DriverWhatsApp), r);
    if (res.startsWith("sent")) await updateRow(token, tabs.BotBookings[0], r._row, { Notes: clean(`${r.Notes ? r.Notes + " | " : ""}${DRIVER_SENT}`, 1000) });
    results.push(res);
  }
  return { ok: true, sent: results.filter((x) => x.startsWith("sent")).length, due: due.length, results };
}
