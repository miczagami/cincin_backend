/**
 * Palate Wrapped (POST /api/palate/wrapped): a Pro player's month in numbers.
 * Its share card counts notes found, not games (miczagami/cincin_frontend#34, J4).
 */
const { startServer, client, createUser, prisma } = require("./helpers");

const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";
// October 2026 (month 9): mid-month, clear of the period's edges in any server timezone
const IN_OCTOBER = new Date(2026, 9, 15, 12, 0, 0);

let server;
let api;
let notes;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  notes = await prisma.tastingNote.findMany({ where: { bottleId: BOTTLE_ID }, take: 3 });
});
afterAll(() => server.close());

/**
 * A completed October game for the player, one round per guess. Each guess is a tasting note it
 * found, null for a wrong guess, or "skip" for a turn that ran out.
 */
async function playedGame(userId, guesses) {
  const game = await prisma.game.create({
    data: {
      hostId: userId,
      bottleId: BOTTLE_ID,
      gameCode: Math.random().toString(36).slice(2, 8).toUpperCase(),
      status: "COMPLETED",
      startedAt: IN_OCTOBER,
      endedAt: IN_OCTOBER,
      players: { create: { userId } },
    },
    include: { players: true },
  });
  for (const [i, guess] of guesses.entries()) {
    const round = await prisma.round.create({ data: { gameId: game.id, roundNumber: i + 1 } });
    await prisma.guess.create({
      data: {
        roundId: round.id,
        gamePlayerId: game.players[0].id,
        tastingNoteId: guess && guess !== "skip" ? guess.id : null,
        guessText: guess === "skip" ? "[auto-skip]" : guess ? guess.note : "wet dog",
        isCorrect: Boolean(guess && guess !== "skip"),
        pointsAwarded: guess && guess !== "skip" ? 2 : guess === "skip" ? 0 : -1,
        matchedVia: guess && guess !== "skip" ? "EXACT" : null,
      },
    });
  }
}

describe("POST /palate/wrapped", () => {
  test("counts the notes the player found across the month's games, not wrong guesses or skipped turns", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    await playedGame(player.id, [notes[0], null, notes[1], "skip"]);
    await playedGame(player.id, [null, notes[2], null]);
    await playedGame(player.id, [null]);

    const res = await api.post("/palate/wrapped", { month: 9, year: 2026 }, { token });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ periodLabel: "October 2026", gamesPlayed: 3, notesFound: 3 });
  });

  test("a month of only wrong guesses found no notes", async () => {
    const player = await createUser({ tier: "PRO" });
    const token = await api.login(player.email);
    await playedGame(player.id, [null, null]);

    const res = await api.post("/palate/wrapped", { month: 9, year: 2026 }, { token });

    expect(res.status).toBe(200);
    expect(res.body.notesFound).toBe(0);
  });
});
