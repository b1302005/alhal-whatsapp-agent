// Run: node functions/sheets-booking.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("./sheets-booking.js", import.meta.url), "utf8");
const calls = [];
let bookingsSheet;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return ok({ access_token: "tok", expires_in: 3600 });
  if (url.includes("values:batchGet")) return ok({ valueRanges: [{ values: slots }, { values: bookingsSheet }] });
  if (url.includes(":append")) return ok({});
  throw new Error("unexpected fetch " + url);
};
const mod = new Function(`${src}; return { handler, computeAvailability, validateBooking, clean, isoToSerial, todayAbuDhabiSerial };`)();

const header = ["CustomerName", "DriverInstructions", "CustomerLocation", "CustomerPhone", "CustomerAddress", "HouseNumber", "Workers_Names", "CleaningMaterials", "BookingDate", "BookingTime", "ServiceType", "WorkersCount", "Hours", "Discount", "HourlyPrice", "TotalAmount", "PaymentStatus", "BookingStatus", "SupervisorID", "Notes", "MaterialsPrice", "BookingID", "CustomerID", "ShiftType", "ContractID"];
const today = mod.todayAbuDhabiSerial();
const AM8 = 8 / 24, PM1 = 13 / 24;
const slots = [
  [today + 1, AM8, 4],
  [today + 1, PM1, 2],
  [today - 1, AM8, 4], // past: hidden
  [today + 30, AM8, 4], // too far: hidden
  ["", "", ""], // blank row: ignored
];
const bk = (d, t, n, status = "Pending") => header.map((h) => ({ BookingDate: d, BookingTime: t, WorkersCount: n, BookingStatus: status }[h] ?? ""));
bookingsSheet = [header, bk(today + 1, AM8, 3), bk(today + 1, PM1, 2, "Cancelled"), bk(today + 1, PM1, 2)];

// availability: 8:00 has 4-3=1 left, 13:00 has 2-2=0 (cancelled one ignored) -> hidden
const { slots: avail } = mod.computeAvailability(slots, header, bookingsSheet.slice(1), today);
assert.equal(avail.length, 1);
assert.equal(avail[0].time, "08:00");
assert.equal(avail[0].available_workers, 1);

// validation
assert.ok(mod.validateBooking({ date: "2026-1-2", time: "8", workers_count: 0, hours: 2 }).errors.length >= 5);
assert.equal(mod.clean("=HYPERLINK(1)", 50), "'=HYPERLINK(1)");

// end to end through handler
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { GOOGLE_SA_JSON: JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
const call = async (input, extra = {}) => (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ input, ...extra }) }), env)).json();

const listed = await call({ action: "list_slots" });
assert.equal(listed.ok, true);
const date = listed.slots[0].date;

const tooMany = await call({ action: "book", date, time: "08:00", workers_count: 2, hours: 4, customer_name: "Ali", address: "Khalifa City" });
assert.equal(tooMany.error, "not_enough_workers");

const full = await call({ action: "book", date, time: "13:00", workers_count: 1, hours: 4, customer_name: "Ali", address: "Khalifa City" });
assert.equal(full.error, "slot_not_available");

calls.length = 0;
const ok = await call(
  { action: "book", date, time: "08:00", workers_count: 1, hours: 5, customer_name: "=cmd()", address: "Khalifa City", cleaning_materials: true },
  { execution_context: { context: { phone_number: "+971500000000" } } },
);
assert.equal(ok.ok, true, JSON.stringify(ok));
assert.equal(ok.estimated_total_aed, 175);
const append = calls.find((c) => c.url.includes(":append"));
assert.ok(append.url.includes("valueInputOption=USER_ENTERED"));
const row = JSON.parse(append.init.body).values[0];
const get = (h) => row[header.indexOf(h)];
assert.equal(row.length, header.length);
assert.equal(get("CustomerName"), "'=cmd()");
assert.equal(get("CustomerPhone"), "+971500000000");
assert.equal(get("BookingDate"), date);
assert.equal(get("BookingTime"), "08:00");
assert.equal(get("BookingStatus"), "Pending");
assert.equal(get("CleaningMaterials"), "Yes");
assert.ok(get("BookingID").startsWith("WA-"));
assert.ok(!calls.some((c) => /:clear|batchUpdate|DELETE/i.test(c.url + (c.init.method || ""))));

console.log("all tests passed");
