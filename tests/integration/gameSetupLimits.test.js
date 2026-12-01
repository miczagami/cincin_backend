/**
 * Game setup limits (frontend#34, J1): a game has at most 20 rounds and a guess timer of at least
 * 45 seconds, on every path that sets them up.
 */
const { startServer, client, createUser } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
let proToken;
let freeToken;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  proToken = await api.login((await createUser({ tier: "PRO" })).email);
  freeToken = await api.login((await createUser({ tier: "FREE" })).email);
});
afterAll(() => server.close());

const createGame = (settings, token = proToken) =>
  api.post("/games", { bottleId: BOTTLE_ID, multiplayerType: "PASS_THE_PHONE", ...settings }, { token });

const syncOfflineGame = (settings) => api.post("/games/offline-sync", {
  bottleId: BOTTLE_ID,
  rounds: [{ guesses: [{ guessText: "vanilla" }] }],
  ...settings,
}, { token: proToken });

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
  });

  test("21 rounds is refused with what the range is", async () => {
    const res = await syncOfflineGame({ maxRounds: 21 });

    expect(res.status).toBe(400);
    expect(messages(res)).toContain("Max rounds must be 1–20");
  });

  test("a 44 s guess timer is refused with what the range is", async () => {
    const res = await syncOfflineGame({ roundTimerSecs: 44 });

    expect(res.status).toBe(400);
    expect(messages(res)).toContain("Guess timer must be 45–300 seconds");
  });
});
