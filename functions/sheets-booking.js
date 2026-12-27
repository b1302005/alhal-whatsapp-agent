// Kapso function (Cloudflare Worker) behind the agent's tools: lookup_customer, check_availability, save_booking,
// record_receipt, update_booking, notify_owner, ask_driver. driver_update (driver only).
// Plus driver_digest (nightly) and driver_followup (every 5 minutes), called by schedulers, never by the agent.
// Sheet: the bot-only spreadsheet (NOT the main AppSheet one).
// Reads Customers, Prices, Workers, Leave, Schedule, Availability, Settings.
// Writes only BotBookings: appends rows and updates a few columns of the sender's own rows. Never deletes anything.
// The customer is messaged only with the outcome of a question he himself raised (driverUpdate: request or ask answered).
// Other WhatsApp goes only to DriverWhatsApp, OwnerWhatsApp and DriverAlertWhatsApp (plus TestDriverWhatsApp for tests) from Settings. Never to workers.
// Secrets: GOOGLE_SA_JSON (service account key), KAPSO_API_KEY (project API key, for driver/owner messages).

const SHEET_ID = "1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc";
const BOT_PHONE_ID = "727326063807304"; // production bot number; driver/owner messages go out from it
const TEMPLATES = {
  driver: { name: "driver_booking", lang: "en" },
  driverButtons: { name: "driver_booking_buttons", lang: "en" },
  driverCheck: { name: "driver_finish_check", lang: "en" },
  driverRequest: { name: "driver_booking_request", lang: "en" },
  driverAsk: { name: "driver_question", lang: "en" },
  morning: { name: "morning_attendance", lang: "en" },
  driverCancel: { name: "driver_booking_cancelled", lang: "en" },
  owner: { name: "owner_alert", lang: "en" },
};
const DRIVER_SENT = "أُرسل للسواق"; // Notes marker so the nightly run never sends a booking twice
const MIN_HOURS = 1;
const MAX_HOURS = 12;
const MAX_WORKERS = 10;
const BUFFER_MIN = 60; // a worker is free one hour after her booking ends (owner's rule for most areas)
const BUFFER_MBZ = 30; // both bookings inside Mohamed Bin Zayed City
const BUFFER_FAR = 90; // either booking in an area listed in Settings FarAreas
const MIN = 60000;
const DAY = 1440; // all times are Dubai wall-clock minutes since epoch
const ASK_AFTER = 15; // minutes after the booking ends before the driver is asked
const ALERT_AFTER = 15; // minutes after asking before the owner is alerted
const REPLY_WAIT = 10; // minutes the driver has to answer a request or question before the owner is alerted
const MORNING_WAIT = 30; // minutes the supervisor has to answer the morning attendance question
const ASK_TTL = 180; // minutes a question to the driver stays open
const CAR_FRESH = 60; // minutes the "who is in the car" answer is trusted
const END_ASK = 25; // minutes before the end the customer is asked; a 10-minute schedule makes that 15 to 25
const SOON = 120; // bookings starting within this many minutes go first to the workers already in the car
const ASKS_PER_DAY = 6; // questions one customer can cause in a day
const QUIET = [22 * 60, 7 * 60]; // no questions to the driver between 22:00 and 07:00
const WINDOW_MIN = 23 * 60 + 30; // WhatsApp free-form window is 24h; keep a margin
const DRIVER_COLS = ["DroppedOffAt", "EndTime", "FinishedAt", "DriverAskedAt", "DriverAlertedAt"];
const UPDATABLE = new Set(["Status", "Notes", "PaymentStatus", "PaymentMethod", "ReceiptLink", "PaymentDate", "AssignedWorker", "BookingTime", ...DRIVER_COLS]);
const BOOKING_TABS = ["Customers", "Prices", "Settings", "Workers", "Availability", "Leave", "Schedule", "BotBookings"];

let cachedToken = null; // { token, exp }

// ---------- Gate: does the agent run at all for this message? ----------
// Owner's order (27/12): once he has answered a customer himself, the bot neither speaks nor changes anything. The model kept
// writing its reasons to the customer, so this is decided here and not by the model. Any error lets the agent run.
const OWNER_HOLD = 720; // minutes after the owner's own message (his order, 27/12: once he has answered or confirmed, the bot only reads)
const THANKS = /^[\s.!،,~❤♥️💕🌹👍🏻🏼🏽🏾🏿🙏👌]*(مشكور\S*|شكرا\S*|شكراً|تسلم\S*|يعطيك العافيه|يعطيك العافية|thanks?( you)?|thank u|thx)?[\s.!،,❤♥️💕🌹👍🏻🏼🏽🏾🏿🙏👌]*$/i;
const msgAt = (m) => { const v = m.created_at || m.timestamp || (m.kapso && m.kapso.created_at); const t = /^\d{9,11}$/.test(String(v)) ? Number(v) * 1000 : Date.parse(v); return isNaN(t) ? 0 : t; };
const msgOf = (m, k) => m[k] !== undefined ? m[k] : m.kapso && m.kapso[k];
const msgText = (m) => String(m.content || (m.text && m.text.body) || (m.kapso && m.kapso.content) || m.body || "").trim();
const msgKind = (m) => String(m.message_type || m.type || "").toLowerCase();
const isOwner = (m) => /business_app/i.test(msgOf(m, "origin") || "");
function mapLink(m) {
  const url = msgText(m).match(/https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.[a-z.]+|(www\.)?google\.[a-z.]+\/maps)\S*/i);
  if (url) return url[0];
  const raw = JSON.stringify(m);
  const la = raw.match(/"?latitude\\?"?\s*[:=]\s*\\?"?(-?\d+\.\d+)/i), lo = raw.match(/"?longitude\\?"?\s*[:=]\s*\\?"?(-?\d+\.\d+)/i);
  if (la && lo) return `https://maps.google.com/?q=${la[1]},${lo[1]}`;
  // Kapso writes a pin as "Lat: 1.23, Long: 4.56" (seen 27/12: the pin did not reach the driver).
  const pin = msgText(m).match(/\blat(?:itude)?\s*:\s*(-?\d+\.\d+)\s*,?\s*(?:long?|lng|longitude)\s*:\s*(-?\d+\.\d+)/i);
  if (pin) return `https://maps.google.com/?q=${pin[1]},${pin[2]}`;
  const pair = msgKind(m) === "location" && msgText(m).match(/(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/);
  return pair ? `https://maps.google.com/?q=${pair[1]},${pair[2]}` : "";
}

// Settings BotOff: customers the owner answers himself (his order, 27/12). Nothing automatic is sent to them; the driver still gets his jobs.
const listed = (list, phone) => String(list || "").split(/[,،;\s]+/).filter(Boolean).map(normPhone).includes(normPhone(phone));
const botOff = (cfg, phone) => listed(cfg.BotOff, phone);
let offCfg = {}; // the settings read by this request, for the senders below

async function gate(body, env) {
  const go = (next_edge, why) => { console.log(`gate ${next_edge} ${why}`); return { next_edge, vars: {} }; };
  try {
    const phone = senderPhone(body);
    const all = ((body.whatsapp_context && body.whatsapp_context.messages) || []).slice().sort((a, b) => msgAt(a) - msgAt(b));
    if (!phone || !all.length) return go("reply", "no messages");
    const token = await googleToken(env.GOOGLE_SA_JSON);
    const tabs = await readTabs(token, BOOKING_TABS);
    const cfg = settingsOf(tabs.Settings);
    // Workers get nothing, only the driver does (his order, 27/12). The supervisor is heard only while the morning question is on.
    if (listed(cfg.NoReply, phone) || (phone === normPhone(cfg.SupervisorWhatsApp) && !String(cfg.MorningAsk || "").trim())) return go("silent", "not a customer");
    if ([cfg.DriverWhatsApp, cfg.SupervisorWhatsApp, cfg.TestDriverWhatsApp].map(normPhone).includes(phone)) return go("reply", "staff");
    if (botOff(cfg, phone)) return go("silent", "owner answers this customer himself");
    const out = (m) => /outbound/i.test(msgOf(m, "direction") || "");
    const last = all.filter(out).pop();
    const fresh = all.slice(last ? all.lastIndexOf(last) + 1 : 0).filter((m) => !out(m));
    const link = fresh.map(mapLink).filter(Boolean).pop();
    if (link) await passLocation(env, cfg, tabs, phone, link);
    const now = Date.now();
    if (last && isOwner(last)) await kvPut(env, `owner:${phone}`, String(msgAt(last) || now), OWNER_HOLD * 60);
    const owner = last ? (isOwner(last) ? msgAt(last) || now : 0) : Number(await kvGet(env, `owner:${phone}`)) || 0;
    if (owner && now - owner < OWNER_HOLD * 60000) return go("silent", "owner is on it");
    if (last && !isOwner(last)) await kvPut(env, `owner:${phone}`, "0", 60); // the bot spoke after him: the chat is the bot's again
    // Thanks or a reaction and nothing else. A bare 👍 after a question of ours is an answer, so that one goes to the agent.
    const asked = last && /[?؟]\s*$/.test(msgText(last));
    if (fresh.length && !asked && fresh.every((m) => msgKind(m) === "reaction" || (["", "text"].includes(msgKind(m)) && msgText(m) && THANKS.test(msgText(m))))) return go("silent", "thanks only");
    return go("reply", "customer");
  } catch (e) {
    return go("reply", `error ${String((e && e.message) || e).slice(0, 80)}`);
  }
}

// The customer's location goes straight to the driver when his job is today (owner's order, 27/12). Once per link.
async function passLocation(env, cfg, tabs, phone, link) {
  const now = nowMin();
  const c = findCustomer(tabs.Customers, phone);
  if (c && c.LocationLink === link) return "known";
  const b = ownBookings(tabs, phone, c, now, await arrivals(env), await loadEnds(env)).find((x) => !x.arrived && (dayOf(x.start) === dayOf(now) || (dayOf(x.start) === dayOf(now) + DAY && now % DAY >= dayBeforeTime(cfg))));
  if (!b || (await kvGet(env, `loc:${phone}`)) === link) return "none";
  const res = await tellDriver(env, cfg, `Location for ${dayOf(b.start) === dayOf(now) ? fmtTime(b.start) : fmtDateTime(b.start)}, ${jobText(b)}:\n${link}\nCustomer: +${phone}`);
  if (/sent/.test(String(res))) await kvPut(env, `loc:${phone}`, link, 86400);
  return res;
}

async function handler(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  try {
    // The decide step before the agent: called by the workflow itself, with the labels it may choose from.
    if (Array.isArray(body.available_edges)) return json(await gate(body, env));
    const input = body.input || {};
    const actions = {
      lookup_customer: () => lookupCustomer(body, env),
      check_availability: () => checkAvailability(input, body, env),
      record_receipt: () => recordReceipt(input, body, env),
      update_booking: () => updateBooking(input, body, env),
      notify_owner: () => ownerAlert(input, body, env),
      ask_driver: () => askDriver(input, body, env),
      // Gives the model a place for its reason, so it does not write it to the customer (happened twice on 27/12). Sends nothing.
      stay_silent: () => ({ ok: true, next_step: "Nothing is sent. Call complete_task now and write no text at all." }),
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
  const tabs = Object.fromEntries(names.map((n, i) => [n, ((data.valueRanges || [])[i] || {}).values || []]));
  if (tabs.Settings) offCfg = settingsOf(tabs.Settings);
  return tabs;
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
// A time cell copied by formula can arrive as a fraction of the day.
const sheetTime = (v) => (/^0?\.\d+$/.test(String(v || "")) ? Math.round(Number(v) * DAY) : parseTime(v));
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

// The sender's own bookings from today on: the bot's (BotBookings, by phone) and the owner's (Schedule, by CustomerID).
// The owner's row wins when both hold the same day and time, since he may have changed it.
// The customer did not fix the hours ("5 or 6", "not sure", or never said): the job is open until he says finished.
// Hours still holds 4 then, only to keep the worker busy in the availability check.
const openHours = (r) => /الساعات (مفتوحة|ما تحددت)|open (hours|time)/i.test(r.Notes || "");

function ownBookings(tabs, phone, customer, now, came = {}, ends = {}) {
  const names = new Map(records(tabs.Workers || []).map((w) => [w.WorkerID.toUpperCase(), w.ShortName]));
  const list = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => names.get(x.toUpperCase()) || x);
  // When the driver sets off: the time in the owner's sheet, else half an hour before in MBZ and 45 minutes elsewhere (rounds leave then).
  const leaves = (r, start) => { const t = sheetTime(r.DepartureTime); return isNaN(t) ? leaveAt(start, r.Area, 45) : parseDate(r.BookingDate) + t; };
  const row = (r, workers, count, status) => ({ start: parseDate(r.BookingDate) + parseTime(r.BookingTime), leaves: leaves(r, parseDate(r.BookingDate) + parseTime(r.BookingTime)), hours: openHours(r) ? 0 : Number(r.Hours) || 0, workers: list(workers), count: Number(count) || 0, area: r.Area, price: Number(r.HourlyPrice) || 0, total: Number(r.TotalAmount) || 0, status, arrivedAt: parseDate(r.BookingDate) + sheetTime(r.WorkStart) });
  const id = customer && customer.CustomerID;
  const owner = records(tabs.Schedule || []).filter((r) => id && r.CustomerID === id && !cancelled(r.BookingStatus)).map((r) => row(r, r.WorkerIDs, 0, r.BookingStatus || "Confirmed"));
  const bot = mine(tabs.BotBookings || [], phone).map((r) => row(r, r.AssignedWorker, r.WorkersCount, r.Status));
  // The owner's sheet may carry the 4 placeholder hours of an open booking.
  for (const o of owner) if (bot.some((b) => b.start === o.start && !b.hours)) o.hours = 0;
  return [...owner, ...bot.filter((b) => !owner.some((o) => o.start === b.start))]
    .map((b) => {
      const key = `${phone}@${b.start}`;
      const at = isNaN(b.arrivedAt) ? came[key] : b.arrivedAt;
      // The hours run from the arrival; an extension the customer asked for moves the end.
      const end = (ends[key] && ends[key].end) || (b.hours ? (at || b.start) + b.hours * 60 : null);
      return { ...b, key, arrived: !!at, from: at || b.start, end };
    })
    // Open hours: show it for the rest of the day.
    .filter((b) => !isNaN(b.start) && (b.end ? b.end + 30 : dayOf(b.start) + DAY) >= now && !/complete/i.test(b.status))
    .sort((a, b) => a.start - b.start);
}
// The sender's jobs of the last 3 days that are not paid. Older rows are left out: some were paid without being marked. The bill may be told only once the job is Completed
// in the owner's sheet, i.e. its hours come from the supervisor's report; the amount is the sheet's, never worked out here.
function openBills(tabs, customer, now) {
  const id = customer && customer.CustomerID;
  return records(tabs.Schedule || []).filter((r) => id && r.CustomerID === id && !cancelled(r.BookingStatus) && !/^paid/i.test(r.PaymentStatus) && parseDate(r.BookingDate) >= dayOf(now) - 3 * DAY && parseDate(r.BookingDate) + (sheetTime(r.BookingTime) || 0) < now).map((r) => {
    const total = Number(r.TotalAmount), hours = Number(r.Hours);
    const ready = /complete/i.test(r.BookingStatus) && total > 0 && hours > 0;
    return { date: r.BookingDate, bill_ready: ready, ...(ready ? { workers_count: Number(r.WorkersCount) || undefined, hours, hourly_price: Number(r.HourlyPrice) || undefined, tools_aed: Number(r.Tools) || undefined, total_aed: total } : {}) };
  });
}
const showBooking = (b) => ({ ...(b.arrived ? { arrived: true, ...(b.end ? { ends_at: fmtTime(b.end) } : {}) } : {}), driver_leaves: fmtTime(b.leaves), driver_left: nowMin() >= b.leaves, when: fmtDateTime(b.start), hours: b.hours || "open", workers: b.workers, workers_count: b.workers.length || b.count || undefined, area: b.area, status: b.status });

async function lookupCustomer(body, env) {
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["Customers", "Prices", "Settings", "Workers", "Schedule", "BotBookings"]);
  const cfg = settingsOf(tabs.Settings);
  const phone = senderPhone(body);
  if (phone && phone === normPhone(cfg.DriverWhatsApp)) {
    await markSeen(env, phone);
    return { ok: true, role: "driver", next_step: "If his message has a picture with one or more names under it (Ashley included, she also cleans), call driver_update with event=arrived, worker and image_url BEFORE complete_task. Never skip it: the customer is waiting for that picture." };
  }
  const c = findCustomer(tabs.Customers, phone);
  const prices = loadPrices(tabs.Prices, c);
  // No CustomerID, status or PreferredWorker: the model only gets what it may use with this customer.
  const customer = c
    ? { found: true, customer_name: c.FullName, address: c.Address, house_number: c.HouseNumber, location_link: c.LocationLink, bot_note: c.BotNote || "" }
    : { found: false };
  const testDriver = phone && phone === normPhone(cfg.TestDriverWhatsApp) ? { test_driver: true } : phone && phone === normPhone(cfg.SupervisorWhatsApp) ? { supervisor: true } : {};
  const now = nowMin();
  const came = await arrivals(env);
  const bookings = ownBookings(tabs, phone, c, now, came, await loadEnds(env)).map(showBooking);
  if (phone) await markSeen(env, phone);
  const bills = openBills(tabs, c, now);
  // Where the driver has got to today, for a customer still waiting. Only the time: never another customer's place.
  const waiting = bookings.find((b) => !b.arrived && b.driver_left);
  const drops = [...Object.values(came), ...records(tabs.Schedule).filter((r) => parseDate(r.BookingDate) === dayOf(now)).map((r) => dayOf(now) + sheetTime(r.WorkStart))].filter((t) => dayOf(t) === dayOf(now) && t <= now);
  if (waiting && drops.length) waiting.driver_last_drop = fmtTime(Math.max(...drops));
  return { ok: true, ...testDriver, ...customer, ...(bookings.length ? { upcoming_bookings: bookings } : {}), ...(bills.length ? { unpaid_bookings: bills } : {}), prices: prices.rules, payment_accounts: paymentAccounts(cfg),
    // The model once ended the chat on "hello, do you have maids by the hour?" without a word.
    ...(testDriver.supervisor ? {} : { next_step: "This person is waiting for an answer. Write him a reply before complete_task. Silence is allowed only if the owner himself wrote to him after your last message, if his message is just a reaction or thanks after a finished matter, or if he is not a customer." }) };
}

// ---------- Prices ----------

const norm = (s) => String(s || "").trim().toLowerCase();
const timeIn = (s) => parseTime((String(s).match(/\d{1,2}:\d{2}/) || [])[0]);

// New customers of MBZ pay the "HourlyRateNew" row (40 from 27/12/2026); customers up to its "from CUSnnnn" keep the old rate.
// For a new customer the row simply replaces the area's normal rate, so the agent only ever sees one price.
const cusNo = (id) => Number((String(id || "").match(/CUS0*(\d+)/i) || [])[1]);
function rulesFor(rules, customer) {
  const fresh = rules.filter((r) => r.rule === "HourlyRateNew");
  const isNew = (r) => {
    const from = cusNo(r.notes);
    return from > 0 && !(customer && cusNo(customer.CustomerID) < from);
  };
  return rules.filter((r) => r.rule !== "HourlyRateNew").map((r) => {
    const f = r.rule === "HourlyRate" && fresh.find((x) => norm(x.area) === norm(r.area) && isNew(x) && Number(x.value) > 0);
    return f ? { ...r, value: f.value, notes: `AED per hour. ${AD_PRICE_NOTE} ${r.value}` } : r;
  });
}
const AD_PRICE_NOTE = "Only if the customer says he saw our ad with the old price, this booking may be at";

function loadPrices(rows, customer) {
  const all = rows.slice(1).filter((r) => r[0]).map(([rule, area = "", value = "", notes = ""]) => ({ rule, area, value, notes }));
  const rules = rulesFor(all, customer);
  const num = (r) => Number(String(r.value).trim());
  const one = (name) => num(rules.find((r) => r.rule === name) || {});
  const hourly = rules.filter((r) => r.rule === "HourlyRate").map((r) => ({ area: r.area, rate: num(r), adRate: r.notes.includes(AD_PRICE_NOTE) ? Number(r.notes.match(/(\d+)$/)[1]) : null })).filter((r) => r.rate > 0);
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
  const fromAd = !!(exact && exact.adRate && rate === exact.adRate && input.ad_price === true);
  if (!special && !fromAd && !(rate >= min && rate <= base)) {
    return { error: `hourly_price for ${input.price_area} must be ${min === base ? base : `between ${min} and ${base}`}` };
  }
  return { rate, base, special, fromAd };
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
const testRow = (r) => /^test/i.test(r.Status);
const pendingRow = (r) => /pending/i.test(r.Status); // waiting for the driver's OK; still holds the worker
// Settings DriverConfirm: off (default) | today | all. The booking is confirmed only after the driver accepts it.
// With "today", bookings that start at DriverConfirmFrom (17:00) or later are asked on any date.
const needsDriverOk = (cfg, start, now) => /^all$/i.test(cfg.DriverConfirm || "") ||
  (/^today$/i.test(cfg.DriverConfirm || "") && (dayOf(start) === dayOf(now) || start % DAY >= (parseTime(cfg.DriverConfirmFrom) || 17 * 60)));
const quiet = (now) => now % DAY >= QUIET[0] || now % DAY < QUIET[1];
// Settings TestWhatsApp: numbers whose bookings are tests (Status Test: no driver message, no worker held).
const isTest = (cfg, phone) => !!phone && String(cfg.TestWhatsApp || "").split(/[\s,;]+/).map(normPhone).includes(phone);

// When the driver sets off (owner, 27/12): half an hour before inside MBZ, an hour before elsewhere.
const leaveAt = (start, area, far = 60) => start - (inMBZ(area) ? 30 : far);
const inMBZ = (area) => /بن زايد|\bmbz\b|moham+ed bin zayed/i.test(area || "");
// Minutes between two bookings of the same worker, by where they are.
function gapMin(a, b, far = []) {
  if ([a, b].some((x) => far.some((f) => norm(x).includes(norm(f))))) return BUFFER_FAR;
  return inMBZ(a) && inMBZ(b) ? BUFFER_MBZ : BUFFER_MIN;
}
// Does a booking from s to e in this area clash with blocker b? Bookings carry their area; leave and days off do not.
function clashes(b, s, e, area, far) {
  const before = b.booking ? gapMin(b.area, area, far) : BUFFER_MIN;
  const after = b.booking ? before : 0;
  return s < b.e + after && e + before > b.s;
}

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

// WorkerID -> [{ s, e, booking, area }]: times she is taken; clashes() adds the travel gap.
function blockers(tabs, idx) {
  const out = new Map(idx.workers.map((w) => [w.WorkerID, []]));
  const add = (key, s, e, more) => {
    const w = idx.find(key);
    if (w) out.get(w.WorkerID).push({ s, e, ...more });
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
  const booked = (date, time, hours, who, area) => {
    const s = parseDate(date) + parseTime(time);
    const h = Number(hours) || 4; // blank hours in the sheet: assume the usual 4
    if (!isNaN(s) && h > 0) for (const t of tokens(who)) add(t, s, s + h * 60, { booking: true, area });
  };
  for (const r of records(tabs.Schedule)) if (!cancelled(r.BookingStatus)) booked(r.BookingDate, r.BookingTime, r.Hours, r.WorkerIDs, r.Area);
  for (const r of records(tabs.BotBookings)) {
    if (cancelled(r.Status) || testRow(r)) continue;
    const { start, end } = span(r);
    if (isNaN(start) || isNaN(end)) continue;
    for (const t of tokens(r.AssignedWorker)) {
      const done = finishedAt(r, t);
      // Driver never confirmed: she is not available again that day until FinishedAt is filled.
      const unknown = r.DriverAlertedAt && !pendingRow(r) ? dayOf(end) + DAY : 0;
      add(t, start, done != null ? done : Math.max(end, unknown), { booking: true, area: r.Area });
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
function plan(tabs, cfg, { start, hours, workers, preferred, usual, area, car = [], att }) {
  const idx = workerIndex(tabs);
  const busy = blockers(tabs, idx);
  // Today's attendance as the supervisor last gave it.
  if (att) {
    const block = (n, s) => idx.find(n) && busy.get(idx.find(n).WorkerID).push({ s, e: att.day + DAY });
    for (const n of att.off) block(n, att.day);
    for (const [n, t] of Object.entries(att.until)) block(n, att.day + t + BUFFER_MIN); // half day: the job must end by then
  }
  const far = tokens(cfg.FarAreas);
  const fits = (w, s) => !busy.get(w.WorkerID).some((b) => clashes(b, s, s + hours * 60, area, far));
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
  const near = start - nowMin() <= SOON ? car.map((n) => idx.find(n)) : [];
  const first = [requested, ...near, idx.find(usual)].filter((w) => w && free.includes(w));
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
  applyEnds(tabs, await loadEnds(env));
  const timeErr = timingError(slot, loadPrices(tabs.Prices), nowMin());
  if (timeErr) return { ok: false, error: timeErr };
  const c = findCustomer(tabs.Customers, senderPhone(body));
  const p = plan(tabs, settingsOf(tabs.Settings), { ...slot, area: input.area, preferred: input.preferred_worker, usual: c && c.PreferredWorker, car: await carNow(env), att: await attendance(env) });
  return p.ok ? { ok: true, available: true } : p;
}

async function saveBooking(input, body, env) {
  const slot = validateSlot(input);
  if (!String(input.area || "").trim()) slot.errors.push("area is required");
  if (slot.errors.length) return { ok: false, error: "invalid_input", details: slot.errors };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, BOOKING_TABS);
  applyEnds(tabs, await loadEnds(env));
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  const phone = senderPhone(body);
  const customer = findCustomer(tabs.Customers, phone);
  const prices = loadPrices(tabs.Prices, customer);
  const timeErr = timingError(slot, prices, now);
  if (timeErr) return { ok: false, error: timeErr };
  // He already has a booking that day (often made by the owner himself): never write it a second time by mistake.
  const sameDay = ownBookings(tabs, phone, customer, now).filter((b) => dayOf(b.start) === slot.day);
  if (sameDay.length && input.extra_booking !== true) return { ok: false, error: "already_booked", bookings: sameDay.map(showBooking) };

  const sameDayLate = slot.day === dayOf(now) && now % DAY >= prices.sameDayFrom;
  const price = checkPrice(input, prices, { sameDayLate, botNote: customer && customer.BotNote });
  if (price.error) return { ok: false, error: "invalid_input", details: [price.error] };
  const p = plan(tabs, cfg, { ...slot, area: input.area, preferred: input.preferred_worker, usual: customer && customer.PreferredWorker, car: await carNow(env), att: await attendance(env) });
  if (!p.ok) return p;

  const header = tabs.BotBookings[0] || [];
  for (const col of ["BotBookingID", "Status", "AssignedWorker", "WorkersCount", "PaymentStatus", "Notes"]) {
    if (!header.includes(col)) throw new Error(`BotBookings header is missing ${col}`);
  }
  const b = { rate: price.rate, hours: slot.hours, workers: slot.workers, withTools: input.with_tools === true, waive: slot.workers === 1 && norm(input.price_area) === norm("Mohamed Bin Zayed City") && /مراعاة/.test(String(input.notes || "")) };
  const delivery = needsDelivery(b, prices) ? prices.deliveryFee : 0;
  const total = computeTotal(b, prices);
  const test = isTest(cfg, phone);
  const waitDriver = needsDriverOk(cfg, slot.start, now) && !(test && !cfg.TestDriverWhatsApp);
  const lang = input.language === "en" ? "en" : "ar";
  const notes = [
    test ? "تجربة" : "",
    waitDriver && input.preferred_worker ? `الزبون طلب ${p.assigned[0]}` : "",
    delivery ? `توصيل ${delivery}` : "",
    price.rate < price.base ? (price.special ? "سعر خاص" : price.fromAd ? "سعر الإعلان القديم" : "خصم") : "",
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
    Status: `${test ? "Test" : ""}${waitDriver ? `${test ? " " : ""}Pending` : test ? "" : "Confirmed"}`,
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

  if (waitDriver) {
    await kvPut(env, `lang:${values.BotBookingID}`, lang, 14 * 86400);
    const driver = await requestDriver(env, normPhone(test ? cfg.TestDriverWhatsApp : cfg.DriverWhatsApp), values);
    // Nobody would ever answer: tell the owner now instead of leaving the customer waiting.
    if (!driver.startsWith("sent")) await alertDriver(env, cfg, values, "Driver NOT asked", "A booking is waiting for the driver's OK but the message to him failed. Please call him.");
    return { ok: true, status: "Pending", total_aed: total, driver, night: quiet(now) };
  }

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
    ...(openHours(values) ? { hours: "open" } : { total_aed: total }),
    delivery_aed: delivery,
    tools_aed: b.withTools ? prices.toolsFee : 0,
    assigned_workers: p.assigned,
    payment_accounts: paymentAccounts(cfg),
    driver,
    owner_copy: owner,
    // Without this the model sometimes ended the chat right after saving and the customer never heard that he is booked.
    next_step: "The customer has NOT been told yet. Write him the confirmation message now. Call complete_task only together with it or after it." + (openHours(values) ? " Hours are open: say the bill comes after the work, give no number of hours and no total." : ""),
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
  if (["finish", "extend"].includes(input.kind)) return endAnswer(input, body, env);
  const status = { cancel: "Cancelled", change: "Changed" }[input.kind];
  const details = clean(input.details, 300);
  if (!status || !details) return { ok: false, error: "invalid_input", details: ["kind must be cancel, change, finish or extend; details is required for cancel and change"] };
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
  if (status === "Cancelled" && (r.Notes.includes(DRIVER_SENT) || pendingRow(r))) {
    const to = normPhone(testRow(r) ? cfg.TestDriverWhatsApp : cfg.DriverWhatsApp);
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
  const start = parseDate(v.BookingDate) + parseTime(v.BookingTime), leave = leaveAt(start, v.Area);
  return [
    `${fmtDateTime(start)} - ${leave <= nowMin() ? "leave NOW" : `leave at ${fmtTime(leave)}`}`,
    v.AssignedWorker,
    [v.Area, v.HouseNumber && `house ${v.HouseNumber}`].filter(Boolean).join(", "),
    v.LocationLink,
    openHours(v) ? "Open time" : String(v.Hours),
    `${v.HourlyPrice} AED`,
    v.Tools,
    v.CustomerPhone ? `+${normPhone(v.CustomerPhone)}` : "",
  ];
}
const driverText = (p) => ["New booking", ...DRIVER_LABELS.map((l, i) => `${l}: ${p[i] || "-"}`)].join("\n");
const ownerCopy = (env, cfg, v) => sendWA(env, normPhone(cfg.OwnerWhatsApp), TEMPLATES.driver, driverParams(v), driverText(driverParams(v)));

// ---------- Driver: buttons, updates, follow-up ----------

const refOf = (r) => String(r.BotBookingID).slice(-4).toUpperCase(); // short code shown on the buttons and typed by the driver
const EVENTS = { dropped_off: "Dropped off", finished: "Finished", extended: "Extended", accepted: "Accept", not_available: "Not available", yes: "Yes", no: "No" };

async function kvPut(env, key, value, ttl) {
  try { await env.KV.put(key, value, { expirationTtl: ttl }); } catch {}
}
async function kvGet(env, key) {
  try { return await env.KV.get(key); } catch { return null; }
}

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

// The booking is not confirmed yet: the driver accepts it, or says nobody is free.
function requestDriver(env, to, r) {
  const p = driverParams(r);
  const text = `Booking REQUEST, not confirmed yet\n${driverText(p).split("\n").slice(1).join("\n")}\nWorkers needed: ${r.WorkersCount}\nBooking code: ${refOf(r)}\nAre they available? If you can only come later, write the time. You can also write other names.`;
  return sendButtons(env, to, r, ["accepted", "not_available"], TEMPLATES.driverRequest, [p[0], p[1], p[2], String(r.WorkersCount), refOf(r)], text);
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
  notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, (testRow(r) ? "TEST " : "") + kind, `${r.CustomerName || "-"} +${normPhone(r.CustomerPhone)}`, `${refOf(r)} - ${r.BookingDate} ${r.BookingTime} - ${r.Area}`, details);

// ---------- Questions to the driver, and answers to the customer ----------

const SAY = {
  // A known customer gets one line, as the owner writes it; a new one also gets the accounts.
  confirmed: {
    ar: (b, t, moved, known) => `تم التأكيد، ${moved ? "العاملة بتوصل " : ""}الساعة ${t}${moved ? " تقريباً" : ""}.${known ? "" : `\nالدفع بعد الشغل كاش أو تحويل:\nبنك المارية: ${b.BankMaryahIBAN || "-"}\nADIB: ${b.BankADIBAccount || "-"}`}`,
    en: (b, t, moved, known) => `Confirmed, ${moved ? "she will arrive at about" : "at"} ${t}.${known ? "" : `\nPayment after the job, cash or transfer:\nAl Maryah Bank: ${b.BankMaryahIBAN || "-"}\nADIB: ${b.BankADIBAccount || "-"}`}`,
  },
  waiting: { ar: () => "بعدني أنتظر رد السايق، وأرد عليك أول ما يرد.", en: () => "Still waiting for the driver. I will tell you as soon as he answers." },
  none: { ar: () => "السموحة، ما في عاملة متوفرة هالوقت. أي وقت ثاني يناسبك؟", en: () => "Sorry, no worker is available at that time. Which other time suits you?" },
  today: { ar: (t) => `تقريباً بعد الساعة ${t} بيكون متوفر اليوم. يناسبك؟`, en: (t) => `A worker should be free today at about ${t}. Does that suit you?` },
  tomorrow: { ar: () => "السموحة، الزباين زادوا وقت اليوم وما في عاملة خلصت. نقدر نأجل الموعد لباجر، أي ساعة تناسبك؟", en: () => "Sorry, today's customers extended their time and no worker is free yet. Can we move it to tomorrow? What time suits you?" },
  car: { ar: (n) => `المتوفرات الحين: ${n}. منو تبا منهن؟`, en: (n) => `Available now: ${n}. Who would you like?` },
  other: { ar: () => "السموحة، العاملة اللي طلبتها مب متوفرة هالوقت. تبا وحدة ثانية؟", en: () => "Sorry, the worker you asked for is not available at that time. Would you like another one?" },
  arrived: { ar: () => "السايق وصل عندكم.", en: () => "The driver has arrived." },
  minutes: { ar: (m) => `السايق يوصلكم خلال ${m} دقيقة تقريبا.`, en: (m) => `The driver will reach you in about ${m} minutes.` },
  at: { ar: (t) => `السايق يوصلكم الساعة ${t} تقريبا.`, en: (t) => `The driver will reach you at about ${t}.` },
  yes: { ar: (n) => `نعم، ${n} متوفرة. أأكد لك الحجز؟`, en: (n) => `Yes, ${n} is available. Shall I confirm the booking?` },
  until: { ar: (n, t) => `${n} متوفرة لين الساعة ${t} بس. يناسبك؟`, en: (n, t) => `${n} is available only until ${t}. Is that fine?` },
  no: { ar: (n) => `السموحة، ${n} مب متوفرة. تبا وحدة ثانية؟`, en: (n) => `Sorry, ${n} is not available. Would you like another worker?` },
};
const plainTime = (min) => fmtTime(min).replace(/ [ap]m$/, "").replace(/:00$/, ""); // as the owner writes it: 3, 5:30
const arTime = (min) => fmtTime(min).replace(" am", " الصبح").replace(" pm", min % DAY < 15 * 60 ? " الظهر" : " المسا");
async function tellCustomer(env, to, text) {
  if (botOff(offCfg, to)) return "bot_off";
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  try {
    return (await waPost(env, to, { type: "text", text: { body: text } })).ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

// Open questions live in one KV list: [{ code, phone, kind, worker, label, lang, about, at, test, alerted }].
// shortcut: two questions in the same second can overwrite each other; the customer can simply ask again.
async function loadAsks(env) {
  try {
    return JSON.parse((await env.KV.get("asks")) || "[]").filter((q) => nowMin() - q.at < DAY);
  } catch {
    return [];
  }
}
const saveAsks = (env, asks) => env.KV.put("asks", JSON.stringify(asks), { expirationTtl: 2 * 86400 });
const openAsk = (q) => !q.answered && nowMin() - q.at < ASK_TTL;

// Workers in the car who are free now, from the driver's last answer.
async function carNow(env) {
  try {
    const c = JSON.parse((await env.KV.get("car")) || "null");
    return c && nowMin() - c.at < CAR_FRESH ? c.names : [];
  } catch {
    return [];
  }
}

// Attendance of today: { day, off: [names], until: { NAME: minutes }, askedAt, answered, alerted }. Yesterday's never counts.
const attKey = (test) => (test ? "attendance_test" : "attendance");
async function attendance(env, test = false) {
  const fresh = { day: dayOf(nowMin()), off: [], until: {} };
  try {
    const a = JSON.parse((await env.KV.get(attKey(test))) || "null");
    return a && a.day === fresh.day ? a : fresh;
  } catch {
    return fresh;
  }
}
const saveAttendance = (env, a, test) => env.KV.put(attKey(test), JSON.stringify(a), { expirationTtl: 2 * 86400 });

// The supervisor (Ashley) says who works today, who is off or absent and who works half a day.
// Later messages at any time of the day update earlier ones.
async function recordAttendance(input, env, tabs, cfg, test) {
  const idx = workerIndex(tabs);
  const bad = [];
  const names = (text) => tokens(text).flatMap((n) => {
    const w = idx.find(n);
    if (!w) bad.push(n);
    return w ? [w.ShortName] : [];
  });
  const working = names(input.worker);
  const absent = names(input.absent);
  const half = tokens(String(input.half_day || "").replace(/;/g, ",")).map((x) => {
    const m = x.match(/^(.+?)\s+(\d{1,2}:\d{2})$/);
    return { n: m ? names(m[1])[0] : null, t: m ? parseTime(m[2]) : NaN, x };
  });
  if (bad.length) return { ok: false, error: "worker_not_found", names: bad };
  if (half.some((h) => !h.n || isNaN(h.t))) return { ok: false, error: "invalid_input", details: ["half_day must be NAME HH:MM, comma separated"] };
  if (!working.length && !absent.length && !half.length && input.none !== true) return { ok: false, error: "names_required" };
  const a = await attendance(env, test);
  const here = [...working, ...half.map((h) => h.n)];
  a.off = [...new Set([...a.off.filter((n) => !here.includes(n)), ...absent])];
  for (const n of [...working, ...absent]) delete a.until[n];
  for (const h of half) a.until[h.n] = h.t;
  a.answered = true;
  await saveAttendance(env, a, test);

  // Bookings of today that lost their worker: the owner decides who goes instead.
  const now = nowMin();
  const day = [
    ...records(tabs.BotBookings).filter((x) => !cancelled(x.Status) && testRow(x) === test).map((x) => ({ who: x.AssignedWorker, ...span(x), area: x.Area })),
    ...(test ? [] : records(tabs.Schedule).filter((x) => !cancelled(x.BookingStatus)).map((x) => {
      const start = parseDate(x.BookingDate) + parseTime(x.BookingTime);
      return { who: x.WorkerIDs, start, end: start + (Number(x.Hours) || 4) * 60, area: x.Area };
    })),
  ].filter((b) => dayOf(b.start) === a.day && b.end > now);
  const affected = [...new Set(day.flatMap((b) => tokens(b.who).flatMap((t) => {
    const n = (idx.find(t) || {}).ShortName;
    return n && (a.off.includes(n) || b.end > a.day + (a.until[n] ?? DAY)) ? [`${n}: ${fmtTime(b.start)} ${b.area || ""}`.trim()] : [];
  })))];
  if (affected.length) {
    await notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, `${test ? "TEST " : ""}Worker absent, booking needs another`, "Supervisor", fmtDateTime(now), affected.join("; "));
  }
  const said = [...a.off, ...Object.keys(a.until), ...working];
  return { ok: true, event: "attendance", absent: a.off, half_day: Object.fromEntries(Object.entries(a.until).map(([n, t]) => [n, fmtTime(t)])), not_mentioned: working.length ? idx.workers.map((w) => w.ShortName).filter((n) => !said.includes(n)) : [], bookings_affected: affected.length };
}

// Settings MorningAsk: "08:00" asks SupervisorWhatsApp once a day; "08:00 test" asks the test driver number; blank is off.
async function morningAsk(env, cfg) {
  const test = /test/i.test(cfg.MorningAsk || "");
  const at = parseTime(String(cfg.MorningAsk || "").replace(/test/i, "").trim());
  const now = nowMin();
  if (isNaN(at) || now % DAY < at || now % DAY >= at + 180) return undefined; // more than 3 hours late: no point
  const a = await attendance(env, test);
  if (a.answered || a.alerted) return undefined;
  const alert = (what) => notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, `${test ? "TEST " : ""}Attendance not received`, "Supervisor", fmtDateTime(now), what);
  let res;
  if (!a.askedAt) {
    const to = normPhone(test ? cfg.TestDriverWhatsApp : cfg.SupervisorWhatsApp);
    const text = "Good morning. Who is working today, who is off, who is absent, and who is working only half day? Please write the names. If anything changes later, write it here.";
    res = (await inWindow(env, to)) && (await tellCustomer(env, to, text)) === "sent" ? "sent_text" : await sendWA(env, to, TEMPLATES.morning, [fmtDateTime(now).split(" ").slice(0, 2).join(" ")], text);
    a.askedAt = now;
    if (!res.startsWith("sent")) {
      await alert("The morning question to the supervisor failed. Please call her.");
      a.alerted = true;
    }
  } else if (now >= a.askedAt + MORNING_WAIT) {
    res = await alert("The supervisor did not answer who is working today.");
    if (res.startsWith("sent")) a.alerted = true;
  } else return undefined;
  await saveAttendance(env, a, test);
  return res;
}

// A customer wants to know when the driver arrives (kind eta), whether a named worker is free (kind worker), or who is free now (kind car).
async function askDriver(input, body, env) {
  const phone = senderPhone(body);
  if (!phone) return { ok: false, error: "not_allowed" };
  if (!["eta", "worker", "car", "today"].includes(input.kind)) return { ok: false, error: "invalid_input", details: ["kind must be eta, worker, car or today"] };
  const now = nowMin();
  if (quiet(now)) return { ok: false, error: "driver_off_hours" };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings", "Workers", "Customers"]);
  const cfg = settingsOf(tabs.Settings);
  const test = isTest(cfg, phone);
  const to = normPhone(test ? cfg.TestDriverWhatsApp : cfg.DriverWhatsApp);
  if (input.kind === "car") {
    const names = await carNow(env); // he said it within the hour: no need to ask him again
    if (names.length && !test) return { ok: true, available_now: names };
  }
  const asks = await loadAsks(env);
  const own = asks.filter((q) => q.phone === phone);

  let worker = "";
  let about;
  let question;
  if (input.kind === "worker") {
    const w = workerIndex(tabs).find(input.worker);
    if (!w) return { ok: false, error: "worker_not_found" };
    const start = parseDate(input.date) + parseTime(input.time);
    if (isNaN(start)) return { ok: false, error: "invalid_input", details: ["date YYYY-MM-DD and time HH:MM are required"] };
    if (start < now - 15) return { ok: false, error: "time_in_past" };
    worker = w.ShortName;
    about = `${worker}, ${fmtDateTime(start)}`;
    question = `Is ${worker} available on ${fmtDateTime(start)}? A customer is asking for her.`;
  } else if (input.kind === "today") {
    about = "any worker free later today";
    question = "Did customers extend today? Will any lady finish and be free today, and at what time? If nobody, we will move the customer to tomorrow.";
  } else if (input.kind === "car") {
    about = "workers in the car now";
    question = "Which ladies are with you in the car now and free? Please write the names.";
  } else {
    // The booking of today, else the saved address: bookings Badr took by hand are not in BotBookings.
    const b = mine(tabs.BotBookings, phone).filter((r) => parseDate(r.BookingDate) === dayOf(now)).at(-1);
    const c = findCustomer(tabs.Customers, phone);
    about = b ? [b.Area, b.HouseNumber && `house ${b.HouseNumber}`, b.BookingTime].filter(Boolean).join(", ") : c && c.Address;
    if (!about) return { ok: false, error: "no_booking" };
    question = `Where are you now? In how many minutes will you reach ${clean(about, 200)}? The customer is asking.`;
  }
  if (own.some((q) => openAsk(q) && q.kind === input.kind && q.worker === worker)) return { ok: true, already_asked: true };
  if (own.length >= ASKS_PER_DAY) return { ok: false, error: "too_many_questions" };

  let code;
  do code = Math.random().toString(36).slice(2, 6).toUpperCase(); while (code.length < 4 || asks.some((q) => q.code === code));
  const text = `${question}\nCode: ${code}`;
  const row = { BotBookingID: code };
  const params = [question, code];
  const sent = ["worker", "today"].includes(input.kind)
    ? await sendButtons(env, to, row, ["yes", "no"], TEMPLATES.driverAsk, params, text)
    : (await inWindow(env, to)) && (await tellCustomer(env, to, text)) === "sent" ? "sent_text" : await sendWA(env, to, TEMPLATES.driverAsk, params, text);
  if (!sent.startsWith("sent")) return { ok: false, error: "driver_not_reached" };
  asks.push({ code, phone, kind: input.kind, worker, label: clean(input.worker_label, 40) || worker, lang: input.language === "en" ? "en" : "ar", about, at: now, test });
  await saveAsks(env, asks);
  return { ok: true, asked: true };
}

// The driver answered a question: pass it on to the customer who asked.
async function answerAsk(input, env, cfg, test, idx) {
  const asks = await loadAsks(env);
  const code = String(input.code || "").trim().toUpperCase().slice(-4);
  const yesNo = input.event === "yes" || input.event === "no";
  const open = asks.filter((q) => openAsk(q) && !!q.test === test && (yesNo ? ["worker", "today"].includes(q.kind) : q.kind === input.event));
  let names = [];
  if (input.event === "car") {
    const ws = tokens(input.worker).map((n) => ({ n, w: idx.find(n) }));
    const bad = ws.filter((x) => !x.w).map((x) => x.n);
    if (bad.length) return { ok: false, error: "worker_not_found", names: bad };
    names = [...new Set(ws.map((x) => x.w.ShortName))];
    if (!names.length && input.none !== true) return { ok: false, error: "names_required" };
    if (!test) await kvPut(env, "car", JSON.stringify({ names, at: nowMin() }), 7200);
    if (!open.length) return { ok: true, event: "car", names }; // he told us without being asked
    // Everyone waiting gets the same answer.
    let told = 0;
    for (const q of open) {
      const list = q.lang === "ar" ? names.join("، ") : names.join(", ");
      if ((await tellCustomer(env, q.phone, names.length ? SAY.car[q.lang](list) : SAY.none[q.lang]())) === "sent") told++;
      q.answered = true;
    }
    await saveAsks(env, asks);
    if (told < open.length) await notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, `${test ? "TEST " : ""}Customer NOT told`, open.map((q) => `+${q.phone}`).join(", "), "workers in the car", "The driver answered but a message to a customer failed.");
    return { ok: true, event: "car", names, customer_told: told === open.length };
  }
  const hits = code ? open.filter((q) => q.code === code) : open;
  const list = (xs) => xs.map((q) => ({ code: q.code, kind: q.kind, about: q.about }));
  if (!hits.length) return { ok: false, error: "no_open_question", open_questions: list(open) };
  if (hits.length > 1) return { ok: false, error: "multiple_questions", open_questions: list(hits) };
  const q = hits[0];
  const time = input.time ? parseTime(input.time) : NaN;
  if (input.time && isNaN(time)) return { ok: false, error: "invalid_input", details: ["time must be HH:MM (24h)"] };
  const t = q.lang === "ar" ? arTime(time) : fmtTime(time);
  let text;
  if (q.kind === "today") {
    if (input.event === "yes" && isNaN(time)) return { ok: false, error: "time_required", question: { code: q.code, about: q.about } };
    text = input.event === "no" ? SAY.tomorrow[q.lang]() : SAY.today[q.lang](t);
  } else if (input.event === "no") text = SAY.no[q.lang](q.label);
  else if (input.event === "yes") text = isNaN(time) ? SAY.yes[q.lang](q.label) : SAY.until[q.lang](q.label, t);
  else {
    const m = Number(input.minutes);
    const given = input.minutes !== undefined && input.minutes !== null && input.minutes !== "";
    if (given && !(m >= 0 && m <= 240)) return { ok: false, error: "invalid_input", details: ["minutes must be 0-240"] };
    if (!given && isNaN(time)) return { ok: false, error: "eta_required", question: { code: q.code, about: q.about } };
    text = !given ? SAY.at[q.lang](t) : m === 0 ? SAY.arrived[q.lang]() : SAY.minutes[q.lang](Math.round(m));
  }
  const customer = await tellCustomer(env, q.phone, text);
  if (customer !== "sent") {
    await notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, `${q.test ? "TEST " : ""}Customer NOT told`, `+${q.phone}`, q.about, `The driver answered but the message to the customer failed: ${text}`);
  }
  q.answered = true;
  await saveAsks(env, asks);
  return { ok: true, event: input.event, about: q.about, customer_told: customer === "sent" };
}

// The driver accepted a booking request (perhaps with other names) or said nobody is free.
async function answerRequest(input, env, token, tabs, cfg, test) {
  const idx = workerIndex(tabs);
  const now = nowMin();
  const open = records(tabs.BotBookings).filter((r) => pendingRow(r) && testRow(r) === test && span(r).start >= now - 60);
  const code = String(input.code || "").trim().toUpperCase().slice(-4);
  const rows = code ? open.filter((r) => refOf(r) === code) : open;
  if (!rows.length) return { ok: false, error: "no_open_request", open_requests: open.map(brief) };
  if (rows.length > 1) return { ok: false, error: "multiple_requests", open_requests: rows.map(brief) };
  const r = rows[0];
  const header = tabs.BotBookings[0];
  const lang = (await kvGet(env, `lang:${r.BotBookingID}`)) === "en" ? "en" : "ar";
  const asked = (r.Notes.match(/الزبون طلب ([^|]+)/) || [])[1];
  let names = tokens(r.AssignedWorker);
  if (input.event === "accepted" && input.worker) {
    const ws = tokens(input.worker).map((n) => ({ n, w: idx.find(n) }));
    const bad = ws.filter((x) => !x.w).map((x) => x.n);
    if (bad.length) return { ok: false, error: "worker_not_found", names: bad, booking: brief(r) };
    names = [...new Set(ws.map((x) => x.w.ShortName))];
    if (names.length !== Number(r.WorkersCount || 1)) return { ok: false, error: "workers_count_mismatch", needed: Number(r.WorkersCount || 1), booking: brief(r) };
    // Same rule as the bot: nobody in two places. Her own hold on this row does not count.
    const busy = blockers({ ...tabs, Availability: [], Leave: [], BotBookings: tabs.BotBookings.filter((_, i) => i + 1 !== r._row) }, idx);
    const clash = names.filter((n) => busy.get(idx.find(n).WorkerID).some((b) => clashes(b, span(r).start, span(r).end, r.Area, tokens(cfg.FarAreas))));
    if (clash.length) return { ok: false, error: "worker_booked", names: clash, booking: brief(r) };
  }
  // "At 3": he can come, but later than asked. A bare 3 means the afternoon.
  let start = span(r).start;
  if (input.event === "accepted" && input.time) {
    let t = parseTime(input.time);
    if (isNaN(t)) return { ok: false, error: "invalid_input", details: ["time must be HH:MM"] };
    if (t < 7 * 60) t += 12 * 60;
    start = dayOf(start) + t;
  }
  const moved = start !== span(r).start;
  const swapped = asked && !names.some((n) => n.toUpperCase() === asked.trim().toUpperCase());
  const note = (t) => clean(`${r.Notes ? r.Notes + " | " : ""}${t}`, 1000);
  const to = normPhone(r.CustomerPhone);
  let customer;
  if (input.event === "not_available" || swapped) {
    await updateRow(token, header, r._row, { Status: "Cancelled", Notes: note(`السايق ${dubaiNow()}: ${swapped ? `${asked.trim()} مب متوفرة` : "ما في عاملات متوفرات"}`) });
    customer = await tellCustomer(env, to, asked ? SAY.other[lang]() : SAY.none[lang]());
  } else {
    await updateRow(token, header, r._row, { Status: test ? "Test" : "Confirmed", AssignedWorker: names.join(", "), ...(moved ? { BookingTime: fmtTime(start) } : {}), Notes: note(`السايق وافق ${dubaiNow()}${moved ? ` على الساعة ${fmtTime(start)} بدال ${r.BookingTime}` : ""} | ${DRIVER_SENT}`) });
    customer = await tellCustomer(env, to, SAY.confirmed[lang](cfg, plainTime(start), moved, !!r.CustomerID));
    await ownerCopy(env, cfg, { ...r, AssignedWorker: names.join(", "), BookingTime: fmtTime(start) });
  }
  if (customer !== "sent") await alertDriver(env, cfg, r, "Customer NOT told", `The driver answered (${input.event}) but the message to the customer failed. Please tell the customer.`);
  return { ok: true, event: input.event, code: refOf(r), confirmed: !(input.event === "not_available" || swapped), workers: names, customer_told: customer === "sent" };
}

// Other bookings of these workers that start before the new end plus the travel hour.
function nextConflicts(tabs, idx, row, workers, newEnd) {
  const { start } = span(row);
  const ids = new Set(workers.map((w) => (idx.find(w) || {}).WorkerID).filter(Boolean));
  const others = [
    ...records(tabs.Schedule).filter((r) => !cancelled(r.BookingStatus)).map((r) => ({ id: r.BookingID, who: r.WorkerIDs, area: r.Area, s: parseDate(r.BookingDate) + parseTime(r.BookingTime) })),
    ...records(tabs.BotBookings).filter((r) => !cancelled(r.Status) && !testRow(r)).map((r) => ({ id: r.BotBookingID, who: r.AssignedWorker, area: r.Area, s: span(r).start })),
  ];
  return others
    .filter((o) => o.id !== row.BotBookingID && o.s > start && o.s < newEnd + gapMin(row.Area, o.area))
    .flatMap((o) => tokens(o.who).map((t) => idx.find(t)).filter((w) => w && ids.has(w.WorkerID)).map((w) => `${w.ShortName}: ${fmtDateTime(o.s)}${o.area ? ` ${o.area}` : ""}`));
}

// The driver reports a drop-off, a finish or an extension. The sender's number decides who may do this, never the model.
async function driverUpdate(input, body, env) {
  const phone = senderPhone(body);
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings", "Workers", "Schedule"]);
  const cfg = settingsOf(tabs.Settings);
  const test = !!phone && phone !== normPhone(cfg.DriverWhatsApp) && phone === normPhone(cfg.TestDriverWhatsApp);
  // The supervisor reports attendance only; everything else is the driver's.
  const supervisor = !!phone && phone === normPhone(cfg.SupervisorWhatsApp) && input.event === "attendance";
  if (!phone || (!test && !supervisor && phone !== normPhone(cfg.DriverWhatsApp))) return { ok: false, error: "not_allowed" };
  await markSeen(env, phone);
  if (input.event === "arrived") return test ? { ok: false, error: "not_allowed" } : arrivedPhoto(input, env, cfg, token);
  if (["yes", "no", "eta", "car"].includes(input.event)) return answerAsk(input, env, cfg, test, workerIndex(tabs));
  if (input.event === "attendance") return recordAttendance(input, env, tabs, cfg, test);
  if (["accepted", "not_available"].includes(input.event)) return answerRequest(input, env, token, tabs, cfg, test);
  if (!["dropped_off", "finished", "extended"].includes(input.event)) return { ok: false, error: "invalid_input", details: ["event must be dropped_off, finished, extended, accepted, not_available, yes, no, eta, car, attendance or arrived"] };
  const header = tabs.BotBookings[0] || [];
  if (DRIVER_COLS.some((c) => !header.includes(c))) return { ok: false, error: "tracking_off" }; // columns not added yet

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
    return { ok: true, event: "finished", code: refOf(r), finished: done, finished_at: fmtTime(at), available_from: fmtTime(at + gapMin(r.Area, "")), still_working: left };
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

// ---------- Arrival photo: driver -> customer ----------

// { "<customer phone>@<booking start>": minute it was sent }
async function arrivals(env) {
  try { return JSON.parse((await env.KV.get("arrived")) || "{}"); } catch { return {}; }
}

// Customers with a booking in the sheets: phone -> Customers row (null when he is not in the tab yet).
function bookedPeople(tabs) {
  const people = new Map();
  const ids = new Set(records(tabs.Schedule).map((r) => r.CustomerID).filter(Boolean));
  for (const c of records(tabs.Customers)) if (ids.has(c.CustomerID) && normPhone(c.WhatsApp || c.Phone)) people.set(normPhone(c.WhatsApp || c.Phone), c);
  for (const b of records(tabs.BotBookings)) { const p = normPhone(b.CustomerPhone); if (p && !people.has(p) && !testRow(b) && !pendingRow(b)) people.set(p, null); }
  return people;
}

// ---------- End of the job: customer is asked 20 minutes before, the driver is told ----------

// { "<customer phone>@<booking start>": { end, asked, answer, told } }
async function loadEnds(env) {
  try { return JSON.parse((await env.KV.get("ends")) || "{}"); } catch { return {}; }
}
const saveEnds = (env, ends) => kvPut(env, "ends", JSON.stringify(Object.fromEntries(Object.entries(ends).filter(([, e]) => nowMin() - e.end < DAY))), 2 * 86400);

// An extension holds the worker longer: put it into the hours before availability is worked out.
function applyEnds(tabs, ends) {
  for (const name of ["Schedule", "BotBookings"]) {
    const h = tabs[name][0] || [];
    const col = h.indexOf("Hours");
    for (const r of records(tabs[name])) {
      const c = name === "Schedule" ? records(tabs.Customers).find((x) => r.CustomerID && x.CustomerID === r.CustomerID) : null;
      const phone = name === "Schedule" ? normPhone(c && (c.WhatsApp || c.Phone)) : normPhone(r.CustomerPhone);
      const start = parseDate(r.BookingDate) + parseTime(r.BookingTime);
      const e = ends[`${phone}@${start}`];
      if (e && e.extended) tabs[name][r._row - 1][col] = String((e.end - start) / 60);
    }
  }
}

const jobText = (b) => `${b.workers.join(", ") || "Ladies"} - ${String(b.area).split(" / ").pop()}`;
async function tellDriver(env, cfg, text) {
  const res = await tellCustomer(env, normPhone(cfg.DriverWhatsApp), text);
  if (res === "sent" && (await inWindow(env, normPhone(cfg.DriverWhatsApp)))) return "sent";
  await notifyOwner(env, cfg, "The driver may not have received this, please tell him", "-", "-", text);
  return res === "sent" ? "sent_unsure" : res;
}

// Scheduler, every 10 minutes.
async function endCheck(env, cfg, tabs, now) {
  const [came, ends] = [await arrivals(env), await loadEnds(env)];
  const out = [];
  for (const [phone, c] of bookedPeople(tabs)) for (const b of ownBookings(tabs, phone, c, now, came, ends)) {
    // Only a job that has started and has agreed hours; with open hours the customer calls when they are done.
    if (!b.arrived || !b.end || /pending|test/i.test(b.status) || dayOf(b.start) !== dayOf(now)) continue;
    const e = ends[b.key] || { end: b.end };
    if (!e.asked && !e.answer && now >= b.end - END_ASK && now < b.end) {
      const many = b.workers.length > 1;
      const res = await tellCustomer(env, phone, many ? `العاملات يخلصن الساعة ${arTime(b.end)}. تحبون تزيدون وقت؟` : `العاملة تخلص الساعة ${arTime(b.end)}. تحبون تزيدون وقت؟`);
      ends[b.key] = { ...e, end: b.end, asked: now };
      out.push(`asked:${res}`);
    } else if (e.asked && !e.answer && !e.told && now >= b.end) {
      const res = await tellDriver(env, cfg, `Time finished ${fmtTime(b.end)}: ${jobText(b)}\nCustomer did not answer about extra time. Please go and ask there.`);
      ends[b.key] = { ...e, told: now };
      out.push(`driver:${res}`);
    }
  }
  if (out.length) await saveEnds(env, ends);
  return out;
}

// The customer's answer: no more time (the driver picks up) or extra hours.
async function endAnswer(input, body, env) {
  const phone = senderPhone(body);
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, BOOKING_TABS);
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  const [came, ends] = [await arrivals(env), await loadEnds(env)];
  const c = findCustomer(tabs.Customers, phone);
  const jobs = ownBookings(tabs, phone, c, now, came, ends).filter((b) => dayOf(b.start) === dayOf(now) && (b.arrived || b.start <= now));
  if (jobs.length !== 1) return { ok: false, error: jobs.length ? "multiple_bookings" : "no_booking", bookings: jobs.map(showBooking) };
  const b = jobs[0];
  const e = ends[b.key] || {};
  if (input.kind === "finish") {
    if (e.answer === "finish") return { ok: true, status: "finish", already_noted: true };
    const at = input.now === true || !b.end ? now : b.end;
    const driver = await tellDriver(env, cfg, `Please pick up ${at <= now ? "NOW" : `at ${fmtTime(at)}`}: ${jobText(b)}\nCustomer says finished, no extra time.${c && c.LocationLink ? `\n${c.LocationLink}` : ""}`);
    ends[b.key] = { ...e, end: at, answer: "finish" };
    await saveEnds(env, ends);
    return { ok: true, status: "finish", ends_at: fmtTime(at), driver_notified: driver };
  }
  const hours = Number(input.hours);
  if (!(hours >= 0.5 && hours <= 8)) return { ok: false, error: "hours_required" };
  if (!b.end) return { ok: true, status: "open_hours" };
  const end = Math.max(b.end, now) + Math.round(hours * 60);
  const idx = workerIndex(tabs);
  const taken = blockers(tabs, idx);
  const busy = b.workers.filter((n) => idx.find(n) && taken.get(idx.find(n).WorkerID).some((x) => x.booking && x.s > b.start && x.s < end + gapMin(x.area, b.area)));
  if (busy.length) {
    const owner = await notifyOwner(env, cfg, "Customer wants extra time but the worker has another booking", `+${phone}`, `${fmtDateTime(b.start)} - ${b.area}`, `${busy.join(", ")}: +${hours}h until ${fmtTime(end)}`);
    return { ok: false, error: "worker_has_next_booking", workers: busy, owner_notified: owner };
  }
  // Asked again 20 minutes before the new end.
  ends[b.key] = { end, extended: true };
  await saveEnds(env, ends);
  const driver = await tellDriver(env, cfg, `EXTRA TIME +${hours}h: ${jobText(b)}\nNew finish time ${fmtTime(end)}. Please do not pick up before.`);
  // The new bill, when the old one and the rate are known: he usually asks for it in the same message.
  // Measured from the hours written next to the old bill, so it stays right if the sheet was updated in between.
  const extra = Math.round((end - b.from) / 30) / 2 - b.hours;
  const total = b.total && b.price && b.hours && b.workers.length ? b.total + extra * b.price * b.workers.length : undefined;
  return { ok: true, status: "extended", ends_at: fmtTime(end), total_aed: total, driver_notified: driver };
}

// Uploads the picture first: with a plain link Meta accepts the message and may fail to fetch it later, unseen.
async function sendPhoto(env, to, url, caption) {
  if (botOff(offCfg, to)) return "bot_off";
  if (!env.KAPSO_API_KEY || !to) return "not_configured";
  try {
    const pic = await fetch(url);
    const type = (pic.headers.get("content-type") || "").split(";")[0];
    if (!pic.ok || !/^image\/(jpeg|png|webp)$/.test(type)) return "failed_photo";
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", type);
    form.append("file", new Blob([await pic.arrayBuffer()], { type }), `house.${type.split("/")[1]}`);
    const up = await fetch(`https://api.kapso.ai/meta/whatsapp/v24.0/${BOT_PHONE_ID}/media`, { method: "POST", headers: { "X-API-Key": env.KAPSO_API_KEY }, body: form });
    const id = up.ok ? (await up.json()).id : null;
    const res = await waPost(env, to, { type: "image", image: { ...(id ? { id } : { link: url }), caption } });
    return res.ok ? "sent" : `failed_${res.status}`;
  } catch {
    return "failed";
  }
}

// The driver's photo of the house with the ladies' names goes to the customer whose booking it is, once.
// The booking is found by the names (or the place he wrote) among today's bookings around now; when unsure, nothing is sent.
async function arrivedPhoto(input, env, cfg, token) {
  const url = String(input.image_url || "").trim();
  if (!/^https:\/\/([a-z0-9-]+\.)*kapso\.ai\//i.test(url)) return { ok: false, error: "invalid_input", details: ["image_url must be the link of the photo he sent"] };
  const tabs = await readTabs(token, ["Customers", "Workers", "Schedule", "BotBookings"]);
  const idx = workerIndex(tabs);
  const now = nowMin();
  const said = tokens(input.worker);
  const known = said.map((n) => idx.find(n)).filter(Boolean).map((w) => w.ShortName);
  const place = norm(input.place);
  const came = await arrivals(env);
  const people = bookedPeople(tabs);
  const day = [];
  for (const [phone, c] of people) for (const b of ownBookings(tabs, phone, c, now, came)) {
    if (/pending|test/i.test(b.status) || dayOf(b.start) !== dayOf(now) || b.start < now - 180 || b.start > now + 120) continue;
    day.push({ ...b, phone, house: (c && c.HouseNumber) || "", hit: b.workers.filter((w) => known.includes(w)).length });
  }
  const show = (l) => l.map((b) => ({ workers: b.workers, area: b.area, start: fmtTime(b.start) }));
  const inPlace = (b) => place && (norm(b.area).includes(place) || norm(b.house) === place);
  let match = place ? day.filter(inPlace) : [];
  if (match.length !== 1) {
    const pool = match.length ? match : day;
    const best = Math.max(0, ...pool.map((b) => b.hit));
    match = best ? pool.filter((b) => b.hit === best) : [];
  }
  if (match.length !== 1) return { ok: false, error: match.length ? "multiple_bookings" : "no_open_booking", open_bookings: show(day.filter((b) => !b.arrived)) };
  const b = match[0];
  if (b.arrived) return { ok: true, event: "arrived", already_sent: true };
  const names = said.length ? said.map((n) => (idx.find(n) || { ShortName: n }).ShortName) : b.workers;
  const caption = names.map((n) => n.toLowerCase().replace(/(^|\s)\S/g, (x) => x.toUpperCase())).join(", ");
  const sent = await sendPhoto(env, b.phone, url, clean(`${caption} ${names.length > 1 ? "وصلو" : "وصلت"}`, 200));
  if (sent === "sent") await kvPut(env, "arrived", JSON.stringify({ ...Object.fromEntries(Object.entries(came).filter(([, at]) => now - at < DAY)), [`${b.phone}@${b.start}`]: now }), 2 * 86400);
  // WhatsApp drops it silently if the customer has not written for 24 hours, so the owner is told when that may be the case.
  const sure = sent === "sent" && (await inWindow(env, b.phone));
  const owner = sure ? undefined : await notifyOwner(env, cfg, sent === "sent" ? "Arrival photo sent, please check it reached the customer" : "Arrival photo NOT sent, please forward it", `+${b.phone}`, `${fmtDateTime(b.start)} - ${b.area}`, `Ladies: ${caption}`);
  return sent === "sent" ? { ok: true, event: "arrived", sent_to_customer: true, workers: names, area: b.area, owner_notified: owner } : { ok: false, error: "photo_not_sent", owner_notified: owner };
}

// Scheduler, every 5 minutes: ask the driver 15 minutes after the end, alert the owner 15 minutes after asking.
async function driverFollowup(body, env) {
  if (senderPhone(body)) return { ok: false, error: "not_allowed" };
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const tabs = await readTabs(token, ["BotBookings", "Settings", "Customers", "Workers", "Schedule"]);
  const header = tabs.BotBookings[0] || [];
  const cfg = settingsOf(tabs.Settings);
  const now = nowMin();
  const out = { ok: true, asked: [], alerted: [], waiting: [] };
  const morning = await morningAsk(env, cfg);
  if (morning) out.morning = morning;
  const ending = await endCheck(env, cfg, tabs, now);
  if (ending.length) out.ending = ending;
  // Requests and questions the driver has not answered: the owner hears once, outside the quiet hours.
  if (!quiet(now)) {
    for (const r of records(tabs.BotBookings).filter((x) => pendingRow(x))) {
      if (await kvGet(env, `late:${r.BotBookingID}`)) continue;
      if (now < Math.max(parseDateTime(r.CreatedAt), dayOf(now) + QUIET[1]) + REPLY_WAIT) continue; // night requests count from 07:00
      const res = await alertDriver(env, cfg, r, "Driver did not answer a booking request", `${r.AssignedWorker || "-"}. The customer is waiting for a confirmation.`);
      // The driver is reminded and the customer is not left in silence, even if the owner cannot be reached.
      await kvPut(env, `late:${r.BotBookingID}`, "1", 86400);
      if (!testRow(r)) {
        await tellDriver(env, cfg, `Please answer: ${r.AssignedWorker || `${r.WorkersCount} ladies`}, ${r.Area}, ${fmtTime(span(r).start)}. Booking ${refOf(r)}. Available? What time?`);
        await tellCustomer(env, normPhone(r.CustomerPhone), SAY.waiting[(await kvGet(env, `lang:${r.BotBookingID}`)) === "en" ? "en" : "ar"]());
      }
      out.waiting.push(`${refOf(r)}:${res}`);
    }
    const asks = await loadAsks(env);
    const late = asks.filter((q) => openAsk(q) && !q.alerted && now >= q.at + REPLY_WAIT);
    for (const q of late) {
      const res = await notifyOwner(env, { OwnerWhatsApp: cfg.DriverAlertWhatsApp || cfg.OwnerWhatsApp }, `${q.test ? "TEST " : ""}Driver did not answer a question`, `+${q.phone}`, q.about, q.kind === "eta" ? "The customer asked when the driver arrives." : q.kind === "car" ? "The customer asked who is available now." : q.kind === "today" ? "The customer wants a worker today; all may have been extended." : `The customer asked if ${q.worker} is available.`);
      if (res.startsWith("sent")) q.alerted = true;
      out.waiting.push(`${q.code}:${res}`);
    }
    if (late.length) await saveAsks(env, asks);
  }
  if (DRIVER_COLS.some((c) => !header.includes(c))) return { ...out, tracking: "off" }; // columns not added yet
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
