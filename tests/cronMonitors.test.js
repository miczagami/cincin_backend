/**
 * @jest-environment ./tests/timeZoneEnvironment.js
 * @jest-environment-options {"timeZone": "Australia/Sydney"}
 *
 * Each scheduled job checks in to its own Sentry cron monitor, so a missed, late or failed
 * run alerts. node-cron is replaced by a fake that runs a job on demand; the real SDK
 * records the check-ins it would send. The process clock is in Sydney, not UTC, so a monitor
 * that ignored the process time zone would show.
 */
jest.mock("../src/config/database", () => ({
  season: { findMany: jest.fn(), findUnique: jest.fn() },
  user: { findMany: jest.fn(), findUnique: jest.fn() },
  gamePlayer: { count: jest.fn() },
  game: { findMany: jest.fn(), updateMany: jest.fn() },
  $transaction: jest.fn(),
}));

const prisma = require("../src/config/database");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const { initCronJobs } = require("../src/jobs/cronScheduler");

// Stands in for node-cron: records each schedule() call, and runs a job when the test says
function fakeCron() {
  const jobs = [];
  return {
    jobs,
    schedule: (expression, run, options) => { jobs.push({ expression, run, name: options?.name }); },
    run: (name) => jobs.find((job) => job.name === name).run(),
  };
}

// The production schedules (research/production-config-checklist.md §11)
const SCHEDULE = [
  { name: "expire-seasons", expression: "0 * * * *" },
  { name: "monthly-wrapped", expression: "0 6 1 * *" },
  { name: "quarterly-summary", expression: "0 7 1 1,4,7,10 *" },
  { name: "weekly-standings", expression: "0 9 * * 1" },
  { name: "season-reminders", expression: "0 10 * * *" },
  { name: "expire-idle-games", expression: "30 * * * *" },
  { name: "purge-deleted-accounts", expression: "0 3 * * *" },
  { name: "expire-comped-pro", expression: "15 * * * *" },
  { name: "delete-old-scan-photos", expression: "30 3 * * *" },
];

let cron;
let consoleOut;
beforeEach(async () => {
  consoleOut = captureConsole();
  prisma.season.findMany.mockResolvedValue([]);
  prisma.user.findMany.mockResolvedValue([]);
  prisma.game.findMany.mockResolvedValue([]);
  prisma.game.updateMany.mockResolvedValue({ count: 0 });
  cron = fakeCron();
  initCronJobs({ cron });
  await sentry.clear();
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});
afterAll(() => sentry.stop());

test("the jobs are scheduled as named jobs, on their production schedules", () => {
  expect(cron.jobs.map(({ name, expression }) => ({ name, expression }))).toEqual(SCHEDULE);
});

test("a run that succeeds checks in as in progress, then ok, with its schedule", async () => {
  await cron.run("expire-seasons");

  const checkIns = await sentry.checkIns();
  expect(checkIns.map(({ monitor_slug, status }) => ({ monitor_slug, status }))).toEqual([
    { monitor_slug: "expire-seasons", status: "in_progress" },
    { monitor_slug: "expire-seasons", status: "ok" },
  ]);
  // The schedule upserts the monitor, so Sentry knows when a run is due and alerts on a missed one.
  // node-cron runs on the process clock (UTC in production), so the schedule is read in its zone.
  expect(checkIns[0].monitor_config).toMatchObject({
    schedule: { type: "crontab", value: "0 * * * *" },
    timezone: "Australia/Sydney",
  });
});

test("every job checks in to its own monitor", async () => {
  for (const { name } of SCHEDULE) await cron.run(name);

  const slugs = (await sentry.checkIns()).filter((c) => c.status === "ok").map((c) => c.monitor_slug);
  expect(slugs).toEqual(SCHEDULE.map(({ name }) => name));
});

test("a run that fails checks in as an error, and the failure is reported, tagged with the job", async () => {
  prisma.season.findMany.mockRejectedValue(new Error("Connection pool timed out"));

  await cron.run("expire-seasons");

  const statuses = (await sentry.checkIns()).map((c) => c.status);
  expect(statuses).toEqual(["in_progress", "error"]);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection pool timed out" }] },
    tags: { cron: "expire-seasons" },
  });
});

test("a failed run is still caught, so it doesn't crash the API", async () => {
  prisma.season.findMany.mockRejectedValue(new Error("Connection pool timed out"));

  await expect(cron.run("expire-seasons")).resolves.toBeUndefined();
  expect(consoleOut.output()).toContain("Connection pool timed out");
});

test.each([
  ["monthly-wrapped", "a player", () => {
    prisma.user.findMany.mockResolvedValue([{ id: "user-7f3a" }]);
    prisma.user.findUnique.mockRejectedValue(new Error("Item failed")); // building their Wrapped card
  }, { user: { id: "user-7f3a" } }],
  ["quarterly-summary", "a player", () => {
    prisma.user.findMany.mockResolvedValue([{ id: "user-7f3a" }]);
    prisma.gamePlayer.count.mockRejectedValue(new Error("Item failed")); // counting their games
  }, { user: { id: "user-7f3a" } }],
  ["weekly-standings", "a club's season", () => {
    prisma.season.findMany.mockResolvedValue([{ id: "season-1", clubId: "club-1", club: { name: "Vine St", members: [] } }]);
    prisma.season.findUnique.mockRejectedValue(new Error("Item failed")); // its leaderboard
  }, {}],
  ["purge-deleted-accounts", "a deleted account", () => {
    prisma.user.findMany.mockResolvedValue([{ id: "user-7f3a", stripeCustomerId: null, ageVerifyRef: null }]);
    prisma.$transaction.mockRejectedValue(new Error("Item failed")); // erasing its data
  }, { user: { id: "user-7f3a" } }],
])("in %s, a failure for %s is reported, tagged with the job, while the run carries on", async (job, _item, arrange, extra) => {
  arrange();

  await cron.run(job);

  expect((await sentry.checkIns()).map((c) => c.status)).toEqual(["in_progress", "ok"]);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  // Only the tag and player are checked: the query that fails first belongs to each job's service
  expect(events[0]).toMatchObject({ tags: { cron: job }, ...extra });
});

test("the idle-game job logs how many games its sweep expired", async () => {
  prisma.game.findMany.mockResolvedValue([{ id: "game-1" }, { id: "game-2" }]);
  prisma.game.updateMany.mockResolvedValue({ count: 2 });

  await cron.run("expire-idle-games");

  expect(consoleOut.output()).toContain("[Cron] Expired 2 idle game(s)");
});

test("the idle-game job also cancels expired lobbies, and logs how many", async () => {
  prisma.game.findMany.mockResolvedValueOnce([{ id: "game-1" }, { id: "game-2" }]).mockResolvedValueOnce([{ id: "lobby-1" }]);
  prisma.game.updateMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 1 });

  await cron.run("expire-idle-games");

  expect(prisma.game.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ status: "LOBBY" }),
    data: expect.objectContaining({ status: "CANCELLED" }),
  }));
  expect(consoleOut.output()).toContain("[Cron] Expired 2 idle game(s)");
  expect(consoleOut.output()).toContain("[Cron] Cancelled 1 expired lobby/lobbies");
});

test("a failure cancelling expired lobbies fails the idle-game job's run, and is reported", async () => {
  prisma.game.updateMany.mockResolvedValueOnce({ count: 0 }).mockRejectedValueOnce(new Error("Connection pool timed out"));

  await cron.run("expire-idle-games");

  expect((await sentry.checkIns()).map((c) => c.status)).toEqual(["in_progress", "error"]);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ tags: { cron: "expire-idle-games" } });
});
