/**
 * Smoke: a restart of the API (a deploy, a crash) in the middle of a multi-device game (#37). The
 * API runs in a child process, so a restart loses everything held in memory: what carries the game
 * on is in the database. Deadlines are moved in the database to fall a few seconds after the
 * restart, as a restart late in a round would find them.
 */
const net = require("net");
const { client, createUser, connectSocket, emitAck, nextEvent, prisma } = require("./helpers");
const { startApiProcess } = require("./apiProcess");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz"; // tasting notes include blackberry, cedar, vanilla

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

/** A multi-device game started on `api`, its round 1 open, with the host and a friend in its room. */
async function startedGame(api) {
  const rest = client(api.url);
  const host = await createUser({ name: "Restart Host" });
  const friend = await createUser({ name: "Restart Friend" });
  const tokens = [await rest.login(host.email), await rest.login(friend.email)];
  const created = await rest.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token: tokens[0] });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await rest.post("/games/join", { gameCode: created.body.gameCode }, { token: tokens[1] })).status).toBe(200);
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
 * Move the reconnect deadline of a disconnected player, `userId`, to `ms` from now: they
 * disconnected 2 minutes before it. Resolves to the deadline.
 */
async function reconnectDeadlineIn(gameId, userId, ms) {
  const deadline = Date.now() + ms;
  const { count } = await prisma.gamePlayer.updateMany({
    where: { gameId, userId, status: "DISCONNECTED" },
    data: { disconnectedAt: new Date(deadline - 2 * 60 * 1000) },
  });
  expect(count).toBe(1);
  return deadline;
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
    await before.stop();
    const deadline = await roundDeadlineIn(game.gameId, 4000);

    const after = await startApi();
    const { players, acks } = await rejoin(after, game);
    expect(acks).toEqual([
      expect.objectContaining({ success: true, reconnected: true }),
      expect.objectContaining({ success: true, reconnected: true }),
    ]);

    const reveals = await Promise.all(players.map((s) => timedEvent(s, "game:round-reveal", (d) => d.roundNumber === 1, 10000)));
    for (const { at } of reveals) {
      expect(at).toBeGreaterThanOrEqual(deadline - 25);
      expect(at).toBeLessThan(deadline + 1500);
    }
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

    const round2 = await Promise.all(players.map((s) => nextEvent(s, "game:round-start", (d) => d.roundNumber === 2, 10000)));
    expect(round2).toHaveLength(2);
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
