/**
 * GET /api/taxonomy/wheel (Priority 14): the flavour wheel's tree for one drink, against a mocked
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

// Today's tree (no levels): origin groups at the top, clusters under them, notes under those, and
// notes sitting straight under an origin group ("floral")
const OLD_TREE = [
  { id: "fruity", name: "fruity", parentId: null, isGeneric: true, sortOrder: 0, colour: null },
  { id: "citrus", name: "citrus", parentId: "fruity", isGeneric: true, sortOrder: 1, colour: null },
  { id: "lemon", name: "lemon", parentId: "citrus", isGeneric: false, sortOrder: 0, colour: null },
  { id: "grapefruit", name: "grapefruit", parentId: "citrus", isGeneric: false, sortOrder: 1, colour: null },
  { id: "cherry", name: "cherry", parentId: "fruity", isGeneric: true, sortOrder: 0, colour: "#123abc" },
  { id: "rainier", name: "Rainier cherry", parentId: "cherry", isGeneric: false, sortOrder: 0, colour: null },
  { id: "berry", name: "berry", parentId: "fruity", isGeneric: true, sortOrder: 2, colour: null },
  { id: "raspberry", name: "raspberry", parentId: "berry", isGeneric: false, sortOrder: 0, colour: null },
  { id: "floral", name: "floral", parentId: null, isGeneric: true, sortOrder: 1, colour: null },
  { id: "violets", name: "violets", parentId: "floral", isGeneric: false, sortOrder: 0, colour: null },
  { id: "rose", name: "rose", parentId: "floral", isGeneric: false, sortOrder: 0, colour: null },
];

const savedSchema = { ...taxonomyService.schema };
let token;
beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(taxonomyService.schema, savedSchema);
  token = signIn(prisma, PLAYER);
  prisma.flavourNode.findMany.mockImplementation(async ({ where }) => (where.drinkTypes.has === "WINE" ? OLD_TREE : []));
  prisma.flavourNode.aggregate.mockResolvedValue({ _count: { _all: OLD_TREE.length }, _max: { updatedAt: new Date("2026-12-01T00:00:00Z") } });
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
    expect(tree.children.map((o) => [o.level, o.name])).toEqual([["ORIGIN", "fruity"], ["ORIGIN", "floral"]]);
    const fruity = tree.children[0];
    // Siblings by sortOrder, then name
    expect(fruity.children.map((c) => c.name)).toEqual(["cherry", "citrus", "berry"]);
    expect(fruity.children.every((c) => c.level === "CLUSTER")).toBe(true);
    expect(fruity.children[1].children.map((d) => [d.level, d.name])).toEqual([["DESCRIPTOR", "lemon"], ["DESCRIPTOR", "grapefruit"]]);
  });

  test("filters by drink: approved nodes of that drink only", async () => {
    await getWheel("?drink=beer");
    expect(prisma.flavourNode.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { approved: true, drinkTypes: { has: "BEER" } },
    }));
  });

  test("filters by mode once nodes have a minMode: a mode sees its own and easier nodes", async () => {
    Object.assign(taxonomyService.schema, { minMode: true, minModeNullable: false });
    await getWheel("?drink=WINE&mode=CASUAL");
    expect(prisma.flavourNode.findMany.mock.calls[0][0].where).toEqual({
      approved: true, drinkTypes: { has: "WINE" }, minMode: { in: ["CASUAL"] },
    });
    await getWheel("?drink=WINE&mode=ENTHUSIAST");
    expect(prisma.flavourNode.findMany.mock.calls[1][0].where.minMode).toEqual({ in: ["CASUAL", "ENTHUSIAST"] });
    await getWheel("?drink=WINE");
    expect(prisma.flavourNode.findMany.mock.calls[2][0].where).not.toHaveProperty("minMode");
  });

  test("a mode is no filter while nodes have no minMode", async () => {
    Object.assign(taxonomyService.schema, { minMode: false });
    await getWheel("?drink=WINE&mode=CASUAL");
    expect(prisma.flavourNode.findMany.mock.calls[0][0].where).toEqual({ approved: true, drinkTypes: { has: "WINE" } });
  });

  test("a drink the database has no trees for yet (sake) is an empty wheel", async () => {
    taxonomyService.schema.drinks = new Set(["WINE", "BEER", "SPIRITS", "OTHER"]);
    const res = await getWheel("?drink=SAKE");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "drink:SAKE", name: "Sake", level: "DRINK", colour: null, children: [] });
    expect(prisma.flavourNode.findMany).not.toHaveBeenCalled();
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
    for (const word of ["note", "sourceTier", "bottle", "genericNote", "tastingNote", "approved", "drinkTypes"]) {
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
    prisma.flavourNode.aggregate.mockResolvedValue({ _count: { _all: OLD_TREE.length }, _max: { updatedAt: new Date("2026-12-02T00:00:00Z") } });
    const changed = await getWheel("?drink=WINE", { "If-None-Match": first });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(first);
  });
});

describe("the tree from before levels (the adapter)", () => {
  const tree = taxonomyService.buildWheelTree(OLD_TREE, "WINE", { levels: false });

  test("origin groups get their own ids, which can't be picked", () => {
    expect(tree.children.map((o) => o.id)).toEqual(["origin:fruity", "origin:floral"]);
    expect(taxonomyService.isPickableId("origin:fruity")).toBe(false);
    expect(taxonomyService.isPickableId("drink:WINE")).toBe(false);
  });

  test("notes straight under an origin group become a cluster with its id and name", () => {
    const floral = tree.children[1];
    expect(floral.children).toHaveLength(1);
    expect(floral.children[0]).toMatchObject({ id: "floral", name: "floral", level: "CLUSTER" });
    // rose before violets: equal sortOrder, then by name
    expect(floral.children[0].children.map((d) => d.name)).toEqual(["rose", "violets"]);
  });

  test("colours: stored, else the starter colour for the name, else the fallback palette; none below clusters", () => {
    const [cherry, citrus, berry] = tree.children[0].children;
    expect(cherry.colour).toBe("#123ABC");
    expect(citrus.colour).toBe("#8CC63F");
    expect(tree.children[1].children[0].colour).toBe("#8C84C2"); // floral
    expect(FALLBACK_PALETTE).toContain(berry.colour);
    expect(taxonomyService.buildWheelTree(OLD_TREE, "WINE", { levels: false }).children[0].children[2].colour).toBe(berry.colour);
    expect(tree.children.every((o) => o.colour === null)).toBe(true);
    expect(citrus.children.every((d) => d.colour === null)).toBe(true);
  });
});

describe("the per-drink trees with levels", () => {
  const nodes = [
    { id: "wine", name: "Wine", parentId: null, level: "DRINK", isGeneric: true },
    { id: "primary", name: "Primary", parentId: "wine", level: "ORIGIN", isGeneric: true, sortOrder: 0 },
    { id: "red", name: "Red fruit", parentId: "primary", level: "CLUSTER", isGeneric: true, sortOrder: 0 },
    { id: "rasp", name: "Raspberry", parentId: "red", level: "DESCRIPTOR", isGeneric: false },
    { id: "faults", name: "Faults", parentId: "wine", level: "ORIGIN", isGeneric: true, sortOrder: 9 },
    { id: "cork", name: "Cork taint", parentId: "faults", level: "CLUSTER", isGeneric: true, sortOrder: 0 },
    { id: "ox", name: "Oxidation", parentId: "faults", level: "CLUSTER", isGeneric: true, sortOrder: 1 },
    { id: "empty", name: "Empty group", parentId: "wine", level: "ORIGIN", isGeneric: true, sortOrder: 5 },
  ];
  const tree = taxonomyService.buildWheelTree(nodes, "WINE", { levels: true });

  test("keeps the tree's own ids and levels, and drops origin groups with no clusters", () => {
    expect(tree.children.map((o) => o.id)).toEqual(["primary", "faults"]);
    expect(tree.children[0].children[0]).toMatchObject({ id: "red", level: "CLUSTER", colour: "#D93A3A" });
    expect(tree.children[0].children[0].children[0]).toMatchObject({ id: "rasp", level: "DESCRIPTOR" });
  });

  test("each fault cluster takes the next fault colour", () => {
    expect(tree.children[1].children.map((c) => c.colour)).toEqual(["#8B2A3B", "#A85C4A"]);
  });
});
