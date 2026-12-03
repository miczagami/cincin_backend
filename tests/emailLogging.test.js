/**
 * Email sends log the recipient's user ID, never their email address, so
 * addresses stay out of host logs and error-monitoring breadcrumbs. Push and email
 * logs carry no device token and no title, which can name a player.
 */
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: jest.fn(async () => [{ statusCode: 202 }]) }));
// The push services' clients, so a push takes the path it takes in production without the network
const mockFcmSend = jest.fn(async () => "projects/cincin-test/messages/0:1764400000");
jest.mock("firebase-admin", () => ({
  apps: [],
  credential: { cert: jest.fn(() => ({})) },
  initializeApp: jest.fn(),
  messaging: () => ({ send: mockFcmSend }),
}));
const mockApnsSend = jest.fn(async (_notification, device) => ({ sent: [{ device }], failed: [] }));
jest.mock("@parse/node-apn", () => ({
  Provider: jest.fn(() => ({ send: mockApnsSend, shutdown: jest.fn() })),
  Notification: jest.fn(),
}));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  notification: { create: jest.fn(async () => ({ id: "notif-1" })), update: jest.fn() },
  pushToken: { findMany: jest.fn() },
}));

const prisma = require("../src/config/database");
const { captureConsole } = require("./captureConsole");
const config = require("../src/config");
const notificationService = require("../src/services/notificationService");

const USER = { id: "user-7f3a", email: "taster@example.com" };

const ACCOUNT_EMAIL = {
  type: "password_reset",
  subject: "Reset your CinCin password",
  heading: "Reset your password",
  body: "Tap the button below.",
  actionUrl: "http://app.test/auth/forgot-password?token=abc",
  actionLabel: "Reset password",
};

let captured;
const originalEnv = config.env;
const originalKey = config.email.sendgridApiKey;

beforeEach(() => {
  captured = captureConsole();
});

const originalPush = { ...config.push };

afterEach(() => {
  jest.restoreAllMocks();
  config.env = originalEnv;
  config.email.sendgridApiKey = originalKey;
  Object.assign(config.push, originalPush);
});

// notificationService as the API loads it with NODE_ENV set to `nodeEnv` (undefined: unset), no .env
// file and no SendGrid key
function loadedWith(nodeEnv) {
  const saved = process.env.NODE_ENV;
  let service;
  try {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    jest.isolateModules(() => {
      jest.doMock("dotenv", () => ({ config: () => ({}) }));
      require("../src/config").email.sendgridApiKey = undefined;
      service = require("../src/services/notificationService");
    });
  } finally {
    process.env.NODE_ENV = saved;
    jest.dontMock("dotenv");
  }
  return service;
}

describe("account emails", () => {
  test("a sent account email logs the user ID, not the address", async () => {
    config.env = "production";
    config.email.sendgridApiKey = "SG.test";

    await expect(notificationService.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });

  test("a failed account email logs the user ID, not the address", async () => {
    config.env = "production";
    config.email.sendgridApiKey = "SG.test";
    require("@sendgrid/mail").send.mockRejectedValueOnce(new Error("Bad Request"));

    await expect(notificationService.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id })).resolves.toBe(false);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });

  test("without SendGrid, the logged stand-in names the user ID, not the address", async () => {
    config.env = "development";
    config.email.sendgridApiKey = undefined;

    await expect(notificationService.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });

  // The link is printed where NODE_ENV says development, and never because NODE_ENV is unset
  test.each([
    ["development", true],
    [undefined, false],
  ])("with NODE_ENV %p, the stand-in logs the link: %p", async (nodeEnv, logsLink) => {
    const service = loadedWith(nodeEnv);

    await expect(service.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain(`[Email Mock] → user ${USER.id}`);
    expect(captured.output().includes(ACCOUNT_EMAIL.actionUrl)).toBe(logsLink);
  });

  test("in test, the stand-in stands in without logging the link or its token", async () => {
    config.env = "test";
    config.email.sendgridApiKey = undefined;
    require("@sendgrid/mail").send.mockClear();

    await expect(notificationService.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).not.toContain("token=abc");
    expect(require("@sendgrid/mail").send).not.toHaveBeenCalled();
  });

  test("in production, an account email is sent, never logged in its place, even without SendGrid", async () => {
    config.env = "production";
    config.email.sendgridApiKey = undefined;
    const sendGrid = require("@sendgrid/mail");
    sendGrid.send.mockClear();

    await notificationService.sendAccountEmail(USER.email, { ...ACCOUNT_EMAIL, userId: USER.id });

    expect(sendGrid.send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(ACCOUNT_EMAIL.actionUrl) }));
    expect(captured.output()).toBe(`[Email] Sent to user ${USER.id} | ${ACCOUNT_EMAIL.type}`);
  });
});

const NOTIFICATION_EMAIL = {
  type: "payment_failed",
  title: "Your payment didn't go through",
  body: "Update your card to keep Pro.",
  data: {},
};

describe("notification emails", () => {
  test("a sent notification email logs the user ID, not the address", async () => {
    config.env = "production";
    config.email.sendgridApiKey = "SG.test";

    await expect(notificationService.sendEmailNotification(USER.email, { ...NOTIFICATION_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });

  test("a failed notification email logs the user ID, not the address", async () => {
    config.env = "production";
    config.email.sendgridApiKey = "SG.test";
    require("@sendgrid/mail").send.mockRejectedValueOnce(new Error("Bad Request"));

    await expect(notificationService.sendEmailNotification(USER.email, { ...NOTIFICATION_EMAIL, userId: USER.id })).resolves.toBe(false);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });

  test("without SendGrid in development, the logged stand-in names the user ID, not the address", async () => {
    config.env = "development";
    config.email.sendgridApiKey = undefined;

    await expect(notificationService.sendEmailNotification(USER.email, { ...NOTIFICATION_EMAIL, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });
});

describe("delivering a notification", () => {
  test("the email it sends is logged under the recipient's user ID, not their address", async () => {
    config.env = "production";
    config.email.sendgridApiKey = "SG.test";
    prisma.user.findUnique.mockResolvedValue({ id: USER.id, email: USER.email, notifEmail: true, notifPush: false });
    prisma.pushToken.findMany.mockResolvedValue([]); // a failed payment is pushed too, whatever notifPush says

    const result = await notificationService.createNotification(USER.id, NOTIFICATION_EMAIL);

    expect(result.emailSent).toBe(true);
    expect(captured.output()).toContain(`user ${USER.id}`);
    expect(captured.output()).not.toContain(USER.email);
  });
});

// A title can name a player ("Jane Citizen joined your club"); a device token is a secret
const NAMED = { type: "club_join", title: "Jane Citizen joined your club", body: "Say hello.", data: {} };

describe("logs of a notification", () => {
  test("a push logs the device's token record, not its token or the title", async () => {
    config.env = "development";
    const tokens = [
      { id: "push-token-1", platform: "web", token: "fcm-7Hq2LmZx9Pw3Rt5Vb8Nc1Kd4Fg6Jh0" },
      { id: "push-token-2", platform: "ios", token: "apns-3Df5Gh7Jk9Lm1Np3Qr5St7Uv9Wx1Yz" },
    ];
    prisma.pushToken.findMany.mockResolvedValue(tokens);

    await expect(notificationService.sendPushNotification(USER.id, NAMED)).resolves.toBe(true);

    for (const { id } of tokens) expect(captured.output()).toContain(id);
    for (const { token } of tokens) expect(captured.output()).not.toContain(token.slice(0, 8));
    expect(captured.output()).toContain("club_join");
    expect(captured.output()).not.toContain("Jane");
  });

  test.each([
    ["FCM", { id: "push-token-1", platform: "web", token: "fcm-7Hq2LmZx9Pw3Rt5Vb8Nc1Kd4Fg6Jh0" }, () => mockFcmSend],
    ["APNs", { id: "push-token-2", platform: "ios", token: "apns-3Df5Gh7Jk9Lm1Np3Qr5St7Uv9Wx1Yz" }, () => mockApnsSend],
  ])("a push sent through %s logs the device's token record, not its token, the title or the body", async (_service, device, send) => {
    config.env = "production";
    config.push.fcmServiceAccount = JSON.stringify({ project_id: "cincin-test" });
    Object.assign(config.push, { apnsKeyPath: "/keys/AuthKey.p8", apnsKeyId: "KEY123", apnsTeamId: "TEAM123" });
    prisma.pushToken.findMany.mockResolvedValue([device]);
    const named = { ...NAMED, body: "Say hello to Jane Citizen." };

    await expect(notificationService.sendPushNotification(USER.id, named)).resolves.toBe(true);

    expect(send()).toHaveBeenCalled();
    expect(captured.output()).toContain(`token ${device.id}`);
    expect(captured.output()).not.toContain(device.token.slice(0, 8));
    expect(captured.output()).not.toContain("Jane");
    expect(captured.output()).not.toContain("Say hello");
  });

  test.each([
    ["sent", "production", "SG.test"],
    ["logged without SendGrid in development", "development", undefined],
  ])("an email %s logs its type, not the title", async (_how, env, key) => {
    config.env = env;
    config.email.sendgridApiKey = key;

    await expect(notificationService.sendEmailNotification(USER.email, { ...NAMED, userId: USER.id })).resolves.toBe(true);

    expect(captured.output()).toContain("club_join");
    expect(captured.output()).not.toContain("Jane");
  });
});
