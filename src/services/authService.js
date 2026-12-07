const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const config = require("../config");
const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const { appLink } = require("./appLinks");
const { verifyIdToken } = require("./socialAuthService");
const notificationService = require("./notificationService");
const { createWithConsents, requireDocumentsAgreed } = require("./consentService");
const { readToken } = require("../utils/tokens");

const SALT_ROUNDS = 12;

/**
 * Register a new user with email + password (Section 7.1).
 */
async function signUp({ email, password, displayName, consents }, context = {}) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw new AppError("Email already registered", 409);
  }
  requireDocumentsAgreed(consents);

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const user = await createWithConsents({
    data: {
      email,
      passwordHash,
      displayName,
      authProvider: "EMAIL",
    },
    select: {
      id: true,
      email: true,
      displayName: true,
      subscriptionTier: true,
      ageVerified: true,
      emailVerified: true,
    },
  }, consents, context);

  const tokens = await startSession(user.id);

  // Don't fail signup if the email can't be sent — the user can resend from Settings
  await sendVerificationEmail(user).catch((err) =>
    console.error("[Auth] Verification email failed:", err.message)
  );

  return { user, ...tokens };
}

// ═══════════════════════════════════════════
//  EMAIL VERIFICATION (Section 7.2)
// ═══════════════════════════════════════════

const EMAIL_VERIFY_EXPIRY = "24h";

/**
 * Email a verification link. The token is a signed JWT bound to the user's
 * current email, so changing email invalidates outstanding links.
 */
async function sendVerificationEmail({ id, email }) {
  const token = jwt.sign({ userId: id, emailMac: emailMac(email), type: "email_verify" }, config.jwt.secret, {
    expiresIn: EMAIL_VERIFY_EXPIRY,
  });

  const sent = await notificationService.sendAccountEmail(email, {
    userId: id,
    type: "email_verification",
    subject: "Verify your CinCin email",
    heading: "Confirm your email",
    body: "Tap the button below to verify your email address. The link expires in 24 hours.",
    actionUrl: appLink("verifyEmail", { token }),
    actionLabel: "Verify email",
  });
  if (!sent) throw new AppError("Could not send verification email. Please try again later.", 502);
}

/**
 * Resend the verification email for the signed-in user.
 */
async function resendVerificationEmail(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, emailVerified: true },
  });
  if (!user) throw new AppError("User not found", 404);
  if (user.emailVerified) return { message: "Email already verified.", emailVerified: true };

  await sendVerificationEmail(user);
  return { message: "Verification email sent.", emailVerified: false };
}

/**
 * Verify an email address from a link token.
 */
async function verifyEmail(token) {
  let payload;
  try {
    payload = jwt.verify(token, config.jwt.secret);
  } catch {
    throw new AppError("This verification link is invalid or has expired.", 400);
  }
  if (payload.type !== "email_verify") {
    throw new AppError("This verification link is invalid or has expired.", 400);
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, emailVerified: true, deletedAt: true },
  });
  if (!user || user.deletedAt || payload.emailMac !== emailMac(user.email)) {
    throw new AppError("This verification link is invalid or has expired.", 400);
  }

  if (!user.emailVerified) {
    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: true, emailVerifiedAt: new Date() },
    });
  }

  return { message: "Email verified.", emailVerified: true };
}

/**
 * Login with email + password.
 */
async function login({ email, password }) {
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      displayName: true,
      passwordHash: true,
      subscriptionTier: true,
      ageVerified: true,
      emailVerified: true,
      deletedAt: true,
    },
  });

  if (!user || user.deletedAt) {
    throw new AppError("Invalid email or password", 401);
  }

  if (!user.passwordHash) {
    throw new AppError(
      "This account uses social login. Please sign in with Google or Apple.",
      401
    );
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw new AppError("Invalid email or password", 401);
  }

  const tokens = await startSession(user.id);

  const { passwordHash, deletedAt, ...safeUser } = user;
  return { user: safeUser, ...tokens };
}

/**
 * Social login / registration (Google or Apple) — Section 7.1.
 * Identity comes only from the verified provider ID token.
 * Creates an account if none exists, logs in if it does.
 *
 * A new identity that sends no consents gets a sign-up token instead of an account (backend#46 for
 * Apple, #55 for Google): Apple's identity token expires quickly and is meant to be verified once,
 * and neither provider's token should sit in the app while the player is on the agreement step. The
 * app finishes with completeSocialSignUp. One that sends its consents is created in one call.
 */
async function socialLogin({ provider, token, displayName, consents }, context = {}) {
  const identity = await verifyIdToken(provider, token);

  let user = await findSocialAccount(provider, identity);

  if (!user) {
    if (!identity.email || !identity.emailVerified) {
      throw new AppError("A verified email is required to create an account", 400);
    }
    if (consents === undefined) {
      return { needsConsent: true, signupToken: signSignUpToken(provider, identity, displayName) };
    }
    requireDocumentsAgreed(consents);
    user = await createSocialAccount(provider, identity, displayName, consents, context);
  } else if (user.deletedAt) {
    throw new AppError("This account has been deleted", 401);
  }

  return signInSocialAccount(user);
}

/**
 * Finish an Apple or Google sign-up from the agreement step: the sign-up token a first sign-in got
 * (socialLogin) and the consents the player gave. Creates the account with its consents.
 */
async function completeSocialSignUp({ signupToken, displayName, consents }, context = {}) {
  const claims = readSignUpToken(signupToken);
  const identity = { providerUserId: claims.sub, email: claims.email, emailVerified: true, name: claims.displayName ?? null };

  // Housekeeping: a used token past its expiry is refused by its signature check alone
  await prisma.usedSignUpToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });

  // The identity got its account since the token was issued (a sign-up finished on another
  // device): sign that account in, as a sign-in with the provider would
  const existing = await findSocialAccount(claims.provider, identity);
  if (existing) return signInWithSignUpToken(existing, claims);

  requireDocumentsAgreed(consents ?? []);
  let user;
  try {
    // The token is used up in the account's transaction: a sign-up that fails leaves it to try again
    user = await createSocialAccount(claims.provider, identity, displayName, consents, context,
      { first: (tx) => useSignUpToken(tx, claims) });
  } catch (err) {
    // The other device's sign-up created the account while this one was creating it too (the
    // account's email or provider ID is taken): sign in to that one, as when it came first
    const raced = err.code === "P2002" && await findSocialAccount(claims.provider, identity);
    if (!raced) throw err;
    return signInWithSignUpToken(raced, claims);
  }

  return signInSocialAccount(user);
}

/** Sign in, with a sign-up token, to the account its identity got meanwhile, using the token up. */
async function signInWithSignUpToken(user, claims) {
  if (user.deletedAt) throw new AppError("This account has been deleted", 401);
  await useSignUpToken(prisma, claims);
  return signInSocialAccount(user);
}

const SIGNUP_TOKEN_INVALID = "This sign-up has expired. Please sign in again.";

/** The claims of a sign-up token we signed and that hasn't expired; 401 for anything else. */
function readSignUpToken(token) {
  const claims = readToken(token, "social_signup");
  if (!claims) throw new AppError(SIGNUP_TOKEN_INVALID, 401);
  return claims;
}

/**
 * Use up a sign-up token (`db`: the Prisma client or the transaction it is part of): 401 if it has
 * been used already. Two sign-ups with one token both insert its ID; the second waits on the first
 * and fails once it commits, so only one of them finishes.
 */
async function useSignUpToken(db, claims) {
  try {
    await db.usedSignUpToken.create({ data: { jti: claims.jti, expiresAt: new Date(claims.exp * 1000) } });
  } catch (err) {
    if (err.code === "P2002") throw new AppError(SIGNUP_TOKEN_INVALID, 401);
    throw err;
  }
}

const SIGNUP_TOKEN_EXPIRY = "10m";

/**
 * A sign-up token for a new social identity the provider has just verified: it names the provider's
 * subject and the verified email, and the name the app sent or else the one the provider gave
 * (Google gives one, Apple doesn't), for the agreement step to finish.
 */
function signSignUpToken(provider, identity, displayName) {
  const name = displayName || identity.name;
  return jwt.sign(
    { type: "social_signup", provider, email: identity.email, ...(name && { displayName: name }) },
    config.jwt.secret,
    { subject: identity.providerUserId, expiresIn: SIGNUP_TOKEN_EXPIRY, jwtid: crypto.randomUUID() }
  );
}

/** The account a verified social identity signs in to, if any. */
async function findSocialAccount(provider, identity) {
  // 1. Returning social user
  const user = await prisma.user.findFirst({
    where: { authProvider: provider, socialProviderId: identity.providerUserId },
  });
  if (user) return user;

  // 2. Existing account with the same email — only trust a provider-verified email
  if (identity.email && identity.emailVerified) {
    return prisma.user.findUnique({ where: { email: identity.email } });
  }
  return null;
}

/**
 * Create the account of a new social identity (with a verified email), with its consents.
 * `options` go to createWithConsents.
 */
function createSocialAccount(provider, identity, displayName, consents, context, options) {
  return createWithConsents({
    data: {
      email: identity.email,
      displayName: (displayName || identity.name || identity.email.split("@")[0]).slice(0, 50),
      authProvider: provider,
      socialProviderId: identity.providerUserId,
      emailVerified: true, // verified by the provider
      emailVerifiedAt: new Date(),
    },
  }, consents, context, options);
}

async function signInSocialAccount(user) {
  const tokens = await startSession(user.id);

  return {
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      subscriptionTier: user.subscriptionTier,
      ageVerified: user.ageVerified,
      emailVerified: user.emailVerified,
    },
    ...tokens,
  };
}

/**
 * Request a password reset — generates token, returns it.
 * In production, this would send an email instead of returning the token.
 */
async function requestPasswordReset(email) {
  const user = await prisma.user.findUnique({ where: { email } });

  // Always return success to prevent email enumeration
  if (!user || user.deletedAt) return { message: "If that email exists, a reset link has been sent." };

  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  // Only a hash is stored, so a database leak doesn't expose usable reset links
  await prisma.passwordReset.create({
    data: { userId: user.id, token: hashToken(token), expiresAt },
  });

  const sent = await notificationService.sendAccountEmail(user.email, {
    userId: user.id,
    type: "password_reset",
    subject: "Reset your CinCin password",
    heading: "Reset your password",
    body: "Someone asked to reset the password for this account. If it was you, tap the button below — the link expires in 1 hour. If not, you can ignore this email.",
    actionUrl: appLink("resetPassword", { token }),
    actionLabel: "Reset password",
  });
  if (!sent) console.error(`[Auth] Password reset email to user ${user.id} failed`);

  return { message: "If that email exists, a reset link has been sent." };
}

/**
 * Reset password using token.
 */
async function resetPassword({ token, newPassword }) {
  const reset = await prisma.passwordReset.findUnique({ where: { token: hashToken(token) } });

  if (!reset || reset.usedAt || reset.expiresAt < new Date()) {
    throw new AppError("Invalid or expired reset token", 400);
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  await prisma.$transaction([
    prisma.user.update({
      where: { id: reset.userId },
      data: { passwordHash },
    }),
    prisma.passwordReset.update({
      where: { id: reset.id },
      data: { usedAt: new Date() },
    }),
    // Invalidate all existing sessions
    prisma.session.deleteMany({ where: { userId: reset.userId } }),
  ]);

  return { message: "Password reset successfully. Please log in again." };
}

/**
 * Change password for an authenticated email/password user.
 * Invalidates all other sessions, keeping the current one.
 */
async function changePassword(userId, { currentPassword, newPassword }, currentSessionId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, passwordHash: true, authProvider: true, deletedAt: true },
  });

  if (!user || user.deletedAt) {
    throw new AppError("User not found", 404);
  }

  // Social-only accounts have no password to change
  if (!user.passwordHash || user.authProvider !== "EMAIL") {
    throw new AppError("This account uses social login. Password change is not available.", 400);
  }

  const valid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!valid) {
    throw new AppError("Current password is incorrect", 401);
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    }),
    // Sign out every other device; this one stays signed in
    prisma.session.deleteMany({
      where: { userId, id: { not: currentSessionId } },
    }),
  ]);

  return { message: "Password changed successfully." };
}

/**
 * Exchange a refresh token for a new token pair (rotation).
 * Each refresh token works once: presenting an already-used one means it was
 * copied, so the whole session is revoked.
 */
async function refreshToken(refreshTokenStr) {
  let payload;
  try {
    payload = jwt.verify(refreshTokenStr, config.jwt.secret);
  } catch {
    throw new AppError("Invalid refresh token", 401);
  }
  if (payload.type !== "refresh" || !payload.sid) {
    throw new AppError("Invalid refresh token", 401);
  }

  const session = await prisma.session.findUnique({
    where: { id: payload.sid },
    include: { user: { select: { id: true, deletedAt: true } } },
  });

  if (!session || session.userId !== payload.userId || session.expiresAt < new Date() || session.user.deletedAt) {
    throw new AppError("Session expired. Please log in again.", 401);
  }

  if (session.token !== hashToken(refreshTokenStr)) {
    await prisma.session.deleteMany({ where: { id: session.id } });
    console.warn(`[Auth] Refresh token reuse for session ${session.id} — session revoked`);
    throw new AppError("Session expired. Please log in again.", 401);
  }

  const tokens = generateTokens(session.userId, session.id);
  await prisma.session.update({
    where: { id: session.id },
    data: { token: hashToken(tokens.refreshToken), expiresAt: refreshExpiry(tokens.refreshToken) },
  });

  return tokens;
}

/**
 * Logout — revoke this device's session (its access and refresh tokens stop working).
 */
async function logout(sessionId) {
  await prisma.session.deleteMany({ where: { id: sessionId } });
  return { message: "Logged out" };
}

// ─── Internal helpers ───

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Binds a verification link to an email address without putting the address
 * in the token, which is readable by anyone who sees the link (or a log of it).
 */
function emailMac(email) {
  return crypto.createHmac("sha256", config.jwt.secret).update(`email_verify:${email}`).digest("base64url");
}

/**
 * Sign an access + refresh token pair bound to a session (sid).
 * jwtid keeps tokens issued in the same second distinct.
 */
function generateTokens(userId, sessionId) {
  const accessToken = jwt.sign(
    { userId, sid: sessionId, type: "access" },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn, jwtid: crypto.randomUUID() }
  );

  const refreshToken = jwt.sign(
    { userId, sid: sessionId, type: "refresh" },
    config.jwt.secret,
    { expiresIn: config.jwt.refreshExpiresIn, jwtid: crypto.randomUUID() }
  );

  return { accessToken, refreshToken };
}

const refreshExpiry = (refreshToken) => new Date(jwt.decode(refreshToken).exp * 1000);

/**
 * Start a session for a new sign-in. The session lives as long as its refresh
 * token; only a hash of the current refresh token is stored.
 */
async function startSession(userId) {
  // Housekeeping: drop this user's expired sessions
  await prisma.session.deleteMany({ where: { userId, expiresAt: { lt: new Date() } } });

  const sessionId = crypto.randomUUID();
  const tokens = generateTokens(userId, sessionId);
  await prisma.session.create({
    data: {
      id: sessionId,
      userId,
      token: hashToken(tokens.refreshToken),
      expiresAt: refreshExpiry(tokens.refreshToken),
    },
  });
  return tokens;
}

module.exports = {
  signUp,
  login,
  socialLogin,
  completeSocialSignUp,
  requestPasswordReset,
  resetPassword,
  changePassword,
  resendVerificationEmail,
  verifyEmail,
  refreshToken,
  logout,
};
