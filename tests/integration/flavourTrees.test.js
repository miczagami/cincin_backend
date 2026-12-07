/**
 * CinCin's flavour trees (Priority 10) in a real database, as the migrations load them: one wheel for
 * each drink, cut down by a game's taste level, and a typed guess that names a flavour group of the
 * bottle's drink scoring as that group.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz"; // a wine; its notes include "Rainier cherry" (generic "cherry")

let server;
let api;
let host;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  const user = await createUser({ tier: "FREE" });
  host = { ...user, token: await api.login(user.email) };
});
afterAll(() => server.close());

const wheel = (query) => api.get(`/taxonomy/wheel${query}`, { token: host.token });

/** Every descriptor of a wheel tree, by name. */
const descriptors = (tree) => tree.children.flatMap((o) => o.children.flatMap((c) => c.children.map((d) => d.name)));

describe("the flavour wheels the migrations load", () => {
  test.each(["WINE", "BEER", "SPIRITS", "SAKE"])("%s has a three-level wheel", async (drink) => {
    const res = await wheel(`?drink=${drink}`);
    expect(res.status).toBe(200);
    expect(res.body.children.length).toBeGreaterThanOrEqual(4);
    expect(res.body.children.every((o) => o.level === "ORIGIN" && o.children.every((c) => c.level === "CLUSTER"))).toBe(true);
    expect(descriptors(res.body).length).toBeGreaterThanOrEqual(50);
  });

  test("a taste level shows its own nodes and those below: Casual has no faults, Expert has every node", async () => {
    const casual = (await wheel("?drink=WINE&mode=CASUAL")).body;
    const enthusiast = (await wheel("?drink=WINE&mode=ENTHUSIAST")).body;
    const expert = (await wheel("?drink=WINE&mode=EXPERT")).body;
    const all = (await wheel("?drink=WINE")).body;

    expect(casual.children.map((o) => o.name)).not.toContain("Faults");
    expect(enthusiast.children.map((o) => o.name)).toContain("Faults");
    expect(descriptors(casual)).toContain("cherry");
    expect(descriptors(casual)).not.toContain("blueberry");
    expect(descriptors(enthusiast)).toContain("blueberry");
    expect(descriptors(casual).length).toBeLessThan(descriptors(enthusiast).length);
    expect(descriptors(enthusiast).length).toBeLessThan(descriptors(expert).length);
    expect(expert).toEqual(all);
  });

  test("the other drink has no tree", async () => {
    const res = await wheel("?drink=OTHER");
    expect(res.body.children).toEqual([]);
  });
});

describe("a game's taste level", () => {
  test("is Casual unless the host picks another, and is part of the game", async () => {
    const plain = await api.post("/games", { bottleId: BOTTLE_ID }, { token: host.token });
    expect(plain.status).toBe(201);
    expect((await prisma.game.findUnique({ where: { id: plain.body.id } })).tasteMode).toBe("CASUAL");

    // Any player may pick any level: it changes what is offered, not the scoring
    const expert = await api.post("/games", { bottleId: BOTTLE_ID, tasteMode: "expert" }, { token: host.token });
    expect(expert.status).toBe(201);
    expect((await prisma.game.findUnique({ where: { id: expert.body.id } })).tasteMode).toBe("EXPERT");
    const state = await api.get(`/games/${expert.body.id}/state`, { token: host.token });
    expect(state.body.game.tasteMode).toBe("EXPERT");
  });

  test("an unknown level is refused", async () => {
    const res = await api.post("/games", { bottleId: BOTTLE_ID, tasteMode: "SOMMELIER" }, { token: host.token });
    expect(res.status).toBe(400);
  });
});

describe("a typed guess that names a flavour group of the bottle's drink", () => {
  test("finds a note in it, at the flavour group's 1 point (2 for a producer's note)", async () => {
    const gameId = (await api.post("/games", { bottleId: BOTTLE_ID }, { token: host.token })).body.id;
    expect((await api.post(`/games/${gameId}/start`, undefined, { token: host.token })).status).toBe(200);

    const guess = await api.post(`/games/${gameId}/guess`, { guessText: "Red fruit" }, { token: host.token });
    expect(guess.status).toBe(200);
    expect(guess.body).toMatchObject({ isCorrect: true, isSpecific: false });
    const stored = await prisma.guess.findFirst({ where: { round: { gameId } }, include: { tastingNote: true } });
    expect(stored).toMatchObject({ matchedVia: "GENERIC_MATCH", isSpecific: false });
    expect(stored.tastingNote.note).toBe("Rainier cherry");
  });
});

describe("what points at the trees (Priority 11)", () => {
  /** A started game of the seeded wine, played by the host alone. */
  async function startedGame() {
    const gameId = (await api.post("/games", { bottleId: BOTTLE_ID }, { token: host.token })).body.id;
    expect((await api.post(`/games/${gameId}/start`, undefined, { token: host.token })).status).toBe(200);
    return gameId;
  }
  const storedGuess = (gameId) => prisma.guess.findFirst({ where: { round: { gameId } } });

  test("the seeded notes are on their drink's tree", async () => {
    const note = await prisma.tastingNote.findFirst({ where: { bottleId: BOTTLE_ID, note: "Rainier cherry" } });
    expect(note.flavourNodeId).toBe("wine-d-cherry");
  });

  test("a typed guess is stored with the node it names", async () => {
    const gameId = await startedGame();
    await api.post(`/games/${gameId}/guess`, { guessText: "Red fruit" }, { token: host.token });
    expect((await storedGuess(gameId)).flavourNodeId).toBe("wine-c-red-fruit");
  });

  test("an alias scores as its node: \"red berries\" is Red fruit", async () => {
    const gameId = await startedGame();
    const guess = await api.post(`/games/${gameId}/guess`, { guessText: "red berries" }, { token: host.token });
    expect(guess.body).toMatchObject({ isCorrect: true, isSpecific: false });
    expect(await storedGuess(gameId)).toMatchObject({ matchedVia: "GENERIC_MATCH", flavourNodeId: "wine-c-red-fruit" });
  });

  test("a wrong guess is stored with the node its words name, plural or not", async () => {
    const gameId = await startedGame();
    const guess = await api.post(`/games/${gameId}/guess`, { guessText: "lemons" }, { token: host.token });
    expect(guess.body.isCorrect).toBe(false);
    expect((await storedGuess(gameId)).flavourNodeId).toBe("wine-d-lemon");
  });

  test("palate stats are kept by node, on the drink's rows", async () => {
    const player = await createUser({ tier: "FREE" });
    const token = await api.login(player.email);
    const gameId = (await api.post("/games", { bottleId: BOTTLE_ID }, { token })).body.id;
    await api.post(`/games/${gameId}/start`, undefined, { token });
    await api.post(`/games/${gameId}/guess`, { guessText: "cherries" }, { token });
    expect((await api.post(`/games/${gameId}/end`, undefined, { token })).status).toBe(200);

    const rows = await prisma.palateCategory.findMany({ where: { userId: player.id } });
    expect(rows.find((r) => r.drinkType === "WINE")).toMatchObject({ category: "cherry", nodeId: "wine-d-cherry", correctGuesses: 1 });
    expect(rows.find((r) => r.drinkType === null)).toMatchObject({ category: "cherry", nodeId: null });
  });

  test("autocomplete finds a node by its alias", async () => {
    const res = await api.get(`/scan/taxonomy/search?q=${encodeURIComponent("passion fruit")}&drinkType=WINE`, { token: host.token });
    expect(res.body.map((n) => n.id)).toContain("wine-d-passionfruit");
  });
});
