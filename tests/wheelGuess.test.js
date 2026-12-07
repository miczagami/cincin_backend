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
const taxonomyService = require("../src/services/taxonomyService");

const TREE = [
  { id: "fruity", name: "fruity", parentId: null, isGeneric: true },
  { id: "cherry", name: "cherry", parentId: "fruity", isGeneric: true },
  { id: "rainier", name: "Rainier cherry", parentId: "cherry", isGeneric: false },
  { id: "morello", name: "Morello cherry", parentId: "cherry", isGeneric: false },
  { id: "citrus", name: "citrus", parentId: "fruity", isGeneric: true },
  { id: "lemon", name: "lemon", parentId: "citrus", isGeneric: false },
  { id: "earthy", name: "earthy", parentId: null, isGeneric: true },
  { id: "tobacco", name: "tobacco", parentId: "earthy", isGeneric: false },
];

const notes = [
  { id: "n1", note: "Rainier cherry", genericNote: "cherry", sourceTier: "CRITIC" },
  { id: "n2", note: "French oak", genericNote: "oak", sourceTier: "PRODUCER" },
];
const game = { id: "g1", mode: "PARALLEL", bottle: { category: "WINE" } };

const savedSchema = { ...taxonomyService.schema };
beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(taxonomyService.schema, savedSchema, { levels: false });
  mockDb.flavourNode.findMany.mockImplementation(async ({ where }) => (where.drinkTypes.has === "WINE" ? TREE : []));
  mockCreateMessage.mockResolvedValue({ text: JSON.stringify({ matched: false, matchedNoteId: null, isSpecific: false, confidence: 0, reasoning: "no" }), model: "m" });
});

describe("evaluateGuess with a flavourNodeId", () => {
  test("a descriptor that is a note finds it, specific (2 points' worth), with no text or AI pass", async () => {
    const result = await evaluateGuess("Rainier cherry", notes, game, { flavourNodeId: "rainier" });
    expect(result).toMatchObject({ matchedNote: notes[0], matchType: "EXACT", isSpecific: true, resolvedNodeId: "rainier" });
    expect(mockDb.flavourNode.findFirst).not.toHaveBeenCalled();
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("a cluster finds a note in it, not specific (1 point's worth)", async () => {
    const result = await evaluateGuess("cherry", notes, game, { flavourNodeId: "cherry" });
    expect(result).toMatchObject({ matchedNote: notes[0], matchType: "GENERIC_MATCH", isSpecific: false, resolvedNodeId: "cherry" });
  });

  test("a descriptor that is in the note's cluster but isn't the note is wrong, and the AI is not asked", async () => {
    const result = await evaluateGuess("Morello cherry", notes, game, { flavourNodeId: "morello" });
    expect(result).toMatchObject({ matchedNote: null, isSpecific: false, resolvedNodeId: "morello" });
    expect(mockCreateMessage).not.toHaveBeenCalled();
  });

  test("the node decides, not the words sent with it", async () => {
    const result = await evaluateGuess("French oak", notes, game, { flavourNodeId: "lemon" });
    expect(result.matchedNote).toBeNull();
    expect(result.resolvedNodeId).toBe("lemon");
  });

  test("a note carrying its own node is matched by it", async () => {
    const linked = [{ id: "n9", note: "griotte", genericNote: null, sourceTier: "CRITIC", flavourNodeId: "morello" }];
    expect((await evaluateGuess("Morello cherry", linked, game, { flavourNodeId: "morello" })).isSpecific).toBe(true);
    expect((await evaluateGuess("cherry", linked, game, { flavourNodeId: "cherry" })).matchType).toBe("GENERIC_MATCH");
  });

  test("a note another player claimed in a competitive game can't be found again", async () => {
    mockDb.guess.findMany.mockResolvedValueOnce([{ tastingNoteId: "n1" }]);
    const result = await evaluateGuess("cherry", notes, { ...game, mode: "COMPETITIVE" }, { flavourNodeId: "cherry" });
    expect(result.matchedNote).toBeNull();
  });
});

describe("an invalid flavourNodeId falls back to matching the words", () => {
  test.each([
    ["an id the taxonomy doesn't have", "no-such-node"],
    ["an origin group", "origin:fruity"],
    ["the drink", "drink:WINE"],
    ["a node of another drink's wheel", "beer-only-node"],
  ])("%s", async (_, flavourNodeId) => {
    const result = await evaluateGuess("French oak", notes, game, { flavourNodeId });
    expect(result).toMatchObject({ matchedNote: notes[1], matchType: "EXACT", isSpecific: true });
    expect(result.resolvedNodeId).toBeFalsy();
  });

  test("and, finding nothing by its words, on to the AI as before", async () => {
    await evaluateGuess("cigar box", notes, game, { flavourNodeId: "no-such-node" });
    expect(mockDb.flavourNode.findFirst).toHaveBeenCalled();
    expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  });

  test("a bottle of a drink the database has no trees for", async () => {
    const result = await evaluateGuess("French oak", notes, { ...game, bottle: { category: "SAKE" } }, { flavourNodeId: "rainier" });
    expect(result.matchedNote).toBe(notes[1]);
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
    ["descriptor", "rainier", true, 2],
    ["cluster", "cherry", true, 1],
    ["wrong descriptor", "lemon", false, -1],
  ])("scores a %s pick", async (_, flavourNodeId, isCorrect, points) => {
    const result = await submitGuess("g1", "u1", "picked", { flavourNodeId });
    expect(result).toMatchObject({ isCorrect, pointsAwarded: points });
  });

  test("stores the node on the guess once the column exists", async () => {
    taxonomyService.schema.guessNode = true;
    await submitGuess("g1", "u1", "lemon", { flavourNodeId: "lemon" });
    expect(mockDb.guess.create.mock.calls[0][0].data.flavourNodeId).toBe("lemon");
  });

  test("and not before it does", async () => {
    taxonomyService.schema.guessNode = false;
    await submitGuess("g1", "u1", "lemon", { flavourNodeId: "lemon" });
    expect(mockDb.guess.create.mock.calls[0][0].data).not.toHaveProperty("flavourNodeId");
  });
});
