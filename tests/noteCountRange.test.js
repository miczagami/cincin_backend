/**
 * The tasting note count range shown before a game (Section 2.5): ±2, never the exact count.
 * Bottles found on the web start with no notes until source-notes writes some.
 */
const mockDb = {
  bottle: { findUnique: jest.fn() },
  tastingNote: { count: jest.fn() },
};
jest.mock("../src/config/database", () => mockDb);

const { getNoteCountRange } = require("../src/utils/helpers");
const { confirmBottle } = require("../src/services/scanService");

describe("getNoteCountRange", () => {
  test("a bottle with no notes yet has no range", () => {
    expect(getNoteCountRange(0)).toBeNull();
  });

  test.each([
    [1, { low: 1, high: 3 }],
    [2, { low: 2, high: 4 }],
    [3, { low: 3, high: 5 }],
    [5, { low: 3, high: 7 }],
    [6, { low: 4, high: 8 }],
    [10, { low: 8, high: 12 }],
  ])("%i notes → %o", (count, expected) => {
    expect(getNoteCountRange(count)).toEqual(expected);
  });

  test("the range holds the real count and is never exact", () => {
    for (let count = 1; count <= 30; count++) {
      const { low, high } = getNoteCountRange(count);
      expect(low).toBeGreaterThanOrEqual(1);
      expect(low).toBeLessThanOrEqual(count);
      expect(high).toBeGreaterThanOrEqual(count);
      expect(high - low).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("confirmBottle", () => {
  beforeEach(() => {
    mockDb.bottle.findUnique.mockResolvedValue({ id: "b1", name: "Found on the web" });
  });

  test("sends no range for a bottle whose notes are not sourced yet", async () => {
    mockDb.tastingNote.count.mockResolvedValue(0);
    const result = await confirmBottle("u1", "b1");
    expect(result.noteRange).toBeNull();
  });

  test("sends a range once the bottle has notes", async () => {
    mockDb.tastingNote.count.mockResolvedValue(4);
    const result = await confirmBottle("u1", "b1");
    expect(result.noteRange).toEqual({ low: 3, high: 6 });
  });
});
