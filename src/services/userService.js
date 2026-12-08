/**
 * Phase 4: User Service
 *
 * Manages user profiles, notification preferences, data privacy controls,
 * and (Phase 4) CSV data export and B2B data opt-in consent.
 *
 * Spec ref: Sections 3.3, 3.8, 7.4, 7.5, 8.5, 10.3
 * Timeline: Phases 1–4
 */

const { normalizeEmail } = require("validator");
const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const subscriptionService = require("./subscriptionService");
const { leaveEveryClub } = require("./cellarClubService");
const { erasureDeadline, graceEndedAt } = require("./accountPurgeService");
const { SOURCES, marketingConsents, recordConsents } = require("./consentService");

// ═══════════════════════════════════════════
//  PROFILE (Section 3.3)
// ═══════════════════════════════════════════

/**
 * Get full user profile (Section 3.3).
 */
async function getProfile(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      displayName: true,
      avatarUrl: true,
      bio: true,
      location: true,
      drinkPreferences: true,
      subscriptionTier: true,
      subscriptionStatus: true,
      subscriptionPlan: true,
      subscriptionCurrentPeriodEnd: true,
      trialEligible: true,
      trialEndsAt: true,
      ageVerified: true,
      emailVerified: true,
      monthlyScansUsed: true,
      scanResetDate: true,
      bonusScans: true,
      b2bDataOptIn: true,
      notifGameInvites: true,
      notifCellarClubActivity: true,
      notifSeasonReminders: true,
      notifPalateUpdates: true,
      notifWeeklyDigests: true,
      notifEmail: true,
      notifPush: true,
      notifMarketingEmail: true,
      notifMarketingPush: true,
      createdAt: true,
      _count: {
        select: {
          gamePlayers: true,
          cellarMemberships: true,
          bottleScans: true,
        },
      },
    },
  });

  if (!user) throw new AppError("User not found", 404);

  return {
    ...user,
    stats: {
      gamesPlayed: user._count.gamePlayers,
      clubs: user._count.cellarMemberships,
      bottlesScanned: user._count.bottleScans,
    },
    _count: undefined,
  };
}

/**
 * Update user profile.
 */
async function updateProfile(userId, data) {
  const allowedFields = [
    "displayName", "avatarUrl", "bio", "location", "drinkPreferences",
  ];

  const updateData = {};
  for (const field of allowedFields) {
    if (data[field] !== undefined) {
      updateData[field] = data[field];
    }
  }

  return prisma.user.update({
    where: { id: userId },
    data: updateData,
    select: {
      id: true,
      displayName: true,
      avatarUrl: true,
      bio: true,
      location: true,
      drinkPreferences: true,
    },
  });
}

// ═══════════════════════════════════════════
//  NOTIFICATION PREFERENCES (Section 10.3)
// ═══════════════════════════════════════════

/**
 * Update notification preferences (Section 10.3). A change to a marketing preference is a consent
 * given or withdrawn, so it also writes a consent record (`context`: { ip, userAgent }). `prefs.source`
 * is "onboarding" when the change comes from the onboarding screen.
 */
async function updateNotificationPrefs(userId, prefs, context = {}) {
  const allowedPrefs = [
    "notifGameInvites", "notifCellarClubActivity", "notifSeasonReminders",
    "notifPalateUpdates", "notifWeeklyDigests", "notifEmail", "notifPush",
  ];

  const updateData = {};
  for (const field of allowedPrefs) {
    if (typeof prefs[field] === "boolean") {
      updateData[field] = prefs[field];
    }
  }

  return prisma.$transaction(async (tx) => {
    // Sets the marketing preferences along with their records. The onboarding screen says so;
    // anything else is a change in Settings.
    const source = prefs.source === SOURCES.onboarding ? SOURCES.onboarding : SOURCES.settings;
    const current = await tx.user.findUnique({
      where: { id: userId }, select: { notifMarketingEmail: true, notifMarketingPush: true },
    });
    await recordConsents(tx, userId, marketingConsents(prefs, current), { ...context, source });
    return tx.user.update({
      where: { id: userId },
      data: updateData,
      select: Object.fromEntries([...allowedPrefs, "notifMarketingEmail", "notifMarketingPush"].map(k => [k, true])),
    });
  });
}

// ═══════════════════════════════════════════
//  DATA PRIVACY — EXPORT (Section 3.8 / 7.5)
// ═══════════════════════════════════════════

/**
 * Export all user data as JSON (Section 3.8 — GDPR/Privacy Act compliance).
 */
async function exportData(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      gamePlayers: {
        include: {
          guesses: true,
          game: { select: { id: true, bottleId: true, createdAt: true } },
        },
      },
      cellarMemberships: {
        include: { club: { select: { id: true, name: true } } },
      },
      palateStats: true,
      bottleScans: true,
      cellarEntries: true, // their ratings and notes in the Cellar
      notifications: { take: 100, orderBy: { createdAt: "desc" } },
    },
  });

  if (!user) throw new AppError("User not found", 404);

  // Strip internal fields
  const { passwordHash, ...exportableUser } = user;
  return exportableUser;
}

/**
 * Phase 4: Export all user data in CSV format (Section 3.8).
 * Returns CSV strings for each data category, ready for download.
 */
async function exportDataCSV(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      gamePlayers: {
        include: {
          guesses: {
            select: {
              guessText: true,
              pointsAwarded: true,
              isSpecific: true,
              matchedVia: true,
              createdAt: true,
            },
          },
          game: {
            select: {
              id: true,
              createdAt: true,
              endedAt: true,
              bottle: { select: { name: true, category: true } },
            },
          },
        },
      },
      cellarMemberships: {
        include: { club: { select: { id: true, name: true } } },
      },
      palateStats: true,
      bottleScans: {
        include: { bottle: { select: { name: true, category: true } } },
      },
      cellarEntries: {
        include: { bottle: { select: { name: true, category: true } } },
      },
    },
  });

  if (!user) throw new AppError("User not found", 404);

  // Profile CSV
  const profileCSV = [
    "field,value",
    `display_name,"${escapeCSV(user.displayName)}"`,
    `email,"${escapeCSV(user.email)}"`,
    `location,"${escapeCSV(user.location || "")}"`,
    `bio,"${escapeCSV(user.bio || "")}"`,
    `subscription_tier,${user.subscriptionTier}`,
    `age_verified,${user.ageVerified}`,
    // How: self_declared (the date of birth the player gave), document_check or staff
    `age_verify_method,${user.ageVerifyMethod?.toLowerCase() || ""}`,
    `email_verified,${user.emailVerified}`,
    `b2b_data_opt_in,${user.b2bDataOptIn}`,
    `created_at,${user.createdAt.toISOString()}`,
  ].join("\n");

  // Games CSV
  const gamesCSV = [
    "game_id,bottle_name,bottle_category,score,date",
    ...user.gamePlayers.map((gp) =>
      [
        gp.game.id,
        `"${escapeCSV(gp.game.bottle?.name || "Unknown")}"`,
        gp.game.bottle?.category || "",
        gp.totalScore,
        (gp.game.endedAt || gp.game.createdAt).toISOString(),
      ].join(",")
    ),
  ].join("\n");

  // Guesses CSV
  const guessRows = [];
  for (const gp of user.gamePlayers) {
    for (const guess of gp.guesses) {
      guessRows.push(
        [
          gp.game.id,
          `"${escapeCSV(guess.guessText)}"`,
          guess.pointsAwarded,
          guess.isSpecific,
          guess.matchedVia || "",
          guess.createdAt.toISOString(),
        ].join(",")
      );
    }
  }
  const guessesCSV = [
    "game_id,guess_text,points,is_specific,match_type,date",
    ...guessRows,
  ].join("\n");

  // Scans CSV
  const scansCSV = [
    "bottle_name,bottle_category,confidence,method,date",
    ...user.bottleScans.map((scan) =>
      [
        `"${escapeCSV(scan.bottle?.name || "Unmatched")}"`,
        scan.bottle?.category || "",
        scan.confidence || "",
        scan.inputMethod,
        scan.createdAt.toISOString(),
      ].join(",")
    ),
  ].join("\n");

  // Palate stats CSV
  const palateCSV = [
    "category,drink_type,total_guesses,correct_guesses,accuracy,games_appeared_in",
    ...user.palateStats.map((stat) =>
      [
        `"${escapeCSV(stat.category)}"`,
        stat.drinkType || "all",
        stat.totalGuesses,
        stat.correctGuesses,
        stat.accuracy,
        stat.gamesAppearedIn || 0,
      ].join(",")
    ),
  ].join("\n");

  // Cellar ratings and notes CSV
  const cellarCSV = [
    "bottle_name,bottle_category,rating,notes,updated_at",
    ...user.cellarEntries.map((entry) =>
      [
        `"${escapeCSV(entry.bottle.name)}"`,
        entry.bottle.category,
        entry.rating ?? "",
        `"${escapeCSV(entry.notes || "")}"`,
        entry.updatedAt.toISOString(),
      ].join(",")
    ),
  ].join("\n");

  // Club memberships CSV
  const clubsCSV = [
    "club_name,role,joined_at,left_at",
    ...user.cellarMemberships.map((m) =>
      [
        `"${escapeCSV(m.club.name)}"`,
        m.role,
        m.joinedAt.toISOString(),
        m.leftAt ? m.leftAt.toISOString() : "",
      ].join(",")
    ),
  ].join("\n");

  return {
    format: "csv",
    files: {
      profile: profileCSV,
      games: gamesCSV,
      guesses: guessesCSV,
      scans: scansCSV,
      cellar: cellarCSV,
      palate_stats: palateCSV,
      club_memberships: clubsCSV,
    },
  };
}

// ═══════════════════════════════════════════
//  DATA PRIVACY — ANONYMISE & DELETE (Section 3.8)
// ═══════════════════════════════════════════

/**
 * Anonymise user data (Section 3.8).
 * Removes personal identity but preserves aggregate game data for B2B reports.
 */
async function anonymiseData(userId) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      displayName: `Player_${userId.slice(-6)}`,
      email: `anonymised_${userId}@deleted.cincin.app`,
      avatarUrl: null,
      bio: null,
      location: null,
      passwordHash: null,
      socialProviderId: null,
    },
  });

  return { message: "Your data has been anonymised." };
}

/**
 * Permanently delete account and all associated data (Section 3.8).
 */
async function deleteAccount(userId) {
  // Stop the billing before the account goes: a deleted player can't sign in to cancel. If Stripe
  // fails, this throws and the account stays, so the player can try again (no silent half-delete).
  await subscriptionService.cancelSubscriptionNow(userId);

  // A deleted player leaves their clubs now, as leaving one does; a club they run first passes to
  // its longest-standing member, or is archived if nobody else is left. Before the account is
  // marked deleted, so a failure here leaves it undeleted for the player to retry; a retry skips
  // clubs already left or handed over, so it picks up where this stopped.
  await leaveEveryClub(userId);

  // Closed now; the purge job (accountPurgeService) erases its personal data after the grace period
  const deletedAt = new Date();
  // Comped Pro ends with the account, as a paid subscription does: a restore doesn't bring it back.
  // With no subscription left beside it (canceled above), the account is no longer Pro.
  const { subscriptionId } = await prisma.user.findUnique({ where: { id: userId }, select: { subscriptionId: true } });
  await prisma.user.update({
    where: { id: userId },
    data: { deletedAt, compProUntil: null, ...(subscriptionId ? {} : { subscriptionTier: "FREE" }) },
  });

  // Immediately delete sessions
  await prisma.session.deleteMany({ where: { userId } });

  // Said plainly, with the date: the account is gone now, its data only once the grace period is over
  const { erasedBy, days } = erasureDeadline(deletedAt);
  return {
    message: `Your account has been deleted. Its personal data will be permanently erased within ${days} day${days === 1 ? "" : "s"}.`,
    erasedBy,
  };
}

/**
 * Undo a deletion, for support (owner decision, 2026-12-03; scripts/restore-account.js), while the
 * account is within its grace period. `who` is its email, in any letter case, or its user ID.
 * Only the deletion is undone: the player signs in again, and what deleting the account ended
 * (their subscription, their clubs) stays ended. Resolves to the account's { id, email, displayName }.
 */
async function restoreDeletedAccount(who) {
  // Sign-up stores an email as express-validator's normalizeEmail() leaves it (default options, as
  // socialAuthService does too): jane.doe+cincin@gmail.com is stored as janedoe@gmail.com. Except at
  // Yahoo: there it drops a -keyword, and the base name before one isn't always the account's owner,
  // so mary-shop@yahoo.com must not undo the deletion of mary@yahoo.com
  const normalized = who.includes("@") && normalizeEmail(who, { yahoo_remove_subaddress: false });
  const emails = [who, ...(normalized ? [normalized] : [])];
  const matches = await prisma.user.findMany({
    where: { OR: [{ id: who }, ...emails.map((email) => ({ email: { equals: email, mode: "insensitive" } }))] },
    select: { id: true, email: true, displayName: true, deletedAt: true, purgedAt: true },
  });
  if (matches.length === 0) throw new AppError(`No account has the email or user ID ${who}.`, 404);
  // Emails are unique only as stored: two accounts can differ by letter case, or one by the dots or
  // +tag sign-up drops
  if (matches.length > 1) {
    throw new AppError(`${matches.length} accounts match that email. Give the user ID instead.`, 409);
  }
  const [user] = matches;
  if (user.purgedAt) {
    throw new AppError(`Account ${user.id} was already erased by the purge; it can't be restored.`, 409);
  }
  if (!user.deletedAt) throw new AppError(`Account ${user.id} isn't deleted; there is nothing to restore.`, 409);

  // Only within the grace period, checked in the same write: past it, the purge may be erasing the
  // account at this moment
  const { count } = await prisma.user.updateMany({
    where: { id: user.id, purgedAt: null, deletedAt: { gt: graceEndedAt() } },
    data: { deletedAt: null },
  });
  if (count === 0) {
    throw new AppError(`Account ${user.id} is past its grace period and due to be erased; it can't be restored.`, 409);
  }
  return { id: user.id, email: user.email, displayName: user.displayName };
}

// ═══════════════════════════════════════════
//  B2B DATA OPT-IN (Phase 4 — Section 8.5)
// ═══════════════════════════════════════════

/**
 * Update B2B data opt-in consent (Section 8.5).
 * Only Pro subscribers are prompted to opt in (they generate the most data).
 * Users can opt out at any time in settings.
 */
async function updateB2BConsent(userId, optIn) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { subscriptionTier: true },
  });

  if (!user) throw new AppError("User not found", 404);

  // Only Pro users can opt in (Section 8.5)
  if (optIn && user.subscriptionTier !== "PRO") {
    throw new AppError("B2B data opt-in is only available for Pro subscribers.", 403);
  }

  await prisma.user.update({
    where: { id: userId },
    data: { b2bDataOptIn: optIn },
  });

  return {
    b2bDataOptIn: optIn,
    message: optIn
      ? "You've opted in to anonymised data sharing. Your data helps improve tasting insights."
      : "You've opted out of data sharing.",
  };
}

// ═══════════════════════════════════════════
//  HELPERS
// ═══════════════════════════════════════════

/**
 * Escape a string for safe CSV output.
 */
function escapeCSV(str) {
  if (!str) return "";
  return str.replace(/"/g, '""');
}

// ═══════════════════════════════════════════
//  EXPORTS
// ═══════════════════════════════════════════

module.exports = {
  // Profile
  getProfile,
  updateProfile,
  // Notification preferences
  updateNotificationPrefs,
  // Data export
  exportData,
  exportDataCSV,
  // Data privacy
  anonymiseData,
  deleteAccount,
  restoreDeletedAccount,
  // B2B consent
  updateB2BConsent,
};
