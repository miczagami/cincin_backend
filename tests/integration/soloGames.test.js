/**
 * Solo training (#77): a pass-the-phone game with only its host. It plays by the COMPETITIVE rules,
 * so a note scores once, and it doesn't count for Cellar Clubs.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";
// Every tasting note the seed gives the bottle
const ALL_NOTES = ["Rainier cherry", "French oak", "dark chocolate", "vanilla", "tobacco", "blackberry", "cedar", "plum"];

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

async function player(tier) {
  const user = await createUser({ tier });
  return { ...user, token: await api.login(user.email) };
}

const createSolo = (host, settings = {}) => api.post("/games", {
  bottleId: BOTTLE_ID, multiplayerType: "PASS_THE_PHONE", ...settings,
}, { token: host.token });

async function startedSolo(host, settings) {
  const gameId = (await createSolo(host, settings)).body.id;
  const started = await api.post(`/games/${gameId}/start`, undefined, { token: host.token });
  expect(started.status).toBe(200);
  return gameId;
}

// Play one round of a solo game: the host's guess, then the advance that ends their turn
async function playRound(host, gameId, guessText) {
  const guess = await api.post(`/games/${gameId}/guess`, { guessText }, { token: host.token });
  expect(guess.status).toBe(200);
  const advance = await api.post(`/games/${gameId}/advance`, undefined, { token: host.token });
  expect(advance.status).toBe(200);
  return { guess: guess.body, advance: advance.body };
}

const gameRow = (gameId) => prisma.game.findUnique({ where: { id: gameId } });

describe("a solo game", () => {
  test.each(["FREE", "PRO"])("a %s player can create and start one, and it plays COMPETITIVE", async (tier) => {
    const host = await player(tier);

    const created = await createSolo(host, { mode: "PARALLEL" });
    expect(created.status).toBe(201);
    expect(created.body.totalPlayers).toBe(1);

    const started = await api.post(`/games/${created.body.id}/start`, undefined, { token: host.token });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ status: "IN_PROGRESS", mode: "COMPETITIVE" });
  });

  test("a game left with only its host once its guests are removed in the lobby starts solo", async () => {
    const host = await player("FREE");
    const created = await createSolo(host, { guestPlayerNames: ["Leaver"] });
    expect(created.body.mode).toBe("PARALLEL");
    await api.delete(`/games/${created.body.id}/guests/${created.body.guestPlayers[0].id}`, { token: host.token });

    const started = await api.post(`/games/${created.body.id}/start`, undefined, { token: host.token });

    expect(started.status).toBe(200);
    expect(started.body.mode).toBe("COMPETITIVE");
  });

  test("a game with guests keeps the mode it was created with", async () => {
    const host = await player("PRO");
    const created = await createSolo(host, { mode: "PARALLEL", guestPlayerNames: ["Guesty"] });

    const started = await api.post(`/games/${created.body.id}/start`, undefined, { token: host.token });

    expect(started.body.mode).toBe("PARALLEL");
  });

  test("a note found in one round scores nothing when guessed again in a later round", async () => {
    const host = await player("FREE");
    const gameId = await startedSolo(host);

    const first = await playRound(host, gameId, "blackberry");
    expect(first.guess).toMatchObject({ isCorrect: true, pointsAwarded: 2 });
    expect(first.advance).toMatchObject({ action: "NEXT_ROUND", round: 2 });

    // Off the table, it's a wrong guess, as in any COMPETITIVE game
    const again = await playRound(host, gameId, "blackberry");
    expect(again.guess).toMatchObject({ isCorrect: false, matchedNote: null, pointsAwarded: -1 });
  });

  test("it ends with ALL_NOTES_CLAIMED once every note is found", async () => {
    const host = await player("FREE");
    const gameId = await startedSolo(host, { maxRounds: 20 });

    for (const note of ALL_NOTES.slice(0, -1)) {
      expect((await playRound(host, gameId, note)).advance.action).toBe("NEXT_ROUND");
    }
    await playRound(host, gameId, ALL_NOTES.at(-1));

    expect(await gameRow(gameId)).toMatchObject({ status: "COMPLETED", endReason: "ALL_NOTES_CLAIMED" });
  });

  test("it ends with MAX_ROUNDS_REACHED when notes are left after the last round", async () => {
    const host = await player("FREE");
    const gameId = await startedSolo(host, { maxRounds: 2 });

    await playRound(host, gameId, "blackberry");
    await playRound(host, gameId, "cedar");

    expect(await gameRow(gameId)).toMatchObject({ status: "COMPLETED", endReason: "MAX_ROUNDS_REACHED" });
  });

  test("once completed, it records palate stats and shows in game history", async () => {
    const host = await player("PRO");
    const gameId = await startedSolo(host, { maxRounds: 1 });
    await playRound(host, gameId, "vanilla");

    const snapshot = await prisma.palateSnapshot.findUnique({ where: { userId_gameId: { userId: host.id, gameId } } });
    expect(snapshot).toMatchObject({ correctGuesses: 1, totalGuesses: 1 });

    const history = await api.get("/games/history", { token: host.token });
    expect(history.body).toEqual([expect.objectContaining({
      gameId, status: "COMPLETED", mode: "COMPETITIVE", totalPlayers: 1, yourScore: 2, yourRank: 1,
    })]);
  });
});

describe("multi-device and remote games", () => {
  test.each(["MULTI_DEVICE", "REMOTE"])("a %s game still needs at least 2 players to start", async (multiplayerType) => {
    const host = await player("PRO");
    const created = await createSolo(host, { multiplayerType });

    const started = await api.post(`/games/${created.body.id}/start`, undefined, { token: host.token });

    expect(started.status).toBe(400);
    expect(started.body.error).toBe("Need at least 2 players to start");
    expect((await gameRow(created.body.id)).status).toBe("LOBBY");
  });
});

describe("a solo game and Cellar Clubs", () => {
  let host;
  let clubId;

  beforeAll(async () => {
    host = await player("PRO");
    clubId = (await api.post("/clubs", { name: `Solo Club ${Date.now()}`, seasonType: "ROLLING" }, { token: host.token })).body.id;
  });

  test("can't be tagged to a club when it's created", async () => {
    const created = await createSolo(host, { cellarClubId: clubId });

    expect(created.status).toBe(400);
    expect(created.body.error).toBe("Solo games can't be tagged to a club");
    expect(await prisma.game.count({ where: { cellarClubId: clubId } })).toBe(0);
  });

  test("can't start when its guests were removed after it was tagged to a club", async () => {
    const created = await createSolo(host, { cellarClubId: clubId, guestPlayerNames: ["Leaver"] });
    expect(created.status).toBe(201);
    await api.delete(`/games/${created.body.id}/guests/${created.body.guestPlayers[0].id}`, { token: host.token });

    const started = await api.post(`/games/${created.body.id}/start`, undefined, { token: host.token });

    expect(started.status).toBe(400);
    expect(started.body.error).toBe("Solo games can't be tagged to a club");
    expect((await gameRow(created.body.id)).status).toBe("LOBBY");
  });

  test("can't be tagged to a club once it has ended", async () => {
    const gameId = await startedSolo(host, { maxRounds: 1 });
    await playRound(host, gameId, "vanilla");

    const tagged = await api.post(`/clubs/${clubId}/games/${gameId}/tag`, undefined, { token: host.token });

    expect(tagged.status).toBe(400);
    expect(tagged.body.error).toBe("Solo games can't be tagged to a club");
    expect((await gameRow(gameId)).cellarClubId).toBeNull();
  });

  test("a game with a guest can still be tagged when it's created", async () => {
    const created = await createSolo(host, { cellarClubId: clubId, guestPlayerNames: ["Guesty"] });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ cellarClubId: clubId, clubApprovalStatus: "PENDING" });
  });
});

describe("a solo game played offline", () => {
  test("syncs, with the score the player saw on the device", async () => {
    const host = await player("FREE");

    // A note found in round 1 is off the table in round 2 (-1, a wrong guess), as on the device
    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID,
      localId: `solo-${Date.now()}`,
      mode: "PARALLEL",
      maxRounds: 3,
      rounds: [
        { guesses: [{ guessText: "blackberry" }] },
        { guesses: [{ guessText: "blackberry" }] },
        { guesses: [{ guessText: "cedar" }] },
      ],
      endReason: "MAX_ROUNDS_REACHED",
    }, { token: host.token });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe("SYNCED");
    const results = (await api.get(`/games/${res.body.gameId}/results`, { token: host.token })).body;
    expect(results.game).toMatchObject({ status: "COMPLETED", mode: "COMPETITIVE" });
    expect(results.leaderboard).toHaveLength(1);
    expect(results.leaderboard[0].guesses.map((g) => `${g.roundNumber}: ${g.guessText} (${g.pointsAwarded})`)).toEqual([
      "1: blackberry (2)", "2: blackberry (-1)", "3: cedar (2)",
    ]);
    expect(results.leaderboard[0].totalScore).toBe(3);
  });

  test("ends with ALL_NOTES_CLAIMED once every note is found", async () => {
    const host = await player("FREE");

    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID,
      localId: `solo-all-${Date.now()}`,
      maxRounds: 20,
      rounds: ALL_NOTES.map((guessText) => ({ guesses: [{ guessText }] })),
      endReason: "ALL_NOTES_CLAIMED",
    }, { token: host.token });

    expect(res.body.status).toBe("SYNCED");
    expect(await gameRow(res.body.gameId)).toMatchObject({ status: "COMPLETED", endReason: "ALL_NOTES_CLAIMED" });
  });
});
