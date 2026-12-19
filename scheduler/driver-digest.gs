// Google Apps Script for the bot sheet (Extensions > Apps Script). It holds no secrets.
// 1) Project Settings > Script Properties: add KAPSO_API_KEY = the Kapso project API key.
// 2) Run installTrigger once.
// Every 15 minutes it asks the bot to send tomorrow's bookings to the driver.
// The bot sends only after DriverDayBeforeTime (Settings tab) and never sends the same booking twice.
const FUNCTION_URL = "https://api.kapso.ai/platform/v1/functions/d4cef160-7891-49c2-aebc-9272396f2f4d/invoke";

function driverDigest() {
  const key = PropertiesService.getScriptProperties().getProperty("KAPSO_API_KEY");
  const res = UrlFetchApp.fetch(FUNCTION_URL, {
    method: "post",
    contentType: "application/json",
    headers: { "X-API-Key": key },
    payload: JSON.stringify({ input: { action: "driver_digest" } }),
    muteHttpExceptions: true,
  });
  console.log(res.getResponseCode(), res.getContentText());
}

function installTrigger() {
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === "driverDigest").forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("driverDigest").timeBased().everyMinutes(15).create();
}
