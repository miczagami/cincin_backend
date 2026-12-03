const { body, validationResult } = require("express-validator");
const { ConsentType } = require("@prisma/client");
const config = require("../config");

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

/** The configured current version for the consent whose version is at `path` ("consents[2].version"). */
function currentVersion(req, path) {
  const index = Number(path.match(/^consents\[(\d+)\]/)[1]);
  return config.consent.versions[req.body.consents[index]?.type];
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
    .isLength({ min: 1, max: 100 }).withMessage("Consent version required")
    .bail()
    // Only the current version of each document or wording is published, so a consent to any
    // other proves nothing: a future Terms version would otherwise count as accepted once published
    .custom((version, { req, path }) => version === currentVersion(req, path))
    .withMessage((_version, { req, path }) => `Consent version must be the current one: ${currentVersion(req, path)}`),
  body("consents.*.wording")
    .optional()
    .isString().withMessage("Consent wording must be text"),
  // biometric_id_check: the region the ID check is for
  body("consents.*.region")
    .optional()
    .isString().withMessage("Region must be text")
    .isLength({ max: 10 }).withMessage("Region must be text"),
];

const signUpRules = [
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
  ...consentsRules,
];

const loginRules = [
  body("email")
    .isEmail().withMessage("Valid email required")
    .normalizeEmail(),
  body("password")
    .notEmpty().withMessage("Password required"),
];

const socialLoginRules = [
  body("provider")
    .isIn(["GOOGLE", "APPLE"]).withMessage("Provider must be GOOGLE or APPLE"),
  body("token")
    .notEmpty().withMessage("Provider token required"),
  body("displayName")
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 }),
  ...consentsRules,
];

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
    .custom(val => val.every(v => ["WINE", "BEER", "SPIRITS", "OTHER"].includes(v)))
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
  consentsRules,
  signUpRules,
  loginRules,
  socialLoginRules,
  updateProfileRules,
  passwordResetRequestRules,
  passwordResetRules,
  changePasswordRules,
};
