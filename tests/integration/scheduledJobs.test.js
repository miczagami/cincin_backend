/**
 * Scheduled jobs in the admin dashboard (/api/admin/jobs, documentation/ADMIN-DASHBOARD.md): staff
 * see each job's schedule, next and last run; admin staff turn one off or on, give it its own
 * schedule or its default back, and run it now. node-cron is replaced by a stand-in that records
 * what is scheduled, and runs a job when the test says.
 */
const { startServer, client, createUser, prisma } = require("./helpers");
const { setStaffRole } = require("../../scripts/set-staff-role");
const scheduler = require("../../src/jobs/cronScheduler");
const subscriptionService = require("../../src/services/subscriptionService");

let server;
let api;
let supportToken;
let adminToken;
let adminStaff;
let cron;

// Stands in for node-cron: the tasks scheduled on it, each with its expression and whether it stopped
function fakeCron() {
  const tasks = [];
  return {
    tasks,
    schedule(expression, run, { name }) {
      const task = { expression, run, name, stopped: false, stop() { task.stopped = true; } };
      tasks.push(task);
      return task;
    },
    // The live (not stopped) task of job `name`
    live: (name) => tasks.filter((task) => task.name === name && !task.stopped),
  };
}

const runsOf = (job) => prisma.scheduledJobRun.findMany({ where: { job }, orderBy: { startedAt: "desc" } });
const lastAction = (targetId) => prisma.staffAction.findFirst({ where: { targetId }, orderBy: { createdAt: "desc" } });

// Wait until `job` has a finished run
async function finishedRun(job) {
  for (let i = 0; i < 100; i += 1) {
    const [run] = await runsOf(job);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${job} never finished`);
}

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  const support = await createUser();
  adminStaff = await createUser();
  await setStaffRole(support.id, "support");
  await setStaffRole(adminStaff.id, "admin");
  supportToken = await api.login(support.email);
  adminToken = await api.login(adminStaff.email);
});
beforeEach(async () => {
  await prisma.scheduledJob.deleteMany();
  await prisma.scheduledJobRun.deleteMany();
  cron = fakeCron();
  await scheduler.initCronJobs({ cron, syncMs: 60 * 60 * 1000 });
});
afterEach(() => {
  scheduler.stopCronJobs();
  jest.restoreAllMocks();
});
afterAll(async () => {
  await server.close();
  await prisma.$disconnect();
});

describe("seeing them", () => {
  test("support staff see every job, its schedule and its next run", async () => {
    const res = await api.get("/admin/jobs", { token: supportToken });

    expect(res.status).toBe(200);
    expect(res.body.schedulerEnabled).toBe(true);
    expect(res.body.jobs.map((job) => job.name)).toEqual(scheduler.JOBS.map((job) => job.name));
    const comps = res.body.jobs.find((job) => job.name === "expire-comped-pro");
    expect(comps).toMatchObject({ enabled: true, schedule: "15 * * * *", defaultSchedule: "15 * * * *", customSchedule: null, lastRun: null, running: false });
    expect(new Date(comps.nextRunAt).getMinutes()).toBe(15);
    expect(new Date(comps.nextRunAt) - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  test("a run on its schedule is recorded, and shows as the job's last run", async () => {
    await cron.live("expire-comped-pro")[0].run();

    const [run] = await runsOf("expire-comped-pro");
    expect(run).toMatchObject({ trigger: "schedule", status: "ok", triggeredById: null });
    const res = await api.get("/admin/jobs/expire-comped-pro", { token: supportToken });
    expect(res.body.job.lastRun).toMatchObject({ id: run.id, status: "ok", trigger: "schedule" });
    expect(res.body.runs).toHaveLength(1);
  });

  test("a failed run is recorded with its error", async () => {
    jest.spyOn(subscriptionService, "expireCompedPro").mockRejectedValue(new Error("Connection pool timed out"));

    await cron.live("expire-comped-pro")[0].run();

    const [run] = await runsOf("expire-comped-pro");
    expect(run).toMatchObject({ status: "error", error: "Connection pool timed out" });
  });

  test("an unknown job is 404", async () => {
    expect((await api.get("/admin/jobs/nope", { token: supportToken })).status).toBe(404);
  });
});

describe("changing them", () => {
  test("a new schedule takes over at once, and is in the audit log", async () => {
    const res = await api.patch("/admin/jobs/expire-comped-pro", { schedule: "45  */2 * * *" }, { token: adminToken });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ schedule: "45 */2 * * *", customSchedule: "45 */2 * * *", enabled: true });
    expect(cron.live("expire-comped-pro").map((task) => task.expression)).toEqual(["45 */2 * * *"]);
    const action = await lastAction("expire-comped-pro");
    expect(action).toMatchObject({ action: "job.update", targetType: "job", actorId: adminStaff.id });
    expect(action.details).toEqual({
      before: { enabled: true, schedule: null },
      after: { enabled: true, schedule: "45 */2 * * *" },
    });
  });

  test("turning a job off stops it, and on again starts it on the same schedule", async () => {
    await api.patch("/admin/jobs/weekly-standings", { schedule: "0 8 * * 1" }, { token: adminToken });

    const off = await api.patch("/admin/jobs/weekly-standings", { enabled: false }, { token: adminToken });
    expect(off.body).toMatchObject({ enabled: false, schedule: null, nextRunAt: null });
    expect(cron.live("weekly-standings")).toHaveLength(0);

    const on = await api.patch("/admin/jobs/weekly-standings", { enabled: true }, { token: adminToken });
    expect(on.body).toMatchObject({ enabled: true, schedule: "0 8 * * 1" });
    expect(cron.live("weekly-standings").map((task) => task.expression)).toEqual(["0 8 * * 1"]);
  });

  test("resetting puts the default schedule back, and a job with nothing changed can't be reset", async () => {
    await api.patch("/admin/jobs/expire-seasons", { enabled: false, schedule: "5 * * * *" }, { token: adminToken });

    const res = await api.delete("/admin/jobs/expire-seasons", { token: adminToken });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, schedule: "0 * * * *", customSchedule: null });
    expect(cron.live("expire-seasons").map((task) => task.expression)).toEqual(["0 * * * *"]);
    expect((await lastAction("expire-seasons")).action).toBe("job.reset");
    expect((await api.delete("/admin/jobs/expire-seasons", { token: adminToken })).status).toBe(409);
  });

  test("a schedule that isn't five valid fields, or never runs, is refused", async () => {
    for (const schedule of ["0 * * *", "61 * * * *", "0 0 * * * *", "0 0 31 2 *", ""]) {
      const res = await api.patch("/admin/jobs/expire-seasons", { schedule }, { token: adminToken });
      expect(res.status).toBe(400);
    }
    expect((await api.patch("/admin/jobs/expire-seasons", { enabled: "no" }, { token: adminToken })).status).toBe(400);
    expect((await api.patch("/admin/jobs/expire-seasons", {}, { token: adminToken })).status).toBe(400);
    expect(await prisma.scheduledJob.count()).toBe(0);
  });

  test("another server's change is picked up when the jobs sync", async () => {
    await prisma.scheduledJob.create({ data: { name: "season-reminders", enabled: true, schedule: "30 11 * * *" } });

    await scheduler.syncJobs();

    expect(cron.live("season-reminders").map((task) => task.expression)).toEqual(["30 11 * * *"]);
  });

  test("support staff can look but not change, reset or run", async () => {
    expect((await api.patch("/admin/jobs/expire-seasons", { enabled: false }, { token: supportToken })).status).toBe(403);
    expect((await api.delete("/admin/jobs/expire-seasons", { token: supportToken })).status).toBe(403);
    expect((await api.post("/admin/jobs/expire-seasons/run", {}, { token: supportToken })).status).toBe(403);
  });
});

describe("running one now", () => {
  test("starts it, records who did, and puts it in the audit log", async () => {
    const res = await api.post("/admin/jobs/expire-comped-pro/run", {}, { token: adminToken });

    expect(res.status).toBe(202);
    const run = await finishedRun("expire-comped-pro");
    expect(run).toMatchObject({ trigger: "manual", status: "ok", triggeredById: adminStaff.id });
    expect((await lastAction("expire-comped-pro")).action).toBe("job.run");
  });

  test("works on a job that's turned off", async () => {
    await api.patch("/admin/jobs/expire-comped-pro", { enabled: false }, { token: adminToken });

    expect((await api.post("/admin/jobs/expire-comped-pro/run", {}, { token: adminToken })).status).toBe(202);
    expect((await finishedRun("expire-comped-pro")).status).toBe("ok");
  });

  test("is refused while a run is going, but not after one was cut off hours ago", async () => {
    const running = await prisma.scheduledJobRun.create({ data: { job: "expire-comped-pro", trigger: "schedule", status: "running" } });
    expect((await api.post("/admin/jobs/expire-comped-pro/run", {}, { token: adminToken })).status).toBe(409);

    await prisma.scheduledJobRun.update({ where: { id: running.id }, data: { startedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } });
    const list = await api.get("/admin/jobs", { token: adminToken });
    expect(list.body.jobs.find((job) => job.name === "expire-comped-pro").lastRun.status).toBe("unfinished");
    expect((await api.post("/admin/jobs/expire-comped-pro/run", {}, { token: adminToken })).status).toBe(202);
    await finishedRun("expire-comped-pro");
  });
});
