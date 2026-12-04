/**
 * GET /api/app-config — the limits and flags the player app reads (no sign-in: the app needs them
 * before a player signs in, e.g. to say maintenance is on). Staff change them in the admin
 * dashboard (settingsService); only the settings meant for players are here.
 */
const express = require("express");
const router = express.Router();
const { publicSettings } = require("../services/settingsService");

router.get("/", (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json({ settings: publicSettings() });
});

module.exports = router;
