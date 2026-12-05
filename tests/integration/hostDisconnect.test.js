/**
 * Smoke: the host disconnects from a multi-device game and doesn't come back in time, so the
 * server ends the game (#15). The reconnect window is shortened from 2 minutes, but for the API
 * restarted in a child process.
 */
const {
  startServer, client, createUser, connectSocket, emitAck, nextEvent, record, faultWrites, holdWrites, faultedWriteStarted,
  writeWaitingForRow, clearWriteFault, prisma,
} = require("./helpers");
const { startApiProcess } = require("./apiProcess");
const { RECONNECT_WINDOW_MS } = require("../../src/config/socketServer");

let server;
let api;

// The reconnect window here, long enough for a player to come back well within it
const WINDOW_MS = 1000;

beforeAll(async () => {
  server = await startServer({ reconnectWindowMs: WINDOW_MS });
  api = client(server.url);
});
afterAll(() => server.close());

// The database refuses to complete `gameId`, as a dropped connection would, until clearWriteFault
const failEnds = (gameId) => faultWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${gameId}' AND NEW.status = 'COMPLETED'` });

/**
 * A started multi-device game with the host and a friend in its room over sockets, on the suite's
 * server, or the one at `url`.
 */
async function startSocketGame({ url = server.url } = {}) {
  const rest = url === server.url ? api : client(url);
  const host = await createUser({ name: "Gone Host" });
  const friend = await createUser({ name: "Left Friend" });
  const hostToken = await rest.login(host.email);
  const friendToken = await rest.login(friend.email);
  const bottle = await prisma.bottle.create({ data: { name: `Host Gone Shiraz ${Date.now()}`, category: "WINE" } });
  const created = await rest.post("/games", { bottleId: bottle.id, multiplayerType: "MULTI_DEVICE" }, { token: hostToken });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await rest.post("/games/join", { gameCode: created.body.gameCode }, { token: friendToken })).status).toBe(200);

  const hostSocket = await connectSocket(url, hostToken);
  const friendSocket = await connectSocket(url, friendToken);
  await emitAck(hostSocket, "game:join", { gameId });
  await emitAck(friendSocket, "game:join", { gameId });
  expect((await rest.post(`/games/${gameId}/start`, undefined, { token: hostToken })).status).toBe(200);
  return { gameId, hostToken, friendToken, hostSocket, friendSocket };
}

describe("the host gone from a game whose end then fails", () => {
  test("is told the end failed when they come back, until the game ends", async () => {
    const { gameId, hostToken, hostSocket, friendSocket } = await startSocketGame();
    const sockets = [friendSocket];
    try {
      await failEnds(gameId);
      // The host's window passes, and the server's end of the game fails on every try
      const roomToldEndFailed = nextEvent(friendSocket, "game:end-failed");
      hostSocket.close();
      await roomToldEndFailed;

      // The host comes back (a reload, or the app reopened), and is told, so the app can offer End Game
      expect(await server.comeBack(hostToken, gameId)).toEqual([{ gameId, error: expect.any(String) }]);

      // Once a later end succeeds, coming back tells them nothing
      await clearWriteFault();
      expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(200);
      expect(await server.comeBack(hostToken, gameId)).toEqual([]);
    } finally {
      await clearWriteFault();
      sockets.forEach((s) => s.close());
      server.closeComeBacks();
    }
  });
});

describe("coming back to a game whose end failed", () => {
  const sockets = [];
  afterEach(async () => {
    await clearWriteFault();
    sockets.splice(0).forEach((s) => s.close());
    server.closeComeBacks();
  });

  // The host's window passes, and the server's end of the game fails on every try
  async function hostGoneAndEndFailed() {
    const game = await startSocketGame();
    sockets.push(game.friendSocket);
    await failEnds(game.gameId);
    const roomToldEndFailed = nextEvent(game.friendSocket, "game:end-failed");
    game.hostSocket.close();
    await roomToldEndFailed;
    return game;
  }

  test("after the host's own End failed, which was answered, the host is told nothing", async () => {
    const { gameId, hostToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket, friendSocket);
    await failEnds(gameId);
    expect(await hostSocket.timeout(10000).emitWithAck("game:end", { gameId })).toEqual({ success: false, error: expect.any(String) });

    expect(await server.comeBack(hostToken, gameId)).toEqual([]);
  });

  test("someone who is not in the game is told nothing", async () => {
    const { gameId } = await hostGoneAndEndFailed();
    const stranger = await createUser({ name: "Nosy Stranger" });

    expect(await server.comeBack(await api.login(stranger.email), gameId)).toEqual([]);
  });

  test("once the game has ended after all, nobody is told, even should it be in progress again", async () => {
    const { gameId, hostToken } = await hostGoneAndEndFailed();
    // An end committed though its answer was lost, so the server never saw it complete the game
    await clearWriteFault();
    await prisma.game.update({ where: { id: gameId }, data: { status: "COMPLETED", endedAt: new Date() } });

    expect(await server.comeBack(hostToken, gameId)).toEqual([]);
    // Nothing is left to tell: the failed end was forgotten when the game was seen ended
    await prisma.game.update({ where: { id: gameId }, data: { status: "IN_PROGRESS", endedAt: null } });
    expect(await server.comeBack(hostToken, gameId)).toEqual([]);
  });
});

describe("a player who comes back within their window", () => {
  const sockets = [];
  afterEach(() => {
    sockets.splice(0).forEach((s) => s.close());
    server.closeComeBacks();
  });

  test("a host back in time keeps the game going", async () => {
    const { gameId, hostToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(friendSocket);
    const ended = record(friendSocket, "game:ended");
    const told = nextEvent(friendSocket, "game:host-disconnected");
    hostSocket.close();
    await told;
    await server.comeBack(hostToken, gameId);

    await new Promise((resolve) => setTimeout(resolve, 2 * WINDOW_MS));

    expect(ended).toEqual([]);
    expect((await api.get(`/games/${gameId}/state`, { token: hostToken })).body.game.status).toBe("IN_PROGRESS");
  });

  test("a host who reloads (a new socket joins, then the old one drops) is still in the game", async () => {
    const { gameId, hostToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(friendSocket);
    const toldGone = record(friendSocket, "game:host-disconnected");
    const ended = record(friendSocket, "game:ended");
    const reloaded = await connectSocket(server.url, hostToken);
    sockets.push(reloaded);
    await emitAck(reloaded, "game:join", { gameId });
    hostSocket.close();

    await new Promise((resolve) => setTimeout(resolve, 2 * WINDOW_MS));

    expect(toldGone).toEqual([]);
    expect(ended).toEqual([]);
    const state = await api.get(`/games/${gameId}/state`, { token: hostToken });
    expect(state.body.game.status).toBe("IN_PROGRESS");
    expect(state.body.players.map((p) => p.status)).toEqual(["ACTIVE", "ACTIVE"]);
  });

  test("who then leaves again gets a whole window from when they left again", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket);
    const frozen = record(hostSocket, "game:player-frozen");
    let told = nextEvent(hostSocket, "game:player-disconnected");
    friendSocket.close();
    const first = await told;
    const back = await connectSocket(server.url, friendToken);
    await emitAck(back, "game:join", { gameId });
    // Gone again, past half the first window: frozen only a whole window after this
    await new Promise((resolve) => setTimeout(resolve, 0.6 * WINDOW_MS));
    told = nextEvent(hostSocket, "game:player-disconnected");
    back.close();
    const again = await told;

    await nextEvent(hostSocket, "game:player-frozen", () => true, 3 * WINDOW_MS);
    const at = Date.now();
    expect(Date.parse(again.reconnectDeadline) - Date.parse(first.reconnectDeadline)).toBeGreaterThanOrEqual(0.6 * WINDOW_MS);
    expect(at).toBeGreaterThanOrEqual(Date.parse(again.reconnectDeadline));
    expect(frozen).toHaveLength(1);
  });
});

// A player out of the game (frozen, or opted out) has no place to come back to (#37): their row
// says so, as their missing reconnect timer did before
describe("a player out of the game", () => {
  const sockets = [];
  afterEach(() => sockets.splice(0).forEach((s) => s.close()));

  async function joinsAgain(gameId, token, roomSocket) {
    const back = await connectSocket(server.url, token);
    sockets.push(back);
    const toldBack = record(roomSocket, "game:player-reconnected");
    const answer = await back.timeout(10000).emitWithAck("game:join", { gameId });
    return { answer, toldBack };
  }

  test("frozen once their window passed, can't join the game again", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket);
    const frozen = nextEvent(hostSocket, "game:player-frozen");
    friendSocket.close();
    await frozen;

    const { answer, toldBack } = await joinsAgain(gameId, friendToken, hostSocket);

    expect(answer).toEqual({ success: false, error: "Game already in progress" });
    expect(toldBack).toEqual([]);
    const rows = await prisma.gamePlayer.findMany({ where: { gameId, status: "FROZEN" } });
    expect(rows).toEqual([expect.objectContaining({ socketId: null })]);
  });

  test("frozen, can't score with a guess", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket);
    const frozen = nextEvent(hostSocket, "game:player-frozen");
    friendSocket.close();
    await frozen;
    const back = await connectSocket(server.url, friendToken);
    sockets.push(back);

    expect(await back.timeout(10000).emitWithAck("game:guess", { gameId, guessText: "blackberry" }))
      .toEqual({ success: false, error: "Your score is frozen" });
    const rows = await prisma.gamePlayer.findMany({ where: { gameId, status: "FROZEN" }, include: { guesses: true } });
    expect(rows).toEqual([expect.objectContaining({ totalScore: 0, guesses: [] })]);
  });

  test("frozen while their guess was being scored, doesn't score it", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket);
    // The friend's guess has passed every check and is being written (a slow AI, a slow database)
    const release = await holdWrites({ op: "INSERT", table: "guesses", where: `NEW."guessText" = 'racer'` });
    let answer;
    try {
      answer = api.post(`/games/${gameId}/guess`, { guessText: "racer" }, { token: friendToken });
      await faultedWriteStarted();
      const frozen = nextEvent(hostSocket, "game:player-frozen");
      friendSocket.close();
      await frozen;
    } finally {
      await release();
      await clearWriteFault();
    }

    expect(await answer).toMatchObject({ status: 400, body: { error: "Your score is frozen" } });
    const rows = await prisma.gamePlayer.findMany({ where: { gameId, status: "FROZEN" }, include: { guesses: true } });
    expect(rows).toEqual([expect.objectContaining({ totalScore: 0, guesses: [] })]);
  });

  test("frozen, can't opt out", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket);
    const frozen = nextEvent(hostSocket, "game:player-frozen");
    friendSocket.close();
    await frozen;
    const back = await connectSocket(server.url, friendToken);
    sockets.push(back);
    const toldOptedOut = record(hostSocket, "game:player-opted-out");

    expect(await back.timeout(10000).emitWithAck("game:opt-out", { gameId }))
      .toEqual({ success: false, error: "Your score is frozen" });
    expect(toldOptedOut).toEqual([]);
    expect(await prisma.gamePlayer.count({ where: { gameId, status: "FROZEN" } })).toBe(1);
  });

  test("opting out twice at once, is told the second time they already opted out", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket, friendSocket);
    // The first opt-out is being written when the second (a double tap) reads the player still in
    const release = await holdWrites({ op: "UPDATE", table: "game_players", where: `NEW."gameId" = '${gameId}' AND NEW.status = 'OPTED_OUT'` });
    let first;
    let second;
    try {
      first = api.post(`/games/${gameId}/opt-out`, {}, { token: friendToken });
      await faultedWriteStarted();
      second = api.post(`/games/${gameId}/opt-out`, {}, { token: friendToken });
      await writeWaitingForRow();
    } finally {
      await release();
      await clearWriteFault();
    }

    expect(await first).toMatchObject({ status: 200, body: { message: "Score locked" } });
    expect(await second).toMatchObject({ status: 400, body: { error: "Already opted out" } });
  });

  test("frozen while their opt-out was being written, is told their score is frozen", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket, friendSocket);
    const friend = await prisma.gamePlayer.findFirst({ where: { gameId, socketId: friendSocket.id } });
    // The friend's row is held while their opt-out, which read them still in, waits to write it; the
    // freeze lands first
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    let locked;
    const lockedYet = new Promise((resolve) => { locked = resolve; });
    const freezing = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM game_players WHERE id = ${friend.id} FOR UPDATE`;
      locked();
      await released;
      await tx.gamePlayer.update({ where: { id: friend.id }, data: { status: "FROZEN", socketId: null } });
    }, { timeout: 30000 });
    let answer;
    try {
      await lockedYet;
      answer = api.post(`/games/${gameId}/opt-out`, {}, { token: friendToken });
      await writeWaitingForRow();
    } finally {
      release();
      await freezing;
    }

    expect(await answer).toMatchObject({ status: 400, body: { error: "Your score is frozen" } });
    expect(await prisma.gamePlayer.findUnique({ where: { id: friend.id } })).toMatchObject({ status: "FROZEN" });
  });

  test("opted out, can't join the game again", async () => {
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame();
    sockets.push(hostSocket, friendSocket);
    expect(await emitAck(friendSocket, "game:opt-out", { gameId })).toMatchObject({ success: true });

    const { answer, toldBack } = await joinsAgain(gameId, friendToken, hostSocket);

    expect(answer).toEqual({ success: false, error: "Game already in progress" });
    expect(toldBack).toEqual([]);
  });
});

// The API restarts (a deploy, a crash) while the host is away: the new server has only the database
// to go on (#37)
describe("the host gone when the API restarts", () => {
  const running = [];
  const opened = [];
  afterEach(async () => {
    opened.splice(0).forEach((s) => s.close());
    await Promise.all(running.splice(0).map((api) => api.stop()));
  });

  test("still ends the game (HOST_DISCONNECTED) once their 2 minutes have passed", async () => {
    const before = await startApiProcess();
    running.push(before);
    const { gameId, friendToken, hostSocket, friendSocket } = await startSocketGame({ url: before.url });
    opened.push(hostSocket, friendSocket);
    const told = nextEvent(friendSocket, "game:host-disconnected");
    hostSocket.close();
    await told;
    await before.stop();
    // They left 2 minutes before a deadline 3 s from now
    await prisma.gamePlayer.updateMany({
      where: { gameId, status: "DISCONNECTED" },
      data: { disconnectedAt: new Date(Date.now() + 3000 - RECONNECT_WINDOW_MS) },
    });

    const after = await startApiProcess();
    running.push(after);
    const friend = await connectSocket(after.url, friendToken);
    opened.push(friend);
    const ended = nextEvent(friend, "game:ended", () => true, 10000);
    await emitAck(friend, "game:join", { gameId });

    expect(await ended).toMatchObject({ gameId, reason: "HOST_DISCONNECTED", status: "COMPLETED" });
  }, 30000);
});
