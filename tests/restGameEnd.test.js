/**
 * Ending a game over the API (the host's End, the last player opting out), against a mocked
 * database: the outcomes a real database only gives in a race or a fault.
 */
jest.mock("../src/config/database", () => ({
  $transaction: jest.fn(),
  session: { findUnique: jest.fn() },
  game: { findUnique: jest.fn() },
  gamePlayer: { findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
  guestPlayer: { count: jest.fn() },
}));

jest.mock("../src/services/palateProfileService", () => ({ recordGameResults: jest.fn() }));

const http = require("http");
const prisma = require("../src/config/database");
const palateProfileService = require("../src/services/palateProfileService");
const { signIn } = require("./signedIn");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const app = require("../src/app");
const { initSocketServer } = require("../src/config/socketServer");
const { listenDuringTests } = require("./listening");

// A socket server, as the API runs one, so an end over the API tells the game's room
const io = initSocketServer(http.createServer());

const HOST = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "FREE", ageVerified: true, emailVerified: true, deletedAt: null };
// The host as a player, as the game's results read them
const PLAYER = { userId: HOST.id, user: { id: HOST.id, displayName: HOST.displayName, avatarUrl: null }, totalScore: 4, guesses: [] };
const GAME = {
  id: "game-1", hostId: HOST.id, status: "IN_PROGRESS",
  bottle: { category: "WINE", tastingNotes: [] }, players: [], guestPlayers: [],
};

const server = listenDuringTests(app);
afterAll(async () => {
  io.close();
  await sentry.stop();
});
let consoleOut;
let token;
beforeEach(async () => {
  consoleOut = captureConsole();
  token = signIn(prisma, HOST);
  await sentry.clear();
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

const post = async (path) => {
  const res = await fetch(`${server.base}/api${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  return { status: res.status, body: await res.json() };
};

// Another end completed the game after this End checked it was in progress, and before it ran
test("an End that finds the game already ended by another is refused as for an ended game", async () => {
  prisma.game.findUnique
    .mockResolvedValueOnce(GAME) // the End checks the game is in progress
    .mockResolvedValue({ ...GAME, status: "COMPLETED", endedAt: new Date("2026-11-29T09:30:00Z") });
  prisma.$transaction.mockResolvedValue(0); // nothing left to end

  expect(await post("/games/game-1/end")).toEqual({ status: 400, body: { error: "Game is not in progress" } });
});

// The game has ended by then, so the fault is reported, naming the player whose action ended it
test.each([
  ["the host's End", "/games/game-1/end", "HOST_ENDED"],
  ["the last player opting out", "/games/game-1/opt-out", "ALL_OPTED_OUT"],
  ["the host advancing a game everyone has opted out of", "/games/game-1/advance", "ALL_OPTED_OUT"],
])("a fault recording palate stats after %s ends the game is reported with the player's ID", async (_action, path, reason) => {
  prisma.game.findUnique.mockResolvedValue({ ...GAME, players: [PLAYER] });
  prisma.gamePlayer.findFirst.mockResolvedValue({ id: "player-1", status: "ACTIVE", totalScore: 4 });
  prisma.gamePlayer.count.mockResolvedValue(0);
  prisma.guestPlayer.count.mockResolvedValue(0);
  prisma.$transaction.mockResolvedValue(1); // the end commits
  palateProfileService.recordGameResults.mockImplementation(() => Promise.reject(new Error("Palate write timed out")));

  expect((await post(path)).status).toBe(200);

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Palate write timed out" }] },
    tags: { game_end: reason },
    user: { id: HOST.id },
  });
});

test("an opt-out is answered with the player's final score, and nothing about the others", async () => {
  prisma.gamePlayer.findFirst.mockResolvedValue({ id: "player-1", status: "ACTIVE", totalScore: 4 });
  prisma.gamePlayer.count.mockResolvedValue(1); // someone is still playing

  expect(await post("/games/game-1/opt-out")).toEqual({ status: 200, body: { message: "Score locked", finalScore: 4 } });
});

// The opt-out was saved before the end was tried, so it is answered as one, and the end's fault is
// reported once, naming the player
test("an end that fails after the last player opts out is reported once, and the opt-out answered with the score", async () => {
  prisma.game.findUnique.mockResolvedValue(GAME); // still in progress after the end failed
  prisma.gamePlayer.findFirst.mockResolvedValue({ id: "player-1", status: "ACTIVE", totalScore: 4 });
  prisma.gamePlayer.count.mockResolvedValue(0);
  prisma.guestPlayer.count.mockResolvedValue(0);
  prisma.$transaction.mockRejectedValue(new Error("Connection lost"));

  expect(await post("/games/game-1/opt-out")).toEqual({ status: 200, body: { message: "Score locked", finalScore: 4 } });

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection lost" }] },
    tags: { game_end: "ALL_OPTED_OUT" },
    user: { id: HOST.id },
  });
});

// As an end over a socket or the last opt-out is reported, so a failed end is found by its tag
test.each([
  ["a host's End", "/games/game-1/end", "HOST_ENDED"],
  ["a host's advance that ends a game everyone has opted out of", "/games/game-1/advance", "ALL_OPTED_OUT"],
])("%s that fails is reported with the end's reason and the host's ID", async (_action, path, reason) => {
  prisma.game.findUnique.mockResolvedValue({ ...GAME, players: [PLAYER] }); // still in progress after the end failed
  prisma.gamePlayer.count.mockResolvedValue(0);
  prisma.guestPlayer.count.mockResolvedValue(0);
  // A fault of its own each time, as Sentry drops an event the same as the one before
  prisma.$transaction.mockRejectedValue(new Error(`Connection lost (${path})`));

  expect((await post(path)).status).toBe(500);

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: `Connection lost (${path})` }] },
    tags: { game_end: reason },
    user: { id: HOST.id },
  });
});

// Reads of the game as the API answers: the game in progress until the end commits, then `after`,
// one by one (a function rejects), and the last of them from then on
function gameReadsAroundTheEnd(...after) {
  let committed = false;
  prisma.$transaction.mockImplementation(async () => { committed = true; return 1; });
  prisma.game.findUnique.mockImplementation(async () => {
    if (!committed) return { ...GAME, players: [PLAYER] };
    const read = after.length > 1 ? after.shift() : after[0];
    return typeof read === "function" ? read() : read;
  });
  prisma.gamePlayer.findFirst.mockResolvedValue({ id: "player-1", status: "ACTIVE", totalScore: 4 });
  prisma.gamePlayer.count.mockResolvedValue(0);
  prisma.guestPlayer.count.mockResolvedValue(0);
}
const ENDED = (reason) => ({ ...GAME, status: "COMPLETED", endReason: reason, players: [PLAYER] });

// Once the end has committed the game has ended, so a fault reading the game it ended is reported
// once, naming the host, and the end is answered as one
test.each([
  ["the host's End", "/games/game-1/end", "HOST_ENDED"],
  ["the host advancing a game everyone has opted out of", "/games/game-1/advance", "ALL_OPTED_OUT"],
])("a fault reading the game %s ended is reported once, and the end answered as one", async (_action, path, reason) => {
  gameReadsAroundTheEnd(() => Promise.reject(new Error(`Connection refused (${path})`)));

  const { status, body } = await post(path);

  expect(status).toBe(200);
  expect(body).toMatchObject({ id: "game-1", status: "COMPLETED", endReason: reason });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: `Connection refused (${path})` }] },
    tags: { game_end: reason },
    user: { id: HOST.id },
  });
});

test("a fault reading the game the last player's opt-out ended is reported once, and the opt-out answered with the score", async () => {
  gameReadsAroundTheEnd(() => Promise.reject(new Error("Connection refused (opt-out)")));

  expect(await post("/games/game-1/opt-out")).toEqual({ status: 200, body: { message: "Score locked", finalScore: 4 } });

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ tags: { game_end: "ALL_OPTED_OUT" }, user: { id: HOST.id } });
});

// The room is told after the end has answered, and a fault reading its results names the host too
test.each([
  ["the host's End", "/games/game-1/end", "HOST_ENDED"],
  ["the host advancing a game everyone has opted out of", "/games/game-1/advance", "ALL_OPTED_OUT"],
])("a fault reading the results for the room after %s is reported with the host's ID", async (_action, path, reason) => {
  gameReadsAroundTheEnd(ENDED(reason), () => Promise.reject(new Error(`Results not read (${path})`)));

  expect((await post(path)).status).toBe(200);

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: `Results not read (${path})` }] },
    tags: { game_end: reason },
    user: { id: HOST.id },
  });
});

// An end that ended nothing (another end had) and can't read the game can't tell how it went
test("an End that ends nothing and then can't read the game fails", async () => {
  prisma.game.findUnique
    .mockResolvedValueOnce(GAME) // the End checks the game is in progress
    .mockImplementation(() => Promise.reject(new Error("Connection refused (nothing ended)")));
  prisma.$transaction.mockResolvedValue(0); // nothing left to end

  expect((await post("/games/game-1/end")).status).toBe(500);
});
