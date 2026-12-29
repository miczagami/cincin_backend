/**
 * Payments Stripe takes with the app closed reach Google Analytics: a trial that becomes a paid
 * subscription as trial_converted and a purchase, a later period as subscription_renewed.
 */
const mockStripe = {
  checkout: { sessions: { create: jest.fn(async () => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1" })) } },
  subscriptions: { retrieve: jest.fn() },
};
jest.mock("stripe", () => jest.fn(() => mockStripe));
jest.mock("../src/config/database", () => ({ user: { findUnique: jest.fn() } }));

const { validationResult } = require("express-validator");
const prisma = require("../src/config/database");
const config = require("../src/config");
const { checkoutRules } = require("../src/validators/phase4");
const { createCheckoutSession, handleWebhookEvent } = require("../src/services/subscriptionService");

const TRIAL_END = 1767600000;
const MONTH = 30 * 86400;
const CLIENT_ID = "123456789.1767000000";
const saved = { stripe: { ...config.stripe }, analytics: { ...config.analytics } };

const subscription = (fields) => ({
  id: "sub_1", trial_end: TRIAL_END, metadata: { userId: "u1", gaClientId: CLIENT_ID },
  items: { data: [{ price: { recurring: { interval: "month" } } }] }, ...fields,
});
const paid = (fields) => handleWebhookEvent({
  type: "invoice.paid",
  data: {
    object: {
      id: "in_1", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 1299, currency: "aud",
      lines: { data: [{ period: { start: TRIAL_END, end: TRIAL_END + MONTH } }] }, ...fields,
    },
  },
});
const sent = () => fetch.mock.calls.map(([, { body }]) => JSON.parse(body));
const RENEWAL = { lines: { data: [{ period: { start: TRIAL_END + MONTH } }] } };

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(config.stripe, { secretKey: "sk_test_x", monthlyPriceId: "price_m", annualPriceId: "price_a" });
  config.analytics.apiSecret = "ga-secret";
  jest.spyOn(global, "fetch").mockResolvedValue({ ok: true });
  mockStripe.subscriptions.retrieve.mockResolvedValue(subscription());
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { Object.assign(config.stripe, saved.stripe); Object.assign(config.analytics, saved.analytics); });

test("the first payment after a trial is a conversion and one purchase, with nothing that names the player or invoice", async () => {
  await paid();
  const [body] = sent();
  expect(body.client_id).toBe(CLIENT_ID);
  expect(body.events.map((e) => e.name)).toEqual(["trial_converted", "purchase"]);
  expect(body.events[1].params).toMatchObject({ currency: "AUD", value: 12.99, items: [{ item_id: "pro_monthly" }] });
  expect(JSON.stringify(body)).not.toMatch(/u1|in_1|sub_1/);
});

test("a later period is a renewal, not a purchase, after a trial or without one", async () => {
  await paid(RENEWAL);
  mockStripe.subscriptions.retrieve.mockResolvedValue(subscription({ trial_end: null, items: { data: [{ price: { recurring: { interval: "year" } } }] } }));
  await paid({ amount_paid: 11988 });
  expect(sent().map((b) => b.events)).toEqual([
    [{ name: "subscription_renewed", params: expect.objectContaining({ value: 12.99, plan: "monthly" }) }],
    [{ name: "subscription_renewed", params: expect.objectContaining({ value: 119.88, plan: "annual" }) }],
  ]);
});

test("an invoice in Stripe's newer shape (from 2025-03-31.basil) counts too", async () => {
  await paid({ subscription: undefined, parent: { subscription_details: { subscription: "sub_1" } } });
  expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_1");
  expect(sent()).toHaveLength(1);
});

test("nothing is sent for the payment at checkout (the app sends it), a free invoice, a player without analytics, or with no secret", async () => {
  await paid({ billing_reason: "subscription_create" });
  await paid({ amount_paid: 0 });
  mockStripe.subscriptions.retrieve.mockResolvedValue(subscription({ metadata: { userId: "u1" } }));
  await paid();
  config.analytics.apiSecret = null;
  await paid();
  expect(fetch).not.toHaveBeenCalled();
});

test("Google or Stripe failing never fails the webhook, nor logs the secret", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  fetch.mockRejectedValue(new TypeError("fetch failed for ?api_secret=ga-secret"));
  await expect(paid()).resolves.toBeUndefined();
  mockStripe.subscriptions.retrieve.mockRejectedValue(new Error("Stripe is down"));
  await expect(paid()).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("ga-secret");
});

test("checkout keeps the browser's client ID with the subscription, trial or not", async () => {
  const user = { id: "u1", emailVerified: true, stripeCustomerId: "cus_1", subscriptionTier: "FREE" };
  for (const trialEligible of [true, false]) {
    prisma.user.findUnique.mockResolvedValue({ ...user, trialEligible });
    await createCheckoutSession("u1", { plan: "monthly", gaClientId: CLIENT_ID });
  }
  const metadata = { userId: "u1", gaClientId: CLIENT_ID };
  expect(mockStripe.checkout.sessions.create.mock.calls.map(([params]) => params.subscription_data))
    .toEqual([{ metadata, trial_period_days: 7 }, { metadata }]);
});

test("a malformed client ID is dropped, and checkout goes on", async () => {
  for (const [given, kept] of [[CLIENT_ID, CLIENT_ID], ["<script>", undefined], [["1.2"], undefined], [undefined, undefined]]) {
    const req = { body: { plan: "monthly", gaClientId: given } };
    for (const rule of checkoutRules) await rule.run(req);
    expect(validationResult(req).isEmpty()).toBe(true);
    expect(req.body.gaClientId).toEqual(kept);
  }
});
