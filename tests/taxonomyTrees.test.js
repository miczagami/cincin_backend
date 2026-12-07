/**
 * CinCin's flavour trees (Priority 10): prisma/taxonomy/trees.js is fit to load, and the newest
 * migration build.js wrote from it matches it, so what is reviewed is what the database gets.
 */
const { TREES } = require("../prisma/taxonomy/trees");
const {
  buildNodes, problemsWith, migrationSql, newestTaxonomyMigration, parseDescriptors, idOf,
} = require("../prisma/taxonomy/build");
const { STARTER_COLOURS, FAULT_COLOURS } = require("../src/utils/wheelColours");

const nodes = buildNodes();
const of = (drink, level) => nodes.filter((n) => n.drinkTypes[0] === drink && (!level || n.level === level));
const RANK = { CASUAL: 0, ENTHUSIAST: 1, EXPERT: 2 };
const atOrBelow = (mode) => (n) => RANK[n.minMode] <= RANK[mode];

describe("the flavour trees", () => {
  test("have nothing wrong with them", () => {
    expect(problemsWith(nodes)).toEqual([]);
  });

  test("one tree for each drink but other", () => {
    expect(Object.keys(TREES).sort()).toEqual(["BEER", "SAKE", "SPIRITS", "WINE"]);
  });

  test.each(["WINE", "BEER", "SPIRITS", "SAKE"])("%s: about 50 to 90 descriptors, and a full wheel even at Casual", (drink) => {
    const descriptors = of(drink, "DESCRIPTOR").length;
    expect(descriptors).toBeGreaterThanOrEqual(50);
    expect(descriptors).toBeLessThanOrEqual(95);
    const casual = of(drink).filter(atOrBelow("CASUAL"));
    expect(casual.filter((n) => n.level === "ORIGIN").length).toBeGreaterThanOrEqual(2);
    expect(casual.filter((n) => n.level === "CLUSTER").length).toBeGreaterThanOrEqual(5);
    // Each level shows more than the one below it
    const at = (mode) => of(drink, "DESCRIPTOR").filter(atOrBelow(mode)).length;
    expect(at("CASUAL")).toBeLessThan(at("ENTHUSIAST"));
    expect(at("ENTHUSIAST")).toBeLessThan(at("EXPERT"));
  });

  test("every node is one drink's, approved and of a known level", () => {
    for (const node of nodes) {
      expect(node.drinkTypes).toHaveLength(1);
      expect(node.approved).toBe(true);
      expect(["ORIGIN", "CLUSTER", "DESCRIPTOR"]).toContain(node.level);
    }
  });

  test("wine's clusters are the poster's fourteen, in its colours, and a faults group", () => {
    const clusters = of("WINE", "CLUSTER");
    for (const { colour, names } of STARTER_COLOURS) {
      expect(clusters.find((c) => c.name === names[0])).toMatchObject({ colour });
    }
    const faults = of("WINE", "ORIGIN").find((o) => o.name === "Faults");
    expect(faults.minMode).toBe("ENTHUSIAST");
    expect(clusters.filter((c) => c.parentId === faults.id).map((c) => c.colour)).toEqual(FAULT_COLOURS);
  });

  test("only clusters have colours, and each one has one", () => {
    expect(nodes.filter((n) => n.level === "CLUSTER").every((n) => /^#[0-9A-F]{6}$/.test(n.colour))).toBe(true);
    expect(nodes.filter((n) => n.level !== "CLUSTER").every((n) => n.colour === null)).toBe(true);
  });

  test("ids are made from the drink, the level and the name, so they stay put", () => {
    expect(of("WINE").find((n) => n.name === "Red fruit").id).toBe("wine-c-red-fruit");
    expect(of("WINE").find((n) => n.name === "cherry").id).toBe("wine-d-cherry");
    expect(of("SAKE").find((n) => n.name === "Fruit & flower").id).toBe("sake-o-fruit-flower");
    expect(idOf("SPIRITS", "CLUSTER", "Tree / stone / green fruit")).toBe("spirits-c-tree-stone-green-fruit");
  });
});

describe("the migration", () => {
  test("the newest one build.js wrote is these trees", () => {
    const newest = newestTaxonomyMigration();
    expect(newest).not.toBeNull();
    expect(newest.sql).toBe(migrationSql());
  });

  test("upserts each level in its own statement, parents first, and deletes nothing", () => {
    const sql = migrationSql();
    const inserts = [...sql.matchAll(/INSERT INTO "flavour_nodes"[^;]*?VALUES\n {2}\('([^']+)'/g)].map((m) => m[1]);
    expect(inserts).toEqual(["wine-o-fruit", "wine-c-red-fruit", "wine-d-cherry"]);
    expect(sql.match(/ON CONFLICT \("id"\) DO UPDATE/g)).toHaveLength(3);
    expect(sql).not.toMatch(/DELETE|DROP|TRUNCATE/);
  });

  test("quotes names safely", () => {
    const sql = migrationSql(buildNodes({
      WINE: [{ name: "Fruit", clusters: [{ name: "Red fruit", descriptors: "maker's cherry" }] }],
    }));
    expect(sql).toContain("'maker''s cherry'");
  });

  test("won't be written from trees with something wrong", () => {
    expect(() => migrationSql(buildNodes({
      WINE: [{ name: "Fruit", clusters: [{ name: "Red fruit", descriptors: "cherry, Cherry" }] }],
    }))).toThrow('WINE has "Cherry" twice');
  });
});

describe("checking the trees", () => {
  test("descriptors are written casual | enthusiast | expert", () => {
    expect(parseDescriptors("a, b | c | d")).toEqual([
      { name: "a", minMode: "CASUAL" }, { name: "b", minMode: "CASUAL" },
      { name: "c", minMode: "ENTHUSIAST" }, { name: "d", minMode: "EXPERT" },
    ]);
    expect(parseDescriptors(" | | e")).toEqual([{ name: "e", minMode: "EXPERT" }]);
  });

  test("a descriptor below its cluster's level, or a cluster with none at its own, is refused", () => {
    const problems = problemsWith(buildNodes({
      BEER: [{ name: "Malt", clusters: [
        { name: "Roasted", mode: "ENTHUSIAST", descriptors: "coffee | | burnt" },
      ]}],
    }));
    expect(problems.sort()).toEqual([
      '"coffee" is at CASUAL, below its cluster "Roasted"',
      'The cluster "Roasted" has no descriptor at its own level, ENTHUSIAST',
    ]);
  });

  test("an origin group is at the level of its easiest cluster", () => {
    const [origin] = buildNodes({
      SAKE: [{ name: "Age", clusters: [
        { name: "Aged", mode: "EXPERT", descriptors: " | | soy sauce" },
        { name: "Wood", mode: "ENTHUSIAST", descriptors: " | cedar" },
      ]}],
    });
    expect(origin).toMatchObject({ level: "ORIGIN", minMode: "ENTHUSIAST" });
  });
});
