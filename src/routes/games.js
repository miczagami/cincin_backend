/**
 * Game Routes — Phase 3 update
 *
 * Changes from Phase 2:
 * - createGame now accepts optional cellarClubId for pre-tagging
 * - Game state endpoint broadcasts via WebSocket when available
 * - Added middleware to check for WebSocket availability
 */

const express = require("express");
const router = express.Router();
const gameService = require("../services/gameService");
const { decodeCursor } = require("../utils/historyCursor");
const cellarClubService = require("../services/cellarClubService");
const { reportError, errorLogText } = require("../monitoring");
const { endGame, announceEnded, broadcastToGame } = require("../config/socketServer");
const { requireAuth, requireAgeVerified } = require("../middleware/auth");
const {
  validate, createGameRules, joinGameRules, submitGuessRules,
  guestPlayerRules, offlineSyncRules, gameHistoryRules, openGamesRules,
} = require("../validators/game");

// ─── Public routes (no auth) ───

// GET /api/games/shared/:shareToken — view shared results (Section 4.10)
router.get("/shared/:shareToken", async (req, res, next) => {
  try {
    const results = await gameService.getResultsByShareToken(req.params.shareToken);
    res.json(results);
  } catch (err) { next(err); }
});

// ─── Authenticated routes ───
router.use(requireAuth, requireAgeVerified);

// POST /api/games — create a new game
// Phase 3: now accepts optional cellarClubId to pre-tag the game
router.post("/", createGameRules, validate, async (req, res, next) => {
  try {
    const game = await gameService.createGame(req.user.id, req.body);

    // Phase 3: If WebSocket server is available, broadcast lobby creation
    const io = req.app.get("io");
    if (io && game.multiplayerType !== "PASS_THE_PHONE") {
      // Room will be created when players connect via WebSocket
    }

    res.status(201).json(game);

    // A game listed for a club tells its members it has opened. The host isn't kept waiting while
    // a large club is told, and a member who can't be told costs them nothing: it is reported.
    if (game.visibility === "CLUB") {
      cellarClubService.announceOpenGame(game).catch((err) => {
        console.error(`[Games] Telling the club game ${game.id} opened failed: ${errorLogText(err)}`);
        reportError(err, { userId: req.user.id, tags: { notification: "club_game_open" } });
      });
    }
  } catch (err) { next(err); }
});

// GET /api/games/open — lobbies the player can find to join: public ones, and those listed for
// their clubs (?q= text, ?category= drink, ?clubId= one club's, ?limit= & ?offset= paging)
router.get("/open", openGamesRules, validate, async (req, res, next) => {
  try {
    // Express 5's req.query is read-only, so the validators' sanitizers don't reach it
    const { q, category, clubId, limit, offset } = req.query;
    res.json(await gameService.findOpenGames(req.user.id, {
      q: q?.trim() || undefined,
      category: category || undefined,
      clubId: clubId || undefined,
      limit: parseInt(limit) || 20,
      offset: parseInt(offset) || 0,
    }));
  } catch (err) { next(err); }
});

// POST /api/games/join — join via game code
router.post("/join", joinGameRules, validate, async (req, res, next) => {
  try {
    const game = await gameService.joinGame(req.user.id, req.body.gameCode);

    // Phase 3: Broadcast new player to lobby via WebSocket
    const io = req.app.get("io");
    if (io) {
      broadcastToGame(game.id, "game:player-joined", {
        userId: req.user.id,
        displayName: req.user.displayName || "Player",
      });
    }

    res.json(game);
  } catch (err) { next(err); }
});

// GET /api/games/history — game history (Pro only, Phase 2)
router.get("/history", gameHistoryRules, validate, async (req, res, next) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const offset = parseInt(req.query.offset) || 0;
    const statuses = req.query.status ? [].concat(req.query.status) : undefined;
    // A cursor (#56) goes on from a page's last game; offset is kept for older apps
    const before = req.query.before ? decodeCursor(req.query.before) : null;
    const history = await gameService.getGameHistory(req.user.id, { limit, offset, statuses, before });
    res.json(history);
  } catch (err) { next(err); }
});

// ─── Per-game routes ───

// GET /api/games/:gameId/state — get current game state (Phase 2)
router.get("/:gameId/state", async (req, res, next) => {
  try {
    const state = await gameService.getGameState(req.params.gameId, req.user.id);
    res.json(state);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/start — host starts the game
router.post("/:gameId/start", async (req, res, next) => {
  try {
    const game = await gameService.startGame(req.params.gameId, req.user.id);

    // Phase 3: Broadcast game start via WebSocket
    const io = req.app.get("io");
    if (io) {
      broadcastToGame(req.params.gameId, "game:started", {
        gameId: req.params.gameId,
        multiplayerType: game.multiplayerType,
        roundTimerSecs: game.roundTimerSecs,
        mode: game.mode,
        tasteMode: game.tasteMode,
      });
    }

    res.json(game);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/guests — add guest player (Phase 2)
router.post("/:gameId/guests", guestPlayerRules, validate, async (req, res, next) => {
  try {
    const guest = await gameService.addGuestPlayer(
      req.params.gameId, req.user.id, req.body.displayName
    );
    res.status(201).json(guest);
  } catch (err) { next(err); }
});

// DELETE /api/games/:gameId/guests/:guestId — remove guest player (Phase 2)
router.delete("/:gameId/guests/:guestId", async (req, res, next) => {
  try {
    const result = await gameService.removeGuestPlayer(
      req.params.gameId, req.user.id, req.params.guestId
    );
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/guess — submit a guess (supports guest players)
router.post("/:gameId/guess", submitGuessRules, validate, async (req, res, next) => {
  try {
    const result = await gameService.submitGuess(
      req.params.gameId,
      req.user.id,
      req.body.guessText,
      {
        isGuest: req.body.isGuest || false,
        guestPlayerId: req.body.guestPlayerId || null,
        flavourNodeId: req.body.flavourNodeId || null, // picked on the flavour wheel (Priority 14)
      }
    );
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/opt-out — opt out (supports guest players). The last player out ends
// the game, as over a socket: the opt-out is saved by then, so it is answered with the locked score
// even if the end fails, and the room is told the end failed instead. A game the sweep cancelled or
// expired meanwhile is not ended, and the opt-out, though saved, is refused as for an ended game (#53).
router.post("/:gameId/opt-out", async (req, res, next) => {
  try {
    // allOut is for ending the game here, and is not part of the answer
    const { allOut, ...result } = await gameService.optOut(
      req.params.gameId,
      req.user.id,
      {
        isGuest: req.body.isGuest || false,
        guestPlayerId: req.body.guestPlayerId || null,
      }
    );
    if (allOut) await endGame(req.params.gameId, "ALL_OPTED_OUT", { userId: req.user.id, refuseEndedOtherwise: true });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/advance — advance to next turn/round (host only). An advance that ends
// the game tells the room, as the host's End does.
router.post("/:gameId/advance", async (req, res, next) => {
  try {
    const { result, endedNow, reason, unread } = await gameService.advanceRound(req.params.gameId, req.user.id);
    if (endedNow) await announceEnded(req.params.gameId, reason, { userId: req.user.id, unread });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/auto-skip — auto-skip on timer expiry (Phase 2)
router.post("/:gameId/auto-skip", async (req, res, next) => {
  try {
    const result = await gameService.autoSkipTurn(
      req.params.gameId,
      req.user.id,
      {
        isGuest: req.body.isGuest || false,
        guestPlayerId: req.body.guestPlayerId || null,
        playerId: req.body.playerId || null,
      }
    );
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/games/:gameId/end — host manually ends the game
router.post("/:gameId/end", async (req, res, next) => {
  try {
    const { game, endedNow, unread } = await gameService.hostEndGame(req.params.gameId, req.user.id);

    if (endedNow) await announceEnded(req.params.gameId, "HOST_ENDED", { userId: req.user.id, unread });

    res.json(game);
  } catch (err) { next(err); }
});

// GET /api/games/:gameId/results — get game results
router.get("/:gameId/results", async (req, res, next) => {
  try {
    const results = await gameService.getResults(req.params.gameId, req.user.id);
    res.json(results);
  } catch (err) { next(err); }
});

// GET /api/games/:gameId/cache — get bottle cache data for offline (Phase 2)
router.get("/:gameId/cache", async (req, res, next) => {
  try {
    const game = await require("../config/database").game.findUnique({
      where: { id: req.params.gameId },
      select: { bottleId: true },
    });
    if (!game) return res.status(404).json({ error: "Game not found" });
    const cacheData = await gameService.getBottleCacheData(game.bottleId, req.user.id);
    res.json(cacheData);
  } catch (err) { next(err); }
});

// ─── Offline Sync (Phase 2) ───

// How a failed offline sync is answered, by its outcome (gameService.queueOfflineGame)
const OFFLINE_SYNC_FAILED_STATUS = { refused: 422, stillSyncing: 503, fault: 500 };

// POST /api/games/offline-sync — sync an offline game
router.post("/offline-sync", offlineSyncRules, validate, async (req, res, next) => {
  try {
    const { outcome, ...result } = await gameService.queueOfflineGame(req.user.id, req.body);
    // A game the rules refused (422) is refused again on every try; a fault (500) may not be, nor a
    // game another sync is still replaying (503), so the app tries that game again. Every refusal is
    // 422, even one whose own status was 404 (a guest not found): the app marks a game refused by it.
    if (result.status === "FAILED") return res.status(OFFLINE_SYNC_FAILED_STATUS[outcome]).json(result);
    res.status(202).json(result);
  } catch (err) { next(err); }
});

module.exports = router;
