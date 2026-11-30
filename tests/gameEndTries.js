/**
 * Prisma transactions for an End's tries, for tests that fail its first try.
 */

// The second try of an End: it finds nothing left to end, and the game ended at the time `endedAt`
// gives (read when the try runs, so it can be the time the first try committed)
const secondTryFindsEnded = (endedAt) => async (end) => end({
  game: { updateMany: async () => ({ count: 0 }), findUnique: async () => ({ endedAt: endedAt() }) },
});

module.exports = { secondTryFindsEnded };
