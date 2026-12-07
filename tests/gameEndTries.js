/**
 * Prisma transactions for an End's tries, for tests that fail its first try.
 */

// A first try of an End that commits but loses its answer: `tryEnd` is its transaction, which ends
// the game and then fails with `message`, and `committed()` what it wrote (null until it runs)
function answerLost(message) {
  let committed = null;
  const tryEnd = async (end) => end({
    game: { updateMany: async ({ data }) => { committed = data; throw new Error(message); } },
  });
  return { tryEnd, committed: () => committed };
}

// The fields of `row` a read's `select` asks for (every field, with no select), as the database answers it
const selected = (row, select) => (select
  ? Object.fromEntries(Object.entries(row).filter(([field]) => select[field])) : { ...row });

// A later try of an End: it finds nothing left to end, and the game, completed, ended at the time
// `endedAt` gives (read when the try runs, so it can be the time the first try committed)
const laterTryFindsEnded = (endedAt) => async (end) => end({
  game: {
    updateMany: async () => ({ count: 0 }),
    findUnique: async ({ select }) => selected({ status: "COMPLETED", endedAt: endedAt() }, select),
  },
});

// A later try of an End that finds the game ended otherwise meanwhile: `status` (CANCELLED or
// EXPIRED), as the sweep left it at `endedAt` (#53)
const laterTryFindsEndedOtherwise = (status, endedAt) => async (end) => end({
  game: { updateMany: async () => ({ count: 0 }), findUnique: async ({ select }) => selected({ status, endedAt }, select) },
});

module.exports = { answerLost, laterTryFindsEnded, laterTryFindsEndedOtherwise };
