// Run: node functions/sheets-booking.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("./sheets-booking.js", import.meta.url), "utf8");
const BB_HEADER = ["BotBookingID", "CreatedAt", "CustomerPhone", "CustomerName", "CustomerID", "Area", "HouseNumber", "LocationLink", "BookingDate", "BookingTime", "Hours", "Tools", "HourlyPrice", "TotalAmount", "Status", "Notes", "AssignedWorker", "WorkersCount", "PaymentStatus", "PaymentMethod", "ReceiptLink", "PaymentConfirmedBy", "PaymentDate", "DroppedOffAt", "EndTime", "FinishedAt", "DriverAskedAt", "DriverAlertedAt"];
const PRICES = [
  ["Rule", "Area", "Value", "Notes"],
  ["HourlyRate", "Mohamed Bin Zayed City", "35", "AED per hour"],
  ["HourlyRate", "Other Abu Dhabi areas", "45", "Includes Shamkha, Bani Yas, Shakhbout"],
  ["HourlyRate", "Same-day requests from 16:00 (any area, incl. MBZ)", "45", "fixed - no discount"],
  ["CutOff", "Same-day after 19:30", "—", "Do not confirm"],
  ["StandardHours", "All", "4", "Worker-hours"],
  ["ToolsFee", "All", "50", ""],
  ["Discounts", "Only if customer negotiates", "Bani Yas / Shakhbout: min 40; Khalifa City: min 35", "Never same-day after 16:00"],
  [],
  ["DeliveryFee", "All areas", "30", "once per booking"],
];
const DRIVER = "971509143452";
const OWNER = "971508197010";
const freshTabs = () => ({
  Customers: [
    ["CustomerID", "FullName", "Phone", "WhatsApp", "Address", "HouseNumber", "LocationLink", "Status", "PreferredWorker", "BotNote"],
    ["CUS001", "منيرة", "971506896868", "971506896868", "البطين - فلة 9", "9", "https://maps.app.goo.gl/a", "Active", "", "سعر خاص 30 للساعة"],
    ["CUS002", "Other", "971555542215", "971555542215", "MBZ", "16", "https://maps.app.goo.gl/b", "Active", "CARA", "secret note"],
  ],
  Prices: PRICES,
  Settings: [["Key", "Value", "Notes"], ["DriverWhatsApp", DRIVER], ["OwnerWhatsApp", OWNER], ["SupervisorWhatsApp", "639071693999"], ["DriverDayBeforeTime", "21:00"], ["BankMaryahIBAN", "AE29"], ["BankADIBAccount", "2592"], ["FirstBookingTime", "08:00"], ["LastBookingTime", "20:00"]],
  Workers: [["WorkerID", "ShortName"], ["W1", "ANA"], ["W2", "BEA"], ["W3", "CARA"]],
  Availability: [["WorkerID", "ShortName", "WhatsApp", "Available", "Until"], ["W1", "ANA", "971500000001", "TRUE"], ["W2", "BEA", "971500000002", "TRUE"], ["", "", "", "FALSE"]],
  Leave: [["WorkerID", "StartDate", "EndDate", "Status"]],
  Schedule: [["BookingID", "BookingDate", "BookingTime", "Hours", "WorkerIDs", "BookingStatus", "Area", "CustomerID", "DepartureTime", "WorkStart", "WorkersCount", "HourlyPrice", "TotalAmount", "PaymentStatus", "Tools"]],
  BotBookings: [BB_HEADER],
});
let tabs = freshTabs();
let sendOk = { template: true, text: true };
const missingTemplates = new Set();
let photoType = "image/jpeg";
const calls = [];
const sends = [];
const NOW = (d, hh, mm = 0) => Date.UTC(2026, 11, d, hh - 4, mm); // Dubai wall time -> epoch ms
let now = NOW(19, 10);
Date.now = () => now;

globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  const ok = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return ok({ access_token: "tok", expires_in: 3600 });
  if (url.startsWith("https://api.kapso.ai/meta/whatsapp/")) {
    if (url.endsWith("/media")) return ok({ id: "MEDIA1" });
    const msg = JSON.parse(init.body);
    sends.push(msg);
    return ok({}, sendOk[msg.type] === false || (msg.template && missingTemplates.has(msg.template.name)) ? 400 : 200);
  }
  if (url.startsWith("https://app.kapso.ai/")) return { ok: true, status: 200, headers: new Headers({ "content-type": photoType }), arrayBuffer: async () => new ArrayBuffer(8) };
  if (!url.includes("1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc")) throw new Error("wrong sheet " + url);
  if (url.includes("/values:batchGet?")) {
    const names = [...new URL(url).searchParams.getAll("ranges")];
    return ok({ valueRanges: names.map((n) => ({ values: tabs[n] })) });
  }
  if (url.includes(":append")) {
    tabs.BotBookings.push(JSON.parse(init.body).values[0]);
    return ok({ updates: { updatedRange: `BotBookings!A${tabs.BotBookings.length}:W${tabs.BotBookings.length}` } });
  }
  if (url.endsWith("/values:batchUpdate")) {
    for (const d of JSON.parse(init.body).data) {
      const m = d.range.match(/^BotBookings!([A-Z]+)(\d+)$/);
      assert.ok(m, "updates only touch single BotBookings cells: " + d.range);
      tabs.BotBookings[+m[2] - 1][[...m[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1] = d.values[0][0];
    }
    return ok({});
  }
  throw new Error("unexpected fetch " + url);
};
const mod = new Function(`${src}; return { handler, computeTotal, loadPrices, checkPrice, normPhone, parseTime, parseDateTime, fmtTime, fmtDate, colName };`)();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { KAPSO_API_KEY: "k", GOOGLE_SA_JSON: JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
let hint; // lookup_customer's reminder to answer: checked on its own, left out of the exact comparisons
const call = async (input, extra = {}) => {
  const out = await (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ input, ...extra }) }), env)).json();
  if (input.action === "lookup_customer") { hint = out.next_step; delete out.next_step; }
  return out;
};
const from = (phone) => ({ execution_context: { context: { phone_number: phone } } });
const appends = () => calls.filter((c) => c.url.includes(":append"));
const lastRow = () => Object.fromEntries(BB_HEADER.map((h, i) => [h, tabs.BotBookings.at(-1)[i]]));
const booking = (over = {}) => ({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 4, hourly_price: 45, price_area: "Other Abu Dhabi areas", area: "البطين", extra_booking: true, ...over });

// ---- money: owner's examples; delivery once per booking when hours x workers < StandardHours
const P = { standardHours: 4, deliveryFee: 30, toolsFee: 50 };
const T = (rate, hours, workers, withTools = false) => mod.computeTotal({ rate, hours, workers, withTools }, P);
assert.equal(T(45, 3, 1), 165);
assert.equal(T(35, 2, 2), 140);
assert.equal(T(35, 4, 1), 140);
assert.equal(T(45, 4, 1, true), 230);
assert.equal(T(45, 1, 2), 120);

// ---- formats
assert.equal(mod.normPhone("+971 50 689 6868"), "971506896868");
assert.equal(mod.normPhone("0506896868"), "971506896868");
assert.equal(mod.parseTime("12:00 pm"), 720);
assert.equal(mod.parseTime("12:15 am"), 15);
assert.equal(mod.parseTime("9:00 am"), 540);
assert.equal(mod.parseTime("17:30"), 1050);
assert.equal(mod.parseTime("8:00:00"), 480);
assert.equal(mod.fmtTime(1050), "5:30 pm");
assert.equal(mod.fmtTime(15), "12:15 am");
assert.equal(mod.fmtDate(Date.UTC(2026, 11, 5) / 60000), "05/12/2026");
assert.equal(mod.parseDateTime("20/12/2026") - mod.parseDateTime("20/12/2026 00:00"), 1440, "a date-only Until lasts the whole day");
assert.deepEqual([0, 25, 26, 51, 52].map(mod.colName), ["A", "Z", "AA", "AZ", "BA"]);

// ---- prices from the tab
const prices = mod.loadPrices(PRICES);
assert.deepEqual(prices.floors, [{ name: "Bani Yas", min: 40 }, { name: "Shakhbout", min: 40 }, { name: "Khalifa City", min: 35 }]);
assert.equal(prices.sameDayFrom, 960);
assert.equal(prices.cutoff, 1170);
const price = (area, rate, o = {}) => mod.checkPrice({ price_area: area, hourly_price: rate }, prices, { sameDayLate: false, ...o });
assert.equal(price("Mohamed Bin Zayed City", 35).rate, 35);
assert.ok(price("Mohamed Bin Zayed City", 30).error);
assert.ok(price("Other Abu Dhabi areas", 40).error, "no discount in other areas");
assert.equal(price("Bani Yas", 40).rate, 40);
assert.ok(price("bani yas", 38).error);
assert.equal(price("Shakhbout", 45).base, 45);
assert.equal(price("Khalifa City", 35).rate, 35);
assert.ok(price("Khalifa City", 34).error);
assert.ok(price("Mars", 45).error.includes("Mohamed Bin Zayed City"));
assert.ok(price("Mohamed Bin Zayed City", 35, { sameDayLate: true }).error, "same-day after 16:00 is 45 even in MBZ");
assert.equal(price("Bani Yas", 45, { sameDayLate: true }).rate, 45);
assert.ok(price("Bani Yas", 40, { sameDayLate: true }).error, "no discount same-day after 16:00");
assert.equal(price("Other Abu Dhabi areas", 30, { botNote: "سعر خاص 30" }).special, true);

// ---- lookup: only the sender's own record + BotNote + bank accounts; never ID or PreferredWorker
const me = await call({ action: "lookup_customer" }, from("+971506896868"));
assert.deepEqual(
  { ...me, prices: undefined },
  { ok: true, found: true, customer_name: "منيرة", address: "البطين - فلة 9", house_number: "9", location_link: "https://maps.app.goo.gl/a", bot_note: "سعر خاص 30 للساعة", prices: undefined, payment_accounts: { BankMaryahIBAN: "AE29", BankADIBAccount: "2592" } },
);
assert.equal(me.prices.length, 8, "blank rows skipped");
const other = await call({ action: "lookup_customer", phone: "971555542215" }, from("+971500000000"));
assert.equal(other.found, false, "model-supplied phone must be ignored");
assert.ok(!/971555542215|CARA|secret|CUS/.test(JSON.stringify(other)));

// ---- availability: Schedule, BotBookings, Availability and Leave all block; 1h buffer after each booking
tabs.Schedule.push(["BK-1", "20/12/2026", "10:00 am", "4", "W1, JACKIE", "Confirmed", "x"]);
let a = await call({ action: "check_availability", date: "2026-12-20", time: "12:00", hours: 2, workers_count: 1, preferred_worker: "ana" }, from("971521000000"));
assert.deepEqual(a, { ok: false, error: "worker_unavailable", requested: "ANA", free_from: "Sun 20/12/2026 3:00 pm", alternatives: ["BEA", "CARA"] });
tabs.Availability.push(["W2", "BEA", "", "FALSE", ""]); // off until further notice
tabs.Leave.push(["W3", "19/12/2026", "20/12/2026", "Approved"]);
a = await call({ action: "check_availability", date: "2026-12-20", time: "12:00", hours: 2, workers_count: 1 }, from("971521000000"));
assert.deepEqual(a, { ok: false, error: "no_worker_available", next_available: "Sun 20/12/2026 3:00 pm" });
tabs.Availability[4] = ["W2", "BEA", "", "FALSE", "20/12/2026 13:00"];
assert.equal((await call({ action: "check_availability", date: "2026-12-20", time: "12:00", hours: 2, workers_count: 1 }, from("971521000000"))).error, "no_worker_available", "off until 13:00");
assert.equal((await call({ action: "check_availability", date: "2026-12-20", time: "13:00", hours: 2, workers_count: 1 }, from("971521000000"))).available, true);
assert.equal((await call({ action: "check_availability", date: "2026-12-20", time: "10:00", hours: 2, workers_count: 1, preferred_worker: "Zed" })).error, "worker_not_found");
assert.equal((await call({ action: "check_availability", date: "2026-12-19", time: "08:00", hours: 2, workers_count: 1 })).error, "time_in_past");
tabs = freshTabs();

// ---- invalid input never writes
assert.equal((await call(booking({ hourly_price: 20 }), from("971521000000"))).error, "invalid_input");
assert.equal((await call(booking({ date: "2026-1-2", hours: 0 }), from("971521000000"))).details.length, 2);
assert.equal(appends().length, 0);

await call({ action: "lookup_customer" }, from("971520000999")); assert.match(hint, /Write him a reply before complete_task/);
// ---- save: confirmed, worker assigned (usual worker first), unpaid, discount noted, driver waits for the nightly run
let r = await call(booking({ price_area: "Bani Yas", hourly_price: 40, hours: 2, with_tools: true, address: "فلة 3", location_link: "https://maps.google.com/?q=1,2" }), from("971555542215"));
assert.deepEqual(r, { ok: true, status: "Confirmed", total_aed: 40 * 2 + 30 + 50, delivery_aed: 30, tools_aed: 50, assigned_workers: ["CARA"], payment_accounts: { BankMaryahIBAN: "AE29", BankADIBAccount: "2592" }, driver: "scheduled", owner_copy: "sent", next_step: r.next_step });
assert.match(r.next_step, /confirmation message now/);
let row = lastRow();
assert.ok(row.BotBookingID.startsWith("WA-"));
assert.match(row.CreatedAt, /^19\/12\/2026 10:00$/);
assert.equal(row.CustomerID, "CUS002");
assert.equal(row.CustomerName, "Other");
assert.equal(row.BookingDate, "20/12/2026");
assert.equal(row.BookingTime, "10:00 am");
assert.equal(row.Status, "Confirmed");
assert.equal(row.AssignedWorker, "CARA");
assert.equal(row.WorkersCount, 1);
assert.equal(row.PaymentStatus, "Unpaid");
assert.equal(row.Notes, "توصيل 30 | خصم | العنوان: فلة 3");
assert.ok(appends().at(-1).url.includes("valueInputOption=RAW") && appends().at(-1).url.includes("INSERT_ROWS"));
assert.deepEqual(sends.map((x) => [x.to, x.template.name]), [[OWNER, "driver_booking"]], "owner gets the ready-to-forward copy; driver waits for the nightly run");

// the new booking now blocks CARA; two workers asked -> ANA and BEA
r = await call(booking({ time: "11:00", workers_count: 2, customer_name: "=cmd()" }), { ...from("971521000000"), whatsapp_context: { conversation: { contact_name: "Nahyan" } } });
assert.deepEqual(r.assigned_workers, ["ANA", "BEA"]);
assert.equal(lastRow().CustomerName, "=cmd()", "RAW keeps formulas as text");
assert.equal(lastRow().Notes, "");
r = await call(booking({ time: "12:00", preferred_worker: "CARA" }), from("971521000000"));
assert.equal(r.error, "worker_unavailable");
assert.equal(r.free_from, "Sun 20/12/2026 1:00 pm"); // 10:00 + 2h + 1h buffer
r = await call(booking({ time: "12:00" }), from("971521000000"));
assert.equal(r.error, "no_worker_available");

// BotNote special price
r = await call(booking({ date: "2026-12-21", hourly_price: 30 }), from("971506896868"));
assert.equal(r.total_aed, 120);
assert.equal(lastRow().Notes, "سعر خاص");
assert.equal(lastRow().CustomerName, "منيرة");

// ---- same day: driver gets it at once (template), Notes marked; worker numbers never messaged
sends.length = 0;
r = await call(booking({ date: "2026-12-19", time: "13:00", hourly_price: 35, price_area: "Mohamed Bin Zayed City" }), from("971521000000"));
assert.equal(r.driver, "sent_template");
assert.deepEqual(sends.map((x) => x.to), [OWNER, DRIVER]);
assert.equal(sends[0].template.name, "driver_booking");
assert.equal(sends[1].template.name, "driver_booking_buttons");
assert.equal(sends[1].template.components[0].parameters[8].text, lastRow().BotBookingID.slice(-4), "booking code in the driver message");
assert.deepEqual(sends[1].template.components.slice(1).map((c) => c.parameters[0].payload.split(":")[0]), ["dropped_off", "finished", "extended"]);
assert.deepEqual(sends[0].template.components[0].parameters.map((p) => p.text), ["Sat 19/12/2026 1:00 pm - leave at 12:00 pm", "ANA", "البطين", "-", "4", "35 AED", "No", "+971521000000"]);
assert.equal(lastRow().Notes, "أُرسل للسواق");

// template not approved yet -> plain text fallback
sendOk = { template: false, text: true };
r = await call(booking({ date: "2026-12-19", time: "13:00", hourly_price: 35, price_area: "Mohamed Bin Zayed City" }), from("971521000000"));
assert.equal(r.driver, "sent_as_text");
assert.ok(sends.at(-1).text.body.includes("Customer phone: +971521000000"));
sendOk = { template: true, text: true };

// same day after 16:00: 45 everywhere, no discount; after 19:30: team decides
now = NOW(19, 17);
assert.equal((await call(booking({ date: "2026-12-19", time: "18:00", hourly_price: 35, price_area: "Mohamed Bin Zayed City" }), from("971521000000"))).error, "invalid_input");
assert.equal((await call(booking({ date: "2026-12-19", time: "18:00", hourly_price: 45, price_area: "Mohamed Bin Zayed City" }), from("971521000000"))).ok, true);
now = NOW(19, 19, 45);
assert.equal((await call(booking({ date: "2026-12-19", time: "20:00" }), from("971521000000"))).error, "after_cutoff");

// ---- receipt: only the sender's own unpaid booking
const n = tabs.BotBookings.length;
assert.equal((await call({ action: "record_receipt", receipt_url: "https://api.kapso.ai/media/1" }, from("971599999999"))).error, "no_booking");
assert.equal((await call({ action: "record_receipt", receipt_url: "https://api.kapso.ai/media/1" }, from("971555542215"))).ok, true);
row = Object.fromEntries(BB_HEADER.map((h, i) => [h, tabs.BotBookings[1][i]]));
assert.deepEqual([row.PaymentStatus, row.PaymentMethod, row.ReceiptLink, row.PaymentDate], ["Paid", "Transfer", "https://api.kapso.ai/media/1", "19/12/2026 19:45"]);
assert.equal(tabs.BotBookings.length, n, "no new rows");

// ---- cancel/change: own upcoming booking only, owner alerted
now = NOW(19, 10);
sends.length = 0;
r = await call({ action: "update_booking", kind: "cancel", details: "سافرت" }, from("971555542215"));
assert.equal(r.status, "Cancelled");
assert.equal(r.owner_notified, "sent");
assert.equal(r.driver_notified, undefined);
assert.equal(tabs.BotBookings[1][BB_HEADER.indexOf("Status")], "Cancelled");
assert.ok(tabs.BotBookings[1][BB_HEADER.indexOf("Notes")].endsWith("إلغاء 19/12/2026 10:00: سافرت"));
assert.equal(sends[0].to, OWNER);
assert.equal(sends[0].template.name, "owner_alert");
assert.equal(sends[0].template.language.code, "en");
assert.equal(sends[0].template.components[0].parameters[0].text, "Booking cancelled");
assert.equal((await call({ action: "update_booking", kind: "cancel", details: "x" }, from("971555542215"))).error, "no_booking", "already cancelled");
assert.equal((await call({ action: "update_booking", kind: "change", details: "x" }, from("971521000000"))).error, "multiple_bookings");
assert.equal((await call({ action: "update_booking", kind: "change", details: "بدل 3 ساعات", booking_date: "2026-12-20" }, from("971521000000"))).status, "Changed");
assert.equal((await call({ action: "check_availability", date: "2026-12-20", time: "12:00", hours: 2, workers_count: 1, preferred_worker: "CARA" }, from("971521000000"))).available, true, "cancelled booking frees the worker");

// ---- nightly driver run: scheduler only, after DriverDayBeforeTime, once per booking
assert.equal((await call({ action: "driver_digest" }, from("971521000000"))).error, "not_allowed");
assert.equal((await call({ action: "driver_digest" })).skipped, "before_send_time");
now = NOW(19, 21, 5);
sends.length = 0;
r = await call({ action: "driver_digest" });
assert.deepEqual([r.due, r.sent], [0, 0], "tomorrow has only Changed/Cancelled rows");
tabs.BotBookings.push(BB_HEADER.map((h) => ({ BookingDate: "20/12/2026", BookingTime: "9:00 am", Hours: "3", Status: "Confirmed", AssignedWorker: "BEA", Area: "MBZ", HourlyPrice: "35", Tools: "No", CustomerPhone: "971521000000", Notes: "" })[h] || ""));
r = await call({ action: "driver_digest" });
assert.deepEqual([r.due, r.sent], [1, 1]);
assert.equal(sends.length, 1);
assert.equal(sends[0].to, DRIVER);
assert.equal((await call({ action: "driver_digest" })).due, 0, "never twice");
// a booking for tomorrow made after 21:00 goes straight to the driver
assert.equal((await call(booking({ time: "15:00" }), from("971521000000"))).driver, "sent_template");

// ---- TestWhatsApp: booking saved as Test, no driver message, worker not held, owner alert marked TEST
tabs.Settings.push(["TestWhatsApp", "0521788025"]);
sends.length = 0;
r = await call(booking({ date: "2026-12-21", time: "10:00" }), from("971521788025"));
assert.equal(r.status, "Confirmed");
assert.equal(r.driver, "test_owner_only");
assert.equal(lastRow().Status, "Test");
assert.ok(lastRow().Notes.startsWith("تجربة"));
assert.deepEqual(sends.map((x) => [x.to, x.template.name]), [[OWNER, "driver_booking"]], "test: owner sees the driver message, driver gets nothing");
const testWorker = lastRow().AssignedWorker;
assert.ok(!(await call({ action: "driver_digest" })).sent, "test rows never go to the driver");
r = await call(booking({ date: "2026-12-21", time: "10:00", preferred_worker: testWorker }), from("971521000000"));
assert.equal(r.ok, true, "a test booking does not hold the worker");
r = await call({ action: "update_booking", kind: "cancel", details: "test", booking_date: "2026-12-21" }, from("971521788025"));
assert.equal(r.status, "Cancelled");
assert.equal(sends.at(-1).template.components[0].parameters[0].text, "TEST Booking cancelled");

// ---- driver tracking
{
  const savedTabs = tabs;
  const kv = new Map();
  env.KV = { put: async (k, v) => void kv.set(k, v), get: async (k) => kv.get(k) ?? null };
  const TEST = "971521788025"; // stands in for the driver on Test bookings
  const ALERT = "971521788025";
  const CUST = "971521000000";
  const col = (row, h) => row[BB_HEADER.indexOf(h)];
  const drv = (input, phone = DRIVER) => call({ action: "driver_update", ...input }, from(phone));
  const reset = () => {
    tabs = freshTabs();
    tabs.Settings.push(["DriverAlertWhatsApp", ALERT]);
    kv.clear();
    sends.length = 0;
    now = NOW(22, 9);
  };
  const book = async (over = {}, phone = CUST) => {
    now += 1; // distinct booking ids
    const r = await call(booking({ date: "2026-12-22", time: "10:00", ...over }), from(phone));
    assert.equal(r.ok, true, JSON.stringify(r));
    return { row: tabs.BotBookings.at(-1), code: lastRow().BotBookingID.slice(-4) };
  };
  const free = async (worker, time) => (await call({ action: "check_availability", date: "2026-12-22", time, hours: 2, workers_count: 1, preferred_worker: worker }, from("971599000000"))).ok;

  // only the driver's own number; lookup says who he is and gives no prices
  reset();
  assert.equal((await drv({ event: "finished" }, CUST)).error, "not_allowed");
  assert.equal((await drv({ event: "finished" }, "")).error, "not_allowed");
  assert.equal((await call({ action: "lookup_customer" }, from(DRIVER))).role, "driver");

  // window: template before he writes, buttons with the code after, template again after 24h
  reset();
  let b = await book();
  assert.equal(sends.at(-1).type, "template");
  await call({ action: "lookup_customer" }, from(DRIVER));
  b = await book({ preferred_worker: "BEA" });
  const btn = sends.at(-1);
  assert.equal(btn.to, DRIVER);
  assert.deepEqual(btn.interactive.action.buttons.map((x) => x.reply.title), [`Dropped off ${b.code}`, `Finished ${b.code}`, `Extended ${b.code}`]);
  assert.ok(btn.interactive.action.buttons.every((x) => x.reply.title.length <= 20 && x.reply.id.endsWith(col(b.row, "BotBookingID"))));
  now += 24 * 3600e3;
  assert.equal((await call(booking({ date: "2026-12-23", time: "12:00" }), from(CUST))).driver, "sent_template");
  missingTemplates.add("driver_booking_buttons");
  assert.equal((await call(booking({ date: "2026-12-23", time: "12:00" }), from(CUST))).driver, "sent", "old template still delivers until the new one is approved");
  missingTemplates.clear();

  // dropped off, then finished early by button code: free one hour after the real finish
  reset();
  b = await book({ preferred_worker: "ANA" });
  now = NOW(22, 9, 50);
  assert.equal((await drv({ event: "dropped_off", code: b.code })).ok, true);
  assert.equal(col(b.row, "DroppedOffAt"), "22/12/2026 9:50 am");
  assert.equal((await drv({ event: "finished", code: b.code })).error, "no_open_booking", "cannot finish before it starts");
  now = NOW(22, 13);
  assert.equal(await free("ANA", "14:00"), false, "planned end 2 pm + 1h");
  let u = await drv({ event: "finished", code: b.code });
  assert.deepEqual([u.finished, u.finished_at, u.available_from, u.still_working], [["ANA"], "1:00 pm", "2:00 pm", []]);
  assert.equal(col(b.row, "FinishedAt"), "ANA @ 22/12/2026 1:00 pm");
  assert.equal(await free("ANA", "13:30"), false);
  assert.equal(await free("ANA", "14:00"), true);
  assert.equal((await drv({ event: "finished", code: b.code })).error, "already_finished", "second tap changes nothing");

  // free text by name: two bookings of the same worker -> ask which; unknown name -> ask; reported time
  reset();
  b = await book({ time: "09:30", hours: 1, preferred_worker: "ANA" });
  const b2 = await book({ time: "12:00", hours: 1, preferred_worker: "ANA" });
  now = NOW(22, 13, 30);
  u = await drv({ event: "finished", worker: "ana" });
  assert.equal(u.error, "multiple_bookings");
  assert.deepEqual(u.open_bookings.map((x) => x.code), [b.code, b2.code]);
  assert.equal((await drv({ event: "finished", worker: "Zed" })).error, "worker_not_found");
  assert.equal((await drv({ event: "finished" })).error, "multiple_bookings", "bare Finished with two open");
  assert.equal(col(b.row, "FinishedAt") || "", "");
  u = await drv({ event: "finished", worker: "Ana", code: b2.code, time: "13:10" });
  assert.equal(u.finished_at, "1:10 pm");
  assert.equal((await drv({ event: "finished", code: b.code, time: "15:00" })).error, "invalid_input", "future time");
  assert.equal((await drv({ event: "finished", worker: "Ana" })).code, b.code, "one left, no question");

  // two workers in one booking, one finishes first
  reset();
  b = await book({ workers_count: 2, hours: 2 });
  now = NOW(22, 11, 30);
  assert.deepEqual((await drv({ event: "finished", worker: "BEA" })).still_working, ["ANA"]);
  assert.equal(await free("BEA", "12:30"), true);
  assert.equal(await free("ANA", "12:30"), false);
  assert.deepEqual((await drv({ event: "finished" })).finished, ["ANA"]);

  // extension: asks hours, moves the end, conflict alert
  reset();
  b = await book({ hours: 2, preferred_worker: "ANA" });
  tabs.Schedule.push(["BK-9", "22/12/2026", "2:00 pm", "4", "W1", "Confirmed", "Yas"]);
  now = NOW(22, 11, 45);
  sends.length = 0;
  assert.equal((await drv({ event: "extended", code: b.code })).error, "hours_required");
  assert.equal((await drv({ event: "extended", code: b.code, hours: 20 })).error, "invalid_input");
  u = await drv({ event: "extended", code: b.code, hours: 1 });
  assert.deepEqual([u.new_end, u.conflict], ["1:00 pm", false], "1 pm + 1h travel = 2 pm exactly, no clash");
  assert.equal(sends.length, 0);
  u = await drv({ event: "extended", code: b.code, hours: 0.5 });
  assert.deepEqual([u.new_end, u.conflict, u.owner_notified], ["1:30 pm", true, "sent"]);
  assert.equal(sends[0].to, ALERT);
  assert.ok(sends[0].template.components[0].parameters[3].text.includes("ANA: Tue 22/12/2026 2:00 pm Yas"));
  assert.equal(col(b.row, "EndTime"), "22/12/2026 1:30 pm");
  assert.equal(col(b.row, "TotalAmount"), 45 * 2 + 30, "price is not touched");

  // follow-up: ask at +15, alert at +30, once each, then not available that day, tomorrow fine; late reply frees her
  reset();
  b = await book({ hours: 2, preferred_worker: "ANA" }); // ends 12:00
  const tick = async (h, m) => ((now = NOW(22, h, m)), (sends.length = 0), call({ action: "driver_followup" }));
  assert.equal((await call({ action: "driver_followup" }, from(DRIVER))).error, "not_allowed");
  assert.deepEqual((await tick(12, 14)).asked, []);
  assert.deepEqual((await tick(12, 15)).asked, [`${b.code}:sent_template`]);
  assert.equal(sends[0].template.name, "driver_finish_check");
  assert.deepEqual((await tick(12, 25)), { ok: true, asked: [], alerted: [], waiting: [] });
  assert.equal(await free("ANA", "13:00"), true, "not blocked until the alert");
  assert.deepEqual((await tick(12, 30)).alerted, [`${b.code}:sent`]);
  assert.equal(sends[0].to, ALERT);
  assert.equal(await free("ANA", "16:00"), false, "unconfirmed: not available today");
  assert.equal((await call({ action: "check_availability", date: "2026-12-23", time: "10:00", hours: 2, workers_count: 1, preferred_worker: "ANA" })).ok, true);
  assert.deepEqual(await tick(12, 35), { ok: true, asked: [], alerted: [], waiting: [] });
  assert.equal((await drv({ event: "finished", worker: "ANA" })).ok, true);
  assert.equal(await free("ANA", "16:00"), true);

  // extending after the question restarts the clock; the question uses buttons inside 24h
  reset();
  b = await book({ hours: 2, preferred_worker: "ANA" });
  await tick(12, 15);
  await drv({ event: "extended", code: b.code, hours: 1 });
  assert.deepEqual((await tick(12, 45)), { ok: true, asked: [], alerted: [], waiting: [] });
  assert.deepEqual((await tick(13, 15)).asked, [`${b.code}:sent_buttons`]);
  assert.deepEqual(sends[0].interactive.action.buttons.map((x) => x.reply.title), [`Finished ${b.code}`, `Extended ${b.code}`]);

  // failed question still leads to an alert; failed alert is retried; cancelled booking is left alone; typed-by-hand finish works
  reset();
  b = await book({ hours: 2, preferred_worker: "ANA" });
  sendOk = { template: false, text: false };
  await tick(12, 15);
  await tick(12, 30);
  assert.equal(col(b.row, "DriverAlertedAt") || "", "");
  sendOk = { template: true, text: true };
  assert.equal((await tick(12, 35)).alerted.length, 1);
  b.row[BB_HEADER.indexOf("FinishedAt")] = "22/12/2026 12:20 pm";
  assert.equal(await free("ANA", "13:30"), true);
  const c = await book({ time: "14:00", hours: 1, preferred_worker: "BEA" });
  c.row[BB_HEADER.indexOf("Status")] = "Cancelled";
  assert.deepEqual(await tick(15, 30), { ok: true, asked: [], alerted: [], waiting: [] });

  // test number plays the driver on Test bookings only; the real driver gets nothing
  reset();
  tabs.Settings.push(["TestWhatsApp", TEST], ["TestDriverWhatsApp", TEST]);
  b = await book({ hours: 2 }, TEST);
  assert.equal(col(b.row, "Status"), "Test");
  assert.deepEqual(sends.map((x) => x.to), [OWNER, TEST]);
  const real = await book({ hours: 2 });
  now = NOW(22, 11);
  assert.equal((await drv({ event: "finished", code: real.code }, TEST)).error, "no_open_booking", "test number cannot touch real bookings");
  assert.equal((await drv({ event: "finished", code: b.code })).error, "no_open_booking", "real driver does not see test bookings");
  assert.equal((await call({ action: "lookup_customer" }, from(TEST))).test_driver, true);
  await tick(12, 15);
  assert.deepEqual(sends.map((x) => x.to).sort(), [DRIVER, TEST].sort());
  await tick(12, 30);
  assert.ok(sends.some((x) => x.template.components[0].parameters[0].text.startsWith("TEST ")));
  assert.equal((await drv({ event: "finished" }, TEST)).ok, true);

  // cancellation: driver told only if he already has the booking; failure is raised to the owner; buttons on it are dead
  reset();
  const cancel = (date) => call({ action: "update_booking", kind: "cancel", details: "x", booking_date: date }, from(CUST));
  b = await book({ preferred_worker: "ANA", house_number: "25" });
  sends.length = 0;
  u = await cancel("2026-12-22");
  assert.deepEqual([u.owner_notified, u.driver_notified], ["sent", "sent"]);
  assert.deepEqual(sends.map((x) => [x.to, x.template.name]), [[OWNER, "owner_alert"], [DRIVER, "driver_booking_cancelled"]]);
  assert.deepEqual(sends[1].template.components[0].parameters.map((x) => x.text), ["Tue 22/12/2026 10:00 am", "ANA", "البطين, house 25", b.code]);
  now = NOW(22, 11);
  assert.equal((await drv({ event: "finished", code: b.code })).error, "no_open_booking");
  reset();
  await call({ action: "lookup_customer" }, from(DRIVER));
  b = await book();
  assert.equal((await cancel("2026-12-22")).driver_notified, "sent_text");
  assert.ok(sends.at(-1).text.body.startsWith("Booking CANCELLED") && sends.at(-1).text.body.includes(b.code));
  sends.length = 0;
  assert.equal((await call(booking({ date: "2026-12-26" }), from(CUST))).driver, "scheduled");
  sends.length = 0;
  u = await cancel("2026-12-26");
  assert.equal(u.driver_notified, undefined, "he never got it, so nothing to cancel");
  assert.deepEqual(sends.map((x) => x.to), [OWNER]);
  reset();
  b = await book();
  missingTemplates.add("driver_booking_cancelled");
  sendOk = { template: true, text: false };
  sends.length = 0;
  assert.ok((await cancel("2026-12-22")).driver_notified.startsWith("failed"));
  assert.equal(sends.at(-1).to, ALERT);
  assert.equal(sends.at(-1).template.components[0].parameters[0].text, "Driver NOT told about cancellation");
  missingTemplates.clear();
  sendOk = { template: true, text: true };

  // sheet without the new columns: bookings keep working, tracking refuses clearly
  reset();
  tabs.BotBookings = [BB_HEADER.slice(0, 23)];
  await book();
  assert.equal((await drv({ event: "finished" })).error, "tracking_off");
  assert.equal((await call({ action: "driver_followup" })).tracking, "off", "attendance still runs without the columns");
  sends.length = 0;
  tabs = savedTabs;
  now = NOW(19, 21, 5);
}

// ---- small studio in MBZ: owner waives delivery
r = await call(booking({ date: "2026-12-28", hours: 2, hourly_price: 35, price_area: "Mohamed Bin Zayed City", notes: "مراعاة استوديو" }), from("971521000000"));
assert.deepEqual([r.total_aed, r.delivery_aed], [70, 0]);

// ---- never message anyone but the driver and the owner
const workerPhones = new Set(freshTabs().Availability.map((x) => x[2]).filter(Boolean));
assert.ok(sends.every((s) => [DRIVER, OWNER].includes(s.to) && !workerPhones.has(s.to)));

// ==== driver confirmation, questions to the driver, workers in the car ====
{
  const kv = new Map();
  env.KV = { put: async (k, v) => void kv.set(k, v), get: async (k) => kv.get(k) ?? null };
  const CUST = "971521000000";
  const drv = (input) => call({ action: "driver_update", ...input }, from(DRIVER));
  const set = (k, v) => tabs.Settings.push([k, v]);
  const row = (i) => Object.fromEntries(BB_HEADER.map((h, j) => [h, tabs.BotBookings[i][j] ?? ""]));
  const toCust = () => sends.filter((x) => x.to === CUST).map((x) => x.text.body);
  const start = (mode) => { tabs = freshTabs(); set("DriverConfirm", mode); set("DriverAlertWhatsApp", OWNER); kv.clear(); sends.length = 0; now = NOW(20, 9); };
  sendOk = { template: true, text: true, interactive: true }; missingTemplates.clear();

  // off: exactly as before
  start("off");
  assert.equal((await call(booking({ time: "12:00" }), from(CUST))).status, "Confirmed");

  // today: held as Pending, driver asked, customer hears only after he accepts
  start("today");
  await drv({ event: "car", worker: "BEA" }); // opens his 24h window too
  sends.length = 0;
  let b = await call(booking({ time: "14:00" }), from(CUST));
  assert.equal(b.status, "Pending");
  assert.equal(b.assigned_workers, undefined);
  assert.equal(b.payment_accounts, undefined, "no bank details before confirmation");
  assert.equal(row(1).Status, "Pending");
  assert.deepEqual(sends.map((x) => x.to), [DRIVER]);
  assert.deepEqual(sends[0].interactive.action.buttons.map((x) => x.reply.title.slice(0, -5)), ["Accept", "Not available"]);
  assert.equal(tabs.BotBookings.length, 2);
  assert.ok(!(await call({ action: "check_availability", date: "2026-12-20", time: "14:00", hours: 4, workers_count: 3 }, from("971521999999"))).ok, "pending holds the worker");
  assert.equal((await call({ action: "driver_update", event: "accepted" }, from(CUST))).error, "not_allowed", "a customer cannot accept");
  assert.equal((await drv({ event: "accepted", worker: "ZED" })).error, "worker_not_found");
  assert.equal((await drv({ event: "accepted", worker: "ANA, BEA" })).error, "workers_count_mismatch");
  const acc = await drv({ event: "accepted", worker: "cara" });
  assert.ok(acc.confirmed && acc.customer_told);
  assert.deepEqual([row(1).Status, row(1).AssignedWorker], ["Confirmed", "CARA"]);
  assert.ok(row(1).Notes.includes("أُرسل للسواق"), "nightly run will not send it again");
  assert.ok(toCust()[0].startsWith("تم التأكيد، الساعة 2."));
  assert.equal((await drv({ event: "accepted" })).error, "no_open_request", "cannot be accepted twice");

  // he can only come later: the time moves and the customer reads it
  start("today");
  await call(booking({ time: "14:00" }), from(CUST));
  assert.ok((await drv({ event: "accepted", time: "3:00" })).confirmed);
  assert.equal(row(1).BookingTime, "3:00 pm");
  assert.ok(toCust()[0].startsWith("تم التأكيد، العاملة بتوصل الساعة 3 تقريباً."), toCust()[0]);

  // the gate: the owner answered him, so the agent does not run
  {
    const iso = (m) => new Date(Date.now() - m * 60000).toISOString();
    const gate = async (phone, messages) => (await (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ available_edges: ["reply", "silent"], execution_context: { context: { phone_number: phone } }, whatsapp_context: { conversation: {}, messages } }) }), env)).json()).next_edge;
    const own = (t, m) => ({ direction: "outbound", origin: "business_app", content: t, created_at: iso(m) }), bot = (t, m) => ({ direction: "outbound", origin: "cloud_api", content: t, created_at: iso(m) }), cu = (t, m = 0, x = {}) => ({ direction: "inbound", origin: "cloud_api", content: t, message_type: "text", created_at: iso(m), ...x });
    const G = "971521000777";
    assert.equal(await gate(G, [cu("مرحبا")]), "reply");
    assert.equal(await gate(G, [cu("متى"), own("الساعه ٣", 1), cu("تمام")].map((m, i) => ({ ...m, created_at: iso(3 - i) }))), "silent");
    assert.equal(await gate(G, [cu("وين هم")]), "silent", "next conversation, the owner still holds it");
    kv.clear();
    assert.equal(await gate(G, [own("الساعه ٣", 800), cu("تبي شغالة باجر")]), "reply", "half a day later the bot is back");
    assert.equal(await gate(G, [own("هلا", 5), bot("تحبون تزيدون وقت؟", 2), cu("تمام")]), "reply", "the bot asked after him");
    assert.equal(await gate(G, [bot("280", 2), cu("مشكور")]), "silent");
    assert.equal(await gate(G, [cu("مشكور"), cu("كم الحساب")]), "reply");
    assert.equal(await gate(G, [cu("👍", 0, { message_type: "reaction" })]), "silent");
    assert.equal(await gate(DRIVER, [own("Now send", 1), cu("Ashley")]), "reply", "the driver's photos still go through");
    // location: to the driver for a job today, once, even while the owner is on it
    start("off"); kv.clear();
    await call(booking({ time: "14:00", location_link: "" }), from(CUST)); await call({ action: "lookup_customer" }, from(DRIVER)); sends.length = 0;
    const loc = [own("طرش الموقع", 1), cu("Https://maps.google.com/?q=24.5,54.57")];
    assert.equal(await gate(CUST, loc), "silent"); await gate(CUST, loc);
    assert.equal(sends.filter((x) => x.to === DRIVER && /24.5,54.57/.test(JSON.stringify(x))).length, 1);
    await gate(CUST, [own("طرش الموقع", 1), cu("Lat: 1.2345, Long: 2.3456", 0, { message_type: "location" })]);
    assert.equal(sends.filter((x) => x.to === DRIVER && /q=1.2345,2.3456/.test(JSON.stringify(x))).length, 1, "a pin the way Kapso writes it");
    // workers and suppliers: nothing at all; the supervisor only while the morning question is on
    start("off"); set("NoReply", "971520000001, 971520000002"); const SUP = tabs.Settings.find((r) => r[0] === "SupervisorWhatsApp")[1];
    assert.equal(await gate("971520000002", [cu("hello sir")]), "silent");
    assert.equal(await gate(SUP, [cu("report")]), "silent");
    set("MorningAsk", "08:00");
    assert.equal(await gate(SUP, [cu("all working")]), "reply");
    // BotOff: the owner answers this customer himself; the driver is still told
    kv.clear(); start("today"); set("BotOff", `971520000000، ${CUST}`);
    assert.equal(await gate(CUST, [cu("متى توصلون؟")]), "silent");
    assert.equal(await gate(G, [cu("متى توصلون؟")]), "reply");
    await call(booking({ time: "14:00" }), from(CUST));
    await drv({ event: "accepted" });
    assert.equal(sends.filter((x) => x.to === CUST).length, 0, "nothing automatic reaches him");
    assert.ok(sends.some((x) => x.to === DRIVER));
  }

  // a later day is confirmed directly in today mode, and waits in all mode
  assert.equal((await call(booking({ date: "2026-12-22" }), from(CUST))).status, "Confirmed");
  start("all");
  assert.equal((await call(booking({ date: "2026-12-22", language: "en" }), from(CUST))).status, "Pending");
  assert.equal((await drv({ event: "not_available" })).confirmed, false);
  assert.equal(row(1).Status, "Cancelled");
  assert.ok(toCust()[0].startsWith("Sorry, no worker"), "in the customer's language");

  // the customer asked for ANA; the driver offers BEA: ask the customer, do not swap silently
  start("today");
  await call(booking({ time: "14:00", preferred_worker: "ANA" }), from(CUST));
  assert.equal((await drv({ event: "accepted", worker: "BEA" })).confirmed, false);
  assert.ok(toCust()[0].includes("العاملة اللي طلبتها مب متوفرة"));

  // two waiting requests: the code decides
  start("today");
  await call(booking({ time: "14:00" }), from(CUST));
  now += 1000;
  await call(booking({ time: "14:00" }), from("971521000001"));
  assert.equal((await drv({ event: "accepted" })).error, "multiple_requests");
  const code2 = row(2).BotBookingID.slice(-4);
  assert.equal((await drv({ event: "accepted", code: code2, worker: row(1).AssignedWorker })).error, "worker_booked");
  assert.equal((await drv({ event: "accepted", code: code2 })).code, code2);
  assert.deepEqual([row(1).Status, row(2).Status], ["Pending", "Confirmed"]);

  // the customer cancels a waiting request: the driver is told
  sends.length = 0;
  assert.equal((await call({ action: "update_booking", kind: "cancel", details: "x" }, from(CUST))).ok, true);
  assert.ok(sends.some((x) => x.to === DRIVER && /CANCELLED/.test(x.text?.body || "") || x.template?.name === "driver_booking_cancelled"));

  // no answer in 10 minutes: owner alerted once
  start("today");
  await call(booking({ time: "14:00" }), from(CUST));
  assert.deepEqual((await call({ action: "driver_followup" })).waiting, []);
  now = NOW(20, 9, 11);
  assert.equal((await call({ action: "driver_followup" })).waiting.length, 1);
  assert.equal((await call({ action: "driver_followup" })).waiting.length, 0);

  // driver message failed: the owner hears immediately
  start("today");
  sendOk = { template: false, text: true, interactive: false };
  assert.equal((await call(booking({ time: "14:00" }), from(CUST))).status, "Pending");
  assert.ok(sends.some((x) => x.to === OWNER && /Driver NOT asked/.test(x.text?.body || "")));
  sendOk = { template: true, text: true, interactive: true };

  // where are you
  start("off");
  assert.equal((await call({ action: "ask_driver", kind: "eta" }, from("971529999999"))).error, "no_booking", "no booking and no address");
  await call(booking({ time: "12:00", house_number: "9" }), from(CUST));
  sends.length = 0;
  assert.equal((await call({ action: "ask_driver", kind: "eta" }, from(CUST))).asked, true);
  assert.equal((await call({ action: "ask_driver", kind: "eta" }, from(CUST))).already_asked, true);
  assert.ok(JSON.stringify(sends[0]).includes("house 9") && !JSON.stringify(sends[0]).includes(CUST.slice(3)));
  assert.equal((await drv({ event: "eta" })).error, "eta_required");
  assert.equal((await drv({ event: "eta", minutes: 999 })).error, "invalid_input");
  assert.equal((await drv({ event: "eta", minutes: 15 })).customer_told, true);
  assert.equal(toCust().at(-1), "السايق يوصلكم خلال 15 دقيقة تقريبا.");
  assert.equal((await drv({ event: "eta", minutes: 15 })).error, "no_open_question");
  await call({ action: "ask_driver", kind: "eta", language: "en" }, from("971506896868"));
  await drv({ event: "eta", time: "09:40" });
  assert.equal(sends.at(-1).text.body, "The driver will reach you at about 9:40 am.");
  assert.equal(sends.at(-1).to, "971506896868", "goes to whoever asked");

  // is she available
  assert.equal((await call({ action: "ask_driver", kind: "worker", worker: "ZED", date: "2026-12-20", time: "15:00" }, from(CUST))).error, "worker_not_found");
  await call({ action: "ask_driver", kind: "worker", worker: "ana", worker_label: "آنا", date: "2026-12-20", time: "15:00" }, from(CUST));
  await drv({ event: "yes", time: "17:00" });
  assert.equal(toCust().at(-1), "آنا متوفرة لين الساعة 5:00 المسا بس. يناسبك؟");
  await call({ action: "ask_driver", kind: "worker", worker: "bea", date: "2026-12-20", time: "15:00" }, from(CUST));
  await drv({ event: "no" });
  assert.ok(toCust().at(-1).startsWith("السموحة، BEA مب متوفرة"));

  // who is in the car: asked once, reused for an hour, first choice for bookings starting soon
  start("off");
  assert.equal((await call({ action: "ask_driver", kind: "car" }, from(CUST))).asked, true);
  assert.equal((await drv({ event: "car" })).error, "names_required");
  assert.deepEqual((await drv({ event: "car", worker: "cara, bea" })).names, ["CARA", "BEA"]);
  assert.equal(toCust().at(-1), "المتوفرات الحين: CARA، BEA. منو تبا منهن؟");
  assert.deepEqual((await call({ action: "ask_driver", kind: "car" }, from("971521000001"))).available_now, ["CARA", "BEA"]);
  assert.deepEqual((await call(booking({ time: "10:00" }), from(CUST))).assigned_workers, ["CARA"]);
  assert.deepEqual((await call(booking({ date: "2026-12-22" }), from(CUST))).assigned_workers, ["ANA"], "not for later days");
  now = NOW(20, 10, 5);
  assert.equal((await call({ action: "ask_driver", kind: "car" }, from("971521000001"))).asked, true, "stale after an hour");

  // quiet hours and the daily limit
  now = NOW(20, 23);
  assert.equal((await call({ action: "ask_driver", kind: "car" }, from("971521000005"))).error, "driver_off_hours");
  start("off");
  for (let i = 0; i < 6; i++) { await call({ action: "ask_driver", kind: "car" }, from(CUST)); await drv({ event: "car", none: true }); kv.delete("car"); }
  assert.equal((await call({ action: "ask_driver", kind: "car" }, from(CUST))).error, "too_many_questions");

  // when is she free: sent at 9 for 4 hours -> 1:30 inside MBZ, 2:00 elsewhere, 2:30 for a far area
  start("off");
  tabs.Schedule.push(["BK-9", "20/12/2026", "9:00 am", "4", "W1", "Confirmed", "مدينة محمد بن زايد - حوض 35"]);
  const free = async (area) => (await call({ action: "check_availability", date: "2026-12-20", time: "11:00", hours: 2, workers_count: 1, preferred_worker: "ANA", area }, from(CUST))).free_from;
  assert.equal(await free("MBZ City"), "Sun 20/12/2026 1:30 pm");
  assert.equal(await free("مدينة محمد بن زايد"), "Sun 20/12/2026 1:30 pm");
  assert.equal(await free("الفلاح"), "Sun 20/12/2026 2:00 pm");
  assert.equal(await free("مدينة زايد"), "Sun 20/12/2026 2:00 pm", "Madinat Zayed is not MBZ");
  assert.equal(await free(undefined), "Sun 20/12/2026 2:00 pm");
  set("FarAreas", "الوثبة, السمحة");
  assert.equal(await free("الوثبة"), "Sun 20/12/2026 2:30 pm");

  // everybody extended today: the driver decides, the customer is offered tomorrow or a time today
  start("off");
  assert.equal((await call({ action: "ask_driver", kind: "today" }, from(CUST))).asked, true);
  assert.equal((await drv({ event: "yes" })).error, "time_required", "no guessed time");
  assert.equal(toCust().length, 0);
  assert.equal((await drv({ event: "no" })).customer_told, true);
  assert.ok(toCust().at(-1).includes("نأجل الموعد لباجر"));
  await call({ action: "ask_driver", kind: "today" }, from(CUST));
  await drv({ event: "yes", time: "17:30" });
  assert.ok(toCust().at(-1).startsWith("تقريباً بعد الساعة 5:30 المسا"));

  // from 5 pm on, any date: the driver is asked first
  start("today");
  assert.equal((await call(booking({ date: "2026-12-22", time: "16:45" }), from(CUST))).status, "Confirmed");
  assert.equal((await call(booking({ date: "2026-12-22", time: "17:00" }), from("971521000001"))).status, "Pending");

  // morning attendance: Ashley, not the driver
  const SUP = "639000000001";
  const sup = (input) => call({ action: "driver_update", ...input }, from(SUP));
  start("off");
  now = NOW(20, 8, 30);
  assert.equal((await call({ action: "driver_followup" })).morning, undefined, "off until the setting is filled");
  set("MorningAsk", "08:00"); set("SupervisorWhatsApp", SUP);
  now = NOW(20, 7, 55);
  assert.equal((await call({ action: "driver_followup" })).morning, undefined);
  now = NOW(20, 8, 0);
  assert.ok((await call({ action: "driver_followup" })).morning.startsWith("sent"));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, SUP);
  now = NOW(20, 8, 5);
  assert.equal((await call({ action: "driver_followup" })).morning, undefined, "asked once");
  now = NOW(20, 8, 35);
  assert.ok((await call({ action: "driver_followup" })).morning.startsWith("sent"));
  assert.equal(sends.at(-1).to, OWNER, "no answer: owner told");
  assert.equal((await call({ action: "driver_followup" })).morning, undefined, "once");
  assert.equal((await call({ action: "driver_update", event: "attendance", absent: "ANA" }, from(CUST))).error, "not_allowed");
  assert.equal((await sup({ event: "attendance" })).error, "names_required");
  assert.equal((await sup({ event: "attendance", absent: "ZED" })).error, "worker_not_found");
  tabs.Schedule.push(["BK-8", "20/12/2026", "11:00 am", "4", "W1", "Confirmed", "الفلاح"]);
  const att = await sup({ event: "attendance", worker: "CARA", absent: "ana", half_day: "BEA 13:00" });
  assert.deepEqual([att.absent, att.half_day, att.bookings_affected], [["ANA"], { BEA: "1:00 pm" }, 1]);
  assert.ok(sends.at(-1).to === OWNER && JSON.stringify(sends.at(-1)).includes("ANA: 11:00 am"));
  const avail = async (who, date, time, hours) => (await call({ action: "check_availability", date, time, hours, workers_count: 1, preferred_worker: who }, from(CUST))).ok;
  assert.equal(await avail("ANA", "2026-12-20", "17:00", 2), false, "absent all day");
  assert.equal(await avail("ANA", "2026-12-22", "14:00", 2), true, "only that day");
  assert.equal(await avail("BEA", "2026-12-20", "11:00", 2), true, "ends by 1 pm");
  assert.equal(await avail("BEA", "2026-12-20", "12:00", 2), false, "half day");
  await sup({ event: "attendance", worker: "ANA" });
  assert.equal(await avail("ANA", "2026-12-20", "17:00", 2), true, "she came after all");
  assert.equal(await avail("BEA", "2026-12-20", "12:00", 2), false, "the rest is kept");
  assert.equal((await sup({ event: "accepted" })).error, "not_allowed", "attendance only");
  now = NOW(20, 10);
  await sup({ event: "attendance", absent: "CARA" });
  assert.equal(await avail("CARA", "2026-12-20", "17:00", 2), false, "updated later in the day");
  start("off");
  now = NOW(20, 8, 30);
  set("MorningAsk", "08:00 test"); set("TestDriverWhatsApp", "971500000001");
  await call({ action: "driver_followup" });
  assert.deepEqual(sends.map((x) => x.to), ["971500000001"], "test mode never reaches the driver");

  // MBZ: 40 for new customers, 35 for the ones before the change
  start("off");
  tabs.Prices.push(["HourlyRateNew", "Mohamed Bin Zayed City", "40", "New customers from CUS1838"]);
  const H = tabs.Customers[0]; const cust = (id, ph) => tabs.Customers.push(H.map((h) => (h === "CustomerID" ? id : h === "Phone" || h === "WhatsApp" ? ph : "")));
  cust("CUS1837", "971521000010"); cust("CUS1838", "971521000011");
  const mbz = async (ph) => (await call({ action: "lookup_customer" }, from(ph))).prices.filter((x) => /Mohamed/.test(x.area)).map((x) => x.value);
  assert.deepEqual([await mbz("971521000010"), await mbz("971521000011"), await mbz("971521000012")], [["35"], ["40"], ["40"]], "one MBZ price each");
  const bk = (ph, price, more) => call(booking({ date: "2026-12-22", price_area: "Mohamed Bin Zayed City", hourly_price: price, workers_count: 1, ...more }), from(ph));
  assert.match((await bk("971521000012", 35)).details[0], /must be 40/);
  assert.equal((await bk("971521000012", 40)).ok, true);
  assert.match((await bk("971521000010", 40)).details[0], /must be 35/);
  assert.equal((await bk("971521000010", 35)).ok, true);
  assert.equal((await bk("971521000011", 35, { ad_price: true })).ok, true, "saw the 140 ad");
  assert.ok(tabs.BotBookings.at(-1).join("|").includes("سعر الإعلان القديم"));
  assert.match((await bk("971521000011", 30, { ad_price: true })).details[0], /must be 40/);
  now = NOW(20, 16, 30);
  assert.equal((await call(booking({ time: "17:30", price_area: "Mohamed Bin Zayed City", hourly_price: 40, workers_count: 1 }), from("971521000013"))).error, "invalid_input", "same-day price still wins");

  // the sender's own bookings: the owner's row is found by CustomerID and is not booked twice
  start("off");
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS012", Phone: "971521000020" }[h] || "")));
  tabs.Schedule.push(["BK-X", "22/12/2026", "10:00 am", "", "W1", "Confirmed", "الشوامخ", "CUS012"], ["BK-Y", "22/12/2026", "11:00 am", "4", "W2", "Confirmed", "MBZ", "CUS002"], ["BK-Z", "19/12/2026", "10:00 am", "4", "W2", "Confirmed", "x", "CUS012"]);
  const own = await call({ action: "lookup_customer" }, from("971521000020"));
  assert.deepEqual(own.upcoming_bookings, [{ when: "Tue 22/12/2026 10:00 am", hours: "open", workers: ["ANA"], area: "الشوامخ", status: "Confirmed", driver_leaves: "9:15 am", driver_left: false }].map((b) => ({ ...b, workers_count: 1 })));
  assert.equal((await call({ action: "lookup_customer" }, from("971521000021"))).upcoming_bookings, undefined, "a stranger sees nobody's booking");
  const was = now;
  now = NOW(22, 9, 20);
  assert.equal((await call({ action: "lookup_customer" }, from("971521000020"))).upcoming_bookings[0].driver_left, true, "45 minutes before when the sheet has no time");
  tabs.Schedule.find((x) => x[0] === "BK-X")[8] = "09:30 am";
  assert.equal((await call({ action: "lookup_customer" }, from("971521000020"))).upcoming_bookings[0].driver_left, false, "the owner's own time wins");
  tabs.Schedule.find((x) => x[0] === "BK-X")[8] = "0.3854166667";
  assert.equal((await call({ action: "lookup_customer" }, from("971521000020"))).upcoming_bookings[0].driver_leaves, "9:15 am", "fraction of a day");
  now = was;
  const again = booking({ date: "2026-12-22", time: "15:00", workers_count: 1, extra_booking: undefined });
  assert.equal((await call(again, from("971521000020"))).error, "already_booked");
  assert.equal((await call({ ...again, extra_booking: true }, from("971521000020"))).ok, true);
  assert.equal((await call({ action: "lookup_customer" }, from("971521000020"))).upcoming_bookings.length, 2);

  // the driver's arrival photo goes to the right customer, once
  start("off");
  for (const [id, ph] of [["CUS101", "971521000101"], ["CUS102", "971521000102"], ["CUS103", "971521000103"]]) tabs.Customers.push(H.map((h) => ({ CustomerID: id, Phone: ph, HouseNumber: id.slice(-2) }[h] || "")));
  now = NOW(22, 9, 45);
  tabs.Schedule.push(["A1", "22/12/2026", "10:00 am", "4", "W1 , W2", "Confirmed", "MBZ Zone 35 No. 12", "CUS101", "", ""], ["A2", "22/12/2026", "10:00 am", "", "W3", "Confirmed", "Al Shawamekh Villa 22", "CUS102", "", ""], ["A3", "22/12/2026", "4:00 pm", "4", "W1", "Confirmed", "Al Falah", "CUS103", "", ""]);
  const pic = "https://app.kapso.ai/rails/active_storage/blobs/redirect/x/house.jpg";
  const arr = (o, ph = DRIVER) => call({ action: "driver_update", event: "arrived", image_url: pic, ...o }, from(ph));
  assert.equal((await arr({ worker: "ANA, BEA" }, "971521000102")).error, "not_allowed", "only the driver");
  assert.equal((await arr({ worker: "ANA", image_url: "https://evil.example/kapso.ai/x.jpg" })).error, "invalid_input");
  sends.length = 0;
  await call({ action: "lookup_customer" }, from("971521000101"));
  let ar = await arr({ worker: "ana, bea" });
  assert.equal(ar.sent_to_customer, true); assert.equal(ar.owner_notified, undefined);
  assert.deepEqual(sends.map((x) => [x.to, x.type, x.image]), [["971521000101", "image", { id: "MEDIA1", caption: "Ana, Bea وصلو" }]]);
  assert.equal((await arr({ worker: "ANA, BEA" })).already_sent, true, "not twice");
  assert.equal(sends.length, 1);
  assert.equal((await call({ action: "lookup_customer" }, from("971521000101"))).upcoming_bookings[0].arrived, true);
  const wait = (await call({ action: "lookup_customer" }, from("971521000102"))).upcoming_bookings[0];
  assert.equal(wait.driver_last_drop, "9:45 am"); assert.ok(!JSON.stringify(wait).includes("Zone 35"), "never another customer's place");
  kv.delete("seen:971521000102");
  // no names, unknown names: nothing sent until he says which house
  assert.equal((await arr({})).error, "no_open_booking");
  assert.equal((await arr({ worker: "JACKIE" })).open_bookings.length, 1);
  assert.equal(sends.length, 1);
  // someone else went: the place decides; the customer has not written lately, so the owner is told
  ar = await arr({ worker: "JACKIE", place: "shawamekh" });
  assert.equal(ar.sent_to_customer, true); assert.ok(ar.owner_notified);
  assert.deepEqual(sends[1], { ...sends[1], to: "971521000102", image: { id: "MEDIA1", caption: "Jackie وصلت" } });
  // the sheet already has the arrival time (the owner forwarded it himself)
  start("off"); now = NOW(22, 9, 45);
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS101", Phone: "971521000101" }[h] || "")));
  tabs.Schedule.push(["A1", "22/12/2026", "10:00 am", "4", "W1", "Confirmed", "MBZ", "CUS101", "", "0.4006944444"]);
  assert.equal((await arr({ worker: "ANA" })).already_sent, true);
  assert.equal(sends.length, 0);

  // the bill: only his own, only after the hours are confirmed
  start("off"); now = NOW(22, 10);
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS159", Phone: "971521000159" }[h] || "")));
  const past = (d, st, tot, pay, id = "CUS159") => tabs.Schedule.push(["P" + d + st, `${d}/12/2026`, "11:00 am", "5", "W1 , W2", st, "Shakhbout", id, "", "", "2", "40", tot, pay, "0"]);
  past(21, "Completed", "400", "Unpaid"); past(20, "Confirmed", "320", "Unpaid"); past(19, "Completed", "160", "Paid"); past(21, "Completed", "999", "Unpaid", "CUS002"); past(23, "Confirmed", "200", "Unpaid"); past(18, "Completed", "777", "Unpaid");
  assert.deepEqual((await call({ action: "lookup_customer" }, from("971521000159"))).unpaid_bookings, [{ date: "21/12/2026", bill_ready: true, workers_count: 2, hours: 5, hourly_price: 40, total_aed: 400 }, { date: "20/12/2026", bill_ready: false }]);

  // hours not agreed: no total, the driver reads "Open time", the end question is never sent, even if the owner's sheet carries 4 hours
  start("off"); now = NOW(22, 9, 0);
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS301", Phone: "971521000301" }[h] || "")));
  await call({ action: "lookup_customer" }, from(DRIVER)); sends.length = 0;
  const O = "971521000301", op = await call(booking({ date: "2026-12-22", time: "10:00", hours: 4, notes: "الساعات مفتوحة، قال 5 أو 6" }), from(O));
  assert.equal(op.ok, true); assert.equal(op.hours, "open"); assert.equal(op.total_aed, undefined); assert.match(op.next_step, /no total/);
  assert.ok(sends.some((x) => x.to === DRIVER && /Hours: Open time/.test(JSON.stringify(x))), "driver told open time");
  assert.ok(sends.some((x) => x.to === DRIVER && /10:00 am - leave at 9:30 am|leave NOW/.test(JSON.stringify(x))), "driver told when to leave");
  tabs.Schedule.push(["O1", "22/12/2026", "10:00 am", "4", "W1", "Confirmed", "MBZ", "CUS301", "", "10:00 am"]);
  assert.equal((await call({ action: "lookup_customer" }, from(O))).upcoming_bookings[0].hours, "open");
  now = NOW(22, 13, 40); assert.deepEqual((await call({ action: "driver_followup" })).ending || [], []);
  now = NOW(22, 15, 30); sends.length = 0;
  assert.equal((await call({ action: "update_booking", kind: "finish", now: true }, from(O))).status, "finish"); assert.match(sends.at(-1).text.body, /pick up NOW/);

  // 20 minutes before the end: the customer is asked, then the driver is told
  start("off"); now = NOW(22, 13, 0);
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS201", Phone: "971521000201", LocationLink: "https://maps.app.goo.gl/q" }[h] || "")));
  tabs.Schedule.push(["E1", "22/12/2026", "10:00 am", "4", "W1 , W2", "Confirmed", "الفلاح / Al Falah 1 - No. 38", "CUS201", "", "9:40 am", "2", "45", "410", "Unpaid", "50"]);
  await call({ action: "lookup_customer" }, from(DRIVER)); sends.length = 0;
  const tick = async () => (await call({ action: "driver_followup" })).ending || [];
  const C = "971521000201", up = (o) => call({ action: "update_booking", ...o }, from(C));
  assert.deepEqual(await tick(), [], "13:00, ends 13:40");
  now = NOW(22, 13, 20);
  assert.deepEqual(await tick(), ["asked:sent"]);
  assert.equal(sends[0].to, C); assert.match(sends[0].text.body, /1:40.*تحبون تزيدون وقت/);
  assert.deepEqual(await tick(), [], "asked once");
  let en = await up({ kind: "extend" }); assert.equal(en.error, "hours_required");
  en = await up({ kind: "extend", hours: 1 }); assert.equal(en.ends_at, "2:40 pm"); assert.equal(en.driver_notified, "sent"); assert.equal(en.total_aed, 500);
  sends.length && assert.equal((await call({ action: "stay_silent", reason: "x" }, from(C))).ok, true);
  assert.equal(sends.at(-1).to, DRIVER); assert.match(sends.at(-1).text.body, /New finish time 2:40 pm/);
  // she is held for the longer time
  assert.equal((await call({ action: "check_availability", date: "2026-12-22", time: "15:00", hours: 2, workers_count: 1, preferred_worker: "ana" }, from("971521000000"))).error, "worker_unavailable");
  now = NOW(22, 14, 20);
  assert.deepEqual(await tick(), ["asked:sent"], "asked again before the new end");
  en = await up({ kind: "finish" }); assert.equal(en.ends_at, "2:40 pm");
  assert.match(sends.at(-1).text.body, /pick up at 2:40 pm: ANA, BEA - Al Falah 1 - No. 38[^]*goo.gl/);
  assert.equal((await up({ kind: "finish" })).already_noted, true);
  now = NOW(22, 14, 45); assert.deepEqual(await tick(), [], "answered: driver not told twice");
  // no answer: the driver is told at the end; another customer cannot touch it
  start("off"); now = NOW(22, 13, 20);
  tabs.Customers.push(H.map((h) => ({ CustomerID: "CUS201", Phone: C }[h] || "")));
  tabs.Schedule.push(["E1", "22/12/2026", "10:00 am", "4", "W1", "Confirmed", "MBZ", "CUS201", "", "9:40 am"], ["E2", "22/12/2026", "2:30 pm", "4", "W1", "Confirmed", "MBZ", "CUS001", "", ""], ["E3", "22/12/2026", "10:00 am", "", "W3", "Confirmed", "MBZ", "CUS002", "", "9:40 am"]);
  assert.deepEqual(await tick(), ["asked:sent"], "open hours are not asked");
  assert.equal((await call({ action: "update_booking", kind: "finish" }, from("971521000999"))).error, "no_booking");
  assert.equal((await up({ kind: "extend", hours: 2 })).error, "worker_has_next_booking");
  now = NOW(22, 13, 45); assert.equal((await tick())[0].startsWith("driver:"), true);
  assert.deepEqual(await tick(), []);

  // discounts switched off in the sheet
  const off = mod.loadPrices(PRICES.map((x) => (x[0] === "Discounts" ? ["Discounts", x[1], "none", ""] : x)));
  assert.deepEqual(off.floors, []);
  assert.ok(mod.checkPrice({ price_area: "Other Abu Dhabi areas", hourly_price: 40 }, off, {}).error);
}

// ---- broken Prices tab: refuse, never write a guessed price
tabs.Prices = [PRICES[0]];
const before = appends().length;
assert.equal((await call(booking({ date: "2026-12-22" }), from("971521000000"))).error, "internal_error");
assert.equal(appends().length, before);

// ---- never delete, clear or change the sheet's structure
assert.ok(!calls.some((c) => /:clear|spreadsheets\/[^/]+:batchUpdate/i.test(c.url) || /DELETE|PUT|PATCH/.test(c.init.method || "")));

console.log("all tests passed");
