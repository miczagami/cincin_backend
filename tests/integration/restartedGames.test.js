/**
 * Smoke: a restart of the API (a deploy, a crash) in the middle of a multi-device game (#37). The
 * API runs in a child process, so a restart loses everything held in memory: what carries the game
 * on is in the database. Deadlines are moved in the database to fall a few seconds after the
 * restart, as a restart late in a round would find them.
 */
const net = require("net");
const {
  client, createUser, connectSocket, emitAck, nextEvent, record, faultWrites, faultedWriteStarted, holdWrites, clearWriteFault, waitFor, prisma,
} = require("./helpers");
const { startApiProcess } = require("./apiProcess");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz"; // tasting notes include blackberry, cedar, vanilla

// Each server reads the live games again every RESCAN_MS, so it also runs deadlines another
// server set after it started (owner decision on #37)
const { RESCAN_MS, RECONNECT_WINDOW_MS, DRAIN_MS, CLOSE_WRITE_MS } = require("../../src/config/socketServer");

const running = [];
const sockets = [];
afterEach(async () => {
  sockets.splice(0).forEach((s) => s.close());
  await Promise.all(running.splice(0).map((api) => api.stop()));
});

async function startApi() {
  const api = await startApiProcess();
  running.push(api);
  return api;
}

async function connect(url, token) {
  const socket = await connectSocket(url, token);
  sockets.push(socket);
  return socket;
}

/**
 * A multi-device game started on `api`, its round 1 open, with the host and a friend in its room;
 * its round timer `timerSecs` if given.
 */
async function startedGame(api, { timerSecs } = {}) {
  const rest = client(api.url);
  const host = await createUser({ name: "Restart Host" });
  const friend = await createUser({ name: "Restart Friend" });
  const tokens = [await rest.login(host.email), await rest.login(friend.email)];
  const created = await rest.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token: tokens[0] });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await rest.post("/games/join", { gameCode: created.body.gameCode }, { token: tokens[1] })).status).toBe(200);
  // A timer shorter than a game can be made with, so a test sees it run out
  if (timerSecs) await prisma.game.update({ where: { id: gameId }, data: { roundTimerSecs: timerSecs } });
  const players = [await connect(api.url, tokens[0]), await connect(api.url, tokens[1])];
  for (const socket of players) await emitAck(socket, "game:join", { gameId });
  const round1 = nextEvent(players[1], "game:round-start", (d) => d.roundNumber === 1);
  await emitAck(players[0], "game:start", { gameId });
  await round1;
  return { gameId, tokens, players };
}

/** Move the open round's deadline to `ms` from now (negative: overdue). Resolves to the deadline. */
async function roundDeadlineIn(gameId, ms) {
  const { roundTimerSecs } = await prisma.game.findUnique({ where: { id: gameId } });
  const deadline = Date.now() + ms;
  await prisma.game.update({ where: { id: gameId }, data: { roundStartedAt: new Date(deadline - roundTimerSecs * 1000) } });
  return deadline;
}

/**
 * Move the reconnect deadline of a player, `userId`, who left (they disconnected, or their socket
 * closed as the API stopped) to `ms` from now: they left 2 minutes before it. Resolves to the
 * deadline.
 */
async function reconnectDeadlineIn(gameId, userId, ms) {
  const deadline = Date.now() + ms;
  const { count } = await prisma.gamePlayer.updateMany({
    where: { gameId, userId, disconnectedAt: { not: null } },
    data: { disconnectedAt: new Date(deadline - RECONNECT_WINDOW_MS) },
  });
  expect(count).toBe(1);
  return deadline;
}

/**
 * Move the time any player of the game left (if any did) to 2 minutes less 1 s ago, so their
 * reconnect window ends in 1 s.
 */
function leftLongAgo(gameId) {
  return prisma.gamePlayer.updateMany({
    where: { gameId, disconnectedAt: { not: null } },
    data: { disconnectedAt: new Date(Date.now() + 1000 - RECONNECT_WINDOW_MS) },
  });
}

/** Every player opens the game again on `api`, on a new socket. Resolves to their sockets and acks. */
async function rejoin(api, { gameId, tokens }) {
  const players = [];
  for (const token of tokens) players.push(await connect(api.url, token));
  const acks = [];
  for (const socket of players) acks.push(await emitAck(socket, "game:join", { gameId }));
  return { players, acks };
}

/** A connection to `url` that has sent part of a request, as a slow phone would. */
function requestOnItsWay(url) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      socket.write(`GET /health/live HTTP/1.1\r\nHost: ${hostname}\r\n`);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/** When the next `event` matching `predicate` reaches `socket`: resolves to { data, at }. */
function timedEvent(socket, event, predicate, timeoutMs) {
  return nextEvent(socket, event, predicate, timeoutMs).then((data) => ({ data, at: Date.now() }));
}

describe("a restart in the middle of a round", () => {
  test("every player rejoins, and the round reveals at its original deadline", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await before.stop();
    const deadline = await roundDeadlineIn(game.gameId, 4000);

    const after = await startApi();
    const { players, acks } = await rejoin(after, game);
    expect(acks).toEqual([
      expect.objectContaining({ success: true, reconnected: true }),
      expect.objectContaining({ success: true, reconnected: true }),
    ]);
    // The app counts down from the round's deadline, as the server has it
    for (const ack of acks) expect(ack.gameState.game.roundDeadline).toBe(new Date(deadline).toISOString());

    const ownResult = nextEvent(players[0], "game:my-round-result", () => true, 10000);
    const reveals = await Promise.all(players.map((s) => timedEvent(s, "game:round-reveal", (d) => d.roundNumber === 1, 10000)));
    for (const { at } of reveals) {
      expect(at).toBeGreaterThanOrEqual(deadline - 25);
      expect(at).toBeLessThan(deadline + 1500);
    }
    // The host guessed before the restart, and is told how their guess did on the socket they rejoined on
    expect(await ownResult).toMatchObject({ roundNumber: 1, guessText: "blackberry", isCorrect: true });
  }, 30000);
});

describe("a restart after a round's deadline has passed", () => {
  test("reveals the round at once, and the next round starts", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    await roundDeadlineIn(game.gameId, -60000);

    const after = await startApi();
    const startedAt = Date.now();
    const { players } = await rejoin(after, game);

    // The reveal came before anyone was back; the next round starts 3 s after it
    const { at } = await timedEvent(players[0], "game:round-start", (d) => d.roundNumber === 2, 10000);
    expect(at - startedAt).toBeLessThan(4500);
  }, 30000);
});

describe("a restart in the 3 s after a reveal", () => {
  test("still starts the next round", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const revealed = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await revealed;
    await before.stop();

    const after = await startApi();
    const { players } = await rejoin(after, game);

    const round2 = await Promise.all(players.map((s) => timedEvent(s, "game:round-start", (d) => d.roundNumber === 2, 10000)));
    for (const { data, at } of round2) {
      expect(Date.parse(data.deadline) - at).toBeGreaterThan(data.timerSecs * 1000 - 1000);
      expect(Date.parse(data.deadline) - at).toBeLessThanOrEqual(data.timerSecs * 1000);
    }
  }, 30000);
});

describe("a restart between making the next round and opening it", () => {
  test("opens that round", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const revealed = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await revealed;
    await before.stop();
    // The server made round 2, and stopped before it opened it
    await prisma.round.create({ data: { gameId: game.gameId, roundNumber: 2 } });

    const after = await startApi();
    const { players } = await rejoin(after, game);

    await nextEvent(players[0], "game:round-start", (d) => d.roundNumber === 2, 10000);
  }, 30000);
});

describe("the API stopping (SIGTERM) while players are connected", () => {
  test("leaves them active, not disconnected", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    // A request still on its way keeps the API up after SIGTERM (it waits to answer it), long
    // enough for anything the shutdown writes to land
    const request = await requestOnItsWay(before.url);
    const stopped = before.stop();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    request.destroy();
    await stopped;

    const after = await startApi();
    const state = await client(after.url).get(`/games/${game.gameId}/state`, { token: game.tokens[0] });
    expect(state.status).toBe(200);
    expect(state.body.players.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  }, 30000);
});

describe("a restart while a player is disconnected", () => {
  test("freezes them 2 minutes after they disconnected, if they don't come back", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const [hostSocket, friendSocket] = game.players;
    const told = nextEvent(hostSocket, "game:player-disconnected");
    friendSocket.close();
    const { userId: friendId } = await told;
    await before.stop();
    const deadline = await reconnectDeadlineIn(game.gameId, friendId, 4000);

    const after = await startApi();
    const host = await connect(after.url, game.tokens[0]);
    await emitAck(host, "game:join", { gameId: game.gameId });

    const { data, at } = await timedEvent(host, "game:player-frozen", () => true, 10000);
    expect(data.userId).toBe(friendId);
    expect(at).toBeGreaterThanOrEqual(deadline - 25);
    expect(at).toBeLessThan(deadline + 1500);
  }, 30000);
});

// While a deploy rolls, the old and new servers both run for a while: both take the game up, and
// both run its deadlines. The host has a socket on each, so sees what either tells the room.
describe("two servers running the same game's deadlines", () => {
  /** `count` servers started at once, and the game's players rejoined on each. */
  async function startServers(count, game) {
    const apis = await Promise.all(Array.from({ length: count }, () => startApi()));
    const rooms = [];
    for (const api of apis) rooms.push(await rejoin(api, game));
    return { apis, rooms };
  }

  test("reveal the round once, and start the next round once", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    await roundDeadlineIn(game.gameId, 4000);

    const { apis, rooms } = await startServers(2, game);
    const hostSockets = rooms.map(({ players }) => players[0]);
    const reveals = hostSockets.map((s) => record(s, "game:round-reveal"));
    const roundStarts = hostSockets.map((s) => record(s, "game:round-start"));

    await Promise.race(hostSockets.map((s) => nextEvent(s, "game:round-start", (d) => d.roundNumber === 2, 15000)));
    await new Promise((resolve) => setTimeout(resolve, 1500)); // time for a second one to come

    expect(reveals.flat().map((d) => d.roundNumber)).toEqual([1]);
    expect(roundStarts.flat().map((d) => d.roundNumber)).toEqual([2]);
    // Each player was skipped once for the round they didn't guess in
    const state = await client(apis[0].url).get(`/games/${game.gameId}/state`, { token: game.tokens[0] });
    expect(state.body.players.map((p) => p.guessCount)).toEqual([1, 1]);
  }, 40000);

  test("start the next round once after a reveal", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const revealed = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await revealed;
    await before.stop();

    const { apis, rooms } = await startServers(2, game);
    const hostSockets = rooms.map(({ players }) => players[0]);
    const roundStarts = hostSockets.map((s) => record(s, "game:round-start"));

    await Promise.race(hostSockets.map((s) => nextEvent(s, "game:round-start", (d) => d.roundNumber === 2, 15000)));
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(roundStarts.flat().map((d) => d.roundNumber)).toEqual([2]);
    // Starting a round another server has started is no fault
    for (const api of apis) expect(api.output()).not.toMatch(/failed/);
  }, 40000);

  test("don't start a round after one the other server has started already", async () => {
    const api = await startApi();
    const game = await startedGame(api);
    const revealed = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await revealed;
    const roundStarts = record(game.players[0], "game:round-start");
    // In the 3 s after the reveal, the other server has started round 2
    await prisma.round.create({ data: { gameId: game.gameId, roundNumber: 2 } });
    await prisma.game.update({ where: { id: game.gameId }, data: { currentRound: 2, roundStartedAt: new Date() } });

    await new Promise((resolve) => setTimeout(resolve, 4500));

    expect(roundStarts).toEqual([]);
  }, 30000);

  test("start the next round after a reveal by the other server, which then stopped", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    const deadline = await roundDeadlineIn(game.gameId, 3000);
    const after = await startApi();
    const { players } = await rejoin(after, game);
    const round2 = timedEvent(players[0], "game:round-start", (d) => d.roundNumber === 2, 15000);
    // The other server revealed round 1 just before its deadline, and stopped before round 2
    const revealedAt = deadline - 500;
    await prisma.round.updateMany({ where: { gameId: game.gameId, roundNumber: 1 }, data: { endedAt: new Date(revealedAt) } });

    const { at } = await round2;
    expect(at).toBeGreaterThanOrEqual(revealedAt + 3000 - 25);
    expect(at).toBeLessThan(revealedAt + 3000 + 1500);
  }, 30000);

  test("reveal the round once when the last guess comes as its deadline passes", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    await roundDeadlineIn(game.gameId, 3000);
    const after = await startApi();
    const { players } = await rejoin(after, game);
    const reveals = record(players[0], "game:round-reveal");
    await emitAck(players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    // The last guess is in, but held before it is counted, until the deadline has revealed the round
    const release = await holdWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW."roundSubmissions" = 2` });
    try {
      const lastGuess = emitAck(players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
      await faultedWriteStarted();
      await nextEvent(players[0], "game:round-reveal", (d) => d.roundNumber === 1, 10000);
      await release();
      await lastGuess;
    } finally {
      await clearWriteFault();
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));

    expect(reveals.map((d) => d.roundNumber)).toEqual([1]);
  }, 30000);

  test("end the game once for a host who didn't come back", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const [hostSocket, friendSocket] = game.players;
    const told = nextEvent(friendSocket, "game:host-disconnected");
    hostSocket.close();
    await told;
    await before.stop();
    const hostId = (await prisma.game.findUnique({ where: { id: game.gameId } })).hostId;
    await reconnectDeadlineIn(game.gameId, hostId, 4000);

    const apis = await Promise.all([startApi(), startApi()]);
    const friendSockets = [];
    for (const api of apis) {
      const socket = await connect(api.url, game.tokens[1]);
      await emitAck(socket, "game:join", { gameId: game.gameId });
      friendSockets.push(socket);
    }
    const ends = friendSockets.map((s) => record(s, "game:ended"));

    await Promise.race(friendSockets.map((s) => nextEvent(s, "game:ended", () => true, 15000)));
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(ends.flat()).toEqual([expect.objectContaining({ reason: "HOST_DISCONNECTED" })]);
  }, 40000);
});

describe("a deadline whose writes fail after a restart", () => {
  afterEach(() => clearWriteFault());

  test("is reported, and the API carries on", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    await roundDeadlineIn(game.gameId, -1000);
    // The database refuses to end the round, as a dropped connection would
    await faultWrites({ op: "UPDATE", table: "rounds", where: `NEW."gameId" = '${game.gameId}'` });

    const after = await startApi();
    await waitFor(() => /\[WS\] timer failed/.test(after.output()));
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect((await fetch(`${after.url}/health/live`)).status).toBe(200);
    // Once the database writes again, the round is revealed at the next read of the live games
    await clearWriteFault();
    const { players } = await rejoin(after, game);
    await nextEvent(players[0], "game:round-start", (d) => d.roundNumber === 2, RESCAN_MS + 8000);
  }, 40000);
});

// The last round revealed, the game's end keeps failing (#37): the room is told once, and the end
// is tried again at each read of the live games until it goes through
describe("a game whose end keeps failing", () => {
  afterEach(() => clearWriteFault());

  test("tells the room once, and ends the game once the database writes again", async () => {
    const api = await startApi();
    const game = await startedGame(api);
    await prisma.game.update({ where: { id: game.gameId }, data: { maxRounds: 1 } });
    await faultWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'COMPLETED'` });
    const endFailed = record(game.players[0], "game:end-failed");
    const told = nextEvent(game.players[0], "game:end-failed", () => true, 15000);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await told;
    await new Promise((resolve) => setTimeout(resolve, RESCAN_MS + 1500));

    expect(endFailed).toHaveLength(1);
    expect(api.output().match(/\[WS\] endGame failed/g)).toHaveLength(1);
    await clearWriteFault();
    expect(await nextEvent(game.players[0], "game:ended", () => true, RESCAN_MS + 5000)).toMatchObject({ reason: "MAX_ROUNDS_REACHED" });
  }, 60000);
});

// The API stopping while a deadline is running (#37): what it had started is finished before it
// closes, and a player can't take up a seat on it any more
describe("the API stopping while a deadline runs", () => {
  afterEach(() => clearWriteFault());

  test("finishes revealing the round to its players first", async () => {
    const before = await startApi();
    const game = await startedGame(before, { timerSecs: 3 });
    const reveal = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1, 15000);
    const ownResults = game.players.map((socket) => nextEvent(socket, "game:my-round-result", () => true, 15000));
    // The deadline has started skipping who didn't guess when the API is told to stop
    const release = await holdWrites({ op: "INSERT", table: "guesses", where: `NEW."guessText" = '[auto-skip]'` });
    let stopped;
    try {
      await faultedWriteStarted();
      stopped = before.stop();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await release();
    } finally {
      await clearWriteFault();
    }

    expect(await reveal).toMatchObject({ roundNumber: 1 });
    // Each player is told their own result too, as in any reveal
    expect(await Promise.all(ownResults)).toHaveLength(2);
    expect(await stopped).toBe(0);
    const round1 = await prisma.round.findFirst({ where: { gameId: game.gameId, roundNumber: 1 }, include: { guesses: true } });
    expect(round1.guesses.map((g) => g.guessText)).toEqual(["[auto-skip]", "[auto-skip]"]);
  }, 30000);

  test("finishes revealing a round its last guess completed first", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const reveal = nextEvent(game.players[0], "game:round-reveal", (d) => d.roundNumber === 1, 15000);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    // The last guess is being counted when the API is told to stop
    const release = await holdWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW."roundSubmissions" = 2` });
    let stopped;
    try {
      const lastGuess = emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
      await faultedWriteStarted();
      stopped = before.stop();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await release();
      await lastGuess;
    } finally {
      await clearWriteFault();
    }

    expect(await reveal).toMatchObject({ roundNumber: 1 });
    expect(await stopped).toBe(0);
  }, 30000);

  test("finishes a reveal that started while it was finishing another", async () => {
    const before = await startApi();
    const a = await startedGame(before);
    const b = await startedGame(before);
    await emitAck(a.players[0], "game:guess", { gameId: a.gameId, guessText: "blackberry" });
    await emitAck(b.players[0], "game:guess", { gameId: b.gameId, guessText: "blackberry" });
    const bReveal = nextEvent(b.players[0], "game:round-reveal", (d) => d.roundNumber === 1, 15000);
    // Game B's round, its last guess in during the stop, ends slowly
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_slow_rounds() RETURNS trigger AS $$
      BEGIN
        IF NEW."gameId" = '${b.gameId}' AND NEW."endedAt" IS NOT NULL AND OLD."endedAt" IS NULL THEN PERFORM pg_sleep(2); END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe("CREATE TRIGGER test_slow_rounds BEFORE UPDATE ON rounds FOR EACH ROW EXECUTE FUNCTION test_slow_rounds()");
    // Game A's last guess is being counted when the API is told to stop, and is held until game B's
    // last guess, sent during the stop, has been taken
    const release = await holdWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${a.gameId}' AND NEW."roundSubmissions" = 2` });
    let stopped;
    try {
      a.players[1].emit("game:guess", { gameId: a.gameId, guessText: "cedar" }, () => {});
      await faultedWriteStarted();
      stopped = before.stop();
      await waitFor(() => before.output().includes("SIGTERM received"));
      b.players[1].emit("game:guess", { gameId: b.gameId, guessText: "cedar" }, () => {});
      await waitFor(async () => (await prisma.guess.count({ where: { round: { gameId: b.gameId, roundNumber: 1 } } })) === 2);
      await release();
      expect(await bReveal).toMatchObject({ roundNumber: 1 });
      expect(await stopped).toBe(0);
    } finally {
      await release();
      await clearWriteFault();
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS test_slow_rounds ON rounds");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_slow_rounds");
    }
  }, 30000);

  test("stops in time even when what it is finishing holds a player's row, recording the others", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const other = await startedGame(before);
    // A guess's score is being written when the API is told to stop, its player's row locked
    const release = await holdWrites({ op: "UPDATE", table: "game_players", where: `NEW."gameId" = '${game.gameId}' AND NEW."totalScore" <> OLD."totalScore"` });
    try {
      game.players[1].emit("game:guess", { gameId: game.gameId, guessText: "cedar" }, () => {});
      await faultedWriteStarted();
      const stopping = Date.now();
      expect(await before.stop()).toBe(0);
      expect(Date.now() - stopping).toBeLessThan(DRAIN_MS + 4000);
    } finally {
      await release();
      await clearWriteFault();
    }

    // The player whose row was held has left as of the server's last beat; everyone else when it closed
    const rows = await prisma.gamePlayer.findMany({ where: { gameId: { in: [game.gameId, other.gameId] } } });
    const left = (gameId) => rows.filter((p) => p.gameId === gameId).map((p) => p.socketId === null && p.disconnectedAt !== null).sort();
    expect(left(game.gameId)).toEqual([false, true]);
    expect(left(other.gameId)).toEqual([true, true]);
  }, 40000);

  test("records a player whose row another server's write only refers to", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const round = await prisma.round.findFirst({ where: { gameId: game.gameId, roundNumber: 1 } });
    const players = await prisma.gamePlayer.findMany({ where: { gameId: game.gameId } });
    // Another server (a deploy's overlap) is writing a guess for a player here: the guess names their
    // row, which doesn't keep this server from recording their socket closing
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    let inserted;
    const insertedYet = new Promise((resolve) => { inserted = resolve; });
    const writing = prisma.$transaction(async (tx) => {
      await tx.guess.create({ data: { roundId: round.id, gamePlayerId: players[0].id, guessText: "[auto-skip]" } });
      inserted();
      await released;
      throw new Error("rolled back");
    }, { timeout: 30000 }).catch(() => {});
    try {
      await insertedYet;
      expect(await before.stop()).toBe(0);
    } finally {
      release();
      await writing;
    }

    const rows = await prisma.gamePlayer.findMany({ where: { gameId: game.gameId } });
    expect(rows.map((p) => p.socketId === null && p.disconnectedAt !== null)).toEqual([true, true]);
  }, 30000);

  test("stops in time when the database is too slow to record its players' sockets closing", async () => {
    const before = await startApi();
    await startedGame(before);
    const release = await holdWrites({ op: "UPDATE", table: "game_players", where: `NEW."socketId" IS NULL AND NEW."disconnectedAt" IS NOT NULL` });
    try {
      const stopping = Date.now();
      expect(await before.stop()).toBe(0);
      expect(Date.now() - stopping).toBeLessThan(CLOSE_WRITE_MS + 3000);
      expect(before.output()).toContain("[WS] players' sockets closing not recorded");
    } finally {
      await release();
      await clearWriteFault();
    }
  }, 30000);

  test("stops after 10 s, however long what it is finishing takes", async () => {
    const before = await startApi();
    const game = await startedGame(before, { timerSecs: 3 });
    const release = await holdWrites({ op: "INSERT", table: "guesses", where: `NEW."guessText" = '[auto-skip]'` });
    try {
      await faultedWriteStarted();
      const stopping = Date.now();
      expect(await before.stop()).toBe(0);
      expect(Date.now() - stopping).toBeLessThan(DRAIN_MS + 4000);
    } finally {
      await release();
      await clearWriteFault();
    }
  }, 30000);

  test("refuses a player joining as it closes, who then has 2 minutes to join the next server", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    // The API records its players' sockets closing, held until the join has been answered
    const release = await holdWrites({ op: "UPDATE", table: "game_players", where: `NEW."socketId" IS NULL AND NEW."disconnectedAt" IS NOT NULL` });
    let answer;
    let stopped;
    try {
      const back = await connect(before.url, game.tokens[1]);
      stopped = before.stop();
      await faultedWriteStarted();
      const answering = back.timeout(10000).emitWithAck("game:join", { gameId: game.gameId });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await release();
      answer = await answering;
    } finally {
      await clearWriteFault();
    }
    await stopped;

    expect(answer).toEqual({ success: false, error: expect.stringMatching(/restarting/i) });
    const rows = await prisma.gamePlayer.findMany({ where: { gameId: game.gameId } });
    expect(rows.map((p) => [p.status, p.socketId, p.disconnectedAt === null])).toEqual([["ACTIVE", null, false], ["ACTIVE", null, false]]);
  }, 30000);

  test("that can't record its players' sockets closing reports it, and still stops", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await faultWrites({ op: "UPDATE", table: "game_players", where: `NEW."gameId" = '${game.gameId}' AND NEW."socketId" IS NULL` });

    expect(await before.stop()).toBe(0);
    expect(before.output()).toContain("[WS] players' sockets closing not recorded");
  }, 30000);
});

/**
 * Move the last beat of the server the game's players are on to 2 minutes before a deadline `ms`
 * from now, and the game's start (if it has started) a minute before that beat, as a game played
 * for a while before its server stopped. Resolves to the deadline.
 */
async function serverStoppedIn(gameId, ms) {
  const deadline = Date.now() + ms;
  const beatAt = new Date(deadline - RECONNECT_WINDOW_MS);
  const { instanceId } = await prisma.gamePlayer.findFirst({ where: { gameId, instanceId: { not: null } } });
  await prisma.apiInstance.update({ where: { id: instanceId }, data: { beatAt } });
  await prisma.game.updateMany({ where: { id: gameId, startedAt: { not: null } }, data: { startedAt: new Date(beatAt.getTime() - 60000) } });
  return deadline;
}

// A crash (SIGKILL, out of memory) closes no socket and records nothing: each server beats in the
// database, and a player on a server that has stopped beating has left as of its last beat, with 2
// minutes from then to rejoin (owner decision on #37)
describe("players on a server that crashed", () => {
  /** A game on a server that has crashed since, and its players' user IDs: [host, friend]. */
  async function gameOnCrashedServer() {
    const before = await startApi();
    const game = await startedGame(before);
    before.kill("SIGKILL");
    await before.stop();
    const { hostId, players } = await prisma.game.findUnique({ where: { id: game.gameId }, include: { players: true } });
    return { ...game, hostId, friendId: players.find((p) => p.userId !== hostId).userId };
  }

  test("a player who doesn't come back is frozen 2 minutes after its last beat", async () => {
    const game = await gameOnCrashedServer();
    const deadline = await serverStoppedIn(game.gameId, 3000);

    const after = await startApi();
    const host = await connect(after.url, game.tokens[0]);
    await emitAck(host, "game:join", { gameId: game.gameId });

    const { data, at } = await timedEvent(host, "game:player-frozen", () => true, 10000);
    expect(data.userId).toBe(game.friendId);
    expect(at).toBeGreaterThanOrEqual(deadline - 25);
    expect(at).toBeLessThan(deadline + 1500);
  }, 30000);

  test("a host who doesn't come back ends the game (HOST_DISCONNECTED)", async () => {
    const game = await gameOnCrashedServer();
    await serverStoppedIn(game.gameId, 3000);

    const after = await startApi();
    const friend = await connect(after.url, game.tokens[1]);
    const ended = nextEvent(friend, "game:ended", () => true, 10000);
    await emitAck(friend, "game:join", { gameId: game.gameId });

    expect(await ended).toMatchObject({ gameId: game.gameId, reason: "HOST_DISCONNECTED", status: "COMPLETED" });
  }, 30000);

  test("players who rejoin in time play on", async () => {
    const game = await gameOnCrashedServer();
    const deadline = await serverStoppedIn(game.gameId, 3000);

    const after = await startApi();
    const { players } = await rejoin(after, game);
    const frozen = record(players[0], "game:player-frozen");
    const ended = record(players[1], "game:ended");
    await new Promise((resolve) => setTimeout(resolve, deadline + 1500 - Date.now()));

    expect(frozen).toEqual([]);
    expect(ended).toEqual([]);
    const state = await client(after.url).get(`/games/${game.gameId}/state`, { token: game.tokens[0] });
    expect(state.body.players.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  }, 30000);

  test("a player who rejoined after one crash is frozen after the next, from that server's last beat", async () => {
    const game = await gameOnCrashedServer();
    const second = await startApi();
    await rejoin(second, game);
    second.kill("SIGKILL");
    await second.stop();
    const deadline = await serverStoppedIn(game.gameId, 3000);

    const third = await startApi();
    const host = await connect(third.url, game.tokens[0]);
    await emitAck(host, "game:join", { gameId: game.gameId });

    const { data, at } = await timedEvent(host, "game:player-frozen", () => true, 10000);
    expect(data.userId).toBe(game.friendId);
    expect(at).toBeLessThan(deadline + 1500);
  }, 40000);

  test("a player rejoining a server that hasn't yet beaten plays on, once it has", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    // The new server's first beat is held until the players have asked to rejoin
    const release = await holdWrites({ op: "INSERT", table: "api_instances", where: "true" });
    let acks;
    try {
      const after = await startApi();
      const players = [await connect(after.url, game.tokens[0]), await connect(after.url, game.tokens[1])];
      const answering = players.map((socket) => socket.timeout(10000).emitWithAck("game:join", { gameId: game.gameId }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await release();
      acks = await Promise.all(answering);
    } finally {
      await clearWriteFault();
    }

    expect(acks).toEqual([
      expect.objectContaining({ success: true, reconnected: true }),
      expect.objectContaining({ success: true, reconnected: true }),
    ]);
  }, 30000);

  test("a player rejoining a server whose first beat failed plays on, once it beats", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    // The new server's first beat is refused, as a dropped connection would
    await faultWrites({ op: "INSERT", table: "api_instances", where: "true", times: 1 });
    let acks;
    try {
      const after = await startApi();
      await waitFor(() => /\[WS\] live games not read/.test(after.output()));
      ({ acks } = await rejoin(after, game));
    } finally {
      await clearWriteFault();
    }

    expect(acks).toEqual([
      expect.objectContaining({ success: true, reconnected: true }),
      expect.objectContaining({ success: true, reconnected: true }),
    ]);
  }, 30000);

  test("a server that stalled, then beats again, keeps its players", async () => {
    const before = await startApi();
    const game = await startedGame(before);
    const frozen = record(game.players[0], "game:player-frozen");
    before.kill("SIGSTOP");
    let deadline;
    try {
      // Seen from another server, it stopped beating long enough ago that its players' windows
      // end after its next beat
      deadline = await serverStoppedIn(game.gameId, RESCAN_MS + 2000);
      await startApi();
    } finally {
      before.kill("SIGCONT");
    }
    await new Promise((resolve) => setTimeout(resolve, deadline + 7000 - Date.now()));

    expect(frozen).toEqual([]);
    const rows = await prisma.gamePlayer.findMany({ where: { gameId: game.gameId } });
    expect(rows.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  }, 40000);
});


describe("a restart during a pass-the-phone game", () => {
  test("leaves its players as they were: the game is played on one phone, with no deadlines", async () => {
    const api = await startApi();
    const rest = client(api.url);
    const host = await createUser({ name: "Phone Host" });
    const friend = await createUser({ name: "Phone Friend" });
    const hostToken = await rest.login(host.email);
    const created = await rest.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "PASS_THE_PHONE" }, { token: hostToken });
    expect(created.status).toBe(201);
    const gameId = created.body.id;
    expect((await rest.post("/games/join", { gameCode: created.body.gameCode }, { token: await rest.login(friend.email) })).status).toBe(200);
    expect((await rest.post(`/games/${gameId}/start`, undefined, { token: hostToken })).status).toBe(200);
    await api.stop();
    // Marked disconnected long ago, as a socket of the host's that dropped would have
    await prisma.gamePlayer.updateMany({
      where: { gameId, userId: host.id },
      data: { status: "DISCONNECTED", disconnectedAt: new Date(Date.now() - 10 * 60 * 1000) },
    });

    const after = await startApi();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const state = await client(after.url).get(`/games/${gameId}/state`, { token: hostToken });
    expect(state.body.game.status).toBe("IN_PROGRESS");
    expect(state.body.players.map((p) => p.status).sort()).toEqual(["ACTIVE", "DISCONNECTED"]);
  }, 30000);
});

describe("while the old and new servers overlap", () => {
  test("a round the old server opened after the new one started reveals at its deadline", async () => {
    const old = await startApi();
    const game = await startedGame(old);
    const next = await startApi();
    // On the old server, the round is revealed, and round 2 opens there
    const round2 = nextEvent(game.players[0], "game:round-start", (d) => d.roundNumber === 2, 10000);
    await emitAck(game.players[0], "game:guess", { gameId: game.gameId, guessText: "blackberry" });
    await emitAck(game.players[1], "game:guess", { gameId: game.gameId, guessText: "cedar" });
    await round2;
    await old.stop();
    const deadline = await roundDeadlineIn(game.gameId, 2000);

    const { players } = await rejoin(next, game);

    const { at } = await timedEvent(players[0], "game:round-reveal", (d) => d.roundNumber === 2, RESCAN_MS + 8000);
    expect(at).toBeGreaterThanOrEqual(deadline - 25);
    expect(at).toBeLessThan(deadline + RESCAN_MS + 1500);
  }, 60000);

  test("players still on the old server see a round that times out revealed", async () => {
    const old = await startApi();
    const game = await startedGame(old, { timerSecs: 5 });
    await startApi(); // the new server, which nobody has joined yet, takes up the round's deadline
    const [hostSocket] = game.players;
    await emitAck(hostSocket, "game:guess", { gameId: game.gameId, guessText: "blackberry" });

    const ownResult = nextEvent(hostSocket, "game:my-round-result", () => true, 10000);
    await Promise.all(game.players.map((s) => nextEvent(s, "game:round-reveal", (d) => d.roundNumber === 1, 10000)));
    expect(await ownResult).toMatchObject({ roundNumber: 1, guessText: "blackberry" });
  }, 30000);

  test("a player who drops from the old server is frozen once their window has passed", async () => {
    const old = await startApi();
    const game = await startedGame(old);
    const next = await startApi();
    const [hostSocket, friendSocket] = game.players;
    const told = nextEvent(hostSocket, "game:player-disconnected");
    friendSocket.close();
    const { userId: friendId } = await told;
    await old.stop();
    const deadline = await reconnectDeadlineIn(game.gameId, friendId, 2000);

    const host = await connect(next.url, game.tokens[0]);
    await emitAck(host, "game:join", { gameId: game.gameId });

    const { data, at } = await timedEvent(host, "game:player-frozen", () => true, RESCAN_MS + 8000);
    expect(data.userId).toBe(friendId);
    expect(at).toBeLessThan(deadline + RESCAN_MS + 1500);
  }, 60000);
});

describe("a player who has moved to the new server before the old one stops", () => {
  test("plays on", async () => {
    const old = await startApi();
    const game = await startedGame(old);
    const next = await startApi();
    const { players } = await rejoin(next, game);
    const frozen = record(players[0], "game:player-frozen");
    await old.stop();
    // Were the stop to count them as leaving, their 2 minutes would be up in 1 s
    await leftLongAgo(game.gameId);

    await new Promise((resolve) => setTimeout(resolve, RESCAN_MS + 2000));

    expect(frozen).toEqual([]);
    const state = await client(next.url).get(`/games/${game.gameId}/state`, { token: game.tokens[0] });
    expect(state.body.players.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  }, 40000);
});

describe("a lobby whose server stopped", () => {
  test("is started with its players in play, each with a whole window from the start", async () => {
    const before = await startApi();
    const rest = client(before.url);
    const host = await createUser({ name: "Lobby Host" });
    const friend = await createUser({ name: "Lobby Friend" });
    const tokens = [await rest.login(host.email), await rest.login(friend.email)];
    const created = await rest.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token: tokens[0] });
    const gameId = created.body.id;
    expect((await rest.post("/games/join", { gameCode: created.body.gameCode }, { token: tokens[1] })).status).toBe(200);
    for (const token of tokens) await emitAck(await connect(before.url, token), "game:join", { gameId });
    await before.stop();
    await leftLongAgo(gameId);
    // The lobby waited long after its server stopped beating
    await serverStoppedIn(gameId, -60000);

    const after = await startApi();
    const hostSocket = await connect(after.url, tokens[0]);
    await emitAck(hostSocket, "game:join", { gameId });
    const frozen = record(hostSocket, "game:player-frozen");
    await emitAck(hostSocket, "game:start", { gameId });
    await new Promise((resolve) => setTimeout(resolve, RESCAN_MS + 2000));

    expect(frozen).toEqual([]);
  }, 40000);
});

// A player connected when the API stops has 2 minutes from then to rejoin the server that takes
// over, as if they had disconnected (owner decision on #37)
describe("players who don't come back after the API stops", () => {
  /** A game on a server that has stopped since, and its players' user IDs: [host, friend]. */
  async function gameOnStoppedServer() {
    const before = await startApi();
    const game = await startedGame(before);
    await before.stop();
    const { hostId, players } = await prisma.game.findUnique({ where: { id: game.gameId }, include: { players: true } });
    return { ...game, hostId, friendId: players.find((p) => p.userId !== hostId).userId };
  }

  test("a player is frozen 2 minutes after the API stopped", async () => {
    const game = await gameOnStoppedServer();
    const deadline = await reconnectDeadlineIn(game.gameId, game.friendId, 3000);

    const after = await startApi();
    const host = await connect(after.url, game.tokens[0]);
    await emitAck(host, "game:join", { gameId: game.gameId });

    const { data, at } = await timedEvent(host, "game:player-frozen", () => true, 10000);
    expect(data.userId).toBe(game.friendId);
    expect(at).toBeGreaterThanOrEqual(deadline - 25);
    expect(at).toBeLessThan(deadline + 1500);
  }, 30000);

  test("a host ends the game (HOST_DISCONNECTED) 2 minutes after the API stopped", async () => {
    const game = await gameOnStoppedServer();
    await reconnectDeadlineIn(game.gameId, game.hostId, 3000);

    const after = await startApi();
    const friend = await connect(after.url, game.tokens[1]);
    const ended = nextEvent(friend, "game:ended", () => true, 10000);
    await emitAck(friend, "game:join", { gameId: game.gameId });

    expect(await ended).toMatchObject({ gameId: game.gameId, reason: "HOST_DISCONNECTED", status: "COMPLETED" });
  }, 30000);

  test("players who rejoin in time play on", async () => {
    const game = await gameOnStoppedServer();
    const deadline = Math.max(
      await reconnectDeadlineIn(game.gameId, game.hostId, 3000),
      await reconnectDeadlineIn(game.gameId, game.friendId, 3000),
    );

    const after = await startApi();
    const { players } = await rejoin(after, game);
    const frozen = record(players[0], "game:player-frozen");
    const ended = record(players[1], "game:ended");
    await new Promise((resolve) => setTimeout(resolve, deadline + 1500 - Date.now()));

    expect(frozen).toEqual([]);
    expect(ended).toEqual([]);
    const state = await client(after.url).get(`/games/${game.gameId}/state`, { token: game.tokens[0] });
    expect(state.body.players.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  }, 30000);
});
