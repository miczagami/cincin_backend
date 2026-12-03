/**
 * What every notification email carries (#41): no open or click tracking, so links reach the
 * player as written and no tracking pixel reports when they read it.
 */
const mockSend = jest.fn(async () => [{ statusCode: 202 }]);
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: mockSend }));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  notification: { create: jest.fn(async () => ({ id: "notif-1" })), update: jest.fn() },
  pushToken: { findMany: jest.fn(async () => []) },
}));

const prisma = require("../src/config/database");
const config = require("../src/config");
const { captureConsole } = require("./captureConsole");
const notificationService = require("../src/services/notificationService");

const originalKey = config.email.sendgridApiKey;
let captured;

beforeEach(() => {
  jest.clearAllMocks();
  captured = captureConsole();
  config.email.sendgridApiKey = "SG.test";
});
afterEach(() => {
  captured.restore();
  config.email.sendgridApiKey = originalKey;
});

/** A player with every notification on, marketing email included. */
function player(prefs = {}) {
  return {
    id: "user-1", email: "taster@example.com",
    notifGameInvites: true, notifCellarClubActivity: true, notifSeasonReminders: true,
    notifPalateUpdates: true, notifWeeklyDigests: true, notifEmail: true, notifPush: true,
    notifMarketingEmail: true, notifMarketingPush: false,
    ...prefs,
  };
}

/** The message SendGrid was asked to send for a notification of `type`. */
async function emailFor(type) {
  prisma.user.findUnique.mockResolvedValue(player());
  const result = await notificationService.createNotification("user-1", { type, title: "Hello", body: "News for you." });
  expect(result.emailSent).toBe(true);
  return mockSend.mock.calls.at(-1)[0];
}

const SERVICE_EMAIL = "monthly_palate_wrapped";
const MARKETING_EMAIL = "marketing";
const ALWAYS_ON_EMAIL = "payment_failed";

describe("tracking", () => {
  test.each([SERVICE_EMAIL, MARKETING_EMAIL, ALWAYS_ON_EMAIL])("a %s email goes out with open and click tracking off", async (type) => {
    const msg = await emailFor(type);
    expect(msg.trackingSettings).toEqual({ clickTracking: { enable: false }, openTracking: { enable: false } });
  });
});
