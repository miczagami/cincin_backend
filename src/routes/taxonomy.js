/**
 * Flavour taxonomy for the app's flavour wheel (Priority 14).
 *
 * GET /api/taxonomy/wheel?drink=WINE&mode=CASUAL
 *   One nested tree, { id, name, level, colour, children }: the drink, its origin groups, their
 *   clusters and their descriptors. Taxonomy only: no bottle or tasting note is ever in it.
 *   Cached for an hour, and revalidated with its ETag (taxonomy's last change).
 */

const express = require("express");
const router = express.Router();
const { query, matchedData } = require("express-validator");
const taxonomyService = require("../services/taxonomyService");
const { requireAuth, requireAgeVerified } = require("../middleware/auth");
const { validate } = require("../validators/auth");

router.use(requireAuth, requireAgeVerified);

const CACHE_CONTROL = "public, max-age=3600";

/** Whether the request's If-None-Match holds `etag` (weak comparison, as for a GET). */
function stillFresh(req, etag) {
  const header = req.get("If-None-Match");
  if (!header) return false;
  const bare = (tag) => tag.trim().replace(/^W\//, "");
  return header === "*" || header.split(",").some((tag) => bare(tag) === bare(etag));
}

router.get(
  "/wheel",
  [
    query("drink")
      .exists().withMessage("drink is required")
      .bail()
      .customSanitizer((value) => String(value).toUpperCase())
      .isIn(taxonomyService.WHEEL_DRINKS)
      .withMessage(`drink must be one of ${taxonomyService.WHEEL_DRINKS.join(", ")}`),
    query("mode")
      .optional()
      .customSanitizer((value) => String(value).toUpperCase())
      .isIn(taxonomyService.MODES)
      .withMessage(`mode must be one of ${taxonomyService.MODES.join(", ")}`),
  ],
  validate,
  async (req, res, next) => {
    try {
      // The sanitised values (uppercased): Express 5's req.query can't be written to
      const { drink, mode = null } = matchedData(req, { locations: ["query"] });
      const etag = await taxonomyService.wheelETag(drink, mode);
      res.set("Cache-Control", CACHE_CONTROL);
      res.set("ETag", etag);
      if (stillFresh(req, etag)) return res.status(304).end();
      res.json(await taxonomyService.getWheelTree(drink, mode));
    } catch (err) { next(err); }
  }
);

module.exports = router;
