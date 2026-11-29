/**
 * Smoke: sponsored tastings in the discovery feed (#15).
 *
 * There is no admin API for sponsored tastings yet, so the tests create and approve them in the
 * database, the way an operator does today.
 */
const {
  startServer, client, createUser, connectSocket, emitAck, nextEvent, record, faultWrites, faultedWriteStarted, clearWriteFault,
  prisma,
} = require("./helpers");

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

let bottleCounter = 0;
async function createBottle() {
  bottleCounter += 1;
  return prisma.bottle.create({
    data: { name: `Sponsored Smoke Shiraz ${Date.now()}-${bottleCounter}`, category: "WINE" },
  });
}

/** A sponsored tasting that would be live in the feed, apart from what `fields` changes. */
async function createSponsoredTasting(fields = {}) {
  const bottle = await createBottle();
  return prisma.sponsoredTasting.create({
    data: {
      bottleId: bottle.id,
      brandName: "Example Estate",
      headline: "Taste the Coastal Shiraz",
      description: "Can you pick the pepper and plum?",
      targetRegions: [],
      targetDrinkTypes: [],
      isActive: true,
      reviewStatus: "APPROVED",
      abacReference: "ABAC-2026-0001",
      ...fields,
    },
  });
}

async function feedFor(user) {
  const token = await api.login(user.email);
  const res = await api.get("/commerce/feed", { token });
  expect(res.status).toBe(200);
  return res.body.items;
}

const sponsoredIds = (items) => items.filter((i) => i.isSponsored).map((i) => i.id);

describe("sponsor copy review", () => {
  test("a sponsored tasting whose copy is still a draft stays out of the feed", async () => {
    const draft = await createSponsoredTasting({ reviewStatus: "DRAFT", abacReference: null });
    const approved = await createSponsoredTasting();

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).toContain(approved.id);
    expect(ids).not.toContain(draft.id);
  });

  test("approving sponsor copy without an ABAC pre-vetting reference is refused", async () => {
    const draft = await createSponsoredTasting({ reviewStatus: "DRAFT", abacReference: null });

    for (const abacReference of [null, "", "   "]) {
      await expect(prisma.sponsoredTasting.update({
        where: { id: draft.id },
        data: { reviewStatus: "APPROVED", abacReference },
      })).rejects.toThrow(/sponsored_tastings_approved_needs_abac_reference/);
    }

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).not.toContain(draft.id);
  });

  test("a new sponsored tasting starts inactive, so even approved copy waits to be switched on", async () => {
    const bottle = await createBottle();
    const created = await prisma.sponsoredTasting.create({
      data: {
        bottleId: bottle.id,
        brandName: "Example Estate",
        headline: "Taste the Coastal Shiraz",
        targetRegions: [],
        targetDrinkTypes: [],
        reviewStatus: "APPROVED",
        abacReference: "ABAC-2026-0002",
      },
    });

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).not.toContain(created.id);
  });
});

describe("sponsored points in the feed", () => {
  test("a sponsored tasting offers a flat bonus, as bonusPoints, and no double points", async () => {
    const tasting = await createSponsoredTasting();

    const item = (await feedFor(await createUser())).find((i) => i.id === tasting.id);
    expect(item.bonusPoints).toBe(10);
    expect(item).not.toHaveProperty("doublePoints");
  });
});

describe("the retired doublePoints column", () => {
  // Migrations run while the previous release still serves (and after a rollback to it), and that
  // release reads doublePoints, so the column stays for now, false for every tasting
  test("is still there for the previous release to read, and false for every tasting", async () => {
    const tasting = await createSponsoredTasting();

    const rows = await prisma.$queryRaw`SELECT "doublePoints" FROM "sponsored_tastings" WHERE "id" = ${tasting.id}`;
    expect(rows).toEqual([{ doublePoints: false }]);
  });
});

/**
 * A game with `bottleId` in its lobby: the host, plus `joiners` (registered players who join by
 * code, making it multi-device) or, without joiners, one guest. Returns its ID and each player's
 * token, in the order given.
 */
async function createGameInLobby(host, bottleId, { joiners = [] } = {}) {
  const hostToken = await api.login(host.email);
  const created = await api.post("/games", {
    bottleId,
    multiplayerType: joiners.length ? "MULTI_DEVICE" : "PASS_THE_PHONE",
    guestPlayerNames: joiners.length ? [] : ["Guesty"],
  }, { token: hostToken });
  expect(created.status).toBe(201);

  const joinerTokens = [];
  for (const joiner of joiners) {
    const token = await api.login(joiner.email);
    expect((await api.post("/games/join", { gameCode: created.body.gameCode }, { token })).status).toBe(200);
    joinerTokens.push(token);
  }
  return { gameId: created.body.id, hostToken, joinerTokens };
}

async function startGame(gameId, hostToken) {
  expect((await api.post(`/games/${gameId}/start`, undefined, { token: hostToken })).status).toBe(200);
}

/** Each player's score in the game's results, by display name. */
async function scoresIn(gameId, token) {
  const results = await api.get(`/games/${gameId}/results`, { token });
  expect(results.status).toBe(200);
  return Object.fromEntries(results.body.leaderboard.map((p) => [p.displayName, p.totalScore]));
}

/**
 * Play a game with `bottleId` to completion, with the players createGameInLobby takes. Returns each
 * player's final score by display name.
 */
async function playGame(host, bottleId, { joiners = [] } = {}) {
  const { gameId, hostToken } = await createGameInLobby(host, bottleId, { joiners });
  await startGame(gameId, hostToken);
  expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(200);
  return scoresIn(gameId, hostToken);
}

// The database refuses the next `times` sponsored bonuses written for `bottleId` (every one, without
// `times`), as a dropped connection would. With `afterSeconds`, each refusal comes that long after
// the write, as a connection that times out, so ends sent together overlap.
const bonusWritesFor = (bottleId) => ({ write: "INSERT ON sponsored_bonuses", where: `NEW."bottleId" = '${bottleId}'` });
const failBonusWrites = (bottleId, { times, afterSeconds } = {}) =>
  faultWrites({ ...bonusWritesFor(bottleId), times, afterSeconds });
// Each sponsored bonus written for `bottleId` takes `seconds` to write, as on a slow connection, so
// an end that comes meanwhile overlaps the one writing it
const slowBonusWrites = (bottleId, seconds) =>
  faultWrites({ ...bonusWritesFor(bottleId), afterSeconds: seconds, refuse: false });
const stopFailingBonusWrites = clearWriteFault;

describe("sponsored bonus points", () => {
  test("a player's first completed game with a sponsored bottle earns the flat bonus", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Bonus Host" });

    const scores = await playGame(host, bottleId);
    expect(scores["Bonus Host"]).toBe(10);
  });

  test("a second completed game with the same sponsored bottle earns no second bonus", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Repeat Host" });

    expect((await playGame(host, bottleId))["Repeat Host"]).toBe(10);
    expect((await playGame(host, bottleId))["Repeat Host"]).toBe(0);
  });

  test("two players in one game each earn the bonus once, and a newcomer still earns theirs", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Pair Host" });
    const friend = await createUser({ name: "Pair Friend" });
    const newcomer = await createUser({ name: "Pair Newcomer" });

    expect(await playGame(host, bottleId, { joiners: [friend] })).toEqual({ "Pair Host": 10, "Pair Friend": 10 });
    expect(await playGame(host, bottleId, { joiners: [friend, newcomer] }))
      .toEqual({ "Pair Host": 0, "Pair Friend": 0, "Pair Newcomer": 10 });
  });

  test("a game the host ends from the lobby, before it starts, earns no bonus and leaves it to earn later", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Lobby Host" });
    const friend = await createUser({ name: "Lobby Friend" });
    const { gameId, hostToken } = await createGameInLobby(host, bottleId, { joiners: [friend] });

    const socket = await connectSocket(server.url, hostToken);
    try {
      await emitAck(socket, "game:join", { gameId });
      await emitAck(socket, "game:end", { gameId });
    } finally {
      socket.close();
    }

    const players = await prisma.gamePlayer.findMany({ where: { gameId }, select: { totalScore: true } });
    expect(players.map((p) => p.totalScore)).toEqual([0, 0]);
    expect(await playGame(host, bottleId, { joiners: [friend] })).toEqual({ "Lobby Host": 10, "Lobby Friend": 10 });
  });

  test("a host ending a game over the API while the bonus write fails once is tried again, so it ends with its bonus", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Blip API Host" });
    const { gameId, hostToken } = await createGameInLobby(host, bottleId);
    await startGame(gameId, hostToken);

    await failBonusWrites(bottleId, { times: 1 });
    try {
      expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(200);
    } finally {
      await stopFailingBonusWrites();
    }

    expect((await scoresIn(gameId, hostToken))["Blip API Host"]).toBe(10);
  });

  test("a game whose bonus write fails on both tries is left in progress, so ending it again records the bonus and palate stats", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Retry Host" });
    const { gameId, hostToken } = await createGameInLobby(host, bottleId);
    await startGame(gameId, hostToken);
    const guess = await api.post(`/games/${gameId}/guess`, { guessText: "vanilla" }, { token: hostToken });
    expect(guess.status).toBe(200);

    await failBonusWrites(bottleId, { times: 2 });
    try {
      expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(500);
    } finally {
      await stopFailingBonusWrites();
    }
    expect((await api.post(`/games/${gameId}/end`, undefined, { token: hostToken })).status).toBe(200);

    expect((await scoresIn(gameId, hostToken))["Retry Host"]).toBe(guess.body.pointsAwarded + 10);
    const snapshot = await prisma.palateSnapshot.findUnique({ where: { userId_gameId: { userId: host.id, gameId } } });
    expect(snapshot).toMatchObject({ totalGuesses: 1 });
  });

  test("a game left in progress after everyone opted out ends when the host advances it", async () => {
    const { bottleId } = await createSponsoredTasting();
    const host = await createUser({ name: "Advance Host" });
    const { gameId, hostToken } = await createGameInLobby(host, bottleId);
    await startGame(gameId, hostToken);
    const guest = (await api.get(`/games/${gameId}/state`, { token: hostToken })).body.players.find((p) => p.type === "guest");

    await failBonusWrites(bottleId);
    try {
      expect((await api.post(`/games/${gameId}/opt-out`, {}, { token: hostToken })).status).toBe(200);
      expect((await api.post(`/games/${gameId}/opt-out`, { isGuest: true, guestPlayerId: guest.id }, { token: hostToken })).status).toBe(200);
    } finally {
      await stopFailingBonusWrites();
    }

    const advanced = await api.post(`/games/${gameId}/advance`, undefined, { token: hostToken });
    expect(advanced.status).toBe(200);
    expect(advanced.body).toMatchObject({ id: gameId, status: "COMPLETED", endReason: "ALL_OPTED_OUT" });
  });

  test("a bottle whose sponsored tasting is not live earns no bonus", async () => {
    const draft = await createSponsoredTasting({ reviewStatus: "DRAFT", abacReference: null });
    const inactive = await createSponsoredTasting({ isActive: false });
    const ended = await createSponsoredTasting({ endDate: new Date(Date.now() - 60 * 1000) });
    const notStarted = await createSponsoredTasting({ startDate: new Date(Date.now() + 60 * 60 * 1000) });
    const host = await createUser({ name: "Unlive Host" });

    for (const { bottleId } of [draft, inactive, ended, notStarted]) {
      expect((await playGame(host, bottleId))["Unlive Host"]).toBe(0);
    }
  });

  test("the feed offers no bonus on a bottle the player has already earned it for", async () => {
    const tasting = await createSponsoredTasting();
    const player = await createUser({ name: "Earned Player" });
    const other = await createUser();
    await playGame(player, tasting.bottleId);

    expect((await feedFor(player)).find((i) => i.id === tasting.id).bonusPoints).toBe(0);
    expect((await feedFor(other)).find((i) => i.id === tasting.id).bonusPoints).toBe(10);
  });
});

/**
 * A multi-device game with a sponsored bottle, started, with the host and a friend in its room
 * over sockets. `names` prefixes the players' display names.
 */
async function startSocketGame(names) {
  const { bottleId } = await createSponsoredTasting();
  const host = await createUser({ name: `${names} Host` });
  const friend = await createUser({ name: `${names} Friend` });
  const { gameId, hostToken, joinerTokens: [friendToken] } = await createGameInLobby(host, bottleId, { joiners: [friend] });

  // The sockets join the room in the lobby: a game in progress takes no new joins
  const hostSocket = await connectSocket(server.url, hostToken);
  const friendSocket = await connectSocket(server.url, friendToken);
  await emitAck(hostSocket, "game:join", { gameId });
  await emitAck(friendSocket, "game:join", { gameId });
  await startGame(gameId, hostToken);

  return {
    bottleId,
    gameId,
    hostToken,
    friendToken,
    hostSocket,
    friendSocket,
    // Each player's score by display name, and the game's status
    scores: () => scoresIn(gameId, hostToken),
    status: async () => (await api.get(`/games/${gameId}/state`, { token: hostToken })).body.game.status,
    close: () => { hostSocket.close(); friendSocket.close(); },
  };
}

describe("the host ending a game over sockets while the bonus write fails", () => {
  test("a write that fails once is tried again, so the game ends with its bonus for everyone", async () => {
    const game = await startSocketGame("Blip");
    try {
      await failBonusWrites(game.bottleId, { times: 1 });
      const friendSeesEnd = nextEvent(game.friendSocket, "game:ended");

      const ack = await game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });

      expect(ack).toEqual({ success: true, ended: true });
      expect(await friendSeesEnd).toMatchObject({ gameId: game.gameId, reason: "HOST_ENDED" });
      expect(await game.status()).toBe("COMPLETED");
      expect(await game.scores()).toEqual({ "Blip Host": 10, "Blip Friend": 10 });
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("a write that keeps failing leaves the game in progress: the host is told, nobody else is told anything", async () => {
    const game = await startSocketGame("Outage");
    try {
      await failBonusWrites(game.bottleId);
      const friendEnds = record(game.friendSocket, "game:ended");
      const friendEndFails = record(game.friendSocket, "game:end-failed");

      const ack = await game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });

      expect(ack).toEqual({ success: false, error: expect.any(String) });
      // A broadcast to the room reaches the friend before the server answers the friend's next event
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([]);
      // The host's own End was answered; the others can't end the game
      expect(friendEndFails).toEqual([]);
      expect(await game.status()).toBe("IN_PROGRESS");

      // The room is still there, so once the database recovers, ending again ends it for everyone
      await stopFailingBonusWrites();
      const friendSeesEnd = nextEvent(game.friendSocket, "game:ended");
      expect(await game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId })).toEqual({ success: true, ended: true });
      await friendSeesEnd;
      expect(await game.scores()).toEqual({ "Outage Host": 10, "Outage Friend": 10 });
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });
});

describe("the host ending a game over sockets more than once", () => {
  test("ends sent together end it once: the room is told once, and every end is answered", async () => {
    const game = await startSocketGame("Triple");
    try {
      const friendEnds = record(game.friendSocket, "game:ended");

      const acks = await Promise.all([1, 2, 3].map(() =>
        game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId })));

      // Each end either ended the game or found it already ended
      for (const ack of acks) {
        expect([{ success: true, ended: true }, { success: false, error: "Game is not in progress" }]).toContainEqual(ack);
      }
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toHaveLength(1);
      expect(await game.scores()).toEqual({ "Triple Host": 10, "Triple Friend": 10 });
    } finally {
      game.close();
    }
  });
});

// Ends of one game don't overlap: an end that comes while another is running waits for it, and is
// answered by how that one went
describe("ends of one game that come together while the bonus write fails", () => {
  test("host ends sent together while the first end fails on both tries are all answered failed, and the game stays in progress", async () => {
    const game = await startSocketGame("Burst");
    try {
      // Enough refusals for two ends' tries, and some of a third's
      await failBonusWrites(game.bottleId, { times: 5, afterSeconds: 0.3 });
      const friendEnds = record(game.friendSocket, "game:ended");

      const acks = await Promise.all([1, 2, 3].map(() =>
        game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId })));

      expect(acks).toEqual([1, 2, 3].map(() => ({ success: false, error: expect.any(String) })));
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([]);
      expect(await game.status()).toBe("IN_PROGRESS");

      // Once the database recovers, ending again ends it
      await stopFailingBonusWrites();
      expect(await game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId })).toEqual({ success: true, ended: true });
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("a host end that comes while the last opt-out's end is failing is answered failed, the room is told once, and nobody is told it ended", async () => {
    const game = await startSocketGame("Clash");
    try {
      await emitAck(game.hostSocket, "game:opt-out", { gameId: game.gameId });
      await failBonusWrites(game.bottleId, { times: 3, afterSeconds: 0.3 });
      const hostEnds = record(game.hostSocket, "game:ended");
      const friendEnds = record(game.friendSocket, "game:ended");
      const hostEndFails = record(game.hostSocket, "game:end-failed");

      // The friend opts out last, which ends the game, and the host presses End while it runs
      const optOutAcked = game.friendSocket.timeout(10000).emitWithAck("game:opt-out", { gameId: game.gameId });
      await faultedWriteStarted();
      const endAck = await game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });

      expect(await optOutAcked).toMatchObject({ success: true, message: "Score locked" });
      expect(endAck).toEqual({ success: false, error: expect.any(String) });
      await emitAck(game.hostSocket, "game:ping", { gameId: game.gameId });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      // By the end the server started, which nobody waits on an answer from
      expect(hostEndFails).toEqual([{ gameId: game.gameId, error: expect.any(String) }]);
      expect(hostEnds).toEqual([]);
      expect(friendEnds).toEqual([]);
      expect(await game.status()).toBe("IN_PROGRESS");

      await stopFailingBonusWrites();
      expect((await api.post(`/games/${game.gameId}/end`, undefined, { token: game.hostToken })).status).toBe(200);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });
});

describe("the host ending a game over the API while another end is running", () => {
  const endOverApi = (game) => api.post(`/games/${game.gameId}/end`, undefined, { token: game.hostToken });

  test("a second End sent while the first is ending the game is answered with the ended game, and the room is told once", async () => {
    const game = await startSocketGame("Double");
    try {
      await slowBonusWrites(game.bottleId, 0.3);
      const friendEnds = record(game.friendSocket, "game:ended");

      const first = endOverApi(game);
      await faultedWriteStarted();
      const second = await endOverApi(game);

      expect((await first).status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ id: game.gameId, status: "COMPLETED" });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([expect.objectContaining({ gameId: game.gameId, reason: "HOST_ENDED" })]);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("an End over the API sent while a socket End is ending the game tells the room nothing more", async () => {
    const game = await startSocketGame("Mixed");
    try {
      await slowBonusWrites(game.bottleId, 0.3);
      const friendEnds = record(game.friendSocket, "game:ended");

      const socketEnd = game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });
      await faultedWriteStarted();
      const apiEnd = await endOverApi(game);

      expect(await socketEnd).toEqual({ success: true, ended: true });
      expect(apiEnd.status).toBe(200);
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toHaveLength(1);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("an End over the API sent while a socket End is failing is answered that the game could not be ended", async () => {
    const game = await startSocketGame("Gloom");
    try {
      await failBonusWrites(game.bottleId, { times: 2, afterSeconds: 0.3 });

      const socketEnd = game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });
      await faultedWriteStarted();
      const apiEnd = await endOverApi(game);

      expect(await socketEnd).toEqual({ success: false, error: expect.any(String) });
      // The socket End's failure is the one reported; this End only waited on it
      expect(apiEnd).toEqual({ status: 409, body: { error: "The game could not be ended. Please try again." } });
      expect(await game.status()).toBe("IN_PROGRESS");
      expect((await endOverApi(game)).status).toBe(200);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("an End over the API for a game that has ended is refused, and tells the room nothing", async () => {
    const game = await startSocketGame("Late");
    try {
      expect((await endOverApi(game)).status).toBe(200);
      const friendEnds = record(game.friendSocket, "game:ended");

      const again = await endOverApi(game);

      expect(again).toEqual({ status: 400, body: { error: "Game is not in progress" } });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([]);
    } finally {
      game.close();
    }
  });
});

describe("the last player opting out over the API", () => {
  test("ends the game and tells the room once", async () => {
    const game = await startSocketGame("Exit");
    try {
      const hostEnds = record(game.hostSocket, "game:ended");
      const friendEnds = record(game.friendSocket, "game:ended");
      expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.hostToken })).status).toBe(200);

      expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.friendToken })).status).toBe(200);

      await emitAck(game.hostSocket, "game:ping", { gameId: game.gameId });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      const told = [expect.objectContaining({ gameId: game.gameId, reason: "ALL_OPTED_OUT" })];
      expect(hostEnds).toEqual(told);
      expect(friendEnds).toEqual(told);
      expect(await game.status()).toBe("COMPLETED");
    } finally {
      game.close();
    }
  });

  test("while the end keeps failing is answered with the locked score, and the room is told the end failed", async () => {
    const game = await startSocketGame("Snag");
    try {
      expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.hostToken })).status).toBe(200);
      await failBonusWrites(game.bottleId);
      const hostEnds = record(game.hostSocket, "game:ended");
      const hostEndFails = record(game.hostSocket, "game:end-failed");

      const optOut = await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.friendToken });

      // The opt-out was saved, whatever became of the end
      expect(optOut).toEqual({ status: 200, body: { message: "Score locked", finalScore: 0 } });
      await emitAck(game.hostSocket, "game:ping", { gameId: game.gameId });
      // So the app can offer the host End Game, as when the last opt-out comes over a socket
      expect(hostEndFails).toEqual([{ gameId: game.gameId, error: expect.any(String) }]);
      expect(hostEnds).toEqual([]);
      expect(await game.status()).toBe("IN_PROGRESS");

      // A player who comes back is told too
      const back = await connectSocket(server.url, game.friendToken);
      try {
        const told = record(back, "game:end-failed");
        await back.timeout(10000).emitWithAck("game:join", { gameId: game.gameId });
        expect(told).toEqual([{ gameId: game.gameId, error: expect.any(String) }]);
      } finally {
        back.close();
      }

      await stopFailingBonusWrites();
      expect((await api.post(`/games/${game.gameId}/end`, undefined, { token: game.hostToken })).status).toBe(200);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("while the host's End is ending the game tells the room nothing more", async () => {
    const game = await startSocketGame("Overlap");
    try {
      expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.hostToken })).status).toBe(200);
      await slowBonusWrites(game.bottleId, 0.3);
      const friendEnds = record(game.friendSocket, "game:ended");

      const hostEnd = game.hostSocket.timeout(10000).emitWithAck("game:end", { gameId: game.gameId });
      await faultedWriteStarted();
      expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token: game.friendToken })).status).toBe(200);

      expect(await hostEnd).toEqual({ success: true, ended: true });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([expect.objectContaining({ reason: "HOST_ENDED" })]);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });
});

describe("the host advancing a game over the API", () => {
  const advance = (game) => api.post(`/games/${game.gameId}/advance`, undefined, { token: game.hostToken });

  test("that everyone opted out of while its end failed ends it, and tells the room once", async () => {
    const game = await startSocketGame("Nudge");
    try {
      await failBonusWrites(game.bottleId);
      for (const token of [game.hostToken, game.friendToken]) {
        expect((await api.post(`/games/${game.gameId}/opt-out`, {}, { token })).status).toBe(200);
      }
      await stopFailingBonusWrites();
      const friendEnds = record(game.friendSocket, "game:ended");

      const advanced = await advance(game);

      expect(advanced.status).toBe(200);
      expect(advanced.body).toMatchObject({ id: game.gameId, status: "COMPLETED", endReason: "ALL_OPTED_OUT" });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([expect.objectContaining({ gameId: game.gameId, reason: "ALL_OPTED_OUT" })]);
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test.each([
    ["past its last round", { maxRounds: 1 }, "MAX_ROUNDS_REACHED"],
    // The sponsored bottle has no tasting notes, so in a competitive game they are all claimed
    ["with every note claimed in a competitive game", { mode: "COMPETITIVE" }, "ALL_NOTES_CLAIMED"],
  ])("%s ends it, and tells the room once", async (_when, data, reason) => {
    const game = await startSocketGame("Final");
    try {
      await prisma.game.update({ where: { id: game.gameId }, data });
      const friendEnds = record(game.friendSocket, "game:ended");

      const advanced = await advance(game);

      expect(advanced.body).toMatchObject({ id: game.gameId, status: "COMPLETED", endReason: reason });
      await emitAck(game.friendSocket, "game:ping", { gameId: game.gameId });
      expect(friendEnds).toEqual([expect.objectContaining({ gameId: game.gameId, reason })]);
    } finally {
      game.close();
    }
  });
});

describe("the last player opting out over sockets while the bonus write fails", () => {
  test("a write that fails once is tried again, so the game ends with its bonus for everyone", async () => {
    const game = await startSocketGame("Fold");
    try {
      await failBonusWrites(game.bottleId, { times: 1 });
      const hostSeesEnd = nextEvent(game.hostSocket, "game:ended");
      await emitAck(game.hostSocket, "game:opt-out", { gameId: game.gameId });

      await emitAck(game.friendSocket, "game:opt-out", { gameId: game.gameId });

      expect(await hostSeesEnd).toMatchObject({ gameId: game.gameId, reason: "ALL_OPTED_OUT" });
      expect(await game.status()).toBe("COMPLETED");
      expect(await game.scores()).toEqual({ "Fold Host": 10, "Fold Friend": 10 });
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });

  test("a write that keeps failing records the opt-out, tells the room the end failed, and leaves the game in progress for a later end", async () => {
    const game = await startSocketGame("Stall");
    try {
      await failBonusWrites(game.bottleId);
      const hostEnds = record(game.hostSocket, "game:ended");
      await emitAck(game.hostSocket, "game:opt-out", { gameId: game.gameId });
      const hostSeesEndFail = nextEvent(game.hostSocket, "game:end-failed");

      const ack = await game.friendSocket.timeout(10000).emitWithAck("game:opt-out", { gameId: game.gameId });

      expect(ack).toMatchObject({ success: true, message: "Score locked" });
      // So the app can offer the host End Game, which ends it over REST
      expect(await hostSeesEndFail).toEqual({ gameId: game.gameId, error: expect.any(String) });
      await emitAck(game.hostSocket, "game:ping", { gameId: game.gameId });
      expect(hostEnds).toEqual([]);
      expect(await game.status()).toBe("IN_PROGRESS");

      // The host ends it from End Game, over REST
      await stopFailingBonusWrites();
      const friendSeesEnd = nextEvent(game.friendSocket, "game:ended");
      expect((await api.post(`/games/${game.gameId}/end`, undefined, { token: game.hostToken })).status).toBe(200);
      await friendSeesEnd;
      expect(await game.scores()).toEqual({ "Stall Host": 10, "Stall Friend": 10 });
    } finally {
      await stopFailingBonusWrites();
      game.close();
    }
  });
});

describe("sponsored impressions", () => {
  test("a feed counts an impression only for the sponsored tastings in its response", async () => {
    // Target a region of this test's own, so only these tastings match the player
    const region = `impressions-${Date.now()}`;
    const player = await createUser();
    await prisma.user.update({ where: { id: player.id }, data: { location: region } });
    const matching = [];
    for (let i = 0; i < 3; i += 1) matching.push(await createSponsoredTasting({ targetRegions: [region] }));
    for (let i = 0; i < 4; i += 1) {
      await prisma.discoveryFeedItem.create({ data: { title: `Trending ${region} ${i}`, priority: 1000 } });
    }

    // Four organic items, then one sponsored slot: three tastings match, one is returned
    const token = await api.login(player.email);
    const res = await api.get("/commerce/feed?limit=5", { token });
    expect(res.status).toBe(200);
    const shown = sponsoredIds(res.body.items);
    expect(shown).toHaveLength(1);

    const impressions = Object.fromEntries((await prisma.sponsoredTasting.findMany({
      where: { id: { in: matching.map((t) => t.id) } },
      select: { id: true, impressions: true },
    })).map((t) => [t.id, t.impressions]));
    expect(impressions).toEqual(Object.fromEntries(matching.map((t) => [t.id, shown.includes(t.id) ? 1 : 0])));
  });
});
