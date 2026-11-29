/**
 * Game history (GET /api/games/history): a Pro player's games, newest first, optionally only those with one status.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

/** A Pro player with one game per status, oldest first: the first status is the oldest game. */
async function playerWithGames(statuses) {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const games = [];
  for (const [i, status] of statuses.entries()) {
    games.push(await prisma.game.create({
      data: {
        hostId: player.id,
        bottleId: BOTTLE_ID,
        gameCode: Math.random().toString(36).slice(2, 8).toUpperCase(),
        status,
        createdAt: new Date(start + i * 60_000),
        players: { create: { userId: player.id } },
      },
    }));
  }
  return { token, gameIds: games.map((g) => g.id) };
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

  test("more than one status is refused with 400", async () => {
    const { token } = await playerWithGames(["COMPLETED", "LOBBY"]);

    const res = await api.get("/games/history?status=COMPLETED&status=LOBBY", { token });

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
