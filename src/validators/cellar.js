/**
 * The Cellar's input (cincin_backend#97): a player's rating and note for a bottle.
 */
const { body, param } = require("express-validator");
const { NOTES_MAX } = require("../services/cellarService");

const bottleIdRule = param("bottleId").isString().isLength({ min: 1, max: 64 }).withMessage("Bottle not found");

/** Adding a bottle to the Cellar: only the bottle */
const cellarAddRules = [bottleIdRule];

const cellarEntryRules = [
  bottleIdRule,
  // A whole number of glasses, or null to clear it. A string ("4") or a fraction is refused.
  body("rating")
    .optional({ values: "undefined" })
    .custom((value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 5))
    .withMessage("Rating must be a whole number from 1 to 5, or null"),
  body("notes")
    .optional({ values: "undefined" })
    .custom((value) => value === null || (typeof value === "string" && value.length <= NOTES_MAX))
    .withMessage(`Notes must be text of at most ${NOTES_MAX} characters, or null`),
  body().custom((value) => value && (value.rating !== undefined || value.notes !== undefined))
    .withMessage("Send a rating or notes"),
];

module.exports = { cellarEntryRules, cellarAddRules };
