// Kapso function (Cloudflare Worker): the agent's save_booking and lookup_customer tools.
// Sheet: the bot-only spreadsheet (NOT the main AppSheet one). Reads Customers, appends to BotBookings. Never updates or deletes.
// Secret required: GOOGLE_SA_JSON (service account key JSON; only this sheet is shared with its email as Editor).

const SHEET_ID = "1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc";
// Prices come only from the Prices tab (HourlyRate rows, DeliveryThreshold, DeliveryFee, ToolsFee), read on every call.
const MIN_HOURS = 1;
const MAX_HOURS = 12;
const MAX_WORKERS = 10;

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
    const result = input.action === "lookup_customer" ? await lookupCustomer(body, env) : await saveBooking(input, body, env);
    return json(result);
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

// ---------- Customers ----------

// Sender phone comes from WhatsApp, never from the model, so a customer can only ever see their own record.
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

async function findCustomer(token, phone) {
  if (!phone) return null;
  const rows = (await sheets(token, `/values/${encodeURIComponent("Customers!A1:I")}`)).values || [];
  const h = rows[0] || [];
  const col = (name) => h.indexOf(name);
  const r = rows.slice(1).find((r) => normPhone(r[col("Phone")]) === phone || normPhone(r[col("WhatsApp")]) === phone);
  if (!r) return null;
  const v = (name) => String(r[col(name)] || "");
  return { id: v("CustomerID"), name: v("FullName"), address: v("Address"), house: v("HouseNumber"), location: v("LocationLink") };
}

async function lookupCustomer(body, env) {
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const [c, prices] = await Promise.all([findCustomer(token, senderPhone(body)), loadPrices(token)]);
  // No CustomerID, status or PreferredWorker: the model only gets what it may say back to this customer.
  const customer = c ? { found: true, customer_name: c.name, address: c.address, house_number: c.house, location_link: c.location } : { found: false };
  return { ok: true, ...customer, prices: prices.rules };
}

// ---------- Prices ----------

async function loadPrices(token) {
  const rows = (await sheets(token, `/values/${encodeURIComponent("Prices!A1:D")}`)).values || [];
  const rules = rows.slice(1).filter((r) => r[0]).map(([rule, area = "", value = "", notes = ""]) => ({ rule, area, value, notes }));
  const num = (r) => Number(String(r.value).trim());
  const rates = [...new Set(rules.filter((r) => r.rule === "HourlyRate").map(num).filter((n) => n > 0))];
  const one = (name) => num(rules.find((r) => r.rule === name) || {});
  const deliveryThreshold = one("DeliveryThreshold");
  const deliveryFee = one("DeliveryFee");
  const toolsFee = one("ToolsFee");
  // Refuse to price anything if the tab is broken; the agent hands off instead.
  if (!rates.length || !(deliveryThreshold >= 0) || !(deliveryFee >= 0) || !(toolsFee >= 0)) {
    throw new Error("Prices tab is missing HourlyRate, DeliveryThreshold, DeliveryFee or ToolsFee");
  }
  return { rules, rates, deliveryThreshold, deliveryFee, toolsFee };
}

// ---------- Booking ----------

const clean = (s, max) => String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

function validate(input, prices) { // prices: { rates }
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || "")) errors.push("date must be YYYY-MM-DD");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time || "")) errors.push("time must be HH:MM (24h)");
  const workers = Number(input.workers_count);
  const hours = Number(input.hours);
  const rate = Number(input.hourly_price);
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) errors.push(`workers_count must be 1-${MAX_WORKERS}`);
  if (!Number.isInteger(hours) || hours < MIN_HOURS || hours > MAX_HOURS) errors.push(`hours must be ${MIN_HOURS}-${MAX_HOURS}`);
  if (!prices.rates.includes(rate)) errors.push(`hourly_price must be one of ${prices.rates.join(", ")}`);
  if (!String(input.area || "").trim()) errors.push("area is required");
  return { errors, workers, hours, rate };
}

// Delivery applies when labour (rate x hours x workers, tools excluded) is below DeliveryThreshold.
const needsDelivery = ({ rate, hours, workers }, prices) => rate * hours * workers < prices.deliveryThreshold;

// Delivery and tools are per booking, not per worker.
function computeTotal(b, prices) {
  return b.rate * b.hours * b.workers + (needsDelivery(b, prices) ? prices.deliveryFee : 0) + (b.withTools ? prices.toolsFee : 0);
}

const pad = (n) => String(n).padStart(2, "0");
const ddmmyyyy = (iso) => iso.split("-").reverse().join("/"); // 2026-12-20 -> 20/12/2026
function ampm(hhmm) { // 17:00 -> 5:00 pm
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? "am" : "pm"}`;
}
function dubaiNow() { // UTC+4, no DST
  const d = new Date(Date.now() + 4 * 3600 * 1000);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

async function saveBooking(input, body, env) {
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const prices = await loadPrices(token);
  const { errors, workers, hours, rate } = validate(input, prices);
  if (errors.length) return { ok: false, error: "invalid_input", details: errors };

  const phone = senderPhone(body);
  const withTools = input.with_tools === true;
  const total = computeTotal({ rate, hours, workers, withTools }, prices);
  const header = ((await sheets(token, `/values/${encodeURIComponent("BotBookings!1:1")}`)).values || [[]])[0];
  if (!header.includes("BotBookingID")) throw new Error("BotBookings header row not found");
  const customer = await findCustomer(token, phone);

  const bookingId = `WA-${Date.now().toString(36).toUpperCase()}`;
  const notes = [
    workers > 1 ? `${workers} عاملات` : "",
    needsDelivery({ rate, hours, workers }, prices) ? `توصيل ${prices.deliveryFee}` : "",
    input.wants_discount === true ? "يطلب خصم" : "",
    input.address ? `العنوان: ${input.address}` : "",
    input.notes || "",
  ].filter(Boolean).join(" | ");
  const values = {
    BotBookingID: bookingId,
    CreatedAt: dubaiNow(),
    CustomerPhone: phone,
    // The bot never asks for a name: sheet name for known customers, else what the model passed, else the WhatsApp profile name.
    CustomerName: clean((customer && customer.name) || input.customer_name || waName(body), 80),
    CustomerID: customer ? customer.id : "",
    Area: clean(input.area, 80),
    HouseNumber: clean(input.house_number, 40),
    LocationLink: clean(input.location_link, 300),
    BookingDate: ddmmyyyy(input.date),
    BookingTime: ampm(input.time),
    Hours: hours,
    Tools: withTools ? "Yes" : "No",
    HourlyPrice: rate,
    TotalAmount: total,
    Status: "New",
    Notes: clean(notes, 300),
  };
  const row = header.map((h) => (h in values ? values[h] : ""));
  // RAW: stored exactly as sent, so dates stay DD/MM/YYYY text and customer text can never become a formula.
  await sheets(token, `/values/${encodeURIComponent("BotBookings!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: [row] }),
  });
  return { ok: true, booking_id: bookingId, total_aed: total, status: "New" };
}
