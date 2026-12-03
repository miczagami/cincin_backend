/**
 * Consent routes (backend#40): a signed-in player accepts the current documents, or gives or
 * withdraws a consent, from the app's agreement step.
 *
 * These stay open to a player who is behind on the documents (requireAuthBeforeConsent):
 * accepting them is how they catch up.
 */
const express = require("express");
const { body } = require("express-validator");
const router = express.Router();
const prisma = require("../config/database");
const config = require("../config");
const { requireAuthBeforeConsent } = require("../middleware/auth");
const { validate, consentsRules } = require("../validators/auth");
const { recordConsents, requestContext } = require("../services/consentService");

// GET /api/consents/current — the version of each document and wording to show (no auth: the
// sign-up form needs them too)
router.get("/current", (req, res) => {
  res.json({ versions: config.consent.versions });
});

// Where in the app the consents were given: the agreement step, or the age check's consent screen
const SOURCES = ["consent_step", "age_check"];

// POST /api/consents — { consents: [{ type, version, granted, wording?, region? }], source? }
const giveConsentsRules = [
  body("consents").isArray({ min: 1 }).withMessage("Consents required"),
  body("source").optional().isIn(SOURCES).withMessage(`Source must be one of ${SOURCES.join(", ")}`),
  ...consentsRules,
];
router.post("/", requireAuthBeforeConsent, giveConsentsRules, validate, async (req, res, next) => {
  try {
    const context = { ...requestContext(req), source: req.body.source ?? "consent_step" };
    await prisma.$transaction((tx) => recordConsents(tx, req.user.id, req.body.consents, context));
    res.json({ recorded: req.body.consents.length });
  } catch (err) { next(err); }
});

module.exports = router;
