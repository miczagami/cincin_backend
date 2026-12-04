/**
 * The scheduled jobs as staff see and change them in the admin dashboard
 * (documentation/ADMIN-DASHBOARD.md): each job's schedule, whether it is on, when it next runs and
 * how its runs went; turning one off or on, giving it its own schedule or its default one back, and
 * running it now. The jobs themselves, and their scheduling, are src/jobs/cronScheduler.js.
 */
const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const scheduler = require("../jobs/cronScheduler");
const { invalidScheduleReason, normalSchedule, nextRun } = require("../jobs/cronSchedule");

// A run still "running" this long after it started was cut off (its server stopped mid-run)
const STALE_RUN_MS = 6 * 60 * 60 * 1000;
const RUNS_SHOWN = 50;

function jobOrThrow(name) {
  const job = scheduler.findJob(name);
  if (!job) throw new AppError(`There is no scheduled job ${name}.`, 404);
  return job;
}

// A run as staff see it: one still "running" long after it started shows as "unfinished"
function runView(run, now) {
  if (!run) return null;
  const cutOff = run.status === "running" && now - run.startedAt > STALE_RUN_MS;
  return {
    id: run.id,
    trigger: run.trigger,
    triggeredById: run.triggeredById,
    status: cutOff ? "unfinished" : run.status,
    error: run.error,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.finishedAt ? run.finishedAt - run.startedAt : null,
  };
}

const isRunning = (name, lastRun) => scheduler.isRunningHere(name) || lastRun?.status === "running";

// `job` with staff's change `change` (its scheduled_jobs row, if any) and its latest run
function jobView(job, change, latest, now) {
  const schedule = scheduler.effectiveSchedule(job, change);
  const lastRun = runView(latest, now);
  return {
    name: job.name,
    label: job.label,
    about: job.about,
    defaultSchedule: job.schedule,
    customSchedule: change?.schedule ?? null,
    enabled: change ? change.enabled : true,
    schedule,
    nextRunAt: scheduler.isSchedulerRunning() && schedule ? nextRun(schedule, now) : null,
    lastRun,
    running: isRunning(job.name, lastRun),
    changedAt: change?.updatedAt ?? null,
    changedById: change?.updatedById ?? null,
  };
}

// Whether this server schedules the jobs at all (CRON_ENABLED), and the time zone their schedules are in
const schedulerInfo = () => ({
  schedulerEnabled: scheduler.isSchedulerRunning(),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

/** Every scheduled job, with its schedule, next run and latest run. */
async function listJobs(now = new Date()) {
  const [changes, latest] = await Promise.all([
    prisma.scheduledJob.findMany(),
    Promise.all(scheduler.JOBS.map((job) =>
      prisma.scheduledJobRun.findFirst({ where: { job: job.name }, orderBy: { startedAt: "desc" } }))),
  ]);
  const byName = new Map(changes.map((change) => [change.name, change]));
  return {
    ...schedulerInfo(),
    jobs: scheduler.JOBS.map((job, i) => jobView(job, byName.get(job.name), latest[i], now)),
  };
}

/** One job, with its runs of the last 30 days, newest first. */
async function getJob(name, now = new Date()) {
  const job = jobOrThrow(name);
  const [change, runs] = await Promise.all([
    prisma.scheduledJob.findUnique({ where: { name } }),
    prisma.scheduledJobRun.findMany({ where: { job: name }, orderBy: { startedAt: "desc" }, take: RUNS_SHOWN }),
  ]);
  return {
    ...schedulerInfo(),
    job: jobView(job, change, runs[0], now),
    runs: runs.map((run) => runView(run, now)),
  };
}

// Staff's change to a job, as the audit log records it
const changeView = (change) => ({ enabled: change ? change.enabled : true, schedule: change?.schedule ?? null });

/**
 * Turn a job off or on (`enabled`), and/or give it its own schedule (`schedule`, a cron
 * expression; null or its default schedule puts the default back). Applies at once on this server,
 * and within 30 seconds on the others. `audit(before, after)` returns the audit entry's write, made
 * in the same transaction. Resolves to the job as listJobs shows it.
 */
async function updateJob(name, { enabled, schedule } = {}, { actorId = null, audit } = {}) {
  const job = jobOrThrow(name);
  if (enabled === undefined && schedule === undefined) throw new AppError("Nothing to change.", 400);
  if (enabled !== undefined && typeof enabled !== "boolean") throw new AppError("enabled must be true or false.", 400);
  if (schedule !== undefined && schedule !== null) {
    const reason = invalidScheduleReason(schedule);
    if (reason) throw new AppError(`The schedule ${reason}.`, 400);
    schedule = normalSchedule(schedule);
  }

  const current = await prisma.scheduledJob.findUnique({ where: { name } });
  const next = {
    enabled: enabled ?? (current ? current.enabled : true),
    schedule: schedule === undefined ? (current?.schedule ?? null) : schedule === job.schedule ? null : schedule,
  };
  const write = prisma.scheduledJob.upsert({
    where: { name },
    create: { name, ...next, updatedById: actorId },
    update: { ...next, updatedById: actorId },
  });
  await prisma.$transaction(audit ? [write, audit(changeView(current), next)] : [write]);
  await scheduler.syncJobs();
  return (await getJob(name)).job;
}

/**
 * Undo staff's changes to a job: it is on again, on its default schedule. `audit` as for
 * updateJob. Resolves to the job as listJobs shows it.
 */
async function resetJob(name, { audit } = {}) {
  const job = jobOrThrow(name);
  const current = await prisma.scheduledJob.findUnique({ where: { name } });
  if (!current) throw new AppError(`${job.label} already runs on its default schedule.`, 409);
  const write = prisma.scheduledJob.deleteMany({ where: { name } });
  await prisma.$transaction(audit ? [write, audit(changeView(current), changeView(null))] : [write]);
  await scheduler.syncJobs();
  return (await getJob(name)).job;
}

/**
 * Start a run of the job now, on this server, for staff member `staffId`, whether or not it is on
 * or scheduled here. Refused while a run of it is going. `audit()` returns the audit entry's write,
 * made before the run starts. Resolves once the run has started, not finished: getJob shows how it
 * went.
 */
async function runJobNow(name, { staffId = null, audit } = {}) {
  const job = jobOrThrow(name);
  const latest = await prisma.scheduledJobRun.findFirst({ where: { job: name }, orderBy: { startedAt: "desc" } });
  if (isRunning(name, runView(latest, new Date()))) {
    throw new AppError(`${job.label} is running now. Wait for it to finish.`, 409);
  }
  if (audit) await audit();
  scheduler.runJob(job, { trigger: "manual", staffId }).catch(() => {}); // it reports its own failure
  return { started: true };
}

module.exports = { listJobs, getJob, updateJob, resetJob, runJobNow, STALE_RUN_MS };
