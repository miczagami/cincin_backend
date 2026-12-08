/**
 * The admin dashboard's API (documentation/ADMIN-DASHBOARD.md). Staff only: requireStaff checks
 * the signed-in account's staffRole on every request. SUPPORT staff look players and clubs up and
 * make the account and club fixes; ADMIN staff also mark a player's age verified, comp Pro, change settings and scheduled jobs, send announcements
 * and read the whole audit log, and enter retailers' links and bids for the Cellar's Buy button. Every change is recorded in the audit log (adminService).
 */
const express = require("express");
const { body, param, query, validationResult } = require("express-validator");
const router = express.Router();
const { requireStaff } = require("../middleware/staff");
const adminService = require("../services/adminService");
const settingsService = require("../services/settingsService");
const scheduledJobService = require("../services/scheduledJobService");
const retailerLinkService = require("../services/retailerLinkService");
const { DRINKING_AGE } = require("../services/ageVerifyService");

// Regions with a drinking age of their own (ageVerifyService); any other region is held to the default
const AGE_REGIONS = Object.keys(DRINKING_AGE).filter((r) => r !== "DEFAULT");

const support = requireStaff("SUPPORT");
const admin = requireStaff("ADMIN");

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: "Validation failed",
      details: errors.array().map((e) => ({ field: e.path, message: e.msg })),
    });
  }
  next();
}

// Wrap an async handler: its result is the JSON reply, its error goes to the error handler
const handle = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    next(err);
  }
};

const id = (name) => param(name).isString().isLength({ min: 1, max: 64 });
// A reason is required for the changes a player didn't make themselves (who asked, the ticket)
const reason = body("reason").isString().trim().isLength({ min: 3, max: 500 }).withMessage("Give a reason (3–500 characters): who asked, or the ticket");

// ─── Who's signed in ───
router.get("/me", support, (req, res) => res.json({ staff: req.staff }));
router.get("/overview", support, handle(() => adminService.overview()));

// ─── Players ───
router.get("/users", support, [query("q").optional().isString().isLength({ max: 200 })], validate,
  handle((req) => adminService.searchUsers(req.query.q).then((users) => ({ users }))));
router.get("/users/:id", support, [id("id")], validate, handle((req) => adminService.getUserDetail(req.params.id, req.staff)));
router.post("/users/:id/restore", support, [id("id")], validate,
  handle((req) => adminService.restoreUser(req.staff, req.params.id)));
router.post("/users/:id/delete", admin, [
  id("id"),
  body("confirmEmail").isString().isLength({ min: 3, max: 320 }).withMessage("Type the player's email to confirm"),
  reason,
], validate,
  handle((req) => adminService.deleteUser(req.staff, req.params.id, req.body)));
router.post("/users/:id/sign-out", support, [id("id")], validate,
  handle((req) => adminService.signOutEverywhere(req.staff, req.params.id)));
router.post("/users/:id/resend-verification", support, [id("id")], validate,
  handle((req) => adminService.resendVerification(req.staff, req.params.id)));
router.post("/users/:id/verify-email", support, [id("id"), reason], validate,
  handle((req) => adminService.markEmailVerified(req.staff, req.params.id, req.body.reason)));
router.post("/users/:id/age-verify", admin, [
  id("id"),
  body("dateOfBirth").isISO8601({ strict: true }).matches(/^\d{4}-\d{2}-\d{2}$/).withMessage("Date of birth must be YYYY-MM-DD"),
  body("region").isIn(AGE_REGIONS).withMessage(`Region must be one of ${AGE_REGIONS.join(", ")}`),
  reason,
], validate,
  handle((req) => adminService.markAgeVerified(req.staff, req.params.id, req.body)));
router.post("/users/:id/require-age-proof", support, [id("id"), reason], validate,
  handle((req) => adminService.requireAgeProof(req.staff, req.params.id, req.body.reason)));
router.post("/users/:id/reset-scans", support, [id("id")], validate,
  handle((req) => adminService.resetScans(req.staff, req.params.id)));
router.post("/users/:id/grant-scans", admin, [
  id("id"),
  body("amount").isInt({ min: 1, max: adminService.MAX_BONUS_SCANS }).withMessage(`Amount must be 1–${adminService.MAX_BONUS_SCANS}`).toInt(),
  reason,
], validate,
  handle((req) => adminService.grantScans(req.staff, req.params.id, req.body.amount, req.body.reason)));
router.post("/users/:id/comp-pro", admin,
  [id("id"), body("days").isInt({ min: 1, max: 366 }).withMessage("Days must be 1–366").toInt(), reason], validate,
  handle((req) => adminService.compPro(req.staff, req.params.id, req.body.days, req.body.reason)));
router.post("/users/:id/end-comp-pro", admin, [id("id"), reason], validate,
  handle((req) => adminService.endCompPro(req.staff, req.params.id, req.body.reason)));

// ─── Retailers: each bottle's links and bids; the highest bid is its featured seller (#97) ───
const linkRules = (required) => {
  const field = (name) => (required ? body(name) : body(name).optional());
  return [
    field("partner").isString().trim().isLength({ min: 1, max: 100 }).withMessage("Give the retailer's name"),
    field("url").isURL({ protocols: ["https"], require_protocol: true }).isLength({ max: 2000 }).withMessage("Give the link as an https:// address"),
    body("price").optional({ values: "null" }).isFloat({ min: 0, max: 1000000 }).withMessage("Price must be a number, or empty").toFloat(),
    body("currency").optional().isString().isLength({ min: 3, max: 3 }).isAlpha().withMessage("Currency is a 3-letter code, e.g. AUD"),
    field("bidCents").isInt({ min: 0, max: 100000 }).withMessage("Bid is whole cents per click, 0 to 100000").toInt(),
  ];
};
router.get("/bottles", support, [query("q").optional().isString().isLength({ max: 200 })], validate,
  handle((req) => retailerLinkService.searchBottles(req.query.q).then((bottles) => ({ bottles }))));
router.post("/bottles/:id/links", admin, [id("id"), ...linkRules(true)], validate,
  handle((req) => retailerLinkService.addLink(req.staff, req.params.id, req.body)));
router.patch("/links/:id", admin, [id("id"), ...linkRules(false)], validate,
  handle((req) => retailerLinkService.updateLink(req.staff, req.params.id, req.body)));
router.delete("/links/:id", admin, [id("id")], validate,
  handle((req) => retailerLinkService.removeLink(req.staff, req.params.id)));

// ─── Cellar Clubs ───
router.get("/clubs", support, [query("q").optional().isString().isLength({ max: 200 })], validate,
  handle((req) => adminService.searchClubs(req.query.q).then((clubs) => ({ clubs }))));
router.get("/clubs/:id", support, [id("id")], validate, handle((req) => adminService.getClubDetail(req.params.id)));
router.post("/clubs/:id/hand-over", support, [id("id"), body("userId").isString().isLength({ min: 1, max: 64 }), reason], validate,
  handle((req) => adminService.handOverClub(req.staff, req.params.id, req.body.userId, req.body.reason)));
router.post("/clubs/:id/archive", support, [id("id"), reason], validate,
  handle((req) => adminService.archiveClub(req.staff, req.params.id, req.body.reason)));
router.post("/clubs/:id/unarchive", support, [id("id"), reason], validate,
  handle((req) => adminService.unarchiveClub(req.staff, req.params.id, req.body.reason)));

// ─── Settings and config ───
router.get("/settings", support, (req, res) => res.json({ settings: settingsService.listSettings() }));
router.put("/settings/:key", admin, [param("key").isString(), body("value").exists().withMessage("Value required")], validate,
  handle((req) => adminService.updateSetting(req.staff, req.params.key, req.body.value)));
router.delete("/settings/:key", admin, [param("key").isString()], validate,
  handle((req) => adminService.resetSetting(req.staff, req.params.key)));
router.get("/config", support, (req, res) => res.json(adminService.configOverview()));

// ─── Scheduled jobs ───
const jobName = param("name").isString().isLength({ min: 1, max: 64 });
router.get("/jobs", support, handle(() => scheduledJobService.listJobs()));
router.get("/jobs/:name", support, [jobName], validate, handle((req) => scheduledJobService.getJob(req.params.name)));
router.patch("/jobs/:name", admin, [
  jobName,
  body("enabled").optional().isBoolean({ strict: true }).withMessage("enabled must be true or false"),
  body("schedule").optional({ values: "null" }).isString().isLength({ max: 100 }).withMessage("schedule must be a cron expression"),
], validate, handle((req) => adminService.updateJob(req.staff, req.params.name, {
  enabled: req.body.enabled,
  schedule: req.body.schedule,
})));
router.delete("/jobs/:name", admin, [jobName], validate, handle((req) => adminService.resetJob(req.staff, req.params.name)));
router.post("/jobs/:name/run", admin, [jobName], validate, async (req, res, next) => {
  try {
    res.status(202).json(await adminService.runJobNow(req.staff, req.params.name));
  } catch (err) {
    next(err);
  }
});

// ─── Announcements ───
router.get("/announcements", admin, handle(() => adminService.listAnnouncements().then((announcements) => ({ announcements }))));
router.get("/announcements/audience", admin, [query("audience").isIn(["all", "free", "pro"])], validate,
  handle((req) => adminService.countAudience(req.query.audience).then((count) => ({ count }))));
router.post("/announcements", admin, [
  body("audience").isIn(["all", "free", "pro"]).withMessage("Audience must be all, free or pro"),
  body("title").isString().trim().isLength({ min: 1, max: 80 }).withMessage("Title must be 1–80 characters"),
  body("body").isString().trim().isLength({ min: 1, max: 500 }).withMessage("Message must be 1–500 characters"),
], validate, handle((req) => adminService.sendAnnouncement(req.staff, req.body)));

// ─── Audit log ───
router.get("/audit-log", admin, [
  query("targetType").optional().isString(), query("targetId").optional().isString(),
  query("actorId").optional().isString(), query("action").optional().isString(),
  query("before").optional().isString(), query("limit").optional().isInt({ min: 1, max: 200 }),
], validate, handle((req) => adminService.listStaffActions(req.query)));

module.exports = router;
