/**
 * @jest-environment ./tests/timeZoneEnvironment.js
 * @jest-environment-options {"timeZone": "Australia/Sydney"}
 *
 * The schedules staff give the scheduled jobs in the admin dashboard: which are valid, and when
 * each next runs, read in the server's time zone (Sydney here) as node-cron reads them.
 */
const { invalidScheduleReason, normalSchedule, nextRun } = require("../src/jobs/cronSchedule");

// 4 December 2026, 1:58:20 pm in Sydney
const FROM = new Date(2026, 11, 4, 13, 58, 20);
const local = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];

describe("nextRun", () => {
  test.each([
    ["0 * * * *", [2026, 12, 4, 14, 0]],
    ["15 * * * *", [2026, 12, 4, 14, 15]],
    ["0 6 1 * *", [2027, 1, 1, 6, 0]],
    ["0 7 1 1,4,7,10 *", [2027, 1, 1, 7, 0]],
    ["0 9 * * 1", [2026, 12, 7, 9, 0]],
    ["0 9 * * 7", [2026, 12, 6, 9, 0]],
    ["*/20 9-17 * * mon-fri", [2026, 12, 4, 14, 0]],
    ["58 13 * * *", [2026, 12, 5, 13, 58]],
  ])("%s runs next at %j", (expression, at) => {
    expect(local(nextRun(expression, FROM))).toEqual(at);
  });

  test("is null for a date that doesn't come within a year", () => {
    expect(nextRun("0 0 31 2 *", FROM)).toBeNull();
  });
});

describe("invalidScheduleReason", () => {
  test("accepts five valid fields", () => {
    expect(invalidScheduleReason("0 */2 * * *")).toBeNull();
    expect(invalidScheduleReason(" 30  9 * * mon ")).toBeNull();
  });

  test.each([
    ["", "is missing"],
    [null, "is missing"],
    ["0 * * *", "needs five fields: minute, hour, day of month, month and day of week"],
    ["0 0 * * * *", "needs five fields: minute, hour, day of month, month and day of week"],
    ["61 * * * *", "isn't a valid cron expression"],
    ["0 0 31 2 *", "doesn't run in the next year"],
  ])("refuses %j: it %s", (expression, reason) => {
    expect(invalidScheduleReason(expression)).toBe(reason);
  });

  test("normalSchedule separates the fields with one space", () => {
    expect(normalSchedule(" 30  9 *\t* mon ")).toBe("30 9 * * mon");
  });
});
