/**
 * The unsubscribe link in notification emails (#41): a signed link that turns one email list off
 * for the player it names, without signing in. The link goes in each email's footer and its
 * List-Unsubscribe header.
 */
const jwt = require("jsonwebtoken");
const config = require("../config");
const prisma = require("../config/database");
const { readToken } = require("../utils/tokens");
const { SOURCES, recordConsents } = require("./consentService");

// Its own token type, so an unsubscribe link can't sign a player in, refresh a session, or count
// against a player's request limit (verifyToken)
const TOKEN_TYPE = "email_unsubscribe";
// How long a link keeps working after the email went out: the Spam Act wants an unsubscribe to
// work for at least 30 days after sending
const LINK_LIFETIME = "90d";

// The email lists a player can unsubscribe from, the preference that turns each one off, and the
// consent turning it off withdraws:
//  - service: their games, clubs, seasons and palate (notifEmail, Settings' "Email notifications")
//  - marketing: offers and news, sent only with the player's opt-in (backend#40)
const LISTS = {
  service: { preference: "notifEmail" },
  marketing: { preference: "notifMarketingEmail", consent: "marketing_email" },
};

/** The link that unsubscribes player `userId` from email `list` (a key of LISTS). */
function unsubscribeUrl(userId, list) {
  const token = jwt.sign({ userId, list, type: TOKEN_TYPE }, config.jwt.secret, { expiresIn: LINK_LIFETIME });
  return `${config.apiUrl}/api/unsubscribe?token=${token}`;
}

/**
 * Unsubscribe the player an unsubscribe link's `token` names from the list it names. Leaving a list
 * that needs consent records the consent withdrawn, from `context` ({ ip, userAgent }). Doing it
 * again changes and records nothing more. Returns the list, or null, changing nothing, for a token
 * that was tampered with, has expired, or isn't an unsubscribe token.
 */
async function unsubscribe(token, context = {}) {
  const claims = claimsOf(token);
  if (!claims) return null;
  const list = LISTS[claims.list];
  const { userId } = claims;
  await prisma.$transaction(async (tx) => {
    // Turned off only if on, so a link followed twice at once (a mail client's one-click POST and
    // the player's click) records the withdrawal once. A player whose account is gone has nothing
    // left to unsubscribe from.
    const { count } = await tx.user.updateMany({
      where: { id: userId, [list.preference]: true }, data: { [list.preference]: false },
    });
    if (count && list.consent) {
      const withdrawn = { type: list.consent, version: config.consent.versions[list.consent], granted: false };
      await recordConsents(tx, userId, [withdrawn], { ...context, source: SOURCES.unsubscribeLink });
    }
  });
  return claims.list;
}

/** The claims of a good unsubscribe link's `token`, or null for one that isn't (changes nothing). */
function claimsOf(token) {
  const claims = readToken(token, TOKEN_TYPE); // null: tampered with, expired, or no token at all
  return LISTS[claims?.list] ? claims : null;
}

/** The list a good unsubscribe link's `token` names, or null: reads it, and changes nothing. */
function listNamedBy(token) {
  return claimsOf(token)?.list ?? null;
}

module.exports = { unsubscribeUrl, unsubscribe, listNamedBy };
