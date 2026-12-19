// Run: node functions/sheets-booking.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("./sheets-booking.js", import.meta.url), "utf8");
const BB_HEADER = ["BotBookingID", "CreatedAt", "CustomerPhone", "CustomerName", "CustomerID", "Area", "HouseNumber", "LocationLink", "BookingDate", "BookingTime", "Hours", "Tools", "HourlyPrice", "TotalAmount", "Status", "Notes", "AssignedWorker", "WorkersCount", "PaymentStatus", "PaymentMethod", "ReceiptLink", "PaymentConfirmedBy", "PaymentDate"];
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
  Schedule: [["BookingID", "BookingDate", "BookingTime", "Hours", "WorkerIDs", "BookingStatus", "Area"]],
  BotBookings: [BB_HEADER],
});
let tabs = freshTabs();
let sendOk = { template: true, text: true };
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
    const msg = JSON.parse(init.body);
    sends.push(msg);
    return ok({}, sendOk[msg.type] ? 200 : 400);
  }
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
      tabs.BotBookings[+m[2] - 1][m[1].charCodeAt(0) - 65] = d.values[0][0];
    }
    return ok({});
  }
  throw new Error("unexpected fetch " + url);
};
const mod = new Function(`${src}; return { handler, computeTotal, loadPrices, checkPrice, normPhone, parseTime, parseDateTime, fmtTime, fmtDate, colName };`)();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { KAPSO_API_KEY: "k", GOOGLE_SA_JSON: JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
const call = async (input, extra = {}) => (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ input, ...extra }) }), env)).json();
const from = (phone) => ({ execution_context: { context: { phone_number: phone } } });
const appends = () => calls.filter((c) => c.url.includes(":append"));
const lastRow = () => Object.fromEntries(BB_HEADER.map((h, i) => [h, tabs.BotBookings.at(-1)[i]]));
const booking = (over = {}) => ({ date: "2026-12-20", time: "10:00", workers_count: 1, hours: 4, hourly_price: 45, price_area: "Other Abu Dhabi areas", area: "البطين", ...over });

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

// ---- save: confirmed, worker assigned (usual worker first), unpaid, discount noted, driver waits for the nightly run
let r = await call(booking({ price_area: "Bani Yas", hourly_price: 40, hours: 2, with_tools: true, address: "فلة 3", location_link: "https://maps.google.com/?q=1,2" }), from("971555542215"));
assert.deepEqual(r, { ok: true, status: "Confirmed", total_aed: 40 * 2 + 30 + 50, delivery_aed: 30, tools_aed: 50, assigned_workers: ["CARA"], payment_accounts: { BankMaryahIBAN: "AE29", BankADIBAccount: "2592" }, driver: "scheduled", owner_copy: "sent" });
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
assert.equal(r.driver, "sent");
assert.deepEqual(sends.map((x) => x.to), [OWNER, DRIVER]);
assert.deepEqual(sends[0].template, sends[1].template, "owner copy is the same message");
assert.equal(sends[1].template.name, "driver_booking");
assert.deepEqual(sends[1].template.components[0].parameters.map((p) => p.text), ["Sat 19/12/2026 1:00 pm", "ANA", "البطين", "-", "4", "35 AED", "No", "+971521000000"]);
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
assert.deepEqual(r, { ok: true, status: "Cancelled", owner_notified: "sent" });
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
assert.equal((await call(booking({ time: "15:00" }), from("971521000000"))).driver, "sent");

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

// ---- never message anyone but the driver and the owner
const workerPhones = new Set(freshTabs().Availability.map((x) => x[2]).filter(Boolean));
assert.ok(sends.every((s) => [DRIVER, OWNER].includes(s.to) && !workerPhones.has(s.to)));

// ---- broken Prices tab: refuse, never write a guessed price
tabs.Prices = [PRICES[0]];
const before = appends().length;
assert.equal((await call(booking({ date: "2026-12-22" }), from("971521000000"))).error, "internal_error");
assert.equal(appends().length, before);

// ---- never delete, clear or change the sheet's structure
assert.ok(!calls.some((c) => /:clear|spreadsheets\/[^/]+:batchUpdate/i.test(c.url) || /DELETE|PUT|PATCH/.test(c.init.method || "")));

console.log("all tests passed");
