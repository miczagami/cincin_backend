/**
 * Marketing goes only to players who opted in to it, on each channel separately (backend#40):
 * notifEmail and notifPush never cover marketing. Service messages arrive as before.
 */
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: jest.fn(async () => [{ statusCode: 202 }]) }));
const mockFcmSend = jest.fn(async () => "projects/cincin-test/messages/0:1764400000");
jest.mock("firebase-admin", () => ({
  apps: [],
  credential: { cert: jest.fn(() => ({})) },
  initializeApp: jest.fn(),
  messaging: () => ({ send: mockFcmSend }),
}));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  notification: { create: jest.fn(async () => ({ id: "notif-1" })), update: jest.fn() },
  pushToken: { findMany: jest.fn(async () => [{ id: "device-1", token: "fcm-token", platform: "android" }]) },
}));

const prisma = require("../src/config/database");
const config = require("../src/config");
const { captureConsole } = require("./captureConsole");
const notificationService = require("../src/services/notificationService");

const original = { key: config.email.sendgridApiKey, fcm: config.push.fcmServiceAccount };
let captured;

beforeEach(() => {
  jest.clearAllMocks();
  captured = captureConsole();
  config.email.sendgridApiKey = "SG.test";
  config.push.fcmServiceAccount = JSON.stringify({ project_id: "cincin-test" });
});
afterEach(() => {
  captured.restore();
  config.email.sendgridApiKey = original.key;
  config.push.fcmServiceAccount = original.fcm;
});

/** A player with every service notification on, and marketing as given. */
function player(marketing = {}) {
  return {
    id: "user-1", email: "taster@example.com",
    notifGameInvites: true, notifCellarClubActivity: true, notifSeasonReminders: true,
    notifPalateUpdates: true, notifWeeklyDigests: true, notifEmail: true, notifPush: true,
    notifMarketingEmail: false, notifMarketingPush: false,
    ...marketing,
  };
}

const OFFER = { type: "marketing", title: "New in the cellar", body: "Three new bottles to taste this month." };

describe("marketing email", () => {
  test("a player who opted in to marketing email gets it", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifMarketingEmail: true }));
    const result = await notificationService.createNotification("user-1", OFFER);
    expect(result.emailSent).toBe(true);
  });

  test("a player who hasn't opted in gets no marketing email, though their email notifications are on", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifEmail: true, notifMarketingEmail: false }));
    const result = await notificationService.createNotification("user-1", OFFER);
    expect(result.emailSent).toBe(false);
    expect(require("@sendgrid/mail").send).not.toHaveBeenCalled();
  });

  test("service email still arrives for a player who hasn't opted in to marketing", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifMarketingEmail: false }));
    const result = await notificationService.createNotification("user-1", {
      type: "payment_failed", title: "Payment failed", body: "Update your card to keep Pro.",
    });
    expect(result.emailSent).toBe(true);
  });

  test("a sponsored tasting is marketing: emailing it still needs the opt-in", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifMarketingEmail: false }));
    const sponsored = { type: "new_sponsored_tasting", title: "Taste with Penfolds", body: "A new sponsored tasting." };
    const result = await notificationService.createNotification("user-1", sponsored, { forceEmail: true });
    expect(result.emailSent).toBe(false);
  });
});

describe("marketing push", () => {
  test("a player who opted in to marketing push gets it", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifMarketingPush: true }));
    const result = await notificationService.createNotification("user-1", OFFER);
    expect(result.pushSent).toBe(true);
  });

  test("a player who hasn't opted in gets no marketing push, though their push notifications are on", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifPush: true, notifMarketingPush: false }));
    const result = await notificationService.createNotification("user-1", OFFER);
    expect(result.pushSent).toBe(false);
    expect(mockFcmSend).not.toHaveBeenCalled();
  });
});
