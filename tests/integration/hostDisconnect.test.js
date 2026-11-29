/**
 * Smoke: the host disconnects from a multi-device game and doesn't come back in time, so the
 * server ends the game (#15). The reconnect window is shortened from 2 minutes.
 */
const { startServer, client, createUser, connectSocket, emitAck, nextEvent, prisma } = require("./helpers");

let server;
let api;

beforeAll(async () => {
  server = await startServer({ reconnectWindowMs: 300 });
  api = client(server.url);
});
afterAll(() => server.close());

// The database refuses to complete `gameId`, as a dropped connection would, until stopFailingEnds
async function failEnds(gameId) {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_fail_game_end() RETURNS trigger AS $$
    BEGIN
      IF NEW.id = '${gameId}' AND NEW.status = 'COMPLETED' THEN
        RAISE EXCEPTION 'game end failed';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_fail_game_end BEFORE UPDATE ON games
    FOR EACH ROW EXECUTE FUNCTION test_fail_game_end()`);
}
async function stopFailingEnds() {
  await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS test_fail_game_end ON games");
  await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_fail_game_end");
}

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

// Every `event` the socket receives from now on
function record(socket, event) {
  const received = [];
  socket.on(event, (data) => received.push(data));
  return received;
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
