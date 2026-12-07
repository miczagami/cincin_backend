/**
 * Smoke: finding a game to join. A host lists a game's lobby for every player (PUBLIC) or for their
 * Cellar Club (CLUB); players find listed lobbies with GET /games/open, and a club's members are
 * told when a game opens for it. Joining is by the game's code, as for any game.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const WINE = "seed-penfolds-bin-389-cabernet-shiraz"; // Penfolds Bin 389, a WINE
const BEER = "seed-stone---wood-pacific-ale"; // Stone & Wood Pacific Ale, a BEER

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

/** A new verified player, signed in: { user, token }. */
async function player(name) {
  const user = await createUser({ name });
  return { user, token: await api.login(user.email) };
}

/** A new club with an active season whose admin is `admin` and whose members are `members`. */
async function club(admin, members = []) {
  const created = await api.post("/clubs", { name: `Open Games Club ${Date.now()}`, seasonType: "ROLLING" }, { token: admin.token });
  expect(created.status).toBe(201);
  for (const m of members) {
    expect((await api.post("/clubs/join", { inviteCode: created.body.inviteCode }, { token: m.token })).status).toBe(200);
  }
  return created.body;
}

async function host(token, settings) {
  const res = await api.post("/games", { bottleId: WINE, multiplayerType: "REMOTE", ...settings }, { token });
  expect(res.status).toBe(201);
  return res.body;
}

async function openGames(token, query = "") {
  const res = await api.get(`/games/open${query}`, { token });
  expect(res.status).toBe(200);
  return res.body;
}

const listed = async (token, gameId, query) => (await openGames(token, query)).games.find((g) => g.id === gameId);

/** The notifications of `type` `userId` has, once `count` of them have arrived (they are sent after the game is made). */
async function notificationsOf(userId, type, count = 1) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = await prisma.notification.findMany({ where: { userId, type } });
    if (found.length >= count || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("a public game", () => {
  test("is found by any player, who joins it by its code", async () => {
    const hostPlayer = await player("Ada Host");
    const seeker = await player("Sam Seeker");
    const game = await host(hostPlayer.token, { visibility: "PUBLIC", maxRounds: 5 });
    expect(game.visibility).toBe("PUBLIC");

    const found = await listed(seeker.token, game.id);
    expect(found).toEqual({
      id: game.id,
      gameCode: game.gameCode,
      visibility: "PUBLIC",
      multiplayerType: "REMOTE",
      mode: "PARALLEL",
      maxRounds: 5,
      roundTimerSecs: expect.any(Number),
      lobbyExpiresAt: expect.any(String),
      createdAt: expect.any(String),
      host: { id: hostPlayer.user.id, displayName: "Ada Host", avatarUrl: null },
      bottle: expect.objectContaining({ id: WINE, name: "Penfolds Bin 389 Cabernet Shiraz", category: "WINE" }),
      club: null,
      playerCount: 1,
      joined: false,
    });

    const joined = await api.post("/games/join", { gameCode: found.gameCode }, { token: seeker.token });
    expect(joined.status).toBe(200);
    expect(await listed(seeker.token, game.id)).toMatchObject({ playerCount: 2, joined: true });
  });

  test("leaves the search once it has started", async () => {
    const hostPlayer = await player();
    const other = await player();
    const game = await host(hostPlayer.token, { visibility: "PUBLIC" });
    await api.post("/games/join", { gameCode: game.gameCode }, { token: other.token });
    expect((await api.post(`/games/${game.id}/start`, undefined, { token: hostPlayer.token })).status).toBe(200);

    expect(await listed(other.token, game.id)).toBeUndefined();
  });

  test("leaves the search once its lobby has expired, before the sweep cancels it", async () => {
    const hostPlayer = await player();
    const seeker = await player();
    const game = await host(hostPlayer.token, { visibility: "PUBLIC" });
    await prisma.game.update({ where: { id: game.id }, data: { lobbyExpiresAt: new Date(Date.now() - 1000) } });

    expect(await listed(seeker.token, game.id)).toBeUndefined();
  });

  test("of a deleted host isn't listed", async () => {
    const hostPlayer = await player();
    const seeker = await player();
    const game = await host(hostPlayer.token, { visibility: "PUBLIC" });
    await prisma.user.update({ where: { id: hostPlayer.user.id }, data: { deletedAt: new Date() } });

    expect(await listed(seeker.token, game.id)).toBeUndefined();
  });
});

test("a game made without a visibility is private: found only by its code", async () => {
  const hostPlayer = await player();
  const seeker = await player();
  const game = await host(hostPlayer.token, {});
  expect(game.visibility).toBe("PRIVATE");

  expect(await listed(seeker.token, game.id)).toBeUndefined();
  expect(await listed(hostPlayer.token, game.id)).toBeUndefined();
});

describe("the search", () => {
  test("finds games by bottle, producer or host name, and by drink category", async () => {
    const hostPlayer = await player("Quentin Uniquehost");
    const seeker = await player();
    const wine = await host(hostPlayer.token, { visibility: "PUBLIC" });
    const beer = await host(hostPlayer.token, { visibility: "PUBLIC", bottleId: BEER });
    const ids = async (query) => (await openGames(seeker.token, query)).games.map((g) => g.id);

    expect(await ids("?q=bin%20389")).toContain(wine.id);
    expect(await ids("?q=bin%20389")).not.toContain(beer.id);
    expect(await ids("?q=penfolds")).toContain(wine.id);
    expect(await ids("?q=uniquehost")).toEqual(expect.arrayContaining([wine.id, beer.id]));
    expect(await ids("?category=BEER")).toContain(beer.id);
    expect(await ids("?category=BEER")).not.toContain(wine.id);
  });

  test("lists the newest lobbies first, a page at a time", async () => {
    const hostPlayer = await player("Pager Host");
    const seeker = await player();
    const first = await host(hostPlayer.token, { visibility: "PUBLIC" });
    const second = await host(hostPlayer.token, { visibility: "PUBLIC" });

    const page = await openGames(seeker.token, "?q=pager%20host&limit=1");
    expect(page).toMatchObject({ total: 2, limit: 1, offset: 0 });
    expect(page.games.map((g) => g.id)).toEqual([second.id]);
    const next = await openGames(seeker.token, "?q=pager%20host&limit=1&offset=1");
    expect(next.games.map((g) => g.id)).toEqual([first.id]);
  });

  test.each([
    ["?category=JUICE", "category"],
    ["?category=WINE&category=BEER", "category"],
    ["?limit=0", "limit"],
    ["?limit=51", "limit"],
    ["?offset=-1", "offset"],
    [`?q=${"x".repeat(101)}`, "q"],
  ])("refuses %s", async (query, field) => {
    const seeker = await player();
    const res = await api.get(`/games/open${query}`, { token: seeker.token });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([expect.objectContaining({ field })]);
  });

  test("needs a signed-in player", async () => {
    expect((await api.get("/games/open")).status).toBe(401);
  });
});

describe("a game listed for a club", () => {
  test("is found by the club's members, and not by anyone else", async () => {
    const admin = await player();
    const member = await player();
    const outsider = await player();
    const { id: clubId, name } = await club(admin, [member]);

    const game = await host(admin.token, { visibility: "CLUB", cellarClubId: clubId });

    expect(await listed(member.token, game.id)).toMatchObject({ visibility: "CLUB", club: { id: clubId, name } });
    expect(await listed(member.token, game.id, `?clubId=${clubId}`)).toBeDefined();
    expect(await listed(outsider.token, game.id)).toBeUndefined();
    expect(await listed(outsider.token, game.id, `?clubId=${clubId}`)).toBeUndefined();
  });

  test("is no longer found by a member who has left the club", async () => {
    const admin = await player();
    const member = await player();
    const { id: clubId } = await club(admin, [member]);
    const game = await host(admin.token, { visibility: "CLUB", cellarClubId: clubId });
    expect((await api.post(`/clubs/${clubId}/leave`, undefined, { token: member.token })).status).toBe(200);

    expect(await listed(member.token, game.id)).toBeUndefined();
  });

  test("tells every other member it has opened, with a link to join it", async () => {
    const admin = await player("Clara Admin");
    const member = await player();
    const another = await player();
    const leaver = await player();
    const { id: clubId, name } = await club(admin, [member, another, leaver]);
    await api.post(`/clubs/${clubId}/leave`, undefined, { token: leaver.token });

    const game = await host(admin.token, { visibility: "CLUB", cellarClubId: clubId });

    for (const m of [member, another]) {
      const [told] = await notificationsOf(m.user.id, "club_game_open");
      expect(told).toMatchObject({
        title: `New game in ${name}`,
        body: "Clara Admin opened a game of Penfolds Bin 389 Cabernet Shiraz. Join before the lobby closes.",
        data: { clubId, gameId: game.id, gameCode: game.gameCode, appPath: `/game/join?code=${game.gameCode}` },
      });
    }
    expect(await prisma.notification.count({ where: { userId: admin.user.id, type: "club_game_open" } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: leaver.user.id, type: "club_game_open" } })).toBe(0);
  });

  test("a member hosting it tells the admin too", async () => {
    const admin = await player();
    const member = await player();
    const { id: clubId } = await club(admin, [member]);

    const game = await host(member.token, { visibility: "CLUB", cellarClubId: clubId });

    expect(await notificationsOf(admin.user.id, "club_game_open")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ gameId: game.id }) }),
    ]);
  });

  test("needs the club it is listed for", async () => {
    const hostPlayer = await player();
    const res = await api.post("/games", { bottleId: WINE, multiplayerType: "REMOTE", visibility: "CLUB" }, { token: hostPlayer.token });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([expect.objectContaining({ field: "cellarClubId" })]);
  });

  test("is refused for a club the host isn't in, and nobody in it is told", async () => {
    const admin = await player();
    const stranger = await player();
    const { id: clubId } = await club(admin);

    const res = await api.post("/games", { bottleId: WINE, multiplayerType: "REMOTE", visibility: "CLUB", cellarClubId: clubId }, { token: stranger.token });

    expect(res.status).toBe(403);
    expect(await prisma.game.count({ where: { hostId: stranger.user.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: admin.user.id, type: "club_game_open" } })).toBe(0);
  });

  test("is refused for an archived club", async () => {
    const admin = await player();
    const { id: clubId } = await club(admin);
    await prisma.cellarClub.update({ where: { id: clubId }, data: { archivedAt: new Date() } });

    const res = await api.post("/games", { bottleId: WINE, multiplayerType: "REMOTE", visibility: "CLUB", cellarClubId: clubId }, { token: admin.token });
    expect(res.status).toBe(400);
  });
});

test("a club game the host keeps private isn't listed, and nobody is told of it", async () => {
  const admin = await player();
  const member = await player();
  const { id: clubId } = await club(admin, [member]);

  const game = await host(admin.token, { cellarClubId: clubId });

  expect(game.visibility).toBe("PRIVATE");
  expect(await listed(member.token, game.id)).toBeUndefined();
  // Give a notification sent in the background time to land, had one been sent
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await prisma.notification.count({ where: { userId: member.user.id, type: "club_game_open" } })).toBe(0);
});

test.each(["PUBLIC", "CLUB"])("a pass-the-phone game can't be listed %s: it is played on one phone", async (visibility) => {
  const admin = await player();
  const { id: clubId } = await club(admin);
  const res = await api.post("/games", {
    bottleId: WINE, multiplayerType: "PASS_THE_PHONE", visibility, cellarClubId: clubId,
  }, { token: admin.token });
  expect(res.status).toBe(400);
  expect(res.body.details).toEqual([expect.objectContaining({ field: "visibility" })]);
});

test("an unknown visibility is refused", async () => {
  const hostPlayer = await player();
  const res = await api.post("/games", { bottleId: WINE, multiplayerType: "REMOTE", visibility: "FRIENDS" }, { token: hostPlayer.token });
  expect(res.status).toBe(400);
  expect(res.body.details).toEqual([expect.objectContaining({ field: "visibility" })]);
});

// Tagging a game to a club at creation puts it in the club's approval queue, so only a member of an
// open club can, whether or not the game is listed for the club
describe("a private game tagged to a club when it's made", () => {
  // A pass-the-phone game needs a guest to be made for a club at all: with none it's a solo game,
  // which a club refuses before it looks at who the host is
  const GUESTS = ["Guesty"];

  test("is refused for a club the host isn't in, and the club's queue stays empty", async () => {
    const admin = await player();
    const stranger = await player();
    const { id: clubId } = await club(admin);

    const res = await api.post("/games", { bottleId: WINE, guestPlayerNames: GUESTS, cellarClubId: clubId }, { token: stranger.token });

    expect(res.status).toBe(403);
    expect(await prisma.game.count({ where: { cellarClubId: clubId } })).toBe(0);
  });

  test("is refused for a club the host has left", async () => {
    const admin = await player();
    const leaver = await player();
    const { id: clubId } = await club(admin, [leaver]);
    await api.post(`/clubs/${clubId}/leave`, undefined, { token: leaver.token });

    const res = await api.post("/games", { bottleId: WINE, guestPlayerNames: GUESTS, cellarClubId: clubId }, { token: leaver.token });
    expect(res.status).toBe(403);
  });

  test("is refused for an archived club", async () => {
    const admin = await player();
    const { id: clubId } = await club(admin);
    await prisma.cellarClub.update({ where: { id: clubId }, data: { archivedAt: new Date() } });

    const res = await api.post("/games", { bottleId: WINE, guestPlayerNames: GUESTS, cellarClubId: clubId }, { token: admin.token });
    expect(res.status).toBe(400);
  });

  test("is refused while the club has no season under way, as tagging a finished game is", async () => {
    const admin = await player();
    const member = await player();
    const { id: clubId } = await club(admin, [member]);
    await prisma.season.updateMany({ where: { clubId }, data: { status: "ENDED" } });

    const res = await api.post("/games", { bottleId: WINE, guestPlayerNames: GUESTS, cellarClubId: clubId }, { token: member.token });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no active season/i);
    expect(await prisma.game.count({ where: { cellarClubId: clubId } })).toBe(0);
  });

  test("is made for a member, waiting for the admin's approval", async () => {
    const admin = await player();
    const member = await player();
    const { id: clubId } = await club(admin, [member]);

    const res = await api.post("/games", { bottleId: WINE, guestPlayerNames: GUESTS, cellarClubId: clubId }, { token: member.token });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ cellarClubId: clubId, clubApprovalStatus: "PENDING", visibility: "PRIVATE" });
  });
});
