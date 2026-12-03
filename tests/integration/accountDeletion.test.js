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
jest.mock("stripe", () => {
  const Actual = jest.requireActual("stripe");
  // The real SDK (webhook signatures, errors), with the calls that reach Stripe's servers mocked
  function Stripe(...args) {
    return Object.assign(new Actual(...args), mockStripeApi);
  }
  Stripe.errors = Actual.errors;
  return Stripe;
});

const { errors: StripeErrors, webhooks } = jest.requireActual("stripe");
const config = require("../../src/config");
const { startServer, client, createUser, prisma, faultWrites, clearWriteFault } = require("./helpers");
const { captureConsole } = require("../captureConsole");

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
  mockStripeApi.subscriptions.cancel.mockRejectedValue(
    StripeErrors.StripeError.generate({ type: "api_error", message: "Stripe is having a moment" })
  );

  const res = await api.delete("/users/me", { token });

  expect(res.status).toBe(502);
  expect((await api.get("/users/me", { token })).status).toBe(200);
});

test("a subscription Stripe no longer has counts as canceled, so the account is still deleted", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockRejectedValue(StripeErrors.StripeError.generate({
    type: "invalid_request_error", code: "resource_missing", message: `No such subscription: '${player.subscriptionId}'`,
  }));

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

test("without Stripe (development), deleting an account doesn't take the player out of clubs or send them a downgrade notice", async () => {
  const player = await subscriber();
  const { clubIds } = await clubsJoinedBy(player, 2);
  const token = await api.login(player.email);

  const res = await withoutStripe(() => api.delete("/users/me", { token }));

  expect(res.status).toBe(200);
  const memberships = await prisma.cellarMember.findMany({ where: { userId: player.id }, select: { clubId: true, leftAt: true } });
  expect(memberships).toEqual(expect.arrayContaining(clubIds.map((clubId) => ({ clubId, leftAt: null }))));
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

test("the subscription ending for a deleted account doesn't take the player out of clubs or send them a downgrade notice", async () => {
  const player = await subscriber();
  const { clubIds } = await clubsJoinedBy(player, 2);
  await deleteAccountOf(player);

  const res = await stripeSends("customer.subscription.deleted", {
    id: player.subscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "canceled",
  });

  expect(res.status).toBe(200);
  // Whether a deleted player stays in their clubs is the owner's call (#39), not a billing downgrade's
  const memberships = await prisma.cellarMember.findMany({ where: { userId: player.id }, select: { clubId: true, leftAt: true } });
  expect(memberships).toEqual(expect.arrayContaining(clubIds.map((clubId) => ({ clubId, leftAt: null }))));
  expect(await prisma.notification.count({ where: { userId: player.id, type: "club_membership_reduced" } })).toBe(0);
});

test("a deleted player still in a club is sent nothing, in the app or by email, when its season ends", async () => {
  const player = await subscriber();
  const { clubIds: [clubId], adminToken } = await clubsJoinedBy(player, 1);
  await deleteAccountOf(player);
  const { body: club } = await api.get(`/clubs/${clubId}`, { token: adminToken });

  const run = captureConsole();
  const res = await api.post(`/clubs/${clubId}/seasons/${club.activeSeason.id}/end`, undefined, { token: adminToken })
    .finally(run.restore);

  expect(res.status).toBe(200);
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
