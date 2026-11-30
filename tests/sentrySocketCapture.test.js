/**
 * Faults in Socket.io handlers reach Sentry, tagged with the event name. Expected
 * rejections (a game that isn't there, a player who isn't the host) don't.
 */
jest.mock("../src/config/database", () => ({
  $transaction: jest.fn(),
  session: { findUnique: jest.fn() },
  game: { findUnique: jest.fn(), update: jest.fn() },
  gamePlayer: { findMany: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
  guestPlayer: { count: jest.fn() },
}));

jest.mock("../src/services/palateProfileService", () => ({ recordGameResults: jest.fn() }));

const http = require("http");
const { io: ioClient } = require("socket.io-client");
const prisma = require("../src/config/database");
const palateProfileService = require("../src/services/palateProfileService");
const { signIn } = require("./signedIn");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const { initSocketServer } = require("../src/config/socketServer");

const USER = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "FREE", ageVerified: true, deletedAt: null };

let httpServer;
let io;
let url;
beforeAll(async () => {
  httpServer = http.createServer();
  io = initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${httpServer.address().port}`;
});
afterAll(async () => {
  io.close();
  await sentry.stop();
});

let consoleOut;
let socket;
beforeEach(async () => {
  consoleOut = captureConsole();
  prisma.gamePlayer.findMany.mockResolvedValue([]);
  const token = signIn(prisma, USER);
  socket = ioClient(url, { auth: { token }, transports: ["websocket"], reconnection: false });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  await sentry.clear();
});
afterEach(() => {
  socket.disconnect();
  consoleOut.restore();
  jest.resetAllMocks();
});

// The host as a player, as the game's results read them
const PLAYER = { userId: USER.id, user: { id: USER.id, displayName: USER.displayName, avatarUrl: null }, totalScore: 4, guesses: [] };

const emit = (event, data) => socket.timeout(2000).emitWithAck(event, data);

// Put the player's socket in the game's room, and record every game:ended it gets from now on. The
// room is told before the server answers the event that ended the game.
function joinRoomAndRecordEnds(gameId) {
  io.in(socket.id).socketsJoin(`game:${gameId}`);
  const ends = [];
  socket.on("game:ended", (data) => ends.push(data));
  return ends;
}

test("a fault in a Socket.io handler is reported, tagged with the event and the player's ID", async () => {
  prisma.game.findUnique.mockRejectedValue(new Error("Connection pool timed out"));

  const ack = await emit("game:join", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error: "Connection pool timed out" });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection pool timed out" }] },
    tags: { ws_event: "game:join" },
    user: { id: USER.id },
  });
});

test("in production a fault's ack tells the player nothing of the error itself; an expected rejection keeps its reason", async () => {
  const config = require("../src/config");
  const savedEnv = config.env;
  config.env = "production";
  try {
    prisma.game.findUnique.mockRejectedValueOnce(new Error("Invalid `prisma.game.findUnique()` invocation: user-7f3a"));
    expect(await emit("game:join", { gameId: "game-1" })).toEqual({ success: false, error: "Internal server error" });

    prisma.game.findUnique.mockResolvedValueOnce(null);
    expect(await emit("game:join", { gameId: "game-2" })).toEqual({ success: false, error: "Game not found" });
  } finally {
    config.env = savedEnv;
  }
});

test("joining a game that isn't there is not reported", async () => {
  prisma.game.findUnique.mockResolvedValue(null);

  const ack = await emit("game:join", { gameId: "missing" });

  expect(ack).toEqual({ success: false, error: "Game not found" });
  expect(await sentry.events()).toEqual([]);
});

test.each([
  ["IN_PROGRESS", "Game already in progress"],
  ["COMPLETED", "Game is not joinable"],
])("joining a game that is %s is not reported", async (status, error) => {
  prisma.game.findUnique.mockResolvedValue({ id: "game-1", status, players: [], guestPlayers: [] });

  const ack = await emit("game:join", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error });
  expect(await sentry.events()).toEqual([]);
});

// A client can send any payload, or none: each is refused as a bad request, and not reported
test.each([
  ["no payload", []],
  ["a null payload", [null]],
  ["a payload that isn't an object", ["game-1"]],
  ["no game ID", [{}]],
  ["a game ID that isn't a string", [{ gameId: { x: "a".repeat(1000) } }]],
  ["a game ID that is only a space", [{ gameId: " " }]],
  ["a game ID that is only a tab", [{ gameId: "\t" }]],
])("an event with %s is refused, and not reported", async (_case, args) => {
  const ack = await socket.timeout(2000).emitWithAck("game:join", ...args);

  expect(ack).toEqual({ success: false, error: "A game ID is required" });
  expect(prisma.game.findUnique).not.toHaveBeenCalled();
  expect(await sentry.events()).toEqual([]);
});

// An empty game ID names no game, so it is refused even by events that never look a game up
test.each(["game:leave", "game:ping"])("%s with an empty game ID is refused", async (event) => {
  const ack = await emit(event, { gameId: "" });

  expect(ack).toEqual({ success: false, error: "A game ID is required" });
  expect(prisma.gamePlayer.updateMany).not.toHaveBeenCalled();
  expect(await sentry.events()).toEqual([]);
});

test("a heartbeat with no payload is refused, and the server carries on", async () => {
  prisma.gamePlayer.updateMany.mockResolvedValue({ count: 1 });

  socket.emit("game:ping"); // no payload and no ack: the handler once threw outside any catch
  const ack = await emit("game:ping", { gameId: "game-1" });

  expect(ack).toEqual({ success: true });
  expect(await sentry.events()).toEqual([]);
});

test("a player who isn't the host ending the game is not reported", async () => {
  prisma.game.findUnique.mockResolvedValue({ id: "game-1", hostId: "someone-else" });

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error: "Only the host can end the game" });
  expect(await sentry.events()).toEqual([]);
});

// As over REST: only a game in progress (or, over sockets, one still in its lobby) can be ended
test.each(["COMPLETED", "EXPIRED", "CANCELLED"])("the host ending a game that is %s is refused, and not reported", async (status) => {
  prisma.game.findUnique.mockResolvedValue({ id: "game-1", hostId: USER.id, status });

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error: "Game is not in progress" });
  expect(prisma.$transaction).not.toHaveBeenCalled();
  expect(await sentry.events()).toEqual([]);
});

test("a fault that keeps the game from ending is reported once, tagged with why it ended and the host's ID", async () => {
  prisma.game.findUnique.mockResolvedValue({ id: "game-1", hostId: USER.id, status: "IN_PROGRESS" });
  // A new error each try: Sentry drops a second report of the same error, which would hide one
  prisma.$transaction.mockImplementation(() => Promise.reject(new Error("Connection pool timed out")));

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error: expect.any(String) });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection pool timed out" }] },
    tags: { game_end: "HOST_ENDED" },
    user: { id: USER.id },
  });
});

test("a fault that keeps the game from ending when the last player opts out is reported, naming that player", async () => {
  prisma.gamePlayer.findFirst.mockResolvedValue({ id: "player-1", status: "ACTIVE", totalScore: 4 });
  prisma.gamePlayer.count.mockResolvedValue(0);
  prisma.guestPlayer.count.mockResolvedValue(0);
  prisma.game.update.mockResolvedValue({ id: "game-1", roundSubmissions: 1, currentRound: 1, players: [] });
  prisma.$transaction.mockImplementation(() => Promise.reject(new Error("Connection pool timed out")));

  const ack = await emit("game:opt-out", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, message: "Score locked", finalScore: 4 });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ tags: { game_end: "ALL_OPTED_OUT" }, user: { id: USER.id } });
});

test("an end whose tries fail, and whose check on the game fails too, reports why the end failed", async () => {
  prisma.game.findUnique
    .mockResolvedValueOnce({ id: "game-1", hostId: USER.id, status: "IN_PROGRESS" })
    .mockImplementation(() => Promise.reject(new Error("Connection refused")));
  prisma.$transaction.mockImplementation(() => Promise.reject(new Error("Connection pool timed out")));

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: false, error: expect.any(String) });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ exception: { values: [{ value: "Connection pool timed out" }] } });
});

// The last player opting out, or another end by the host, can complete the game while this end fails
test("an end whose tries fail while another end completes the game is answered as ended, and not reported", async () => {
  const game = { id: "game-1", hostId: USER.id, status: "IN_PROGRESS" };
  prisma.game.findUnique
    .mockResolvedValueOnce(game) // the host's end finds the game in progress
    // by the time both tries have failed, the other end has ended it
    .mockResolvedValue({ ...game, status: "COMPLETED", endedAt: new Date("2026-11-29T09:30:00Z") });
  prisma.$transaction.mockImplementation(() => Promise.reject(new Error("Connection pool timed out")));
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(await sentry.events()).toEqual([]);
  expect(consoleOut.output()).not.toContain("left in progress");
  // The other end told the room
  expect(ends).toEqual([]);
});

test("a fault that clears when the end is tried again is not reported, and the room is told once", async () => {
  prisma.game.findUnique.mockResolvedValue({
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [], guestPlayers: [],
  });
  prisma.$transaction.mockRejectedValueOnce(new Error("Connection pool timed out")).mockResolvedValue(1);
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(await sentry.events()).toEqual([]);
  expect(ends).toEqual([expect.objectContaining({ gameId: "game-1", reason: "HOST_ENDED" })]);
});

// The first try commits, but its answer is lost on the way back, so the second try finds the game
// already completed: by this end, as its end time shows
test("an end whose first try commits but loses its answer tells the room once, and records palate stats once", async () => {
  const game = {
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [PLAYER], guestPlayers: [],
  };
  let committed = null;
  prisma.game.findUnique.mockImplementation(async () => (committed ? { ...game, ...committed } : game));
  prisma.$transaction
    .mockImplementationOnce(async (end) => end({
      game: {
        updateMany: async ({ data }) => {
          committed = data; // the end lands in the database
          throw new Error("Connection reset by peer"); // and its answer is lost
        },
      },
    }))
    // The second try finds nothing left to end, and the game ended as the first try ended it
    .mockImplementation(async (end) => end({
      game: { updateMany: async () => ({ count: 0 }), findUnique: async () => ({ endedAt: committed.endedAt }) },
    }));
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(ends).toEqual([expect.objectContaining({ gameId: "game-1", reason: "HOST_ENDED" })]);
  expect(palateProfileService.recordGameResults).toHaveBeenCalledTimes(1);
  expect(await sentry.events()).toEqual([]);
});

test("an end that finds the game just ended by another, in the same millisecond, tells the room nothing", async () => {
  const game = { id: "game-1", hostId: USER.id, status: "IN_PROGRESS", bottle: { category: "WINE", tastingNotes: [] }, players: [], guestPlayers: [] };
  let endedAt = null;
  prisma.game.findUnique.mockImplementation(async () => (endedAt ? { ...game, status: "COMPLETED", endedAt } : game));
  // The other end completed the game at the very time this end starts, so this end finds nothing to end
  prisma.$transaction.mockImplementation(async (end) => end({
    game: { updateMany: async ({ data }) => { endedAt = data.endedAt; return { count: 0 }; } },
  }));
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(ends).toEqual([]);
});

// The results name every player, so a room that can't be checked against the game is told none
test("a fault reading the game as its room is told it ended sends no socket the results, and is reported tagged with the end", async () => {
  const game = {
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [PLAYER], guestPlayers: [],
  };
  prisma.game.findUnique
    .mockResolvedValueOnce(game) // the host's end checks the game
    .mockResolvedValueOnce({ ...game, status: "COMPLETED" }) // the end reads the game it ended
    .mockImplementation(() => Promise.reject(new Error("Connection refused"))); // and then the database goes
  prisma.$transaction.mockResolvedValue(1); // the end commits
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(ends).toEqual([{ gameId: "game-1", reason: "HOST_ENDED", results: null }]);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection refused" }] },
    tags: { game_end: "HOST_ENDED" },
    user: { id: USER.id },
  });
});

// The end committed, so the game has ended: the host is told so, the room too, with no results, as
// none were read, and the fault is reported once
test("a fault reading the game the host's end committed tells the host and the room it ended, and is reported once", async () => {
  const game = {
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [PLAYER], guestPlayers: [],
  };
  prisma.game.findUnique
    .mockResolvedValueOnce(game) // the host's end checks the game
    .mockImplementation(() => Promise.reject(new Error("Connection refused after the end"))); // the end commits, and the database goes
  prisma.$transaction.mockResolvedValue(1);
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(ends).toEqual([{ gameId: "game-1", reason: "HOST_ENDED", results: null }]);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Connection refused after the end" }] },
    tags: { game_end: "HOST_ENDED" },
    user: { id: USER.id },
  });
});

// A read that fails once after the end committed is tried again, so the game's palate stats are
// recorded and its room told the results, and nothing is reported
test("a read of the game the host's end committed that fails once is tried again, and the palate stats recorded", async () => {
  const game = {
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [PLAYER], guestPlayers: [],
  };
  prisma.game.findUnique
    .mockResolvedValueOnce(game) // the host's end checks the game
    .mockRejectedValueOnce(new Error("Connection reset after the end")) // the end commits, and its read fails
    .mockResolvedValue({ ...game, status: "COMPLETED" });
  prisma.$transaction.mockResolvedValue(1);
  const ends = joinRoomAndRecordEnds("game-1");

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  expect(palateProfileService.recordGameResults).toHaveBeenCalledTimes(1);
  expect(ends).toEqual([expect.objectContaining({ gameId: "game-1", reason: "HOST_ENDED", results: expect.anything() })]);
  expect(await sentry.events()).toEqual([]);
});

test("a fault recording palate stats after the game has ended is reported, and the host is told the game ended", async () => {
  prisma.game.findUnique.mockResolvedValue({
    id: "game-1", hostId: USER.id, status: "IN_PROGRESS",
    bottle: { category: "WINE", tastingNotes: [] }, players: [PLAYER], guestPlayers: [],
  });
  prisma.$transaction.mockResolvedValue(1); // the end commits
  palateProfileService.recordGameResults.mockImplementation(() => Promise.reject(new Error("Palate write timed out")));

  const ack = await emit("game:end", { gameId: "game-1" });

  expect(ack).toEqual({ success: true, ended: true });
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    exception: { values: [{ value: "Palate write timed out" }] },
    tags: { game_end: "HOST_ENDED" },
    user: { id: USER.id },
  });
});

test("a fault while handling a disconnect is reported", async () => {
  prisma.gamePlayer.findMany.mockRejectedValue(new Error("Connection pool timed out"));

  socket.disconnect();

  const events = await sentry.waitForEvents(1);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ tags: { ws_event: "disconnect" }, user: { id: USER.id } });
});
