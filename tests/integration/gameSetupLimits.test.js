/**
 * Game setup limits (frontend#34, J1): a game has at most 20 rounds and a guess timer of at least
 * 45 seconds. Creating a game outside them is refused; a game played offline is held to them.
 */
const { startServer, client, createUser } = require("./helpers");
const prisma = require("../../src/config/database");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
let pro;
let proToken;
let freeToken;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  pro = await createUser({ tier: "PRO" });
  proToken = await api.login(pro.email);
  freeToken = await api.login((await createUser({ tier: "FREE" })).email);
});
afterAll(() => server.close());

const createGame = (settings, token = proToken) =>
  api.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "PASS_THE_PHONE", ...settings }, { token });

const syncOfflineGame = (settings) => api.post("/games/offline-sync", {
  bottleId: BOTTLE_ID,
  guestPlayerNames: ["Sam"],
  rounds: [{ guesses: [{ guessText: "vanilla" }] }],
  ...settings,
}, { token: proToken });

// What came of a sync: the queued game's status, and the game it made (the player's latest played offline)
async function syncOutcome(res) {
  const { status } = await prisma.offlineSyncQueue.findUnique({ where: { id: res.body.queueId } });
  const game = await prisma.game.findFirst({ where: { hostId: pro.id, createdOffline: true }, orderBy: { createdAt: "desc" } });
  return { status, game };
}

const messages = (res) => (res.body.details || []).map((d) => d.message);

describe("creating a game", () => {
  test.each([1, 20])("%i rounds is allowed, and the game has that many", async (maxRounds) => {
    const res = await createGame({ maxRounds });

    expect(res.status).toBe(201);
    expect(res.body.maxRounds).toBe(maxRounds);
  });

  test.each([0, 21])("%i rounds is refused with what the range is", async (maxRounds) => {
    const res = await createGame({ maxRounds });

    expect(res.status).toBe(400);
    expect(messages(res)).toContain("Max rounds must be 1–20");
  });

  test.each([45, 300])("a %i s guess timer is allowed, and the game has it", async (roundTimerSecs) => {
    const res = await createGame({ roundTimerSecs });

    expect(res.status).toBe(201);
    expect(res.body.roundTimerSecs).toBe(roundTimerSecs);
  });

  test.each([44, 301])("a %i s guess timer is refused with what the range is", async (roundTimerSecs) => {
    const res = await createGame({ roundTimerSecs });

    expect(res.status).toBe(400);
    expect(messages(res)).toContain("Guess timer must be 45–300 seconds");
  });

  test("a free player's choice of rounds is kept", async () => {
    const res = await createGame({ maxRounds: 10 }, freeToken);

    expect(res.status).toBe(201);
    expect(res.body.maxRounds).toBe(10);
  });

  test.each([["pro", () => proToken], ["free", () => freeToken]])("a %s player's rounds sent as a numeric string are taken as that number", async (_tier, token) => {
    const res = await createGame({ maxRounds: "10" }, token());

    expect(res.status).toBe(201);
    expect(res.body.maxRounds).toBe(10);
  });

  test("a guess timer sent as a numeric string is taken as that number", async () => {
    const res = await createGame({ roundTimerSecs: "90" });

    expect(res.status).toBe(201);
    expect(res.body.roundTimerSecs).toBe(90);
  });

  test("a free player's game has 20 rounds when they choose none", async () => {
    const res = await createGame({}, freeToken);

    expect(res.body.maxRounds).toBe(20);
  });

  test("a free player's choice of rounds is held to the same range", async () => {
    const res = await createGame({ maxRounds: 21 }, freeToken);

    expect(res.status).toBe(400);
  });
});

describe("syncing a game played offline", () => {
  test("20 rounds and a 45 s guess timer are allowed", async () => {
    const res = await syncOfflineGame({ maxRounds: 20, roundTimerSecs: 45 });

    expect(res.status).toBe(202);
    expect((await syncOutcome(res)).status).toBe("COMPLETED");
  });

  test("rounds and a guess timer sent as numeric strings are taken as those numbers, and the game syncs", async () => {
    const res = await syncOfflineGame({ maxRounds: "5", roundTimerSecs: "90" });

    expect(res.status).toBe(202);
    const { status, game } = await syncOutcome(res);
    expect(status).toBe("COMPLETED");
    expect(game).toMatchObject({ maxRounds: 5, roundTimerSecs: 90 });
  });

  // A game played offline was played with the settings the app had then (an older app's 30 s
  // guess timer, 30 or 50 rounds): it syncs, held to the range, rather than being lost
  test.each([
    [{ maxRounds: 30, roundTimerSecs: 30 }, { maxRounds: 20, roundTimerSecs: 45 }],
    [{ maxRounds: 50 }, { maxRounds: 20 }],
    [{ maxRounds: 0 }, { maxRounds: 1 }],
    [{ roundTimerSecs: 301 }, { roundTimerSecs: 300 }],
  ])("a game set up with %p syncs, held to %p", async (played, held) => {
    const res = await syncOfflineGame(played);

    expect(res.status).toBe(202);
    const { status, game } = await syncOutcome(res);
    expect(status).toBe("COMPLETED");
    expect(game).toMatchObject(held);
  });

  // Priority 10: the taste level it was played at is kept; one this server doesn't know (a newer
  // app's) syncs at Casual
  test.each([["ENTHUSIAST", "ENTHUSIAST"], ["expert", "EXPERT"], ["SOMMELIER", "CASUAL"], [undefined, "CASUAL"]])(
    "a game played at the taste level %p syncs at %p", async (tasteMode, kept) => {
      const res = await syncOfflineGame({ tasteMode });

      expect(res.status).toBe(202);
      const { status, game } = await syncOutcome(res);
      expect(status).toBe("COMPLETED");
      expect(game.tasteMode).toBe(kept);
    }
  );

  test.each([["rounds", { maxRounds: "lots" }], ["guess timer", { roundTimerSecs: "slow" }]])("a value for %s that isn't a number is refused", async (_what, settings) => {
    const res = await syncOfflineGame(settings);

    expect(res.status).toBe(400);
  });
});
