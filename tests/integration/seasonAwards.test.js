/**
 * Season awards: what ending a season gives out, and how earlier seasons' awards read in the season history.
 */
const fs = require("fs");
const path = require("path");
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
let hostToken;
let host;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  hostToken = await api.login("host@test.com");
  host = await prisma.user.findUnique({ where: { email: "host@test.com" } });
});
afterAll(() => server.close());

/** A rolling club the host runs, with its active season. */
async function clubWithSeason() {
  const created = await api.post("/clubs", { name: `Awards Club ${Date.now()}`, seasonType: "ROLLING" }, { token: hostToken });
  const detail = await api.get(`/clubs/${created.body.id}`, { token: hostToken });
  return { clubId: created.body.id, inviteCode: created.body.inviteCode, seasonId: detail.body.activeSeason.id };
}

/** Mark the club's season ended, with these awards stored as an earlier API (or a hand edit) left them. */
async function endSeasonWithAwards({ seasonId }, awards) {
  await prisma.season.update({ where: { id: seasonId }, data: { status: "ENDED", endDate: new Date(), awards } });
}

/** The awards season history sends for a new club's season that ended with these awards stored. */
async function historyAwards(awards) {
  const club = await clubWithSeason();
  await endSeasonWithAwards(club, awards);
  return (await api.get(`/clubs/${club.clubId}/seasons`, { token: hostToken })).body[0].awards;
}

/** Club games the player played, one per score: approved and finished this season unless `game` says otherwise. */
async function playGames({ clubId }, player, scores, game = {}) {
  const games = [];
  for (const score of scores) {
    games.push(await prisma.game.create({
      data: {
        hostId: host.id,
        bottleId: BOTTLE_ID,
        gameCode: Math.random().toString(36).slice(2, 8).toUpperCase(),
        status: "COMPLETED",
        endedAt: new Date(),
        cellarClubId: clubId,
        clubApprovalStatus: "APPROVED",
        players: { create: { userId: player.id, totalScore: score } },
        ...game,
      },
      include: { players: true },
    }));
  }
  return games;
}

/** A new club member who has played approved club games this season, one game per score. */
async function memberWithGames(club, name, scores) {
  const member = await createUser({ name });
  await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) });
  await playGames(club, member, scores);
  return member;
}

test("Steady Palate goes to the player with the most consistent scores, among players with at least 3 games", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Volume Player", [100, 20, 90, 10, 80]); // most games and points, scores all over the place
  const steady = await memberWithGames(club, "Steady Player", [50, 52, 48]);
  await memberWithGames(club, "Two-Game Player", [60, 60]); // identical scores, but too few games

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.status).toBe(200);
  // 50, 52 and 48 sit a standard deviation of 1.6 pts from their average of 50
  expect(ended.body.awards.steadyPalate).toEqual({ userId: steady.id, displayName: "Steady Player", value: 1.6 });
  expect(ended.body.awards).not.toHaveProperty("ironStomach");
});

test("between two equally consistent players, Steady Palate goes to the one with the higher average", async () => {
  const club = await clubWithSeason();
  // The same spread of scores; the busier player leads the standings on total points
  await memberWithGames(club, "Busy Player", [40, 42, 44, 40, 42, 44]);
  const high = await memberWithGames(club, "Higher Average", [70, 72, 74]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.steadyPalate).toMatchObject({ userId: high.id });
});

test("equally consistent players are told apart exactly, not by rounding noise", async () => {
  const club = await clubWithSeason();
  // 21, 36, 34 and 56, 71, 69 have exactly the same spread (the second is the first plus 35)
  await memberWithGames(club, "Lower Average", [21, 36, 34]);
  const higher = await memberWithGames(club, "Higher Average", [56, 71, 69]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.steadyPalate).toMatchObject({ userId: higher.id });
});

test("a full tie on spread and average goes by name, not by who played more", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Zed Taster", [50, 50, 50, 50, 50, 50]); // more games and points
  const anna = await memberWithGames(club, "Anna Taster", [50, 50, 50]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.steadyPalate).toMatchObject({ userId: anna.id });
});

test("a full tie on spread and average doesn't go to whoever played fewer games either", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Zed Taster", [50, 50, 50]);
  const anna = await memberWithGames(club, "Anna Taster", [50, 50, 50, 50, 50, 50]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.steadyPalate).toMatchObject({ userId: anna.id });
});

test("a full tie between two players of the same name has the same winner whichever of them played more", async () => {
  const first = await clubWithSeason();
  const second = await clubWithSeason();
  const sam = await memberWithGames(first, "Sam Taster", [50, 50, 50]);
  const otherSam = await memberWithGames(first, "Sam Taster", [50, 50, 50, 50, 50, 50]);
  for (const member of [sam, otherSam]) {
    await api.post("/clubs/join", { inviteCode: second.inviteCode }, { token: await api.login(member.email) });
  }
  await playGames(second, sam, [50, 50, 50, 50, 50, 50]);
  await playGames(second, otherSam, [50, 50, 50]);

  const winners = [];
  for (const club of [first, second]) {
    const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });
    winners.push(ended.body.awards.steadyPalate.userId);
  }

  expect(winners[1]).toBe(winners[0]);
});

test("no one wins Steady Palate when no player has 3 games in the season", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Pair Player", [50, 50]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.status).toBe(200);
  expect(ended.body.awards).toHaveProperty("champion");
  expect(ended.body.awards).not.toHaveProperty("steadyPalate");
});

test("only the season's approved, finished games count towards Steady Palate", async () => {
  const club = await clubWithSeason();
  const steady = await memberWithGames(club, "Counted Player", [50, 56, 44]); // 4.9 pts from their average
  // Each of these players is 8.2 pts from their average in the season's games, but would be
  // 4.7 pts from it if six more games of 50 counted
  const SIX_FIFTIES = [50, 50, 50, 50, 50, 50];
  const unapproved = await memberWithGames(club, "Unapproved Player", [40, 60, 50]);
  await playGames(club, unapproved, SIX_FIFTIES, { clubApprovalStatus: "PENDING" });
  const lastSeason = await memberWithGames(club, "Last Season Player", [40, 60, 50]);
  await playGames(club, lastSeason, SIX_FIFTIES, { endedAt: new Date("2020-01-01") });
  const unfinished = await memberWithGames(club, "Unfinished Player", [40, 60, 50]);
  await playGames(club, unfinished, SIX_FIFTIES, { status: "IN_PROGRESS" });
  const otherClub = await memberWithGames(club, "Other Club Player", [40, 60, 50]);
  await playGames(await clubWithSeason(), otherClub, SIX_FIFTIES);
  // A season with an end date counts only the games that finished by then
  const endDate = new Date(Date.now() + 24 * 3600 * 1000);
  await prisma.season.update({ where: { id: club.seasonId }, data: { endDate } });
  const late = await memberWithGames(club, "Late Player", [40, 60, 50]);
  await playGames(club, late, SIX_FIFTIES, { endedAt: new Date(endDate.getTime() + 3600 * 1000) });

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.steadyPalate).toMatchObject({ userId: steady.id });
});

test("a tie on average for Sharpest Palate goes by name, not by who played more", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Zed Taster", [40, 60, 40, 60]); // the same average of 50, from more games and points
  const anna = await memberWithGames(club, "Anna Taster", [50, 50]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.sharpestPalate).toEqual({ userId: anna.id, displayName: "Anna Taster", value: 50 });
});

test("a tie on average for Sharpest Palate doesn't go to whoever played fewer games either", async () => {
  const club = await clubWithSeason();
  await memberWithGames(club, "Zed Taster", [50, 50]);
  const anna = await memberWithGames(club, "Anna Taster", [40, 60, 40, 60]);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.sharpestPalate).toMatchObject({ userId: anna.id });
});

test("Sharpest Palate tells averages apart exactly, not by their rounded value", async () => {
  const club = await clubWithSeason();
  // 1051 pts over 21 games is an average of 50.05 to two places, which rounds to the same 50.0 as Anna's
  const zed = await memberWithGames(club, "Zed Taster", [...Array(20).fill(50), 51]);
  await memberWithGames(club, "Anna Taster", Array(30).fill(50)); // and Anna has more games and points

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.sharpestPalate).toEqual({ userId: zed.id, displayName: "Zed Taster", value: 50 });
});

test("a Sharpest Palate tie between two players of the same name has the same winner whichever of them played more", async () => {
  const first = await clubWithSeason();
  const second = await clubWithSeason();
  const sam = await memberWithGames(first, "Sam Taster", [50, 50]);
  const otherSam = await memberWithGames(first, "Sam Taster", [50, 50, 50, 50]);
  for (const member of [sam, otherSam]) {
    await api.post("/clubs/join", { inviteCode: second.inviteCode }, { token: await api.login(member.email) });
  }
  await playGames(second, sam, [50, 50, 50, 50]);
  await playGames(second, otherSam, [50, 50]);

  const winners = [];
  for (const club of [first, second]) {
    const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });
    winners.push(ended.body.awards.sharpestPalate.userId);
  }

  expect(winners[1]).toBe(winners[0]);
});

test("the rename migration stores an earlier season's Iron Stomach award as Steady Palate", async () => {
  const winner = { userId: host.id, displayName: "Test Host", value: 210 };
  const mostGames = { userId: host.id, displayName: "Test Host", value: 7 };
  const club = await clubWithSeason();
  await endSeasonWithAwards(club, { champion: winner, ironStomach: mostGames });
  // Seasons without an Iron Stomach award are left as they were
  const otherClub = await clubWithSeason();
  await endSeasonWithAwards(otherClub, { champion: winner });
  // A hand-edited row can hold the old key with no award in it: the migration drops the key
  const nullClub = await clubWithSeason();
  await endSeasonWithAwards(nullClub, { champion: winner, ironStomach: null });
  const listClub = await clubWithSeason(); // not an awards object at all: left as it is
  await endSeasonWithAwards(listClub, ["ironStomach"]);
  const textClub = await clubWithSeason();
  await endSeasonWithAwards(textClub, { champion: winner, ironStomach: "most games" });

  const migration = path.join(__dirname, "../../prisma/migrations/20261128000000_rename_iron_stomach_award/migration.sql");
  await prisma.$executeRawUnsafe(fs.readFileSync(migration, "utf8"));

  // The API also renames the old key when it reads a season, so check what the migration stored
  const stored = async ({ seasonId }) => (await prisma.season.findUnique({ where: { id: seasonId } })).awards;
  // Its value counted games, which isn't what a Steady Palate value means, so it goes
  expect(await stored(club)).toEqual({ champion: winner, steadyPalate: { userId: host.id, displayName: "Test Host" } });
  expect(await stored(otherClub)).toEqual({ champion: winner });
  expect(await stored(nullClub)).toEqual({ champion: winner });
  expect(await stored(textClub)).toEqual({ champion: winner });
  expect(await stored(listClub)).toEqual(["ironStomach"]);
});

test("a season that ended with an Iron Stomach award after the rename migration ran still reads as Steady Palate", async () => {
  // While a deploy is under way, the old API can still end a season after the migration has run
  const winner = { userId: host.id, displayName: "Test Host", value: 210 };

  const awards = await historyAwards({ champion: winner, ironStomach: { userId: host.id, displayName: "Test Host", value: 7 } });

  expect(awards).toEqual({ champion: winner, steadyPalate: { userId: host.id, displayName: "Test Host" } });
});

test("season history leaves awards without an Iron Stomach award as they are", async () => {
  const winner = { userId: host.id, displayName: "Test Host", value: 210 };

  expect(await historyAwards({ champion: winner })).toEqual({ champion: winner });
});

test("season history drops an Iron Stomach key that holds no award", async () => {
  const winner = { userId: host.id, displayName: "Test Host", value: 210 };
  const seasons = [];
  for (const ironStomach of [null, "most games", ["Test Host"]]) seasons.push(await historyAwards({ champion: winner, ironStomach }));

  expect(seasons).toEqual([{ champion: winner }, { champion: winner }, { champion: winner }]);
});

test("season history passes on an awards column that isn't an object as it is", async () => {
  const sent = [];
  for (const awards of [["ironStomach"], "most games", 7]) sent.push(await historyAwards(awards));

  expect(sent).toEqual([["ironStomach"], "most games", 7]);
});

// ── Characterization: Most Improved and Precision King read the same season games as the standings ──

/** One club game the player played, ending `minutesAgo` minutes ago: approved and finished unless `game` says otherwise. */
async function gameAt(club, player, score, minutesAgo, game = {}) {
  const [played] = await playGames(club, player, [score], { endedAt: new Date(Date.now() - minutesAgo * 60 * 1000), ...game });
  return played;
}

test("Most Improved compares each player's first and second half of the season's approved games", async () => {
  const club = await clubWithSeason();
  // The season starts when the club is made, so its games end from now on
  await prisma.season.update({ where: { id: club.seasonId }, data: { startDate: new Date(Date.now() - 60 * 60 * 1000) } });
  const improver = await memberWithGames(club, "Improver", []);
  const flat = await memberWithGames(club, "Flat Player", []);
  const late = await memberWithGames(club, "Late Starter", []);
  // In order: Improver 10, Flat 30, Late 0, Improver 10 | Flat 30, Improver 50, Flat 30, Improver 50, Flat 30
  const order = [[improver, 10], [flat, 30], [late, 0], [improver, 10], [flat, 30], [improver, 50], [flat, 30], [improver, 50], [flat, 30]];
  for (const [i, [player, score]] of order.entries()) await gameAt(club, player, score, 50 - i);
  // Not yet approved: would give Late Starter a second-half 100 if it counted
  await gameAt(club, late, 100, 30, { clubApprovalStatus: "PENDING" });

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.mostImproved).toEqual({ userId: improver.id, displayName: "Improver", value: 40, label: "+40 pts avg improvement" });
});

test("Precision King counts specific correct guesses in the season's approved games", async () => {
  const club = await clubWithSeason();
  await prisma.season.update({ where: { id: club.seasonId }, data: { startDate: new Date(Date.now() - 60 * 60 * 1000) } });
  const precise = await memberWithGames(club, "Precise Player", []);
  const other = await memberWithGames(club, "Other Player", []);
  const specificGuesses = async (game, count) => prisma.round.create({
    data: {
      gameId: game.id,
      roundNumber: 1,
      guesses: {
        create: Array.from({ length: count }, (_, i) => ({
          gamePlayerId: game.players[0].id, guessText: `guess ${i}`, isSpecific: true, isCorrect: true, pointsAwarded: 3,
        })),
      },
    },
  });
  await specificGuesses(await gameAt(club, precise, 20, 10), 2);
  await specificGuesses(await gameAt(club, other, 20, 9), 1);
  // Not yet approved: would give Other Player 4 if it counted
  await specificGuesses(await gameAt(club, other, 20, 8, { clubApprovalStatus: "PENDING" }), 3);

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.awards.precisionKing).toEqual({ userId: precise.id, displayName: "Precise Player", value: 2, label: "2 specific variant bonuses" });
});

test("the final standings count only the season's approved games", async () => {
  const club = await clubWithSeason();
  const player = await memberWithGames(club, "Standings Player", [10]);
  await playGames(club, player, [100], { clubApprovalStatus: "PENDING" });

  const ended = await api.post(`/clubs/${club.clubId}/seasons/${club.seasonId}/end`, undefined, { token: hostToken });

  expect(ended.body.leaderboard).toEqual([expect.objectContaining({ userId: player.id, totalScore: 10, gamesPlayed: 1, rank: 1 })]);
});
