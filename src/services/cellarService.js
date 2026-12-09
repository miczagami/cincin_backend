const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const storageService = require("./storageService");
const { wineStyle } = require("../utils/wineStyle");

// ═══════════════════════════════════════════════════════════════
//  CELLAR — the tab that was Buy (cincin_backend#97)
//
//  A player's Cellar is every bottle they've scanned or played a completed game of, with:
//    - their rating (1–5 glasses) and their own note (CellarEntry),
//    - the notes their table found in their latest game of it, and that game's date and points,
//    - the bottle's featured seller: its retailer link with the highest bid.
//
//  The app searches, filters and sorts on the device, so the whole Cellar comes in one response.
//  Not to be confused with Cellar Clubs (cellarClubService).
// ═══════════════════════════════════════════════════════════════

const CELLAR_LIMIT = 500;
const NOTES_MAX = 500;

const GAME_TYPE_LABEL = {
  PASS_THE_PHONE: "Pass the Phone",
  MULTI_DEVICE: "Multi-Device",
  REMOTE: "Remote",
};

/**
 * The featured seller among a bottle's retailer links: the highest bid; a tie goes to the lower
 * price (a link with no price after one with a price), then to the older link.
 */
function featuredLink(links) {
  const ranked = [...links].sort((a, b) =>
    (b.bidCents - a.bidCents)
    || ((a.price ?? Infinity) - (b.price ?? Infinity))
    || (a.createdAt - b.createdAt)
    || a.id.localeCompare(b.id));
  const best = ranked[0];
  if (!best) return null;
  return { id: best.id, partner: best.partner, url: best.url, price: best.price, currency: best.currency };
}

/** What a game was, for "Played 4 Dec 2026 · <context>": its club, a solo session, or its type. */
function gameContext(game) {
  if (game.cellarClub?.name) return game.cellarClub.name;
  if (game._count.players + game._count.guestPlayers === 1) return "Solo session";
  return GAME_TYPE_LABEL[game.multiplayerType] ?? "Game";
}

const latest = (...dates) => dates.filter(Boolean).reduce((a, b) => (b > a ? b : a), null);

/** The notes found at the table in each game: correct guesses by anyone, players and guests. */
async function tableNotesByGame(gameIds) {
  if (gameIds.length === 0) return new Map();
  const where = { isCorrect: true, tastingNoteId: { not: null }, round: { gameId: { in: gameIds } } };
  const select = { createdAt: true, round: { select: { gameId: true } }, tastingNote: { select: { note: true } } };
  const [guesses, guestGuesses] = await Promise.all([
    prisma.guess.findMany({ where, select }),
    prisma.guestGuess.findMany({ where, select }),
  ]);
  const byGame = new Map();
  for (const guess of [...guesses, ...guestGuesses].sort((a, b) => a.createdAt - b.createdAt)) {
    const notes = byGame.get(guess.round.gameId) ?? [];
    if (!notes.includes(guess.tastingNote.note)) notes.push(guess.tastingNote.note);
    byGame.set(guess.round.gameId, notes);
  }
  return byGame;
}

/**
 * A player's Cellar, most recent first: the latest of their scan, their game and their rating or note.
 */
async function getCellar(userId) {
  const [scans, plays, entries] = await Promise.all([
    prisma.bottleScan.findMany({
      where: { userId, bottleId: { not: null } },
      distinct: ["bottleId"],
      orderBy: { createdAt: "desc" },
      select: { bottleId: true, createdAt: true, rawImageUrl: true },
    }),
    prisma.gamePlayer.findMany({
      where: { userId, game: { status: "COMPLETED" } },
      select: {
        totalScore: true,
        game: {
          select: {
            id: true, bottleId: true, endedAt: true, updatedAt: true, multiplayerType: true,
            cellarClub: { select: { name: true } },
            _count: { select: { players: true, guestPlayers: true } },
          },
        },
      },
    }),
    prisma.cellarEntry.findMany({ where: { userId } }),
  ]);

  // The latest completed game of each bottle
  const lastPlay = new Map();
  for (const play of plays) {
    const at = play.game.endedAt ?? play.game.updatedAt;
    const known = lastPlay.get(play.game.bottleId);
    if (!known || at > known.at) lastPlay.set(play.game.bottleId, { at, play });
  }
  const scanOf = new Map(scans.map((scan) => [scan.bottleId, scan]));
  const entryOf = new Map(entries.map((entry) => [entry.bottleId, entry]));

  // An entry alone doesn't put a bottle in the Cellar: it's there for a scan or a game
  const bottleIds = [...new Set([...scanOf.keys(), ...lastPlay.keys()])];
  const activity = new Map(bottleIds.map((id) => [id, latest(
    scanOf.get(id)?.createdAt, lastPlay.get(id)?.at, entryOf.get(id)?.updatedAt,
  )]));
  const shown = bottleIds.sort((a, b) => activity.get(b) - activity.get(a)).slice(0, CELLAR_LIMIT);

  const [bottles, tableNotes] = await Promise.all([
    prisma.bottle.findMany({
      where: { id: { in: shown } },
      select: {
        id: true, name: true, producer: true, vintage: true, region: true, category: true,
        subcategory: true, varietal: true, imageUrl: true,
        affiliateLinks: {
          select: { id: true, partner: true, url: true, price: true, currency: true, bidCents: true, createdAt: true },
        },
      },
    }),
    tableNotesByGame(shown.map((id) => lastPlay.get(id)?.play.game.id).filter(Boolean)),
  ]);
  const bottleOf = new Map(bottles.map((bottle) => [bottle.id, bottle]));

  return {
    bottles: await Promise.all(shown.map(async (id) => {
      const bottle = bottleOf.get(id);
      const scan = scanOf.get(id);
      const entry = entryOf.get(id);
      const played = lastPlay.get(id);
      return {
        bottleId: id,
        name: bottle.name,
        producer: bottle.producer,
        vintage: bottle.vintage,
        region: bottle.region,
        category: bottle.category,
        subcategory: bottle.subcategory,
        varietal: bottle.varietal,
        style: wineStyle(bottle),
        imageUrl: bottle.imageUrl,
        // The player's own photo of the label, from their latest scan of it, while it's kept
        labelPhotoUrl: scan ? await storageService.scanPhotoUrl(scan.rawImageUrl, scan.createdAt) : null,
        rating: entry?.rating ?? null,
        notes: entry?.notes ?? null,
        tableNotes: played ? (tableNotes.get(played.play.game.id) ?? []) : [],
        lastPlayed: played
          ? { at: played.at, context: gameContext(played.play.game), points: played.play.totalScore }
          : null,
        lastScannedAt: scan?.createdAt ?? null,
        lastActivityAt: activity.get(id),
        featuredLink: featuredLink(bottle.affiliateLinks),
      };
    })),
    total: bottleIds.length,
  };
}

/** Whether a bottle is in the player's Cellar: they've scanned it or played a completed game of it. */
async function inCellar(userId, bottleId) {
  const [scan, play] = await Promise.all([
    prisma.bottleScan.findFirst({ where: { userId, bottleId }, select: { id: true } }),
    prisma.gamePlayer.findFirst({ where: { userId, game: { bottleId, status: "COMPLETED" } }, select: { id: true } }),
  ]);
  return Boolean(scan || play);
}

/**
 * Save the player's rating and/or note for a bottle in their Cellar. A field left out is kept;
 * null clears it. Blank notes are saved as none. Returns { bottleId, rating, notes }.
 */
async function saveEntry(userId, bottleId, changes) {
  if (!(await inCellar(userId, bottleId))) throw new AppError("That bottle isn't in your Cellar", 404);

  const data = {};
  if (changes.rating !== undefined) data.rating = changes.rating;
  if (changes.notes !== undefined) data.notes = changes.notes?.trim() ? changes.notes.trim() : null;

  const entry = await prisma.cellarEntry.upsert({
    where: { userId_bottleId: { userId, bottleId } },
    create: { userId, bottleId, ...data },
    update: data,
  });
  return { bottleId, rating: entry.rating, notes: entry.notes };
}

// A scan of the bottle this recent is the one that found it: adding it to the Cellar records nothing more
const JUST_SCANNED_MS = 10 * 60 * 1000;

/**
 * Put a bottle in the player's Cellar without playing it: one they scanned or searched for to look
 * up. Recorded as a scan by search (a Cellar is the bottles scanned or played), at the top of the
 * Cellar, unless they scanned it in the last few minutes, which already put it there. It isn't a
 * camera scan, so the free tier's monthly count of scans is left alone. Returns { bottleId }.
 */
async function addBottle(userId, bottleId) {
  const bottle = await prisma.bottle.findUnique({ where: { id: bottleId }, select: { id: true } });
  if (!bottle) throw new AppError("Bottle not found", 404);

  const justScanned = await prisma.bottleScan.findFirst({
    where: { userId, bottleId, createdAt: { gte: new Date(Date.now() - JUST_SCANNED_MS) } },
    select: { id: true },
  });
  if (!justScanned) {
    await prisma.bottleScan.create({
      data: { userId, bottleId, inputMethod: "MANUAL_SEARCH", confidence: 1.0, aiResponse: { addedToCellar: true } },
    });
  }
  return { bottleId };
}

module.exports = { getCellar, saveEntry, addBottle, featuredLink, gameContext, NOTES_MAX, CELLAR_LIMIT };
