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
 * A cluster or descriptor may have aliases (Priority 11): other words for it ("passion fruit" for
 * passionfruit, "oaky" for Oak). A word names the node whose name or alias it is, as it is or without
 * a plural ending ("cherries" names cherry). Aliases are never part of the wheel the app is sent.
 *
 * Everything here is taxonomy only: no bottle and no tasting note is ever read, so neither the wheel
 * nor autocomplete can give an answer away.
 */

const crypto = require("crypto");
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

// ─── Words ───

/** A name, alias or guess as it is matched: NFC, single-spaced, lowercased. */
function wordKey(text) {
  return String(text ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The keys `text` is looked up by, best first: as it is, then without a plural ending ("cherries" →
 * "cherry", "peaches" → "peach", "figs" → "fig"; never "grass" → "gras"). The backfill migration
 * (20261209090200_flavour_node_backfill) matches the same way.
 */
function nameKeys(text) {
  const key = wordKey(text);
  if (!key) return [];
  const keys = [key];
  if (key.endsWith("ies")) keys.push(`${key.slice(0, -3)}y`);
  if (key.endsWith("es")) keys.push(key.slice(0, -2));
  if (/[^s]s$/.test(key)) keys.push(key.slice(0, -1));
  return [...new Set(keys)];
}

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

const NODE_SELECT = { id: true, name: true, parentId: true, level: true, sortOrder: true, colour: true, aliases: true };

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

/**
 * `drink`'s whole tree (every taste level) indexed by id, name and alias (indexTree's), read once to
 * look up many words. An empty index for a drink with no tree.
 */
async function taxonomyIndex(drink) {
  const nodes = await readNodes(drink, null);
  return indexTree(buildWheelTree(nodes, drink), new Map(nodes.map((n) => [n.id, n.aliases || []])));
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

/**
 * Every cluster and descriptor of `tree` by id ({ node, cluster, aliases }), and by name and alias
 * (wordKey's). `aliasesById` gives the nodes' aliases (taxonomyIndex reads them); without it, names
 * only.
 */
function indexTree(tree, aliasesById = null) {
  const byId = new Map();
  const byName = new Map();
  const aliasesOf = (node) => (aliasesById?.get(node.id) || []).map(wordKey);
  for (const origin of tree.children || []) {
    for (const cluster of origin.children || []) {
      byId.set(cluster.id, { node: cluster, cluster, aliases: aliasesOf(cluster) });
      for (const descriptor of cluster.children || []) {
        byId.set(descriptor.id, { node: descriptor, cluster, aliases: aliasesOf(descriptor) });
      }
    }
  }
  // Names and aliases are unique within a drink's tree (build.js checks); were one not, a name wins
  // over an alias, and a descriptor (the more specific) over a cluster
  const put = (key, node) => {
    const held = byName.get(key);
    if (!held || (held.level === LEVEL.CLUSTER && node.level === LEVEL.DESCRIPTOR)) byName.set(key, node);
  };
  for (const { node } of byId.values()) put(wordKey(node.name), node);
  for (const { node, aliases } of byId.values()) {
    for (const alias of aliases) if (!byName.has(alias)) byName.set(alias, node);
  }
  return { byId, byName };
}

/** The node (wheel tree's) `text` names in `index`, by name or alias, as it is or as a singular. */
function findNamed(text, index) {
  for (const key of nameKeys(text)) {
    const node = index.byName.get(key);
    if (node) return node;
  }
  return null;
}

/** Whether `text` (as it is or as a singular) is one of `words` (wordKey's). */
const isOneOf = (text, words) => nameKeys(text).some((key) => words.has(key));

/** Whether `id` could be a node a player picked on the wheel (not the drink at its centre). */
function isPickableId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_NODE_ID_LENGTH && !id.startsWith(DRINK_PREFIX);
}

/**
 * A cluster or descriptor of `index` as a guess: { id, name, level, cluster, ids, names }, where `ids`
 * and `names` (wordKey's, aliases too) are the node's and, for a cluster, those of its descriptors.
 */
function asGuess({ node, cluster }, index) {
  const members = node.level === LEVEL.CLUSTER ? [node, ...node.children] : [node];
  return {
    id: node.id,
    name: node.name,
    level: node.level,
    cluster: { id: cluster.id, name: cluster.name },
    ids: new Set(members.map((m) => m.id)),
    names: new Set(members.flatMap((m) => [wordKey(m.name), ...(index.byId.get(m.id)?.aliases || [])])),
  };
}

/**
 * The node a wheel guess picked, if `flavourNodeId` is a cluster or descriptor of `drink`'s tree (at
 * any taste level), as asGuess gives it. Null for anything else, which the guess is judged without.
 * `index` (taxonomyIndex's) saves reading the tree again.
 */
async function resolveWheelNode(flavourNodeId, drink, index = null) {
  if (!isPickableId(flavourNodeId) || !WHEEL_DRINKS.includes(drink)) return null;
  const tree = index || await taxonomyIndex(drink);
  const found = tree.byId.get(flavourNodeId);
  return found ? asGuess(found, tree) : null;
}

/**
 * The node of `drink`'s tree a typed guess names (any taste level), by name or alias, as it is or as
 * a singular, as asGuess gives it, or null. `index` (taxonomyIndex's) saves reading the tree again.
 */
async function nodeNamed(text, drink, index = null) {
  if (!WHEEL_DRINKS.includes(drink)) return null;
  const tree = index || await taxonomyIndex(drink);
  const node = findNamed(text, tree);
  return node ? asGuess(tree.byId.get(node.id), tree) : null;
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
      || notes.find((n) => isOneOf(n.note, picked.names));
    if (specific) return { note: specific, isSpecific: true };
    const generic = notes.find((n) => n.genericNote && isOneOf(n.genericNote, picked.names));
    return generic ? { note: generic, isSpecific: false } : null;
  }
  const inCluster = notes.find((n) => n.flavourNodeId && picked.ids.has(n.flavourNodeId))
    || notes.find((n) => isOneOf(n.note, picked.names) || (n.genericNote && isOneOf(n.genericNote, picked.names)));
  return inCluster ? { note: inCluster, isSpecific: false } : null;
}

/**
 * The node a tasting note is, by its words: the descriptor or cluster its name names, else the one
 * its generic name names. Null when the drink's tree has none. What a note stores (flavourNodeId) when
 * it is written (Priority 11).
 */
function nodeForNote(note, index) {
  const named = findNamed(note.note, index) || (note.genericNote ? findNamed(note.genericNote, index) : null);
  return named ? named.id : null;
}

/** The wheel node of a revealed note: the node stored on it, else the one its words name. */
function noteNodeId(note, index) {
  if (note.flavourNodeId && index.byId.has(note.flavourNodeId)) return note.flavourNodeId;
  return nodeForNote(note, index);
}

/** The wheel node of a guess: the one it was resolved to, else the one its words name. */
function guessNodeId(guess, index) {
  if (guess.flavourNodeId && index.byId.has(guess.flavourNodeId)) return guess.flavourNodeId;
  const named = findNamed(guess.guessText, index);
  return named ? named.id : null;
}

// ─── Autocomplete ───

/**
 * Clusters and descriptors of `drink`'s tree that `mode` sees and whose names hold `query`, or that
 * have it as an alias ("passion fruit" suggests passionfruit), for the guess box's suggestions: names
 * that start with it first, then the rest, each by name. Each is
 * { id, name, level, isGeneric (a cluster), parent: { name } (a descriptor's cluster; null for a
 * cluster) }. With no drink, every drink's.
 */
async function searchNodes(query, { drink = null, mode = null, limit = 10 } = {}) {
  const text = String(query || "").trim();
  if (!text) return [];
  const where = {
    OR: [{ name: { contains: text, mode: "insensitive" } }, { aliases: { has: wordKey(text) } }],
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
  const starts = (n) => (wordKey(n.name).startsWith(wordKey(text)) ? 0 : 1);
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
  wordKey,
  nameKeys,
  modesUpTo,
  nodeWhere,
  buildWheelTree,
  getWheelTree,
  taxonomyIndex,
  wheelETag,
  indexTree,
  isPickableId,
  resolveWheelNode,
  nodeNamed,
  matchWheelNode,
  nodeForNote,
  noteNodeId,
  guessNodeId,
  searchNodes,
};
