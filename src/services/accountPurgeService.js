const prisma = require("../config/database");
const config = require("../config");
const subscriptionService = require("./subscriptionService");
const ageVerifyService = require("./ageVerifyService");
const { eraseConsentPersonalData } = require("./consentService");
const storageService = require("./storageService");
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
 * The moment an account must have been deleted by to be past its grace period now: one deleted at or before
 * this is the purge's to erase; one deleted after it can still be restored (restoreDeletedAccount).
 */
function graceEndedAt() {
  return new Date(Date.now() - config.accountDeletion.graceDays * DAY_MS);
}

/**
 * Erase the personal data of every deleted account past the grace period.
 */
async function purgeDeletedAccounts() {
  // Not yet erased, or erased with a processor step still to retry
  const accounts = await prisma.user.findMany({
    where: {
      deletedAt: { lte: graceEndedAt() },
      OR: [{ purgedAt: null }, { stripeCustomerId: { not: null } }, { ageVerifyRef: { not: null } }],
    },
    select: { id: true, stripeCustomerId: true, ageVerifyRef: true },
  });

  for (const account of accounts) {
    // Photos of the player's scans first. Should that fail, their personal data waits for the next
    // run: erasing their scans would leave the photos with nothing pointing at them, so neither
    // this nor the delete-old-scan-photos job would ever delete them.
    try {
      const deleted = await storageService.deleteScanPhotos(account.id);
      if (deleted > 0) console.log(`[AccountPurge] ${deleted} scan photo(s) deleted for user ${account.id}`);
    } catch (err) {
      reportPurgeFailure(account.id, "Scan photos not deleted", err);
      await tellProcessors(account);
      continue;
    }
    try {
      await eraseLocalData(account.id); // again, harmlessly, for an account with a step to retry
    } catch (err) {
      // Left for the next run (purgedAt is still unset); the other accounts carry on
      reportPurgeFailure(account.id, "Personal data not erased", err);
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
    reportPurgeFailure(userId, `${what} not deleted`, err);
  }
}

function reportPurgeFailure(userId, what, err) {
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
    // Read before they are erased: other players were told about the player by these names
    const names = await namesUsedBy(tx, userId);
    await tx.notification.deleteMany(mine);
    await tx.pushToken.deleteMany(mine); // FCM and APNs hold no profile: the token was all there was
    await tx.passwordReset.deleteMany(mine);
    await tx.palateCategory.deleteMany(mine);
    await tx.palateSnapshot.deleteMany(mine);
    await tx.bottleScan.deleteMany(mine);
    await tx.cellarEntry.deleteMany(mine); // their ratings and notes in the Cellar
    await tx.engagementSummary.deleteMany(mine);
    await tx.offlineSyncQueue.deleteMany(mine);
    // Which sponsored bottles the player tasted, kept only so they earn each bonus once: they can't
    // play again, and the points already count in their games' scores
    await tx.sponsoredBonus.deleteMany(mine);
    // The click still counts for the affiliate partner; it just isn't anyone's
    await tx.affiliateClick.updateMany({ ...mine, data: { userId: null } });
    await eraseConsentPersonalData(tx, userId);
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
        ageVerifyMethod: null,
        ageProofRequired: null,
        // A consent and settings are the player's own choices, with no one left to make them;
        // the email they verified is gone
        b2bDataOptIn: false,
        emailVerified: false,
        emailVerifiedAt: null,
        notifGameInvites: false,
        notifCellarClubActivity: false,
        notifSeasonReminders: false,
        notifPalateUpdates: false,
        notifWeeklyDigests: false,
        notifEmail: false,
        notifPush: false,
        // Billing history. The invoices kept for tax are Stripe's, not these columns.
        subscriptionTier: "FREE",
        subscriptionStatus: null,
        subscriptionId: null,
        subscriptionPlan: null,
        subscriptionCurrentPeriodEnd: null,
        trialStartedAt: null,
        trialEndsAt: null,
        // Nothing is sent to the placeholder address, but no opt-in should outlive the account
        notifMarketingEmail: false,
        notifMarketingPush: false,
        purgedAt: new Date(),
      },
    });
    await deidentifyEndedSeasons(tx, userId);
    await deidentifyClubActivity(tx, userId);
    await deidentifyNoticesNaming(tx, userId, names);
    await anonymiseGuestsOf(tx, userId);
  });
}

/**
 * The guests in the games the player hosted are named "Guest 1", "Guest 2" and so on within each
 * game, in the order they played (#58). A guest's name is all CinCin holds of them, typed in by
 * the host for someone who never agreed to anything. Their guesses and scores stay, so the other
 * players' games still add up. One statement, however many games the player hosted.
 */
function anonymiseGuestsOf(tx, userId) {
  return tx.$executeRaw`
    UPDATE guest_players SET "displayName" = 'Guest ' || numbered.n
    FROM (
      SELECT guest.id, ROW_NUMBER() OVER (PARTITION BY guest."gameId" ORDER BY guest."playerOrder", guest.id) AS n
      FROM guest_players guest JOIN games ON games.id = guest."gameId"
      WHERE games."hostId" = ${userId}
    ) numbered
    WHERE guest_players.id = numbered.id`;
}

// The notices other players were sent that start with a player's name, by type, and the words
// that follow the name in each, so the name is told apart from the rest
const NOTICES_NAMING_A_PLAYER = {
  club_member_joined: " joined ",
  club_game_submitted: " submitted a ",
  season_ended: " wins with ",
  weekly_standings: " leads with ", // cronScheduler's weekly digest
};

/**
 * Other players' notifications record no ID of the player they name, only the name, in a club's
 * notice. So a notice from one of the player's clubs, of a type that starts with a player's
 * name, gets the placeholder in place of any of `names`, the names the player went by.
 */
async function deidentifyNoticesNaming(tx, userId, names) {
  // The clubs the player was in, and those whose games they played in (and so could lead or win)
  const memberships = await tx.cellarMember.findMany({ where: { userId }, select: { clubId: true } });
  const clubGames = await tx.game.findMany({
    where: { cellarClubId: { not: null }, players: { some: { userId } } },
    select: { cellarClubId: true },
  });
  const clubIds = [...new Set([...memberships.map(({ clubId }) => clubId), ...clubGames.map(({ cellarClubId }) => cellarClubId)])];
  const notices = await tx.notification.findMany({
    where: {
      type: { in: Object.keys(NOTICES_NAMING_A_PLAYER) },
      OR: clubIds.map((clubId) => ({ data: { path: ["clubId"], equals: clubId } })),
    },
    select: { id: true, type: true, body: true },
  });
  for (const notice of notices) {
    const name = names.find((candidate) => notice.body.startsWith(candidate + NOTICES_NAMING_A_PLAYER[notice.type]));
    if (name === undefined) continue;
    await tx.notification.update({
      where: { id: notice.id },
      data: { body: PLACEHOLDER_NAME + notice.body.slice(name.length) },
    });
  }
}

/**
 * A club's activity feed records names as they were, for every member to read, so the player's
 * name is replaced there with the placeholder. Each kind of entry records whose name it holds
 * differently.
 */
async function deidentifyClubActivity(tx, userId) {
  await showPlaceholder(tx, await activityNamingThePlayer(tx, userId), "displayName");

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

/**
 * The activity entries that record the player's name as displayName: what they did, naming them as
 * its actor (where an admin is the actor, the name recorded is someone else's, so the actor alone
 * doesn't say whose name it is), what was done to them, and their moves on the leaderboard.
 */
function activityNamingThePlayer(tx, userId) {
  return tx.clubActivity.findMany({
    where: {
      OR: [
        { actorId: userId, type: { in: ["MEMBER_JOINED", "MEMBER_LEFT", "GAME_SUBMITTED"] } },
        { type: "MEMBER_REMOVED", data: { path: ["targetUserId"], equals: userId } },
        { type: "LEADERBOARD_CHANGE", data: { path: ["userId"], equals: userId } },
      ],
    },
    select: { id: true, data: true },
  });
}

/**
 * The names the player went by: their own, and those clubs recorded for them, which may be from
 * before they renamed themselves.
 */
async function namesUsedBy(tx, userId) {
  const { displayName } = await tx.user.findUnique({ where: { id: userId }, select: { displayName: true } });
  const recorded = (await activityNamingThePlayer(tx, userId)).map((entry) => entry.data.displayName);
  return [...new Set([displayName, ...recorded])];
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

module.exports = { purgeDeletedAccounts, erasureDeadline, graceEndedAt };
