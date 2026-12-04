/**
 * Cron expressions for the scheduled jobs (cronScheduler.js), as staff set them in the admin
 * dashboard: whether one is valid, and when it next runs. node-cron reads them in the server's time
 * zone, so these do too.
 */
const cron = require("node-cron");
// node-cron's own reading of an expression (ranges, steps and names expanded), so the next run
// shown is the one node-cron makes
const TimeMatcher = require("node-cron/src/time-matcher");

// How far ahead nextRun looks: past a year, an expression (31 February) never runs
const HORIZON_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Why `expression` can't be a job's schedule, or null when it can: five fields (minute, hour, day
 * of month, month, day of week) that node-cron accepts, and that run within the next year.
 */
function invalidScheduleReason(expression) {
  if (typeof expression !== "string" || !expression.trim()) return "is missing";
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return "needs five fields: minute, hour, day of month, month and day of week";
  if (!cron.validate(fields.join(" "))) return "isn't a valid cron expression";
  if (!nextRun(fields.join(" "))) return "doesn't run in the next year";
  return null;
}

/** `expression` with its fields separated by one space. */
const normalSchedule = (expression) => expression.trim().split(/\s+/).join(" ");

/**
 * When `expression` next runs after `from`, to the minute, or null when it doesn't within a year.
 * Walks forward a month, day, hour or minute at a time, whichever field doesn't match.
 */
function nextRun(expression, from = new Date()) {
  // expressions: second, minute, hour, day of month, month, day of week, each a list of values
  const [, minutes, hours, days, months, weekDays] = new TimeMatcher(expression).expressions
    .map((field) => new Set(field.split(",")));
  const has = (set, value) => set.has(String(value));
  const end = from.getTime() + HORIZON_MS;
  const at = new Date(from);
  at.setSeconds(0, 0);
  at.setMinutes(at.getMinutes() + 1);
  while (at.getTime() <= end) {
    if (!has(months, at.getMonth() + 1)) {
      at.setMonth(at.getMonth() + 1, 1);
      at.setHours(0, 0, 0, 0);
    } else if (!has(days, at.getDate()) || !has(weekDays, at.getDay())) {
      at.setDate(at.getDate() + 1);
      at.setHours(0, 0, 0, 0);
    } else if (!has(hours, at.getHours())) {
      at.setHours(at.getHours() + 1, 0, 0, 0);
    } else if (!has(minutes, at.getMinutes())) {
      at.setMinutes(at.getMinutes() + 1, 0, 0);
    } else {
      return at;
    }
  }
  return null;
}

module.exports = { invalidScheduleReason, normalSchedule, nextRun };
