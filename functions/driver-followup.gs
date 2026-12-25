// Google Apps Script: calls driver_followup every 5 minutes, so no AI credits are used for the check.
// Script Properties: KAPSO_API_KEY (paste it there by hand, never in this file).
// Run installDriverFollowup once to create the trigger.
function driverFollowup() {
  const key = PropertiesService.getScriptProperties().getProperty("KAPSO_API_KEY");
  if (!key) throw new Error("KAPSO_API_KEY is not set in Script Properties");
  const res = UrlFetchApp.fetch("https://api.kapso.ai/platform/v1/functions/d4cef160-7891-49c2-aebc-9272396f2f4d/invoke", {
    method: "post",
    contentType: "application/json",
    headers: { "X-API-Key": key },
    payload: JSON.stringify({ input: { action: "driver_followup" } }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error("driver_followup " + res.getResponseCode() + ": " + res.getContentText().slice(0, 200));
}

function installDriverFollowup() {
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === "driverFollowup").forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("driverFollowup").timeBased().everyMinutes(5).create();
}
