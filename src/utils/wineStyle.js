/**
 * A wine's style, for the Cellar's Reds / Whites / Rosé / Fizz filters (cincin_backend#97).
 *
 * Bottles store no colour: a wine is WINE plus a subcategory and varietal such as "Shiraz". So the
 * style is worked out from those, falling back to the bottle's name when neither says. Nothing is
 * stored, so a better rule here applies to every bottle at once, with no backfill.
 *
 * Checked in this order, so the more particular style wins: a Sparkling Shiraz is SPARKLING, a
 * Grenache Rosé is ROSE, a word for the colour beats a grape (Rioja Blanco is WHITE), and among
 * grapes red comes first (a Shiraz Viognier, a red with a little white in it, is RED).
 */

const STYLES = ["RED", "WHITE", "ROSE", "SPARKLING", "FORTIFIED"];

// Whole words or phrases, matched on lower-case text without accents
const WORDS = {
  SPARKLING: [
    "sparkling", "champagne", "prosecco", "cava", "cremant", "pet nat", "pet-nat", "petillant",
    "spumante", "franciacorta", "methode traditionnelle", "methode champenoise", "blanc de blancs",
    "blanc de noirs", "sekt", "lambrusco",
  ],
  FORTIFIED: [
    "fortified", "port", "tawny", "sherry", "apera", "fino", "manzanilla", "oloroso", "amontillado",
    "madeira", "marsala", "topaque", "vintage port",
  ],
  ROSE: ["rose", "rosado", "rosato", "blush"],
  // The colour said outright
  RED_WORD: ["red", "rouge", "rosso", "tinto", "claret"],
  WHITE_WORD: ["white", "blanc", "bianco", "blanco", "weiss"],
  // Grapes, blends and regions
  RED: [
    "gsm", "shiraz", "syrah", "cabernet", "merlot", "pinot noir", "pinot nero", "spatburgunder", "grenache",
    "garnacha", "mourvedre", "mataro", "monastrell", "tempranillo", "sangiovese", "nebbiolo",
    "barbera", "dolcetto", "malbec", "zinfandel", "primitivo", "carmenere", "petit verdot", "gamay",
    "durif", "petite sirah", "touriga", "montepulciano", "nero d'avola", "aglianico", "saperavi",
    "lagrein", "corvina", "cinsault", "carignan", "pinotage", "chianti", "barolo", "barbaresco",
    "beaujolais", "valpolicella", "amarone", "rioja", "ribera del duero", "chateauneuf",
  ],
  WHITE: [
    "chardonnay", "sauvignon blanc", "sauvignon", "riesling", "pinot gris", "pinot grigio",
    "pinot blanc", "semillon", "viognier", "chenin", "gewurztraminer", "gruner veltliner", "gruner",
    "verdelho", "vermentino", "fiano", "marsanne", "roussanne", "albarino", "moscato", "muscat",
    "arneis", "savagnin", "torrontes", "trebbiano", "garganega", "soave", "chablis", "sancerre",
    "vouvray", "assyrtiko", "verdejo", "gavi", "furmint", "colombard", "muller-thurgau",
  ],
};

const ORDER = ["SPARKLING", "FORTIFIED", "ROSE", "RED_WORD", "WHITE_WORD", "RED", "WHITE"];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PATTERNS = Object.fromEntries(Object.entries(WORDS).map(([style, words]) => [
  style,
  // A word starts and ends at a letter boundary, so "port" doesn't match "Portugal" nor "red" "Fred"
  new RegExp(`(?:^|[^a-z])(?:${words.map(escape).join("|")})(?=$|[^a-z])`),
]));

/** Lower case, accents taken off ("Rosé" → "rose", "Grüner" → "gruner"). */
function plain(text) {
  return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function styleOfText(text) {
  const words = plain(text);
  if (!words.trim()) return null;
  const found = ORDER.find((tier) => PATTERNS[tier].test(words));
  return found ? found.replace("_WORD", "") : null;
}

/**
 * The style of a bottle: RED, WHITE, ROSE, SPARKLING or FORTIFIED for a wine whose style can be told,
 * else null (and always null for a drink that isn't wine).
 *
 * @param {{ category?: string, subcategory?: string|null, varietal?: string|null, name?: string|null }} bottle
 */
function wineStyle({ category, subcategory, varietal, name } = {}) {
  if (category !== "WINE") return null;
  return styleOfText([subcategory, varietal].filter(Boolean).join(" · ")) ?? styleOfText(name);
}

module.exports = { wineStyle, STYLES, plain };
