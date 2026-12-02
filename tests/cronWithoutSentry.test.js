/**
 * With SENTRY_DSN unset the SDK never starts, and the scheduled jobs run just as before.
 */
jest.mock("../src/config/database", () => ({ season: { findMany: jest.fn() } }));

const Sentry = require("@sentry/node");
const prisma = require("../src/config/database");
const { initCronJobs } = require("../src/jobs/cronScheduler");
const { captureConsole } = require("./captureConsole");

test("without the SDK, a scheduled job still runs, and its failure is still caught and logged", async () => {
  const consoleOut = captureConsole();
  const jobs = {};
  initCronJobs({ cron: { schedule: (_expression, run, { name }) => { jobs[name] = run; } } });
  prisma.season.findMany.mockRejectedValue(new Error("Connection pool timed out"));

  await expect(jobs["expire-seasons"]()).resolves.toBeUndefined();

  consoleOut.restore();
  expect(Sentry.isInitialized()).toBe(false);
  expect(prisma.season.findMany).toHaveBeenCalled();
  expect(consoleOut.output()).toContain("[Cron] Expired season check failed: Connection pool timed out");
});
