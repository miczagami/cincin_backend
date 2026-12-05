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

// A later try of an End: it finds nothing left to end, and the game ended at the time `endedAt`
// gives (read when the try runs, so it can be the time the first try committed): completed by the
// host's End, unless `status` and `endReason` say how else
const laterTryFindsEnded = (endedAt, { status = "COMPLETED", endReason = "HOST_ENDED" } = {}) => async (end) => end({
  game: { updateMany: async () => ({ count: 0 }), findUnique: async () => ({ status, endedAt: endedAt(), endReason }) },
});

module.exports = { answerLost, laterTryFindsEnded };
