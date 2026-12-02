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

// A player who opted out (locked their score) did so on their turn: the app sends it in its place
// among the round's guesses, as { optOut: true } and the guestIndex of a guest
describe("syncing a game where players opted out", () => {
  test("each opt-out is replayed where it was made, so the turns after it go on", async () => {
    const res = await sync({
      guestPlayerNames: ["Sam", "Alex"],
      rounds: [
        { guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }, { guessText: "plum", guestIndex: 1 }] },
        { guesses: [{ optOut: true }, { guessText: "vanilla", guestIndex: 0 }, { guessText: "oak", guestIndex: 1 }] },
      ],
    });

    expect(res.status).toBe(202);
    const { results } = await syncOutcome(res);
    expect(guessesByPlayer(results)).toEqual({
      Hostess: ["1: blackberry (2)"],
      Sam: ["1: cedar (2)", "2: vanilla (2)"],
      Alex: ["1: plum (2)", "2: oak (2)"],
    });
  });

  test("a guest's opt-out is theirs, by their place among the guests", async () => {
    const res = await sync({
      guestPlayerNames: ["Sam", "Alex"],
      rounds: [
        { guesses: [{ guessText: "blackberry" }, { optOut: true, guestIndex: 0 }, { guessText: "plum", guestIndex: 1 }] },
        { guesses: [{ guessText: "vanilla" }, { guessText: "oak", guestIndex: 1 }] },
      ],
    });

    expect(res.status).toBe(202);
    const { results } = await syncOutcome(res);
    expect(guessesByPlayer(results)).toEqual({
      Hostess: ["1: blackberry (2)", "2: vanilla (2)"],
      Sam: [],
      Alex: ["1: plum (2)", "2: oak (2)"],
    });
  });

  test("a game every player opted out of syncs, ended", async () => {
    const res = await sync({
      guestPlayerNames: ["Sam"],
      rounds: [
        { guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }] },
        { guesses: [{ optOut: true }, { optOut: true, guestIndex: 0 }] },
      ],
    });

    expect(res.status).toBe(202);
    const { status, results } = await syncOutcome(res);
    expect(status).toBe("COMPLETED");
    expect(results.game).toMatchObject({ status: "COMPLETED", endReason: "ALL_OPTED_OUT" });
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

describe("a game's localId", () => {
  // Two games whose localIds read the same as text ("[object Object]") would be taken for one
  test("that isn't text is refused as not valid", async () => {
    const res = await sync({ localId: {}, rounds: [{ guesses: [{ guessText: "blackberry" }] }] });

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([expect.objectContaining({ field: "localId" })]);
  });

  test.each([["empty", ""], ["over 100 characters", `offline-${"x".repeat(93)}`]])("that is %s is refused as not valid", async (_, localId) => {
    const res = await sync({ localId, rounds: [{ guesses: [{ guessText: "blackberry" }] }] });

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([expect.objectContaining({ field: "localId" })]);
  });

  test("of 100 characters syncs", async () => {
    const res = await sync({ localId: `offline-${"x".repeat(92)}`, guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }] });

    expect(res.status).toBe(202);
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
    expect(made).toMatchObject({ status: "COMPLETED", offlineLocalId: "offline-3-abc", createdOffline: true, syncedAt: expect.any(Date) });
  });
});

// Two syncs of one game can overlap: the app sends it again while the first is still replaying
// (from another tab, say). The game is made once.
describe("a game synced again while its first sync is replaying", () => {
  test("makes one game, and the sync that didn't make it is answered to be tried again", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    const game = {
      bottleId: BOTTLE_ID,
      localId: "offline-concurrent-1",
      guestPlayerNames: ["Sam"],
      rounds: [
        { guesses: [{ guessText: "blackberry" }, { guessText: "cedar", guestIndex: 0 }] },
        { guesses: [{ guessText: "plum" }, { guessText: "oak", guestIndex: 0 }] },
      ],
    };

    const answers = await Promise.all([1, 2].map(() => api.post("/games/offline-sync", game, { token })));

    const games = await prisma.game.findMany({ where: { hostId: player.id }, select: { id: true } });
    expect(games).toHaveLength(1);
    // Each is answered with that game, or (when the other was still replaying it) to try again later
    for (const { status, body } of answers) {
      if (status === 202) expect(body).toMatchObject({ status: "SYNCED", gameId: games[0].id });
      else expect([status, body.status]).toEqual([503, "FAILED"]);
    }
  });

  // What a sync that is replaying the game leaves: its queued sync, and the game it made, unfinished
  async function syncReplaying(player, localId, { startedAt = new Date() } = {}) {
    await prisma.offlineSyncQueue.create({
      data: { userId: player.id, gamePayload: { localId }, status: "PROCESSING", createdAt: startedAt },
    });
    return prisma.game.create({
      data: { hostId: player.id, bottleId: BOTTLE_ID, gameCode: localId.slice(-6), status: "IN_PROGRESS", createdOffline: true, offlineLocalId: localId },
    });
  }

  test("is answered 503 to be tried again, and leaves the game the other is replaying", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    const replaying = await syncReplaying(player, "offline-4-RPLY01");

    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID, localId: "offline-4-RPLY01", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }],
    }, { token });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ queueId: expect.any(String), status: "FAILED", error: "The game is still syncing" });
    expect(await prisma.game.findMany({ where: { hostId: player.id }, select: { id: true } })).toEqual([{ id: replaying.id }]);
  });

  test("whose other sync was cut off long ago (the server stopped) replays the game itself", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    const cutOff = await syncReplaying(player, "offline-5-CUT001", { startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) });

    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID, localId: "offline-5-CUT001", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }],
    }, { token });

    expect(res.status).toBe(202);
    expect(await prisma.game.findMany({ where: { hostId: player.id }, select: { id: true, status: true } }))
      .toEqual([{ id: res.body.gameId, status: "COMPLETED" }]);
    expect(res.body.gameId).not.toBe(cutOff.id);
  });

  test("left unfinished by a failed sync is replayed, while another of the host's games syncs", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    await syncReplaying(player, "offline-6-OTHER1");
    const left = await prisma.game.create({
      data: { hostId: player.id, bottleId: BOTTLE_ID, gameCode: "LEFT01", status: "IN_PROGRESS", createdOffline: true, offlineLocalId: "offline-6-LEFT01" },
    });

    const res = await api.post("/games/offline-sync", {
      bottleId: BOTTLE_ID, localId: "offline-6-LEFT01", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }],
    }, { token });

    expect(res.status).toBe(202);
    expect(await prisma.game.findUnique({ where: { id: left.id } })).toBeNull();
  });

  test("that looked for the game just before the other made it is answered 503 too", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    await syncReplaying(player, "offline-7-RACE01");
    // The other sync makes the game between this one looking for it and making it
    const looking = jest.spyOn(prisma.game, "findFirst").mockResolvedValueOnce(null);
    let res;
    try {
      res = await api.post("/games/offline-sync", {
        bottleId: BOTTLE_ID, localId: "offline-7-RACE01", guestPlayerNames: ["Sam"], rounds: [{ guesses: [{ guessText: "blackberry" }] }],
      }, { token });
    } finally {
      looking.mockRestore();
    }

    expect(res.status).toBe(503);
    expect(await prisma.game.count({ where: { hostId: player.id } })).toBe(1);
  });
});
