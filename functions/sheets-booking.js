// Kapso function (Cloudflare Worker): the agent's save_booking tool.
// Appends ONE booking request row (BookingStatus=Pending) to the Bookings tab. Never reads other tabs, never updates or deletes.
// Secret required: GOOGLE_SA_JSON (service account key JSON; the sheet is shared with its email as Editor).

const SHEET_ID = "1QYnAhRYsJxpzAboldls2vwTOMsRhUcGxfYLfdJPyjXE";
const ALLOWED_RATES = [35, 45]; // MBZ city 35, everywhere else 45 (prompt section 4)
const DELIVERY_FEE_UNDER_4H = 30;
const TOOLS_FEE = 50;
const MIN_HOURS = 2;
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
    return json(await saveBooking(body.input || {}, body, env));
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

// ---------- Booking ----------

// Blocks spreadsheet formula injection from customer-provided text.
const clean = (s, max) => String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").trim().slice(0, max).replace(/^[=+\-@]/, "'$&");

function validate(input) {
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || "")) errors.push("date must be YYYY-MM-DD");
  if (!/^\d{2}:\d{2}$/.test(input.time || "")) errors.push("time must be HH:MM (24h)");
  const workers = Number(input.workers_count);
  const hours = Number(input.hours);
  const rate = Number(input.hourly_price);
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) errors.push(`workers_count must be 1-${MAX_WORKERS}`);
  if (!Number.isInteger(hours) || hours < MIN_HOURS || hours > MAX_HOURS) errors.push(`hours must be ${MIN_HOURS}-${MAX_HOURS}`);
  if (!ALLOWED_RATES.includes(rate)) errors.push(`hourly_price must be one of ${ALLOWED_RATES.join(", ")}`);
  for (const f of ["customer_name", "area", "address"]) if (!String(input[f] || "").trim()) errors.push(`${f} is required`);
  return { errors, workers, hours, rate };
}

function computeTotal({ rate, hours, workers, withTools }) {
  return rate * hours * workers + (hours < 4 ? DELIVERY_FEE_UNDER_4H : 0) + (withTools ? TOOLS_FEE : 0);
}

async function saveBooking(input, body, env) {
  const { errors, workers, hours, rate } = validate(input);
  if (errors.length) return { ok: false, error: "invalid_input", details: errors };

  // Phone comes from WhatsApp, never from the model.
  const ctx = (body.execution_context && body.execution_context.context) || {};
  const conv = (body.whatsapp_context && body.whatsapp_context.conversation) || {};
  const phone = ctx.phone_number || conv.phone_number || "";

  const withTools = input.with_tools === true;
  const total = computeTotal({ rate, hours, workers, withTools });
  const token = await googleToken(env.GOOGLE_SA_JSON);
  const header = ((await sheets(token, `/values/${encodeURIComponent("Bookings!1:1")}`)).values || [[]])[0];
  if (!header.includes("BookingID")) throw new Error("Bookings header row not found");

  const bookingId = `WA-${Date.now().toString(36).toUpperCase()}`;
  const values = {
    CustomerName: clean(input.customer_name, 80),
    CustomerPhone: clean(phone, 20),
    CustomerAddress: clean(`${input.area} - ${input.address}`, 200),
    HouseNumber: clean(input.house_number, 40),
    CustomerLocation: clean(input.location_link, 300),
    CleaningMaterials: withTools ? "Yes" : "No",
    BookingDate: input.date, // ISO is parsed as a date by USER_ENTERED in any locale
    BookingTime: input.time,
    ServiceType: "تنظيف بالساعة",
    WorkersCount: workers,
    Hours: hours,
    Discount: 0,
    HourlyPrice: rate,
    MaterialsPrice: withTools ? TOOLS_FEE : 0,
    TotalAmount: total,
    PaymentStatus: "Unpaid",
    BookingStatus: "Pending",
    Notes: clean(`WhatsApp Agent${hours < 4 ? ` | توصيل ${DELIVERY_FEE_UNDER_4H}` : ""}${input.notes ? ` | ${input.notes}` : ""}`, 300),
    BookingID: bookingId,
  };
  const row = header.map((h) => (h in values ? values[h] : ""));
  await sheets(token, `/values/${encodeURIComponent("Bookings!A1")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ values: [row] }),
  });
  return { ok: true, booking_id: bookingId, total_aed: total, status: "Pending" };
}
