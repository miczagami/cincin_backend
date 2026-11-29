/**
 * Smoke: sponsored tastings in the discovery feed (#15).
 *
 * There is no admin API for sponsored tastings yet, so the tests create and approve them in the
 * database, the way an operator does today.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

let bottleCounter = 0;
async function createBottle() {
  bottleCounter += 1;
  return prisma.bottle.create({
    data: { name: `Sponsored Smoke Shiraz ${Date.now()}-${bottleCounter}`, category: "WINE" },
  });
}

/** A sponsored tasting that would be live in the feed, apart from what `fields` changes. */
async function createSponsoredTasting(fields = {}) {
  const bottle = await createBottle();
  return prisma.sponsoredTasting.create({
    data: {
      bottleId: bottle.id,
      brandName: "Example Estate",
      headline: "Taste the Coastal Shiraz",
      description: "Can you pick the pepper and plum?",
      targetRegions: [],
      targetDrinkTypes: [],
      isActive: true,
      reviewStatus: "APPROVED",
      abacReference: "ABAC-2026-0001",
      ...fields,
    },
  });
}

async function feedFor(user) {
  const token = await api.login(user.email);
  const res = await api.get("/commerce/feed", { token });
  expect(res.status).toBe(200);
  return res.body.items;
}

const sponsoredIds = (items) => items.filter((i) => i.isSponsored).map((i) => i.id);

describe("sponsor copy review", () => {
  test("a sponsored tasting whose copy is still a draft stays out of the feed", async () => {
    const draft = await createSponsoredTasting({ reviewStatus: "DRAFT", abacReference: null });
    const approved = await createSponsoredTasting();

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).toContain(approved.id);
    expect(ids).not.toContain(draft.id);
  });

  test("approving sponsor copy without an ABAC pre-vetting reference is refused", async () => {
    const draft = await createSponsoredTasting({ reviewStatus: "DRAFT", abacReference: null });

    for (const abacReference of [null, "", "   "]) {
      await expect(prisma.sponsoredTasting.update({
        where: { id: draft.id },
        data: { reviewStatus: "APPROVED", abacReference },
      })).rejects.toThrow(/sponsored_tastings_approved_needs_abac_reference/);
    }

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).not.toContain(draft.id);
  });

  test("a new sponsored tasting starts inactive, so even approved copy waits to be switched on", async () => {
    const bottle = await createBottle();
    const created = await prisma.sponsoredTasting.create({
      data: {
        bottleId: bottle.id,
        brandName: "Example Estate",
        headline: "Taste the Coastal Shiraz",
        targetRegions: [],
        targetDrinkTypes: [],
        reviewStatus: "APPROVED",
        abacReference: "ABAC-2026-0002",
      },
    });

    const ids = sponsoredIds(await feedFor(await createUser()));
    expect(ids).not.toContain(created.id);
  });
});

describe("sponsored points in the feed", () => {
  test("a sponsored tasting offers a flat bonus, as bonusPoints, and no double points", async () => {
    const tasting = await createSponsoredTasting();

    const item = (await feedFor(await createUser())).find((i) => i.id === tasting.id);
    expect(item.bonusPoints).toBe(10);
    expect(item).not.toHaveProperty("doublePoints");
  });
});
