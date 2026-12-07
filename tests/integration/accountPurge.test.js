/**
 * The purge job (#39): once a deleted account is past the grace period (ACCOUNT_DELETION_GRACE_DAYS,
 * 30 by default), its personal data is erased and the processors that hold some are told, as far as
 * their APIs allow. What other players' records need stays, under a neutral placeholder.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinAccountPurge";

const mockStripeApi = {
  customers: { del: jest.fn() },
};
jest.mock("stripe", () => require("./helpers").stripeWithMockedCalls(mockStripeApi));

const { errors: StripeErrors } = jest.requireActual("stripe");
const config = require("../../src/config");
const { startServer, client, createUser, newGameCode, prisma } = require("./helpers");
const { captureConsole } = require("../captureConsole");
const { purgeDeletedAccounts } = require("../../src/services/accountPurgeService");

const DAY = 24 * 3600 * 1000;
const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());
beforeEach(() => {
  jest.clearAllMocks();
  mockStripeApi.customers.del.mockImplementation(async (id) => ({ id, object: "customer", deleted: true }));
});

test("deleting an account tells the player when its personal data will be erased: by the purge run after the grace period", async () => {
  const player = await createUser();
  const token = await api.login(player.email);

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  // 30 days' grace, then up to a day until the daily purge runs
  expect(Math.abs(Date.parse(res.body.erasedBy) - (Date.now() + 31 * DAY))).toBeLessThan(60 * 1000);
  expect(res.body.message).toContain("within 31 days");
});

test("with no grace period, deleting an account says its data is erased within a day", async () => {
  const player = await createUser();
  const token = await api.login(player.email);
  const { graceDays } = config.accountDeletion;
  config.accountDeletion.graceDays = 0;

  const res = await api.delete("/users/me", { token }).finally(() => { config.accountDeletion.graceDays = graceDays; });

  expect(res.body.message).toContain("within 1 day.");
});

/** A player with a full profile who deleted their account `daysAgo` days ago. */
async function deletedPlayer({ daysAgo }) {
  const player = await createUser({ name: "Jane Doe" });
  await prisma.user.update({
    where: { id: player.id },
    data: {
      avatarUrl: "https://cdn.example/jane.png",
      bio: "Shiraz fan",
      location: "Adelaide",
      dateOfBirth: new Date("1990-04-01"),
      socialProviderId: "google-123",
    },
  });
  return deleteAccountOf(player, { daysAgo });
}

/** The player deletes their account, `daysAgo` days ago. */
async function deleteAccountOf(player, { daysAgo }) {
  const token = await api.login(player.email);
  expect((await api.delete("/users/me", { token })).status).toBe(200);
  await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date(Date.now() - daysAgo * DAY) } });
  return player;
}

const profileOf = (id) => prisma.user.findUnique({
  where: { id },
  select: {
    email: true, displayName: true, passwordHash: true, avatarUrl: true, bio: true, location: true,
    dateOfBirth: true, socialProviderId: true,
  },
});

test("an account deleted longer ago than the grace period has no profile left after the job runs", async () => {
  const player = await deletedPlayer({ daysAgo: 31 });

  await purgeDeletedAccounts();

  const profile = await profileOf(player.id);
  expect(profile).toEqual({
    email: expect.not.stringContaining(player.email.split("@")[0]),
    displayName: "Deleted player",
    passwordHash: null,
    avatarUrl: null,
    bio: null,
    location: null,
    dateOfBirth: null,
    socialProviderId: null,
  });
  // A placeholder on no CinCin domain: no one could ever receive mail sent to it
  expect(profile.email).not.toMatch(/cincin/i);
});

test("an account deleted within the grace period is untouched", async () => {
  const player = await deletedPlayer({ daysAgo: 29 });
  const before = await profileOf(player.id);

  await purgeDeletedAccounts();

  expect(await profileOf(player.id)).toEqual(before);
});

/** A finished game with these registered players, the first hosting. */
function playedGame(players) {
  return prisma.game.create({
    data: {
      hostId: players[0].id,
      bottleId: BOTTLE_ID,
      gameCode: newGameCode(),
      status: "COMPLETED",
      players: { create: players.map((p, i) => ({ userId: p.id, playerOrder: i, totalScore: 10 - i })) },
    },
  });
}

/**
 * A finished pass-the-phone game `host` hosted, with guests named `names` (each with one guess), and
 * the registered `players` beside the host.
 */
async function gameWithGuests(host, names, players = []) {
  const game = await prisma.game.create({
    data: {
      hostId: host.id,
      bottleId: BOTTLE_ID,
      gameCode: newGameCode(),
      status: "COMPLETED",
      multiplayerType: "PASS_THE_PHONE",
      players: { create: [host, ...players].map((p, i) => ({ userId: p.id, playerOrder: i, totalScore: 5 })) },
      guestPlayers: {
        create: names.map((displayName, i) => ({ displayName, playerOrder: players.length + 1 + i, totalScore: 7 - i })),
      },
      rounds: { create: { roundNumber: 1 } },
    },
    include: { guestPlayers: true, rounds: true },
  });
  for (const guest of game.guestPlayers) {
    await prisma.guestGuess.create({ data: { roundId: game.rounds[0].id, guestPlayerId: guest.id, guessText: "cherry", isCorrect: true, pointsAwarded: 3 } });
  }
  return game;
}

/** The guests of the game `gameId`, in the order they played: their names, scores and points guessed. */
async function guestsIn(gameId) {
  const guests = await prisma.guestPlayer.findMany({
    where: { gameId },
    orderBy: { playerOrder: "asc" },
    select: { displayName: true, totalScore: true, guesses: { select: { pointsAwarded: true } } },
  });
  return guests.map(({ guesses, ...guest }) => ({ ...guest, points: guesses.map((g) => g.pointsAwarded) }));
}

test("the guests in the games a deleted host hosted are named Guest 1, Guest 2 within each game, and keep their guesses and scores", async () => {
  const host = await deletedPlayer({ daysAgo: 31 });
  const first = await gameWithGuests(host, ["Sam Citizen", "Alex Smith"]);
  const second = await gameWithGuests(host, ["Jo Bloggs"]);

  await purgeDeletedAccounts();

  expect(await guestsIn(first.id)).toEqual([
    { displayName: "Guest 1", totalScore: 7, points: [3] },
    { displayName: "Guest 2", totalScore: 6, points: [3] },
  ]);
  expect(await guestsIn(second.id)).toEqual([{ displayName: "Guest 1", totalScore: 7, points: [3] }]);
});

test("the guests in another player's game keep their names, even when the deleted player played in it", async () => {
  const deleted = await deletedPlayer({ daysAgo: 31 });
  const theirs = await gameWithGuests(await createUser(), ["Kept Name"], [deleted]);

  await purgeDeletedAccounts();

  expect(await guestsIn(theirs.id)).toEqual([{ displayName: "Kept Name", totalScore: 7, points: [3] }]);
});

test("a host still within the grace period keeps their guests' names", async () => {
  const host = await deletedPlayer({ daysAgo: 29 });
  const game = await gameWithGuests(host, ["Sam Citizen"]);

  await purgeDeletedAccounts();

  expect(await guestsIn(game.id)).toEqual([{ displayName: "Sam Citizen", totalScore: 7, points: [3] }]);
});

/** Records of the player's own: what they did and what CinCin worked out or sent them. */
async function ownRecords(player) {
  const userId = player.id;
  const game = await playedGame([player]);
  const link = await prisma.affiliateLink.create({ data: { bottleId: BOTTLE_ID, partner: "Cellar Co", url: "https://shop.example/b" } });
  await prisma.notification.create({ data: { userId, type: "game_invite", title: "Invite", body: "Join" } });
  await prisma.pushToken.create({ data: { userId, token: `fcm-${userId}`, platform: "android" } });
  await prisma.passwordReset.create({ data: { userId, token: `reset-${userId}`, expiresAt: new Date(Date.now() + DAY) } });
  await prisma.palateCategory.create({ data: { userId, category: "oak", totalGuesses: 3, correctGuesses: 2 } });
  await prisma.palateSnapshot.create({ data: { userId, gameId: game.id, overallAccuracy: 66 } });
  await prisma.bottleScan.create({ data: { userId, bottleId: BOTTLE_ID, inputMethod: "CAMERA", rawImageUrl: "https://cdn.example/scan.jpg" } });
  await prisma.engagementSummary.create({
    data: { userId, type: "monthly_palate_wrapped", periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31"), data: { games: 1 } },
  });
  await prisma.offlineSyncQueue.create({ data: { userId, gamePayload: { localId: "l1" } } });
  await prisma.affiliateClick.create({ data: { userId, affiliateLinkId: link.id, bottleId: BOTTLE_ID, partner: "Cellar Co" } });
  await prisma.sponsoredBonus.create({ data: { userId, bottleId: BOTTLE_ID, gameId: game.id, points: 10 } });
}

/** How many records of each kind in ownRecords are left that are the player's. */
async function ownRecordsLeft(userId) {
  const where = { where: { userId } };
  return {
    notifications: await prisma.notification.count(where),
    pushTokens: await prisma.pushToken.count(where),
    passwordResets: await prisma.passwordReset.count(where),
    palateCategories: await prisma.palateCategory.count(where),
    palateSnapshots: await prisma.palateSnapshot.count(where),
    bottleScans: await prisma.bottleScan.count(where),
    engagementSummaries: await prisma.engagementSummary.count(where),
    offlineSyncs: await prisma.offlineSyncQueue.count(where),
    affiliateClicks: await prisma.affiliateClick.count(where),
    sponsoredBonuses: await prisma.sponsoredBonus.count(where),
  };
}

test("an account past the grace period has none of its own records left after the job runs", async () => {
  const player = await deletedPlayer({ daysAgo: 31 });
  await ownRecords(player);

  await purgeDeletedAccounts();

  expect(await ownRecordsLeft(player.id)).toEqual({
    notifications: 0,
    pushTokens: 0,
    passwordResets: 0,
    palateCategories: 0,
    palateSnapshots: 0,
    bottleScans: 0,
    engagementSummaries: 0,
    offlineSyncs: 0,
    affiliateClicks: 0,
    sponsoredBonuses: 0,
  });
});

test("an account past the grace period has no age-check, taste or billing details left after the job runs", async () => {
  const player = await deletedPlayer({ daysAgo: 31 });
  await prisma.user.update({
    where: { id: player.id },
    data: {
      ageVerifyRef: `mock_${player.id}`, // the development provider's reference, which nothing holds behind
      ageVerifyRegion: "AU",
      drinkPreferences: ["WINE", "SPIRITS"],
      subscriptionId: "sub_old",
      subscriptionPlan: "annual",
      subscriptionCurrentPeriodEnd: new Date("2026-06-01"),
      trialStartedAt: new Date("2025-06-01"),
      trialEndsAt: new Date("2025-06-08"),
    },
  });

  await purgeDeletedAccounts();

  expect(await prisma.user.findUnique({
    where: { id: player.id },
    select: {
      ageVerified: true, ageVerifiedAt: true, ageVerifyRef: true, ageVerifyRegion: true, drinkPreferences: true, subscriptionId: true,
      subscriptionPlan: true, subscriptionCurrentPeriodEnd: true, trialStartedAt: true, trialEndsAt: true,
    },
  })).toEqual({
    ageVerified: false,
    ageVerifiedAt: null,
    ageVerifyRef: null,
    ageVerifyRegion: null,
    drinkPreferences: [],
    subscriptionId: null,
    subscriptionPlan: null,
    subscriptionCurrentPeriodEnd: null,
    trialStartedAt: null,
    trialEndsAt: null,
  });
});

test("an account past the grace period keeps no consent, notification settings, email verification or subscriber standing after the job runs", async () => {
  const player = await deletedPlayer({ daysAgo: 31 });
  await prisma.user.update({
    where: { id: player.id },
    data: { b2bDataOptIn: true, notifPalateUpdates: true, notifWeeklyDigests: true, subscriptionTier: "PRO", subscriptionStatus: "canceled" },
  });

  await purgeDeletedAccounts();

  expect(await prisma.user.findUnique({
    where: { id: player.id },
    select: {
      b2bDataOptIn: true, emailVerified: true, emailVerifiedAt: true, notifGameInvites: true, notifCellarClubActivity: true,
      notifSeasonReminders: true, notifPalateUpdates: true, notifWeeklyDigests: true, notifEmail: true, notifPush: true,
      subscriptionTier: true, subscriptionStatus: true,
    },
  })).toEqual({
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
    subscriptionTier: "FREE",
    subscriptionStatus: null,
  });
});

test("an account past the grace period keeps the proof of what it consented to, but not where from", async () => {
  const player = await createUser();
  const token = await api.login(player.email);
  const { versions } = config.consent;
  const wording = "Send me news and offers by email.";
  expect((await api.post("/consents", { consents: [
    { type: "terms", version: versions.terms, granted: true },
    { type: "marketing_email", version: versions.marketing_email, granted: true, wording },
  ] }, { token, headers: { "user-agent": "CinCinTest/1.0" } })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });
  const before = await prisma.consentRecord.findMany({ where: { userId: player.id }, orderBy: { type: "asc" } });

  await purgeDeletedAccounts();

  const after = await prisma.consentRecord.findMany({ where: { userId: player.id }, orderBy: { type: "asc" } });
  expect(after).toEqual(before.map((record) => ({ ...record, ip: null, userAgent: null, wording: null })));
  expect(before.map((r) => r.userAgent)).toEqual(["CinCinTest/1.0", "CinCinTest/1.0"]); // there was something to erase
});

test("an account past the grace period keeps the proof it consented to the ID check, but not the region it was in", async () => {
  const player = await createUser({ ageVerified: false });
  const token = await api.login(player.email);
  expect((await api.post("/consents", {
    source: "age_check",
    consents: [{ type: "biometric_id_check", version: config.consent.versions.biometric_id_check, granted: true, region: "au" }],
  }, { token })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });
  const [before] = await prisma.consentRecord.findMany({ where: { userId: player.id } });
  expect(before.region).toBe("AU"); // there was something to erase

  await purgeDeletedAccounts();

  const [after] = await prisma.consentRecord.findMany({ where: { userId: player.id } });
  expect(after).toEqual({ ...before, ip: null, userAgent: null, wording: null, region: null });
});

test("an account past the grace period is sent no marketing, whatever it had opted in to", async () => {
  const player = await createUser();
  await prisma.user.update({ where: { id: player.id }, data: { notifMarketingEmail: true, notifMarketingPush: true } });
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await prisma.user.findUnique({ where: { id: player.id }, select: { notifMarketingEmail: true, notifMarketingPush: true } }))
    .toEqual({ notifMarketingEmail: false, notifMarketingPush: false });
});

test("a game the deleted player hosted still loads for the other player, showing a neutral placeholder", async () => {
  const deleted = await deletedPlayer({ daysAgo: 31 });
  const friend = await createUser({ name: "Sam Lee" });
  const game = await playedGame([deleted, friend]);

  await purgeDeletedAccounts();

  const res = await api.get(`/games/${game.id}/results`, { token: await api.login(friend.email) });
  expect(res.status).toBe(200);
  expect(res.body.leaderboard.map(({ displayName, avatarUrl }) => ({ displayName, avatarUrl }))).toEqual([
    { displayName: "Deleted player", avatarUrl: null },
    { displayName: "Sam Lee", avatarUrl: null },
  ]);
});

test("a club's ended season still shows its standings and awards, the deleted player under a neutral placeholder", async () => {
  const admin = await createUser({ name: "Sam Lee" });
  const adminToken = await api.login(admin.email);
  const player = await createUser({ name: "Jane Doe" });
  await prisma.user.update({ where: { id: player.id }, data: { avatarUrl: "https://cdn.example/jane.png" } });
  const { body: club } = await api.post("/clubs", { name: "Friday Pours", seasonType: "ROLLING" }, { token: adminToken });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);
  const game = await playedGame([player, admin]);
  await prisma.game.update({
    where: { id: game.id },
    data: { cellarClubId: club.id, clubApprovalStatus: "APPROVED", endedAt: new Date() },
  });
  const { body: detail } = await api.get(`/clubs/${club.id}`, { token: adminToken });
  expect((await api.post(`/clubs/${club.id}/seasons/${detail.activeSeason.id}/end`, undefined, { token: adminToken })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  const res = await api.get(`/clubs/${club.id}/seasons`, { token: adminToken });
  expect(res.status).toBe(200);
  const [ended] = res.body.filter((s) => s.status === "ENDED");
  expect(ended.finalStandings.map(({ displayName, totalScore }) => ({ displayName, totalScore }))).toEqual([
    { displayName: "Deleted player", totalScore: 10 },
    { displayName: "Sam Lee", totalScore: 9 },
  ]);
  expect(JSON.stringify(ended)).not.toMatch(/Jane Doe|jane\.png/);
});

/**
 * Jane Doe's season in a club Sam Lee runs, played through the API: she joins, hosts a game with
 * Sam, submits it, Sam approves it and ends the season (Jane winning), then removes her. Then she
 * deletes her account. What the club recorded about her, and what Sam was told, names her.
 */
async function janesSeason() {
  const admin = await createUser({ name: "Sam Lee" });
  const adminToken = await api.login(admin.email);
  const player = await createUser({ name: "Jane Doe" });
  const token = await api.login(player.email);
  const { body: club } = await api.post("/clubs", { name: "Friday Pours", seasonType: "ROLLING" }, { token: adminToken });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token })).status).toBe(200);
  const game = await playedGame([player, admin]);
  await prisma.game.update({ where: { id: game.id }, data: { endedAt: new Date() } });
  expect((await api.post(`/clubs/${club.id}/games/${game.id}/tag`, undefined, { token })).status).toBe(200);
  expect((await api.post(`/clubs/${club.id}/games/${game.id}/approve`, undefined, { token: adminToken })).status).toBe(200);
  const { body: detail } = await api.get(`/clubs/${club.id}`, { token: adminToken });
  expect((await api.post(`/clubs/${club.id}/seasons/${detail.activeSeason.id}/end`, undefined, { token: adminToken })).status).toBe(200);
  expect((await api.delete(`/clubs/${club.id}/members/${player.id}`, { token: adminToken })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });
  return { player, admin, adminToken, club };
}

/** The club's activity feed as its admin sees it: the entry of each type, in order. */
async function activityFeed(clubId, adminToken) {
  const res = await api.get(`/clubs/${clubId}/activity?limit=50`, { token: adminToken });
  expect(res.status).toBe(200);
  return res.body.activities;
}
const activityOf = (feed, type) => feed.filter((activity) => activity.type === type).map((activity) => activity.data);

test("the club activity feed shows the deleted player joining under a neutral placeholder", async () => {
  const { club, adminToken } = await janesSeason();

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "MEMBER_JOINED")).toEqual([{ displayName: "Deleted player" }]);
});

test("the club activity feed shows the game the deleted player submitted under a neutral placeholder", async () => {
  const { club, adminToken } = await janesSeason();

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "GAME_SUBMITTED")).toEqual([
    expect.objectContaining({ displayName: "Deleted player" }),
  ]);
});

test("the club activity feed shows the deleted player being removed under a neutral placeholder", async () => {
  const { club, adminToken, player } = await janesSeason();

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "MEMBER_REMOVED")).toEqual([
    { displayName: "Deleted player", targetUserId: player.id },
  ]);
});

test("the club activity feed shows the deleted player's leaderboard moves under a neutral placeholder", async () => {
  const { club, adminToken, player, admin } = await janesSeason();

  await purgeDeletedAccounts();

  const moves = activityOf(await activityFeed(club.id, adminToken), "LEADERBOARD_CHANGE");
  expect(moves.map(({ userId, displayName }) => ({ userId, displayName }))).toEqual(expect.arrayContaining([
    { userId: player.id, displayName: "Deleted player" },
    { userId: admin.id, displayName: "Sam Lee" },
  ]));
});

test("the club activity feed shows the game the deleted player hosted being approved under a neutral placeholder", async () => {
  const { club, adminToken } = await janesSeason();

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "GAME_APPROVED")).toEqual([
    expect.objectContaining({ hostName: "Deleted player" }),
  ]);
});

test("the club activity feed shows the deleted player winning the season under a neutral placeholder", async () => {
  const { club, adminToken } = await janesSeason();

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "SEASON_ENDED")).toEqual([
    expect.objectContaining({ winner: "Deleted player" }),
  ]);
});

/** A club Sam Lee runs, with Jane Doe in it: { admin, adminToken, player, club }. */
async function clubWithJane() {
  const admin = await createUser({ name: "Sam Lee" });
  const adminToken = await api.login(admin.email);
  const player = await createUser({ name: "Jane Doe" });
  const { body: club } = await api.post("/clubs", { name: "Friday Pours", seasonType: "ROLLING" }, { token: adminToken });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);
  return { admin, adminToken, player, club };
}

test("the club activity feed shows the deleted player leaving under a neutral placeholder", async () => {
  const { adminToken, player, club } = await clubWithJane();
  expect((await api.post(`/clubs/${club.id}/leave`, undefined, { token: await api.login(player.email) })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(activityOf(await activityFeed(club.id, adminToken), "MEMBER_LEFT")).toEqual([{ displayName: "Deleted player" }]);
});

test("when the deleted player was the admin who removed someone, the feed keeps the removed player's name", async () => {
  // Sam, who runs the club, removes Jane, then deletes his own account
  const { admin: sam, adminToken, player: jane, club } = await clubWithJane();
  expect((await api.delete(`/clubs/${club.id}/members/${jane.id}`, { token: adminToken })).status).toBe(200);
  const member = await createUser({ name: "Alex Kim" });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) })).status).toBe(200);
  await deleteAccountOf(sam, { daysAgo: 31 });

  await purgeDeletedAccounts();

  const res = await api.get(`/clubs/${club.id}/activity`, { token: await api.login(member.email) });
  expect(activityOf(res.body.activities, "MEMBER_REMOVED")).toEqual([{ displayName: "Jane Doe", targetUserId: jane.id }]);
});

/** The bodies of the notifications the player was sent, of the given type. */
async function notified(player, type) {
  const res = await api.get("/notifications?limit=100", { token: await api.login(player.email) });
  expect(res.status).toBe(200);
  return res.body.notifications.filter((n) => n.type === type).map((n) => n.body).sort();
}

test("the admin's notice that the deleted player joined their club names her with the placeholder, other members by name", async () => {
  const { admin, player, club } = await clubWithJane();
  const member = await createUser({ name: "Alex Kim" });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "club_member_joined")).toEqual(["Alex Kim joined Friday Pours", "Deleted player joined Friday Pours"]);
});

test("the admin's notice of the game the deleted player submitted names her with the placeholder", async () => {
  const { admin } = await janesSeason();

  await purgeDeletedAccounts();

  expect(await notified(admin, "club_game_submitted")).toEqual([
    "Deleted player submitted a Penfolds Bin 389 Cabernet Shiraz for Friday Pours",
  ]);
});

test("the club's notice that the deleted player won the season names her with the placeholder", async () => {
  const { admin } = await janesSeason();

  await purgeDeletedAccounts();

  expect(await notified(admin, "season_ended")).toEqual(["Deleted player wins with 10 points!"]);
});

test("a weekly standings notice that named the deleted player as leader names her with the placeholder", async () => {
  const { admin, player, club } = await clubWithJane();
  // As the weekly digest (cronScheduler) words it
  await prisma.notification.create({
    data: {
      userId: admin.id, type: "weekly_standings", title: "Friday Pours Weekly Update",
      body: "Jane Doe leads with 10 pts. You're #2 with 9 pts.", data: { clubId: club.id },
    },
  });
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "weekly_standings")).toEqual(["Deleted player leads with 10 pts. You're #2 with 9 pts."]);
});

test("a season won by the deleted player in a club she never joined (she played in its games) names her with the placeholder", async () => {
  const admin = await createUser({ name: "Sam Lee" });
  const adminToken = await api.login(admin.email);
  const player = await createUser({ name: "Jane Doe" });
  const { body: club } = await api.post("/clubs", { name: "Friday Pours", seasonType: "ROLLING" }, { token: adminToken });
  const game = await playedGame([player, admin]); // Jane scores more
  await prisma.game.update({ where: { id: game.id }, data: { endedAt: new Date() } });
  expect((await api.post(`/clubs/${club.id}/games/${game.id}/tag`, undefined, { token: adminToken })).status).toBe(200);
  expect((await api.post(`/clubs/${club.id}/games/${game.id}/approve`, undefined, { token: adminToken })).status).toBe(200);
  const { body: detail } = await api.get(`/clubs/${club.id}`, { token: adminToken });
  expect((await api.post(`/clubs/${club.id}/seasons/${detail.activeSeason.id}/end`, undefined, { token: adminToken })).status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "season_ended")).toEqual(["Deleted player wins with 10 points!"]);
});

test("a notice naming the deleted player by a name she used before renaming herself names her with the placeholder", async () => {
  const { admin, player } = await clubWithJane();
  const renamed = await api.patch("/users/me", { displayName: "J. Doe" }, { token: await api.login(player.email) });
  expect(renamed.status).toBe(200);
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "club_member_joined")).toEqual(["Deleted player joined Friday Pours"]);
});

test("notices naming other players stay as they were, even one with the deleted player's name in a club she had nothing to do with", async () => {
  const { admin, adminToken, player, club } = await clubWithJane();
  const join = async (name, inviteCode) => {
    const other = await createUser({ name });
    expect((await api.post("/clubs/join", { inviteCode }, { token: await api.login(other.email) })).status).toBe(200);
  };
  await join("Jane Doeson", club.inviteCode);
  await prisma.user.update({ where: { id: admin.id }, data: { subscriptionTier: "PRO" } }); // to run a second club
  const { body: otherClub } = await api.post("/clubs", { name: "Sunday Sips", seasonType: "ROLLING" }, { token: adminToken });
  await join("Jane Doe", otherClub.inviteCode); // someone else of the same name
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "club_member_joined")).toEqual([
    "Deleted player joined Friday Pours", "Jane Doe joined Sunday Sips", "Jane Doeson joined Friday Pours",
  ]);
});

test("a notice naming the deleted player by the name she renamed herself to names her with the placeholder", async () => {
  const { admin, player, club } = await clubWithJane();
  const renamed = await api.patch("/users/me", { displayName: "J. Doe" }, { token: await api.login(player.email) });
  expect(renamed.status).toBe(200);
  await prisma.notification.create({
    data: {
      userId: admin.id, type: "weekly_standings", title: "Friday Pours Weekly Update",
      body: "J. Doe leads with 10 pts. You're #2 with 9 pts.", data: { clubId: club.id },
    },
  });
  await deleteAccountOf(player, { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(await notified(admin, "weekly_standings")).toEqual(["Deleted player leads with 10 pts. You're #2 with 9 pts."]);
});

/** A player who paid through Stripe once (their subscription long since ended). */
async function formerSubscriber() {
  const player = await createUser({ name: "Jane Doe" });
  const stripeCustomerId = `cus_${player.id}`;
  await prisma.user.update({ where: { id: player.id }, data: { stripeCustomerId, subscriptionStatus: "canceled" } });
  return { ...player, stripeCustomerId };
}

test("the job deletes the player's Stripe customer", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });

  await purgeDeletedAccounts();

  expect(mockStripeApi.customers.del).toHaveBeenCalledWith(player.stripeCustomerId);
});

// The purge works through every deleted account in the shared database, other tests' too, so each
// test asks only about its own player's customer and applicant, and fails only those.

/** How many times Stripe was asked to delete this customer. */
const deletionsAskedOf = (customerId) => mockStripeApi.customers.del.mock.calls.filter(([id]) => id === customerId).length;

/** Stripe answers deleting this customer with `error`: the first `times` it is asked, or every time. */
function stripeRefusesToDelete(customerId, error, times = Infinity) {
  let refused = 0;
  mockStripeApi.customers.del.mockImplementation(async (id) => {
    if (id === customerId && refused < times) {
      refused += 1;
      throw error;
    }
    return { id, object: "customer", deleted: true };
  });
}

test("running the job again is harmless: nothing more is asked of Stripe, and the account stays erased", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  await purgeDeletedAccounts();
  const erased = await prisma.user.findUnique({ where: { id: player.id } });
  jest.clearAllMocks();

  await purgeDeletedAccounts();

  expect(mockStripeApi.customers.del).not.toHaveBeenCalledWith(player.stripeCustomerId);
  // Left alone: not even written again
  expect(await prisma.user.findUnique({ where: { id: player.id } })).toEqual(erased);
});

test("when Stripe fails, the account is still erased, and the next run deletes the customer", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  stripeRefusesToDelete(player.stripeCustomerId, StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" }), 1);
  await purgeDeletedAccounts();
  expect((await profileOf(player.id)).displayName).toBe("Deleted player");

  await purgeDeletedAccounts();

  expect(deletionsAskedOf(player.stripeCustomerId)).toBe(2);
});

test("each processor step's outcome is logged by the player's user ID, never their email", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  stripeRefusesToDelete(player.stripeCustomerId, StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" }), 1);
  const failedRun = captureConsole();
  await purgeDeletedAccounts().finally(failedRun.restore);
  const retriedRun = captureConsole();
  await purgeDeletedAccounts().finally(retriedRun.restore);

  expect(failedRun.output()).toMatch(new RegExp(`Stripe customer not deleted for user ${player.id}, retrying next run`));
  expect(retriedRun.output()).toMatch(new RegExp(`Stripe customer deleted for user ${player.id}`));
  expect(failedRun.output() + retriedRun.output()).not.toContain(player.email);
});

test("an account that never paid through Stripe isn't sent to Stripe", async () => {
  await deletedPlayer({ daysAgo: 31 });

  await purgeDeletedAccounts();

  // Every customer Stripe was asked to delete was one: none for a player without
  expect(mockStripeApi.customers.del.mock.calls.filter(([id]) => !id)).toEqual([]);
});

test("a customer Stripe no longer has (deleted by hand in its dashboard) counts as deleted, and isn't asked for again", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  stripeRefusesToDelete(player.stripeCustomerId, StripeErrors.StripeError.generate({
    type: "invalid_request_error", code: "resource_missing", message: `No such customer: '${player.stripeCustomerId}'`,
  }));
  await purgeDeletedAccounts();

  await purgeDeletedAccounts();

  expect(deletionsAskedOf(player.stripeCustomerId)).toBe(1);
});

describe("with Onfido checking ages", () => {
  const ONFIDO = "https://onfido.test/v3.6";
  const realFetch = global.fetch;
  const saved = { provider: config.ageVerifyProvider, base: process.env.AGE_VERIFY_API_BASE, key: process.env.AGE_VERIFY_API_KEY };
  // Onfido's API, mocked: answers what each test says. Every other request (to the API under test) is real.
  const onfido = jest.fn();
  const onfidoCalls = () => onfido.mock.calls.map(([url, { method }]) => `${method} ${url}`);
  // Only this test's applicant: the purge also reaches other tests' deleted accounts
  const onfidoCallsFor = (ref) => onfidoCalls().filter((call) => call.endsWith(`/applicants/${ref}`));
  /** Onfido answers requests about this applicant with `response()`: the first `times`, or every one. */
  function onfidoAnswers(ref, response, times = Infinity) {
    let answered = 0;
    onfido.mockImplementation(async (url) => {
      if (url.endsWith(`/applicants/${ref}`) && answered < times) {
        answered += 1;
        return response();
      }
      return new Response(null, { status: 204 });
    });
  }

  beforeAll(() => {
    config.ageVerifyProvider = "onfido";
    process.env.AGE_VERIFY_API_BASE = ONFIDO;
    process.env.AGE_VERIFY_API_KEY = "onfido-test-key";
    global.fetch = (url, options) => (String(url).startsWith(ONFIDO) ? onfido(String(url), options) : realFetch(url, options));
  });
  afterAll(() => {
    config.ageVerifyProvider = saved.provider;
    process.env.AGE_VERIFY_API_BASE = saved.base;
    process.env.AGE_VERIFY_API_KEY = saved.key;
    global.fetch = realFetch;
  });
  beforeEach(() => onfido.mockImplementation(async () => new Response(null, { status: 204 })));

  /** A player whose age Onfido checked: the applicant Onfido keeps for them. */
  async function ageChecked() {
    const player = await createUser({ name: "Jane Doe" });
    const ageVerifyRef = `applicant-${player.id}`;
    await prisma.user.update({ where: { id: player.id }, data: { ageVerifyRef } });
    return { ...player, ageVerifyRef };
  }

  test("the job deletes the player's Onfido applicant", async () => {
    const player = await deleteAccountOf(await ageChecked(), { daysAgo: 31 });

    await purgeDeletedAccounts();

    expect(onfidoCallsFor(player.ageVerifyRef)).toEqual([`DELETE ${ONFIDO}/applicants/${player.ageVerifyRef}`]);
  });

  test("an account whose age Onfido never checked isn't sent to Onfido", async () => {
    await deletedPlayer({ daysAgo: 31 });

    await purgeDeletedAccounts();

    // Every applicant Onfido was asked to delete was one: none for a player without
    expect(onfidoCalls().filter((call) => /\/applicants\/(null|undefined)?$/.test(call))).toEqual([]);
  });

  test("when Onfido fails, the account is still erased, the next run deletes the applicant, and later runs leave it be", async () => {
    const player = await deleteAccountOf(await ageChecked(), { daysAgo: 31 });
    onfidoAnswers(player.ageVerifyRef, () => new Response('{"error":{"type":"internal_server_error"}}', { status: 500 }), 1);
    await purgeDeletedAccounts();
    expect((await profileOf(player.id)).displayName).toBe("Deleted player");

    await purgeDeletedAccounts();
    await purgeDeletedAccounts();

    const deleteApplicant = `DELETE ${ONFIDO}/applicants/${player.ageVerifyRef}`;
    expect(onfidoCallsFor(player.ageVerifyRef)).toEqual([deleteApplicant, deleteApplicant]);
  });

  test("an applicant Onfido no longer has counts as deleted, and isn't asked for again", async () => {
    const player = await deleteAccountOf(await ageChecked(), { daysAgo: 31 });
    onfidoAnswers(player.ageVerifyRef, () => new Response('{"error":{"type":"resource_not_found"}}', { status: 404 }));
    await purgeDeletedAccounts();

    await purgeDeletedAccounts();

    expect(onfidoCallsFor(player.ageVerifyRef)).toHaveLength(1);
  });
});
