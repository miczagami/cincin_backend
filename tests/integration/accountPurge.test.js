/**
 * The purge job (#39): once a deleted account is past the grace period (ACCOUNT_DELETION_GRACE_DAYS,
 * 30 by default), its personal data is erased and the processors that hold some are told, as far as
 * their APIs allow. What other players' records need stays, under a neutral placeholder.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinAccountPurge";

const mockStripeApi = {
  customers: { del: jest.fn() },
};
jest.mock("stripe", () => {
  const Actual = jest.requireActual("stripe");
  // The real SDK (errors), with the calls that reach Stripe's servers mocked
  function Stripe(...args) {
    return Object.assign(new Actual(...args), mockStripeApi);
  }
  Stripe.errors = Actual.errors;
  return Stripe;
});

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

test("running the job again is harmless: nothing more is asked of Stripe, and the account stays erased", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  await purgeDeletedAccounts();
  const erased = await prisma.user.findUnique({ where: { id: player.id } });
  jest.clearAllMocks();

  await purgeDeletedAccounts();

  expect(mockStripeApi.customers.del).not.toHaveBeenCalled();
  // Left alone: not even written again
  expect(await prisma.user.findUnique({ where: { id: player.id } })).toEqual(erased);
});

test("when Stripe fails, the account is still erased, and the next run deletes the customer", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  mockStripeApi.customers.del.mockRejectedValueOnce(
    StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" })
  );
  await purgeDeletedAccounts();
  expect((await profileOf(player.id)).displayName).toBe("Deleted player");

  await purgeDeletedAccounts();

  expect(mockStripeApi.customers.del.mock.calls).toEqual([[player.stripeCustomerId], [player.stripeCustomerId]]);
});

test("each processor step's outcome is logged by the player's user ID, never their email", async () => {
  const player = await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  mockStripeApi.customers.del.mockRejectedValueOnce(
    StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" })
  );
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

  expect(mockStripeApi.customers.del).not.toHaveBeenCalled();
});

test("a customer Stripe no longer has (deleted by hand in its dashboard) counts as deleted, and isn't asked for again", async () => {
  await deleteAccountOf(await formerSubscriber(), { daysAgo: 31 });
  mockStripeApi.customers.del.mockRejectedValue(StripeErrors.StripeError.generate({
    type: "invalid_request_error", code: "resource_missing", message: "No such customer: 'cus_gone'",
  }));
  await purgeDeletedAccounts();

  await purgeDeletedAccounts();

  expect(mockStripeApi.customers.del).toHaveBeenCalledTimes(1);
});

describe("with Onfido checking ages", () => {
  const ONFIDO = "https://onfido.test/v3.6";
  const realFetch = global.fetch;
  const saved = { provider: config.ageVerifyProvider, base: process.env.AGE_VERIFY_API_BASE, key: process.env.AGE_VERIFY_API_KEY };
  // Onfido's API, mocked: answers what each test says. Every other request (to the API under test) is real.
  const onfido = jest.fn();
  const onfidoCalls = () => onfido.mock.calls.map(([url, { method }]) => `${method} ${url}`);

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

    expect(onfidoCalls()).toEqual([`DELETE ${ONFIDO}/applicants/${player.ageVerifyRef}`]);
  });

  test("an account whose age Onfido never checked isn't sent to Onfido", async () => {
    await deletedPlayer({ daysAgo: 31 });

    await purgeDeletedAccounts();

    expect(onfido).not.toHaveBeenCalled();
  });

  test("when Onfido fails, the account is still erased, the next run deletes the applicant, and later runs leave it be", async () => {
    const player = await deleteAccountOf(await ageChecked(), { daysAgo: 31 });
    onfido.mockImplementationOnce(async () => new Response('{"error":{"type":"internal_server_error"}}', { status: 500 }));
    await purgeDeletedAccounts();
    expect((await profileOf(player.id)).displayName).toBe("Deleted player");

    await purgeDeletedAccounts();
    await purgeDeletedAccounts();

    const deleteApplicant = `DELETE ${ONFIDO}/applicants/${player.ageVerifyRef}`;
    expect(onfidoCalls()).toEqual([deleteApplicant, deleteApplicant]);
  });

  test("an applicant Onfido no longer has counts as deleted, and isn't asked for again", async () => {
    await deleteAccountOf(await ageChecked(), { daysAgo: 31 });
    onfido.mockImplementation(async () => new Response('{"error":{"type":"resource_not_found"}}', { status: 404 }));
    await purgeDeletedAccounts();

    await purgeDeletedAccounts();

    expect(onfido).toHaveBeenCalledTimes(1);
  });
});
