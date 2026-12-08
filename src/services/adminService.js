/**
 * The admin dashboard's work (/api/admin): looking players and clubs up for support, the fixes
 * support makes, comped Pro, app settings, announcements and the audit log.
 *
 * Every change is recorded in staff_actions (who, what, to which record), in the same transaction
 * as the change where it is one write. Entries name players by ID only, never by email: the purge
 * erases a deleted player's personal data, and the audit log must not keep a copy.
 */
const prisma = require("../config/database");
const config = require("../config");
const { AppError } = require("../utils/helpers");
const { RANK } = require("../middleware/staff");
const settingsService = require("./settingsService");
const scheduledJobService = require("./scheduledJobService");
const subscriptionService = require("./subscriptionService");
const storageService = require("./storageService");
const ageVerifyService = require("./ageVerifyService");
const { restoreDeletedAccount, deleteAccount } = require("./userService");
const { withAppPath } = require("./notificationLinks");

const PAGE = 25;

// ═══════════════════════════════════════════
//  AUDIT LOG
// ═══════════════════════════════════════════

/** The write recording that `staff` did `action` to `target` ({ type, id }), not yet run. */
function audit(staff, action, target = {}, details = undefined) {
  return prisma.staffAction.create({
    data: {
      actorId: staff.id,
      actorEmail: staff.email,
      action,
      targetType: target.type ?? null,
      targetId: target.id ?? null,
      details: details ?? undefined,
    },
  });
}

/**
 * The audit log, newest first, a page at a time: `before` is the last entry ID of the page before.
 * Filters: targetType and targetId, actorId, action.
 */
async function listStaffActions({ targetType, targetId, actorId, action, before, limit = 50 } = {}) {
  const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const entries = await prisma.staffAction.findMany({
    where: {
      ...(targetType ? { targetType } : {}),
      ...(targetId ? { targetId } : {}),
      ...(actorId ? { actorId } : {}),
      ...(action ? { action } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}),
  });
  return { entries: entries.slice(0, take), nextBefore: entries.length > take ? entries[take - 1].id : null };
}

// ═══════════════════════════════════════════
//  PLAYERS
// ═══════════════════════════════════════════

const LIST_FIELDS = {
  id: true,
  email: true,
  displayName: true,
  subscriptionTier: true,
  emailVerified: true,
  ageVerified: true,
  staffRole: true,
  createdAt: true,
  deletedAt: true,
  purgedAt: true,
};

/** Players whose ID is `q`, or whose email or display name holds it (any letter case), newest first. */
async function searchUsers(q) {
  const term = (q || "").trim();
  if (!term) {
    return prisma.user.findMany({ select: LIST_FIELDS, orderBy: { createdAt: "desc" }, take: PAGE });
  }
  return prisma.user.findMany({
    where: {
      OR: [
        { id: term },
        { email: { contains: term, mode: "insensitive" } },
        { displayName: { contains: term, mode: "insensitive" } },
        { stripeCustomerId: term },
      ],
    },
    select: LIST_FIELDS,
    orderBy: { createdAt: "desc" },
    take: PAGE,
  });
}

/** Everything support needs to see about one player. 404 when there is no such player. */
async function getUserDetail(userId, staff = null) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      ...LIST_FIELDS,
      avatarUrl: true,
      bio: true,
      location: true,
      authProvider: true,
      emailVerifiedAt: true,
      ageVerifiedAt: true,
      ageVerifyRegion: true,
      ageVerifyRef: true,
      ageVerifyMethod: true,
      ageProofRequired: true,
      subscriptionId: true,
      stripeCustomerId: true,
      subscriptionStatus: true,
      subscriptionPlan: true,
      subscriptionCurrentPeriodEnd: true,
      trialUsed: true,
      trialEndsAt: true,
      compProUntil: true,
      monthlyScansUsed: true,
      scanResetDate: true,
      bonusScans: true,
      termsVersion: true,
      privacyVersion: true,
      notifEmail: true,
      notifPush: true,
      notifMarketingEmail: true,
      notifMarketingPush: true,
      updatedAt: true,
    },
  });
  if (!user) throw new AppError("No player has that ID.", 404);

  const now = new Date();
  const [sessions, pushTokens, memberships, games, notifications, consents, staffActions, scans] = await Promise.all([
    prisma.session.findMany({
      where: { userId, expiresAt: { gt: now } },
      select: { id: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.pushToken.findMany({ where: { userId }, select: { platform: true, updatedAt: true } }),
    prisma.cellarMember.findMany({
      where: { userId },
      select: {
        role: true, joinedAt: true, leftAt: true,
        club: { select: { id: true, name: true, archivedAt: true, adminId: true } },
      },
      orderBy: { joinedAt: "desc" },
    }),
    prisma.gamePlayer.findMany({
      where: { userId },
      select: {
        totalScore: true, status: true,
        game: {
          select: {
            id: true, gameCode: true, status: true, multiplayerType: true, createdAt: true, endedAt: true,
            hostId: true, bottle: { select: { name: true } },
          },
        },
      },
      orderBy: { game: { createdAt: "desc" } },
      take: 10,
    }),
    prisma.notification.findMany({
      where: { userId },
      select: { id: true, type: true, title: true, read: true, pushSent: true, emailSent: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.consentRecord.findMany({
      where: { userId },
      select: { type: true, version: true, granted: true, source: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    listStaffActions({ targetType: "user", targetId: userId, limit: 20 }),
    prisma.bottleScan.findMany({
      where: { userId },
      select: { id: true, inputMethod: true, confidence: true, rawImageUrl: true, createdAt: true, bottle: { select: { id: true, name: true, vintage: true } } },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
  ]);
  // Admin staff can look at the label photos, to check what a scan found against what was scanned
  const showPhotos = staff?.role === "ADMIN";
  const recentScans = await Promise.all(scans.map(async ({ rawImageUrl, ...scan }) => ({
    ...scan,
    hasPhoto: storageService.isKept(rawImageUrl, scan.createdAt),
    photoUrl: showPhotos ? await storageService.scanPhotoUrl(rawImageUrl, scan.createdAt) : null,
  })));

  const { ageVerifyRef, ...rest } = user;
  return {
    user: {
      ...rest,
      ageCheckPending: Boolean(ageVerifyRef) && !user.ageVerified,
      compActive: subscriptionService.hasLiveComp(user, now),
      paidSubscriptionActive: subscriptionService.hasLiveStripeSubscription(user),
      graceEndsAt: user.deletedAt && !user.purgedAt
        ? new Date(user.deletedAt.getTime() + config.accountDeletion.graceDays * 24 * 60 * 60 * 1000)
        : null,
      stripeDashboardUrl: user.stripeCustomerId ? `https://dashboard.stripe.com/customers/${user.stripeCustomerId}` : null,
    },
    // How long a deleted account can be restored, for the Delete account warning
    graceDays: config.accountDeletion.graceDays,
    sessions,
    devices: pushTokens,
    clubs: memberships.map((m) => ({ ...m.club, role: m.role, joinedAt: m.joinedAt, leftAt: m.leftAt, isAdmin: m.club.adminId === userId })),
    recentGames: games.map((g) => ({ ...g.game, bottle: g.game.bottle?.name ?? null, isHost: g.game.hostId === userId, totalScore: g.totalScore, playerStatus: g.status })),
    recentNotifications: notifications,
    recentScans,
    consents,
    staffActions: staffActions.entries,
  };
}

/**
 * The player `staff` is about to change: refused for staff's own account (nobody fixes, or comps,
 * themselves) unless `allowSelf`, and, for support staff, for another staff member's. 404 when
 * there is no such player.
 */
async function targetUser(staff, userId, select = {}, { allowSelf = false } = {}) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, staffRole: true, deletedAt: true, purgedAt: true, ...select },
  });
  if (!user) throw new AppError("No player has that ID.", 404);
  if (user.id === staff.id && !allowSelf) throw new AppError("You can't make support changes to your own account.", 403);
  if (user.staffRole && RANK[staff.role] < RANK.ADMIN) {
    throw new AppError("Only admin staff can change another staff member's account.", 403);
  }
  return user;
}

const requireOpen = (user) => {
  if (user.deletedAt) throw new AppError("This account is deleted. Restore it first.", 409);
};

/** Undo a deletion within the grace period, as scripts/restore-account.js does. */
async function restoreUser(staff, userId) {
  await targetUser(staff, userId);
  const restored = await restoreDeletedAccount(userId);
  await audit(staff, "user.restore", { type: "user", id: userId });
  return restored;
}

/**
 * Delete the player's account, as deleting it in the app does (userService.deleteAccount): a paid
 * subscription is cancelled, comped Pro ends, they leave their clubs (one they run is handed on or
 * archived) and are signed out everywhere. Their personal data is erased by the daily purge once
 * the grace period is over; until then **Restore account** undoes it. `confirmEmail` must be the
 * account's email, so the wrong player can't be deleted by mistake. Staff accounts are refused:
 * their role is taken away first (scripts/set-staff-role.js).
 */
async function deleteUser(staff, userId, { confirmEmail, reason }) {
  const user = await targetUser(staff, userId, { email: true });
  requireOpen(user);
  if (user.staffRole) {
    throw new AppError("This is a staff account. Take its staff role away first (scripts/set-staff-role.js … none).", 409);
  }
  if ((confirmEmail || "").trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new AppError("Type the player's email exactly as shown to confirm.", 400);
  }
  const { erasedBy } = await deleteAccount(userId);
  await audit(staff, "user.delete", { type: "user", id: userId }, { reason });
  return { deleted: true, erasedBy };
}

/** Sign the player out on every device: each session ends, and its tokens stop working at once. */
async function signOutEverywhere(staff, userId) {
  await targetUser(staff, userId);
  const [{ count }] = await prisma.$transaction([
    prisma.session.deleteMany({ where: { userId } }),
    audit(staff, "user.sign_out_everywhere", { type: "user", id: userId }),
  ]);
  return { sessionsEnded: count };
}

/** Send the email verification link again, to the account's email. */
async function resendVerification(staff, userId) {
  const user = await targetUser(staff, userId, { emailVerified: true });
  requireOpen(user);
  if (user.emailVerified) throw new AppError("This player's email is already verified.", 409);
  const { resendVerificationEmail } = require("./authService");
  await resendVerificationEmail(userId);
  await audit(staff, "user.resend_verification", { type: "user", id: userId });
  return { sent: true };
}

/**
 * Mark the player's email verified without the link: for when they can't receive it. Support must
 * first have checked the player controls the address (documentation/ADMIN-DASHBOARD.md).
 */
async function markEmailVerified(staff, userId, reason) {
  const user = await targetUser(staff, userId, { emailVerified: true });
  requireOpen(user);
  if (user.emailVerified) throw new AppError("This player's email is already verified.", 409);
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { emailVerified: true, emailVerifiedAt: new Date() } }),
    audit(staff, "user.mark_email_verified", { type: "user", id: userId }, { reason }),
  ]);
  return { emailVerified: true };
}

/**
 * Mark the player's age verified without the provider's check (admin staff): for when the check
 * can't run or wrongly failed, or a player who must prove their age shows staff proof such as an
 * ID. Records the date of birth seen and the region, as a passed check does, and refuses a date of
 * birth under that region's drinking age. The audit entry keeps the reason and region, not the date of birth.
 */
async function markAgeVerified(staff, userId, { dateOfBirth, region, reason }) {
  const user = await targetUser(staff, userId, { ageVerified: true });
  requireOpen(user);
  if (user.ageVerified) throw new AppError("This player's age is already verified.", 409);
  const dob = new Date(`${dateOfBirth}T00:00:00Z`);
  if (Number.isNaN(dob.getTime()) || dob > new Date()) throw new AppError("Give a real date of birth.", 400);
  const requiredAge = ageVerifyService.requiredAgeFor(region);
  if (ageVerifyService.calculateAge(dob) < requiredAge) {
    throw new AppError(`That date of birth is under ${requiredAge}, the drinking age in ${region}. Their age can't be verified.`, 422);
  }
  const ageVerifiedAt = new Date();
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { ageVerified: true, ageVerifiedAt, dateOfBirth: dob, ageVerifyRegion: region, ageVerifyMethod: "STAFF", ageProofRequired: null },
    }),
    audit(staff, "user.mark_age_verified", { type: "user", id: userId }, { reason, region }),
  ]);
  return { ageVerified: true, ageVerifiedAt, region };
}

/**
 * Require the player to prove their age before they play again (ADR 0001), such as after a report
 * that they are under age: their age is no longer verified, the date of birth they gave goes, and
 * they can't declare it again. They prove it with the ID check, or by showing staff proof (then
 * markAgeVerified).
 */
async function requireAgeProof(staff, userId, reason) {
  const user = await targetUser(staff, userId, { ageProofRequired: true });
  requireOpen(user);
  if (user.ageProofRequired) throw new AppError("This player already has to prove their age.", 409);
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { ageVerified: false, ageVerifiedAt: null, dateOfBirth: null, ageVerifyMethod: null, ageProofRequired: "REPORTED" },
    }),
    audit(staff, "user.require_age_proof", { type: "user", id: userId }, { reason }),
  ]);
  return { ageVerified: false, ageProofRequired: "REPORTED" };
}

/** Give a Free player this month's bottle scans back. */
async function resetScans(staff, userId) {
  const user = await targetUser(staff, userId, { monthlyScansUsed: true });
  requireOpen(user);
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { monthlyScansUsed: 0, scanResetDate: new Date() } }),
    audit(staff, "user.reset_scans", { type: "user", id: userId }, { scansUsedBefore: user.monthlyScansUsed }),
  ]);
  return { monthlyScansUsed: 0 };
}

// The most extra scans one player can hold
const MAX_BONUS_SCANS = 1000;

/**
 * Give the player `amount` extra scans: used once this month's free scans run out, and kept from
 * month to month until used. Admin staff only, and the one change they may make to their own
 * account: extra scans cost nothing, and the audit log records the grant.
 */
async function grantScans(staff, userId, amount, reason) {
  const user = await targetUser(staff, userId, { bonusScans: true }, { allowSelf: true });
  requireOpen(user);
  if (user.bonusScans + amount > MAX_BONUS_SCANS) {
    throw new AppError(`A player can hold at most ${MAX_BONUS_SCANS} extra scans. They have ${user.bonusScans}.`, 422);
  }
  const [updated] = await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { bonusScans: { increment: amount } }, select: { bonusScans: true } }),
    audit(staff, "user.grant_scans", { type: "user", id: userId }, { amount, reason, ...(user.id === staff.id ? { self: true } : {}) }),
  ]);
  return { bonusScans: updated.bonusScans };
}

/** Give the player Pro without payment for `days` more days (subscriptionService.compPro). */
async function compPro(staff, userId, days, reason) {
  await targetUser(staff, userId);
  const result = await subscriptionService.compPro(userId, days);
  await audit(staff, "user.comp_pro", { type: "user", id: userId }, { days, reason, until: result.compProUntil });
  return result;
}

/** End the player's comped Pro now (subscriptionService.endCompedPro). */
async function endCompPro(staff, userId, reason) {
  await targetUser(staff, userId);
  const result = await subscriptionService.endCompedPro(userId);
  await audit(staff, "user.end_comp_pro", { type: "user", id: userId }, { reason });
  return result;
}

// ═══════════════════════════════════════════
//  CELLAR CLUBS
// ═══════════════════════════════════════════

const CLUB_LIST_FIELDS = {
  id: true,
  name: true,
  inviteCode: true,
  createdAt: true,
  archivedAt: true,
  memberCap: true,
  admin: { select: { id: true, displayName: true, deletedAt: true } },
  _count: { select: { members: { where: { leftAt: null } } } },
};

const clubRow = ({ _count, ...club }) => ({ ...club, memberCount: _count.members });

/** Clubs whose ID or invite code is `q`, or whose name holds it, newest first. */
async function searchClubs(q) {
  const term = (q || "").trim();
  const clubs = await prisma.cellarClub.findMany({
    where: term
      ? { OR: [{ id: term }, { inviteCode: term.toUpperCase() }, { name: { contains: term, mode: "insensitive" } }] }
      : {},
    select: CLUB_LIST_FIELDS,
    orderBy: { createdAt: "desc" },
    take: PAGE,
  });
  return clubs.map(clubRow);
}

/** One club: its members (current and past), seasons, recent activity and support history. */
async function getClubDetail(clubId) {
  const club = await prisma.cellarClub.findUnique({ where: { id: clubId }, select: CLUB_LIST_FIELDS });
  if (!club) throw new AppError("No club has that ID.", 404);
  const [members, seasons, activity, staffActions, gameCount] = await Promise.all([
    prisma.cellarMember.findMany({
      where: { clubId },
      select: {
        role: true, joinedAt: true, leftAt: true,
        user: { select: { id: true, displayName: true, subscriptionTier: true, deletedAt: true } },
      },
      orderBy: { joinedAt: "asc" },
    }),
    prisma.season.findMany({
      where: { clubId },
      select: { id: true, name: true, status: true, startDate: true, endDate: true },
      orderBy: { startDate: "desc" },
      take: 10,
    }),
    prisma.clubActivity.findMany({
      where: { clubId },
      select: { id: true, type: true, actorId: true, data: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    listStaffActions({ targetType: "club", targetId: clubId, limit: 20 }),
    prisma.game.count({ where: { cellarClubId: clubId } }),
  ]);
  return {
    club: { ...clubRow(club), gameCount },
    members: members.map((m) => ({ ...m.user, role: m.role, joinedAt: m.joinedAt, leftAt: m.leftAt })),
    seasons,
    activity,
    staffActions: staffActions.entries,
  };
}

/**
 * Make another current member the club's admin, at a player's request (the app has no way to hand
 * a club over). The old admin stays in the club as a member. 409 for an archived club, or one the
 * new admin isn't a current member of.
 */
async function handOverClub(staff, clubId, toUserId, reason) {
  await prisma.$transaction(async (tx) => {
    const club = await tx.cellarClub.findUnique({ where: { id: clubId }, select: { adminId: true, archivedAt: true } });
    if (!club) throw new AppError("No club has that ID.", 404);
    if (club.archivedAt) throw new AppError("This club is archived. Unarchive it first.", 409);
    if (club.adminId === toUserId) throw new AppError("That player already runs this club.", 409);
    const member = await tx.cellarMember.findFirst({
      where: { clubId, userId: toUserId, leftAt: null, user: { deletedAt: null } },
      select: { id: true },
    });
    if (!member) throw new AppError("The new admin must be a current member of the club.", 409);

    // Only if the admin is still as read: two hand-overs at once can't both win
    const { count } = await tx.cellarClub.updateMany({
      where: { id: clubId, adminId: club.adminId },
      data: { adminId: toUserId },
    });
    if (count === 0) throw new AppError("This club's admin changed meanwhile. Look again and retry.", 409);
    await tx.cellarMember.updateMany({ where: { clubId, userId: club.adminId, role: "ADMIN" }, data: { role: "MEMBER" } });
    await tx.cellarMember.update({ where: { id: member.id }, data: { role: "ADMIN" } });
    await tx.staffAction.create({
      data: {
        actorId: staff.id, actorEmail: staff.email, action: "club.hand_over",
        targetType: "club", targetId: clubId, details: { fromUserId: club.adminId, toUserId, reason },
      },
    });
  });
  return { adminId: toUserId };
}

/** Archive a club: read-only, its active season ended, as its admin archiving it does. */
async function archiveClub(staff, clubId, reason) {
  const { archiveWith } = require("./cellarClubService");
  await prisma.$transaction(async (tx) => {
    const club = await tx.cellarClub.findUnique({ where: { id: clubId }, select: { archivedAt: true } });
    if (!club) throw new AppError("No club has that ID.", 404);
    if (club.archivedAt) throw new AppError("This club is already archived.", 409);
    await archiveWith(tx, clubId);
    await tx.staffAction.create({
      data: { actorId: staff.id, actorEmail: staff.email, action: "club.archive", targetType: "club", targetId: clubId, details: { reason } },
    });
  });
  return { archived: true };
}

/**
 * Unarchive a club. Its admin must still have an open account. Its past seasons stay archived:
 * its admin starts a new season in the app.
 */
async function unarchiveClub(staff, clubId, reason) {
  await prisma.$transaction(async (tx) => {
    const club = await tx.cellarClub.findUnique({
      where: { id: clubId },
      select: { archivedAt: true, admin: { select: { deletedAt: true } } },
    });
    if (!club) throw new AppError("No club has that ID.", 404);
    if (!club.archivedAt) throw new AppError("This club isn't archived.", 409);
    if (club.admin.deletedAt) throw new AppError("This club's admin deleted their account, so nobody could run it.", 409);
    await tx.cellarClub.update({ where: { id: clubId }, data: { archivedAt: null } });
    await tx.staffAction.create({
      data: { actorId: staff.id, actorEmail: staff.email, action: "club.unarchive", targetType: "club", targetId: clubId, details: { reason } },
    });
  });
  return { archived: false };
}

// ═══════════════════════════════════════════
//  SETTINGS & CONFIG
// ═══════════════════════════════════════════

/** Change a setting, recording it in the audit log in the same transaction. */
function updateSetting(staff, key, value) {
  return settingsService.updateSetting(key, value, {
    actorId: staff.id,
    audit: (previous, next) => audit(staff, "setting.update", { type: "setting", id: key }, { previous, value: next }),
  });
}

/** Put a setting back to its default, recording it in the audit log in the same transaction. */
function resetSetting(staff, key) {
  return settingsService.resetSetting(key, {
    audit: (previous, next) => audit(staff, "setting.reset", { type: "setting", id: key }, { previous, value: next }),
  });
}

/** Turn a scheduled job off or on, or change its schedule, recording it in the audit log. */
function updateJob(staff, name, changes) {
  return scheduledJobService.updateJob(name, changes, {
    actorId: staff.id,
    audit: (before, after) => audit(staff, "job.update", { type: "job", id: name }, { before, after }),
  });
}

/** Put a scheduled job back on, on its default schedule, recording it in the audit log. */
function resetJob(staff, name) {
  return scheduledJobService.resetJob(name, {
    audit: (before, after) => audit(staff, "job.reset", { type: "job", id: name }, { before, after }),
  });
}

/** Run a scheduled job now, recording it in the audit log. */
function runJobNow(staff, name) {
  return scheduledJobService.runJobNow(name, {
    staffId: staff.id,
    audit: () => audit(staff, "job.run", { type: "job", id: name }),
  });
}

const isSet = (value) => Boolean(value && String(value).trim());

/**
 * The configuration the API runs with, for diagnosing problems: what comes from the environment
 * and can only change with a deploy. Never a secret's value, only whether it is set.
 */
function configOverview() {
  const env = process.env;
  return {
    environment: {
      nodeEnv: config.env,
      appUrl: config.appUrl,
      apiUrl: config.apiUrl,
      corsOrigins: [].concat(config.corsOrigin),
      clientIpHeader: config.clientIpHeader,
      cronEnabled: config.cron.enabled,
      accountDeletionGraceDays: config.accountDeletion.graceDays,
    },
    integrations: [
      { name: "Database", configured: isSet(config.databaseUrl) },
      { name: "Redis", configured: isSet(config.redisUrl), note: "Optional" },
      { name: "Anthropic (AI)", configured: isSet(env.ANTHROPIC_API_KEY) || isSet(env.AI_SERVICE_API_KEY) },
      { name: "Stripe API key", configured: isSet(config.stripe.secretKey), note: config.stripe.secretKey ? null : "Mock mode: Pro is granted without payment (refused in production)" },
      { name: "Stripe webhook secret", configured: isSet(config.stripe.webhookSecret) },
      { name: "Stripe monthly price", configured: isSet(config.stripe.monthlyPriceId) },
      { name: "Stripe annual price", configured: isSet(config.stripe.annualPriceId) },
      { name: "SendGrid", configured: isSet(config.email.sendgridApiKey), note: `From ${config.email.fromName} <${config.email.fromAddress}>` },
      { name: "SendGrid marketing unsubscribe group", configured: config.email.marketingUnsubscribeGroupId !== null },
      { name: "Firebase (web/Android push)", configured: isSet(config.push.fcmServiceAccount) },
      { name: "APNs (iOS push)", configured: isSet(config.push.apnsKeyPath) && isSet(config.push.apnsKeyId) && isSet(config.push.apnsTeamId) },
      { name: `Age check (${config.ageVerifyProvider})`, configured: config.ageVerifyProvider === "mock" || isSet(config.ageVerifyApiKey) },
      { name: "Age check webhook secret", configured: isSet(config.ageVerifyWebhookSecret) },
      { name: "Sentry", configured: isSet(env.SENTRY_DSN), note: env.SENTRY_ENVIRONMENT || null },
      { name: "Google sign-in", configured: config.social.googleClientIds.length > 0 },
      { name: "Apple sign-in", configured: config.social.appleClientIds.length > 0 },
    ],
    ai: {
      inferenceGeo: config.ai.inferenceGeo,
      roles: Object.fromEntries(Object.entries(config.ai.roles).map(([role, r]) => [role, { model: r.model, fallbackModel: r.fallbackModel, timeoutMs: r.timeoutMs }])),
    },
    consentVersions: config.consent.versions,
    rateLimits: config.rateLimit,
    pricing: { monthlyPriceAud: config.stripe.monthlyPriceAud, annualPriceAud: config.stripe.annualPriceAud },
  };
}

// ═══════════════════════════════════════════
//  ANNOUNCEMENTS
// ═══════════════════════════════════════════

const AUDIENCES = {
  all: {},
  free: { subscriptionTier: "FREE" },
  pro: { subscriptionTier: "PRO" },
};

const audienceWhere = (audience) => ({ deletedAt: null, ...AUDIENCES[audience] });

/** How many players an announcement to `audience` would reach. */
async function countAudience(audience) {
  if (!AUDIENCES[audience]) throw new AppError("Audience must be all, free or pro.", 400);
  return prisma.user.count({ where: audienceWhere(audience) });
}

/**
 * Put an announcement in the notification list of every open account in `audience` (in-app only:
 * no push or email, which for news would need the player's marketing consent). Written a batch at
 * a time; resolves to the announcement, with how many players it reached.
 */
async function sendAnnouncement(staff, { audience, title, body }) {
  if (!AUDIENCES[audience]) throw new AppError("Audience must be all, free or pro.", 400);
  const announcement = await prisma.announcement.create({
    data: { title, body, audience, recipientCount: 0, sentById: staff.id },
  });
  const data = withAppPath("announcement", { type: "announcement", announcementId: announcement.id });

  let recipientCount = 0;
  let cursor;
  for (;;) {
    const users = await prisma.user.findMany({
      where: audienceWhere(audience),
      select: { id: true },
      orderBy: { id: "asc" },
      take: 1000,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (users.length === 0) break;
    await prisma.notification.createMany({
      data: users.map(({ id }) => ({ userId: id, type: "announcement", title, body, data, channel: "in_app" })),
    });
    recipientCount += users.length;
    cursor = users[users.length - 1].id;
  }

  const [sent] = await prisma.$transaction([
    prisma.announcement.update({ where: { id: announcement.id }, data: { recipientCount } }),
    audit(staff, "announcement.send", { type: "announcement", id: announcement.id }, { audience, title, recipientCount }),
  ]);
  return sent;
}

/** Announcements sent, newest first. */
function listAnnouncements() {
  return prisma.announcement.findMany({ orderBy: { createdAt: "desc" }, take: 50 });
}

// ═══════════════════════════════════════════
//  OVERVIEW
// ═══════════════════════════════════════════

/** Headline counts for the dashboard's home page. */
async function overview() {
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const [players, pro, comped, deletedInGrace, signUpsWeek, gamesDay, liveGames, clubs] = await Promise.all([
    prisma.user.count({ where: { deletedAt: null } }),
    prisma.user.count({ where: { deletedAt: null, subscriptionTier: "PRO" } }),
    prisma.user.count({ where: { deletedAt: null, compProUntil: { gt: now } } }),
    prisma.user.count({ where: { deletedAt: { not: null }, purgedAt: null } }),
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.game.count({ where: { createdAt: { gte: dayAgo } } }),
    prisma.game.count({ where: { status: "IN_PROGRESS" } }),
    prisma.cellarClub.count({ where: { archivedAt: null } }),
  ]);
  return {
    players, pro, comped, deletedInGrace, signUpsWeek, gamesDay, liveGames, clubs,
    maintenanceMode: settingsService.getSetting("maintenanceMode"),
    consentRequired: settingsService.getSetting("consentRequired"),
  };
}

module.exports = {
  audit,
  listStaffActions,
  searchUsers,
  getUserDetail,
  restoreUser,
  deleteUser,
  signOutEverywhere,
  resendVerification,
  markEmailVerified,
  markAgeVerified,
  requireAgeProof,
  resetScans,
  grantScans,
  MAX_BONUS_SCANS,
  compPro,
  endCompPro,
  searchClubs,
  getClubDetail,
  handOverClub,
  archiveClub,
  unarchiveClub,
  updateSetting,
  resetSetting,
  updateJob,
  resetJob,
  runJobNow,
  configOverview,
  countAudience,
  sendAnnouncement,
  listAnnouncements,
  overview,
};
