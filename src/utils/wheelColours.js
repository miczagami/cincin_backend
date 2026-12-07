/**
 * Cluster colours for the flavour wheel (Priority 14).
 *
 * A cluster's colour is, in order: the colour stored on its node (FlavourNode.colour), the starter
 * colour for its name below, or one from FALLBACK_PALETTE picked by a hash of its id (so the same
 * node always gets the same colour). Descriptors take a lighter tint of their cluster's colour,
 * worked out in the app; origin groups have no colour of their own.
 *
 * The starter colours come from the marketing poster and can be tuned. Each is listed under the
 * poster's cluster name and the names today's tree (and the per-drink trees that replace it) may
 * give the same group. Names are compared lowercased, with anything but letters and digits dropped.
 */

const STARTER_COLOURS = [
  { colour: "#D93A3A", names: ["Red fruit", "Red fruits", "cherry", "red berry", "red berries"] },
  { colour: "#8A1C3A", names: ["Black fruit", "Black fruits", "dark fruit", "plum", "black berry", "black berries"] },
  { colour: "#EE8547", names: ["Tropical fruit", "Tropical fruits", "tropical"] },
  { colour: "#F0A865", names: ["Tree / stone / green fruit", "Tree fruit", "Stone fruit", "Green fruit", "orchard fruit", "peach"] },
  { colour: "#8CC63F", names: ["Citrus", "Citrus fruit"] },
  { colour: "#8C84C2", names: ["Floral", "Flowers"] },
  { colour: "#DB8AB0", names: ["Dried fruit", "Dried fruits", "cooked fruit"] },
  { colour: "#B9A6DB", names: ["Noble rot", "Botrytis"] },
  { colour: "#2AA79E", names: ["Spice / herbal", "Spice", "Herbal", "herb", "herbal & green"] },
  { colour: "#4C9E5E", names: ["Vegetable / herbaceous", "Vegetable", "Herbaceous", "Vegetal", "green"] },
  { colour: "#C6D44A", names: ["Microbial / yeast / lees", "Microbial", "Yeast", "Lees", "autolysis"] },
  { colour: "#95A84A", names: ["Earth / mineral", "Earth", "Earthy", "Mineral"] },
  { colour: "#C99B4A", names: ["Oak", "oak & wood", "wood"] },
  { colour: "#B7793A", names: ["Ageing / bottle age", "Ageing", "Aging", "Bottle age", "maturity"] },
];

/** One colour for each fault cluster, in its order under a faults origin group. */
const FAULT_COLOURS = ["#8B2A3B", "#A85C4A", "#8E6148", "#B48CCB", "#D888B2"];

/** Colours for a cluster with none stored and no starter colour: picked by a hash of its id. */
const FALLBACK_PALETTE = [
  "#C2554D", "#B5835A", "#9C9A4B", "#5E9A6E", "#3F8F8F", "#4C7FA8",
  "#6F6FB0", "#9563A6", "#B05A86", "#A87A45", "#7C8F3E", "#5A8CA0",
];

const keyOf = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const STARTER_BY_NAME = new Map();
for (const { colour, names } of STARTER_COLOURS) {
  for (const name of names) {
    const key = keyOf(name);
    if (key && !STARTER_BY_NAME.has(key)) STARTER_BY_NAME.set(key, colour);
  }
}

const HEX = /^#[0-9a-f]{6}$/i;

/** The starter colour for a cluster called `name`, or null. */
function starterColour(name) {
  return STARTER_BY_NAME.get(keyOf(name)) || null;
}

/** FNV-1a: a small, stable string hash (the same id gives the same colour on every server). */
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function fallbackColour(id) {
  return FALLBACK_PALETTE[hash(String(id)) % FALLBACK_PALETTE.length];
}

/** Whether an origin group holds faults, whose clusters take FAULT_COLOURS in turn. */
function isFaultGroup(name) {
  return /fault/i.test(String(name || ""));
}

/**
 * The colour of a cluster: its stored colour, a fault colour (the `index`th cluster of a faults
 * group), its starter colour, or the fallback for its id.
 */
function clusterColour({ id, name, colour }, { inFaultGroup = false, index = 0 } = {}) {
  if (colour && HEX.test(colour)) return colour.toUpperCase();
  if (inFaultGroup) return FAULT_COLOURS[index % FAULT_COLOURS.length];
  return starterColour(name) || fallbackColour(id);
}

module.exports = {
  STARTER_COLOURS,
  FAULT_COLOURS,
  FALLBACK_PALETTE,
  starterColour,
  fallbackColour,
  isFaultGroup,
  clusterColour,
};
