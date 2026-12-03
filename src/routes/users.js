/**
 * Phase 4: User Routes
 *
 * All user profile, notification preference, data privacy, and B2B consent endpoints.
 * Consolidated for Phase 4 — all endpoints use the single userService.js.
 */

const express = require("express");
const router = express.Router();
const userService = require("../services/userService");
const { requireAuth, requireAuthBeforeConsent, requireDocumentsAccepted } = require("../middleware/auth");
const { validate, updateProfileRules } = require("../validators/auth");
const { requestContext } = require("../services/consentService");

// ═══════════════════════════════════════════
//  PROFILE
// ═══════════════════════════════════════════

// GET /api/users/me
router.get("/me", requireAuth, async (req, res, next) => {
  try {
    const profile = await userService.getProfile(req.user.id);
    res.json(profile);
  } catch (err) { next(err); }
});

// PATCH /api/users/me
router.patch("/me", requireAuth, updateProfileRules, validate, async (req, res, next) => {
  try {
    const updated = await userService.updateProfile(req.user.id, req.body);
    res.json(updated);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
//  NOTIFICATION PREFERENCES
// ═══════════════════════════════════════════

// PATCH /api/users/me/notifications — open to a player behind on the documents, so they can still
// turn marketing off and change their other settings. Turning marketing on is a new use of their
// data: while consent is required it needs the current documents (409 consent_required, recordConsents).
router.patch("/me/notifications", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const updated = await userService.updateNotificationPrefs(req.user.id, req.body, requestContext(req));
    res.json(updated);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
//  DATA EXPORT (Section 3.8 — GDPR/Privacy Act)
//  Open to a player behind on the documents: taking a copy of their data is their right either way.
// ═══════════════════════════════════════════

// GET /api/users/me/export — JSON format
router.get("/me/export", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const data = await userService.exportData(req.user.id);
    res.json(data);
  } catch (err) { next(err); }
});

// GET /api/users/me/export/csv — Phase 4: CSV format
router.get("/me/export/csv", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const data = await userService.exportDataCSV(req.user.id);
    res.json(data);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
//  DATA PRIVACY (Section 3.8)
//  Open to a player behind on the documents: a player who won't accept new Terms must still be able
//  to leave.
// ═══════════════════════════════════════════

// POST /api/users/me/anonymise — anonymise data
router.post("/me/anonymise", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const result = await userService.anonymiseData(req.user.id);
    res.json(result);
  } catch (err) { next(err); }
});

// DELETE /api/users/me — delete account
router.delete("/me", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const result = await userService.deleteAccount(req.user.id);
    res.json(result);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
//  B2B DATA CONSENT (Phase 4 — Section 8.5)
// ═══════════════════════════════════════════

// PATCH /api/users/me/b2b-consent — open to a player behind on the documents, so they can still
// stop their data being shared. Opting in is a new use of their data: it needs the current documents.
const optInNeedsDocuments = (req, res, next) =>
  (req.body?.optIn === true ? requireDocumentsAccepted(req, res, next) : next());
router.patch("/me/b2b-consent", requireAuthBeforeConsent, optInNeedsDocuments, async (req, res, next) => {
  try {
    const result = await userService.updateB2BConsent(req.user.id, req.body.optIn === true);
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
