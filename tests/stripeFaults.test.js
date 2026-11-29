/**
 * Stripe's errors carry Stripe's own HTTP status (400 for a request Stripe refuses, 401 for a
 * key it doesn't accept). To the player, though, each one is the API failing, so the API answers
 * 502 and reports it. A declined card is the player's to fix: 402 with Stripe's message, which
 * Stripe writes for customers, and not reported.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinFaultTests";
process.env.STRIPE_MONTHLY_PRICE_ID = "price_monthly";

const mockCreateCheckoutSession = jest.fn();
jest.mock("stripe", () => {
  const { errors } = jest.requireActual("stripe");
  function Stripe() {
    return { checkout: { sessions: { create: mockCreateCheckoutSession } } };
  }
  Stripe.errors = errors;
  return Stripe;
});
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  session: { findUnique: jest.fn() },
}));

const jwt = require("jsonwebtoken");
const { errors: StripeErrors } = jest.requireActual("stripe");
const prisma = require("../src/config/database");
const config = require("../src/config");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const app = require("../src/app");

const USER = {
  id: "user-7f3a",
  email: "jane.doe@example.com",
  displayName: "Jane Doe",
  subscriptionTier: "FREE",
  ageVerified: true,
  emailVerified: true,
  stripeCustomerId: "cus_Jane",
  trialEligible: false,
  deletedAt: null,
};

let server;
let base;
beforeAll((done) => {
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await sentry.stop();
});
let consoleOut;
beforeEach(async () => {
  consoleOut = captureConsole();
  prisma.session.findUnique.mockResolvedValue({ userId: USER.id, expiresAt: new Date(Date.now() + 60000), user: USER });
  prisma.user.findUnique.mockResolvedValue(USER);
  await sentry.clear();
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

// A Stripe error as the SDK raises it from Stripe's HTTP answer
const stripeError = (type, statusCode, message, extra = {}) =>
  Object.assign(StripeErrors.StripeError.generate({ type, message, ...extra }), { statusCode });

const checkout = () => fetch(`${base}/api/subscription/checkout`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${jwt.sign({ userId: USER.id, sid: "session-1", type: "access" }, config.jwt.secret)}`,
  },
  body: JSON.stringify({ plan: "monthly" }),
});

test.each([
  ["a price Stripe doesn't know (400)", stripeError("invalid_request_error", 400, "No such price: 'price_monthly'")],
  ["a key Stripe doesn't accept (401)", stripeError("authentication_error", 401, "Invalid API Key provided")],
])("%s is answered 502 and reported", async (_case, err) => {
  mockCreateCheckoutSession.mockRejectedValue(err);

  const res = await checkout();

  expect(res.status).toBe(502);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0].exception.values[0].value).toBe(err.message);
  expect(consoleOut.output()).toContain("[ERROR] POST /api/subscription/checkout:");
});

test("a declined card is answered 402 with Stripe's message, and not reported", async () => {
  mockCreateCheckoutSession.mockRejectedValue(stripeError("card_error", 402, "Your card was declined.", { code: "card_declined" }));

  const res = await checkout();

  expect({ status: res.status, body: await res.json() }).toEqual({ status: 402, body: { error: "Your card was declined." } });
  expect(await sentry.events()).toEqual([]);
});
