/**
 * CinCin's flavour taxonomy (Priority 10, wheel from Priority 14).
 *
 * One tree per drink (prisma/taxonomy/trees.js), three levels deep:
 *
 *   origin group  →  cluster (a flavour group: 1 point)  →  descriptor (a specific note: 2 points)
 *
 * Each node has the lowest taste level (minMode) a game shows it at: a game played at a level sees
 * the nodes at it and below. Taste level only changes what the wheel and autocomplete offer; a guess
 * of any node of the drink's tree scores the same at every level.
 *
 * Everything here is taxonomy only: no bottle and no tasting note is ever read, so neither the wheel
 * nor autocomplete can give an answer away.
 */

const crypto = require("crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/database");
const { clusterColour, isFaultGroup } = require("../utils/wheelColours");
const { DRINK_CATEGORIES } = require("../utils/drinks");

/** Taste levels from the fewest nodes to the most. */
const MODES = ["CASUAL", "ENTHUSIAST", "EXPERT"];
/** The drinks the wheel answers for. OTHER has no tree: its wheel is empty. */
const WHEEL_DRINKS = DRINK_CATEGORIES;

const DRINK_NAMES = { WINE: "Wine", BEER: "Beer", SPIRITS: "Spirits", SAKE: "Sake", OTHER: "Other" };

const LEVEL = { DRINK: "DRINK", ORIGIN: "ORIGIN", CLUSTER: "CLUSTER", DESCRIPTOR: "DESCRIPTOR" };

/** The wheel's root has an id made of this and the drink, which is never a node's. */
const DRINK_PREFIX = "drink:";
const MAX_NODE_ID_LENGTH = 64;

// ─── What the schema has ───

function hasField(model, field) {
  const found = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === model);
  return !!found?.fields?.some((f) => f.name === field);
}

// Whether guesses can store the node they resolved to (Priority 11). Tests may change it.
const schema = {
  guessNode: hasField("Guess", "flavourNodeId"),
  guestGuessNode: hasField("GuestGuess", "flavourNodeId"),
};

// ─── Reading the nodes ───

/** The taste levels a game played at `mode` sees: it and every level below. No mode: all of them. */
function modesUpTo(mode) {
  const at = MODES.indexOf(mode);
  return at < 0 ? MODES : MODES.slice(0, at + 1);
}

/** The approved nodes of `drink`'s tree that `mode` sees (every node with no mode). */
function nodeWhere(drink, mode) {
  const where = { approved: true, drinkTypes: { has: drink } };
  if (MODES.includes(mode)) where.minMode = { in: modesUpTo(mode) };
  return where;
}

const NODE_SELECT = { id: true, name: true, parentId: true, level: true, sortOrder: true, colour: true };

async function readNodes(drink, mode) {
  if (!WHEEL_DRINKS.includes(drink)) return [];
  return prisma.flavourNode.findMany({ where: nodeWhere(drink, mode), select: NODE_SELECT });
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

/**
 * The wheel tree for `drink` from its `nodes` (as readNodes gives them): { id, name, level, colour,
 * children } at every level. An origin group with no cluster shown is left off. Pure, so it can be
 * tested without a database.
 */
function buildWheelTree(nodes, drink) {
  const byParent = childrenByParent(nodes);
  const under = (id, level) => (byParent.get(id) || []).filter((n) => n.level === level);

  const children = nodes
    .filter((n) => n.level === LEVEL.ORIGIN)
    .sort(bySortOrder)
    .map((origin) => {
      const inFaultGroup = isFaultGroup(origin.name);
      return {
        id: origin.id,
        name: origin.name,
        level: LEVEL.ORIGIN,
        colour: null,
        children: under(origin.id, LEVEL.CLUSTER).map((cluster, index) => ({
          id: cluster.id,
          name: cluster.name,
          level: LEVEL.CLUSTER,
          colour: clusterColour(cluster, { inFaultGroup, index }),
          children: under(cluster.id, LEVEL.DESCRIPTOR).map((d) => ({
            id: d.id, name: d.name, level: LEVEL.DESCRIPTOR, colour: null, children: [],
          })),
        })),
      };
    })
    .filter((origin) => origin.children.length > 0);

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
  const stats = await prisma.flavourNode.aggregate({ _count: { _all: true }, _max: { updatedAt: true } });
  const updated = stats._max?.updatedAt ? new Date(stats._max.updatedAt).getTime() : 0;
  const key = ["wheel-v2", drink, mode || "ALL", updated, stats._count?._all ?? 0].join("|");
  return `W/"${crypto.createHash("sha1").update(key).digest("hex").slice(0, 20)}"`;
}

// ─── Finding nodes in a tree ───

const lower = (text) => String(text || "").trim().toLowerCase();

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
  // Names are unique within a drink's tree; were one not, the descriptor (the more specific) wins
  for (const { node } of byId.values()) {
    const key = lower(node.name);
    const held = byName.get(key);
    if (!held || (held.level === LEVEL.CLUSTER && node.level === LEVEL.DESCRIPTOR)) byName.set(key, node);
  }
  return { byId, byName };
}

/** Whether `id` could be a node a player picked on the wheel (not the drink at its centre). */
function isPickableId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_NODE_ID_LENGTH && !id.startsWith(DRINK_PREFIX);
}

/**
 * A cluster or descriptor as a guess: { id, name, level, cluster, ids, names }, where `ids` and
 * `names` (lowercased) are the node's and, for a cluster, those of its descriptors.
 */
function asGuess({ node, cluster }) {
  const members = node.level === LEVEL.CLUSTER ? [node, ...node.children] : [node];
  return {
    id: node.id,
    name: node.name,
    level: node.level,
    cluster: { id: cluster.id, name: cluster.name },
    ids: new Set(members.map((m) => m.id)),
    names: new Set(members.map((m) => lower(m.name))),
  };
}

/**
 * The node a wheel guess picked, if `flavourNodeId` is a cluster or descriptor of `drink`'s tree (at
 * any taste level), as asGuess gives it. Null for anything else, which the guess is judged without.
 */
async function resolveWheelNode(flavourNodeId, drink) {
  if (!isPickableId(flavourNodeId) || !WHEEL_DRINKS.includes(drink)) return null;
  const found = indexTree(await getWheelTree(drink)).byId.get(flavourNodeId);
  return found ? asGuess(found) : null;
}

/**
 * The node of `drink`'s tree a typed guess names (any taste level, case and outer spaces ignored),
 * as asGuess gives it, or null. `index` (indexTree's) saves reading the tree again.
 */
async function nodeNamed(text, drink, index = null) {
  if (!WHEEL_DRINKS.includes(drink)) return null;
  const tree = index || indexTree(await getWheelTree(drink));
  const node = tree.byName.get(lower(text));
  return node ? asGuess(tree.byId.get(node.id)) : null;
}

/**
 * Match a node guessed (asGuess's) against the notes a guess may still find. A descriptor finds the
 * note it names (specific), or else a note it is the generic name of (not specific), as the same
 * words typed would. A cluster finds any note in it, by the note's name or its generic name (not
 * specific). A note that carries its own node (flavourNodeId) is matched by that first.
 */
function matchWheelNode(picked, notes) {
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
  const named = index.byName.get(lower(note.note)) || index.byName.get(lower(note.genericNote));
  return named ? named.id : null;
}

/** The wheel node of a guess: the one it was resolved to, else the one its words name. */
function guessNodeId(guess, index) {
  if (guess.flavourNodeId && index.byId.has(guess.flavourNodeId)) return guess.flavourNodeId;
  const named = index.byName.get(lower(guess.guessText));
  return named ? named.id : null;
}

// ─── Autocomplete ───

/**
 * Clusters and descriptors of `drink`'s tree that `mode` sees and whose names hold `query`, for the
 * guess box's suggestions: names that start with it first, then the rest, each by name. Each is
 * { id, name, level, isGeneric (a cluster), parent: { name } (a descriptor's cluster; null for a
 * cluster) }. With no drink, every drink's.
 */
async function searchNodes(query, { drink = null, mode = null, limit = 10 } = {}) {
  const text = String(query || "").trim();
  if (!text) return [];
  const where = {
    name: { contains: text, mode: "insensitive" },
    approved: true,
    level: { in: [LEVEL.CLUSTER, LEVEL.DESCRIPTOR] },
  };
  if (drink) where.drinkTypes = { has: drink };
  if (MODES.includes(mode)) where.minMode = { in: modesUpTo(mode) };

  const found = await prisma.flavourNode.findMany({
    where,
    select: { id: true, name: true, level: true, parent: { select: { name: true, level: true } } },
    orderBy: { name: "asc" },
    take: 50,
  });
  const starts = (n) => (lower(n.name).startsWith(lower(text)) ? 0 : 1);
  return found
    .sort((a, b) => starts(a) - starts(b))
    .slice(0, limit)
    .map((n) => ({
      id: n.id,
      name: n.name,
      level: n.level,
      isGeneric: n.level === LEVEL.CLUSTER,
      parent: n.level === LEVEL.DESCRIPTOR && n.parent ? { name: n.parent.name } : null,
    }));
}

module.exports = {
  MODES,
  WHEEL_DRINKS,
  LEVEL,
  schema,
  modesUpTo,
  nodeWhere,
  buildWheelTree,
  getWheelTree,
  wheelETag,
  indexTree,
  isPickableId,
  resolveWheelNode,
  nodeNamed,
  matchWheelNode,
  noteNodeId,
  guessNodeId,
  searchNodes,
};
