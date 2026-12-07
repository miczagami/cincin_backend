const { body, query, validationResult } = require("express-validator");
const { GameStatus, GameVisibility, DrinkCategory, TasteMode } = require("@prisma/client");

// Priority 10: the taste levels a game can be played at (how much of the taxonomy it offers)
const TASTE_MODES = Object.values(TasteMode);
const { getSetting } = require("../services/settingsService");
const { decodeCursor } = require("../utils/historyCursor");

// The rounds and guess timer a game may be set up with (frontend#34, J1), as staff last set them
// (settingsService): read per request, so a change applies without a restart. A numeric string
// ("10") is taken as its number, as the database stores it.
const limits = () => ({
  MAX_ROUNDS: getSetting("gameMaxRounds"),
  MIN_TIMER: getSetting("gameMinTimerSecs"),
  MAX_TIMER: getSetting("gameMaxTimerSecs"),
});
const gameSetupRules = () => [
  body("roundTimerSecs")
    .optional()
    .isInt()
    .withMessage(() => `Guess timer must be ${limits().MIN_TIMER}–${limits().MAX_TIMER} seconds`)
    .bail()
    .custom((value) => {
      const { MIN_TIMER, MAX_TIMER } = limits();
      if (Number(value) < MIN_TIMER || Number(value) > MAX_TIMER) throw new Error(`Guess timer must be ${MIN_TIMER}–${MAX_TIMER} seconds`);
      return true;
    })
    .toInt(),
  body("maxRounds")
    .optional()
    .isInt()
    .withMessage(() => `Max rounds must be 1–${limits().MAX_ROUNDS}`)
    .bail()
    .custom((value) => {
      const { MAX_ROUNDS } = limits();
      if (Number(value) < 1 || Number(value) > MAX_ROUNDS) throw new Error(`Max rounds must be 1–${MAX_ROUNDS}`);
      return true;
    })
    .toInt(),
];

// A game played offline was played with the settings the app had then (an older app's 30 s guess
// timer, 30 or 50 rounds): it is held to the range when it syncs, not refused and lost
const within = (min, max) => (value) => Math.min(max(), Math.max(min(), value));
const playedGameSetupRules = () => [
  body("roundTimerSecs")
    .optional()
    .isInt()
    .withMessage("Guess timer must be a whole number of seconds")
    .toInt()
    .customSanitizer(within(() => limits().MIN_TIMER, () => limits().MAX_TIMER)),
  body("maxRounds")
    .optional()
    .isInt()
    .withMessage("Max rounds must be a whole number")
    .toInt()
    .customSanitizer(within(() => 1, () => limits().MAX_ROUNDS)),
];

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: "Validation failed",
      details: errors.array().map(e => ({ field: e.path, message: e.msg })),
    });
  }
  next();
}

const createGameRules = [
  body("bottleId")
    .notEmpty().withMessage("Bottle ID required"),
  body("multiplayerType")
    .optional()
    .isIn(["PASS_THE_PHONE", "MULTI_DEVICE", "REMOTE"])
    .withMessage("Invalid multiplayer type"),
  body("mode")
    .optional()
    .isIn(["COMPETITIVE", "PARALLEL"])
    .withMessage("Mode must be COMPETITIVE or PARALLEL"),
  ...gameSetupRules(),
  body("optOutTiming")
    .optional()
    .isIn(["ANY_MOMENT", "START_OF_ROUND", "AFTER_RESULTS"])
    .withMessage("Invalid opt-out timing"),
  body("scoreboardVisible")
    .optional()
    .isBoolean(),
  body("tasteMode")
    .optional()
    .isString()
    .toUpperCase()
    .isIn(TASTE_MODES)
    .withMessage(`Taste level must be one of ${TASTE_MODES.join(", ")}`),
  body("cellarClubId")
    .optional()
    .isString(),
  // Who can find the lobby in GET /games/open. Pass-the-phone is played on the host's phone, so
  // there is no lobby for anyone else to join; a game listed for a club names the club.
  body("visibility")
    .optional()
    .isIn(Object.values(GameVisibility))
    .withMessage(`Visibility must be one of ${Object.values(GameVisibility).join(", ")}`)
    .bail()
    .custom((value, { req }) => {
      const listed = value !== "PRIVATE";
      if (listed && (req.body.multiplayerType ?? "PASS_THE_PHONE") === "PASS_THE_PHONE") {
        throw new Error("Only multi-device and remote games can be listed for others to join");
      }
      return true;
    }),
  body("cellarClubId")
    .if(body("visibility").equals("CLUB"))
    .notEmpty()
    .withMessage("Choose the club to list the game for"),
  // Phase 2: Guest player names for pass-the-phone
  body("guestPlayerNames")
    .optional()
    .isArray({ max: 20 })
    .withMessage("Maximum 20 guest players"),
  body("guestPlayerNames.*")
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 })
    .withMessage("Player names must be 1–50 characters"),
];

const joinGameRules = [
  body("gameCode")
    .trim()
    .isLength({ min: 6, max: 6 })
    .withMessage("Game code must be exactly 6 characters")
    .isAlphanumeric()
    .withMessage("Game code must be alphanumeric"),
];

const submitGuessRules = [
  body("guessText")
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage("Guess must be 1–200 characters"),
  // Phase 2: Guest player support
  body("isGuest")
    .optional()
    .isBoolean(),
  body("guestPlayerId")
    .optional()
    .isString(),
  // Priority 14: the flavour wheel node the guess was picked from (one that isn't the bottle's is ignored)
  body("flavourNodeId")
    .optional({ values: "null" })
    .isString()
    .isLength({ min: 1, max: 64 })
    .withMessage("flavourNodeId must be a node id"),
];

// Phase 2: Guest player management
const guestPlayerRules = [
  body("displayName")
    .trim()
    .isLength({ min: 1, max: 50 })
    .withMessage("Display name must be 1–50 characters"),
];

// Phase 2: Offline sync payload validation
const offlineSyncRules = [
  body("bottleId")
    .notEmpty().withMessage("Bottle ID required"),
  // The ID the app gave the game, which finds it when it is sent again (#32): text, so no two
  // games' IDs read the same
  body("localId")
    .optional()
    .isString()
    .withMessage("Local ID must be text of 1–100 characters")
    .isLength({ min: 1, max: 100 })
    .withMessage("Local ID must be text of 1–100 characters"),
  body("mode")
    .optional()
    .isIn(["COMPETITIVE", "PARALLEL"]),
  // A game played offline keeps the taste level it was played at; one this server doesn't know (a
  // newer app's) is played back at Casual rather than refused and lost
  body("tasteMode")
    .optional({ values: "null" })
    .customSanitizer((value) => (TASTE_MODES.includes(String(value).toUpperCase()) ? String(value).toUpperCase() : "CASUAL")),
  ...playedGameSetupRules(),
  body("guestPlayerNames")
    .optional()
    .isArray(),
  body("rounds")
    .isArray({ min: 1 })
    .withMessage("At least one round of data required"),
  body("rounds.*.guesses")
    .isArray()
    .withMessage("Each round must have guesses"),
  // A turn is a guess, or the player opting out in its place ({ optOut: true }), which has none
  body("rounds.*.guesses.*.guessText")
    .if((_, { req, path }) => playedTurn(req, path)?.optOut !== true)
    .trim()
    .isLength({ min: 1, max: 200 }),
  // Priority 14: a turn guessed on the flavour wheel names its node
  body("rounds.*.guesses.*.flavourNodeId")
    .optional({ values: "null" })
    .isString()
    .isLength({ min: 1, max: 64 }),
];

// The turn of an offline game a field is in: "rounds[1].guesses[0].guessText" is in the second
// round's first turn
function playedTurn(req, path) {
  const [, round, turn] = path.match(/^rounds\[(\d+)\]\.guesses\[(\d+)\]/) || [];
  return req.body.rounds?.[round]?.guesses?.[turn];
}

// GET /games/history: optional filter to games in one status. An empty ?status= is no filter, as
// before the filter existed; a repeated one is refused.
// GET /games/history: one or more statuses (status=COMPLETED&status=EXPIRED), and a page's last
// game's cursor to go on from (#56)
const gameHistoryRules = [
  query("status")
    .optional({ values: "falsy" })
    .custom((value) => [].concat(value).every((status) => Object.values(GameStatus).includes(status)))
    .withMessage(`Status must be one of ${Object.values(GameStatus).join(", ")}`),
  query("before")
    .optional()
    .custom((value) => decodeCursor(value) !== null)
    .withMessage("before must be a cursor from an earlier page"),
];

// GET /games/open: the lobbies a player can find, a page at a time. The route reads limit and
// offset itself: Express 5's req.query is read-only, so a sanitizer here wouldn't reach it.
const openGamesRules = [
  query("q")
    .optional()
    .isString()
    .withMessage("Give at most one search text")
    .trim()
    .isLength({ max: 100 })
    .withMessage("Search text must be at most 100 characters"),
  query("category")
    .optional({ values: "falsy" })
    .not().isArray()
    .withMessage("Give at most one category")
    .isIn(Object.values(DrinkCategory))
    .withMessage(`Category must be one of ${Object.values(DrinkCategory).join(", ")}`),
  query("clubId")
    .optional({ values: "falsy" })
    .isString()
    .withMessage("Give at most one club"),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage("Limit must be 1–50"),
  query("offset")
    .optional()
    .isInt({ min: 0 })
    .withMessage("Offset must be 0 or more"),
];

module.exports = {
  validate,
  createGameRules,
  joinGameRules,
  submitGuessRules,
  guestPlayerRules,
  offlineSyncRules,
  gameHistoryRules,
  openGamesRules,
};
