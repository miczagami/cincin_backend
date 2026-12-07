/**
 * Game history (GET /api/games/history): a Pro player's games, newest first, optionally only those in
 * some statuses, a page at a time by cursor (`before`, #56) or by offset.
 */
const { startServer, client, createUser, newGameCode, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

/**
 * A Pro player with one game per status, oldest first: the first status is the oldest game. With
 * `sameTime`, every game is made at the same moment, so only their ids order them.
 */
async function playerWithGames(statuses, { sameTime = false } = {}) {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const games = [];
  for (const [i, status] of statuses.entries()) {
    games.push(await prisma.game.create({
      data: {
        hostId: player.id,
        bottleId: BOTTLE_ID,
        gameCode: newGameCode(),
        status,
        createdAt: new Date(sameTime ? start : start + i * 60_000),
        players: { create: { userId: player.id } },
      },
    }));
  }
  return { token, gameIds: games.map((g) => g.id) };
}

/** Every page of `query`, `limit` games at a time, following each page's last cursor. */
async function allPages(token, query, limit, between = async () => {}) {
  const pages = [];
  let before = null;
  for (;;) {
    const res = await api.get(`/games/history?${query}&limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}`, { token });
    expect(res.status).toBe(200);
    if (!res.body.length) return pages;
    pages.push(res.body.map((g) => g.gameId));
    before = res.body.at(-1).cursor;
    await between(pages.length);
  }
}

describe("GET /games/history?status=", () => {
  test("COMPLETED with limit 3 returns the three newest finished games, even when newer unfinished games exist", async () => {
    const { token, gameIds } = await playerWithGames([
      "COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED",
      "LOBBY", "IN_PROGRESS", "LOBBY", "EXPIRED", "CANCELLED", "LOBBY",
    ]);

    const res = await api.get("/games/history?status=COMPLETED&limit=3", { token });

    expect(res.status).toBe(200);
    expect(res.body.map((g) => g.gameId)).toEqual([gameIds[3], gameIds[2], gameIds[1]]);
  });

  test("an unknown status is refused with 400", async () => {
    const { token } = await playerWithGames(["COMPLETED"]);

    const res = await api.get("/games/history?status=FINISHED", { token });

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([{ field: "status", message: expect.any(String) }]);
  });

  test("several statuses return the games in any of them, newest first (#56)", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "LOBBY", "EXPIRED", "IN_PROGRESS", "COMPLETED", "CANCELLED"]);

    const res = await api.get("/games/history?status=COMPLETED&status=EXPIRED", { token });

    expect(res.status).toBe(200);
    expect(res.body.map((g) => [g.gameId, g.status])).toEqual([
      [gameIds[4], "COMPLETED"],
      [gameIds[2], "EXPIRED"],
      [gameIds[0], "COMPLETED"],
    ]);
  });

  test("an unknown status among several is refused with 400", async () => {
    const { token } = await playerWithGames(["COMPLETED"]);

    const res = await api.get("/games/history?status=COMPLETED&status=FINISHED", { token });

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([{ field: "status", message: expect.any(String) }]);
  });
});

describe("GET /games/history without status", () => {
  test("returns games in every status, newest first, with limit and offset counting all of them", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "LOBBY", "COMPLETED", "IN_PROGRESS", "EXPIRED"]);

    const all = await api.get("/games/history", { token });
    expect(all.status).toBe(200);
    expect(all.body.map((g) => [g.gameId, g.status])).toEqual([
      [gameIds[4], "EXPIRED"],
      [gameIds[3], "IN_PROGRESS"],
      [gameIds[2], "COMPLETED"],
      [gameIds[1], "LOBBY"],
      [gameIds[0], "COMPLETED"],
    ]);

    const page = await api.get("/games/history?limit=2&offset=1", { token });
    expect(page.body.map((g) => g.gameId)).toEqual([gameIds[3], gameIds[2]]);
  });

  test("an empty status counts as no status", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "LOBBY"]);

    const res = await api.get("/games/history?status=", { token });

    expect(res.status).toBe(200);
    expect(res.body.map((g) => g.gameId)).toEqual([gameIds[1], gameIds[0]]);
  });

  test("is still refused for a free player", async () => {
    const player = await createUser({ tier: "FREE" });
    const token = await api.login(player.email);

    expect((await api.get("/games/history", { token })).status).toBe(403);
  });
});

describe("GET /games/history?before= (#56)", () => {
  test("pages through every game in the statuses asked, each once, newest first", async () => {
    const { token, gameIds } = await playerWithGames([
      "COMPLETED", "LOBBY", "EXPIRED", "COMPLETED", "IN_PROGRESS", "COMPLETED", "EXPIRED", "LOBBY",
    ]);

    const pages = await allPages(token, "status=COMPLETED&status=EXPIRED", 2);

    expect(pages).toEqual([[gameIds[6], gameIds[5]], [gameIds[3], gameIds[2]], [gameIds[0]]]);
  });

  test("a game deleted above the next page skips nothing", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"]);

    // After the first page, the newest game goes (as a failed sync's partial game does)
    const pages = await allPages(token, "status=COMPLETED", 2, async (n) => {
      if (n === 1) await prisma.game.delete({ where: { id: gameIds[4] } });
    });

    expect(pages).toEqual([[gameIds[4], gameIds[3]], [gameIds[2], gameIds[1]], [gameIds[0]]]);
  });

  test("games made at the same moment are ordered by id, and pages split between them miss none", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], { sameTime: true });

    const pages = await allPages(token, "status=COMPLETED", 3);

    expect(pages.flat()).toEqual([...gameIds].sort().reverse());
    expect(pages.map((p) => p.length)).toEqual([3, 1]);
  });

  test("a cursor that isn't one is refused with 400", async () => {
    const { token } = await playerWithGames(["COMPLETED"]);

    for (const before of ["not-a-cursor", Buffer.from("2026-13-45|x").toString("base64url"), "a&before=b"]) {
      const res = await api.get(`/games/history?before=${encodeURIComponent(before)}`, { token });
      expect(res.status).toBe(400);
      expect(res.body.details).toEqual([{ field: "before", message: expect.any(String) }]);
    }
  });

  test("a cursor goes with no offset: before wins", async () => {
    const { token, gameIds } = await playerWithGames(["COMPLETED", "COMPLETED", "COMPLETED"]);
    const [first] = (await api.get("/games/history?limit=1", { token })).body;

    const res = await api.get(`/games/history?limit=5&offset=1&before=${encodeURIComponent(first.cursor)}`, { token });

    expect(res.body.map((g) => g.gameId)).toEqual([gameIds[1], gameIds[0]]);
  });
});
