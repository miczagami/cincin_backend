const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const config = require("./config");
const { readToken } = require("./utils/tokens");
const { errorHandler, notFoundHandler } = require("./middleware/errorHandler");
const { clientIp } = require("./utils/clientIp");
const { withTimeout } = require("./utils/helpers");

const app = express();

// ─── Security middleware ───
app.use(helmet());
app.use(cors({
  origin: config.corsOrigin,
  credentials: true,
}));

// ─── Rate limiting ───
// Provider webhooks are signature-checked and must not be throttled by per-IP limits
const WEBHOOK_PATHS = ["/api/subscription/webhook", "/api/auth/age-verify/webhook"];
const requestPath = (req) => req.originalUrl.split("?")[0];
const isWebhook = (req) => WEBHOOK_PATHS.includes(requestPath(req));

// Behind a proxy every request arrives from the proxy's address, so key on the
// client IP header it sets — otherwise all users would share one limit
const limitOptions = {
  windowMs: 15 * 60 * 1000, // every limit counts requests over 15 minutes
  message: { error: "Too many requests. Please try again later." },
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  validate: { xForwardedForHeader: !config.clientIpHeader },
  skip: isWebhook,
};

// Every /api request counts against its IP too, loosely, so requests spread over many accounts
// from one client are still limited
const ipLimiter = rateLimit({
  max: config.rateLimit.ipMax,
  legacyHeaders: false, // the player limit's headers are the ones a client paces itself by
  ...limitOptions,
});
app.use("/api/", ipLimiter);

// A token refresh carries no access token (it is how the app gets a new one), only a refresh token
const isRefresh = (req) => requestPath(req) === "/api/auth/refresh";

/**
 * The player a token we signed for `type` names, or null. Only its signature and use are checked,
 * not its session: a lookup on every request would cost more than the limit saves, and a token
 * whose session has ended still names the player it was signed for.
 */
function playerNamedBy(token, type) {
  return readToken(token, type)?.userId ?? null;
}

/**
 * The request's player: the one its access token names, or for a token refresh, which has none
 * (it is how the app gets a new one), the one the refresh token in its body names.
 */
function playerOf(req) {
  const authorization = req.get("authorization");
  if (authorization?.startsWith("Bearer ")) return playerNamedBy(authorization.slice(7), "access");
  if (isRefresh(req)) return playerNamedBy(req.body?.refreshToken, "refresh");
  return null;
}

// A signed-in player's requests count against them, wherever they come from: a group on one
// venue network, or a pass-the-phone game on one phone, would otherwise share one IP's limit.
const playerLimiter = rateLimit({
  max: config.rateLimit.playerMax,
  standardHeaders: true,
  legacyHeaders: false,
  ...limitOptions,
  keyGenerator: (req) => {
    const player = playerOf(req);
    return player ? `user:${player}` : limitOptions.keyGenerator(req);
  },
});

// A strict per-IP limit on the routes that take credentials, send email or call the age check
// provider, against guessing passwords and codes and running up provider bills. Refreshing a token
// and polling the age check aren't among them: a player does those all the time, and is limited
// per player like any other request.
const CREDENTIAL_PATHS = [
  "/api/auth/signup",
  "/api/auth/login",
  "/api/auth/social", // and /social/complete, which finishes an Apple sign-up
  "/api/auth/password-reset", // and /password-reset/request
  "/api/auth/verify-email", // and /verify-email/resend
  "/api/auth/change-password",
  // Starting and submitting an age check each call the provider, and a submitted check is billed
  "/api/auth/age-verify/initiate",
  "/api/auth/age-verify/submit",
  "/api/auth/age-verify/manual", // as before this limit was narrowed; it is dev-only anyway
];
const authLimiter = rateLimit({
  max: config.rateLimit.authMax,
  ...limitOptions,
  message: { error: "Too many authentication attempts. Please try again later." },
});
app.use(CREDENTIAL_PATHS, authLimiter);

// Before body parsing, so a client past its limit is refused before its body is read. A refresh
// is the exception: its player is named in its body, so it is limited once that is parsed (below).
app.use("/api/", (req, res, next) => (isRefresh(req) ? next() : playerLimiter(req, res, next)));

// ─── Webhooks need the raw body — mount BEFORE json parsing ───
// (Stripe and the age-verification provider sign the exact bytes they send)
app.use(WEBHOOK_PATHS, express.raw({ type: "*/*" }));

// ─── Body parsing ───
app.use(express.json({ limit: "10mb" })); // 10mb for image uploads
app.use(express.urlencoded({ extended: true }));

app.use("/api/", (req, res, next) => (isRefresh(req) ? playerLimiter(req, res, next) : next()));

// ─── Maintenance mode (a setting staff switch in the admin dashboard) ───
// Players are answered 503 with the maintenance message. Still open: the dashboard and staff
// signing in to it, the app's own config (which says maintenance is on), signing out, provider
// webhooks, and unsubscribing (which must always work). Games already running over Socket.io carry on.
const OPEN_IN_MAINTENANCE = [
  "/api/admin", "/api/app-config", "/api/auth/login", "/api/auth/refresh", "/api/auth/logout",
  "/api/unsubscribe", ...WEBHOOK_PATHS,
];
app.use("/api/", (req, res, next) => {
  const { getSetting } = require("./services/settingsService");
  if (!getSetting("maintenanceMode")) return next();
  const path = requestPath(req);
  if (OPEN_IN_MAINTENANCE.some((open) => path === open || path.startsWith(`${open}/`))) return next();
  res.set("Retry-After", "300");
  res.status(503).json({ error: "maintenance", message: getSetting("maintenanceMessage") });
});

// ─── Health checks ───
// Liveness: the process is up and serving HTTP. No database call, so a slow or failing
// database never gets the API (and the live games it holds in memory) restarted.
app.get("/health/live", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// How long the readiness check waits for its query: short, so a platform can poll it every few seconds
const HEALTH_DB_TIMEOUT_MS = 2000;

// Readiness: runs one trivial query, so a wrong DATABASE_URL fails the platform's health check.
// The reply never carries the driver's error: it can name the host, port and user.
app.get("/health", async (req, res) => {
  const { isRedisConnected } = require("./config/redis");
  const prisma = require("./config/database");
  const body = {
    timestamp: new Date().toISOString(),
    redis: isRedisConnected() ? "connected" : "disconnected",
    phase: "4", // Phase 4: Profile & Monetisation
  };
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, HEALTH_DB_TIMEOUT_MS, `no reply within ${HEALTH_DB_TIMEOUT_MS}ms`);
  } catch (err) {
    // One line, so log viewers that split on newlines show the cause on the [health] line
    console.error("[health] database query failed:", err.message.replace(/\s+/g, " ").trim());
    return res.status(503).json({ status: "error", database: "unreachable", reason: "Database query failed", ...body });
  }
  res.json({ status: "ok", database: "connected", ...body });
});

// ─── API routes (Phase 1–3) ───
app.use("/api/auth", require("./routes/auth"));
app.use("/api/auth/age-verify", require("./routes/ageVerify"));
app.use("/api/users", require("./routes/users"));
app.use("/api/games", require("./routes/games"));
app.use("/api/scan", require("./routes/scan"));
app.use("/api/bottles", require("./routes/bottles"));
app.use("/api/taxonomy", require("./routes/taxonomy"));            // flavour wheel tree (Priority 14)
app.use("/api/clubs", require("./routes/cellarClubs"));
app.use("/api/consents", require("./routes/consents"));                // Terms, Privacy, marketing consents
app.use("/api/unsubscribe", require("./routes/unsubscribe"));          // emails' unsubscribe link, no sign-in
app.use("/api/app-config", require("./routes/appConfig"));             // limits and flags the app reads, no sign-in
app.use("/api/admin", require("./routes/admin"));                      // admin dashboard (staff only)

// ─── API routes (Phase 4 — Profile & Monetisation) ───
app.use("/api/palate", require("./routes/palateProfile"));         // Palate Profile dashboard
app.use("/api/subscription", require("./routes/subscription"));     // Stripe subscriptions
app.use("/api/commerce", require("./routes/commerce"));             // Buy tab + discovery feed
app.use("/api/cellar", require("./routes/cellar"));                 // the Cellar tab (was Buy): ratings, notes, featured seller
app.use("/api/notifications", require("./routes/notifications"));   // Notification centre + push

// ─── Error handling ───
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
