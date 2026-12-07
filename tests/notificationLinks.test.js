/**
 * A notification's push and email link to the screen for its type. Callers pass the type
 * beside the data, as `createNotification(userId, { type, title, body, data })` (e.g. a
 * season ending sends data { clubId, seasonId }), so the links must not rely on the data
 * repeating it.
 */
const mockFcmSend = jest.fn(async () => "projects/test/messages/1");
jest.mock("firebase-admin", () => ({
  apps: [],
  credential: { cert: jest.fn(() => ({})) },
  initializeApp: jest.fn(),
  messaging: () => ({ send: mockFcmSend }),
}));
const mockEmailSend = jest.fn(async () => [{ statusCode: 202 }]);
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: mockEmailSend }));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn(async () => ({ id: "u1", email: "taster@example.com", notifPush: true, notifEmail: true, notifSeasonReminders: true })) },
  notification: { create: jest.fn(async () => ({ id: "n1" })), update: jest.fn(async () => ({})) },
  pushToken: { findMany: jest.fn(async () => [{ id: "t1", token: "web-token-0123456789abcdef", platform: "web" }]) },
}));

const config = require("../src/config");
const prisma = require("../src/config/database");
const notificationService = require("../src/services/notificationService");

const APP = config.appUrl;
const originalEnv = config.env;

beforeEach(() => {
  config.env = "production";
  config.email.sendgridApiKey = "SG.test";
  config.push.fcmServiceAccount = JSON.stringify({ project_id: "cincin-test" });
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  config.env = originalEnv;
  jest.restoreAllMocks();
});

const SEASON_ENDED = {
  type: "season_ended",
  title: "Season 1 has ended!",
  body: "Sam wins with 120 pts",
  data: { clubId: "club-1", seasonId: "s-1" }, // as cellarClubService.endSeason sends it
};

test("a season-ended push links to that season's results and carries its type", async () => {
  await notificationService.createNotification("u1", SEASON_ENDED);

  const message = mockFcmSend.mock.calls.at(-1)[0];
  expect(message.webpush.fcmOptions.link).toBe(`${APP}/clubs/club-1/season-end/s-1`);
  // The app's service worker routes action taps and data-only pushes by this
  expect(message.data.type).toBe("season_ended");
});

test("a season-ended email links to that season's results", async () => {
  await notificationService.createNotification("u1", SEASON_ENDED);

  const email = mockEmailSend.mock.calls.at(-1)[0];
  expect(email.html).toContain(`${APP}/clubs/club-1/season-end/s-1`);
});

/**
 * Every notification the backend creates, with the data its caller sends. The in-app list
 * opens what each one stores as its app path, so the list goes where the push does.
 */
const SENT = [
  ["monthly_palate_wrapped", { month: 10, year: 2026 }], // jobs/cronScheduler.js
  ["quarterly_summary", { periodStart: new Date("2026-07-01"), periodEnd: new Date("2026-09-30") }],
  ["weekly_standings", { clubId: "club-1", seasonId: "s-1" }],
  ["season_ending", { clubId: "club-1", seasonId: "s-1", daysRemaining: 7 }],
  ["payment_failed", { action: "update_payment" }], // services/subscriptionService.js
  ["club_membership_reduced", { clubsRemoved: 2 }],
  ["club_member_joined", { clubId: "club-1" }], // services/cellarClubService.js
  ["club_handed_to_you", { clubId: "club-1" }],
  ["club_removed", { clubId: "club-1" }],
  ["club_game_submitted", { clubId: "club-1", gameId: "g-1" }],
  ["club_game_approved", { clubId: "club-1", gameId: "g-1" }],
  ["season_ended", { clubId: "club-1", seasonId: "s-1" }],
];

const OPTED_IN_TO_EVERYTHING = {
  id: "u1", email: "taster@example.com", notifPush: true, notifEmail: true, notifGameInvites: true,
  notifCellarClubActivity: true, notifSeasonReminders: true, notifPalateUpdates: true, notifWeeklyDigests: true,
};

/** What the last in-app notification stored as its data. */
const storedData = () => prisma.notification.create.mock.calls.at(-1)[0].data.data;

describe("the in-app notification stores the app path its push opens", () => {
  test.each(SENT)("%s", async (type, data) => {
    prisma.user.findUnique.mockResolvedValueOnce(OPTED_IN_TO_EVERYTHING);

    await notificationService.createNotification("u1", { type, title: "Title", body: "Body", data });

    const pushLink = mockFcmSend.mock.calls.at(-1)[0].webpush.fcmOptions.link;
    expect(`${APP}${storedData().appPath}`).toBe(pushLink);
  });
});

// The service worker opens a push's data.appPath when it is tapped, or tapped on one of its actions
describe("the push carries the app path the in-app notification stores", () => {
  test.each(SENT)("%s", async (type, data) => {
    prisma.user.findUnique.mockResolvedValueOnce(OPTED_IN_TO_EVERYTHING);

    await notificationService.createNotification("u1", { type, title: "Title", body: "Body", data });

    expect(mockFcmSend.mock.calls.at(-1)[0].data.appPath).toBe(storedData().appPath);
  });
});

test("a notification kept in the app, for a player who turned its pushes off, stores its app path too", async () => {
  prisma.user.findUnique.mockResolvedValueOnce({ ...OPTED_IN_TO_EVERYTHING, notifCellarClubActivity: false });

  await notificationService.createNotification("u1", { type: "club_member_joined", title: "New member joined", body: "Sam joined", data: { clubId: "club-1" } });

  expect(storedData()).toEqual({ clubId: "club-1", appPath: "/clubs/club-1" });
});

test("a push that a game opened for the player's club links to its join screen, with its code", async () => {
  prisma.user.findUnique.mockResolvedValueOnce({ id: "u1", email: "taster@example.com", notifPush: true, notifEmail: true, notifCellarClubActivity: true });
  const emailsBefore = mockEmailSend.mock.calls.length;

  // as cellarClubService.announceOpenGame sends it
  await notificationService.createNotification("u1", {
    type: "club_game_open",
    title: "New game in Friday Night Vino",
    body: "Sam opened a game of Penfolds Bin 389. Join before the lobby closes.",
    data: { clubId: "club-1", gameId: "game-1", gameCode: "AB12CD" },
  });

  const message = mockFcmSend.mock.calls.at(-1)[0];
  expect(message.webpush.fcmOptions.link).toBe(`${APP}/game/join?code=AB12CD`);
  expect(message.data.type).toBe("club_game_open");
  // Only a push: an email could arrive after the lobby has closed
  expect(mockEmailSend.mock.calls.length).toBe(emailsBefore);
});
