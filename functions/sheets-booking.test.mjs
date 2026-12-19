// Run: node functions/sheets-booking.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("./sheets-booking.js", import.meta.url), "utf8");
const header = ["BotBookingID", "CreatedAt", "CustomerPhone", "CustomerName", "CustomerID", "Area", "HouseNumber", "LocationLink", "BookingDate", "BookingTime", "Hours", "Tools", "HourlyPrice", "TotalAmount", "Status", "Notes"];
const customers = [
  ["CustomerID", "FullName", "Phone", "WhatsApp", "Address", "HouseNumber", "LocationLink", "Status", "PreferredWorker"],
  ["CUS001", "منيرة", "971506896868", "971506896868", "البطين - فلة 9", "9", "https://maps.app.goo.gl/a", "Active"],
  ["CUS002", "Other", "971555542215", "971555542215", "MBZ", "16", "https://maps.app.goo.gl/b", "Active", "WORKER NAME"],
];
const PRICES = [
  ["Rule", "Area", "Value", "Notes"],
  ["HourlyRate", "Mohamed Bin Zayed City", "35", "AED per hour"],
  ["HourlyRate", "Other Abu Dhabi areas", "45", ""],
  ["HourlyRate", "Same-day requests from 16:00 (any area, incl. MBZ)", "45", ""],
  ["CutOff", "Same-day after 19:30", "—", "Do not confirm"],
  ["StandardHours", "All", "4", "Reference only"],
  ["ToolsFee", "All", "50", ""],
  ["Discounts", "All", "No", ""],
  [],
  ["DeliveryFee", "All areas", "30", "once per booking"],
  ["DeliveryThreshold", "All areas", "120", "INTERNAL"],
];
let pricesTab = PRICES;
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return ok({ access_token: "tok", expires_in: 3600 });
  if (!url.includes("1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc")) throw new Error("wrong sheet " + url);
  if (url.includes(":append")) return ok({});
  if (url.includes("Customers")) return ok({ values: customers });
  if (url.includes("BotBookings")) return ok({ values: [header] });
  if (url.includes("Prices")) return ok({ values: pricesTab });
  throw new Error("unexpected fetch " + url);
};
const mod = new Function(`${src}; return { handler, computeTotal, validate, normPhone, ampm, ddmmyyyy };`)();
const appends = () => calls.filter((c) => c.url.includes(":append"));

// owner's examples: delivery only when labour (tools excluded) < 120, once per booking
const P = { deliveryThreshold: 120, deliveryFee: 30, toolsFee: 50 };
const T = (rate, hours, workers, withTools = false) => mod.computeTotal({ rate, hours, workers, withTools }, P);
assert.equal(T(45, 2, 1), 120); // 90 + 30 delivery
assert.equal(T(35, 2, 2), 140); // MBZ, 2 workers, no delivery
assert.equal(T(35, 4, 1), 140); // MBZ 4h
assert.equal(T(45, 4, 1, true), 230); // Khalidiya 4h + tools
assert.equal(T(45, 4, 1), 180); // same-day MBZ at 45
assert.equal(T(35, 3, 1), 135); // 105 < 120 -> +30
assert.equal(T(35, 3, 1, true), 185); // tools don't count toward the 120
assert.equal(mod.computeTotal({ rate: 30, hours: 4, workers: 1 }, P), 120); // exactly 120 -> no delivery

// formats the sheet expects
assert.equal(mod.normPhone("+971 50 689 6868"), "971506896868");
assert.equal(mod.normPhone("0506896868"), "971506896868");
assert.equal(mod.normPhone("00971506896868"), "971506896868");
assert.equal(mod.ampm("09:00"), "9:00 am");
assert.equal(mod.ampm("17:30"), "5:30 pm");
assert.equal(mod.ampm("00:15"), "12:15 am");
assert.equal(mod.ampm("12:00"), "12:00 pm");
assert.equal(mod.ddmmyyyy("2026-12-05"), "05/12/2026");

// validation
const tab = { rates: [35, 45] };
assert.ok(mod.validate({ date: "2026-1-2", time: "25:00", workers_count: 0, hours: 0, hourly_price: 30 }, tab).errors.length >= 6);
assert.deepEqual(mod.validate({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 2, hourly_price: 45, area: "x" }, tab).errors, [], "under 4h is allowed");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { GOOGLE_SA_JSON: JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
const call = async (input, extra = {}) => (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ input, ...extra }) }), env)).json();
const from = (phone) => ({ execution_context: { context: { phone_number: phone } } });

// lookup: only the sender's own record, never worker or internal fields
const me = await call({ action: "lookup_customer" }, from("+971506896868"));
const { prices, ...meCustomer } = me;
assert.deepEqual(meCustomer, { ok: true, found: true, customer_name: "منيرة", address: "البطين - فلة 9", house_number: "9", location_link: "https://maps.app.goo.gl/a" });
assert.equal(prices.length, 9, "price rules come straight from the tab, blank rows skipped");
assert.deepEqual(prices[0], { rule: "HourlyRate", area: "Mohamed Bin Zayed City", value: "35", notes: "AED per hour" });
const other = await call({ action: "lookup_customer", phone: "971555542215" }, from("+971500000000"));
assert.equal(other.found, false, "model-supplied phone must be ignored");
assert.ok(!JSON.stringify(other).includes("971555542215") && !JSON.stringify(other).includes("WORKER"));
assert.equal((await call({ action: "lookup_customer" })).found, false, "no sender, no data");

const bad = await call({ date: "2026-12-20", time: "17:00", workers_count: 1, hours: 4, hourly_price: 20, customer_name: "Ali", area: "Khalidiya" });
assert.equal(bad.error, "invalid_input");
assert.ok(!calls.some((c) => c.url.includes(":append")), "invalid input must not write");
calls.length = 0;
const short = await call({ date: "2026-12-20", time: "17:00", workers_count: 1, hours: 2, hourly_price: 45, area: "Khalidiya", wants_discount: true }, from("971521000000"));
assert.equal(short.ok, true, JSON.stringify(short));
assert.equal(short.total_aed, 120, "labour 90 < 120 pays DeliveryFee");
assert.equal(JSON.parse(appends().at(-1).init.body).values[0][header.indexOf("Notes")], "توصيل 30 | يطلب خصم");

const ok = await call(
  { date: "2026-12-20", time: "09:00", workers_count: 2, hours: 4, hourly_price: 45, with_tools: true, customer_name: "=cmd()", area: "البطين", address: "فلة 9", house_number: "9", location_link: "https://maps.google.com/?q=24.3,54.5" },
  from("+971506896868"),
);
assert.equal(ok.ok, true, JSON.stringify(ok));
assert.equal(ok.total_aed, 45 * 4 * 2 + 50); // 360 >= 120: no delivery
const append = appends().at(-1);
assert.ok(append.url.includes("BotBookings") && append.url.includes("valueInputOption=RAW") && append.url.includes("INSERT_ROWS"));
const row = JSON.parse(append.init.body).values[0];
const get = (h) => row[header.indexOf(h)];
assert.equal(row.length, header.length);
assert.ok(get("BotBookingID").startsWith("WA-"));
assert.match(get("CreatedAt"), /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
assert.equal(get("CustomerPhone"), "971506896868");
assert.equal(get("CustomerName"), "منيرة"); // known customer: name from the sheet, not the model
assert.equal(get("CustomerID"), "CUS001");
assert.equal(get("Area"), "البطين");
assert.equal(get("BookingDate"), "20/12/2026");
assert.equal(get("BookingTime"), "9:00 am");
assert.equal(get("Tools"), "Yes");
assert.equal(get("HourlyPrice"), 45);
assert.equal(get("TotalAmount"), 410);
assert.equal(get("Status"), "New");
assert.equal(get("Notes"), "2 عاملات | العنوان: فلة 9");
assert.ok(!calls.some((c) => /:clear|batchUpdate/i.test(c.url) || /DELETE|PUT|PATCH/.test(c.init.method || "")), "append-only");

// new customer, no name asked: falls back to WhatsApp profile name; RAW keeps "=..." as plain text
await call(
  { date: "2026-12-20", time: "10:00", workers_count: 1, hours: 4, hourly_price: 35, with_tools: false, area: "MBZ" },
  { execution_context: { context: { phone_number: "971521000000" } }, whatsapp_context: { conversation: { contact_name: "=Nahyan" } } },
);
const row2 = JSON.parse(appends().at(-1).init.body).values[0];
assert.equal(row2[header.indexOf("CustomerName")], "=Nahyan");
assert.equal(row2[header.indexOf("CustomerID")], "");
console.log("name fallback ok");

// the tab is the only source: change it and the function follows
pricesTab = PRICES.map((r) => (r[1] === "Mohamed Bin Zayed City" ? [r[0], r[1], "40", r[3]] : r[0] === "ToolsFee" ? ["ToolsFee", "All", "60", ""] : r[0] === "DeliveryFee" ? ["DeliveryFee", "All", "25", ""] : r[0] === "DeliveryThreshold" ? ["DeliveryThreshold", "All", "150", ""] : r));
assert.equal((await call({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 4, hourly_price: 35, area: "MBZ" }, from("971521000000"))).error, "invalid_input");
const r40 = await call({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 3, hourly_price: 40, with_tools: true, area: "MBZ" }, from("971521000000"));
assert.equal(r40.total_aed, 40 * 3 + 25 + 60); // 120 < 150 -> delivery

// broken tab: refuse, never write a guessed price
pricesTab = [PRICES[0]];
const before = appends().length;
const broken = await call({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 4, hourly_price: 45, area: "MBZ" }, from("971521000000"));
assert.equal(broken.error, "internal_error");
assert.equal(appends().length, before);
assert.ok(!calls.some((c) => /:clear|batchUpdate/i.test(c.url) || /DELETE|PUT|PATCH/.test(c.init.method || "")), "append-only");

console.log("all tests passed");
