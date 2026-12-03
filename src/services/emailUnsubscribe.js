/**
 * The unsubscribe link in notification emails (#41): a signed link that turns one email list off
 * for the player it names, without signing in. The link goes in each email's footer and its
 * List-Unsubscribe header.
 */
const jwt = require("jsonwebtoken");
const config = require("../config");
const prisma = require("../config/database");
const { verifyToken } = require("../utils/tokens");

// Its own token type, so an unsubscribe link can't sign a player in, refresh a session, or count
// against a player's request limit (verifyToken)
const TOKEN_TYPE = "email_unsubscribe";
// How long a link keeps working after the email went out: the Spam Act wants an unsubscribe to
// work for at least 30 days after sending
const LINK_LIFETIME = "90d";

// The email lists a player can unsubscribe from, and the preference that turns each one off.
// service: their games, clubs, seasons and palate (notifEmail, Settings' "Email notifications").
const LISTS = {
  service: { preference: "notifEmail" },
};

/** The link that unsubscribes player `userId` from email `list` (a key of LISTS). */
function unsubscribeUrl(userId, list) {
  const token = jwt.sign({ userId, list, type: TOKEN_TYPE }, config.jwt.secret, { expiresIn: LINK_LIFETIME });
  return `${config.apiUrl}/api/unsubscribe?token=${token}`;
}

/**
 * Unsubscribe the player an unsubscribe link's `token` names from the list it names. Doing it
 * again changes nothing more. Returns the list, or null, changing nothing, for a token that was
 * tampered with, has expired, or isn't an unsubscribe token.
 */
async function unsubscribe(token) {
  let claims;
  try {
    claims = verifyToken(token, TOKEN_TYPE);
  } catch {
    return null; // tampered with, expired, or no token at all (jsonwebtoken's errors)
  }
  const list = LISTS[claims?.list];
  if (!list) return null;

  // updateMany: a player whose account is gone has nothing left to unsubscribe from
  await prisma.user.updateMany({ where: { id: claims.userId }, data: { [list.preference]: false } });
  return claims.list;
}

module.exports = { unsubscribeUrl, unsubscribe };
