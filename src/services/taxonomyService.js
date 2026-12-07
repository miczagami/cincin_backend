/**
 * Flavour wheel taxonomy (Priority 14).
 *
 * Builds the tree the app's flavour wheel draws, for one drink:
 *
 *   drink  →  origin groups  →  clusters  →  descriptors
 *
 * from the FlavourNode table. It is taxonomy only: no bottle and no tasting note is ever read here,
 * so the wheel can't give an answer away.
 *
 * Two shapes of taxonomy are understood:
 *  - The per-drink trees with a `level` (ORIGIN | CLUSTER | DESCRIPTOR) and a `minMode`
 *    (CASUAL | ENTHUSIAST | EXPERT) on each node (Priority 10).
 *  - The tree from before it, with no levels (the adapter below): each top-level node is an origin
 *    group, a node under it with children of its own (or marked generic) is a cluster, and their
 *    children are descriptors. Descriptors sitting directly under an origin group are gathered into
 *    one cluster that takes the origin group's own id and name, and the origin group is then drawn
 *    with an id of its own ("origin:<id>"), which can't be guessed.
 *
 * Which columns the table has is read from the Prisma client's schema, so this works before and after
 * those columns are added.
 */

const crypto = require("crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/database");
const { clusterColour, isFaultGroup } = require("../utils/wheelColours");

/** Modes from the fewest nodes to the most: a mode sees every node whose minMode is at or below it. */
const MODES = ["CASUAL", "ENTHUSIAST", "EXPERT"];
/** The drinks the wheel endpoint answers for. One the database doesn't have yet gets an empty tree. */
const WHEEL_DRINKS = ["WINE", "BEER", "SPIRITS", "SAKE", "OTHER"];

const DRINK_NAMES = { WINE: "Wine", BEER: "Beer", SPIRITS: "Spirits", SAKE: "Sake", OTHER: "Other" };

const LEVEL = { DRINK: "DRINK", ORIGIN: "ORIGIN", CLUSTER: "CLUSTER", DESCRIPTOR: "DESCRIPTOR" };

/** Origin groups drawn in place of a real node (the adapter) have ids that start with this. */
const ORIGIN_PREFIX = "origin:";
const DRINK_PREFIX = "drink:";
const MAX_NODE_ID_LENGTH = 64;

// ─── What the schema has ───

function modelOf(name) {
  return Prisma.dmmf?.datamodel?.models?.find((m) => m.name === name) || null;
}

function fieldsOf(name) {
  return new Map((modelOf(name)?.fields || []).map((f) => [f.name, f]));
}

function enumValues(name) {
  const found = Prisma.dmmf?.datamodel?.enums?.find((e) => e.name === name);
  return new Set((found?.values || []).map((v) => v.name));
}

function readSchema() {
  const node = fieldsOf("FlavourNode");
  return {
    levels: node.has("level"),
    minMode: node.has("minMode"),
    minModeNullable: node.has("minMode") && !node.get("minMode").isRequired,
    sortOrder: node.has("sortOrder"),
    colour: node.has("colour"),
    updatedAt: node.has("updatedAt"),
    guessNode: fieldsOf("Guess").has("flavourNodeId"),
    guestGuessNode: fieldsOf("GuestGuess").has("flavourNodeId"),
    drinks: enumValues("DrinkCategory"),
  };
}

// Read once; tests may change it to stand in for a schema with or without a column
const schema = readSchema();

// ─── Reading the nodes ───

/** The modes a game played in `mode` sees: it and every mode below it. No mode: all of them. */
function modesUpTo(mode) {
  const at = MODES.indexOf(mode);
  return at < 0 ? MODES : MODES.slice(0, at + 1);
}

function nodeWhere(drink, mode) {
  const where = { approved: true, drinkTypes: { has: drink } };
  if (schema.minMode && mode && MODES.includes(mode)) {
    const inMode = { minMode: { in: modesUpTo(mode) } };
    // A node with no minMode is in every mode
    Object.assign(where, schema.minModeNullable ? { OR: [inMode, { minMode: null }] } : inMode);
  }
  return where;
}

function nodeSelect() {
  const select = { id: true, name: true, parentId: true, isGeneric: true };
  if (schema.levels) select.level = true;
  if (schema.sortOrder) select.sortOrder = true;
  if (schema.colour) select.colour = true;
  return select;
}

/** The approved nodes of `drink`'s taxonomy that `mode` sees. None for a drink the database lacks. */
async function readNodes(drink, mode) {
  if (!schema.drinks.has(drink)) return [];
  return prisma.flavourNode.findMany({ where: nodeWhere(drink, mode), select: nodeSelect() });
}

// ─── Building the tree ───

/** Siblings in their set order (sortOrder), then by name, then by id, so the order never wobbles. */
function bySortOrder(a, b) {
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
    || String(a.name).localeCompare(String(b.name), "en", { sensitivity: "base" })
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function childrenByParent(nodes) {
  const byParent = new Map();
  for (const node of nodes) {
    const list = byParent.get(node.parentId ?? null) || [];
    list.push(node);
    byParent.set(node.parentId ?? null, list);
  }
  for (const list of byParent.values()) list.sort(bySortOrder);
  return byParent;
}

const descriptorOf = (node) => ({ id: node.id, name: node.name, level: LEVEL.DESCRIPTOR, colour: null, children: [] });

/** Every node under `id`, depth first, in order: an old tree's deeper notes become its descriptors. */
function descendants(byParent, id) {
  const out = [];
  for (const child of byParent.get(id) || []) {
    out.push(child, ...descendants(byParent, child.id));
  }
  return out;
}

/** Origin groups from a tree with levels (Priority 10). */
function originsWithLevels(nodes, byParent) {
  return nodes
    .filter((n) => n.level === LEVEL.ORIGIN)
    .sort(bySortOrder)
    .map((origin) => ({
      origin,
      clusters: (byParent.get(origin.id) || [])
        .filter((n) => n.level === LEVEL.CLUSTER)
        .map((cluster) => ({
          cluster,
          descriptors: (byParent.get(cluster.id) || []).filter((n) => n.level === LEVEL.DESCRIPTOR),
        })),
    }));
}

/** Origin groups from the tree from before levels (the adapter). */
function originsFromOldTree(byParent) {
  return (byParent.get(null) || []).map((root) => {
    const children = byParent.get(root.id) || [];
    const isCluster = (n) => n.isGeneric || (byParent.get(n.id) || []).length > 0;
    const clusters = children.filter(isCluster).map((cluster) => ({
      cluster,
      descriptors: descendants(byParent, cluster.id),
    }));
    const loose = children.filter((n) => !isCluster(n));
    // Notes directly under the origin group (or an origin group with none) are a cluster of its own
    if (loose.length > 0 || children.length === 0) {
      clusters.push({ cluster: root, descriptors: loose });
      clusters.sort((a, b) => bySortOrder(a.cluster, b.cluster));
    }
    return { origin: { ...root, id: `${ORIGIN_PREFIX}${root.id}` }, clusters };
  });
}

/**
 * The wheel tree for `drink` from its `nodes` (as readNodes gives them): { id, name, level, colour,
 * children } at every level. Pure, so it can be tested without a database.
 */
function buildWheelTree(nodes, drink, { levels = schema.levels } = {}) {
  const byParent = childrenByParent(nodes);
  const groups = levels ? originsWithLevels(nodes, byParent) : originsFromOldTree(byParent);

  const children = groups
    .filter(({ clusters }) => clusters.length > 0)
    .map(({ origin, clusters }) => {
      const inFaultGroup = isFaultGroup(origin.name);
      return {
        id: origin.id,
        name: origin.name,
        level: LEVEL.ORIGIN,
        colour: null,
        children: clusters.map(({ cluster, descriptors }, index) => ({
          id: cluster.id,
          name: cluster.name,
          level: LEVEL.CLUSTER,
          colour: clusterColour(cluster, { inFaultGroup, index }),
          children: descriptors.map(descriptorOf),
        })),
      };
    });

  return { id: `${DRINK_PREFIX}${drink}`, name: DRINK_NAMES[drink] || drink, level: LEVEL.DRINK, colour: null, children };
}

/** The wheel tree for `drink`, with only the nodes `mode` sees (no mode: every node). */
async function getWheelTree(drink, mode = null) {
  return buildWheelTree(await readNodes(drink, mode), drink);
}

// ─── Caching ───

/**
 * The ETag of the wheel for `drink` and `mode`: it changes whenever any node of the taxonomy is
 * added, changed or removed (its newest updatedAt and its count).
 */
async function wheelETag(drink, mode = null) {
  const stats = await prisma.flavourNode.aggregate({
    _count: { _all: true },
    ...(schema.updatedAt ? { _max: { updatedAt: true } } : {}),
  });
  const updated = stats._max?.updatedAt ? new Date(stats._max.updatedAt).getTime() : 0;
  const key = ["wheel-v1", drink, mode || "ALL", updated, stats._count?._all ?? 0].join("|");
  return `W/"${crypto.createHash("sha1").update(key).digest("hex").slice(0, 20)}"`;
}

// ─── Finding nodes in a tree ───

/** Every cluster and descriptor of `tree` by id, each with its cluster, and by lowercased name. */
function indexTree(tree) {
  const byId = new Map();
  const byName = new Map();
  for (const origin of tree.children || []) {
    for (const cluster of origin.children || []) {
      byId.set(cluster.id, { node: cluster, cluster });
      for (const descriptor of cluster.children || []) {
        byId.set(descriptor.id, { node: descriptor, cluster });
      }
    }
  }
  // A name that is both a descriptor and a cluster names the descriptor: the more specific note
  for (const { node } of byId.values()) {
    const key = node.name.trim().toLowerCase();
    const held = byName.get(key);
    if (!held || (held.level === LEVEL.CLUSTER && node.level === LEVEL.DESCRIPTOR)) byName.set(key, node);
  }
  return { byId, byName };
}

/** Whether `id` could be a node a player picked on the wheel (not an origin group or the drink). */
function isPickableId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_NODE_ID_LENGTH
    && !id.startsWith(ORIGIN_PREFIX) && !id.startsWith(DRINK_PREFIX);
}

/**
 * The node a wheel guess picked, if `flavourNodeId` is a cluster or descriptor of `drink`'s wheel:
 * { id, name, level, ids, names }, where `ids` and `names` (lowercased) are the node's and, for a
 * cluster, those of its descriptors. Null for anything else, which the guess is then judged without.
 */
async function resolveWheelNode(flavourNodeId, drink) {
  if (!isPickableId(flavourNodeId) || !WHEEL_DRINKS.includes(drink)) return null;
  const { byId } = indexTree(await getWheelTree(drink));
  const found = byId.get(flavourNodeId);
  if (!found) return null;
  const { node } = found;
  const members = node.level === LEVEL.CLUSTER ? [node, ...node.children] : [node];
  return {
    id: node.id,
    name: node.name,
    level: node.level,
    ids: new Set(members.map((m) => m.id)),
    names: new Set(members.map((m) => m.name.trim().toLowerCase())),
  };
}

/**
 * Match a wheel pick against the notes a guess may still find. A descriptor finds the note it names
 * (specific), or else a note it is the generic name of (not specific), as the same words typed would.
 * A cluster finds any note in it, by the note's name or its generic name (not specific). A note that
 * carries its own node (flavourNodeId) is matched by that first.
 */
function matchWheelNode(picked, notes) {
  const lower = (text) => String(text || "").trim().toLowerCase();
  if (picked.level === LEVEL.DESCRIPTOR) {
    const specific = notes.find((n) => n.flavourNodeId === picked.id)
      || notes.find((n) => lower(n.note) === lower(picked.name));
    if (specific) return { note: specific, isSpecific: true };
    const generic = notes.find((n) => lower(n.genericNote) === lower(picked.name));
    return generic ? { note: generic, isSpecific: false } : null;
  }
  const inCluster = notes.find((n) => n.flavourNodeId && picked.ids.has(n.flavourNodeId))
    || notes.find((n) => picked.names.has(lower(n.note)) || picked.names.has(lower(n.genericNote)));
  return inCluster ? { note: inCluster, isSpecific: false } : null;
}

/**
 * The wheel node of a revealed note: the node stored on it, else the descriptor or cluster its name
 * names, else the one its generic name names. Null when the wheel has none.
 */
function noteNodeId(note, index) {
  if (note.flavourNodeId && index.byId.has(note.flavourNodeId)) return note.flavourNodeId;
  const named = index.byName.get(String(note.note || "").trim().toLowerCase())
    || index.byName.get(String(note.genericNote || "").trim().toLowerCase());
  return named ? named.id : null;
}

/** The wheel node of a guess: the one it was resolved to, else the one its words name. */
function guessNodeId(guess, index) {
  if (guess.flavourNodeId && index.byId.has(guess.flavourNodeId)) return guess.flavourNodeId;
  const named = index.byName.get(String(guess.guessText || "").trim().toLowerCase());
  return named ? named.id : null;
}

module.exports = {
  MODES,
  WHEEL_DRINKS,
  LEVEL,
  ORIGIN_PREFIX,
  schema,
  readSchema,
  modesUpTo,
  nodeWhere,
  buildWheelTree,
  getWheelTree,
  wheelETag,
  indexTree,
  isPickableId,
  resolveWheelNode,
  matchWheelNode,
  noteNodeId,
  guessNodeId,
};
