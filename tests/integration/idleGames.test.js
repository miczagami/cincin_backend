/**
 * The hourly sweep that ends multi-device games left in progress with nothing running them: after a
 * restart, no round timer is armed and players can't rejoin, so only the host could end the game
 * (miczagami/cincin_backend#36). The sweep runs at `now`, a time ahead of the clock, so a game made
 * now has been idle for as long as the test says.
 */
const {
  startServer, client, createUser, newGameCode, connectSocket, emitAck, faultWrites, faultedWriteStarted,
  clearWriteFault, prisma,
} = require("./helpers");
const { expireIdleGames } = require("../../src/jobs/cronScheduler");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";
const MINUTE = 60 * 1000;

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

/** The sweep, run `idleFor` ms from now. */
const sweepAfter = (idleFor) => expireIdleGames({ now: new Date(Date.now() + idleFor) });

/**
 * A game in the database with nothing for it in this process, as after a restart: a multi-device
 * game in its first round, unless `data` says otherwise. Resolves to its ID, its host's token, and
 * the IDs of its first round and of the host as its player.
 */
async function strandedGame(data = {}) {
  const host = await createUser({ tier: "PRO" });
  const token = await api.login(host.email);
  const game = await prisma.game.create({
    data: {
      hostId: host.id,
      bottleId: BOTTLE_ID,
      gameCode: newGameCode(),
      status: "IN_PROGRESS",
      multiplayerType: "MULTI_DEVICE",
      startedAt: new Date(),
      currentRound: 1,
      roundStartedAt: new Date(),
      players: { create: { userId: host.id } },
      rounds: { create: { roundNumber: 1 } },
      ...data,
    },
    include: { rounds: true, players: true },
  });
  return { gameId: game.id, token, roundId: game.rounds[0]?.id, playerId: game.players[0].id };
}

async function statusOf({ gameId, token }) {
  const res = await api.get(`/games/${gameId}/state`, { token });
  expect(res.status).toBe(200);
  return res.body.game.status;
}

test("a multi-device game idle for 31 minutes is expired, and ends when the sweep runs", async () => {
  const game = await strandedGame();
  const now = new Date(Date.now() + 31 * MINUTE);

  await expireIdleGames({ now });

  expect(await statusOf(game)).toBe("EXPIRED");
  // How it ended shows nowhere else: no reason, as nothing in the game ended it
  expect(await prisma.game.findUnique({ where: { id: game.gameId }, select: { endedAt: true, endReason: true } }))
    .toEqual({ endedAt: now, endReason: null });
});

test("a multi-device game idle for 29 minutes is left in progress", async () => {
  const game = await strandedGame();

  await sweepAfter(29 * MINUTE);

  expect(await statusOf(game)).toBe("IN_PROGRESS");
});

test("a pass-the-phone game idle for an hour is left in progress: its state is all in the database", async () => {
  const game = await strandedGame({ multiplayerType: "PASS_THE_PHONE", roundStartedAt: null });

  await sweepAfter(60 * MINUTE);

  expect(await statusOf(game)).toBe("IN_PROGRESS");
});

test("lobby, completed and cancelled multi-device games are left as they are", async () => {
  const games = [];
  for (const status of ["LOBBY", "COMPLETED", "CANCELLED"]) games.push(await strandedGame({ status }));

  await sweepAfter(60 * MINUTE);

  expect(await Promise.all(games.map(statusOf))).toEqual(["LOBBY", "COMPLETED", "CANCELLED"]);
});

// A guess over REST doesn't write the game itself, so a game last changed long ago can still be in play
test("a guess in the last 30 minutes keeps a game in progress, however long ago the game last changed", async () => {
  const game = await strandedGame({ updatedAt: new Date(Date.now() - 40 * MINUTE) });
  await prisma.guess.create({ data: { roundId: game.roundId, gamePlayerId: game.playerId, guessText: "plum" } });

  await sweepAfter(MINUTE);

  expect(await statusOf(game)).toBe("IN_PROGRESS");
});

// A round's reveal writes the round, not the game, and the next round starts 3 seconds later: a
// restart in that gap leaves the reveal as the game's last activity
test("a round revealed in the last 30 minutes keeps a game in progress, however long ago the game last changed", async () => {
  const game = await strandedGame({ updatedAt: new Date(Date.now() - 40 * MINUTE) });
  await prisma.round.update({ where: { id: game.roundId }, data: { endedAt: new Date() } });

  await sweepAfter(MINUTE);

  expect(await statusOf(game)).toBe("IN_PROGRESS");
});

// Its round timers and reconnect windows run here, so it isn't stuck, however slow its players are
test("a game with players in its room on this server is left in progress, however long it has been idle", async () => {
  const token = await api.login((await createUser()).email);
  const friendToken = await api.login((await createUser()).email);
  const created = await api.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await api.post("/games/join", { gameCode: created.body.gameCode }, { token: friendToken })).status).toBe(200);
  const socket = await connectSocket(server.url, token);
  try {
    await emitAck(socket, "game:join", { gameId });
    expect((await api.post(`/games/${gameId}/start`, undefined, { token })).status).toBe(200);

    await sweepAfter(60 * MINUTE);

    expect(await statusOf({ gameId, token })).toBe("IN_PROGRESS");
  } finally {
    await api.post(`/games/${gameId}/end`, undefined, { token });
    socket.close();
  }
});

test("a game its host ends while the sweep runs keeps the host's end", async () => {
  const game = await strandedGame();
  // The host's end is slow to write, so the sweep comes while it is still running
  await faultWrites({
    op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'COMPLETED'`,
    afterSeconds: 1, refuse: false,
  });
  try {
    const hostEnd = api.post(`/games/${game.gameId}/end`, undefined, { token: game.token });
    await faultedWriteStarted();

    await sweepAfter(31 * MINUTE);

    expect((await hostEnd).status).toBe(200);
  } finally {
    await clearWriteFault();
  }
  const { body } = await api.get(`/games/${game.gameId}/results`, { token: game.token });
  expect(body.game).toMatchObject({ status: "COMPLETED", endReason: "HOST_ENDED" });
});

test("an expired game shows as expired in its players' history, and counts as no game played", async () => {
  const game = await strandedGame();
  await prisma.guess.create({
    data: { roundId: game.roundId, gamePlayerId: game.playerId, guessText: "plum", isCorrect: true, pointsAwarded: 2 },
  });

  await sweepAfter(31 * MINUTE);

  const history = await api.get("/games/history", { token: game.token });
  expect(history.body.map(({ gameId, status }) => ({ gameId, status }))).toEqual([{ gameId: game.gameId, status: "EXPIRED" }]);
  // Palate stats count completed games only
  expect((await api.get("/palate/progress", { token: game.token })).body.gamesPlayed).toBe(0);
});

test("an expired game makes no Palate Wrapped for the month it ended in", async () => {
  const game = await strandedGame();
  await prisma.guess.create({
    data: { roundId: game.roundId, gamePlayerId: game.playerId, guessText: "plum", isCorrect: true, pointsAwarded: 2 },
  });
  const now = new Date(Date.now() + 31 * MINUTE);

  await expireIdleGames({ now });

  expect(await statusOf(game)).toBe("EXPIRED");
  const wrapped = await api.post("/palate/wrapped", { month: now.getMonth(), year: now.getFullYear() }, { token: game.token });
  expect(wrapped.status).toBe(400);
  expect(wrapped.body.error).toBe("No games played in this period.");
});

test("an expired club game adds nothing to its club's season standings or awards", async () => {
  const game = await strandedGame();
  const club = (await api.post("/clubs", { name: `Idle Club ${Date.now()}`, seasonType: "ROLLING" }, { token: game.token })).body;
  // Approved for the club's season, with points on the board, as a game played through would be
  await prisma.game.update({ where: { id: game.gameId }, data: { cellarClubId: club.id, clubApprovalStatus: "APPROVED" } });
  await prisma.gamePlayer.update({ where: { id: game.playerId }, data: { totalScore: 40 } });

  await sweepAfter(31 * MINUTE);

  expect(await statusOf(game)).toBe("EXPIRED");
  expect((await api.get(`/clubs/${club.id}/leaderboard`, { token: game.token })).body.leaderboard).toEqual([]);
  const seasonId = (await api.get(`/clubs/${club.id}`, { token: game.token })).body.activeSeason.id;
  const ended = await api.post(`/clubs/${club.id}/seasons/${seasonId}/end`, undefined, { token: game.token });
  expect(ended.status).toBe(200);
  expect(ended.body.awards).toEqual({});
});
