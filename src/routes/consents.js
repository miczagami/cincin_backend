/**
 * Consent routes (backend#40): a signed-in player accepts the current documents, or gives or
 * withdraws a consent, from the app's agreement step.
 *
 * These stay open to a player who is behind on the documents (requireAuthBeforeConsent):
 * accepting them is how they catch up. While consent is required, such a player can withdraw
 * marketing but not opt in to it, unless the same request accepts the current documents
 * (409 consent_required otherwise, recordConsents).
 */
const express = require("express");
const { body } = require("express-validator");
const router = express.Router();
const config = require("../config");
const { requireAuthBeforeConsent } = require("../middleware/auth");
const { withConsents } = require("../validators/auth");
const { GIVEN_SOURCES, giveConsents, requestContext } = require("../services/consentService");

// GET /api/consents/current — the version of each document and wording to show (no auth: the
// sign-up form needs them too)
router.get("/current", (req, res) => {
  res.json({ versions: config.consent.versions });
});

// POST /api/consents — { consents: [{ type, version, granted, wording?, region? }], source? }
const giveConsentsChecks = withConsents([
  body("consents").isArray({ min: 1 }).withMessage("Consents required"),
  body("source").optional().isIn(GIVEN_SOURCES).withMessage(`Source must be one of ${GIVEN_SOURCES.join(", ")}`),
]);
router.post("/", requireAuthBeforeConsent, giveConsentsChecks, async (req, res, next) => {
  try {
    await giveConsents(req.user.id, req.body.consents, { ...requestContext(req), source: req.body.source });
    res.json({ recorded: req.body.consents.length });
  } catch (err) { next(err); }
});

module.exports = router;
