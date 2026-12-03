const jwt = require("jsonwebtoken");
const config = require("../config");

/**
 * The claims of a token we signed for `type` ("access", "refresh", "email_verify" or "social_signup"),
 * or null when we signed it for another use. All our tokens share one secret, and most name their
 * player, so the signature alone doesn't say what a token may be used for.
 * Throws jsonwebtoken's errors for a token we didn't sign or one that has expired.
 */
function verifyToken(token, type) {
  const claims = jwt.verify(token, config.jwt.secret);
  return claims.type === type ? claims : null;
}

/** verifyToken, but null in place of its errors: the claims of a good token of `type`, or null. */
function readToken(token, type) {
  try {
    return verifyToken(token, type);
  } catch {
    return null; // not ours, expired, or no token at all
  }
}

module.exports = { verifyToken, readToken };
