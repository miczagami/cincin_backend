/**
 * Marketing reaches a player who opted in to it in Settings, on that channel, and no one else (backend#40).
 */
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: jest.fn(async () => [{ statusCode: 202 }]) }));
// The push service's client, so a push takes the path it takes in production without the network
jest.mock("firebase-admin", () => ({
  apps: [],
  credential: { cert: jest.fn(() => ({})) },
  initializeApp: jest.fn(),
  messaging: () => ({ send: jest.fn(async () => "projects/cincin-test/messages/1") }),
}));

const { startServer, client, createUser } = require("./helpers");
const config = require("../../src/config");
const notificationService = require("../../src/services/notificationService");

let server;
let api;
const originalKey = config.email.sendgridApiKey;
const originalFcm = config.push.fcmServiceAccount;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  config.email.sendgridApiKey = "SG.test";
  config.push.fcmServiceAccount = JSON.stringify({ project_id: "cincin-test" });
});
afterAll(() => {
  config.email.sendgridApiKey = originalKey;
  config.push.fcmServiceAccount = originalFcm;
  return server.close();
});

const OFFER = { type: "marketing", title: "New in the cellar", body: "Three new bottles to taste this month." };

test("only the player who opted in to marketing email in Settings gets the marketing email", async () => {
  const optedIn = await createUser();
  const other = await createUser();
  await api.patch("/users/me/notifications", { notifMarketingEmail: true }, { token: await api.login(optedIn.email) });

  expect((await notificationService.createNotification(optedIn.id, OFFER)).emailSent).toBe(true);
  expect((await notificationService.createNotification(other.id, OFFER)).emailSent).toBe(false);
});

test("only the player who opted in to marketing push in Settings gets the marketing push", async () => {
  const optedIn = await createUser();
  const other = await createUser();
  for (const [user, prefs] of [[optedIn, { notifMarketingPush: true }], [other, {}]]) {
    const token = await api.login(user.email);
    await api.post("/notifications/push-token", { token: `fcm-${user.id}`, platform: "android" }, { token });
    await api.patch("/users/me/notifications", prefs, { token });
  }

  expect((await notificationService.createNotification(optedIn.id, OFFER)).pushSent).toBe(true);
  expect((await notificationService.createNotification(other.id, OFFER)).pushSent).toBe(false);
});
