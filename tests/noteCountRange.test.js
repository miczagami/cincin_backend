/**
 * The tasting-note count players see before a game: about ±2 of the real count, never exact,
 * and always a range that holds the real count.
 */
const { getNoteCountRange } = require("../src/utils/helpers");

test("a bottle with no notes yet has no range", () => {
  expect(getNoteCountRange(0)).toBeNull();
});

test.each([
  [1, { low: 1, high: 3 }],
  [2, { low: 2, high: 4 }],
  [3, { low: 3, high: 5 }],
  [4, { low: 3, high: 6 }],
  [5, { low: 3, high: 7 }],
  [10, { low: 8, high: 12 }],
])("%i notes show as %o", (count, range) => {
  expect(getNoteCountRange(count)).toEqual(range);
});

test("every range holds the real count and runs low to high", () => {
  for (let count = 1; count <= 30; count++) {
    const { low, high } = getNoteCountRange(count);
    expect(low).toBeLessThanOrEqual(count);
    expect(high).toBeGreaterThanOrEqual(count);
    expect(high - low).toBeGreaterThanOrEqual(2);
  }
});
