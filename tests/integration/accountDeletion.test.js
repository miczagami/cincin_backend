/**
 * Deleting an account (DELETE /api/users/me) against the real database, with Stripe's API mocked at
 * the SDK: a deleted account is never billed again, and a Stripe failure leaves it undeleted.
 * Webhooks are signed with the real SDK, so the route checks them as it would in production.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinAccountDeletion";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_cincinAccountDeletion";

const mockStripeApi = {
  subscriptions: { cancel: jest.fn(), retrieve: jest.fn() },
};
jest.mock("stripe", () => require("./helpers").stripeWithMockedCalls(mockStripeApi));

const { errors: StripeErrors, webhooks } = jest.requireActual("stripe");
const config = require("../../src/config");
const {
  startServer, client, createUser, prisma, faultWrites, clearWriteFault, holdWrites, faultedWriteStarted, writeWaitingForRow,
} = require("./helpers");
const { captureConsole } = require("../captureConsole");
const cellarClubService = require("../../src/services/cellarClubService");

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());
beforeEach(() => jest.clearAllMocks());
afterEach(() => clearWriteFault());

/** A player paying for Pro through Stripe. */
async function subscriber(status = "active") {
  const player = await createUser({ tier: "PRO" });
  const stripe = { subscriptionId: `sub_${player.id}`, stripeCustomerId: `cus_${player.id}` };
  await prisma.user.update({
    where: { id: player.id },
    data: { ...stripe, subscriptionStatus: status, subscriptionPlan: "monthly" },
  });
  return { ...player, ...stripe };
}

test.each([["active"], ["trialing"]])("deleting an account whose subscription is %s cancels it in Stripe straight away", async (status) => {
  const player = await subscriber(status);
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).toHaveBeenCalledWith(player.subscriptionId);
});

test("deleting an account with no subscription doesn't call Stripe", async () => {
  const player = await createUser();
  const token = await api.login(player.email);

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).not.toHaveBeenCalled();
});

test("deleting an account whose subscription Stripe already canceled doesn't call Stripe", async () => {
  const player = await subscriber("canceled");
  const token = await api.login(player.email);

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).not.toHaveBeenCalled();
});

test("when Stripe can't cancel the subscription, the account isn't deleted and the player is told it failed", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  const down = StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" });
  mockStripeApi.subscriptions.cancel.mockRejectedValue(down);
  mockStripeApi.subscriptions.retrieve.mockRejectedValue(down);

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(502);
  expect((await api.get("/users/me", { token })).status).toBe(200);
});

test("a subscription Stripe no longer has counts as canceled, so the account is still deleted", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  const missing = StripeErrors.StripeError.generate({
    type: "invalid_request_error", code: "resource_missing", message: `No such subscription: '${player.subscriptionId}'`,
  });
  mockStripeApi.subscriptions.cancel.mockRejectedValue(missing);
  mockStripeApi.subscriptions.retrieve.mockRejectedValue(missing);

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  expect((await prisma.user.findUnique({ where: { id: player.id } })).subscriptionStatus).toBe("canceled");
});

test("a subscription Stripe has already canceled (our record lagging behind) doesn't stop the account being deleted", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  // Stripe refuses to cancel what has already ended; its subscription says so
  mockStripeApi.subscriptions.cancel.mockRejectedValue(StripeErrors.StripeError.generate({
    type: "invalid_request_error", message: "This subscription has already been canceled.",
  }));
  mockStripeApi.subscriptions.retrieve.mockResolvedValue({ id: player.subscriptionId, object: "subscription", status: "canceled" });

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(200);
  expect((await prisma.user.findUnique({ where: { id: player.id } })).subscriptionStatus).toBe("canceled");
});

test("when Stripe refuses to cancel a subscription that is still live, the account isn't deleted", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockRejectedValue(StripeErrors.StripeError.generate({
    type: "invalid_request_error", message: "Something about this request is wrong.",
  }));
  mockStripeApi.subscriptions.retrieve.mockResolvedValue({ id: player.subscriptionId, object: "subscription", status: "active" });

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(502);
  expect((await api.get("/users/me", { token })).status).toBe(200);
});

test("a deletion retried after the database failed doesn't cancel the subscription in Stripe again", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  // Stripe cancels, then marking the account deleted fails once
  await faultWrites({ op: "UPDATE", table: "users", where: `NEW."deletedAt" IS NOT NULL`, times: 1 });
  expect((await api.delete("/users/me", { token })).status).toBe(500);

  const retried = await api.delete("/users/me", { token });

  expect(retried.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).toHaveBeenCalledTimes(1);
});

/** Run `fn` as in development, with no Stripe key: subscriptions are stand-ins, kept only here. */
async function withoutStripe(fn) {
  const { secretKey } = config.stripe;
  config.stripe.secretKey = null;
  jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    config.stripe.secretKey = secretKey;
    console.warn.mockRestore();
  }
}

test("without Stripe (development), deleting an account ends its stand-in subscription, as cancelling one does", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);

  const res = await withoutStripe(() => api.delete("/users/me", { token }));

  expect(res.status).toBe(200);
  expect(await prisma.user.findUnique({
    where: { id: player.id },
    select: { subscriptionTier: true, subscriptionStatus: true, subscriptionId: true },
  })).toEqual({ subscriptionTier: "FREE", subscriptionStatus: "canceled", subscriptionId: null });
});

test("without Stripe (development), deleting an account leaves every club rather than downgrading the player, and sends no downgrade notice", async () => {
  const player = await subscriber();
  const { clubIds } = await clubsJoinedBy(player, 2);
  const token = await api.login(player.email);

  const res = await withoutStripe(() => api.delete("/users/me", { token }));

  expect(res.status).toBe(200);
  expect(await clubsLeftBy(player)).toEqual(expect.arrayContaining(clubIds));
  expect(await prisma.notification.count({ where: { userId: player.id, type: "club_membership_reduced" } })).toBe(0);
});

/** Stripe sends the API a signed webhook event of `type` about `object`. */
function stripeSends(type, object) {
  const payload = JSON.stringify({ id: `evt_${type}`, object: "event", type, data: { object } });
  return fetch(`${server.url}/api/subscription/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET }),
    },
    body: payload,
  });
}

/** The player deletes their account, Stripe cancelling the subscription as asked. */
async function deleteAccountOf(player) {
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  expect((await api.delete("/users/me", { token: await api.login(player.email) })).status).toBe(200);
}

test("Stripe's later customer.subscription.deleted webhook for the deleted account is accepted", async () => {
  const player = await subscriber();
  await deleteAccountOf(player);

  const res = await stripeSends("customer.subscription.deleted", {
    id: player.subscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "canceled",
  });

  expect(res.status).toBe(200);
});

/** The clubs the player left as leaving does (with a "left" entry in the feed), not as a downgrade drops them. */
async function clubsLeftBy(player) {
  const left = await prisma.clubActivity.findMany({ where: { actorId: player.id, type: "MEMBER_LEFT" }, select: { clubId: true } });
  const active = await prisma.cellarMember.count({ where: { userId: player.id, leftAt: null } });
  expect(active).toBe(0);
  return left.map(({ clubId }) => clubId);
}

/** Clubs the player (a Pro subscriber, so allowed several) joined, run by another player: { clubIds, adminToken }. */
async function clubsJoinedBy(player, count) {
  const adminToken = await api.login((await createUser({ tier: "PRO" })).email);
  const token = await api.login(player.email);
  const clubIds = [];
  for (let i = 0; i < count; i += 1) {
    const { body: club } = await api.post("/clubs", { name: `Club ${i}`, seasonType: "ROLLING" }, { token: adminToken });
    expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token })).status).toBe(200);
    clubIds.push(club.id);
  }
  return { clubIds, adminToken };
}

test("the subscription ending for a deleted account sends no downgrade notice: the player left their clubs on deleting it", async () => {
  const player = await subscriber();
  const { clubIds } = await clubsJoinedBy(player, 2);
  await deleteAccountOf(player);

  const res = await stripeSends("customer.subscription.deleted", {
    id: player.subscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "canceled",
  });

  expect(res.status).toBe(200);
  expect(await clubsLeftBy(player)).toEqual(expect.arrayContaining(clubIds));
  expect(await prisma.notification.count({ where: { userId: player.id, type: "club_membership_reduced" } })).toBe(0);
});

test("a deleted player still running a club is sent nothing, in the app or by email, when its season ends", async () => {
  // Deleting an account now hands over or archives the clubs it ran; one deleted before that
  // (2026-12-03) still runs its clubs, still in them
  const player = await subscriber();
  const token = await api.login(player.email);
  const { body: club } = await api.post("/clubs", { name: "Her club", seasonType: "ROLLING" }, { token });
  await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date() } });

  // As the scheduled job ends a season: in the admin's name
  const run = captureConsole();
  await cellarClubService.endSeason(club.id, club.seasons[0].id, player.id).finally(run.restore);

  expect(await prisma.notification.count({ where: { userId: player.id } })).toBe(0);
  // season_ended is one of the types also emailed: no send was even tried
  expect(run.output()).not.toMatch(new RegExp(`\\[Email[^\\]]*\\].*user ${player.id}`));
});

/** A player who opened Stripe Checkout (valid for a day) and then deleted their account. */
async function deletedMidCheckout() {
  const player = await createUser();
  const stripe = { stripeCustomerId: `cus_${player.id}`, newSubscriptionId: `sub_new_${player.id}` };
  await prisma.user.update({ where: { id: player.id }, data: { stripeCustomerId: stripe.stripeCustomerId } });
  expect((await api.delete("/users/me", { token: await api.login(player.email) })).status).toBe(200);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: stripe.newSubscriptionId, status: "canceled" });
  return { ...player, ...stripe };
}

const proDetailsOf = (id) => prisma.user.findUnique({
  where: { id }, select: { subscriptionTier: true, subscriptionId: true },
});

test("a checkout the player completes after deleting their account is canceled in Stripe at once, not taken up", async () => {
  const player = await deletedMidCheckout();

  const res = await stripeSends("checkout.session.completed", {
    id: "cs_test_late", object: "checkout.session", customer: player.stripeCustomerId,
    subscription: player.newSubscriptionId, metadata: { userId: player.id, plan: "monthly" },
  });

  expect(res.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).toHaveBeenCalledWith(player.newSubscriptionId);
  expect(await proDetailsOf(player.id)).toEqual({ subscriptionTier: "FREE", subscriptionId: null });
});

test("a subscription Stripe starts for a deleted account is canceled at once, and doesn't make the account Pro", async () => {
  const player = await deletedMidCheckout();

  const res = await stripeSends("customer.subscription.created", {
    id: player.newSubscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "active",
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 3600, metadata: {},
  });

  expect(res.status).toBe(200);
  expect(mockStripeApi.subscriptions.cancel).toHaveBeenCalledWith(player.newSubscriptionId);
  expect(await proDetailsOf(player.id)).toEqual({ subscriptionTier: "FREE", subscriptionId: null });
});

// ─── Leaving clubs at deletion (owner decision, 2026-12-03) ───

test("deleting an account takes the player out of every club they were in, as leaving it would", async () => {
  const player = await subscriber();
  const { clubIds, adminToken } = await clubsJoinedBy(player, 2);

  await deleteAccountOf(player);

  for (const clubId of clubIds) {
    const membership = await prisma.cellarMember.findUnique({ where: { clubId_userId: { clubId, userId: player.id } } });
    expect(membership.leftAt).toEqual(expect.any(Date));
    const { body: club } = await api.get(`/clubs/${clubId}`, { token: adminToken });
    expect(club.members.map(({ userId }) => userId)).not.toContain(player.id);
    // The feed says she left, as it does when a player leaves; the purge later hides her name there
    expect(await prisma.clubActivity.count({ where: { clubId, type: "MEMBER_LEFT", actorId: player.id } })).toBe(1);
    // A club she was only a member of keeps its admin, and stays open
    expect(club.isAdmin).toBe(true);
    expect(club.archivedAt).toBeNull();
  }
});

/** A club the player runs, which each of `joiners` joined on the date given: the club as created. */
async function clubRunBy(player, joiners = []) {
  const { body: club } = await api.post("/clubs", { name: "Her club", seasonType: "ROLLING" }, { token: await api.login(player.email) });
  for (const { member, joinedAt } of joiners) {
    expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) })).status).toBe(200);
    await prisma.cellarMember.update({ where: { clubId_userId: { clubId: club.id, userId: member.id } }, data: { joinedAt } });
  }
  return club;
}

const membershipOf = (clubId, userId) => prisma.cellarMember.findUnique({
  where: { clubId_userId: { clubId, userId } }, select: { role: true, leftAt: true },
});

test("a club the deleted player runs passes to its longest-standing member, and she leaves it", async () => {
  const player = await subscriber();
  const [sam, alex, kim] = [await createUser(), await createUser(), await createUser()];
  const club = await clubRunBy(player, [
    { member: kim, joinedAt: new Date("2025-01-01") }, // the first to join, but she has left since
    { member: sam, joinedAt: new Date("2026-03-01") },
    { member: alex, joinedAt: new Date("2025-06-01") }, // joined after Kim, before Sam
  ]);
  expect((await api.post(`/clubs/${club.id}/leave`, {}, { token: await api.login(kim.email) })).status).toBe(200);

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(alex.id);
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  const { body: asAlex } = await api.get(`/clubs/${club.id}`, { token: await api.login(alex.email) });
  expect(asAlex.isAdmin).toBe(true);
  expect(asAlex.members.map(({ userId }) => userId)).not.toContain(player.id);
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "MEMBER_LEFT", actorId: player.id } })).toBe(1);
  // Alex is told she now runs it (#50); Sam, still a plain member, is told nothing
  const handedOver = (member) => prisma.notification.findMany({
    where: { userId: member.id, type: "club_handed_to_you" }, select: { title: true, data: true },
  });
  expect(await handedOver(alex)).toEqual([
    { title: "You now run Her club", data: expect.objectContaining({ clubId: club.id, appPath: `/clubs/${club.id}` }) },
  ]);
  expect(await handedOver(sam)).toEqual([]);
});

test("a club the deleted player runs alone is archived without telling anyone it passed to them", async () => {
  const player = await subscriber();
  const club = await clubRunBy(player);

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toEqual(expect.any(Date));
  expect(await prisma.notification.count({ where: { type: "club_handed_to_you", data: { path: ["clubId"], equals: club.id } } })).toBe(0);
});

test("a club the deleted player still runs though a downgrade took her out of it is handed over too", async () => {
  const player = await subscriber();
  const sam = await createUser();
  const club = await clubRunBy(player, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  // As a downgrade to Free ends every membership but the oldest, whatever role it has
  await prisma.cellarMember.update({ where: { clubId_userId: { clubId: club.id, userId: player.id } }, data: { leftAt: new Date() } });

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(sam.id);
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
});

/** Mark the account deleted as deleting one did before 2026-12-03: its memberships untouched (as the purge leaves them too). */
const deletedBeforeHandOvers = (member) => prisma.user.update({ where: { id: member.id }, data: { deletedAt: new Date("2026-11-15") } });

test("a deleted admin's club skips a member whose account is deleted, and goes to the longest-standing one who can still run it", async () => {
  const player = await subscriber();
  const [ghost, sam] = [await createUser(), await createUser()];
  const club = await clubRunBy(player, [
    { member: ghost, joinedAt: new Date("2025-01-01") }, { member: sam, joinedAt: new Date("2026-03-01") },
  ]);
  await deletedBeforeHandOvers(ghost);

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(sam.id);
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, ghost.id)).toEqual({ role: "MEMBER", leftAt: null });
  expect((await api.post(`/clubs/${club.id}/archive`, {}, { token: await api.login(sam.email) })).status).toBe(200);
});

test("a deleted admin's club with only deleted accounts left in it is archived", async () => {
  const player = await subscriber();
  const ghost = await createUser();
  const club = await clubRunBy(player, [{ member: ghost, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(ghost);

  await deleteAccountOf(player);

  expect(await prisma.cellarClub.findUnique({ where: { id: club.id }, select: { adminId: true, archivedAt: true } }))
    .toEqual({ adminId: player.id, archivedAt: expect.any(Date) });
  expect((await membershipOf(club.id, ghost.id)).role).toBe("MEMBER");
});

test("between members who joined the club at the same moment, the deleted admin's club goes to the same one every time", async () => {
  const player = await subscriber();
  const [sam, alex] = [await createUser(), await createUser()];
  const sameMoment = new Date("2025-06-01");
  const club = await clubRunBy(player, [{ member: sam, joinedAt: sameMoment }, { member: alex, joinedAt: sameMoment }]);
  const [first] = await prisma.cellarMember.findMany({
    where: { clubId: club.id, userId: { in: [sam.id, alex.id] } }, orderBy: { id: "asc" }, take: 1,
  });

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(first.userId);
});

test("a club the deleted player runs alone is archived, as archiving it does, and she leaves it", async () => {
  const player = await subscriber();
  const former = await createUser();
  const club = await clubRunBy(player, [{ member: former, joinedAt: new Date("2025-01-01") }]);
  expect((await api.post(`/clubs/${club.id}/leave`, {}, { token: await api.login(former.email) })).status).toBe(200);

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toEqual(expect.any(Date));
  expect(await prisma.season.findMany({ where: { clubId: club.id }, select: { status: true } })).toEqual([{ status: "ARCHIVED" }]);
  expect(await prisma.clubActivity.findMany({
    where: { clubId: club.id, type: "SEASON_ENDED" }, select: { actorId: true, data: true },
  })).toEqual([{ actorId: player.id, data: { reason: "club_archived" } }]);
  expect((await membershipOf(club.id, player.id)).leftAt).toEqual(expect.any(Date));
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "MEMBER_LEFT", actorId: player.id } })).toBe(1);
  // Nobody is handed a club that is gone
  expect((await membershipOf(club.id, former.id)).role).toBe("MEMBER");
});

/** The database refuses, once, to make the player a plain member of a club she ran: as she hands it over. */
const steppingDownFailsOnceFor = (player) => faultWrites({
  op: "UPDATE", table: "cellar_members",
  where: `NEW."userId" = '${player.id}' AND OLD.role = 'ADMIN' AND NEW.role = 'MEMBER'`, times: 1,
});

test("when handing her club over fails, neither the club nor the account changes, and a retry hands it over", async () => {
  const player = await subscriber();
  const [sam, alex] = [await createUser(), await createUser()];
  const club = await clubRunBy(player, [
    { member: sam, joinedAt: new Date("2025-01-01") }, { member: alex, joinedAt: new Date("2025-06-01") },
  ]);
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  await steppingDownFailsOnceFor(player);
  expect((await api.delete("/users/me", { token })).status).toBe(500);
  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(player.id);
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: null });

  expect((await api.delete("/users/me", { token })).status).toBe(200);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(sam.id);
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect((await membershipOf(club.id, player.id)).leftAt).toEqual(expect.any(Date));
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "MEMBER_LEFT", actorId: player.id } })).toBe(1);
});

test("when stepping down from the club she runs alone fails, it isn't archived, and a retry archives it once", async () => {
  const player = await subscriber();
  const club = await clubRunBy(player);
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  await steppingDownFailsOnceFor(player);
  expect((await api.delete("/users/me", { token })).status).toBe(500);
  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toBeNull();
  expect(await prisma.season.findMany({ where: { clubId: club.id }, select: { status: true } })).toEqual([{ status: "ACTIVE" }]);

  expect((await api.delete("/users/me", { token })).status).toBe(200);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toEqual(expect.any(Date));
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "SEASON_ENDED" } })).toBe(1);
  expect((await membershipOf(club.id, player.id)).leftAt).toEqual(expect.any(Date));
});

// ─── Members leaving while the club is handed over ───

/** A club the player runs with Sam (its longest-standing member) and Alex in it: { club, sam, alex }. */
async function clubWithSamAndAlex(player) {
  const [sam, alex] = [await createUser(), await createUser()];
  const club = await clubRunBy(player, [
    { member: sam, joinedAt: new Date("2025-01-01") }, { member: alex, joinedAt: new Date("2025-06-01") },
  ]);
  return { club, sam, alex };
}

test("a member who leaves just after being chosen to run the deleted admin's club is passed over for the next", async () => {
  const player = await subscriber();
  const { club, sam, alex } = await clubWithSamAndAlex(player);
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  // The deletion has chosen Sam, and waits before making him admin, while he leaves the club
  const release = await holdWrites({ op: "UPDATE", table: "cellar_clubs", where: `NEW."adminId" = '${sam.id}'` });
  const deleting = api.delete("/users/me", { token });
  await faultedWriteStarted();
  expect((await api.post(`/clubs/${club.id}/leave`, {}, { token: await api.login(sam.email) })).status).toBe(200);
  await release();

  expect((await deleting).status).toBe(200);
  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(alex.id);
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
});

test("a member deleting their account just as the deleted admin's club passes to them hands it on in turn", async () => {
  const player = await subscriber();
  const { club, sam, alex } = await clubWithSamAndAlex(player);
  const token = await api.login(player.email);
  const samsToken = await api.login(sam.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  // Sam has been made admin, not yet for everyone to see, when his own deletion takes him out of the club
  const release = await holdWrites({
    op: "UPDATE", table: "cellar_members",
    where: `NEW."userId" = '${player.id}' AND OLD.role = 'ADMIN' AND NEW.role = 'MEMBER'`,
  });
  const deleting = api.delete("/users/me", { token });
  await faultedWriteStarted();
  const samDeleting = api.delete("/users/me", { token: samsToken });
  await writeWaitingForRow();
  await release();

  expect((await deleting).status).toBe(200);
  expect((await samDeleting).status).toBe(200);
  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(alex.id);
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
});

test("a club the deleted player had already archived stays as she archived it, and she leaves it", async () => {
  const player = await subscriber();
  const sam = await createUser();
  const club = await clubRunBy(player, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  expect((await api.post(`/clubs/${club.id}/archive`, {}, { token: await api.login(player.email) })).status).toBe(200);
  const { archivedAt } = await prisma.cellarClub.findUnique({ where: { id: club.id } });

  await deleteAccountOf(player);

  expect(await prisma.cellarClub.findUnique({ where: { id: club.id }, select: { archivedAt: true, adminId: true } }))
    .toEqual({ archivedAt, adminId: player.id });
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "SEASON_ENDED" } })).toBe(1);
  expect((await membershipOf(club.id, player.id)).leftAt).toEqual(expect.any(Date));
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: null });
});

test("a club the deleted player had archived on her own isn't archived again", async () => {
  const player = await subscriber();
  const club = await clubRunBy(player);
  expect((await api.post(`/clubs/${club.id}/archive`, {}, { token: await api.login(player.email) })).status).toBe(200);
  const { archivedAt } = await prisma.cellarClub.findUnique({ where: { id: club.id } });

  await deleteAccountOf(player);

  expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toEqual(archivedAt);
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "SEASON_ENDED" } })).toBe(1);
  expect((await membershipOf(club.id, player.id)).leftAt).toEqual(expect.any(Date));
});

test("a club left some other way while the account is being deleted (a downgrade, say) doesn't fail the deletion", async () => {
  const player = await subscriber();
  await clubsJoinedBy(player, 2);
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  // The deletion's first "left" entry waits, its membership already left, while the other club's
  // membership ends meanwhile, as Stripe's subscription-ended webhook downgrading the player would
  const release = await holdWrites({ op: "INSERT", table: "club_activities", where: `NEW.type = 'MEMBER_LEFT' AND NEW."actorId" = '${player.id}'` });
  const deleting = api.delete("/users/me", { token });
  await faultedWriteStarted();
  await prisma.cellarMember.updateMany({ where: { userId: player.id, leftAt: null }, data: { leftAt: new Date() } });
  await release();

  expect((await deleting).status).toBe(200);
  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toEqual(expect.any(Date));
});
