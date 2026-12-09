/**
 * Game results feed the palate profile: category stats (aggregate + per drink
 * type, as percentages) and the per-game trend snapshot.
 */
jest.mock("../src/config/database", () => ({
  palateCategory: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
  palateSnapshot: { upsert: jest.fn(), findMany: jest.fn() },
  user: { findUnique: jest.fn() },
  gamePlayer: { count: jest.fn(), findMany: jest.fn() },
  guess: { findMany: jest.fn() },
  flavourNode: { findMany: jest.fn() },
}));

const prisma = require("../src/config/database");
const { recordGameResults, getProfile } = require("../src/services/palateProfileService");

beforeEach(() => jest.clearAllMocks());

const guesses = [
  { category: "berry", isCorrect: true },
  { category: "berry", isCorrect: false },
  { category: "oak", isCorrect: true },
];

test("creates aggregate and per-drink-type category rows and a snapshot", async () => {
  prisma.palateCategory.findFirst.mockResolvedValue(null);

  await recordGameResults("u1", "g1", { drinkType: "WINE", guesses });

  const created = prisma.palateCategory.create.mock.calls.map(([{ data }]) => data);
  expect(created).toEqual(expect.arrayContaining([
    expect.objectContaining({ category: "berry", drinkType: null, totalGuesses: 2, correctGuesses: 1, accuracy: 50, gamesAppearedIn: 1 }),
    expect.objectContaining({ category: "berry", drinkType: "WINE", totalGuesses: 2, correctGuesses: 1, accuracy: 50 }),
    expect.objectContaining({ category: "oak", drinkType: null, accuracy: 100 }),
  ]));
  expect(created).toHaveLength(4);

  const snapshot = prisma.palateSnapshot.upsert.mock.calls[0][0];
  expect(snapshot.where).toEqual({ userId_gameId: { userId: "u1", gameId: "g1" } });
  expect(snapshot.create).toMatchObject({ correctGuesses: 2, totalGuesses: 3 });
  expect(snapshot.create.overallAccuracy).toBeCloseTo(66.67, 1);
});

test("adds to existing rows instead of duplicating them", async () => {
  prisma.palateCategory.findFirst.mockResolvedValue({ id: "row", totalGuesses: 2, correctGuesses: 2, gamesAppearedIn: 3 });

  await recordGameResults("u1", "g2", { drinkType: null, guesses: [{ category: "berry", isCorrect: false }] });

  expect(prisma.palateCategory.create).not.toHaveBeenCalled();
  expect(prisma.palateCategory.update).toHaveBeenCalledWith({
    where: { id: "row" },
    data: expect.objectContaining({ totalGuesses: 3, correctGuesses: 2, gamesAppearedIn: 4 }),
  });
});

test("records nothing for a player with no guesses", async () => {
  await recordGameResults("u1", "g3", { drinkType: "WINE", guesses: [] });
  expect(prisma.palateCategory.create).not.toHaveBeenCalled();
  expect(prisma.palateSnapshot.upsert).not.toHaveBeenCalled();
});

describe("by node of the drink's flavour tree (Priority 11)", () => {
  test("a guess's node is kept on the drink's row, never on the aggregate row", async () => {
    prisma.palateCategory.findFirst.mockResolvedValue(null);

    await recordGameResults("u1", "g3", { drinkType: "WINE", guesses: [
      { category: "cherry", nodeId: "wine-d-cherry", isCorrect: true },
      { category: "cherry", nodeId: "wine-d-cherry", isCorrect: false },
    ] });

    const created = prisma.palateCategory.create.mock.calls.map(([{ data }]) => data);
    expect(created.find((r) => r.drinkType === "WINE")).toMatchObject({ category: "cherry", nodeId: "wine-d-cherry", totalGuesses: 2 });
    expect(created.find((r) => r.drinkType === null)).not.toHaveProperty("nodeId");
  });

  test("a row keeps its node when a game brings none", async () => {
    prisma.palateCategory.findFirst.mockResolvedValue({ id: "row", nodeId: "wine-d-cherry", totalGuesses: 1, correctGuesses: 1, gamesAppearedIn: 1 });

    await recordGameResults("u1", "g4", { drinkType: "WINE", guesses: [{ category: "cherry", isCorrect: true }] });

    for (const [{ data }] of prisma.palateCategory.update.mock.calls) expect(data).not.toHaveProperty("nodeId");
  });
});

// A player's strengths and weaknesses (#95): the qualified categories (in 3+ games) split between
// the two lists, never both, and a category at 100% is no weakness nor one at 0% a strength
describe("strengths and weaknesses", () => {
  const category = (name, accuracy) => ({
    category: name, accuracy, totalGuesses: 4, correctGuesses: 0, gamesAppearedIn: 3, nodeId: null,
  });

  /** A Pro player with 5 games, whose aggregate category rows are `categories`. */
  function stubProPlayer(categories) {
    prisma.user.findUnique.mockResolvedValue({ subscriptionTier: "PRO", displayName: "Sam", avatarUrl: null });
    prisma.gamePlayer.count.mockResolvedValue(5);
    prisma.gamePlayer.findMany.mockResolvedValue([]);
    prisma.palateCategory.groupBy.mockResolvedValue([]);
    prisma.palateSnapshot.findMany.mockResolvedValue([]);
    prisma.palateCategory.findMany.mockImplementation(async ({ where }) => (where.nodeId ? [] : categories));
  }
  /** That player's all-time profile. */
  async function profileWith(categories) {
    stubProPlayer(categories);
    return getProfile("u1");
  }
  const names = (list) => list.map((c) => c.category);

  test("a player with one category, at 100%, has it as a strength and no weakness", async () => {
    const profile = await profileWith([category("liquorice", 100)]);

    expect(names(profile.strengths)).toEqual(["liquorice"]);
    expect(names(profile.weaknesses)).toEqual([]);
  });

  test("a player with three categories has the top half as strengths and the rest as weaknesses", async () => {
    const profile = await profileWith([category("oak", 100), category("berry", 50), category("smoke", 25)]);

    expect(names(profile.strengths)).toEqual(["oak", "berry"]);
    expect(names(profile.weaknesses)).toEqual(["smoke"]);
  });

  test("a player with one category, at 0%, has it as a weakness and no strength", async () => {
    const profile = await profileWith([category("tobacco", 0)]);

    expect(names(profile.strengths)).toEqual([]);
    expect(names(profile.weaknesses)).toEqual(["tobacco"]);
  });

  test("a category at 100% is never a weakness, even one left out of the strengths", async () => {
    const profile = await profileWith([category("oak", 100), category("berry", 100), category("smoke", 100)]);

    expect(names(profile.strengths)).toEqual(["berry", "oak"]);
    expect(names(profile.weaknesses)).toEqual([]);
  });

  test("a player with two categories at 100% and two at 0% has the first as strengths and the second as weaknesses", async () => {
    const profile = await profileWith([
      category("vanilla", 100), category("cherry", 100), category("cedar", 0), category("plum", 0),
    ]);

    expect(names(profile.strengths)).toEqual(["cherry", "vanilla"]);
    expect(names(profile.weaknesses)).toEqual(["cedar", "plum"]);
  });

  test("a player with twelve categories has the top 5 as strengths and the bottom 5 as weaknesses", async () => {
    const accuracies = [95, 90, 85, 80, 75, 70, 60, 50, 40, 30, 20, 10];
    const profile = await profileWith(accuracies.map((a) => category(`c${a}`, a)));

    expect(names(profile.strengths)).toEqual(["c95", "c90", "c85", "c80", "c75"]);
    expect(names(profile.weaknesses)).toEqual(["c10", "c20", "c30", "c40", "c50"]);
  });

  test("a category tied with the lowest strength but left out of the strengths is no weakness, whatever order their rows come in", async () => {
    const rows = [category("oak", 75), category("smoke", 50), category("berry", 50), category("cedar", 25)];

    const profile = await profileWith(rows);
    const reversed = await profileWith([...rows].reverse());

    expect(names(profile.strengths)).toEqual(["oak", "berry"]);
    expect(names(profile.weaknesses)).toEqual(["cedar"]);
    expect(names(reversed.strengths)).toEqual(names(profile.strengths));
    expect(names(reversed.weaknesses)).toEqual(names(profile.weaknesses));
  });

  test("of more than five categories tied at the bottom, the same five are weaknesses whatever order their rows come in", async () => {
    const rows = [
      ...[90, 80, 70, 60, 50].map((a) => category(`c${a}`, a)),
      ...["tar", "sage", "rose", "plum", "musk", "lime", "fig"].map((name) => category(name, 0)),
    ];

    const profile = await profileWith(rows);
    const reversed = await profileWith([...rows].reverse());

    expect(names(profile.weaknesses)).toEqual(["fig", "lime", "musk", "plum", "rose"]);
    expect(names(reversed.weaknesses)).toEqual(names(profile.weaknesses));
  });

  test("only the categories in 3 or more games are split between the two", async () => {
    const fewGames = (name, accuracy) => ({ ...category(name, accuracy), gamesAppearedIn: 2 });
    const profile = await profileWith([
      category("oak", 80), fewGames("berry", 70), fewGames("smoke", 30), category("cedar", 20),
    ]);

    expect(names(profile.strengths)).toEqual(["oak"]);
    expect(names(profile.weaknesses)).toEqual(["cedar"]);
  });

  test("recent form splits them the same way", async () => {
    stubProPlayer([]);
    // The last games: one category, guessed right in each of 3 games
    prisma.gamePlayer.findMany.mockResolvedValue(["g1", "g2", "g3"].map((gameId) => ({
      id: `gp-${gameId}`, gameId, totalScore: 0, game: { bottle: { category: "WINE" } }, guesses: [],
    })));
    prisma.guess.findMany.mockResolvedValue(["g1", "g2", "g3"].map((gameId) => ({
      isCorrect: true, pointsAwarded: 2, flavourNodeId: null, tastingNote: { genericNote: "liquorice", note: "liquorice" },
      round: { gameId, game: { bottle: { category: "WINE" } } },
    })));
    prisma.flavourNode.findMany.mockResolvedValue([]);

    const profile = await getProfile("u1", { view: "recent" });

    expect(names(profile.strengths)).toEqual(["liquorice"]);
    expect(names(profile.weaknesses)).toEqual([]);
  });
});
