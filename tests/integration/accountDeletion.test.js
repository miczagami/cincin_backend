/**
 * Deleting an account (DELETE /api/users/me) against the real database, with Stripe's API mocked at
 * the SDK: a deleted account is never billed again, and a Stripe failure leaves it undeleted.
 * Webhooks are signed with the real SDK, so the route checks them as it would in production.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinAccountDeletion";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_cincinAccountDeletion";

const mockStripeApi = {
  subscriptions: { cancel: jest.fn() },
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

test("without Stripe (development), deleting an account with a stand-in subscription succeeds", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  const { secretKey } = config.stripe;
  config.stripe.secretKey = null;
  jest.spyOn(console, "warn").mockImplementation(() => {});

  try {
    const res = await api.delete("/users/me", { token });

    expect(res.status).toBe(200);
  } finally {
    config.stripe.secretKey = secretKey;
    console.warn.mockRestore();
  }
});

test("Stripe's later customer.subscription.deleted webhook for the deleted account is accepted", async () => {
  const player = await subscriber();
  const token = await api.login(player.email);
  mockStripeApi.subscriptions.cancel.mockResolvedValue({ id: player.subscriptionId, status: "canceled" });
  expect((await api.delete("/users/me", { token })).status).toBe(200);
  const payload = JSON.stringify({
    id: "evt_deleted_account",
    object: "event",
    type: "customer.subscription.deleted",
    data: { object: { id: player.subscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "canceled" } },
  });

  const res = await fetch(`${server.url}/api/subscription/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET }),
    },
    body: payload,
  });

  expect(res.status).toBe(200);
});
