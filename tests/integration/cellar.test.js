/**
 * The Cellar (#97), the tab that was Buy: the bottles a player has scanned or played, with their
 * rating and note, the notes their table found, their latest game of each, and the featured seller
 * (the retailer link with the highest bid). Staff enter links and bids in the admin dashboard.
 */
const { startServer, client, createUser, prisma } = require("./helpers");
const { setStaffRole } = require("../../scripts/set-staff-role");
const { purgeDeletedAccounts } = require("../../src/services/accountPurgeService");

const PENFOLDS = "seed-penfolds-bin-389-cabernet-shiraz";
const CLOUDY_BAY = "seed-cloudy-bay-sauvignon-blanc";
const PACIFIC_ALE = "seed-stone---wood-pacific-ale";

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(async () => {
  server.close();
  await prisma.$disconnect();
});

async function player(tier = "FREE") {
  const user = await createUser({ tier });
  return { ...user, token: await api.login(user.email) };
}

const scan = (user, bottleId, createdAt = new Date()) =>
  prisma.bottleScan.create({ data: { userId: user.id, bottleId, inputMethod: "MANUAL_SEARCH", createdAt } });

// A solo game of one round, guessing `guessText`, played to its end
async function playSolo(user, bottleId, guessText) {
  const created = await api.post("/games", { bottleId, multiplayerType: "PASS_THE_PHONE", maxRounds: 1 }, { token: user.token });
  expect(created.status).toBe(201);
  const gameId = created.body.id;
  expect((await api.post(`/games/${gameId}/start`, undefined, { token: user.token })).status).toBe(200);
  expect((await api.post(`/games/${gameId}/guess`, { guessText }, { token: user.token })).status).toBe(200);
  expect((await api.post(`/games/${gameId}/advance`, undefined, { token: user.token })).status).toBe(200);
  return prisma.game.findUnique({ where: { id: gameId } });
}

async function newBottle(fields = {}) {
  return prisma.bottle.create({
    data: { name: `Cellar Test ${Date.now()}${Math.random()}`, category: "WINE", subcategory: "Pinot Noir", ...fields },
  });
}

const cellarOf = async (user) => {
  const res = await api.get("/cellar", { token: user.token });
  expect(res.status).toBe(200);
  return res.body;
};
const bottleIn = (cellar, bottleId) => cellar.bottles.find((b) => b.bottleId === bottleId);

describe("GET /api/cellar", () => {
  test("needs a sign-in", async () => {
    expect((await api.get("/cellar")).status).toBe(401);
  });

  test("a new player's Cellar is empty", async () => {
    expect(await cellarOf(await player())).toEqual({ bottles: [], total: 0 });
  });

  test("lists the bottles a player scanned and played, once each, most recent first", async () => {
    const me = await player();
    await scan(me, PACIFIC_ALE, new Date(Date.now() - 3 * 3600e3));
    await scan(me, PENFOLDS, new Date(Date.now() - 2 * 3600e3));
    await scan(me, PENFOLDS, new Date(Date.now() - 1 * 3600e3));
    await playSolo(me, CLOUDY_BAY, "passionfruit");

    const cellar = await cellarOf(me);
    expect(cellar.total).toBe(3);
    expect(cellar.bottles.map((b) => b.bottleId)).toEqual([CLOUDY_BAY, PENFOLDS, PACIFIC_ALE]);
  });

  test("never lists another player's bottles", async () => {
    const me = await player();
    const other = await player();
    await scan(other, PENFOLDS);
    await playSolo(other, CLOUDY_BAY, "passionfruit");
    expect((await cellarOf(me)).bottles).toEqual([]);
  });

  test("each bottle has its style", async () => {
    const me = await player();
    await scan(me, PENFOLDS);
    await scan(me, CLOUDY_BAY);
    await scan(me, PACIFIC_ALE);
    const cellar = await cellarOf(me);
    expect(bottleIn(cellar, PENFOLDS).style).toBe("RED");
    expect(bottleIn(cellar, CLOUDY_BAY).style).toBe("WHITE");
    expect(bottleIn(cellar, PACIFIC_ALE)).toMatchObject({ category: "BEER", style: null });
  });

  test("a played bottle has its latest game: when, what it was, the player's points and the notes found", async () => {
    const me = await player();
    await playSolo(me, PENFOLDS, "cedar");
    const game = await playSolo(me, PENFOLDS, "vanilla");

    const bottle = bottleIn(await cellarOf(me), PENFOLDS);
    expect(bottle.lastPlayed).toEqual({ at: game.endedAt.toISOString(), context: "Solo session", points: 2 });
    expect(bottle.tableNotes).toEqual(["vanilla"]); // the latest game's, not the one before
    expect(bottle.lastScannedAt).toBeNull();
  });

  test("a game with others is named by its type, and the table's notes include everyone's", async () => {
    const me = await player("PRO");
    const created = await api.post("/games", {
      bottleId: PENFOLDS, multiplayerType: "PASS_THE_PHONE", maxRounds: 1, guestPlayerNames: ["Sam"],
    }, { token: me.token });
    const gameId = created.body.id;
    await api.post(`/games/${gameId}/start`, undefined, { token: me.token });
    await api.post(`/games/${gameId}/guess`, { guessText: "vanilla" }, { token: me.token });
    await api.post(`/games/${gameId}/advance`, undefined, { token: me.token });
    const guest = await prisma.guestPlayer.findFirst({ where: { gameId } });
    await api.post(`/games/${gameId}/guess`, { guessText: "plum", isGuest: true, guestPlayerId: guest.id }, { token: me.token });
    await api.post(`/games/${gameId}/advance`, undefined, { token: me.token });
    expect((await prisma.game.findUnique({ where: { id: gameId } })).status).toBe("COMPLETED");

    const bottle = bottleIn(await cellarOf(me), PENFOLDS);
    expect(bottle.lastPlayed.context).toBe("Pass the Phone");
    expect(bottle.tableNotes.sort()).toEqual(["plum", "vanilla"]);
  });

  test("a bottle only scanned has no game, and its scan date", async () => {
    const me = await player();
    const scanned = await scan(me, PENFOLDS);
    expect(bottleIn(await cellarOf(me), PENFOLDS)).toMatchObject({
      lastPlayed: null, tableNotes: [], lastScannedAt: scanned.createdAt.toISOString(), rating: null, notes: null,
    });
  });

  test("a game that didn't complete doesn't put its bottle in the Cellar", async () => {
    const me = await player();
    await api.post("/games", { bottleId: PENFOLDS, multiplayerType: "PASS_THE_PHONE" }, { token: me.token });
    expect((await cellarOf(me)).bottles).toEqual([]);
  });
});

describe("PUT /api/cellar/:bottleId", () => {
  test("saves, changes and clears a rating and a note", async () => {
    const me = await player();
    await scan(me, PENFOLDS);

    let res = await api.put(`/cellar/${PENFOLDS}`, { rating: 4, notes: "  Dark plum, cassis.  " }, { token: me.token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bottleId: PENFOLDS, rating: 4, notes: "Dark plum, cassis." });

    res = await api.put(`/cellar/${PENFOLDS}`, { rating: 5 }, { token: me.token });
    expect(res.body).toEqual({ bottleId: PENFOLDS, rating: 5, notes: "Dark plum, cassis." }); // the note is kept
    expect(bottleIn(await cellarOf(me), PENFOLDS)).toMatchObject({ rating: 5, notes: "Dark plum, cassis." });

    res = await api.put(`/cellar/${PENFOLDS}`, { rating: null, notes: "   " }, { token: me.token });
    expect(res.body).toEqual({ bottleId: PENFOLDS, rating: null, notes: null });
  });

  test("works for a bottle played but never scanned", async () => {
    const me = await player();
    await playSolo(me, CLOUDY_BAY, "passionfruit");
    expect((await api.put(`/cellar/${CLOUDY_BAY}`, { rating: 3 }, { token: me.token })).status).toBe(200);
  });

  test.each([
    [{ rating: 0 }], [{ rating: 6 }], [{ rating: 2.5 }], [{ rating: "4" }],
    [{ notes: "x".repeat(501) }], [{ notes: 7 }], [{}],
  ])("refuses %j with 400", async (body) => {
    const me = await player();
    await scan(me, PENFOLDS);
    expect((await api.put(`/cellar/${PENFOLDS}`, body, { token: me.token })).status).toBe(400);
  });

  test("a note of exactly 500 characters is saved", async () => {
    const me = await player();
    await scan(me, PENFOLDS);
    expect((await api.put(`/cellar/${PENFOLDS}`, { notes: "x".repeat(500) }, { token: me.token })).status).toBe(200);
  });

  test("answers 404 for a bottle not in the player's Cellar", async () => {
    const me = await player();
    const other = await player();
    await scan(other, PENFOLDS);
    expect((await api.put(`/cellar/${PENFOLDS}`, { rating: 4 }, { token: me.token })).status).toBe(404);
    expect((await api.put("/cellar/no-such-bottle", { rating: 4 }, { token: me.token })).status).toBe(404);
  });

  test("one player's rating isn't another's", async () => {
    const me = await player();
    const other = await player();
    await scan(me, PENFOLDS);
    await scan(other, PENFOLDS);
    await api.put(`/cellar/${PENFOLDS}`, { rating: 2 }, { token: other.token });
    expect(bottleIn(await cellarOf(me), PENFOLDS).rating).toBeNull();
  });
});

describe("POST /api/cellar/:bottleId (a bottle looked up, not played)", () => {
  test("needs a sign-in", async () => {
    expect((await api.post(`/cellar/${PENFOLDS}`)).status).toBe(401);
  });

  test("puts a bottle picked from search in the Cellar, at the top", async () => {
    const me = await player();
    await scan(me, PACIFIC_ALE, new Date(Date.now() - 3600e3));

    const res = await api.post(`/cellar/${CLOUDY_BAY}`, undefined, { token: me.token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bottleId: CLOUDY_BAY });

    const cellar = await cellarOf(me);
    expect(cellar.bottles.map((b) => b.bottleId)).toEqual([CLOUDY_BAY, PACIFIC_ALE]);
    // Not a scan of the camera's: the free-tier count of scans is left alone
    const user = await prisma.user.findUnique({ where: { id: me.id }, select: { monthlyScansUsed: true } });
    expect(user.monthlyScansUsed).toBe(0);
  });

  test("a bottle just scanned isn't recorded twice", async () => {
    const me = await player();
    await scan(me, PENFOLDS);
    expect((await api.post(`/cellar/${PENFOLDS}`, undefined, { token: me.token })).status).toBe(200);
    expect(await prisma.bottleScan.count({ where: { userId: me.id, bottleId: PENFOLDS } })).toBe(1);
  });

  test("a bottle scanned long ago comes back to the top", async () => {
    const me = await player();
    await scan(me, PENFOLDS, new Date(Date.now() - 48 * 3600e3));
    await scan(me, PACIFIC_ALE, new Date(Date.now() - 3600e3));
    expect((await api.post(`/cellar/${PENFOLDS}`, undefined, { token: me.token })).status).toBe(200);
    expect((await cellarOf(me)).bottles.map((b) => b.bottleId)).toEqual([PENFOLDS, PACIFIC_ALE]);
  });

  test("answers 404 for a bottle that doesn't exist", async () => {
    const me = await player();
    const res = await api.post("/cellar/no-such-bottle", undefined, { token: me.token });
    expect(res.status).toBe(404);
    expect(await cellarOf(me)).toEqual({ bottles: [], total: 0 });
  });
});

describe("the featured seller", () => {
  const link = (bottleId, partner, bidCents, price, createdAt = new Date()) => prisma.affiliateLink.create({
    data: { bottleId, partner, url: `https://${partner.toLowerCase()}.example/buy`, bidCents, price, createdAt },
  });

  test("is the link with the highest bid", async () => {
    const bottle = await newBottle();
    await link(bottle.id, "Cheapest", 10, 20);
    const top = await link(bottle.id, "TopBidder", 90, 35);
    await link(bottle.id, "Middle", 50, 30);
    const me = await player();
    await scan(me, bottle.id);

    expect(bottleIn(await cellarOf(me), bottle.id).featuredLink).toEqual({
      id: top.id, partner: "TopBidder", url: "https://topbidder.example/buy", price: 35, currency: "AUD",
    });
  });

  test("a tie goes to the lower price, then the older link", async () => {
    const bottle = await newBottle();
    await link(bottle.id, "Dearer", 50, 40);
    const cheaper = await link(bottle.id, "Cheaper", 50, 30);
    const me = await player();
    await scan(me, bottle.id);
    expect(bottleIn(await cellarOf(me), bottle.id).featuredLink.id).toBe(cheaper.id);

    const other = await newBottle();
    const older = await link(other.id, "Older", 0, null, new Date(Date.now() - 60e3));
    await link(other.id, "Newer", 0, null);
    await scan(me, other.id);
    expect(bottleIn(await cellarOf(me), other.id).featuredLink.id).toBe(older.id);
  });

  test("a bottle with no links has none", async () => {
    const bottle = await newBottle();
    const me = await player();
    await scan(me, bottle.id);
    expect(bottleIn(await cellarOf(me), bottle.id).featuredLink).toBeNull();
  });

  test("a Buy click from the Cellar is recorded against the link", async () => {
    const bottle = await newBottle();
    const featured = await link(bottle.id, "Clicked", 40, 25);
    const me = await player();
    const res = await api.post("/commerce/affiliate/click", { affiliateLinkId: featured.id, source: "cellar" }, { token: me.token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: featured.url });
    expect(await prisma.affiliateClick.findFirst({ where: { affiliateLinkId: featured.id } }))
      .toMatchObject({ userId: me.id, bottleId: bottle.id, partner: "Clicked", source: "cellar" });
  });

  test("a click with a source that isn't known, or without a link, is refused", async () => {
    const bottle = await newBottle();
    const featured = await link(bottle.id, "Refused", 40, 25);
    expect((await api.post("/commerce/affiliate/click", { affiliateLinkId: featured.id, source: "spam" })).status).toBe(400);
    expect((await api.post("/commerce/affiliate/click", { source: "cellar" })).status).toBe(400);
  });
});

describe("the Retailers page in the admin dashboard", () => {
  let supportToken;
  let adminToken;
  beforeAll(async () => {
    const support = await createUser();
    const admin = await createUser();
    await setStaffRole(support.id, "support");
    await setStaffRole(admin.id, "admin");
    supportToken = await api.login(support.email);
    adminToken = await api.login(admin.email);
  });

  const lastAction = (targetId) =>
    prisma.staffAction.findFirst({ where: { targetId }, orderBy: { createdAt: "desc" } });

  test("admin staff add, change and remove a bottle's links, and each change is audited", async () => {
    const bottle = await newBottle({ name: `Retailer Page ${Date.now()}` });

    const added = await api.post(`/admin/bottles/${bottle.id}/links`, {
      partner: "Vino Co", url: "https://vino.example/p/1", price: 42.5, currency: "aud", bidCents: 30,
    }, { token: adminToken });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ partner: "Vino Co", price: 42.5, currency: "AUD", bidCents: 30 });
    expect(await lastAction(added.body.id)).toMatchObject({ action: "retailer_link.add", targetType: "retailer_link" });

    const second = await api.post(`/admin/bottles/${bottle.id}/links`, {
      partner: "Cellar Door", url: "https://door.example/x", bidCents: 80,
    }, { token: adminToken });

    let found = await api.get(`/admin/bottles?q=${encodeURIComponent(bottle.name)}`, { token: supportToken });
    expect(found.status).toBe(200);
    expect(found.body.bottles[0].links.map((l) => [l.partner, l.featured, l.clicks]))
      .toEqual([["Vino Co", false, 0], ["Cellar Door", true, 0]]);

    const changed = await api.patch(`/admin/links/${added.body.id}`, { bidCents: 120 }, { token: adminToken });
    expect(changed.status).toBe(200);
    expect((await lastAction(added.body.id)).details).toMatchObject({ changed: { bidCents: { from: 30, to: 120 } } });
    found = await api.get(`/admin/bottles?q=${encodeURIComponent(bottle.name)}`, { token: supportToken });
    expect(found.body.bottles[0].links.find((l) => l.featured).partner).toBe("Vino Co");

    // A removed link's clicks are kept, for the retailer's bill
    await api.post("/commerce/affiliate/click", { affiliateLinkId: second.body.id, source: "cellar" });
    const removed = await api.delete(`/admin/links/${second.body.id}`, { token: adminToken });
    expect(removed.status).toBe(200);
    expect(await prisma.affiliateLink.findUnique({ where: { id: second.body.id } })).toBeNull();
    expect(await prisma.affiliateClick.findFirst({ where: { bottleId: bottle.id, partner: "Cellar Door" } }))
      .toMatchObject({ affiliateLinkId: null, source: "cellar" });
    expect(await lastAction(second.body.id)).toMatchObject({ action: "retailer_link.remove" });
  });

  test("support staff can look but not change", async () => {
    const bottle = await newBottle();
    expect((await api.post(`/admin/bottles/${bottle.id}/links`, {
      partner: "X", url: "https://x.example", bidCents: 1,
    }, { token: supportToken })).status).toBe(403);
  });

  test.each([
    [{ partner: "", url: "https://x.example", bidCents: 1 }],
    [{ partner: "X", url: "http://x.example", bidCents: 1 }],
    [{ partner: "X", url: "javascript:alert(1)", bidCents: 1 }],
    [{ partner: "X", url: "https://x.example", bidCents: -1 }],
    [{ partner: "X", url: "https://x.example", bidCents: 1.5 }],
    [{ partner: "X", url: "https://x.example" }],
  ])("refuses a link %j with 400", async (body) => {
    const bottle = await newBottle();
    expect((await api.post(`/admin/bottles/${bottle.id}/links`, body, { token: adminToken })).status).toBe(400);
  });

  test("a link for a bottle that doesn't exist, or a change to a link that doesn't, is 404", async () => {
    expect((await api.post("/admin/bottles/nope/links", { partner: "X", url: "https://x.example", bidCents: 1 }, { token: adminToken })).status).toBe(404);
    expect((await api.patch("/admin/links/nope", { bidCents: 1 }, { token: adminToken })).status).toBe(404);
    expect((await api.delete("/admin/links/nope", { token: adminToken })).status).toBe(404);
  });
});

describe("deleting an account", () => {
  test("the purge erases the player's ratings and notes; the data export includes them first", async () => {
    const me = await player();
    await scan(me, PENFOLDS);
    await api.put(`/cellar/${PENFOLDS}`, { rating: 4, notes: "Plush" }, { token: me.token });

    const exported = await api.get("/users/me/export/csv", { token: me.token });
    expect(exported.status).toBe(200);
    expect(exported.body.files.cellar).toContain('"Penfolds Bin 389 Cabernet Shiraz",WINE,4,"Plush"');

    // The player deletes their account, and the grace period passes
    expect((await api.delete("/users/me", { token: me.token })).status).toBe(200);
    await prisma.user.update({ where: { id: me.id }, data: { deletedAt: new Date(Date.now() - 31 * 24 * 3600e3) } });
    await purgeDeletedAccounts();
    expect(await prisma.cellarEntry.count({ where: { userId: me.id } })).toBe(0);
  });
});
