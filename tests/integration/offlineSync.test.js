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
