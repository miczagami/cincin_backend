/**
 * App settings staff change at runtime, from the admin dashboard, without a deploy.
 *
 * Each setting has a default in src/config (some read from the environment), a type and bounds.
 * A changed value is stored in app_settings; a key with no row uses its default. Reads are
 * synchronous, from a snapshot of the table each API instance keeps: loaded at startup, reloaded
 * every RELOAD_MS, and updated at once on the instance that makes a change. So another instance
 * picks a change up within RELOAD_MS.
 *
 * Before the snapshot first loads (and in unit tests, which have no database) every setting reads
 * as its default.
 */
const prisma = require("../config/database");
const config = require("../config");
const { AppError } = require("../utils/helpers");

const RELOAD_MS = 30 * 1000;

/**
 * Every setting staff may change. `group` and `label` lay out the dashboard; `appReads` says
 * whether the player app reads the value (GET /api/app-config) or still has its own copy, so the
 * dashboard can say that a change only reaches the API's checks. `confirm` marks the settings a
 * wrong value would hurt, which the dashboard asks about twice.
 */
const DEFINITIONS = {
  // ─── Free tier ───
  freeMonthlyScans: {
    group: "Free tier", label: "Bottle scans per month", type: "int", min: 0, max: 100,
    default: () => config.freeTier.monthlyScans,
    description: "How many bottles a Free player can scan each calendar month.",
  },
  freeMaxCellarClubs: {
    group: "Free tier", label: "Cellar Clubs a Free player can be in", type: "int", min: 1, max: 20,
    default: () => config.freeTier.maxCellarClubs,
    description: "Joining one more is refused. A Pro subscription that ends leaves the player in this many (the longest-standing).",
  },
  freeRoundTimerSecs: {
    group: "Free tier", label: "Guess timer for Free hosts (seconds)", type: "int", min: 10, max: 600,
    default: () => config.freeTier.roundTimerSecs,
    description: "A game a Free player hosts always uses this guess timer.",
  },

  // ─── Game rules ───
  gameMaxRounds: {
    group: "Game rules", label: "Most rounds a game can have", type: "int", min: 1, max: 100,
    default: () => config.game.maxRounds,
    description: "A host can choose from 1 up to this many rounds.",
  },
  gameMinTimerSecs: {
    group: "Game rules", label: "Shortest guess timer (seconds)", type: "int", min: 10, max: 600,
    default: () => config.game.minTimerSecs,
    description: "Must not be more than the longest guess timer.",
  },
  gameMaxTimerSecs: {
    group: "Game rules", label: "Longest guess timer (seconds)", type: "int", min: 10, max: 600,
    default: () => config.game.maxTimerSecs,
    description: "Must not be less than the shortest guess timer.",
  },
  lobbyTimeoutMinutes: {
    group: "Game rules", label: "Lobby expires after (minutes)", type: "int", min: 1, max: 120,
    default: () => config.game.lobbyTimeoutMinutes,
    description: "For lobbies opened from now on: a lobby nobody starts in this time expires.",
  },
  sponsoredBonusPoints: {
    group: "Game rules", label: "Sponsored bottle bonus (points)", type: "int", min: 0, max: 100,
    default: () => config.game.sponsoredBonusPoints,
    description: "The flat bonus, once per player per sponsored bottle, on their first completed game with it. Always a flat bonus, never a multiplier or a time-limited offer (frontend#34).",
  },

  // ─── Feature flags ───
  consentRequired: {
    group: "Feature flags", label: "Require Terms and Privacy acceptance", type: "bool",
    default: () => config.consent.required,
    confirm: true,
    description: "While on, a player who hasn't accepted the current Terms and Privacy Policy is stopped (409 consent_required) until they do. Only turn it on once the app version that shows the acceptance step is live (frontend#73): otherwise every player is locked out.",
  },
  maintenanceMode: {
    group: "Feature flags", label: "Maintenance mode", type: "bool", default: () => false,
    confirm: true,
    description: "While on, the API answers players 503 with the maintenance message, except signing in and out and this dashboard. Games already running over the live connection carry on.",
  },
  maintenanceMessage: {
    group: "Feature flags", label: "Maintenance message", type: "string", maxLength: 280,
    default: () => "CinCin is down for maintenance. Please try again shortly.",
    description: "What players are told while maintenance mode is on.",
  },
};

// Pairs of settings that must stay in order: [lower, higher]
const ORDERED = [["gameMinTimerSecs", "gameMaxTimerSecs"]];

// Settings the player app reads (GET /api/app-config, no sign-in): never anything only staff should see
const PUBLIC_KEYS = [
  "freeMonthlyScans", "freeMaxCellarClubs", "freeRoundTimerSecs",
  "gameMaxRounds", "gameMinTimerSecs", "gameMaxTimerSecs", "lobbyTimeoutMinutes", "sponsoredBonusPoints",
  "maintenanceMode", "maintenanceMessage",
];

let stored = new Map(); // key → value, as last read from app_settings
let reloadTimer = null;

/** A setting's current value: as staff last set it, or its default. Unknown keys throw. */
function getSetting(key) {
  const definition = DEFINITIONS[key];
  if (!definition) throw new Error(`Unknown setting ${key}`);
  return stored.has(key) ? stored.get(key) : definition.default();
}

/** Read app_settings into the snapshot. Rows for settings that no longer exist are ignored. */
async function reloadSettings() {
  const rows = await prisma.appSetting.findMany();
  const next = new Map();
  for (const { key, value } of rows) {
    if (DEFINITIONS[key] && isValidType(DEFINITIONS[key], value)) next.set(key, value);
  }
  stored = next;
}

/**
 * Load the snapshot, and keep reloading it every RELOAD_MS. A failed load keeps the last snapshot
 * (the defaults at startup) and is logged: the API must not stop serving for want of it.
 */
async function startSettings() {
  try {
    await reloadSettings();
  } catch (err) {
    console.error(`[Settings] Couldn't load app settings; using the last known (or defaults): ${err.message}`);
  }
  if (!reloadTimer) {
    reloadTimer = setInterval(() => {
      reloadSettings().catch((err) => console.error(`[Settings] Reload failed: ${err.message}`));
    }, RELOAD_MS);
    reloadTimer.unref();
  }
}

function stopSettings() {
  clearInterval(reloadTimer);
  reloadTimer = null;
}

function isValidType(definition, value) {
  switch (definition.type) {
    case "int": return Number.isInteger(value);
    case "bool": return typeof value === "boolean";
    case "string": return typeof value === "string";
    default: return false;
  }
}

/** Why `value` can't be `key`'s value, or null when it can. */
function invalidReason(key, value) {
  const definition = DEFINITIONS[key];
  if (!isValidType(definition, value)) {
    return { int: "must be a whole number", bool: "must be true or false", string: "must be text" }[definition.type];
  }
  if (definition.type === "int" && (value < definition.min || value > definition.max)) {
    return `must be ${definition.min}–${definition.max}`;
  }
  if (definition.type === "string" && (!value.trim() || value.length > definition.maxLength)) {
    return `must be 1–${definition.maxLength} characters`;
  }
  for (const [lower, higher] of ORDERED) {
    if (key === lower && value > getSetting(higher)) return `must not be more than ${DEFINITIONS[higher].label.toLowerCase()} (${getSetting(higher)})`;
    if (key === higher && value < getSetting(lower)) return `must not be less than ${DEFINITIONS[lower].label.toLowerCase()} (${getSetting(lower)})`;
  }
  return null;
}

/**
 * Change a setting. `audit(previous, value)`, when given, returns one more write (a Prisma query
 * not yet run, such as its audit entry) made in the same transaction, so the change is never
 * made without it. Throws 404 for an unknown key, 400 for a value it can't take.
 * Resolves to { previous, value }.
 */
async function updateSetting(key, value, { actorId = null, audit } = {}) {
  if (!DEFINITIONS[key]) throw new AppError(`There is no setting ${key}.`, 404);
  const reason = invalidReason(key, value);
  if (reason) throw new AppError(`${DEFINITIONS[key].label} ${reason}.`, 400);

  const previous = getSetting(key);
  const write = prisma.appSetting.upsert({
    where: { key },
    create: { key, value, updatedById: actorId },
    update: { value, updatedById: actorId },
  });
  await prisma.$transaction(audit ? [write, audit(previous, value)] : [write]);
  stored.set(key, value);
  return { previous, value };
}

/**
 * Put a setting back to its default (its row is removed). `audit` as for updateSetting.
 * Resolves to { previous, value }.
 */
async function resetSetting(key, { audit } = {}) {
  if (!DEFINITIONS[key]) throw new AppError(`There is no setting ${key}.`, 404);
  const fallback = DEFINITIONS[key].default();
  const reason = invalidReason(key, fallback);
  if (reason) throw new AppError(`Its default (${fallback}) ${reason}: change that setting first.`, 400);

  const previous = getSetting(key);
  const write = prisma.appSetting.deleteMany({ where: { key } });
  await prisma.$transaction(audit ? [write, audit(previous, fallback)] : [write]);
  stored.delete(key);
  return { previous, value: fallback };
}

/** Every setting as the dashboard shows it: its definition, current value and default. */
function listSettings() {
  return Object.entries(DEFINITIONS).map(([key, d]) => ({
    key,
    group: d.group,
    label: d.label,
    description: d.description,
    type: d.type,
    ...(d.type === "int" ? { min: d.min, max: d.max } : {}),
    ...(d.type === "string" ? { maxLength: d.maxLength } : {}),
    confirm: Boolean(d.confirm),
    value: getSetting(key),
    default: d.default(),
    changed: stored.has(key),
  }));
}

/** The settings the player app may read, without signing in. */
function publicSettings() {
  return Object.fromEntries(PUBLIC_KEYS.map((key) => [key, getSetting(key)]));
}

module.exports = {
  DEFINITIONS,
  getSetting,
  reloadSettings,
  startSettings,
  stopSettings,
  updateSetting,
  resetSetting,
  listSettings,
  publicSettings,
  invalidReason,
};
