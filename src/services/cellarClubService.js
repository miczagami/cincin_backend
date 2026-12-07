/**
 * Phase 4: Cellar Club Service
 *
 * Implements Section 5 of the functional requirements:
 * - Club creation & management (5.2)
 * - Membership (5.3)
 * - Game approval workflow (5.4)
 * - Season scoring & leaderboard (5.5)
 * - Season end flow with awards (5.6)
 * - Club activity feed (5.7)
 *
 * Phase 4 updates:
 * - calculateAwards() now includes mostImproved + precisionKing (async)
 * - createNotification() delegates to NotificationService for multi-channel delivery
 * - approveGame() tracks LEADERBOARD_CHANGE activity
 * - checkExpiredSeasons() handles FIXED_LENGTH seasons properly
 *
 * Timeline: Weeks 11–17 (Phase 3 base + Phase 4 stub completions)
 */

const prisma = require("../config/database");
const { generateCode } = require("../utils/helpers");
const { getSetting } = require("./settingsService");
const { appLink } = require("./appLinks");
const { withAppPath } = require("./notificationLinks");

// ═══════════════════════════════════════════
//  CLUB CREATION & MANAGEMENT (Section 5.2)
// ═══════════════════════════════════════════

/**
 * Create a new Cellar Club.
 * The creator becomes admin. First season is created automatically.
 *
 * @param {string} userId - creator's user ID
 * @param {object} data - { name, memberCap?, seasonType?, seasonStartDate?, seasonEndDate?, seasonLengthDays? }
 */
async function createClub(userId, data) {
  // Check email verification (Section 7.2: required before creating/joining a club)
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw Object.assign(new Error("User not found"), { statusCode: 404 });
  if (!user.emailVerified) {
    throw Object.assign(new Error("Email verification required to create a Cellar Club"), { statusCode: 403 });
  }

  // Check club limits: free users can belong to 1 club (Section 5.3)
  if (user.subscriptionTier === "FREE") {
    const existingMemberships = await prisma.cellarMember.count({
      where: { userId, leftAt: null },
    });
    if (existingMemberships >= 1) {
      throw Object.assign(
        new Error("Free users can belong to 1 Cellar Club. Upgrade to Pro for unlimited."),
        { statusCode: 403 }
      );
    }
  }

  const inviteCode = generateCode(); // 6-char alphanumeric

  const club = await prisma.cellarClub.create({
    data: {
      adminId: userId,
      name: data.name,
      memberCap: data.memberCap || null,
      inviteCode,
      inviteLink: appLink("clubJoin", { inviteCode }),
      members: {
        create: {
          userId,
          role: "ADMIN",
        },
      },
      seasons: {
        create: {
          name: data.seasonName || "Season 1",
          seasonType: data.seasonType || "FIXED_DATE",
          startDate: data.seasonStartDate ? new Date(data.seasonStartDate) : new Date(),
          endDate: data.seasonEndDate ? new Date(data.seasonEndDate) : null,
          lengthDays: data.seasonLengthDays || null,
          status: "ACTIVE",
        },
      },
      activities: {
        create: {
          type: "SEASON_STARTED",
          actorId: userId,
          data: { seasonName: data.seasonName || "Season 1" },
        },
      },
    },
    include: {
      members: { include: { user: { select: { id: true, displayName: true, avatarUrl: true } } } },
      seasons: true,
    },
  });

  return club;
}

/**
 * Get club details including current season, members, and recent activity.
 */
async function getClub(clubId, userId) {
  const club = await prisma.cellarClub.findUnique({
    where: { id: clubId },
    include: {
      admin: { select: { id: true, displayName: true, avatarUrl: true } },
      members: {
        where: { leftAt: null },
        include: { user: { select: { id: true, displayName: true, avatarUrl: true } } },
      },
      seasons: {
        where: { status: "ACTIVE" },
        take: 1,
      },
      games: {
        where: { status: "COMPLETED" },
        orderBy: { endedAt: "desc" },
        take: 10,
        include: {
          bottle: { select: { name: true, producer: true, imageUrl: true } },
          host: { select: { displayName: true } },
        },
      },
    },
  });

  if (!club) throw Object.assign(new Error("Club not found"), { statusCode: 404 });

  // Check membership
  const isMember = club.members.some((m) => m.userId === userId);
  if (!isMember) throw Object.assign(new Error("Not a member of this club"), { statusCode: 403 });

  // Get season leaderboard if active season exists
  let leaderboard = [];
  if (club.seasons.length > 0) {
    leaderboard = await getSeasonLeaderboard(clubId, club.seasons[0].id);
  }

  return {
    ...club,
    leaderboard,
    isAdmin: club.adminId === userId,
    activeSeason: club.seasons[0] || null,
  };
}

/**
 * List clubs the user belongs to.
 */
async function listUserClubs(userId) {
  const memberships = await prisma.cellarMember.findMany({
    where: { userId, leftAt: null },
    include: {
      club: {
        include: {
          admin: { select: { displayName: true } },
          members: { where: { leftAt: null }, select: { id: true } },
          seasons: { where: { status: "ACTIVE" }, take: 1 },
        },
      },
    },
  });

  // Where the player stands in each club's season under way, for the club list (Home shows it)
  const boards = await Promise.all(memberships.map((m) => (
    m.club.seasons[0] ? seasonLeaderboard(m.club.id, m.club.seasons[0]) : null
  )));

  return memberships.map((m, i) => ({
    id: m.club.id,
    clubId: m.club.id,
    name: m.club.name,
    inviteCode: m.club.inviteCode,
    role: m.role,
    adminName: m.club.admin.displayName,
    memberCount: m.club.members.length,
    hasActiveSeason: m.club.seasons.length > 0,
    currentSeason: m.club.seasons[0] || null,
    // null with no season under way, or until the player has an approved game in it
    myRank: boards[i]?.find((e) => e.userId === userId)?.rank ?? null,
    // How many players the season's leaderboard ranks: "2nd of 6"
    rankedPlayers: boards[i]?.length ?? null,
    joinedAt: m.joinedAt,
    archivedAt: m.club.archivedAt,
  }));
}

/**
 * Update club settings (admin only).
 */
async function updateClub(clubId, userId, data) {
  await requireAdmin(clubId, userId);

  const club = await prisma.cellarClub.update({
    where: { id: clubId },
    data: {
      name: data.name,
      memberCap: data.memberCap !== undefined ? data.memberCap : undefined,
    },
  });

  return club;
}

/**
 * Archive a club (admin only). Makes it read-only.
 */
async function archiveClub(clubId, userId) {
  await requireAdmin(clubId, userId);

  const club = await archiveWith(prisma, clubId);

  await createActivity(clubId, "SEASON_ENDED", userId, { reason: "club_archived" });

  return club;
}

/** The writes archiving a club makes, through `db` (prisma, or a transaction): its active season ends. */
async function archiveWith(db, clubId, data = {}) {
  await db.season.updateMany({
    where: { clubId, status: "ACTIVE" },
    data: { status: "ARCHIVED" },
  });
  return db.cellarClub.update({
    where: { id: clubId },
    data: { ...data, archivedAt: new Date() },
  });
}

// ═══════════════════════════════════════════
//  MEMBERSHIP (Section 5.3)
// ═══════════════════════════════════════════

/**
 * Join a club via invite code or invite link.
 */
async function joinClub(userId, inviteCode) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw Object.assign(new Error("User not found"), { statusCode: 404 });

  // Email verification required (Section 7.2)
  if (!user.emailVerified) {
    throw Object.assign(new Error("Email verification required to join a Cellar Club"), { statusCode: 403 });
  }

  // Free tier: a limited number of clubs (1 unless staff change it)
  if (user.subscriptionTier === "FREE") {
    const maxClubs = getSetting("freeMaxCellarClubs");
    const existingMemberships = await prisma.cellarMember.count({
      where: { userId, leftAt: null },
    });
    if (existingMemberships >= maxClubs) {
      throw Object.assign(
        new Error(`Free users can belong to ${maxClubs} Cellar Club${maxClubs === 1 ? "" : "s"}. Upgrade to Pro for unlimited.`),
        { statusCode: 403 }
      );
    }
  }

  const club = await prisma.cellarClub.findUnique({
    where: { inviteCode },
    include: { members: { where: { leftAt: null } } },
  });

  if (!club) throw Object.assign(new Error("Invalid invite code"), { statusCode: 404 });
  if (club.archivedAt) throw Object.assign(new Error("This club has been archived"), { statusCode: 410 });

  // Check member cap
  if (club.memberCap && club.members.length >= club.memberCap) {
    throw Object.assign(new Error("Club is full"), { statusCode: 409 });
  }

  // Check if already a member (might have left and rejoining)
  const existingMember = await prisma.cellarMember.findUnique({
    where: { clubId_userId: { clubId: club.id, userId } },
  });

  let member;
  if (existingMember && existingMember.leftAt) {
    // Rejoin — reactivate membership
    member = await prisma.cellarMember.update({
      where: { id: existingMember.id },
      data: { leftAt: null, joinedAt: new Date() },
    });
  } else if (existingMember) {
    throw Object.assign(new Error("Already a member of this club"), { statusCode: 409 });
  } else {
    member = await prisma.cellarMember.create({
      data: { clubId: club.id, userId, role: "MEMBER" },
    });
  }

  await createActivity(club.id, "MEMBER_JOINED", userId, {
    displayName: user.displayName,
  });

  // Notify admin
  await createNotification(club.adminId, {
    type: "club_member_joined",
    title: "New member joined",
    body: `${user.displayName} joined ${club.name}`,
    data: { clubId: club.id },
  });

  return { clubId: club.id, clubName: club.name, member };
}

/**
 * Leave a club voluntarily (Section 5.3).
 * Historical scores remain on leaderboard.
 */
async function leaveClub(clubId, userId) {
  const member = await prisma.cellarMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
  });

  if (!member || member.leftAt) {
    throw Object.assign(new Error("Not a member of this club"), { statusCode: 404 });
  }

  if (member.role === "ADMIN") {
    throw Object.assign(
      new Error("Club admin cannot leave. Transfer admin role or archive the club."),
      { statusCode: 409 }
    );
  }

  // Only while still a plain member: one made its admin meanwhile (a club handed to them) can't leave
  const { count } = await prisma.cellarMember.updateMany({
    where: { id: member.id, leftAt: null, role: { not: "ADMIN" } },
    data: { leftAt: new Date() },
  });
  if (count === 0) return leaveClub(clubId, userId); // left or made admin meanwhile: says which

  await recordLeaving(clubId, userId);
  return { left: true };
}

async function recordLeaving(clubId, userId) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } });
  await createActivity(clubId, "MEMBER_LEFT", userId, { displayName: user.displayName });
}

/**
 * Leave every club the player is in, each as leaveClub does: for a player deleting their account.
 * A club they run (even one a downgrade took them out of) first passes to its longest-standing
 * member, or is archived with nobody left to run it (owner decision, 2026-12-03), so it isn't left
 * without a working admin. One left some other way meanwhile (a downgrade, say) is left already.
 */
async function leaveEveryClub(userId) {
  const [memberships, run] = await Promise.all([
    prisma.cellarMember.findMany({ where: { userId, leftAt: null }, select: { clubId: true } }),
    prisma.cellarClub.findMany({ where: { adminId: userId, archivedAt: null }, select: { id: true } }),
  ]);
  const clubIds = new Set([...run.map(({ id }) => id), ...memberships.map(({ clubId }) => clubId)]);
  for (const clubId of clubIds) {
    try {
      await leaveClub(clubId, userId);
      continue;
    } catch (err) {
      // 404: not in it (left meanwhile, or out of a club they still run); 409: they're its admin
      if (err.statusCode !== 404 && err.statusCode !== 409) throw err;
    }
    await handOverAndLeave(clubId, userId);
  }
}

/**
 * Hand over the club the player runs, then take them out of it, in one transaction holding the
 * club's row: a failure changes nothing, for the deletion to try again. The club goes to its
 * longest-standing member (the earliest to join of those still in it whose account isn't deleted;
 * a tie goes to the lower membership id). With nobody else to run it, it is archived as its admin
 * would archive it. A club already archived, or no longer theirs, is only left.
 */
async function handOverAndLeave(clubId, userId) {
  const { archived, left, to, name } = await prisma.$transaction(async (tx) => {
    // One hand-over of a club at a time; another waits here, then finds it handed over. Not FOR
    // UPDATE: that would also hold up activity written for the club (its foreign key) meanwhile
    await tx.$queryRaw`SELECT id FROM cellar_clubs WHERE id = ${clubId} FOR NO KEY UPDATE`;
    const club = await tx.cellarClub.findUnique({ where: { id: clubId }, select: { name: true, adminId: true, archivedAt: true } });
    let archived = false;
    let to = null;
    if (club.adminId === userId && !club.archivedAt) {
      to = await handOver(tx, clubId, userId);
      if (!to) {
        await archiveWith(tx, clubId, { adminId: userId });
        archived = true;
      }
    }
    await tx.cellarMember.updateMany({ where: { clubId, userId, role: "ADMIN" }, data: { role: "MEMBER" } });
    const { count } = await tx.cellarMember.updateMany({ where: { clubId, userId, leftAt: null }, data: { leftAt: new Date() } });
    return { archived, left: count === 1, to, name: club.name };
  });
  if (archived) await createActivity(clubId, "SEASON_ENDED", userId, { reason: "club_archived" });
  if (left) await recordLeaving(clubId, userId);
  if (to) await tellNewAdmin(to, { clubId, name });
  return { archived, to };
}

/**
 * Tell the member a club has just passed to that they now run it (#50), in the app and by email, as
 * their club notification settings allow. The club has passed to them already: a failure to tell
 * them is logged, and doesn't fail the deletion or downgrade that handed it over.
 */
async function tellNewAdmin(userId, { clubId, name }) {
  const notificationService = require("./notificationService");
  try {
    await notificationService.createNotification(userId, {
      type: "club_handed_to_you",
      title: `You now run ${name}`,
      body: `${name}'s admin has left, so the club has passed to you as its longest-standing member. You can now approve its games, manage its members and archive it.`,
      data: { clubId },
    });
  } catch (err) {
    console.error(`[Clubs] Telling user ${userId} they now run club ${clubId} failed:`, err.message);
  }
}

/**
 * Take the player out of a club because their plan no longer allows it (a downgrade to Free, #59).
 * A club they run passes on as it does when its admin deletes their account (handOverAndLeave);
 * one they only belong to they just leave, with nothing in its feed. Resolves to whether it was a
 * club they ran.
 */
async function leaveOverPlanLimit(clubId, userId) {
  // Only as a plain member of a club they don't run: one made its admin meanwhile (a club handed
  // to them) waits on this row, and is then handed over in turn below
  const { count } = await prisma.cellarMember.updateMany({
    where: { clubId, userId, leftAt: null, role: { not: "ADMIN" }, club: { adminId: { not: userId } } },
    data: { leftAt: new Date() },
  });
  if (count === 1) return false;
  const { archived, to } = await handOverAndLeave(clubId, userId);
  return archived || to !== null;
}

/** Make the club's longest-standing member its admin, within `tx`: their user ID, or null when nobody can be. */
async function handOver(tx, clubId, fromUserId) {
  for (;;) {
    const successor = await tx.cellarMember.findFirst({
      // A deleted account (purged ones too) can't sign in to run it
      where: { clubId, leftAt: null, userId: { not: fromUserId }, user: { deletedAt: null } },
      orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
    });
    if (!successor) return null;
    await tx.cellarClub.update({ where: { id: clubId }, data: { adminId: successor.userId } });
    // Only if still in it: leaving and this wait on each other's row, and the first wins. One who
    // left meanwhile is passed over for the next; one made admin here can no longer leave.
    const { count } = await tx.cellarMember.updateMany({ where: { id: successor.id, leftAt: null }, data: { role: "ADMIN" } });
    if (count === 1) return successor.userId;
  }
}

/**
 * Clubs whose admin deleted their account before deleting one handed the club over (2026-12-03):
 * hand each over, or archive it, as a deletion now does (scripts/hand-over-deleted-admins-clubs.js,
 * run once by support). Returns { handedOver: [{ clubId, from, to }], archived: [{ clubId, from }] };
 * with `dryRun`, changes nothing and returns { pending: [{ clubId, name, from }] }.
 */
async function handOverClubsOfDeletedAdmins({ dryRun = false } = {}) {
  const clubs = await prisma.cellarClub.findMany({
    where: { archivedAt: null, admin: { deletedAt: { not: null } } },
    select: { id: true, name: true, adminId: true },
    orderBy: { createdAt: "asc" },
  });
  if (dryRun) return { pending: clubs.map(({ id, name, adminId }) => ({ clubId: id, name, from: adminId })) };
  const handedOver = [];
  const archived = [];
  for (const { id: clubId, adminId: from } of clubs) {
    const result = await handOverAndLeave(clubId, from);
    if (result.to) handedOver.push({ clubId, from, to: result.to });
    else if (result.archived) archived.push({ clubId, from });
  }
  return { handedOver, archived };
}

/**
 * Admin removes a member from the club.
 */
async function removeMember(clubId, adminUserId, targetUserId) {
  await requireAdmin(clubId, adminUserId);

  if (adminUserId === targetUserId) {
    throw Object.assign(new Error("Cannot remove yourself"), { statusCode: 409 });
  }

  const member = await prisma.cellarMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
  });

  if (!member || member.leftAt) {
    throw Object.assign(new Error("User is not an active member"), { statusCode: 404 });
  }

  await prisma.cellarMember.update({
    where: { id: member.id },
    data: { leftAt: new Date() },
  });

  const user = await prisma.user.findUnique({ where: { id: targetUserId }, select: { displayName: true } });
  await createActivity(clubId, "MEMBER_REMOVED", adminUserId, {
    displayName: user.displayName,
    targetUserId,
  });

  // Notify removed member
  await createNotification(targetUserId, {
    type: "club_removed",
    title: "Removed from club",
    body: "You have been removed from the club.",
    data: { clubId },
  });

  return { removed: true };
}

// ═══════════════════════════════════════════
//  GAME APPROVAL (Section 5.4)
// ═══════════════════════════════════════════

/**
 * Tag a game to a Cellar Club (sets approval status to PENDING).
 * Called when a completed game is submitted for approval.
 */
async function tagGameToClub(gameId, userId, clubId) {
  // Verify membership
  const member = await prisma.cellarMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
  });
  if (!member || member.leftAt) {
    throw Object.assign(new Error("Not a member of this club"), { statusCode: 403 });
  }

  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { _count: { select: { players: true, guestPlayers: true } } },
  });
  if (!game) throw Object.assign(new Error("Game not found"), { statusCode: 404 });
  if (game.status !== "COMPLETED") {
    throw Object.assign(new Error("Only completed games can be tagged"), { statusCode: 400 });
  }
  // A player alone (a solo game, gameService.startGame) can't practise up a season leaderboard.
  // Guests count: a club's games are often pass-the-phone ones with guests.
  if (game._count.players + game._count.guestPlayers < 2) {
    throw Object.assign(new Error("Solo games can't be tagged to a club"), { statusCode: 400 });
  }
  if (game.cellarClubId) {
    throw Object.assign(new Error("Game already tagged to a club"), { statusCode: 409 });
  }

  // Check active season
  const activeSeason = await prisma.season.findFirst({
    where: { clubId, status: "ACTIVE" },
  });
  if (!activeSeason) {
    throw Object.assign(new Error("Club has no active season"), { statusCode: 400 });
  }

  const updatedGame = await prisma.game.update({
    where: { id: gameId },
    data: {
      cellarClubId: clubId,
      clubApprovalStatus: "PENDING",
    },
  });

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } });
  const bottle = await prisma.bottle.findUnique({ where: { id: game.bottleId }, select: { name: true } });

  await createActivity(clubId, "GAME_SUBMITTED", userId, {
    gameId,
    bottleName: bottle?.name,
    displayName: user.displayName,
  });

  // Notify admin (Section 5.4)
  const club = await prisma.cellarClub.findUnique({ where: { id: clubId } });
  await createNotification(club.adminId, {
    type: "club_game_submitted",
    title: "Game submitted for approval",
    body: `${user.displayName} submitted a ${bottle?.name || "game"} for ${club.name}`,
    data: { clubId, gameId },
  });

  return updatedGame;
}

/**
 * Admin approves a game — its scores count toward the season leaderboard.
 *
 * Phase 4: Now snapshots the leaderboard before/after approval to detect
 * and record LEADERBOARD_CHANGE activities for ±2 position shifts.
 */
async function approveGame(clubId, gameId, adminUserId) {
  await requireAdmin(clubId, adminUserId);

  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      bottle: { select: { name: true } },
      host: { select: { displayName: true } },
    },
  });

  if (!game || game.cellarClubId !== clubId) {
    throw Object.assign(new Error("Game not found in this club"), { statusCode: 404 });
  }

  if (game.clubApprovalStatus !== "PENDING") {
    throw Object.assign(new Error("Game is not pending approval"), { statusCode: 400 });
  }

  // Phase 4: Snapshot leaderboard BEFORE approval for comparison
  const activeSeason = await prisma.season.findFirst({
    where: { clubId, status: "ACTIVE" },
  });

  let leaderboardBefore = [];
  if (activeSeason) {
    leaderboardBefore = await getSeasonLeaderboard(clubId, activeSeason.id);
  }

  // Approve the game
  await prisma.game.update({
    where: { id: gameId },
    data: { clubApprovalStatus: "APPROVED" },
  });

  await createActivity(clubId, "GAME_APPROVED", adminUserId, {
    gameId,
    bottleName: game.bottle?.name,
    hostName: game.host?.displayName,
  });

  // Phase 4: Compare leaderboard AFTER approval to detect position changes
  if (activeSeason) {
    const leaderboardAfter = await getSeasonLeaderboard(clubId, activeSeason.id);
    await trackLeaderboardChanges(clubId, leaderboardBefore, leaderboardAfter, adminUserId);
  }

  // Notify game participants
  const gamePlayers = await prisma.gamePlayer.findMany({
    where: { gameId },
    select: { userId: true },
  });

  for (const player of gamePlayers) {
    await createNotification(player.userId, {
      type: "club_game_approved",
      title: "Game approved!",
      body: `Your game (${game.bottle?.name || "Unknown"}) has been approved for the season.`,
      data: { clubId, gameId },
    });
  }

  return { status: "APPROVED", gameId };
}

/**
 * Admin rejects a game — it doesn't affect standings.
 */
async function rejectGame(clubId, gameId, adminUserId) {
  await requireAdmin(clubId, adminUserId);

  const game = await prisma.game.findUnique({ where: { id: gameId } });
  if (!game || game.cellarClubId !== clubId) {
    throw Object.assign(new Error("Game not found in this club"), { statusCode: 404 });
  }
  if (game.clubApprovalStatus !== "PENDING") {
    throw Object.assign(new Error("Game is not pending approval"), { statusCode: 400 });
  }

  await prisma.game.update({
    where: { id: gameId },
    data: { clubApprovalStatus: "REJECTED" },
  });

  await createActivity(clubId, "GAME_REJECTED", adminUserId, { gameId });

  return { status: "REJECTED", gameId };
}

/**
 * Get list of games awaiting approval (admin only).
 */
async function getPendingGames(clubId, adminUserId) {
  await requireAdmin(clubId, adminUserId);

  const games = await prisma.game.findMany({
    where: {
      cellarClubId: clubId,
      clubApprovalStatus: "PENDING",
    },
    include: {
      bottle: { select: { name: true, producer: true, imageUrl: true } },
      host: { select: { displayName: true } },
      players: { include: { user: { select: { displayName: true } } } },
      guestPlayers: { select: { displayName: true } },
    },
    orderBy: { endedAt: "desc" },
  });

  return games;
}

// ═══════════════════════════════════════════
//  SEASON LEADERBOARD (Section 5.5)
// ═══════════════════════════════════════════

/**
 * The games that count towards a season: the club's approved, finished games that ended
 * within the season. The standings and every award read the same games.
 */
function seasonGamesWhere(clubId, season) {
  return {
    cellarClubId: clubId,
    clubApprovalStatus: "APPROVED",
    status: "COMPLETED",
    endedAt: {
      gte: season.startDate,
      ...(season.endDate ? { lte: season.endDate } : {}),
    },
  };
}

/**
 * Calculate the cumulative season leaderboard.
 * Sum of scores across all APPROVED games for the active season.
 */
async function getSeasonLeaderboard(clubId, seasonId) {
  const season = await prisma.season.findUnique({ where: { id: seasonId } });
  if (!season) throw Object.assign(new Error("Season not found"), { statusCode: 404 });
  return seasonLeaderboard(clubId, season);
}

/** The leaderboard of `season`, a season of the club `clubId` already read. */
async function seasonLeaderboard(clubId, season) {
  // Get all approved games for this club within the season date range
  const approvedGames = await prisma.game.findMany({
    where: seasonGamesWhere(clubId, season),
    include: {
      players: {
        include: { user: { select: { id: true, displayName: true, avatarUrl: true } } },
      },
      guestPlayers: true,
    },
  });

  // Aggregate scores per registered player
  const playerScores = new Map();

  for (const game of approvedGames) {
    for (const player of game.players) {
      const existing = playerScores.get(player.userId) || {
        userId: player.userId,
        displayName: player.user.displayName,
        avatarUrl: player.user.avatarUrl,
        totalScore: 0,
        gamesPlayed: 0,
        averageScore: 0,
      };
      existing.totalScore += player.totalScore;
      existing.gamesPlayed += 1;
      existing.averageScore = Math.round((existing.totalScore / existing.gamesPlayed) * 10) / 10;
      playerScores.set(player.userId, existing);
    }
    // Note: guest players don't persist across games, so they don't appear on season leaderboards
  }

  // Sort by total score (descending), then by average score as tiebreaker
  const leaderboard = Array.from(playerScores.values())
    .sort((a, b) => b.totalScore - a.totalScore || b.averageScore - a.averageScore)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));

  return leaderboard;
}

// ═══════════════════════════════════════════
//  SEASON END (Section 5.6)
// ═══════════════════════════════════════════

/**
 * End a season and calculate awards/superlatives.
 * Can be triggered automatically (date reached) or manually by admin (rolling).
 *
 * Phase 4: calculateAwards() is now async (fetches game data for mostImproved/precisionKing).
 */
async function endSeason(clubId, seasonId, adminUserId) {
  await requireAdmin(clubId, adminUserId);

  // The season must belong to the club in the path, whose admin was just checked
  const season = await prisma.season.findFirst({ where: { id: seasonId, clubId } });
  if (!season) throw Object.assign(new Error("Season not found"), { statusCode: 404 });
  if (season.status !== "ACTIVE") {
    throw Object.assign(new Error("Season not found or already ended"), { statusCode: 400 });
  }

  const leaderboard = await getSeasonLeaderboard(clubId, seasonId);
  const awards = await calculateAwards(clubId, season, leaderboard); // Phase 4: now async

  await prisma.season.update({
    where: { id: seasonId },
    data: {
      status: "ENDED",
      endDate: new Date(),
      finalStandings: leaderboard,
      awards,
    },
  });

  await createActivity(clubId, "SEASON_ENDED", adminUserId, {
    seasonId,
    seasonName: season.name,
    winner: leaderboard[0]?.displayName || null,
  });

  // Notify all club members
  const members = await prisma.cellarMember.findMany({
    where: { clubId, leftAt: null },
    select: { userId: true },
  });

  for (const m of members) {
    await createNotification(m.userId, {
      type: "season_ended",
      title: `${season.name || "Season"} has ended!`,
      body: leaderboard[0]
        ? `${leaderboard[0].displayName} wins with ${leaderboard[0].totalScore} points!`
        : "The season has ended.",
      data: { clubId, seasonId },
    });
  }

  return { season: { ...season, status: "ENDED" }, leaderboard, awards };
}

// Fewer games than this can't show that a player's scores are consistent
const STEADY_PALATE_MIN_GAMES = 3;

/**
 * The player whose per-game scores vary least (lowest standard deviation) across the season's
 * approved games, among players with at least STEADY_PALATE_MIN_GAMES games. A tie goes to the
 * player with the higher average, then by name, so it never depends on how many games anyone
 * played. Returns null when nobody has played enough games.
 */
async function findSteadiestPlayer(clubId, season, leaderboard) {
  const approvedGames = await prisma.game.findMany({
    where: seasonGamesWhere(clubId, season),
    select: { players: { select: { userId: true, totalScore: true } } },
  });

  const scoresByPlayer = new Map();
  for (const player of approvedGames.flatMap((g) => g.players)) {
    scoresByPlayer.set(player.userId, [...(scoresByPlayer.get(player.userId) || []), player.totalScore]);
  }

  // Scores are whole numbers, so compare in integers: the variance is nSquaredVariance / n², where
  // nSquaredVariance = n·Σx² − (Σx)², and the average is Σx / n. Floats would tell equal variances apart.
  const candidates = leaderboard
    .map((entry) => {
      const scores = scoresByPlayer.get(entry.userId) || [];
      const n = scores.length;
      const sum = scores.reduce((total, x) => total + x, 0);
      const nSquaredVariance = n * scores.reduce((total, x) => total + x * x, 0) - sum * sum;
      return { entry, n, sum, nSquaredVariance };
    })
    .filter((c) => c.n >= STEADY_PALATE_MIN_GAMES);
  if (candidates.length === 0) return null;

  const steadier = (a, b) =>
    a.nSquaredVariance * b.n * b.n - b.nSquaredVariance * a.n * a.n || // lower variance
    b.sum * a.n - a.sum * b.n || // higher average
    a.entry.displayName.localeCompare(b.entry.displayName) ||
    a.entry.userId.localeCompare(b.entry.userId);
  const steadiest = candidates.sort(steadier)[0];

  return {
    userId: steadiest.entry.userId,
    displayName: steadiest.entry.displayName,
    value: Math.round((Math.sqrt(steadiest.nSquaredVariance) / steadiest.n) * 10) / 10, // the standard deviation of their scores
  };
}

/**
 * Calculate season awards/superlatives (Section 5.6).
 *
 * Phase 4: Now async. Includes all 5 awards:
 *   - Champion (highest total score)
 *   - Sharpest Palate (highest average per game)
 *   - Steady Palate (most consistent scores, among players with STEADY_PALATE_MIN_GAMES games or more)
 *   - Most Improved (score progression: 2nd-half avg − 1st-half avg)
 *   - Precision King (most specific variant bonuses across approved games)
 */
async function calculateAwards(clubId, season, leaderboard) {
  if (leaderboard.length === 0) return {};

  const awards = {};

  // Champion — highest total score
  if (leaderboard[0]) {
    awards.champion = {
      userId: leaderboard[0].userId,
      displayName: leaderboard[0].displayName,
      value: leaderboard[0].totalScore,
    };
  }

  // Sharpest Palate — highest average per game. Averages are compared exactly (the shown
  // averageScore is rounded), and a tie never goes by how many games anyone played.
  const byAverage = [...leaderboard].sort(
    (a, b) =>
      b.totalScore * a.gamesPlayed - a.totalScore * b.gamesPlayed ||
      a.displayName.localeCompare(b.displayName) ||
      a.userId.localeCompare(b.userId)
  );
  if (byAverage[0]) {
    awards.sharpestPalate = {
      userId: byAverage[0].userId,
      displayName: byAverage[0].displayName,
      value: byAverage[0].averageScore,
    };
  }

  // Steady Palate — most consistent scores (it doesn't count how much anyone played)
  try {
    const steadiest = await findSteadiestPlayer(clubId, season, leaderboard);
    if (steadiest) awards.steadyPalate = steadiest;
  } catch (err) {
    console.error("[CellarClub] Steady Palate calculation failed:", err.message);
  }

  // ── Phase 4: Most Improved ──
  // Compares first-half vs second-half average scores across season games
  try {
    const approvedGames = await prisma.game.findMany({
      where: seasonGamesWhere(clubId, season),
      orderBy: { endedAt: "asc" },
      include: {
        players: { select: { userId: true, totalScore: true } },
      },
    });

    if (approvedGames.length >= 4) {
      const midpoint = Math.floor(approvedGames.length / 2);
      const firstHalf = approvedGames.slice(0, midpoint);
      const secondHalf = approvedGames.slice(midpoint);

      let bestImprovement = -Infinity;
      let mostImprovedPlayer = null;

      for (const entry of leaderboard) {
        const firstHalfScores = firstHalf
          .flatMap((g) => g.players)
          .filter((p) => p.userId === entry.userId);
        const secondHalfScores = secondHalf
          .flatMap((g) => g.players)
          .filter((p) => p.userId === entry.userId);

        if (firstHalfScores.length === 0 || secondHalfScores.length === 0) continue;

        const firstAvg =
          firstHalfScores.reduce((sum, p) => sum + p.totalScore, 0) / firstHalfScores.length;
        const secondAvg =
          secondHalfScores.reduce((sum, p) => sum + p.totalScore, 0) / secondHalfScores.length;
        const improvement = secondAvg - firstAvg;

        if (improvement > bestImprovement) {
          bestImprovement = improvement;
          mostImprovedPlayer = entry;
        }
      }

      if (mostImprovedPlayer && bestImprovement > 0) {
        awards.mostImproved = {
          userId: mostImprovedPlayer.userId,
          displayName: mostImprovedPlayer.displayName,
          value: Math.round(bestImprovement * 10) / 10,
          label: `+${Math.round(bestImprovement * 10) / 10} pts avg improvement`,
        };
      }
    }
  } catch (err) {
    console.error("[CellarClub] Most Improved calculation failed:", err.message);
    // Non-fatal — award just won't be included
  }

  // ── Phase 4: Precision King ──
  // Player with the most specific variant bonuses (isSpecific=true correct guesses)
  try {
    const specificGuessAgg = await prisma.guess.groupBy({
      by: ["gamePlayerId"],
      where: {
        isSpecific: true,
        pointsAwarded: { gt: 0 },
        round: { game: seasonGamesWhere(clubId, season) },
      },
      _count: { id: true },
      orderBy: { _count: { id: "desc" } },
      take: 20,
    });

    if (specificGuessAgg.length > 0) {
      // Sum across all gamePlayer records for the same user
      const userSpecificCounts = new Map();

      for (const agg of specificGuessAgg) {
        const gp = await prisma.gamePlayer.findUnique({
          where: { id: agg.gamePlayerId },
          select: { userId: true, user: { select: { displayName: true } } },
        });
        if (!gp) continue;

        const existing = userSpecificCounts.get(gp.userId) || {
          userId: gp.userId,
          displayName: gp.user.displayName,
          count: 0,
        };
        existing.count += agg._count.id;
        userSpecificCounts.set(gp.userId, existing);
      }

      const sorted = Array.from(userSpecificCounts.values()).sort(
        (a, b) => b.count - a.count
      );

      if (sorted[0] && sorted[0].count > 0) {
        awards.precisionKing = {
          userId: sorted[0].userId,
          displayName: sorted[0].displayName,
          value: sorted[0].count,
          label: `${sorted[0].count} specific variant bonuses`,
        };
      }
    }
  } catch (err) {
    console.error("[CellarClub] Precision King calculation failed:", err.message);
  }

  return awards;
}

/**
 * Start a new season (after previous one ended).
 */
async function startNewSeason(clubId, adminUserId, data) {
  await requireAdmin(clubId, adminUserId);

  // Ensure no active season
  const activeSeason = await prisma.season.findFirst({
    where: { clubId, status: "ACTIVE" },
  });
  if (activeSeason) {
    throw Object.assign(new Error("Active season exists. End it before starting a new one."), { statusCode: 409 });
  }

  // Count existing seasons for naming
  const seasonCount = await prisma.season.count({ where: { clubId } });

  const season = await prisma.season.create({
    data: {
      clubId,
      name: data.name || `Season ${seasonCount + 1}`,
      seasonType: data.seasonType || "FIXED_DATE",
      startDate: data.startDate ? new Date(data.startDate) : new Date(),
      endDate: data.endDate ? new Date(data.endDate) : null,
      lengthDays: data.lengthDays || null,
      status: "ACTIVE",
    },
  });

  await createActivity(clubId, "SEASON_STARTED", adminUserId, {
    seasonId: season.id,
    seasonName: season.name,
  });

  return season;
}

/**
 * Season awards as the API sends them: an Iron Stomach award reads as Steady Palate, without its
 * games-count value, and an Iron Stomach key that holds no award object is dropped. The
 * 20261128000000_rename_iron_stomach_award migration stores seasons the same way, but a season the
 * old API ended while that migration was being deployed still holds the old key.
 */
function renameIronStomach(awards) {
  if (!isPlainObject(awards)) return awards;
  const { ironStomach, ...rest } = awards;
  if (!isPlainObject(ironStomach)) return rest;
  const winner = { ...ironStomach };
  delete winner.value;
  return { ...rest, steadyPalate: winner };
}

/** A JSON object, as Postgres' jsonb_typeof(...) = 'object' means it: not null and not an array. */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Get season history for a club.
 */
async function getSeasonHistory(clubId, userId) {
  // Verify membership
  const member = await prisma.cellarMember.findFirst({
    where: { clubId, userId, leftAt: null },
  });
  if (!member) throw Object.assign(new Error("Not a member"), { statusCode: 403 });

  const seasons = await prisma.season.findMany({
    where: { clubId },
    orderBy: { startDate: "desc" },
  });

  return seasons.map((s) => ({
    id: s.id,
    name: s.name,
    seasonType: s.seasonType,
    lengthDays: s.lengthDays, // so a new season can copy an ended one's settings
    startDate: s.startDate,
    endDate: s.endDate,
    createdAt: s.createdAt, // the app numbers seasons in the order they were created
    status: s.status,
    awards: renameIronStomach(s.awards),
    finalStandings: s.finalStandings,
  }));
}

// ═══════════════════════════════════════════
//  CLUB ACTIVITY FEED (Section 5.7)
// ═══════════════════════════════════════════

/**
 * Get the activity feed for a club.
 */
async function getActivityFeed(clubId, userId, { limit = 20, offset = 0 } = {}) {
  // Verify membership
  const member = await prisma.cellarMember.findFirst({
    where: { clubId, userId, leftAt: null },
  });
  if (!member) throw Object.assign(new Error("Not a member"), { statusCode: 403 });

  const activities = await prisma.clubActivity.findMany({
    where: { clubId },
    orderBy: { createdAt: "desc" },
    take: limit,
    skip: offset,
  });

  const total = await prisma.clubActivity.count({ where: { clubId } });

  return { activities, total, limit, offset };
}

// ═══════════════════════════════════════════
//  LEADERBOARD CHANGE TRACKING (Phase 4)
// ═══════════════════════════════════════════

/**
 * Phase 4: Track significant leaderboard position changes after game approval.
 * Records LEADERBOARD_CHANGE activity for players who moved ±2 or more positions.
 */
async function trackLeaderboardChanges(clubId, before, after, actorId) {
  const positionsBefore = new Map(before.map((p) => [p.userId, p.rank]));
  const SIGNIFICANT_CHANGE = 2; // positions moved to trigger activity

  for (const player of after) {
    const previousRank = positionsBefore.get(player.userId);
    if (previousRank === undefined) {
      // New entry on leaderboard
      await createActivity(clubId, "LEADERBOARD_CHANGE", actorId, {
        userId: player.userId,
        displayName: player.displayName,
        newRank: player.rank,
        previousRank: null,
        change: "new_entry",
      });
    } else {
      const change = previousRank - player.rank; // positive = moved up
      if (Math.abs(change) >= SIGNIFICANT_CHANGE) {
        await createActivity(clubId, "LEADERBOARD_CHANGE", actorId, {
          userId: player.userId,
          displayName: player.displayName,
          newRank: player.rank,
          previousRank,
          change: change > 0 ? "moved_up" : "moved_down",
          positions: Math.abs(change),
        });
      }
    }
  }
}

// ═══════════════════════════════════════════
//  CRON: EXPIRED SEASONS (Phase 4)
// ═══════════════════════════════════════════

/**
 * Check and auto-end seasons that have reached their end date.
 * Called hourly by the cron scheduler (cronScheduler.js).
 *
 * Phase 4: Now properly handles FIXED_LENGTH seasons by computing
 * endDate from startDate + lengthDays.
 */
async function checkExpiredSeasons() {
  const now = new Date();

  // FIXED_DATE seasons: endDate has passed
  const expiredFixedDate = await prisma.season.findMany({
    where: {
      status: "ACTIVE",
      seasonType: "FIXED_DATE",
      endDate: { lte: now },
    },
    include: { club: true },
  });

  // FIXED_LENGTH seasons: startDate + lengthDays has passed
  const fixedLengthSeasons = await prisma.season.findMany({
    where: {
      status: "ACTIVE",
      seasonType: "FIXED_LENGTH",
      lengthDays: { not: null },
    },
    include: { club: true },
  });

  const expiredFixedLength = fixedLengthSeasons.filter((season) => {
    const endDate = new Date(season.startDate);
    endDate.setDate(endDate.getDate() + season.lengthDays);
    return endDate <= now;
  });

  // Note: ROLLING seasons are never auto-ended — admin triggers manually
  const allExpired = [...expiredFixedDate, ...expiredFixedLength];

  for (const season of allExpired) {
    try {
      await endSeason(season.clubId, season.id, season.club.adminId);
      console.log(`[CellarClub] Auto-ended season ${season.id} for club ${season.clubId}`);
    } catch (err) {
      console.error(`[CellarClub] Failed to auto-end season ${season.id}:`, err.message);
    }
  }

  return allExpired.length;
}

// ═══════════════════════════════════════════
//  GAMES OPENED FOR THE CLUB
// ═══════════════════════════════════════════

/**
 * Tell every member of `game`'s club but its host that the game has opened for them to join
 * (a game listed for the club: visibility CLUB). The notification opens the app's join screen
 * with the game's code. Members are told one at a time, as a season's end tells them; one that
 * can't be told doesn't stop the rest (createNotification falls back to an in-app copy).
 */
async function announceOpenGame(game) {
  if (game.visibility !== "CLUB" || !game.cellarClubId) return;
  const [club, host] = await Promise.all([
    prisma.cellarClub.findUnique({
      where: { id: game.cellarClubId },
      select: {
        name: true,
        members: { where: { leftAt: null, userId: { not: game.hostId } }, select: { userId: true } },
      },
    }),
    prisma.user.findUnique({ where: { id: game.hostId }, select: { displayName: true } }),
  ]);
  if (!club) return;

  const bottleName = game.bottle?.name;
  for (const m of club.members) {
    await createNotification(m.userId, {
      type: "club_game_open",
      title: `New game in ${club.name}`,
      body: `${host?.displayName || "A member"} opened a game${bottleName ? ` of ${bottleName}` : ""}. Join before the lobby closes.`,
      data: { clubId: game.cellarClubId, gameId: game.id, gameCode: game.gameCode },
    });
  }
}

// ═══════════════════════════════════════════
//  HELPERS
// ═══════════════════════════════════════════

/**
 * Verify the user is the club admin.
 */
async function requireAdmin(clubId, userId) {
  const club = await prisma.cellarClub.findUnique({ where: { id: clubId } });
  if (!club) throw Object.assign(new Error("Club not found"), { statusCode: 404 });
  if (club.adminId !== userId) {
    throw Object.assign(new Error("Only the club admin can perform this action"), { statusCode: 403 });
  }
  return club;
}

/**
 * Create a club activity entry.
 */
async function createActivity(clubId, type, actorId, data = {}) {
  return prisma.clubActivity.create({
    data: { clubId, type, actorId, data },
  }).catch((err) => {
    console.error("[CellarClub] Activity creation failed:", err.message);
  });
}

/**
 * Create a notification with multi-channel delivery.
 * Phase 4: Delegates to NotificationService for push + email + in-app.
 * Falls back to in-app-only if NotificationService is unavailable.
 */
async function createNotification(userId, { type, title, body, data }) {
  try {
    const notificationService = require("./notificationService");
    return await notificationService.createNotification(userId, {
      type,
      title,
      body,
      data,
    });
  } catch (err) {
    // Fallback: create in-app notification only (same as Phase 3 behavior)
    console.error("[CellarClub] NotificationService unavailable, falling back to in-app:", err.message);
    return prisma.notification.create({
      data: { userId, type, title, body, data: withAppPath(type, data) },
    }).catch((fallbackErr) => {
      console.error("[CellarClub] Notification fallback failed:", fallbackErr.message);
    });
  }
}

// ═══════════════════════════════════════════
//  EXPORTS
// ═══════════════════════════════════════════

module.exports = {
  handOverClubsOfDeletedAdmins,
  // Club CRUD
  createClub,
  getClub,
  listUserClubs,
  updateClub,
  archiveClub,
  archiveWith, // the admin dashboard archives a club as its admin would
  // Membership
  joinClub,
  leaveClub,
  leaveEveryClub,
  leaveOverPlanLimit,
  removeMember,
  // Game approval
  tagGameToClub,
  approveGame,
  rejectGame,
  getPendingGames,
  // Games opened for the club
  announceOpenGame,
  // Seasons
  getSeasonLeaderboard,
  endSeason,
  startNewSeason,
  getSeasonHistory,
  // Activity
  getActivityFeed,
  // Cron
  checkExpiredSeasons,
};
