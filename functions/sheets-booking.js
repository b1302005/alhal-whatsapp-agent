// Kapso function (Cloudflare Worker): booking tools for the WhatsApp agent.
// Secret required: GOOGLE_SA_JSON (service account key JSON, shared as Editor on the sheet).
// Only reads AvailableSlots/Bookings and appends rows to Bookings. Never updates or deletes.

const SHEET_ID = "1QYnAhRYsJxpzAboldls2vwTOMsRhUcGxfYLfdJPyjXE";
const HOURLY_PRICE = 35; // 140 AED / 4 hours per worker
const MIN_HOURS = 4;
const MAX_HOURS = 12;
const MAX_WORKERS = 10;
const DAYS_AHEAD = 14;
const CANCELLED = ["cancelled", "canceled", "ملغي", "ملغى"];

let cachedToken = null; // { token, exp }

async function handler(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const input = body.input || {};
  try {
    const token = await googleToken(env.GOOGLE_SA_JSON);
    if (input.action === "list_slots") return json(await listSlots(token));
    if (input.action === "book") return json(await book(token, input, body));
    return json({ ok: false, error: "unknown_action" }, 400);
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

// ---------- Date helpers (Sheets serial numbers, Abu Dhabi time) ----------

const EPOCH = Date.UTC(1899, 11, 30);
const serialToIso = (n) => new Date(EPOCH + Math.floor(n) * 86400000).toISOString().slice(0, 10);
const isoToSerial = (iso) => Math.round((Date.parse(`${iso}T00:00:00Z`) - EPOCH) / 86400000);
function fracToHHMM(f) {
  const mins = Math.round((f % 1) * 1440);
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}
function todayAbuDhabiSerial() {
  return Math.floor((Date.now() + 4 * 3600000 - EPOCH) / 86400000);
}
const toNum = (v) => (typeof v === "number" ? v : parseFloat(v)) || 0;

// ---------- Availability ----------

async function loadAvailability(token) {
  const q = "valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER";
  const ranges = ["AvailableSlots!A2:C", "Bookings!A1:Z"].map((r) => `ranges=${encodeURIComponent(r)}`).join("&");
  const data = await sheets(token, `/values:batchGet?${ranges}&${q}`);
  const slotRows = data.valueRanges[0].values || [];
  const [header = [], ...bookingRows] = data.valueRanges[1].values || [];
  return computeAvailability(slotRows, header, bookingRows, todayAbuDhabiSerial());
}

// Pure function so it can be tested without network.
function computeAvailability(slotRows, header, bookingRows, todaySerial) {
  const col = (name) => header.indexOf(name);
  const [iDate, iTime, iCount, iStatus] = ["BookingDate", "BookingTime", "WorkersCount", "BookingStatus"].map(col);
  const booked = {};
  for (const r of bookingRows) {
    if (typeof r[iDate] !== "number" || typeof r[iTime] !== "number") continue;
    if (CANCELLED.includes(String(r[iStatus] || "").trim().toLowerCase())) continue;
    const k = `${serialToIso(r[iDate])} ${fracToHHMM(r[iTime])}`;
    booked[k] = (booked[k] || 0) + toNum(r[iCount]);
  }
  const slots = [];
  for (const [d, t, cap] of slotRows) {
    if (typeof d !== "number" || typeof t !== "number") continue;
    if (d < todaySerial || d > todaySerial + DAYS_AHEAD) continue;
    const date = serialToIso(d);
    const time = fracToHHMM(t);
    const free = toNum(cap) - (booked[`${date} ${time}`] || 0);
    if (free > 0) slots.push({ date, time, available_workers: free });
  }
  slots.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return { slots, header };
}

async function listSlots(token) {
  const { slots } = await loadAvailability(token);
  return { ok: true, slots, pricing: `${HOURLY_PRICE} AED per worker per hour, minimum ${MIN_HOURS} hours` };
}

// ---------- Booking ----------

// Blocks spreadsheet formula injection from customer-provided text.
const clean = (s, max) => String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").trim().slice(0, max).replace(/^[=+\-@]/, "'$&");

function validateBooking(input) {
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || "")) errors.push("date must be YYYY-MM-DD");
  if (!/^\d{2}:\d{2}$/.test(input.time || "")) errors.push("time must be HH:MM");
  const workers = Number(input.workers_count);
  const hours = Number(input.hours);
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) errors.push(`workers_count must be 1-${MAX_WORKERS}`);
  if (!Number.isInteger(hours) || hours < MIN_HOURS || hours > MAX_HOURS) errors.push(`hours must be ${MIN_HOURS}-${MAX_HOURS}`);
  if (!String(input.customer_name || "").trim()) errors.push("customer_name is required");
  if (!String(input.address || "").trim()) errors.push("address is required");
  return { errors, workers, hours };
}

async function book(token, input, body) {
  const { errors, workers, hours } = validateBooking(input);
  if (errors.length) return { ok: false, error: "invalid_input", details: errors };

  // Phone comes from WhatsApp, never from the model.
  const phone =
    (body.execution_context && body.execution_context.context && body.execution_context.context.phone_number) ||
    (body.whatsapp_context && body.whatsapp_context.conversation && body.whatsapp_context.conversation.phone_number) ||
    "";

  // shortcut: check-then-append is not atomic; two customers booking the last worker in the same second could overbook. Move to a lock (KV/Apps Script LockService) if volume grows.
  const { slots, header } = await loadAvailability(token);
  const slot = slots.find((s) => s.date === input.date && s.time === input.time);
  if (!slot) return { ok: false, error: "slot_not_available" };
  if (slot.available_workers < workers) return { ok: false, error: "not_enough_workers", available_workers: slot.available_workers };

  const bookingId = `WA-${Date.now().toString(36).toUpperCase()}`;
  const values = {
    CustomerName: clean(input.customer_name, 80),
    CustomerPhone: clean(phone, 20),
    CustomerAddress: clean(input.address, 200),
    HouseNumber: clean(input.house_number, 40),
    CustomerLocation: clean(input.location_link, 300),
    CleaningMaterials: input.cleaning_materials ? "Yes" : "No",
    BookingDate: input.date, // ISO is parsed as a date by USER_ENTERED in any locale
    BookingTime: input.time,
    ServiceType: clean(input.service_type || "تنظيف منزل", 60),
    WorkersCount: workers,
    Hours: hours,
    Discount: 0,
    HourlyPrice: HOURLY_PRICE,
    TotalAmount: HOURLY_PRICE * hours * workers,
    PaymentStatus: "Unpaid",
    BookingStatus: "Pending",
    Notes: clean(`WhatsApp Agent. ${input.notes || ""}`, 300),
    BookingID: bookingId,
  };
  const row = header.map((h) => (h in values ? values[h] : ""));
  await sheets(token, `/values/${encodeURIComponent("Bookings!A1")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: [row] }),
  });
  return {
    ok: true,
    booking_id: bookingId,
    date: input.date,
    time: input.time,
    workers_count: workers,
    hours,
    estimated_total_aed: values.TotalAmount,
    status: "Pending",
  };
}
