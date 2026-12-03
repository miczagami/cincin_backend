/**
 * A host who ends a game still in its lobby, over a socket, cancels it (miczagami/cincin_backend#48):
 * nobody played it, so, as a lobby the sweep cancels (idleGames.test.js), it gets no results, palate
 * stats, standings, awards or Palate Wrapped. Over the API, ending a lobby is refused.
 */
const {
  startServer, client, createUser, connectSocket, emitAck, nextEvent, record, holdWrites, faultedWriteStarted,
  writeWaitingForRow, clearWriteFault, prisma,
} = require("./helpers");
const { cancelExpiredLobbies } = require("../../src/jobs/cronScheduler");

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

/**
 * A host's end and the lobby sweep, or the host's start, racing for the same lobby: whichever moves
 * it out of the lobby first decides how it ends, and the other is refused or leaves it.
 */
describe("racing", () => {
  /**
   * A lobby past its lobbyExpiresAt, so the sweep cancels it, as lobby() makes it, with the host's
   * socket not in its room (the sweep leaves a lobby with players in its room).
   */
  async function expiredLobby() {
    const game = await lobby();
    await prisma.game.update({ where: { id: game.gameId }, data: { lobbyExpiresAt: new Date(Date.now() - 60 * 1000) } });
    return game;
  }

  /** How the game ended: its status, end reason and end time. */
  const endOf = ({ gameId }) => prisma.game.findUnique({ where: { id: gameId }, select: { status: true, endReason: true, endedAt: true } });

  // The host's end has locked the lobby, but not yet committed, when the sweep comes to cancel it
  test("a lobby its host is ending when the sweep cancels lobbies keeps the host's end", async () => {
    const game = await expiredLobby();
    const release = await holdWrites({
      op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'CANCELLED'`,
    });
    const sweptAt = new Date(Date.now() + 1000);
    let ending;
    let sweep;
    try {
      ending = endOverSocket(game);
      await faultedWriteStarted();
      sweep = cancelExpiredLobbies({ now: sweptAt });
      await writeWaitingForRow();
    } finally {
      await release();
      await clearWriteFault();
    }

    await sweep;
    expect(await ending).toEqual({ success: true, ended: true });
    const ended = await endOf(game);
    expect(ended).toMatchObject({ status: "CANCELLED", endReason: "HOST_ENDED" });
    expect(ended.endedAt).not.toEqual(sweptAt);
  });

  // The sweep has found the lobby expired, and the host ends it before the sweep cancels it
  test("a lobby its host ends after the sweep found it expired keeps the host's end", async () => {
    const game = await expiredLobby();
    const sweptAt = new Date(Date.now() + 1000);
    const updateMany = prisma.game.updateMany.bind(prisma.game);
    let ending;
    const cancel = jest.spyOn(prisma.game, "updateMany").mockImplementationOnce(async (args) => {
      ending = await endOverSocket(game);
      return updateMany(args);
    });
    try {
      await cancelExpiredLobbies({ now: sweptAt });
    } finally {
      cancel.mockRestore();
    }

    expect(ending).toEqual({ success: true, ended: true });
    const ended = await endOf(game);
    expect(ended).toMatchObject({ status: "CANCELLED", endReason: "HOST_ENDED" });
    expect(ended.endedAt).not.toEqual(sweptAt);
  });

  // The host's end has found the game in its lobby, and the sweep cancels it before the end writes it
  test("a lobby the sweep cancels while its host is ending it keeps the sweep's cancel, and the end is refused", async () => {
    const game = await expiredLobby();
    const updateMany = prisma.game.updateMany.bind(prisma.game);
    const cancel = jest.spyOn(prisma.game, "updateMany").mockImplementationOnce(async (args) => {
      await cancelExpiredLobbies({ now: new Date() });
      return updateMany(args);
    });
    let ending;
    try {
      ending = await game.host.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });
    } finally {
      cancel.mockRestore();
    }

    // As starting it would be (idleGames.test.js)
    expect(ending).toEqual({ success: false, error: "This game lobby has expired." });
    expect(await endOf(game)).toMatchObject({ status: "CANCELLED", endReason: null });
  });

  // The host's start has locked the lobby, but not yet committed, when the host's end comes
  test("a lobby its host is starting when the host ends it is started, and the end is refused", async () => {
    const game = await lobby();
    await emitAck(game.host, "game:join", { gameId: game.gameId });
    const told = record(game.host, "game:ended");
    const release = await holdWrites({
      op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'IN_PROGRESS'`,
    });
    let starting;
    let ending;
    try {
      starting = api.post(`/games/${game.gameId}/start`, undefined, { token: game.token });
      await faultedWriteStarted();
      ending = game.host.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });
      await writeWaitingForRow();
    } finally {
      await release();
      await clearWriteFault();
    }

    expect((await starting).status).toBe(200);
    expect(await ending).toEqual({ success: false, error: "This game has already started." });
    expect(await statusOf(game)).toBe("IN_PROGRESS");
    await game.host.timeout(10000).emitWithAck("game:ping", { gameId: game.gameId }); // anything sent to it before has arrived
    expect(told).toEqual([]);
    await endOverSocket(game);
  });
});

// Opting out locks a player's score in a game being played: a lobby has none, and one cancelled
// must stay cancelled, not be completed by everyone in it opting out (it would count as played)
test("the players of a lobby its host ended can't opt out of it, so it stays cancelled and counts toward nothing", async () => {
  const game = await lobby();
  await endOverSocket(game);

  for (const token of [game.token, game.friendToken]) {
    const res = await api.post(`/games/${game.gameId}/opt-out`, {}, { token });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Game is not in progress");
  }

  expect(await prisma.game.findUnique({ where: { id: game.gameId }, select: { status: true, endReason: true } }))
    .toEqual({ status: "CANCELLED", endReason: "HOST_ENDED" });
  expect((await api.get("/palate/progress", { token: game.token })).body.gamesPlayed).toBe(0);
});

test("the players of a lobby not yet started can't opt out of it either", async () => {
  const game = await lobby();

  for (const token of [game.token, game.friendToken]) {
    expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token })).status).toBe(400);
  }

  expect(await statusOf(game)).toBe("LOBBY");
});
