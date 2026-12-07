const express = require("express");
const router = express.Router();
const authService = require("../services/authService");
const { requireAuth, requireAuthBeforeConsent } = require("../middleware/auth");
const { requestContext } = require("../services/consentService");
const {
  validate, signUpChecks, loginRules, socialLoginChecks, socialSignUpCompleteChecks,
  passwordResetRequestRules, passwordResetRules, changePasswordRules,
} = require("../validators/auth");

// POST /api/auth/signup
router.post("/signup", signUpChecks, async (req, res, next) => {
  try {
    const result = await authService.signUp(req.body, requestContext(req));
    res.status(201).json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/login
router.post("/login", loginRules, validate, async (req, res, next) => {
  try {
    const result = await authService.login(req.body);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/social
router.post("/social", socialLoginChecks, async (req, res, next) => {
  try {
    const result = await authService.socialLogin(req.body, requestContext(req));
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/social/complete — finish an Apple or Google sign-up from the agreement step:
// { signupToken, consents[], displayName? } (backend#46)
router.post("/social/complete", socialSignUpCompleteChecks, async (req, res, next) => {
  try {
    const result = await authService.completeSocialSignUp(req.body, requestContext(req));
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/refresh
router.post("/refresh", async (req, res, next) => {
  try {
    const { refreshToken } = req.body ?? {};
    if (!refreshToken) return res.status(400).json({ error: "Refresh token required" });
    const result = await authService.refreshToken(refreshToken);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/password-reset/request
router.post("/password-reset/request", passwordResetRequestRules, validate, async (req, res, next) => {
  try {
    const result = await authService.requestPasswordReset(req.body.email);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/password-reset
router.post("/password-reset", passwordResetRules, validate, async (req, res, next) => {
  try {
    const result = await authService.resetPassword(req.body);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/verify-email — confirm an email address from the emailed link (no auth)
router.post("/verify-email", async (req, res, next) => {
  try {
    const { token } = req.body ?? {};
    if (!token) return res.status(400).json({ error: "Verification token required" });
    const result = await authService.verifyEmail(token);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/verify-email/resend — email a new verification link
router.post("/verify-email/resend", requireAuth, async (req, res, next) => {
  try {
    const result = await authService.resendVerificationEmail(req.user.id);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/change-password
router.post("/change-password", requireAuth, changePasswordRules, validate, async (req, res, next) => {
  try {
    const result = await authService.changePassword(req.user.id, req.body, req.sessionId);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/auth/logout — open to a player behind on the documents: declining them means signing out
router.post("/logout", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const result = await authService.logout(req.sessionId);
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
