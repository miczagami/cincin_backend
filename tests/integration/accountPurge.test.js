/**
 * The purge job (#39): once a deleted account is past the grace period (ACCOUNT_DELETION_GRACE_DAYS,
 * 30 by default), its personal data is erased and the processors that hold some are told, as far as
 * their APIs allow. What other players' records need stays, under a neutral placeholder.
 */
const { startServer, client, createUser, newGameCode, prisma } = require("./helpers");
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
  });
});

test("an account past the grace period has no age-check, taste or billing details left after the job runs", async () => {
  const player = await deletedPlayer({ daysAgo: 31 });
  await prisma.user.update({
    where: { id: player.id },
    data: {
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
      ageVerified: true, ageVerifiedAt: true, ageVerifyRegion: true, drinkPreferences: true, subscriptionId: true,
      subscriptionPlan: true, subscriptionCurrentPeriodEnd: true, trialStartedAt: true, trialEndsAt: true,
    },
  })).toEqual({
    ageVerified: false,
    ageVerifiedAt: null,
    ageVerifyRegion: null,
    drinkPreferences: [],
    subscriptionId: null,
    subscriptionPlan: null,
    subscriptionCurrentPeriodEnd: null,
    trialStartedAt: null,
    trialEndsAt: null,
  });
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
