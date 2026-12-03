const prisma = require("../config/database");
const config = require("../config");
const subscriptionService = require("./subscriptionService");
const ageVerifyService = require("./ageVerifyService");
const { reportError } = require("../monitoring");

// ═══════════════════════════════════════════════════════════════
//  ACCOUNT PURGE (#39)
//
//  Deleting an account (userService.deleteAccount) closes it at once; this job, run daily by the
//  cron scheduler, erases its personal data once the grace period has passed. The user row stays,
//  de-identified, because other players' games and club standings point at it.
// ═══════════════════════════════════════════════════════════════

// What other players see in place of a deleted player's name
const PLACEHOLDER_NAME = "Deleted player";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The latest a deleted account's personal data is erased: the grace period, then up to a day until
 * the daily purge runs. Also the number of days that is, for telling the player.
 */
function erasureDeadline(deletedAt) {
  const days = config.accountDeletion.graceDays + 1;
  return { erasedBy: new Date(deletedAt.getTime() + days * DAY_MS), days };
}

/**
 * Erase the personal data of every deleted account past the grace period.
 */
async function purgeDeletedAccounts() {
  const graceEnded = new Date(Date.now() - config.accountDeletion.graceDays * DAY_MS);
  // Not yet erased, or erased with a processor step still to retry
  const accounts = await prisma.user.findMany({
    where: {
      deletedAt: { lte: graceEnded },
      OR: [{ purgedAt: null }, { stripeCustomerId: { not: null } }, { ageVerifyRef: { not: null } }],
    },
    select: { id: true, stripeCustomerId: true, ageVerifyRef: true },
  });

  for (const account of accounts) {
    try {
      await eraseLocalData(account.id); // again, harmlessly, for an account with a step to retry
    } catch (err) {
      // Left for the next run (purgedAt is still unset); the other accounts carry on
      failed(account.id, "Personal data not erased", err);
    }
    await tellProcessors(account);
  }
}

/**
 * Ask each processor holding some of the player's data to delete it. A step that fails keeps its
 * reference on the user row, so the next run tries it again; it never holds up the erasure here.
 * Logged by user ID only: the email is gone by now, and must never reach a log.
 */
async function tellProcessors({ id: userId, stripeCustomerId, ageVerifyRef }) {
  if (stripeCustomerId) {
    await processorStep(userId, "Stripe customer", async () => {
      await subscriptionService.deleteStripeCustomer(stripeCustomerId);
      await prisma.user.update({ where: { id: userId }, data: { stripeCustomerId: null } });
    });
  }
  if (ageVerifyRef) {
    await processorStep(userId, "Onfido applicant", async () => {
      await ageVerifyService.deleteApplicant(ageVerifyRef);
      await prisma.user.update({ where: { id: userId }, data: { ageVerifyRef: null } });
    });
  }
}

async function processorStep(userId, what, step) {
  try {
    await step();
    console.log(`[AccountPurge] ${what} deleted for user ${userId}`);
  } catch (err) {
    failed(userId, `${what} not deleted`, err);
  }
}

function failed(userId, what, err) {
  console.error(`[AccountPurge] ${what} for user ${userId}, retrying next run: ${err.message}`);
  reportError(err, { userId, tags: { cron: "purge-deleted-accounts" } });
}

/**
 * Erase what CinCin itself holds about the player, in one transaction. What is the player's alone
 * is deleted; the user row, which other players' games and clubs point at, is de-identified.
 */
async function eraseLocalData(userId) {
  const mine = { where: { userId } };
  await prisma.$transaction(async (tx) => {
    await tx.notification.deleteMany(mine);
    await tx.pushToken.deleteMany(mine); // FCM and APNs hold no profile: the token was all there was
    await tx.passwordReset.deleteMany(mine);
    await tx.palateCategory.deleteMany(mine);
    await tx.palateSnapshot.deleteMany(mine);
    await tx.bottleScan.deleteMany(mine);
    await tx.engagementSummary.deleteMany(mine);
    await tx.offlineSyncQueue.deleteMany(mine);
    // The click still counts for the affiliate partner; it just isn't anyone's
    await tx.affiliateClick.updateMany({ ...mine, data: { userId: null } });
    await tx.user.update({
      where: { id: userId },
      data: {
        // Unique, as the column must be, and on the reserved .invalid domain (RFC 2606), so no one,
        // CinCin included, could ever receive mail sent to it
        email: `${userId}@deleted.invalid`,
        displayName: PLACEHOLDER_NAME,
        passwordHash: null,
        avatarUrl: null,
        bio: null,
        location: null,
        socialProviderId: null,
        drinkPreferences: [],
        // The age check: CinCin keeps only its outcome, and the account no longer needs it
        dateOfBirth: null,
        ageVerified: false,
        ageVerifiedAt: null,
        ageVerifyRegion: null,
        // Billing history. The invoices kept for tax are Stripe's, not these columns.
        subscriptionId: null,
        subscriptionPlan: null,
        subscriptionCurrentPeriodEnd: null,
        trialStartedAt: null,
        trialEndsAt: null,
        purgedAt: new Date(),
      },
    });
    await deidentifyEndedSeasons(tx, userId);
    await deidentifyClubActivity(tx, userId);
  });
}

/**
 * A club's activity feed records names as they were, for every member to read, so the player's
 * name is replaced there with the placeholder. Each kind of entry records whose name it holds
 * differently.
 */
async function deidentifyClubActivity(tx, userId) {
  const entries = await tx.clubActivity.findMany({
    where: {
      OR: [
        // What the player did, naming them as its actor. (Where an admin is the actor, the name
        // recorded is someone else's, so the actor alone doesn't say whose name it is.)
        { actorId: userId, type: { in: ["MEMBER_JOINED", "MEMBER_LEFT", "GAME_SUBMITTED"] } },
        // What was done to the player
        { type: "MEMBER_REMOVED", data: { path: ["targetUserId"], equals: userId } },
        // The player's moves on the leaderboard
        { type: "LEADERBOARD_CHANGE", data: { path: ["userId"], equals: userId } },
      ],
    },
    select: { id: true, data: true },
  });
  await showPlaceholder(tx, entries, "displayName");

  // An approval names the game's host, recording the game but not who hosted it
  const hosted = await tx.game.findMany({ where: { hostId: userId, cellarClubId: { not: null } }, select: { id: true } });
  if (hosted.length > 0) {
    const approvals = await tx.clubActivity.findMany({
      where: { type: "GAME_APPROVED", OR: hosted.map(({ id }) => ({ data: { path: ["gameId"], equals: id } })) },
      select: { id: true, data: true },
    });
    await showPlaceholder(tx, approvals, "hostName");
  }

  // A season's end names its winner, recording the season but not who won. The season's final
  // standings (which keep each player's ID) say: the winner is first, as endSeason recorded them.
  const won = (await seasonsInStandingsOf(tx, userId)).filter(({ finalStandings }) => finalStandings[0]?.userId === userId);
  if (won.length > 0) {
    const ends = await tx.clubActivity.findMany({
      where: { type: "SEASON_ENDED", OR: won.map(({ id }) => ({ data: { path: ["seasonId"], equals: id } })) },
      select: { id: true, data: true },
    });
    await showPlaceholder(tx, ends, "winner");
  }
}

/** Put the placeholder in each activity entry's `field`, where it holds the player's name. */
async function showPlaceholder(tx, entries, field) {
  for (const entry of entries) {
    await tx.clubActivity.update({
      where: { id: entry.id },
      data: { data: { ...entry.data, [field]: PLACEHOLDER_NAME } },
    });
  }
}

/**
 * An ended season keeps its final standings and awards as they were, names included, so the
 * player's name is replaced there with the placeholder too.
 */
async function deidentifyEndedSeasons(tx, userId) {
  for (const season of await seasonsInStandingsOf(tx, userId)) {
    await tx.season.update({
      where: { id: season.id },
      data: {
        finalStandings: deidentified(season.finalStandings, userId),
        awards: deidentified(season.awards, userId), // written with the standings, by endSeason
      },
    });
  }
}

/** The ended seasons whose final standings include the player. */
function seasonsInStandingsOf(tx, userId) {
  return tx.season.findMany({
    where: { finalStandings: { array_contains: [{ userId }] } },
    select: { id: true, finalStandings: true, awards: true },
  });
}

/** `value` with every entry about `userId` (an object with that userId) showing the placeholder. */
function deidentified(value, userId) {
  if (Array.isArray(value)) return value.map((item) => deidentified(item, userId));
  if (value === null || typeof value !== "object") return value;
  const copy = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deidentified(item, userId)]));
  if (copy.userId !== userId) return copy;
  return { ...copy, displayName: PLACEHOLDER_NAME, avatarUrl: null };
}

module.exports = { purgeDeletedAccounts, erasureDeadline };
