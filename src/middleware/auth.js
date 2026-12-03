const config = require("../config");
const prisma = require("../config/database");
const { documentsToAccept } = require("../services/consentService");
const { verifyToken } = require("../utils/tokens");

const USER_FIELDS = {
  id: true,
  email: true,
  displayName: true,
  avatarUrl: true,
  subscriptionTier: true,
  ageVerified: true,
  emailVerified: true,
  monthlyScansUsed: true,
  scanResetDate: true,
  deletedAt: true,
  termsVersion: true,
  privacyVersion: true,
};

/**
 * Verify an access token and the session it belongs to.
 * Revoked sessions (logout, password change/reset) stop working immediately.
 * Throws jsonwebtoken errors for bad/expired tokens.
 * @returns {Promise<{ user, sessionId } | null>} null when the token or session isn't valid
 */
async function authenticateAccessToken(token) {
  // Refresh / email-verification tokens share the secret but must not authenticate requests
  const payload = verifyToken(token, "access");
  if (!payload?.sid) return null;

  const session = await prisma.session.findUnique({
    where: { id: payload.sid },
    select: { userId: true, expiresAt: true, user: { select: USER_FIELDS } },
  });

  if (!session || session.userId !== payload.userId || session.expiresAt < new Date()) return null;
  if (session.user.deletedAt) return null;

  return { user: session.user, sessionId: payload.sid };
}

/**
 * Authenticate a request from its bearer token. Answers 401 itself and returns null when it can't,
 * so a caller stops there; otherwise attaches req.user (full user record) and req.sessionId and
 * returns the user. Faults other than a bad token are thrown.
 */
async function authenticateRequest(req, res) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ error: "Authentication required" });
    return null;
  }

  let auth;
  try {
    auth = await authenticateAccessToken(authHeader.split(" ")[1]);
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      res.status(401).json({ error: "Token expired" });
      return null;
    }
    if (err.name === "JsonWebTokenError") {
      res.status(401).json({ error: "Invalid token" });
      return null;
    }
    throw err;
  }
  if (!auth) {
    res.status(401).json({ error: "Session expired. Please log in again." });
    return null;
  }

  req.user = auth.user;
  req.sessionId = auth.sessionId;
  return auth.user;
}

/**
 * Require authentication, without asking for the current documents: for the routes a player
 * behind on them still needs (accept them, sign out, stop paying or being contacted, take their
 * data, leave). Attaches req.user (full user record) and req.sessionId.
 */
async function requireAuthBeforeConsent(req, res, next) {
  try {
    if (await authenticateRequest(req, res)) next();
  } catch (err) {
    next(err);
  }
}

/**
 * Require authentication, and, while consent is required, that the player has accepted the
 * current Terms and Privacy Policy: otherwise 409 consent_required, naming what to accept, so the
 * app shows the agreement step again.
 */
async function requireAuth(req, res, next) {
  try {
    if (await authenticateRequest(req, res)) requireDocumentsAccepted(req, res, next);
  } catch (err) {
    next(err);
  }
}

/**
 * After requireAuthBeforeConsent: while consent is required, a player who hasn't accepted the
 * current Terms and Privacy Policy is answered 409 consent_required, naming what to accept. For a
 * route open to such a player for some requests only.
 */
function requireDocumentsAccepted(req, res, next) {
  if (config.consent.required) {
    const required = documentsToAccept(req.user);
    if (required.length) return res.status(409).json({ error: "consent_required", details: { required } });
  }
  next();
}

/**
 * Optional auth — attaches user if a valid token is present, continues without if not.
 */
async function optionalAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const auth = await authenticateAccessToken(authHeader.split(" ")[1]);
      if (auth) {
        req.user = auth.user;
        req.sessionId = auth.sessionId;
      }
    }
  } catch {
    // Invalid token — continue without auth
  }
  next();
}

/**
 * Require Pro subscription (Section 8.2).
 * Must be used after requireAuth.
 */
function requirePro(req, res, next) {
  if (req.user.subscriptionTier !== "PRO") {
    return res.status(403).json({
      error: "Pro subscription required",
      upgradeUrl: "/subscription",
    });
  }
  next();
}

/**
 * Require email verification (Section 7.2).
 * Needed for: Pro subscription, creating/joining Cellar Clubs.
 */
function requireEmailVerified(req, res, next) {
  if (!req.user.emailVerified) {
    return res.status(403).json({
      error: "Email verification required",
      message: "Please verify your email address to access this feature.",
    });
  }
  next();
}

/**
 * Require age verification (Section 7.3).
 */
function requireAgeVerified(req, res, next) {
  if (!req.user.ageVerified) {
    return res.status(403).json({
      error: "Age verification required",
      message: "You must verify your age before using CinCin.",
    });
  }
  next();
}

module.exports = {
  authenticateAccessToken,
  requireAuth,
  requireAuthBeforeConsent,
  requireDocumentsAccepted,
  optionalAuth,
  requirePro,
  requireEmailVerified,
  requireAgeVerified,
};
