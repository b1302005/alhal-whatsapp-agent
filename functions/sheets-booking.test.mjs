// Run: node functions/sheets-booking.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("./sheets-booking.js", import.meta.url), "utf8");
const header = ["CustomerName", "DriverInstructions", "CustomerLocation", "CustomerPhone", "CustomerAddress", "HouseNumber", "Workers_Names", "CleaningMaterials", "BookingDate", "BookingTime", "ServiceType", "WorkersCount", "Hours", "Discount", "HourlyPrice", "TotalAmount", "PaymentStatus", "BookingStatus", "SupervisorID", "Notes", "MaterialsPrice", "BookingID", "CustomerID", "ShiftType", "ContractID"];
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return ok({ access_token: "tok", expires_in: 3600 });
  if (url.includes(":append")) return ok({});
  if (url.includes("/values/")) return ok({ values: [header] });
  throw new Error("unexpected fetch " + url);
};
const mod = new Function(`${src}; return { handler, computeTotal, validate, clean };`)();

// pricing rules from prompt section 4
assert.equal(mod.computeTotal({ rate: 45, hours: 4, workers: 1, withTools: false }), 180);
assert.equal(mod.computeTotal({ rate: 45, hours: 4, workers: 1, withTools: true }), 230);
assert.equal(mod.computeTotal({ rate: 45, hours: 2, workers: 1, withTools: false }), 120); // +30 delivery under 4h
assert.equal(mod.computeTotal({ rate: 35, hours: 5, workers: 2, withTools: false }), 350);

// validation
assert.ok(mod.validate({ date: "2026-1-2", time: "8", workers_count: 0, hours: 1, hourly_price: 30 }).errors.length >= 8);
assert.equal(mod.clean("=HYPERLINK(1)", 50), "'=HYPERLINK(1)");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { GOOGLE_SA_JSON: JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
const call = async (input, extra = {}) => (await mod.handler(new Request("https://x", { method: "POST", body: JSON.stringify({ input, ...extra }) }), env)).json();

const bad = await call({ date: "2026-12-20", time: "17:00", workers_count: 1, hours: 4, hourly_price: 20, customer_name: "Ali", area: "Khalidiya", address: "Villa 3" });
assert.equal(bad.error, "invalid_input");
assert.ok(!calls.some((c) => c.url.includes(":append")), "invalid input must not write");

const ok = await call(
  { date: "2026-12-20", time: "17:00", workers_count: 1, hours: 4, hourly_price: 45, with_tools: true, customer_name: "=cmd()", area: "الخالدية", address: "فيلا 23", location_link: "https://maps.google.com/?q=24.3,54.5" },
  { execution_context: { context: { phone_number: "+971500000000" } } },
);
assert.equal(ok.ok, true, JSON.stringify(ok));
assert.equal(ok.total_aed, 230);
const append = calls.find((c) => c.url.includes(":append"));
assert.ok(append.url.includes("valueInputOption=USER_ENTERED") && append.url.includes("INSERT_ROWS"));
const row = JSON.parse(append.init.body).values[0];
const get = (h) => row[header.indexOf(h)];
assert.equal(row.length, header.length);
assert.equal(get("CustomerName"), "'=cmd()");
assert.equal(get("CustomerPhone"), "'+971500000000"); // leading apostrophe keeps it as text in Sheets
assert.equal(get("CustomerAddress"), "الخالدية - فيلا 23");
assert.equal(get("BookingDate"), "2026-12-20");
assert.equal(get("BookingStatus"), "Pending");
assert.equal(get("CleaningMaterials"), "Yes");
assert.equal(get("MaterialsPrice"), 50);
assert.equal(get("TotalAmount"), 230);
assert.ok(get("BookingID").startsWith("WA-"));
assert.ok(!calls.some((c) => /:clear|batchUpdate|DELETE/i.test(c.url + (c.init.method || ""))));

console.log("all tests passed");
