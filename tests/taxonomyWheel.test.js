/**
 * GET /api/taxonomy/wheel (Priority 14, per-drink trees from Priority 10): the flavour wheel's tree
 * for one drink, and the guess box's autocomplete (GET /api/scan/taxonomy/search), against a mocked
 * database. Taxonomy only: the database mock has no bottles or tasting notes to read, and the
 * answer is checked to carry nothing but the tree's own fields.
 */
jest.mock("../src/config/database", () => ({
  session: { findUnique: jest.fn() },
  flavourNode: { findMany: jest.fn(), aggregate: jest.fn() },
}));

const prisma = require("../src/config/database");
const { signIn } = require("./signedIn");
const app = require("../src/app");
const taxonomyService = require("../src/services/taxonomyService");
const { FALLBACK_PALETTE } = require("../src/utils/wheelColours");
const { listenDuringTests } = require("./listening");

const server = listenDuringTests(app);
const PLAYER = { id: "user-1", displayName: "Sam", subscriptionTier: "FREE", ageVerified: true, emailVerified: true, deletedAt: null };

// A drink's tree: origin groups, clusters, descriptors (the faults' clusters take the fault colours)
const TREE = [
  { id: "o-fruit", name: "Fruit", parentId: null, level: "ORIGIN", sortOrder: 0, colour: null },
  { id: "c-citrus", name: "Citrus", parentId: "o-fruit", level: "CLUSTER", sortOrder: 1, colour: null },
  { id: "lemon", name: "lemon", parentId: "c-citrus", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "grapefruit", name: "grapefruit", parentId: "c-citrus", level: "DESCRIPTOR", sortOrder: 1, colour: null },
  { id: "c-red", name: "Red fruit", parentId: "o-fruit", level: "CLUSTER", sortOrder: 0, colour: "#123abc", aliases: ["red berries"] },
  { id: "cherry", name: "cherry", parentId: "c-red", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "c-odd", name: "Odd fruit", parentId: "o-fruit", level: "CLUSTER", sortOrder: 2, colour: null },
  { id: "kiwano", name: "kiwano", parentId: "c-odd", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "o-faults", name: "Faults", parentId: null, level: "ORIGIN", sortOrder: 2, colour: null },
  { id: "c-cork", name: "Cork taint", parentId: "o-faults", level: "CLUSTER", sortOrder: 0, colour: null },
  { id: "musty", name: "musty", parentId: "c-cork", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "c-ox", name: "Oxidised", parentId: "o-faults", level: "CLUSTER", sortOrder: 1, colour: null },
  { id: "bruised", name: "bruised apple", parentId: "c-ox", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "o-floral", name: "Flowers", parentId: null, level: "ORIGIN", sortOrder: 1, colour: null },
  { id: "c-floral", name: "Floral", parentId: "o-floral", level: "CLUSTER", sortOrder: 0, colour: null },
  { id: "violet", name: "violet", parentId: "c-floral", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  { id: "rose", name: "rose", parentId: "c-floral", level: "DESCRIPTOR", sortOrder: 0, colour: null },
  // An origin group with no cluster shown is left off the wheel
  { id: "o-empty", name: "Empty", parentId: null, level: "ORIGIN", sortOrder: 3, colour: null },
];

let token;
beforeEach(() => {
  jest.clearAllMocks();
  token = signIn(prisma, PLAYER);
  prisma.flavourNode.findMany.mockImplementation(async ({ where }) => (where.drinkTypes.has === "WINE" ? TREE : []));
  prisma.flavourNode.aggregate.mockResolvedValue({ _count: { _all: TREE.length }, _max: { updatedAt: new Date("2026-12-01T00:00:00Z") } });
});

const getWheel = (query, headers = {}) => fetch(`${server.base}/api/taxonomy/wheel${query}`, {
  headers: { Authorization: `Bearer ${token}`, ...headers },
});

/** Every key used anywhere in the tree. */
function keysIn(node, keys = new Set()) {
  Object.keys(node).forEach((k) => keys.add(k));
  (node.children || []).forEach((child) => keysIn(child, keys));
  return keys;
}

describe("GET /api/taxonomy/wheel", () => {
  test("answers one nested tree: the drink, origin groups, clusters, descriptors", async () => {
    const res = await getWheel("?drink=WINE");
    expect(res.status).toBe(200);
    const tree = await res.json();
    expect(tree).toMatchObject({ id: "drink:WINE", name: "Wine", level: "DRINK", colour: null });
    // Siblings by sortOrder, then name; the origin group with no cluster is left off
    expect(tree.children.map((o) => [o.level, o.id])).toEqual([["ORIGIN", "o-fruit"], ["ORIGIN", "o-floral"], ["ORIGIN", "o-faults"]]);
    const fruit = tree.children[0];
    expect(fruit.children.map((c) => [c.level, c.name])).toEqual([["CLUSTER", "Red fruit"], ["CLUSTER", "Citrus"], ["CLUSTER", "Odd fruit"]]);
    expect(fruit.children[1].children.map((d) => [d.level, d.name])).toEqual([["DESCRIPTOR", "lemon"], ["DESCRIPTOR", "grapefruit"]]);
    expect(tree.children[1].children[0].children.map((d) => d.name)).toEqual(["rose", "violet"]);
  });

  test("filters by drink: approved nodes of that drink only", async () => {
    await getWheel("?drink=beer");
    expect(prisma.flavourNode.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { approved: true, drinkTypes: { has: "BEER" } },
    }));
  });

  test("filters by taste level: a level sees its own nodes and those below", async () => {
    await getWheel("?drink=WINE&mode=CASUAL");
    expect(prisma.flavourNode.findMany.mock.calls[0][0].where).toEqual({
      approved: true, drinkTypes: { has: "WINE" }, minMode: { in: ["CASUAL"] },
    });
    await getWheel("?drink=WINE&mode=enthusiast");
    expect(prisma.flavourNode.findMany.mock.calls[1][0].where.minMode).toEqual({ in: ["CASUAL", "ENTHUSIAST"] });
    await getWheel("?drink=WINE&mode=EXPERT");
    expect(prisma.flavourNode.findMany.mock.calls[2][0].where.minMode).toEqual({ in: ["CASUAL", "ENTHUSIAST", "EXPERT"] });
    await getWheel("?drink=WINE");
    expect(prisma.flavourNode.findMany.mock.calls[3][0].where).not.toHaveProperty("minMode");
  });

  test("sake has a wheel of its own", async () => {
    const res = await getWheel("?drink=SAKE");
    expect(res.status).toBe(200);
    expect(prisma.flavourNode.findMany.mock.calls[0][0].where.drinkTypes).toEqual({ has: "SAKE" });
    expect(await res.json()).toEqual({ id: "drink:SAKE", name: "Sake", level: "DRINK", colour: null, children: [] });
  });

  test("refuses an unknown drink or mode, or none", async () => {
    expect((await getWheel("?drink=CIDER")).status).toBe(400);
    expect((await getWheel("?drink=WINE&mode=MASTER")).status).toBe(400);
    expect((await getWheel("")).status).toBe(400);
  });

  test("needs a signed-in player", async () => {
    const res = await fetch(`${server.base}/api/taxonomy/wheel?drink=WINE`);
    expect(res.status).toBe(401);
  });

  test("carries no bottle or tasting-note fields: only the tree's own", async () => {
    const res = await getWheel("?drink=WINE");
    const tree = await res.json();
    expect([...keysIn(tree)].sort()).toEqual(["children", "colour", "id", "level", "name"]);
    const text = JSON.stringify(tree);
    // Nor a node's aliases (Priority 11): they are for matching words, not for the wheel
    for (const word of ["note", "sourceTier", "bottle", "genericNote", "tastingNote", "approved", "drinkTypes", "aliases"]) {
      expect(text).not.toMatch(new RegExp(`"${word}"\\s*:`, "i"));
    }
    // It never asks the database for any
    expect(Object.keys(prisma)).toEqual(["session", "flavourNode"]);
    expect(Object.keys(prisma.flavourNode.findMany.mock.calls[0][0].select)).toEqual(
      expect.not.arrayContaining(["drinkTypes", "approved", "aiExtended"])
    );
  });

  test("caches for an hour, with an ETag that a revalidation meets with 304", async () => {
    const res = await getWheel("?drink=WINE");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    const etag = res.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]{20}"$/);
    const again = await getWheel("?drink=WINE", { "If-None-Match": etag });
    expect(again.status).toBe(304);
    expect(prisma.flavourNode.findMany).toHaveBeenCalledTimes(1);
  });

  test("the ETag changes when the taxonomy does, and differs by drink and mode", async () => {
    const first = (await getWheel("?drink=WINE")).headers.get("etag");
    expect((await getWheel("?drink=BEER")).headers.get("etag")).not.toBe(first);
    expect((await getWheel("?drink=WINE&mode=CASUAL")).headers.get("etag")).not.toBe(first);
    prisma.flavourNode.aggregate.mockResolvedValue({ _count: { _all: TREE.length }, _max: { updatedAt: new Date("2026-12-02T00:00:00Z") } });
    const changed = await getWheel("?drink=WINE", { "If-None-Match": first });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(first);
  });
});

describe("building the tree", () => {
  const tree = taxonomyService.buildWheelTree(TREE, "WINE");
  const [fruit, floral, faults] = tree.children;

  test("keeps the nodes' own ids and levels; the drink at the centre can't be picked", () => {
    expect(fruit.children[0]).toMatchObject({ id: "c-red", level: "CLUSTER" });
    expect(fruit.children[0].children[0]).toMatchObject({ id: "cherry", level: "DESCRIPTOR" });
    expect(taxonomyService.isPickableId("drink:WINE")).toBe(false);
    expect(taxonomyService.isPickableId("cherry")).toBe(true);
  });

  test("colours: stored, else the starter colour for the name, else the fallback palette; none below clusters", () => {
    const [red, citrus, odd] = fruit.children;
    expect(red.colour).toBe("#123ABC");
    expect(citrus.colour).toBe("#8CC63F");
    expect(floral.children[0].colour).toBe("#8C84C2");
    expect(FALLBACK_PALETTE).toContain(odd.colour);
    expect(taxonomyService.buildWheelTree(TREE, "WINE").children[0].children[2].colour).toBe(odd.colour);
    expect(tree.children.every((o) => o.colour === null)).toBe(true);
    expect(citrus.children.every((d) => d.colour === null)).toBe(true);
  });

  test("each fault cluster takes the next fault colour", () => {
    expect(faults.children.map((c) => c.colour)).toEqual(["#8B2A3B", "#A85C4A"]);
  });

  test("a node whose parent isn't shown at the level is left off with it", () => {
    const casual = taxonomyService.buildWheelTree(TREE.filter((n) => n.id !== "c-citrus"), "WINE");
    const names = JSON.stringify(casual);
    expect(names).not.toMatch(/lemon|grapefruit/);
  });
});

describe("GET /api/scan/taxonomy/search (autocomplete)", () => {
  const search = (query) => fetch(`${server.base}/api/scan/taxonomy/search${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  beforeEach(() => {
    prisma.flavourNode.findMany.mockResolvedValue([
      { id: "c-red", name: "Red fruit", level: "CLUSTER", parent: { name: "Fruit", level: "ORIGIN" } },
      { id: "redcurrant", name: "redcurrant", level: "DESCRIPTOR", parent: { name: "Red fruit", level: "CLUSTER" } },
      { id: "dried-red", name: "sun-dried red pepper", level: "DESCRIPTOR", parent: { name: "Vegetable", level: "CLUSTER" } },
    ]);
  });

  test("offers clusters and descriptors of the drink's tree at the game's taste level", async () => {
    const res = await search("?q=red&drinkType=wine&mode=casual");
    expect(res.status).toBe(200);
    expect(prisma.flavourNode.findMany.mock.calls[0][0].where).toEqual({
      // A name holding the words, or an alias that is them (Priority 11)
      OR: [{ name: { contains: "red", mode: "insensitive" } }, { aliases: { has: "red" } }],
      approved: true,
      level: { in: ["CLUSTER", "DESCRIPTOR"] },
      drinkTypes: { has: "WINE" },
      minMode: { in: ["CASUAL"] },
    });
    expect(await res.json()).toEqual([
      { id: "c-red", name: "Red fruit", level: "CLUSTER", isGeneric: true, parent: null },
      { id: "redcurrant", name: "redcurrant", level: "DESCRIPTOR", isGeneric: false, parent: { name: "Red fruit" } },
      { id: "dried-red", name: "sun-dried red pepper", level: "DESCRIPTOR", isGeneric: false, parent: { name: "Vegetable" } },
    ]);
  });

  test("names that start with the words come first, and the limit holds", async () => {
    prisma.flavourNode.findMany.mockResolvedValue([
      { id: "a", name: "dried cherry", level: "DESCRIPTOR", parent: { name: "Dried fruit", level: "CLUSTER" } },
      { id: "b", name: "cherry", level: "DESCRIPTOR", parent: { name: "Red fruit", level: "CLUSTER" } },
    ]);
    const res = await search("?q=cherry&limit=1");
    expect((await res.json()).map((n) => n.id)).toEqual(["b"]);
  });

  test("sake is a drink it knows; an unknown drink or level is refused", async () => {
    expect((await search("?q=rice&drinkType=SAKE")).status).toBe(200);
    expect((await search("?q=rice&drinkType=CIDER")).status).toBe(400);
    expect((await search("?q=rice&mode=MASTER")).status).toBe(400);
  });
});
