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

// Account, security, age-check and billing messages stay always on (backend#40): a player who turned
// email or push off still hears that a payment failed
describe("always-on messages", () => {
  const PAYMENT_FAILED = { type: "payment_failed", title: "Payment failed", body: "Update your card to keep Pro." };

  test("a failed payment is emailed to a player who turned email notifications off", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifEmail: false }));
    const result = await notificationService.createNotification("user-1", PAYMENT_FAILED);
    expect(result.emailSent).toBe(true);
  });

  test("a failed payment is pushed to a player who turned push notifications off", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifPush: false }));
    const result = await notificationService.createNotification("user-1", PAYMENT_FAILED);
    expect(result.pushSent).toBe(true);
  });

  test("losing club memberships with the plan is emailed to a player who turned email notifications off", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifEmail: false }));
    const result = await notificationService.createNotification("user-1", {
      type: "club_membership_reduced", title: "Club memberships updated", body: "You've been removed from 1 club(s).",
    });
    expect(result.emailSent).toBe(true);
  });
});

describe("service messages", () => {
  const SEASON_ENDED = { type: "season_ended", title: "Season over", body: "See the final standings." };

  test("service push arrives for a player who hasn't opted in to marketing push", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifPush: true, notifMarketingPush: false }));
    const result = await notificationService.createNotification("user-1", SEASON_ENDED);
    expect(result.pushSent).toBe(true);
  });

  test("a player who turned email notifications off gets no service email", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifEmail: false, notifMarketingEmail: true }));
    const result = await notificationService.createNotification("user-1", SEASON_ENDED);
    expect(result.emailSent).toBe(false);
  });

  test("a player who turned push notifications off gets no service push", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifPush: false, notifMarketingPush: true }));
    const result = await notificationService.createNotification("user-1", SEASON_ENDED);
    expect(result.pushSent).toBe(false);
  });
});

// A new type must be placed as always-on, service or marketing: guessing "service" could send
// marketing without the opt-in
test("a notification of a type that isn't tagged is refused, and nothing is sent", async () => {
  prisma.user.findUnique.mockResolvedValue(player({ notifMarketingEmail: true, notifMarketingPush: true }));
  await expect(notificationService.createNotification("user-1", { type: "brand_new_offer", title: "Hi", body: "New!" }))
    .rejects.toThrow(/brand_new_offer/);
  expect(prisma.notification.create).not.toHaveBeenCalled();
  expect(mockFcmSend).not.toHaveBeenCalled();
});
