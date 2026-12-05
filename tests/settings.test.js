/**
 * App settings staff change in the admin dashboard (settingsService): what each falls back to, and
 * the values each refuses. Changes through the API are covered by tests/integration/admin.test.js.
 */
const config = require("../src/config");
const { DEFINITIONS, getSetting, invalidReason, publicSettings } = require("../src/services/settingsService");

test("before any are stored, every setting reads as its default from config", () => {
  expect(getSetting("freeMonthlyScans")).toBe(config.freeTier.monthlyScans);
  expect(getSetting("gameMaxRounds")).toBe(config.game.maxRounds);
  expect(getSetting("consentRequired")).toBe(config.consent.required);
  expect(getSetting("maintenanceMode")).toBe(false);
});

test("an unknown setting throws, so a typo in the code can't read as undefined", () => {
  expect(() => getSetting("freeMonthlyScan")).toThrow("Unknown setting freeMonthlyScan");
});

test("every default is a value its own setting accepts", () => {
  for (const [key, definition] of Object.entries(DEFINITIONS)) {
    expect([key, invalidReason(key, definition.default())]).toEqual([key, null]);
  }
});

test.each([
  ["freeMonthlyScans", 101, "must be 0–100"],
  ["freeMonthlyScans", 2.5, "must be a whole number"],
  ["freeMonthlyScans", "5", "must be a whole number"],
  ["maintenanceMode", "true", "must be true or false"],
  ["maintenanceMessage", "   ", "must be 1–280 characters"],
  ["gameMinTimerSecs", 301, "must not be more than longest guess timer (seconds) (300)"],
  ["gameMaxTimerSecs", 44, "must not be less than shortest guess timer (seconds) (45)"],
])("%s refuses %j: %s", (key, value, reason) => {
  expect(invalidReason(key, value)).toBe(reason);
});

test("the app's config holds only the settings meant for players", () => {
  expect(Object.keys(publicSettings())).not.toContain("consentRequired");
  expect(publicSettings()).toMatchObject({ freeMonthlyScans: 5, maintenanceMode: false });
});

test("the app's config has the lobby expiry, for the lobby's countdown", () => {
  expect(publicSettings().lobbyTimeoutMinutes).toBe(config.game.lobbyTimeoutMinutes);
});
