const { monitorCronJob, reportError, scrubLogText } = require("../monitoring");

// ═══════════════════════════════════════════════════════════════
//  CRON SCHEDULER — Phase 4
//  Timeline ref: Weeks 16–17
//
//  Scheduled jobs:
//    1. Check & auto-end expired seasons (hourly)
//    2. Generate Monthly Palate Wrapped summaries (1st of month)
//    3. Generate Quarterly Summaries (1st of Jan/Apr/Jul/Oct)
//    4. Send weekly Cellar Club standings digest (Mondays)
//    5. Send season-ending-soon reminders (daily)
//    6. Expire multi-device games left idle in progress, and cancel
//       expired multi-device lobbies and day-old pass-the-phone
//       lobbies (hourly)
//    7. Purge deleted accounts past the grace period (daily)
//    8. End comped Pro that has run out (hourly)
//    9. Delete label scan photos past the 90 days they are kept (daily)
//
//  Uses node-cron for scheduling. Each run checks in to a Sentry
//  cron monitor; a failure is logged and reported, and doesn't
//  crash the process. Staff can turn a job off, change its
//  schedule or run it now in the admin dashboard; each run is
//  recorded (see SCHEDULING, STAFF CHANGES AND RUN HISTORY).
// ═══════════════════════════════════════════════════════════════

// Each job's name is its Sentry cron monitor's slug. Each run checks in (in progress, then ok
// or error) with the job's schedule, so Sentry alerts on a missed, late or failed run.
const JOBS = [
  {
    // 1. Check expired seasons — hourly
    name: "expire-seasons",
    about: "Ends Cellar Club seasons whose end date has passed, and starts the next one.",
    schedule: "0 * * * *",
    starting: "Checking for expired seasons...",
    label: "Expired season check",
    run: async () => {
      const cellarClubService = require("../services/cellarClubService");
      const count = await cellarClubService.checkExpiredSeasons();
      if (count > 0) console.log(`[Cron] Auto-ended ${count} season(s)`);
    },
  },
  {
    // 2. Monthly Palate Wrapped — 1st of every month at 06:00
    name: "monthly-wrapped",
    about: "Makes last month's Palate Wrapped card for each Pro player who played, and tells them.",
    schedule: "0 6 1 * *",
    starting: "Generating Monthly Palate Wrapped summaries...",
    label: "Monthly Wrapped generation",
    run: async () => {
      const count = await generateMonthlyWrappedSummaries();
      console.log(`[Cron] Generated ${count} Palate Wrapped card(s)`);
    },
  },
  {
    // 3. Quarterly Summary — 1st of Jan/Apr/Jul/Oct at 07:00
    name: "quarterly-summary",
    about: "Makes last quarter's summary for each Pro player who played, and tells them.",
    schedule: "0 7 1 1,4,7,10 *",
    starting: "Generating Quarterly Summaries...",
    label: "Quarterly summary generation",
    run: async () => {
      const count = await generateQuarterlySummaries();
      console.log(`[Cron] Generated ${count} quarterly summary/summaries`);
    },
  },
  {
    // 4. Weekly Cellar Club standings — Mondays at 09:00
    name: "weekly-standings",
    about: "Sends each member of a club with an active season its standings.",
    schedule: "0 9 * * 1",
    starting: "Sending weekly Cellar Club standings...",
    label: "Weekly standings",
    run: async () => {
      const count = await sendWeeklyStandingsDigest();
      console.log(`[Cron] Sent ${count} weekly standings digest(s)`);
    },
  },
  {
    // 5. Season ending soon reminders — daily at 10:00
    name: "season-reminders",
    about: "Tells club members a season ends in a week, or tomorrow.",
    schedule: "0 10 * * *",
    starting: "Checking for season-ending-soon reminders...",
    label: "Season ending reminders",
    run: async () => {
      const count = await sendSeasonEndingReminders();
      console.log(`[Cron] Sent ${count} season-ending reminder(s)`);
    },
  },
  {
    // 6. Expire idle games and cancel expired lobbies — hourly, at half past, clear of the jobs
    // that run on the hour
    name: "expire-idle-games",
    about: "Ends multi-device games left idle, and cancels lobbies nobody started.",
    schedule: "30 * * * *",
    starting: "Checking for idle games and expired lobbies...",
    label: "Idle game check",
    run: async () => {
      const expired = await expireIdleGames();
      if (expired > 0) console.log(`[Cron] Expired ${expired} idle game(s)`);
      const cancelled = await cancelExpiredLobbies();
      if (cancelled > 0) console.log(`[Cron] Cancelled ${cancelled} expired lobby/lobbies`);
    },
  },
  {
    // 7. Erase deleted accounts' personal data once the grace period is over (#39) — daily at 03:00
    name: "purge-deleted-accounts",
    about: "Erases the personal data of accounts deleted longer ago than the grace period.",
    schedule: "0 3 * * *",
    starting: "Purging deleted accounts past the grace period...",
    label: "Deleted account purge",
    run: async () => {
      const { purgeDeletedAccounts } = require("../services/accountPurgeService");
      await purgeDeletedAccounts();
    },
  },
  {
    // 8. End comped Pro (given by staff in the admin dashboard) that has run out — hourly, at a
    // quarter past, clear of the other hourly jobs
    name: "expire-comped-pro",
    about: "Makes players whose comped Pro has run out Free again.",
    schedule: "15 * * * *",
    starting: "Ending comped Pro that has run out...",
    label: "Comped Pro expiry",
    run: async () => {
      const { expireCompedPro } = require("../services/subscriptionService");
      const ended = await expireCompedPro();
      if (ended > 0) console.log(`[Cron] Ended ${ended} comped Pro subscription(s)`);
    },
  },
  {
    // 9. Delete scan photos past the days they are kept — daily at 03:30, after the account purge
    name: "delete-old-scan-photos",
    about: "Deletes the label photos of scans taken more than 90 days ago.",
    schedule: "30 3 * * *",
    starting: "Deleting old scan photos...",
    label: "Old scan photo deletion",
    run: async () => {
      const { deleteOldScanPhotos } = require("../services/storageService");
      const deleted = await deleteOldScanPhotos();
      if (deleted > 0) console.log(`[Cron] Deleted ${deleted} old scan photo(s)`);
    },
  },
];

// ═══════════════════════════════════════════
//  SCHEDULING, STAFF CHANGES AND RUN HISTORY
// ═══════════════════════════════════════════
//
// Staff can turn a job off, or give it its own schedule, in the admin dashboard
// (scheduledJobService, the scheduled_jobs table). Each server schedules the jobs again when that
// changes: at once on the server the change was made on, and within SYNC_MS on the others. Each run,
// on its schedule or started by staff, is recorded in scheduled_job_runs for RUN_HISTORY_DAYS.

const SYNC_MS = 30 * 1000;
const RUN_HISTORY_DAYS = 30;

let cronLib = null; // node-cron, or a test's stand-in, once initCronJobs has run
const scheduled = new Map(); // job name -> { schedule, task } for each job scheduled on this server
const running = new Set(); // names of the jobs running on this server now
let syncTimer = null;

const findJob = (name) => JOBS.find((job) => job.name === name);

/** The schedule `job` runs on with staff's change `change` (a scheduled_jobs row), or null when off. */
function effectiveSchedule(job, change) {
  if (change && !change.enabled) return null;
  return change?.schedule || job.schedule;
}

// Schedule each job as staff's changes (scheduled_jobs rows) say, stopping and starting only the
// jobs whose schedule changed
function applyChanges(changes) {
  if (!cronLib) return;
  const byName = new Map(changes.map((change) => [change.name, change]));
  for (const job of JOBS) {
    const schedule = effectiveSchedule(job, byName.get(job.name));
    const current = scheduled.get(job.name);
    if ((current?.schedule ?? null) === schedule) continue;
    current?.task?.stop?.();
    scheduled.delete(job.name);
    if (schedule) {
      const task = cronLib.schedule(schedule, async () => { await runJob(job); }, { name: job.name });
      scheduled.set(job.name, { schedule, task });
    }
  }
}

/**
 * Read staff's changes to the jobs and schedule them accordingly. If they can't be read, the jobs
 * keep the schedules they have (on default schedules, before the first read).
 */
async function syncJobs() {
  if (!cronLib) return;
  let changes;
  try {
    changes = await require("../config/database").scheduledJob.findMany();
  } catch (err) {
    console.error("[Cron] Couldn't read staff's changes to the scheduled jobs:", err.message);
    if (scheduled.size === 0) applyChanges([]);
    return;
  }
  applyChanges(changes);
}

// Record the start of a run; resolves to its row, or null when it couldn't be recorded (the job
// still runs)
async function recordStart(job, trigger, staffId) {
  try {
    return await require("../config/database").scheduledJobRun.create({
      data: { job: job.name, trigger, triggeredById: staffId, status: "running" },
    });
  } catch (err) {
    console.error(`[Cron] Couldn't record the start of ${job.name}:`, err.message);
    return null;
  }
}

// Record how a run ended, and forget this job's runs older than RUN_HISTORY_DAYS
async function recordEnd(job, run, error) {
  if (!run) return;
  const prisma = require("../config/database");
  try {
    await prisma.scheduledJobRun.update({
      where: { id: run.id },
      data: {
        status: error ? "error" : "ok",
        error: error ? scrubLogText(String(error.message || error)).slice(0, 1000) : null,
        finishedAt: new Date(),
      },
    });
    await prisma.scheduledJobRun.deleteMany({
      where: { job: job.name, startedAt: { lt: new Date(Date.now() - RUN_HISTORY_DAYS * 24 * 60 * 60 * 1000) } },
    });
  } catch (err) {
    console.error(`[Cron] Couldn't record the end of ${job.name}:`, err.message);
  }
}

/**
 * Run `job` once: on its schedule (trigger "schedule"), or started by staff member `staffId`
 * ("manual"). A run on its schedule checks in to the job's Sentry cron monitor; one started by
 * staff doesn't, as it is no scheduled run. A failed run is logged and reported, never thrown:
 * node-cron would leave it unhandled. A job already running on this server isn't started again.
 * Resolves to true when it ran, false when it didn't start.
 */
async function runJob(job, { trigger = "schedule", staffId = null } = {}) {
  if (running.has(job.name)) {
    console.warn(`[Cron] ${job.label} is still running: not started again`);
    return false;
  }
  running.add(job.name);
  try {
    console.log(`[Cron] ${job.starting}`);
    const run = await recordStart(job, trigger, staffId);
    let error = null;
    try {
      if (trigger === "schedule") {
        await monitorCronJob(job.name, scheduled.get(job.name)?.schedule ?? job.schedule, job.run);
      } else {
        await job.run();
      }
    } catch (err) {
      error = err;
      console.error(`[Cron] ${job.label} failed:`, err.message);
      reportError(err, { tags: { cron: job.name } });
    }
    await recordEnd(job, run, error);
    return true;
  } finally {
    running.delete(job.name);
  }
}

/** Whether `name` is running on this server now. */
const isRunningHere = (name) => running.has(name);

/**
 * Start the scheduled jobs on their schedules, as staff have set them, and follow staff's changes
 * every `syncMs`. Called from server.js on startup when cron is enabled. `cron` defaults to
 * node-cron. Resolves once the jobs are scheduled.
 */
function initCronJobs({ cron, syncMs = SYNC_MS } = {}) {
  if (!cron) {
    try {
      cron = require("node-cron");
    } catch (err) {
      console.warn("[Cron] node-cron not installed — scheduled jobs disabled");
      return Promise.resolve();
    }
  }

  stopCronJobs();
  cronLib = cron;
  console.log("[Cron] Initialising scheduled jobs...");
  syncTimer = setInterval(syncJobs, syncMs);
  syncTimer.unref?.();
  return syncJobs().then(() => console.log("[Cron] All scheduled jobs initialised"));
}

/** Stop every scheduled job on this server, and stop following staff's changes. */
function stopCronJobs() {
  clearInterval(syncTimer);
  syncTimer = null;
  for (const { task } of scheduled.values()) task?.stop?.();
  scheduled.clear();
  cronLib = null;
}

/** Whether this server schedules the jobs (CRON_ENABLED, and initCronJobs has run). */
const isSchedulerRunning = () => cronLib !== null;

// ═══════════════════════════════════════════
//  JOB IMPLEMENTATIONS
// ═══════════════════════════════════════════

/**
 * Generate Monthly Palate Wrapped for all eligible Pro users (Section 10.4.1).
 * Eligible: Pro users who played at least 1 game in the previous month.
 */
async function generateMonthlyWrappedSummaries() {
  const prisma = require("../config/database");
  const palateProfileService = require("../services/palateProfileService");
  const notificationService = require("../services/notificationService");

  const now = new Date();
  const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  // Find Pro users who played games last month
  const eligibleUsers = await prisma.user.findMany({
    where: {
      subscriptionTier: "PRO",
      deletedAt: null,
      gamePlayers: {
        some: {
          game: {
            status: "COMPLETED",
            endedAt: {
              gte: prevMonth,
              lt: new Date(now.getFullYear(), now.getMonth(), 1),
            },
          },
        },
      },
    },
    select: { id: true },
  });

  let count = 0;
  for (const user of eligibleUsers) {
    try {
      await palateProfileService.generateWrappedCard(user.id, {
        month: prevMonth.getMonth(),
        year: prevMonth.getFullYear(),
      });

      await notificationService.createNotification(user.id, {
        type: "monthly_palate_wrapped",
        title: "Your Monthly Palate Wrapped is ready!",
        body: `See how your palate performed in ${prevMonth.toLocaleDateString("en-AU", { month: "long" })}.`,
        data: { month: prevMonth.getMonth(), year: prevMonth.getFullYear() },
      });

      count++;
    } catch (err) {
      console.error(`[Cron] Wrapped generation failed for user ${user.id}:`, err.message);
      reportError(err, { userId: user.id, tags: { cron: "monthly-wrapped" } });
    }
  }

  return count;
}

/**
 * Generate Quarterly Summaries for Pro users (Section 10.4.2).
 * STUB: Generates skeleton data — full implementation includes
 * 3-month trend, comparison to previous quarter, bottles scanned, new flavours.
 */
async function generateQuarterlySummaries() {
  const prisma = require("../config/database");
  const notificationService = require("../services/notificationService");

  const now = new Date();
  const quarterStart = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3 - 3, 1);
  const quarterEnd = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 0);

  const eligibleUsers = await prisma.user.findMany({
    where: {
      subscriptionTier: "PRO",
      deletedAt: null,
      gamePlayers: {
        some: {
          game: {
            status: "COMPLETED",
            endedAt: { gte: quarterStart, lte: quarterEnd },
          },
        },
      },
    },
    select: { id: true },
  });

  let count = 0;
  for (const user of eligibleUsers) {
    try {
      // STUB: Phase 5 will add full quarterly trend analysis
      // For now, create a summary record with basic data
      const gamesPlayed = await prisma.gamePlayer.count({
        where: {
          userId: user.id,
          game: {
            status: "COMPLETED",
            endedAt: { gte: quarterStart, lte: quarterEnd },
          },
        },
      });

      await prisma.engagementSummary.upsert({
        where: {
          userId_type_periodStart: {
            userId: user.id,
            type: "quarterly_summary",
            periodStart: quarterStart,
          },
        },
        update: { data: { gamesPlayed, generatedAt: now } },
        create: {
          userId: user.id,
          type: "quarterly_summary",
          periodStart: quarterStart,
          periodEnd: quarterEnd,
          data: { gamesPlayed, generatedAt: now },
        },
      });

      await notificationService.createNotification(user.id, {
        type: "quarterly_summary",
        title: "Your Quarterly Summary is ready!",
        body: `You played ${gamesPlayed} game(s) this quarter. See your full breakdown.`,
        data: { periodStart: quarterStart, periodEnd: quarterEnd },
      });

      count++;
    } catch (err) {
      console.error(`[Cron] Quarterly summary failed for user ${user.id}:`, err.message);
      reportError(err, { userId: user.id, tags: { cron: "quarterly-summary" } });
    }
  }

  return count;
}

/**
 * Send weekly Cellar Club standings to members (Section 10.2).
 */
async function sendWeeklyStandingsDigest() {
  const prisma = require("../config/database");
  const cellarClubService = require("../services/cellarClubService");
  const notificationService = require("../services/notificationService");

  // Find all clubs with active seasons
  const activeSeasons = await prisma.season.findMany({
    where: { status: "ACTIVE" },
    include: {
      club: {
        include: {
          members: {
            where: { leftAt: null },
            select: { userId: true },
          },
        },
      },
    },
  });

  let count = 0;
  for (const season of activeSeasons) {
    try {
      const leaderboard = await cellarClubService.getSeasonLeaderboard(
        season.clubId,
        season.id
      );

      if (leaderboard.length === 0) continue;

      const leader = leaderboard[0];
      for (const member of season.club.members) {
        const playerRank = leaderboard.find((p) => p.userId === member.userId);
        const rankText = playerRank
          ? `You're #${playerRank.rank} with ${playerRank.totalScore} pts`
          : "Check your standings";

        await notificationService.createNotification(member.userId, {
          type: "weekly_standings",
          title: `${season.club.name} Weekly Update`,
          body: `${leader.displayName} leads with ${leader.totalScore} pts. ${rankText}.`,
          data: { clubId: season.clubId, seasonId: season.id },
        });
        count++;
      }
    } catch (err) {
      console.error(`[Cron] Weekly standings failed for season ${season.id}:`, err.message);
      reportError(err, { tags: { cron: "weekly-standings" } });
    }
  }

  return count;
}

/**
 * Send season-ending-soon reminders (Section 10.2).
 * Triggers at 7 days and 1 day before season end.
 */
async function sendSeasonEndingReminders() {
  const prisma = require("../config/database");
  const notificationService = require("../services/notificationService");

  const now = new Date();
  const oneDay = 24 * 60 * 60 * 1000;
  const sevenDays = 7 * oneDay;

  // Find seasons ending in ~7 days or ~1 day
  const endingSoons = await prisma.season.findMany({
    where: {
      status: "ACTIVE",
      endDate: { not: null },
    },
    include: {
      club: {
        include: {
          members: {
            where: { leftAt: null },
            select: { userId: true },
          },
        },
      },
    },
  });

  let count = 0;
  for (const season of endingSoons) {
    if (!season.endDate) continue;

    const timeUntilEnd = season.endDate.getTime() - now.getTime();
    let reminderType = null;

    if (timeUntilEnd > 0 && timeUntilEnd <= oneDay + 3600000 && timeUntilEnd > oneDay - 3600000) {
      reminderType = "1_day";
    } else if (timeUntilEnd > 0 && timeUntilEnd <= sevenDays + 3600000 && timeUntilEnd > sevenDays - 3600000) {
      reminderType = "7_days";
    }

    if (!reminderType) continue;

    // The ABAC copy audit (C4): say when the standings lock, and never urge members to play before then
    const clubName = season.club.name;
    const { title, body } = reminderType === "1_day"
      ? { title: `${clubName} season wraps up tomorrow`, body: "Standings lock tomorrow. See where you finish." }
      : { title: `${clubName} season wraps up in a week`, body: `One week left in ${clubName}'s season. Check the standings.` };

    for (const member of season.club.members) {
      try {
        await notificationService.createNotification(member.userId, {
          type: "season_ending",
          title,
          body,
          data: {
            clubId: season.clubId,
            seasonId: season.id,
            daysRemaining: reminderType === "1_day" ? 1 : 7,
          },
        });
        count++;
      } catch (err) {
        // Skip individual failures
      }
    }
  }

  return count;
}

// How long a game in progress goes with nothing happening in it before the sweep ends it
const IDLE_GAME_MS = 30 * 60 * 1000;

/**
 * End the multi-device games left in progress with nothing running them, as EXPIRED (#36). After a
 * restart, a multi-device game has no round timer, and its players can't rejoin, so it would stay
 * in progress until its host ended it. A game is idle once nothing has happened in it for
 * IDLE_GAME_MS before `now`: the game itself not written (a round starting, a guess over a socket),
 * no round revealed, and no guess (a guess over REST writes only the guess). roundStartedAt is
 * written with the game, so the game's updatedAt covers it.
 * A game with players in its room on this server is never idle: its timers run here. Nobody can
 * be in the room of a game ended here, so there is no one to tell; GET /state shows it expired.
 * Pass-the-phone games are left: their state is all in the database, so they carry on after a
 * restart. An expired game gets no results, scores or palate stats: those count completed games.
 * Resolves to how many games were expired.
 */
async function expireIdleGames({ now = new Date() } = {}) {
  const prisma = require("../config/database");
  const { isGameLive } = require("../config/socketServer");
  const idleSince = new Date(now.getTime() - IDLE_GAME_MS);
  const stillIdle = { status: "IN_PROGRESS", updatedAt: { lt: idleSince } };
  const idle = await prisma.game.findMany({
    where: {
      ...stillIdle,
      multiplayerType: { not: "PASS_THE_PHONE" },
      rounds: {
        none: { OR: [{ endedAt: { gte: idleSince } }, { guesses: { some: { createdAt: { gte: idleSince } } } }] },
      },
    },
    select: { id: true },
  });
  // Only a game still in progress, and not written since it was found, is expired, as the other
  // ends do (gameService.runEnd): a game its host ends meanwhile keeps that end
  const { count } = await prisma.game.updateMany({
    where: { id: { in: idle.map((game) => game.id).filter((id) => !isGameLive(id)) }, ...stillIdle },
    data: { status: "EXPIRED", endedAt: now },
  });
  return count;
}

// How long a pass-the-phone game stays in its lobby before the sweep cancels it
const PASS_THE_PHONE_LOBBY_MS = 24 * 60 * 60 * 1000;

/**
 * Cancel the lobbies left by `now` (owner decisions on #36): a multi-device lobby once its
 * lobbyExpiresAt has passed, and a pass-the-phone lobby once it has been in its lobby (since it was
 * made) for more than PASS_THE_PHONE_LOBBY_MS. Nobody can join a lobby once it has expired
 * (gameService.joinGame), but its host can still start it, or end it over a socket, which cancels it
 * too (gameService.cancelLobby); one nobody comes back to would stay in the lobby for good. A multi-device lobby with no expiry is left. As in
 * expireIdleGames, a lobby with players in its room on this server is left: they can still start it.
 * So nobody is in the room of a lobby cancelled here, and there is no one to tell; GET /state shows
 * it cancelled. A pass-the-phone lobby's players share one phone, so no room shows it is still in
 * use, and its host can start it past its lobbyExpiresAt, after a break: it gets a day instead.
 * A cancelled lobby was never played: it gets no results, scores or palate stats, which count
 * completed games. Resolves to how many lobbies were cancelled.
 */
async function cancelExpiredLobbies({ now = new Date() } = {}) {
  const prisma = require("../config/database");
  const { isGameLive } = require("../config/socketServer");
  const passThePhoneSince = new Date(now.getTime() - PASS_THE_PHONE_LOBBY_MS);
  const stillExpired = {
    status: "LOBBY",
    OR: [
      { multiplayerType: { not: "PASS_THE_PHONE" }, lobbyExpiresAt: { lt: now } },
      { multiplayerType: "PASS_THE_PHONE", createdAt: { lt: passThePhoneSince } },
    ],
  };
  const expired = await prisma.game.findMany({ where: stillExpired, select: { id: true } });
  const { count } = await prisma.game.updateMany({
    where: { id: { in: expired.map((game) => game.id).filter((id) => !isGameLive(id)) }, ...stillExpired },
    data: { status: "CANCELLED", endedAt: now },
  });
  return count;
}

module.exports = {
  JOBS,
  findJob,
  effectiveSchedule,
  initCronJobs,
  stopCronJobs,
  syncJobs,
  runJob,
  isRunningHere,
  isSchedulerRunning,
  sendSeasonEndingReminders,
  expireIdleGames,
  cancelExpiredLobbies,
};
