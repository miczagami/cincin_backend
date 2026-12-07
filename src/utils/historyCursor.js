/**
 * The cursor of a game in a player's history (#56): where the next page starts, as the game's
 * `createdAt` and id, the order the history is in. Opaque to the app, which passes a page's last
 * game's `cursor` back as `before`.
 */

const SEPARATOR = "|";
// A game id: a cuid (prisma/schema.prisma)
const ID = /^[a-z0-9]{20,40}$/i;

/** The cursor of `game` ({ id, createdAt }). */
function encodeCursor({ id, createdAt }) {
  return Buffer.from(`${createdAt.toISOString()}${SEPARATOR}${id}`).toString("base64url");
}

/** `{ createdAt, id }` from a cursor, or null for anything that isn't one. */
function decodeCursor(cursor) {
  if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [at, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split(SEPARATOR);
  const createdAt = new Date(at);
  if (rest.length || !ID.test(id || "") || Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== at) return null;
  return { createdAt, id };
}

module.exports = { encodeCursor, decodeCursor };
