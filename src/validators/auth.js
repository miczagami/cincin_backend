const { body, validationResult } = require("express-validator");
const { ConsentType } = require("@prisma/client");
const { requireCurrentVersions } = require("../services/consentService");
const { DRINK_CATEGORIES } = require("../utils/drinks");

/**
 * Middleware that checks validation results and throws if errors exist.
 */
function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: "Validation failed",
      details: errors.array().map(e => ({ field: e.path, message: e.msg })),
    });
  }
  next();
}

// What a player agreed to or declined: [{ type, version, granted, wording? }] (backend#40)
const consentsRules = [
  body("consents")
    .optional()
    .isArray({ max: 10 }).withMessage("Consents must be a list"),
  body("consents.*.type")
    .isIn(Object.values(ConsentType)).withMessage("Unknown consent type"),
  // A real boolean: express-validator's isBoolean would let the string "true" through
  body("consents.*.granted")
    .custom((value) => typeof value === "boolean").withMessage("Consent must be granted true or false"),
  body("consents.*.version")
    .isString().withMessage("Consent version required")
    // Any well-formed version passes here: one that isn't current is answered 409 (withConsents)
    .isLength({ min: 1, max: 100 }).withMessage("Consent version required"),
  body("consents.*.wording")
    .optional()
    .isString().withMessage("Consent wording must be text"),
  // biometric_id_check: the region the ID check is for
  body("consents.*.region")
    .optional()
    .isString().withMessage("Region must be text")
    .isLength({ max: 10 }).withMessage("Region must be text"),
];

/**
 * The whole check for a route that takes `consents`: its own `rules` and the consent rules, then
 * `validate` (400), then a consent to a version other than the current one, of a document or a
 * wording, answered 409 consent_version_stale, naming the current versions, so the app shows the
 * step again. The consent rules let any version through, so they only come with that check.
 */
function withConsents(rules) {
  return [...rules, ...consentsRules, validate, (req, res, next) => {
    requireCurrentVersions(req.body.consents);
    next();
  }];
}

const signUpChecks = withConsents([
  body("email")
    .isEmail().withMessage("Valid email required")
    .normalizeEmail(),
  body("password")
    .isLength({ min: 8 }).withMessage("Password must be at least 8 characters")
    .matches(/[A-Za-z]/).withMessage("Password must contain at least one letter")
    .matches(/[0-9]/).withMessage("Password must contain at least one number"),
  body("displayName")
    .trim()
    .isLength({ min: 1, max: 50 }).withMessage("Display name is required (max 50 chars)"),
]);

const loginRules = [
  body("email")
    .isEmail().withMessage("Valid email required")
    .normalizeEmail(),
  body("password")
    .notEmpty().withMessage("Password required"),
];

const socialLoginChecks = withConsents([
  body("provider")
    .isIn(["GOOGLE", "APPLE"]).withMessage("Provider must be GOOGLE or APPLE"),
  body("token")
    .notEmpty().withMessage("Provider token required"),
  body("displayName")
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 }),
]);

// Finishing an Apple or Google sign-up from the agreement step (backend#46, #55)
const socialSignUpCompleteChecks = withConsents([
  body("signupToken")
    .isString().withMessage("Sign-up token required")
    .notEmpty().withMessage("Sign-up token required"),
  body("displayName")
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 }),
]);

const updateProfileRules = [
  body("displayName")
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 }).withMessage("Display name max 50 chars"),
  body("bio")
    .optional()
    .trim()
    .isLength({ max: 160 }).withMessage("Bio max 160 characters"),
  body("location")
    .optional()
    .trim()
    .isLength({ max: 100 }),
  body("drinkPreferences")
    .optional()
    .isArray()
    .custom(val => val.every(v => DRINK_CATEGORIES.includes(v)))
    .withMessage("Invalid drink category"),
];

const passwordResetRequestRules = [
  body("email")
    .isEmail().withMessage("Valid email required")
    .normalizeEmail(),
];

const passwordResetRules = [
  body("token")
    .notEmpty().withMessage("Reset token required"),
  body("newPassword")
    .isLength({ min: 8 }).withMessage("Password must be at least 8 characters")
    .matches(/[A-Za-z]/).withMessage("Password must contain at least one letter")
    .matches(/[0-9]/).withMessage("Password must contain at least one number"),
];

const changePasswordRules = [
  body("currentPassword")
    .notEmpty().withMessage("Current password is required"),
  body("newPassword")
    .isLength({ min: 8 }).withMessage("New password must be at least 8 characters")
    .matches(/[A-Za-z]/).withMessage("New password must contain at least one letter")
    .matches(/[0-9]/).withMessage("New password must contain at least one number"),
];

module.exports = {
  validate,
  withConsents,
  signUpChecks,
  loginRules,
  socialLoginChecks,
  socialSignUpCompleteChecks,
  updateProfileRules,
  passwordResetRequestRules,
  passwordResetRules,
  changePasswordRules,
};
