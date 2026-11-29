/**
 * Smoke: the host disconnects from a multi-device game and doesn't come back in time, so the
 * server ends the game (#15). The reconnect window is shortened from 2 minutes.
 */
const {
  startServer, client, createUser, connectSocket, emitAck, nextEvent, record, faultWrites, clearWriteFault, prisma,
} = require("./helpers");

let server;
let api;

beforeAll(async () => {
  server = await startServer({ reconnectWindowMs: 300 });
  api = client(server.url);
});
afterAll(() => server.close());

// The database refuses to complete `gameId`, as a dropped connection would, until stopFailingEnds
const failEnds = (gameId) => faultWrites({ write: "UPDATE ON games", where: `NEW.id = '${gameId}' AND NEW.status = 'COMPLETED'` });
const stopFailingEnds = clearWriteFault;

/** A started multi-device game with the host and a friend in its room over sockets. */
async function startSocketGame() {
  const host = await createUser({ name: "Gone Host" });
  const friend = await createUser({ name: "Left Friend" });
  const hostToken = await api.login(host.email);
  const friendToken = await api.login(friend.email);
  const bottle = await prisma.bottle.create({ data: { name: `Host Gone Shiraz ${Date.now()}`, category: "WINE" } });
  const created = await api.post("/games", { bottleId: bottle.id, multiplayerType: "MULTI_DEVICE" }, { token: hostToken });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await api.post("/games/join", { gameCode: created.body.gameCode }, { token: friendToken })).status).toBe(200);

  const hostSocket = await connectSocket(server.url, hostToken);
  const friendSocket = await connectSocket(server.url, friendToken);
  await emitAck(hostSocket, "game:join", { gameId });
  await emitAck(friendSocket, "game:join", { gameId });
  expect((await api.post(`/games/${gameId}/start`, undefined, { token: hostToken })).status).toBe(200);
  return { gameId, hostToken, hostSocket, friendSocket };
}

describe("the host gone from a game whose end then fails", () => {
  test("is told the end failed when they come back, until the game ends", async () => {
    const { gameId, hostToken, hostSocket, friendSocket } = await startSocketGame();
    const sockets = [friendSocket];
    try {
      await failEnds(gameId);
      // The host's window passes, and the server's end of the game fails on both tries
      const roomToldEndFailed = nextEvent(friendSocket, "game:end-failed");
      hostSocket.close();
      await roomToldEndFailed;

      // The host comes back (a reload, or the app reopened), and is told, so the app can offer End Game
      const back = await connectSocket(server.url, hostToken);
      sockets.push(back);
      const hostToldEndFailed = record(back, "game:end-failed");
      await back.timeout(10000).emitWithAck("game:join", { gameId });
      expect(hostToldEndFailed).toEqual([{ gameId, error: expect.any(String) }]);

      // Once a later end succeeds, coming back tells them nothing
      await stopFailingEnds();
      expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(200);
      const again = await connectSocket(server.url, hostToken);
      sockets.push(again);
      const toldAgain = record(again, "game:end-failed");
      await again.timeout(10000).emitWithAck("game:join", { gameId });
      expect(toldAgain).toEqual([]);
    } finally {
      await stopFailingEnds();
      sockets.forEach((s) => s.close());
    }
  });
});

describe("coming back to a game whose end failed", () => {
  const sockets = [];
  afterEach(async () => {
    await stopFailingEnds();
    sockets.splice(0).forEach((s) => s.close());
  });

  // A player opens the game again on a new socket; resolves to the game:end-failed it is told
  async function comeBack(token, gameId) {
    const socket = await connectSocket(server.url, token);
    sockets.push(socket);
    const told = record(socket, "game:end-failed");
    await socket.timeout(10000).emitWithAck("game:join", { gameId });
    return told;
  }

  // The host's window passes, and the server's end of the game fails on both tries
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

    expect(await comeBack(hostToken, gameId)).toEqual([]);
  });

  test("someone who is not in the game is told nothing", async () => {
    const { gameId } = await hostGoneAndEndFailed();
    const stranger = await createUser({ name: "Nosy Stranger" });

    expect(await comeBack(await api.login(stranger.email), gameId)).toEqual([]);
  });

  test("once the game has ended after all, nobody is told, even should it be in progress again", async () => {
    const { gameId, hostToken } = await hostGoneAndEndFailed();
    // An end committed though its answer was lost, so the server never saw it complete the game
    await stopFailingEnds();
    await prisma.game.update({ where: { id: gameId }, data: { status: "COMPLETED", endedAt: new Date() } });

    expect(await comeBack(hostToken, gameId)).toEqual([]);
    // Nothing is left to tell: the failed end was forgotten when the game was seen ended
    await prisma.game.update({ where: { id: gameId }, data: { status: "IN_PROGRESS", endedAt: null } });
    expect(await comeBack(hostToken, gameId)).toEqual([]);
  });
});
