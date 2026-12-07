/**
 * A guess picked on the flavour wheel (Priority 14): with a flavourNodeId of the bottle's drink's
 * wheel it is judged by that node alone, skipping the text and AI passes; with any other it is
 * judged by its words, exactly as a typed guess.
 */
const mockDb = {
  flavourNode: { findMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
  guess: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn(), create: jest.fn() },
  guestGuess: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn(), create: jest.fn() },
  game: { findUnique: jest.fn() },
  gamePlayer: { update: jest.fn() },
  guestPlayer: { update: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("../src/config/database", () => mockDb);

const mockCreateMessage = jest.fn();
jest.mock("../src/services/aiClient", () => ({
  createMessage: (...args) => mockCreateMessage(...args),
  hasApiKey: () => true,
}));

const { evaluateGuess, submitGuess } = require("../src/services/gameService");

// A drink's tree (Priority 10): origin groups, clusters, descriptors, some with aliases (Priority 11)
const TREE = [
  { id: "o-fruit", name: "Fruit", parentId: null, level: "ORIGIN", sortOrder: 0 },
  { id: "c-red", name: "Red fruit", parentId: "o-fruit", level: "CLUSTER", sortOrder: 0 },
  { id: "cherry", name: "cherry", parentId: "c-red", level: "DESCRIPTOR", sortOrder: 0 },
  { id: "raspberry", name: "raspberry", parentId: "c-red", level: "DESCRIPTOR", sortOrder: 1 },
  { id: "c-citrus", name: "Citrus", parentId: "o-fruit", level: "CLUSTER", sortOrder: 1 },
  { id: "lemon", name: "lemon", parentId: "c-citrus", level: "DESCRIPTOR", sortOrder: 0, aliases: ["lemon peel"] },
  { id: "o-making", name: "Winemaking", parentId: null, level: "ORIGIN", sortOrder: 1 },
  { id: "c-oak", name: "Oak", parentId: "o-making", level: "CLUSTER", sortOrder: 0, aliases: ["oaky", "woody"] },
  { id: "vanilla", name: "vanilla", parentId: "c-oak", level: "DESCRIPTOR", sortOrder: 0 },
];

const notes = [
  { id: "n1", note: "Rainier cherry", genericNote: "cherry", sourceTier: "CRITIC" },
  { id: "n2", note: "French oak", genericNote: "oak", sourceTier: "PRODUCER" },
  { id: "n3", note: "vanilla", genericNote: "vanilla", sourceTier: "CRITIC" },
];
const game = { id: "g1", mode: "PARALLEL", bottle: { category: "WINE" } };

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.flavourNode.findMany.mockImplementation(async ({ where }) => (where.drinkTypes.has === "WINE" ? TREE : []));
  mockCreateMessage.mockResolvedValue({ text: JSON.stringify({ matched: false, matchedNoteId: null, isSpecific: false, confidence: 0, reasoning: "no" }), model: "m" });
});

describe("evaluateGuess with a flavourNodeId", () => {
  test("a descriptor that is a note finds it, specific (2 points' worth), with no text or AI pass", async () => {
    const result = await evaluateGuess("vanilla", notes, game, { flavourNodeId: "vanilla" });
    expect(result).toMatchObject({ matchedNote: notes[2], matchType: "EXACT", isSpecific: true, resolvedNodeId: "vanilla" });
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("a descriptor that is a note's generic name finds it, not specific", async () => {
    const result = await evaluateGuess("cherry", notes, game, { flavourNodeId: "cherry" });
    expect(result).toMatchObject({ matchedNote: notes[0], matchType: "GENERIC_MATCH", isSpecific: false, resolvedNodeId: "cherry" });
  });

  test("a cluster finds a note in it, not specific (1 point's worth)", async () => {
    const result = await evaluateGuess("Red fruit", notes, game, { flavourNodeId: "c-red" });
    expect(result).toMatchObject({ matchedNote: notes[0], matchType: "GENERIC_MATCH", isSpecific: false, resolvedNodeId: "c-red" });
  });

  test("a descriptor that is in the note's cluster but isn't the note is wrong, and the AI is not asked", async () => {
    const result = await evaluateGuess("raspberry", notes, game, { flavourNodeId: "raspberry" });
    expect(result).toMatchObject({ matchedNote: null, isSpecific: false, resolvedNodeId: "raspberry" });
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("the node decides, not the words sent with it", async () => {
    const result = await evaluateGuess("French oak", notes, game, { flavourNodeId: "lemon" });
    expect(result.matchedNote).toBeNull();
    expect(result.resolvedNodeId).toBe("lemon");
  });

  test("a note carrying its own node is matched by it", async () => {
    const linked = [{ id: "n9", note: "framboise", genericNote: null, sourceTier: "CRITIC", flavourNodeId: "raspberry" }];
    expect((await evaluateGuess("raspberry", linked, game, { flavourNodeId: "raspberry" })).isSpecific).toBe(true);
    expect((await evaluateGuess("Red fruit", linked, game, { flavourNodeId: "c-red" })).matchType).toBe("GENERIC_MATCH");
  });

  test("a note another player claimed in a competitive game can't be found again", async () => {
    mockDb.guess.findMany.mockResolvedValueOnce([{ tastingNoteId: "n1" }]);
    const result = await evaluateGuess("Red fruit", notes, { ...game, mode: "COMPETITIVE" }, { flavourNodeId: "c-red" });
    expect(result.matchedNote).toBeNull();
  });

  test("a node of any taste level counts: the whole tree is read, not one level's", async () => {
    await evaluateGuess("cherry", notes, game, { flavourNodeId: "cherry" });
    expect(mockDb.flavourNode.findMany.mock.calls[0][0].where).not.toHaveProperty("minMode");
  });
});

describe("an invalid flavourNodeId falls back to matching the words", () => {
  test.each([
    ["an id the taxonomy doesn't have", "no-such-node"],
    ["an origin group", "o-fruit"],
    ["the drink", "drink:WINE"],
    ["a node of another drink's tree", "beer-only-node"],
  ])("%s", async (_, flavourNodeId) => {
    const result = await evaluateGuess("French oak", notes, game, { flavourNodeId });
    expect(result).toMatchObject({ matchedNote: notes[1], matchType: "EXACT", isSpecific: true });
    expect(result.resolvedNodeId).toBeFalsy();
  });

  test("and, finding nothing by its words, on to the AI as before", async () => {
    await evaluateGuess("cigar box", notes, game, { flavourNodeId: "no-such-node" });
    expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  });

  test("a bottle of a drink with no tree (other)", async () => {
    const result = await evaluateGuess("French oak", notes, { ...game, bottle: { category: "OTHER" } }, { flavourNodeId: "cherry" });
    expect(result.matchedNote).toBe(notes[1]);
  });
});

describe("a typed guess that names a node of the bottle's drink's tree (Priority 10)", () => {
  test("a flavour group's name finds a note in it, not specific, with no AI pass", async () => {
    const result = await evaluateGuess("red fruit", notes, game);
    expect(result).toMatchObject({ matchedNote: notes[0], matchType: "GENERIC_MATCH", isSpecific: false, resolvedNodeId: "c-red" });
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("case and outer spaces don't matter", async () => {
    expect((await evaluateGuess("  RED FRUIT ", notes, game)).matchedNote).toBe(notes[0]);
  });

  test("a flavour group with no note in it goes on to the AI", async () => {
    const result = await evaluateGuess("citrus", notes, game);
    expect(result.matchedNote).toBeNull();
    expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  });

  test("an alias names its node (Priority 11): \"oaky\" is Oak", async () => {
    const result = await evaluateGuess("Oaky", notes, game);
    expect(result).toMatchObject({ matchedNote: notes[1], matchType: "GENERIC_MATCH", isSpecific: false, resolvedNodeId: "c-oak" });
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("so does a plural: \"cherries\" is cherry", async () => {
    const result = await evaluateGuess("cherries", notes, game);
    expect(result).toMatchObject({ matchedNote: notes[0], isSpecific: false, resolvedNodeId: "cherry" });
  });

  test("a note named by a descriptor's alias is that descriptor's, specific", async () => {
    const peel = [{ id: "n7", note: "Lemon peel", genericNote: null, sourceTier: "CRITIC" }];
    const result = await evaluateGuess("lemon", peel, game);
    expect(result).toMatchObject({ matchedNote: peel[0], isSpecific: true, resolvedNodeId: "lemon" });
  });

  test("only the bottle's own drink's tree is looked in", async () => {
    await evaluateGuess("red fruit", notes, { ...game, bottle: { category: "BEER" } });
    expect(mockDb.flavourNode.findMany.mock.calls[0][0].where.drinkTypes).toEqual({ has: "BEER" });
    expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  });
});

describe("submitGuess with a flavourNodeId", () => {
  const PLAYER = { id: "gp1", userId: "u1", playerOrder: 0, status: "ACTIVE" };
  beforeEach(() => {
    mockDb.game.findUnique.mockResolvedValue({
      id: "g1", status: "IN_PROGRESS", mode: "PARALLEL", multiplayerType: "MULTI_DEVICE",
      bottle: { category: "WINE", tastingNotes: notes },
      rounds: [{ id: "r1", endedAt: null }], players: [PLAYER], guestPlayers: [],
    });
    mockDb.guess.findFirst.mockResolvedValue(null);
    mockDb.guess.create.mockImplementation((args) => ({ id: "guess-1", ...args }));
    mockDb.$transaction.mockImplementation(async (ops) => ops);
  });

  test.each([
    ["descriptor", "vanilla", true, 2],
    ["cluster", "c-red", true, 1],
    ["wrong descriptor", "lemon", false, -1],
  ])("scores a %s pick", async (_, flavourNodeId, isCorrect, points) => {
    const result = await submitGuess("g1", "u1", "picked", { flavourNodeId });
    expect(result).toMatchObject({ isCorrect, pointsAwarded: points });
  });

  test("stores the node picked on the guess, right or wrong", async () => {
    await submitGuess("g1", "u1", "lemon", { flavourNodeId: "lemon" });
    expect(mockDb.guess.create.mock.calls[0][0].data.flavourNodeId).toBe("lemon");
  });
});

describe("the node a typed guess is stored with (Priority 11)", () => {
  const PLAYER = { id: "gp1", userId: "u1", playerOrder: 0, status: "ACTIVE" };
  const stored = () => mockDb.guess.create.mock.calls[0][0].data.flavourNodeId;
  const withNotes = (tastingNotes) => mockDb.game.findUnique.mockResolvedValue({
    id: "g1", status: "IN_PROGRESS", mode: "PARALLEL", multiplayerType: "MULTI_DEVICE",
    bottle: { category: "WINE", tastingNotes },
    rounds: [{ id: "r1", endedAt: null }], players: [PLAYER], guestPlayers: [],
  });
  beforeEach(() => {
    withNotes(notes);
    mockDb.guess.findFirst.mockResolvedValue(null);
    mockDb.guess.create.mockImplementation((args) => ({ id: "guess-1", ...args }));
    mockDb.$transaction.mockImplementation(async (ops) => ops);
  });

  test("is the node its words name, when they find a note", async () => {
    await submitGuess("g1", "u1", "Red fruit");
    expect(stored()).toBe("c-red");
  });

  test("is the node its words name when they find none, so a wrong guess is placed too", async () => {
    await submitGuess("g1", "u1", "lemons");
    expect(stored()).toBe("lemon");
  });

  test("is the node of the note it found, when its words name none", async () => {
    withNotes([{ ...notes[0], flavourNodeId: "cherry" }]);
    await submitGuess("g1", "u1", "Rainier cherry");
    expect(stored()).toBe("cherry");
  });

  test("is none when neither words nor note have one", async () => {
    await submitGuess("g1", "u1", "cigar box");
    expect(stored()).toBeNull();
  });
});
