/**
 * A host who ends a game still in its lobby, over a socket, cancels it (miczagami/cincin_backend#48):
 * nobody played it, so, as a lobby the sweep cancels (idleGames.test.js), it gets no results, palate
 * stats, standings, awards or Palate Wrapped. Over the API, ending a lobby is refused.
 */
const {
  startServer, client, createUser, connectSocket, emitAck, nextEvent, prisma,
} = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
const sockets = [];

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(async () => {
  sockets.splice(0).forEach((socket) => socket.close());
  await server.close();
});

/**
 * A multi-device lobby made over the API, with its host and a friend in it. Resolves to its ID, its
 * host's and friend's tokens, and a socket of the host's.
 */
async function lobby() {
  const token = await api.login((await createUser({ tier: "PRO" })).email);
  const friendToken = await api.login((await createUser()).email);
  const created = await api.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token });
  expect(created.status).toBe(201);
  expect((await api.post("/games/join", { gameCode: created.body.gameCode }, { token: friendToken })).status).toBe(200);
  const host = await connectSocket(server.url, token);
  sockets.push(host);
  return { gameId: created.body.id, token, friendToken, host };
}

async function statusOf({ gameId, token }) {
  const res = await api.get(`/games/${gameId}/state`, { token });
  expect(res.status).toBe(200);
  return res.body.game.status;
}

const endOverSocket = ({ gameId, host }) => emitAck(host, "game:end", { gameId });

test("a lobby its host ends over a socket is cancelled, with no palate stats recorded", async () => {
  const game = await lobby();

  expect(await endOverSocket(game)).toEqual({ success: true, ended: true });

  expect(await statusOf(game)).toBe("CANCELLED");
  // Unlike a lobby the sweep cancels, it shows its host ended it
  expect((await prisma.game.findUnique({ where: { id: game.gameId }, select: { endReason: true } })).endReason).toBe("HOST_ENDED");
  expect(await prisma.palateSnapshot.count({ where: { gameId: game.gameId } })).toBe(0);
});

// The same checks as for a lobby the sweep cancels (idleGames.test.js)
test("a lobby its host ends shows as cancelled in its players' history, and counts as no game played", async () => {
  const game = await lobby();
  const now = new Date();

  await endOverSocket(game);

  for (const token of [game.token, game.friendToken]) {
    expect((await api.get("/palate/progress", { token })).body.gamesPlayed).toBe(0);
  }
  // Game history and Palate Wrapped are for Pro players, as the host is
  const history = await api.get("/games/history", { token: game.token });
  expect(history.body.map(({ gameId, status }) => ({ gameId, status }))).toEqual([{ gameId: game.gameId, status: "CANCELLED" }]);
  const wrapped = await api.post("/palate/wrapped", { month: now.getMonth(), year: now.getFullYear() }, { token: game.token });
  expect([wrapped.status, wrapped.body.error]).toEqual([400, "No games played in this period."]);
});

test("a club lobby its host ends adds nothing to its club's season standings or awards", async () => {
  const game = await lobby();
  const club = (await api.post("/clubs", { name: `Ended Lobby Club ${Date.now()}`, seasonType: "ROLLING" }, { token: game.token })).body;
  // Approved for the club's season, with points on the board, so only its status keeps it out
  await prisma.game.update({ where: { id: game.gameId }, data: { cellarClubId: club.id, clubApprovalStatus: "APPROVED" } });
  await prisma.gamePlayer.updateMany({ where: { gameId: game.gameId }, data: { totalScore: 40 } });

  await endOverSocket(game);

  expect((await api.get(`/clubs/${club.id}/leaderboard`, { token: game.token })).body.leaderboard).toEqual([]);
  const seasonId = (await api.get(`/clubs/${club.id}`, { token: game.token })).body.activeSeason.id;
  const ended = await api.post(`/clubs/${club.id}/seasons/${seasonId}/end`, undefined, { token: game.token });
  expect(ended.status).toBe(200);
  expect(ended.body.awards).toEqual({});
});

// Told as when a game ends, with no results: nobody played it
test("the lobby's room is told the game has ended, cancelled, with no results", async () => {
  const game = await lobby();
  const friend = await connectSocket(server.url, game.friendToken);
  sockets.push(friend);
  await emitAck(game.host, "game:join", { gameId: game.gameId });
  await emitAck(friend, "game:join", { gameId: game.gameId });
  const told = [game.host, friend].map((socket) => nextEvent(socket, "game:ended"));

  await endOverSocket(game);

  const expected = { gameId: game.gameId, reason: "HOST_ENDED", status: "CANCELLED", results: null };
  expect(await Promise.all(told)).toEqual([expected, expected]);
});

// Unchanged by #48: a game that was played is completed, and counts toward its players' palates
test("a game in progress its host ends over a socket is completed, with palate stats recorded", async () => {
  const game = await lobby();
  await emitAck(game.host, "game:join", { gameId: game.gameId });
  await emitAck(game.host, "game:start", { gameId: game.gameId });
  await emitAck(game.host, "game:guess", { gameId: game.gameId, guessText: "blackberry" });

  expect(await endOverSocket(game)).toEqual({ success: true, ended: true });

  expect(await statusOf(game)).toBe("COMPLETED");
  expect(await prisma.palateSnapshot.count({ where: { gameId: game.gameId } })).toBe(1);
  expect((await api.get("/palate/progress", { token: game.token })).body.gamesPlayed).toBe(1);
});
