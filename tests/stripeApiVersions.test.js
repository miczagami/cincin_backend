/**
 * A Stripe webhook endpoint sends events in the API version it was created with in the Stripe
 * Dashboard, whatever version the API pins for its own calls. From 2025-03-31.basil Stripe moved a
 * subscription's current_period_end from the subscription to each of its items. Events in either
 * shape must upgrade the player the same way, and an event that gives no period end must not fail
 * the webhook (Stripe would retry it, and the paying player would stay Free meanwhile).
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinApiVersionTests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_cincinApiVersionTests";

jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
}));

const Stripe = require("stripe");
const prisma = require("../src/config/database");
const { captureConsole } = require("./captureConsole");
const app = require("../src/app");
const { listenDuringTests } = require("./listening");

const server = listenDuringTests(app);

const USER = { id: "user-7f3a", stripeCustomerId: "cus_Jane", deletedAt: null, compProUntil: null };
const PERIOD_END = 1767225600; // 2026-01-01T00:00:00Z
const LATER_PERIOD_END = 1769904000; // 2026-02-01T00:00:00Z

// The same active subscription as each API version sends it
const subscription = { id: "sub_Jane", customer: "cus_Jane", status: "active", metadata: { userId: USER.id } };
const item = (currentPeriodEnd) => ({ id: "si_Jane", object: "subscription_item", current_period_end: currentPeriodEnd });
const ACACIA = { ...subscription, current_period_end: PERIOD_END, items: { object: "list", data: [{ id: "si_Jane", object: "subscription_item" }] } };
const BASIL = { ...subscription, items: { object: "list", data: [item(PERIOD_END)] } };

let consoleOut;
beforeEach(() => {
  consoleOut = captureConsole();
  prisma.user.findUnique.mockResolvedValue(USER);
  prisma.user.findFirst.mockResolvedValue(USER);
  prisma.user.update.mockResolvedValue(USER);
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

// Deliver an event to the webhook as Stripe would: signed with the endpoint's secret
const stripeSends = (id, type, object) => {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  return fetch(`${server.base}/api/subscription/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
};

const written = () => prisma.user.update.mock.calls.map(([{ data }]) => data);

describe.each([
  ["customer.subscription.created", { subscriptionTier: "PRO", subscriptionId: "sub_Jane", subscriptionStatus: "active" }],
  ["customer.subscription.updated", { subscriptionTier: "PRO", subscriptionStatus: "active" }],
])("%s", (type, upgrade) => {
  test.each([
    ["2024-12-18.acacia (period end on the subscription)", ACACIA],
    ["2025-03-31.basil and later (period end on its item)", BASIL],
  ])("in the %s shape upgrades the player to the period's end", async (_shape, object) => {
    const res = await stripeSends("evt_shape", type, object);

    expect(res.status).toBe(200);
    expect(written()).toEqual([{ ...upgrade, subscriptionCurrentPeriodEnd: new Date("2026-01-01T00:00:00Z") }]);
  });

  test("with several items, runs until the latest of them ends", async () => {
    const object = { ...subscription, items: { object: "list", data: [item(LATER_PERIOD_END), item(PERIOD_END)] } };

    const res = await stripeSends("evt_items", type, object);

    expect(res.status).toBe(200);
    expect(written()).toEqual([{ ...upgrade, subscriptionCurrentPeriodEnd: new Date("2026-02-01T00:00:00Z") }]);
  });

  test("with no period end anywhere, still upgrades, leaves the period end alone and says which event", async () => {
    const object = { ...subscription, items: { object: "list", data: [{ id: "si_Jane", object: "subscription_item" }] } };

    const res = await stripeSends("evt_1NoPeriodEnd", type, object);

    expect(res.status).toBe(200);
    expect(written()).toEqual([upgrade]);
    expect(consoleOut.output()).toContain("Webhook event evt_1NoPeriodEnd has no current_period_end on subscription sub_Jane");
  });
});
