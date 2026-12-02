/**
 * Syncing a pass-the-phone game played offline (#32): the server makes the game and its guests
 * when it syncs, and replays every guess as the player who made it.
 */
const { startServer, client, createUser } = require("./helpers");
const prisma = require("../../src/config/database");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz"; // tasting notes include blackberry, cedar, vanilla

let server;
let api;
let host;
let hostToken;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  host = await createUser({ tier: "PRO", name: "Hostess" });
  hostToken = await api.login(host.email);
});
afterAll(() => server.close());

const sync = (game) => api.post("/games/offline-sync", { bottleId: BOTTLE_ID, ...game }, { token: hostToken });

// What came of a sync: the queued game's status, and the results of the game it made (the host's
// latest played offline)
async function syncOutcome(res) {
  const { status } = await prisma.offlineSyncQueue.findUnique({ where: { id: res.body.queueId } });
  const game = await prisma.game.findFirst({ where: { hostId: host.id, createdOffline: true }, orderBy: { createdAt: "desc" } });
  const results = game && (await api.get(`/games/${game.id}/results`, { token: hostToken })).body;
  return { status, results };
}

// Each player's guesses, as "round: guess (points)", by name
const guessesByPlayer = (results) => Object.fromEntries(results.leaderboard.map((p) => [
  p.displayName, p.guesses.map((g) => `${g.roundNumber}: ${g.guessText} (${g.pointsAwarded})`),
]));

describe("syncing a pass-the-phone game played offline", () => {
  test("each guest's guesses, sent by their place among the guests, are replayed as theirs", async () => {
    const res = await sync({
      guestPlayerNames: ["Sam", "Alex"],
      rounds: [
        { guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }, { guessText: "bubblegum", guestIndex: 1 }] },
        { guesses: [{ guessText: "tarmac" }, { guessText: "chalk", guestIndex: 0 }, { guessText: "vanilla", guestIndex: 1 }] },
      ],
    });

    expect(res.status).toBe(202);
    const { status, results } = await syncOutcome(res);
    expect(status).toBe("COMPLETED");
    expect(res.body).toEqual({ queueId: expect.any(String), status: "SYNCED", gameId: results.game.id });
    expect(guessesByPlayer(results)).toEqual({
      Hostess: ["1: blackberry (2)", "2: tarmac (-1)"],
      Sam: ["1: cedar (2)", "2: chalk (-1)"],
      Alex: ["1: bubblegum (-1)", "2: vanilla (2)"],
    });
    expect(results.leaderboard.map((p) => [p.displayName, p.totalScore])).toEqual(expect.arrayContaining([
      ["Hostess", 1], ["Sam", 1], ["Alex", 1],
    ]));
  });
});

// The sync is answered with how it went, so the app keeps a game that didn't sync to try again,
// unless it never can
describe("what a sync is answered", () => {
  test("a game the server refuses to replay (a bottle it doesn't have) is answered 422, failed, with why", async () => {
    const res = await sync({ bottleId: "no-such-bottle", rounds: [{ guesses: [{ guessText: "blackberry" }] }] });

    expect(res.status).toBe(422);
    expect(res.body).toEqual({ queueId: expect.any(String), status: "FAILED", error: "Bottle not found" });
    expect((await prisma.offlineSyncQueue.findUnique({ where: { id: res.body.queueId } })).status).toBe("FAILED");
  });

  test("a guess naming a guest past the end of the guests is answered 422, failed, with why", async () => {
    const res = await sync({
      guestPlayerNames: ["Sam"],
      rounds: [{ guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 1 }] }],
    });

    expect(res.status).toBe(422);
    expect(res.body).toEqual({ queueId: expect.any(String), status: "FAILED", error: "Guest player not found" });
  });
});

describe("a sync that fails partway", () => {
  test("leaves no game behind, nor any of its players", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);

    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID,
      guestPlayerNames: ["Sam"],
      rounds: [{ guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }, { guessText: "vanilla", guestIndex: 3 }] }],
    }, { token });

    expect(res.status).toBe(422);
    expect(await prisma.game.count({ where: { hostId: player.id } })).toBe(0);
    expect(await prisma.gamePlayer.count({ where: { userId: player.id } })).toBe(0);
  });

  test("after its game was completed keeps the game, as the palate stats it recorded stay", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);

    // One round, which ends the game: the guess after it is refused
    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID,
      maxRounds: 1,
      guestPlayerNames: ["Sam"],
      rounds: [{ guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }] }, { guesses: [{ guessText: "vanilla" }] }],
    }, { token });

    expect(res.status).toBe(422);
    const games = await prisma.game.findMany({ where: { hostId: player.id }, include: { palateSnapshots: true } });
    expect(games).toEqual([expect.objectContaining({ status: "COMPLETED", palateSnapshots: [expect.anything()] })]);
  });

  test("whose unfinished game can't be removed is still answered with why it failed", async () => {
    const removing = jest.spyOn(prisma.game, "deleteMany").mockRejectedValueOnce(new Error("connection lost"));
    try {
      const res = await sync({
        guestPlayerNames: ["Sam"],
        rounds: [{ guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 3 }] }],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toBe("Guest player not found");
    } finally {
      removing.mockRestore();
    }
  });
});

// The app sends each game with the ID it gave it on the device (localId), and sends it again when
// it didn't hear how its sync went
describe("a game synced again", () => {
  test("after it synced is answered with the game it made, and makes no second", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    const game = { bottleId: BOTTLE_ID, localId: "offline-1-abc123", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }] };

    const first = await api.post("/games/offline-sync", game, { token });
    const again = await api.post("/games/offline-sync", game, { token });

    expect(first.body).toMatchObject({ status: "SYNCED", gameId: expect.any(String) });
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ queueId: expect.any(String), status: "SYNCED", gameId: first.body.gameId });
    expect(await prisma.game.count({ where: { hostId: player.id } })).toBe(1);
    expect((await prisma.offlineSyncQueue.findUnique({ where: { id: again.body.queueId } })).status).toBe("COMPLETED");
  });

  test("by another player, with the same localId, makes their own game", async () => {
    const game = { bottleId: BOTTLE_ID, localId: "offline-2-same", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }] };
    const mine = await sync(game);

    const theirs = await api.post("/games/offline-sync", game, { token: await api.login((await createUser({ tier: "PRO" })).email) });

    expect(theirs.status).toBe(202);
    expect(theirs.body.gameId).not.toBe(mine.body.gameId);
  });

  test("after a try that failed is replayed, though that try's game could not be removed", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    const game = { bottleId: BOTTLE_ID, localId: "offline-3-abc", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }] };
    // The first try fails on a fault after making its game, and can't remove it
    const removing = jest.spyOn(prisma.game, "deleteMany").mockRejectedValueOnce(new Error("connection lost"));
    const ending = jest.spyOn(prisma, "$transaction").mockRejectedValue(new Error("connection lost"));
    let first;
    try {
      first = await api.post("/games/offline-sync", game, { token });
    } finally {
      removing.mockRestore();
      ending.mockRestore();
    }

    const again = await api.post("/games/offline-sync", game, { token });

    expect(first.status).toBe(500);
    expect(again.status).toBe(202);
    const made = await prisma.game.findUnique({ where: { id: again.body.gameId } });
    expect(made).toMatchObject({ status: "COMPLETED", offlineLocalId: "offline-3-abc" });
  });
});
