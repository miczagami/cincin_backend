/**
 * The hourly sweep that ends multi-device games left in progress with nothing running them: after a
 * restart, no round timer is armed and players can't rejoin, so only the host could end the game
 * (miczagami/cincin_backend#36). The sweep runs at `now`, a time ahead of the clock, so a game made
 * now has been idle for as long as the test says. The same job cancels expired lobbies (below).
 * A sweep also finds games other suites left in the shared database, so each test checks its own
 * game, not how many games the sweep ended.
 */
const {
  startServer, client, createUser, newGameCode, connectSocket, emitAck, holdWrites, faultedWriteStarted,
  writeWaitingForRow, clearWriteFault, record, waitFor, prisma,
} = require("./helpers");
const { expireIdleGames, cancelExpiredLobbies } = require("../../src/jobs/cronScheduler");
const gameService = require("../../src/services/gameService");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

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

/** How the game ended, as its results show it. */
async function endOf({ gameId, token }) {
  const { body } = await api.get(`/games/${gameId}/results`, { token });
  return { status: body.game.status, endReason: body.game.endReason };
}

const hostEnd = ({ gameId, token }) => api.post(`/games/${gameId}/end`, undefined, { token });

// The host's end has locked the game, but not yet committed, when the sweep comes to expire it
test("a game its host is ending when the sweep expires games keeps the host's end", async () => {
  const game = await strandedGame();
  const release = await holdWrites({
    op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'COMPLETED'`,
  });
  let ending;
  let sweep;
  try {
    ending = hostEnd(game);
    await faultedWriteStarted();
    sweep = sweepAfter(31 * MINUTE);
    await writeWaitingForRow();
  } finally {
    await release();
    await clearWriteFault();
  }

  await sweep;
  expect((await ending).status).toBe(200);
  expect(await endOf(game)).toEqual({ status: "COMPLETED", endReason: "HOST_ENDED" });
});

// The sweep has found the game idle, and the host ends it before the sweep expires it
test("a game its host ends after the sweep found it idle keeps the host's end", async () => {
  const game = await strandedGame();
  const updateMany = prisma.game.updateMany.bind(prisma.game);
  let ending;
  const expire = jest.spyOn(prisma.game, "updateMany").mockImplementationOnce(async (args) => {
    ending = await hostEnd(game);
    return updateMany(args);
  });
  try {
    await sweepAfter(31 * MINUTE);
  } finally {
    expire.mockRestore();
  }

  expect(ending.status).toBe(200);
  expect(await endOf(game)).toEqual({ status: "COMPLETED", endReason: "HOST_ENDED" });
});

// Ends that read the game in progress (or in its lobby), and come to end it once it has expired, or
// been cancelled (#53): that stands, and the end is refused as for any game that has ended
describe("an end that comes to a game as it ends otherwise", () => {
  /**
   * End the game otherwise, with `endOtherwise` (the sweep's expiry, or a cancel, as `status` says),
   * holding the write until `whileHeld` has come to end it and is `waiting` (by default, on the
   * game): resolves to what `whileHeld` resolves to.
   */
  async function endedAsItEndsOtherwise(gameId, endOtherwise, whileHeld, { status = "EXPIRED", waiting = writeWaitingForRow } = {}) {
    const release = await holdWrites({ op: "UPDATE", table: "games", where: `NEW.id = '${gameId}' AND NEW.status = '${status}'` });
    let ending;
    let endingOtherwise;
    try {
      endingOtherwise = endOtherwise();
      await faultedWriteStarted();
      ending = whileHeld();
      await waiting();
    } finally {
      await release();
      await clearWriteFault();
    }
    await endingOtherwise;
    return ending;
  }
  // An async function, as Prisma runs a query only once it is awaited
  const expiredNow = (gameId) => async () => prisma.game.updateMany({
    where: { id: gameId, status: "IN_PROGRESS" }, data: { status: "EXPIRED", endedAt: new Date() },
  });

  test("the host's End over REST is refused, and the game stays expired", async () => {
    const game = await strandedGame();

    const ending = await endedAsItEndsOtherwise(game.gameId, () => sweepAfter(31 * MINUTE), () => hostEnd(game));

    expect(ending).toMatchObject({ status: 400, body: { error: "Game is not in progress" } });
    expect(await statusOf(game)).toBe("EXPIRED");
  });

  test("the host's End over a socket is refused, the room isn't told it ended, and the game stays expired", async () => {
    const game = await strandedGame();
    const socket = await connectSocket(server.url, game.token);
    try {
      await emitAck(socket, "game:join", { gameId: game.gameId });
      const told = [];
      socket.on("game:ended", (data) => told.push(data));

      const answer = await endedAsItEndsOtherwise(game.gameId, expiredNow(game.gameId),
        () => socket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId }));

      expect(answer).toEqual({ success: false, error: "Game is not in progress" });
      expect(told).toEqual([]);
      expect(await statusOf(game)).toBe("EXPIRED");
    } finally {
      socket.close();
    }
  });

  // The end the last opt-out starts is nobody's to answer: it ended, so there is nothing to report,
  // and the room is told nothing
  test("the last player opting out keeps their locked score, the room isn't told, and the game stays expired", async () => {
    const game = await strandedGame();
    const socket = await connectSocket(server.url, game.token);
    try {
      await emitAck(socket, "game:join", { gameId: game.gameId });
      const told = { ended: record(socket, "game:ended"), endFailed: record(socket, "game:end-failed") };

      const optedOut = await endedAsItEndsOtherwise(game.gameId, expiredNow(game.gameId),
        () => api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.token }));

      expect(optedOut).toMatchObject({ status: 200, body: { message: "Score locked" } });
      // A broadcast to the room reaches the socket before the server answers its next event
      await emitAck(socket, "game:ping", { gameId: game.gameId });
      expect(told).toEqual({ ended: [], endFailed: [] });
      expect(await statusOf(game)).toBe("EXPIRED");
    } finally {
      socket.close();
    }
  });

  // The host's End over REST comes to end the game, and their End over a socket waits on it
  test("an End that waits on another End of the game as it expires is refused too", async () => {
    const game = await strandedGame();
    const socket = await connectSocket(server.url, game.token);
    const endOnce = jest.spyOn(gameService, "endGameOnce");
    try {
      await emitAck(socket, "game:join", { gameId: game.gameId });

      const [overApi, overSocket] = await endedAsItEndsOtherwise(game.gameId, expiredNow(game.gameId), () => Promise.all([
        hostEnd(game),
        writeWaitingForRow().then(() => socket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId })),
      ]), { waiting: () => waitFor(() => endOnce.mock.calls.length > 0) });

      expect(overApi).toMatchObject({ status: 400, body: { error: "Game is not in progress" } });
      expect(overSocket).toEqual({ success: false, error: "Game is not in progress" });
      expect(await statusOf(game)).toBe("EXPIRED");
    } finally {
      endOnce.mockRestore();
      socket.close();
    }
  });

  // No route ends a lobby through an end today (a socket End cancels it, and REST refuses it), so the
  // end is driven as the service runs it
  describe("an end of a lobby", () => {
    const lobbyGame = () => strandedGame({ status: "LOBBY", startedAt: null, roundStartedAt: null, rounds: undefined });

    test("completes it, unplayed", async () => {
      const game = await lobbyGame();

      expect(await gameService.endGameOnce(game.gameId, "HOST_ENDED")).toMatchObject({ endedNow: true });
      expect(await statusOf(game)).toBe("COMPLETED");
    });

    test("that comes to it as its host cancels it is refused, and the lobby stays cancelled", async () => {
      const game = await lobbyGame();

      const ending = await endedAsItEndsOtherwise(game.gameId, () => gameService.cancelLobby(game.gameId),
        () => gameService.endGameOnce(game.gameId, "HOST_ENDED").catch((err) => err), { status: "CANCELLED" });

      expect(ending).toMatchObject({ message: "Game is not in progress", statusCode: 400 });
      expect(await statusOf(game)).toBe("CANCELLED");
    });
  });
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

/**
 * The same sweep cancels lobbies past their lobbyExpiresAt (owner decision on #36): nobody can join
 * one any more, and nothing else would ever move it out of the lobby.
 */
describe("expired lobbies", () => {
  // The lobbies these tests make, taken out of the sweep's way after each test (a pass-the-phone
  // lobby made a day ago is made now). A sweep also finds lobbies other suites left, so the tests
  // check their own lobbies, not how many the sweep cancelled.
  const made = [];
  afterEach(async () => {
    await prisma.game.updateMany({
      where: { id: { in: made.splice(0) }, status: "LOBBY" }, data: { lobbyExpiresAt: null, createdAt: new Date() },
    });
  });

  /**
   * A multi-device lobby in the database, with its host and a friend in it, whose lobby expired at
   * `expiresAt` (a minute ago, unless `data` says otherwise). Resolves as strandedGame does.
   */
  async function lobby(data = {}) {
    const host = await createUser({ tier: "PRO" });
    const friend = await createUser();
    const token = await api.login(host.email);
    const game = await prisma.game.create({
      data: {
        hostId: host.id,
        bottleId: BOTTLE_ID,
        gameCode: newGameCode(),
        status: "LOBBY",
        multiplayerType: "MULTI_DEVICE",
        lobbyExpiresAt: new Date(Date.now() - MINUTE),
        players: { create: [{ userId: host.id, playerOrder: 0 }, { userId: friend.id, playerOrder: 1 }] },
        ...data,
      },
    });
    made.push(game.id);
    return { gameId: game.id, token, lobbyExpiresAt: game.lobbyExpiresAt, gameCode: game.gameCode, createdAt: game.createdAt };
  }

  /** The lobby sweep, run `after` ms after the lobby expired. */
  const sweepLobbiesAfter = ({ lobbyExpiresAt }, after) => cancelExpiredLobbies({ now: new Date(lobbyExpiresAt.getTime() + after) });

  test("a lobby that expired a second before the sweep runs is cancelled, and ends when the sweep runs", async () => {
    const game = await lobby();
    const now = new Date(game.lobbyExpiresAt.getTime() + 1000);

    await cancelExpiredLobbies({ now });

    expect(await statusOf(game)).toBe("CANCELLED");
    // As with an expired game, no reason: nothing in the game ended it
    expect(await prisma.game.findUnique({ where: { id: game.gameId }, select: { endedAt: true, endReason: true } }))
      .toEqual({ endedAt: now, endReason: null });
  });

  // As joining does: a lobby can be joined until its lobbyExpiresAt has passed
  test("a lobby the sweep runs on exactly as it expires is left in the lobby", async () => {
    const game = await lobby();

    await sweepLobbiesAfter(game, 0);

    expect(await statusOf(game)).toBe("LOBBY");
  });

  test("a lobby the sweep runs on a second before it expires is left in the lobby", async () => {
    const game = await lobby();

    await sweepLobbiesAfter(game, -1000);

    expect(await statusOf(game)).toBe("LOBBY");
  });

  test("a lobby with no expiry is left in the lobby, however long ago it was made", async () => {
    const game = await lobby({ lobbyExpiresAt: null, createdAt: new Date(Date.now() - 48 * HOUR) });

    await cancelExpiredLobbies({ now: new Date(Date.now() + 60 * MINUTE) });

    expect(await statusOf(game)).toBe("LOBBY");
  });

  // As with a game in progress: its players are there, and can still start it
  test("a lobby with players in its room on this server is left in the lobby, however long ago it expired", async () => {
    const token = await api.login((await createUser()).email);
    const created = await api.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "MULTI_DEVICE" }, { token });
    expect(created.status).toBe(201);
    const gameId = created.body.id;
    made.push(gameId);
    const { lobbyExpiresAt } = await prisma.game.update({ where: { id: gameId }, data: { lobbyExpiresAt: new Date(Date.now() - 60 * MINUTE) } });
    const socket = await connectSocket(server.url, token);
    try {
      await emitAck(socket, "game:join", { gameId });

      await sweepLobbiesAfter({ lobbyExpiresAt }, 59 * MINUTE);

      expect(await statusOf({ gameId, token })).toBe("LOBBY");
    } finally {
      socket.close();
    }
  });

  const hostStart = ({ gameId, token }) => api.post(`/games/${gameId}/start`, undefined, { token });

  // The host's start has locked the lobby, but not yet committed, when the sweep comes to cancel it
  test("a lobby its host is starting when the sweep cancels lobbies keeps the host's start", async () => {
    const game = await lobby();
    const release = await holdWrites({
      op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'IN_PROGRESS'`,
    });
    let starting;
    let sweep;
    try {
      starting = hostStart(game);
      await faultedWriteStarted();
      sweep = sweepLobbiesAfter(game, 1000);
      await writeWaitingForRow();
    } finally {
      await release();
      await clearWriteFault();
    }

    await sweep;
    expect((await starting).status).toBe(200);
    expect(await statusOf(game)).toBe("IN_PROGRESS");
  });

  // The sweep has found the lobby expired, and the host starts it before the sweep cancels it
  test("a lobby its host starts after the sweep found it expired keeps the host's start", async () => {
    const game = await lobby();
    const updateMany = prisma.game.updateMany.bind(prisma.game);
    let starting;
    const cancel = jest.spyOn(prisma.game, "updateMany").mockImplementationOnce(async (args) => {
      starting = await hostStart(game);
      return updateMany(args);
    });
    try {
      await sweepLobbiesAfter(game, 1000);
    } finally {
      cancel.mockRestore();
    }

    expect(starting.status).toBe(200);
    expect(await statusOf(game)).toBe("IN_PROGRESS");
  });

  // The host's start has found the game in its lobby, and the sweep cancels it before the start
  // writes it
  test("a lobby the sweep cancels while its host is starting it stays cancelled, and the start is refused", async () => {
    const game = await lobby();
    const release = await holdWrites({ op: "INSERT", table: "rounds", where: `NEW."gameId" = '${game.gameId}'` });
    let starting;
    try {
      starting = hostStart(game);
      await faultedWriteStarted();
      await sweepLobbiesAfter(game, 1000);
    } finally {
      await release();
      await clearWriteFault();
    }

    const started = await starting;
    expect(started.status).toBe(400);
    expect(started.body.error).toBe("This game lobby has expired.");
    expect(await statusOf(game)).toBe("CANCELLED");
    expect(await prisma.round.count({ where: { gameId: game.gameId } })).toBe(0);
  });

  // As before the sweep cancelled it: the lobby has expired, not started
  test("joining or starting a lobby the sweep cancelled is refused as an expired lobby", async () => {
    const game = await lobby();
    await sweepLobbiesAfter(game, 1000);
    const joinerToken = await api.login((await createUser()).email);

    const joined = await api.post("/games/join", { gameCode: game.gameCode }, { token: joinerToken });
    const started = await hostStart(game);

    expect([joined.status, joined.body.error]).toEqual([400, "This game lobby has expired."]);
    expect([started.status, started.body.error]).toEqual([400, "This game lobby has expired."]);
  });

  test("a cancelled lobby shows as cancelled in its players' history, and counts as no game played", async () => {
    const game = await lobby();
    const now = new Date(game.lobbyExpiresAt.getTime() + 1000);

    await cancelExpiredLobbies({ now });

    const history = await api.get("/games/history", { token: game.token });
    expect(history.body.map(({ gameId, status }) => ({ gameId, status }))).toEqual([{ gameId: game.gameId, status: "CANCELLED" }]);
    expect((await api.get("/palate/progress", { token: game.token })).body.gamesPlayed).toBe(0);
    const wrapped = await api.post("/palate/wrapped", { month: now.getMonth(), year: now.getFullYear() }, { token: game.token });
    expect([wrapped.status, wrapped.body.error]).toEqual([400, "No games played in this period."]);
  });

  test("a cancelled club lobby adds nothing to its club's season standings or awards", async () => {
    const game = await lobby();
    const club = (await api.post("/clubs", { name: `Lobby Club ${Date.now()}`, seasonType: "ROLLING" }, { token: game.token })).body;
    // Approved for the club's season, with points on the board, so only its status keeps it out
    await prisma.game.update({
      where: { id: game.gameId },
      data: { cellarClubId: club.id, clubApprovalStatus: "APPROVED", lobbyExpiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.gamePlayer.updateMany({ where: { gameId: game.gameId }, data: { totalScore: 40 } });

    // Now, so it ends within the season: after the season starts, and before it is ended below
    await cancelExpiredLobbies({ now: new Date() });

    expect(await statusOf(game)).toBe("CANCELLED");
    expect((await api.get(`/clubs/${club.id}/leaderboard`, { token: game.token })).body.leaderboard).toEqual([]);
    const seasonId = (await api.get(`/clubs/${club.id}`, { token: game.token })).body.activeSeason.id;
    const ended = await api.post(`/clubs/${club.id}/seasons/${seasonId}/end`, undefined, { token: game.token });
    expect(ended.status).toBe(200);
    expect(ended.body.awards).toEqual({});
  });

  // One answer for every lobby-only action: a cancelled lobby has expired, any other game has started
  test("adding or removing a guest in a cancelled lobby is refused as an expired lobby", async () => {
    const game = await lobby({ status: "CANCELLED", multiplayerType: "PASS_THE_PHONE", guestPlayers: { create: { displayName: "Ana", playerOrder: 2 } } });
    const [guest] = await prisma.guestPlayer.findMany({ where: { gameId: game.gameId } });

    const added = await api.post(`/games/${game.gameId}/guests`, { displayName: "Ben" }, { token: game.token });
    const removed = await api.delete(`/games/${game.gameId}/guests/${guest.id}`, { token: game.token });

    expect([added.status, added.body.error]).toEqual([400, "This game lobby has expired."]);
    expect([removed.status, removed.body.error]).toEqual([400, "This game lobby has expired."]);
  });

  test("starting a game that has started is refused as started, in the words joining it uses", async () => {
    const game = await lobby({ status: "IN_PROGRESS", lobbyExpiresAt: null });

    const started = await hostStart(game);
    const joined = await api.post("/games/join", { gameCode: game.gameCode }, { token: await api.login((await createUser()).email) });

    expect([started.status, started.body.error]).toEqual([400, "This game has already started."]);
    expect([joined.status, joined.body.error]).toEqual([400, "This game has already started."]);
  });

  /**
   * A pass-the-phone lobby is cancelled once it has been in its lobby for 24 hours, counted from when
   * it was made (owner decision on #36). Its players share one phone, so it never has a room to show
   * it is still in use, and its host can start it after its lobbyExpiresAt: a break is not abandoning it.
   */
  describe("pass-the-phone lobbies", () => {
    const DAY = 24 * HOUR;

    /** A pass-the-phone lobby made `ago` ms ago (a day and a minute, unless given), as the API makes one. */
    function passThePhoneLobby(ago = DAY + MINUTE) {
      const createdAt = new Date(Date.now() - ago);
      return lobby({
        multiplayerType: "PASS_THE_PHONE",
        createdAt,
        lobbyExpiresAt: new Date(createdAt.getTime() + 10 * MINUTE),
      });
    }

    /** The lobby sweep, run when the lobby has been in its lobby for `inLobbyFor` ms. */
    const sweepWhenInLobbyFor = ({ createdAt }, inLobbyFor) => cancelExpiredLobbies({ now: new Date(createdAt.getTime() + inLobbyFor) });

    test("a pass-the-phone lobby a second past 24 hours in its lobby is cancelled, and ends when the sweep runs", async () => {
      const game = await passThePhoneLobby();
      const now = new Date(game.createdAt.getTime() + DAY + 1000);

      await cancelExpiredLobbies({ now });

      expect(await statusOf(game)).toBe("CANCELLED");
      expect(await prisma.game.findUnique({ where: { id: game.gameId }, select: { endedAt: true, endReason: true } }))
        .toEqual({ endedAt: now, endReason: null });
    });

    // As a multi-device lobby is left exactly as it expires
    test("a pass-the-phone lobby exactly 24 hours in its lobby is left in the lobby", async () => {
      const game = await passThePhoneLobby();

      await sweepWhenInLobbyFor(game, DAY);

      expect(await statusOf(game)).toBe("LOBBY");
    });

    test("a pass-the-phone lobby a second short of 24 hours in its lobby is left in the lobby", async () => {
      const game = await passThePhoneLobby();

      await sweepWhenInLobbyFor(game, DAY - 1000);

      expect(await statusOf(game)).toBe("LOBBY");
    });

    // Long past its lobbyExpiresAt, as a host back from a break finds it
    test("a pass-the-phone lobby 23 hours in its lobby is left in the lobby, and can still be started", async () => {
      const game = await passThePhoneLobby(23 * HOUR);

      await sweepWhenInLobbyFor(game, 23 * HOUR);

      expect(await statusOf(game)).toBe("LOBBY");
      expect((await hostStart(game)).status).toBe(200);
    });

    // The host's start has locked the lobby, but not yet committed, when the sweep comes to cancel it
    test("a pass-the-phone lobby its host is starting when the sweep cancels lobbies keeps the host's start", async () => {
      const game = await passThePhoneLobby();
      const release = await holdWrites({
        op: "UPDATE", table: "games", where: `NEW.id = '${game.gameId}' AND NEW.status = 'IN_PROGRESS'`,
      });
      let starting;
      let sweep;
      try {
        starting = hostStart(game);
        await faultedWriteStarted();
        sweep = sweepWhenInLobbyFor(game, DAY + 1000);
        await writeWaitingForRow();
      } finally {
        await release();
        await clearWriteFault();
      }

      await sweep;
      expect((await starting).status).toBe(200);
      expect(await statusOf(game)).toBe("IN_PROGRESS");
    });

    // The sweep has found the lobby a day old, and the host starts it before the sweep cancels it
    test("a pass-the-phone lobby its host starts after the sweep found it a day old keeps the host's start", async () => {
      const game = await passThePhoneLobby();
      const updateMany = prisma.game.updateMany.bind(prisma.game);
      let starting;
      const cancel = jest.spyOn(prisma.game, "updateMany").mockImplementationOnce(async (args) => {
        starting = await hostStart(game);
        return updateMany(args);
      });
      try {
        await sweepWhenInLobbyFor(game, DAY + 1000);
      } finally {
        cancel.mockRestore();
      }

      expect(starting.status).toBe(200);
      expect(await statusOf(game)).toBe("IN_PROGRESS");
    });

    // The host's start has found the game in its lobby, and the sweep cancels it before the start
    // writes it
    test("a pass-the-phone lobby the sweep cancels while its host is starting it stays cancelled, and the start is refused", async () => {
      const game = await passThePhoneLobby();
      const release = await holdWrites({ op: "INSERT", table: "rounds", where: `NEW."gameId" = '${game.gameId}'` });
      let starting;
      try {
        starting = hostStart(game);
        await faultedWriteStarted();
        await sweepWhenInLobbyFor(game, DAY + 1000);
      } finally {
        await release();
        await clearWriteFault();
      }

      const started = await starting;
      expect([started.status, started.body.error]).toEqual([400, "This game lobby has expired."]);
      expect(await statusOf(game)).toBe("CANCELLED");
      expect(await prisma.round.count({ where: { gameId: game.gameId } })).toBe(0);
    });
  });
});
