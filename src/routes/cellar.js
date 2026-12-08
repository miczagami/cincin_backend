const express = require("express");
const router = express.Router();
const cellarService = require("../services/cellarService");
const { requireAuth } = require("../middleware/auth");
const { cellarEntryRules } = require("../validators/cellar");
const { validate } = require("../validators/cellarClub");

// ═══════════════════════════════════════════════════════════════
//  CELLAR ROUTES — the tab that was Buy (cincin_backend#97)
//
//  GET  /api/cellar            — the player's Cellar: bottles, ratings, notes, featured sellers
//  PUT  /api/cellar/:bottleId  — save the player's rating and/or note for a bottle in it
// ═══════════════════════════════════════════════════════════════

router.get("/", requireAuth, async (req, res, next) => {
  try {
    res.json(await cellarService.getCellar(req.user.id));
  } catch (err) {
    next(err);
  }
});

router.put("/:bottleId", requireAuth, cellarEntryRules, validate, async (req, res, next) => {
  try {
    const { rating, notes } = req.body;
    res.json(await cellarService.saveEntry(req.user.id, req.params.bottleId, { rating, notes }));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
