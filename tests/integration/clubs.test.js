/**
 * Smoke: Cellar Clubs — list/detail, create, join by invite code, game approval feeding the leaderboard.
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
let hostToken;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  hostToken = await api.login("host@test.com");
});
afterAll(() => server.close());

/** Play a minimal completed pass-the-phone game as the host. */
async function completedGame() {
  const game = (await api.post("/games", {
    bottleId: BOTTLE_ID, multiplayerType: "PASS_THE_PHONE", guestPlayerNames: ["Guesty"],
  }, { token: hostToken })).body;
  await api.post(`/games/${game.id}/start`, undefined, { token: hostToken });
  await api.post(`/games/${game.id}/guess`, { guessText: "vanilla" }, { token: hostToken });
  await api.post(`/games/${game.id}/end`, undefined, { token: hostToken });
  return game.id;
}

test("seeded club appears in the list with its season and loads in detail", async () => {
  const list = await api.get("/clubs", { token: hostToken });
  expect(list.status).toBe(200);
  const club = list.body.find((c) => c.name === "Friday Night Vino");
  expect(club).toMatchObject({ id: expect.any(String), role: "ADMIN", currentSeason: expect.objectContaining({ status: "ACTIVE" }) });

  const detail = await api.get(`/clubs/${club.id}`, { token: hostToken });
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({ isAdmin: true, activeSeason: expect.any(Object) });

  const activity = await api.get(`/clubs/${club.id}/activity`, { token: hostToken });
  expect(activity.body).toHaveProperty("activities");
});

test("create → join by invite code → tag game → approve → leaderboard", async () => {
  const created = await api.post("/clubs", { name: `Smoke Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken });
  expect(created.status).toBe(201);
  const { id: clubId, inviteCode } = created.body;
  // The invite link opens the app's club join screen with this code
  expect(new URL(created.body.inviteLink).pathname + new URL(created.body.inviteLink).search).toBe(`/clubs/join?code=${inviteCode}`);

  // Non-members can't see it; joining by code grants access
  const member = await createUser();
  const memberToken = await api.login(member.email);
  expect((await api.get(`/clubs/${clubId}`, { token: memberToken })).status).toBe(403);
  const joined = await api.post("/clubs/join", { inviteCode }, { token: memberToken });
  expect(joined.body).toMatchObject({ clubId });
  expect((await api.get(`/clubs/${clubId}`, { token: memberToken })).status).toBe(200);
  // A member's club list carries each club's invite code, so the app can tell whether an invite link
  // names a club the player is already in without loading every club's detail
  const memberClubs = (await api.get("/clubs", { token: memberToken })).body;
  expect(memberClubs.find((c) => c.id === clubId)).toMatchObject({ inviteCode });

  // A completed game tagged to the club waits for admin approval
  const gameId = await completedGame();
  expect((await api.post(`/clubs/${clubId}/games/${gameId}/tag`, undefined, { token: hostToken })).status).toBe(200);
  const pending = await api.get(`/clubs/${clubId}/games/pending`, { token: hostToken });
  expect(pending.body.map((g) => g.id)).toContain(gameId);

  // Only the admin can approve
  expect((await api.post(`/clubs/${clubId}/games/${gameId}/approve`, undefined, { token: memberToken })).status).toBe(403);
  expect((await api.post(`/clubs/${clubId}/games/${gameId}/approve`, undefined, { token: hostToken })).status).toBe(200);

  const board = await api.get(`/clubs/${clubId}/leaderboard`, { token: memberToken });
  expect(board.body.leaderboard).toEqual([expect.objectContaining({ displayName: "Test Host", gamesPlayed: 1, rank: 1 })]);
});

test("each club in the list says where the player stands in its season, once they have an approved game", async () => {
  const { id: clubId, inviteCode } = (await api.post("/clubs", { name: `Rank Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken })).body;
  const member = await createUser();
  const memberToken = await api.login(member.email);
  await api.post("/clubs/join", { inviteCode }, { token: memberToken });
  const listed = async (token) => (await api.get("/clubs", { token })).body.find((c) => c.id === clubId);

  // Nobody has played yet
  expect(await listed(hostToken)).toMatchObject({ myRank: null, rankedPlayers: 0 });

  // A game counts once it's approved
  const gameId = await completedGame();
  await api.post(`/clubs/${clubId}/games/${gameId}/tag`, undefined, { token: hostToken });
  expect(await listed(hostToken)).toMatchObject({ myRank: null, rankedPlayers: 0 });
  await api.post(`/clubs/${clubId}/games/${gameId}/approve`, undefined, { token: hostToken });

  expect(await listed(hostToken)).toMatchObject({ myRank: 1, rankedPlayers: 1 });
  // A member who hasn't played isn't ranked, but sees how many players are
  expect(await listed(memberToken)).toMatchObject({ myRank: null, rankedPlayers: 1 });
});

test("a club with no season under way lists no rank", async () => {
  const { id: clubId } = (await api.post("/clubs", { name: `Idle Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken })).body;
  await prisma.season.updateMany({ where: { clubId }, data: { status: "ENDED" } });

  const club = (await api.get("/clubs", { token: hostToken })).body.find((c) => c.id === clubId);
  expect(club).toMatchObject({ currentSeason: null, myRank: null, rankedPlayers: null });
});

test("unverified users can't create or join clubs", async () => {
  const user = await createUser({ emailVerified: false });
  const token = await api.login(user.email);
  const res = await api.post("/clubs", { name: "Nope Club" }, { token });
  expect(res.status).toBe(403);
});

test("season history gives each season's length, so a new season can copy an ended one", async () => {
  const created = await api.post("/clubs", { name: `Length Club ${Date.now()}`, seasonType: "FIXED_LENGTH", seasonLengthDays: 30 }, { token: hostToken });
  expect(created.status).toBe(201);

  const history = await api.get(`/clubs/${created.body.id}/seasons`, { token: hostToken });

  expect(history.status).toBe(200);
  expect(history.body[0]).toMatchObject({ seasonType: "FIXED_LENGTH", lengthDays: 30 });
});

// The app numbers seasons by creation order, as the backend does when it names one "Season N"
test("season history gives when each season was created", async () => {
  const created = await api.post("/clubs", { name: `Created Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken });
  expect(created.status).toBe(201);
  const stored = await prisma.season.findFirst({ where: { clubId: created.body.id } });

  const history = await api.get(`/clubs/${created.body.id}/seasons`, { token: hostToken });

  expect(history.status).toBe(200);
  expect(history.body).toEqual([expect.objectContaining({ id: stored.id, createdAt: stored.createdAt.toISOString() })]);
});

test("a club admin can't end another club's season through their own club's path", async () => {
  const own = await api.post("/clubs", { name: `Own Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken });
  const otherAdmin = await createUser();
  const otherToken = await api.login(otherAdmin.email);
  const other = await api.post("/clubs", { name: `Other Club ${Date.now()}`, seasonType: "ROLLING" }, { token: otherToken });
  const otherSeasonId = (await api.get(`/clubs/${other.body.id}`, { token: otherToken })).body.activeSeason.id;

  const ended = await api.post(`/clubs/${own.body.id}/seasons/${otherSeasonId}/end`, undefined, { token: hostToken });

  expect(ended.status).toBe(404);
  const otherDetail = await api.get(`/clubs/${other.body.id}`, { token: otherToken });
  expect(otherDetail.body.activeSeason).toMatchObject({ id: otherSeasonId, status: "ACTIVE" });
  const history = await api.get(`/clubs/${other.body.id}/seasons`, { token: otherToken });
  expect(history.body).toEqual([expect.objectContaining({ id: otherSeasonId, status: "ACTIVE" })]);
});

describe("a club with no member cap (memberCap: null)", () => {
  test("can be created, and has no cap", async () => {
    const created = await api.post("/clubs", { name: `No Cap ${Date.now()}`, memberCap: null }, { token: hostToken });

    expect(created.status).toBe(201);
    expect(created.body.memberCap).toBeNull();
  });

  test("can have its cap taken off, and gets one back within the range", async () => {
    const { id: clubId } = (await api.post("/clubs", { name: `Capped ${Date.now()}`, memberCap: 5 }, { token: hostToken })).body;

    const uncapped = await api.patch(`/clubs/${clubId}`, { memberCap: null }, { token: hostToken });
    expect(uncapped.status).toBe(200);
    expect(uncapped.body.memberCap).toBeNull();

    const capped = await api.patch(`/clubs/${clubId}`, { memberCap: 8 }, { token: hostToken });
    expect(capped.body.memberCap).toBe(8);
  });

  test("an update to a cap sent as a numeric string takes that number", async () => {
    const { id: clubId } = (await api.post("/clubs", { name: `Cap Text ${Date.now()}` }, { token: hostToken })).body;

    const res = await api.patch(`/clubs/${clubId}`, { memberCap: "7" }, { token: hostToken });

    expect(res.status).toBe(200);
    expect(res.body.memberCap).toBe(7);
  });

  test.each([1, 1001, "lots"])("an update to a cap of %p is refused", async (memberCap) => {
    const { id: clubId } = (await api.post("/clubs", { name: `Cap Range ${Date.now()}` }, { token: hostToken })).body;

    const res = await api.patch(`/clubs/${clubId}`, { memberCap }, { token: hostToken });

    expect(res.status).toBe(400);
    expect(res.body.details.map((d) => d.msg)).toContain("Member cap must be between 2 and 1000");
  });

  test("an update to a one-letter or null name is refused, and one with no name keeps the club's", async () => {
    const name = `Named ${Date.now()}`;
    const { id: clubId } = (await api.post("/clubs", { name }, { token: hostToken })).body;

    expect((await api.patch(`/clubs/${clubId}`, { name: "x" }, { token: hostToken })).status).toBe(400);
    expect((await api.patch(`/clubs/${clubId}`, { name: null }, { token: hostToken })).status).toBe(400);
    expect((await api.patch(`/clubs/${clubId}`, { memberCap: null }, { token: hostToken })).body.name).toBe(name);
  });

  // Past a cap of 2, the smallest a club may have, and the one this club had before it was taken off
  test.each([
    ["created with no cap", async () => (await api.post("/clubs", { name: `Open ${Date.now()}`, memberCap: null }, { token: hostToken })).body],
    ["with its cap taken off", async () => {
      const club = (await api.post("/clubs", { name: `Opened ${Date.now()}`, memberCap: 2 }, { token: hostToken })).body;
      expect((await api.patch(`/clubs/${club.id}`, { memberCap: null }, { token: hostToken })).status).toBe(200);
      return club;
    }],
  ])("a club %s takes more members than a cap of 2 allows", async (_how, openClub) => {
    const { inviteCode } = await openClub();

    for (let i = 0; i < 3; i += 1) {
      const joiner = await createUser();
      const joined = await api.post("/clubs/join", { inviteCode }, { token: await api.login(joiner.email) });
      expect(joined.status).toBe(200);
    }
  });

  test("a club with a cap is full at its cap", async () => {
    const { inviteCode } = (await api.post("/clubs", { name: `Pair ${Date.now()}`, memberCap: 2 }, { token: hostToken })).body;
    const join = async () => api.post("/clubs/join", { inviteCode }, { token: await api.login((await createUser()).email) });

    expect((await join()).status).toBe(200);
    expect((await join()).status).toBe(409);
  });
});
