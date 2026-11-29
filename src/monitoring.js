/**
 * Error monitoring (Sentry, EU region, project `cincin-api`).
 *
 * src/instrument.js starts the SDK from these options before the app loads (`node --import`).
 * With SENTRY_DSN unset nothing starts, and every function here is a no-op.
 */

/**
 * SDK options from env, or null when SENTRY_DSN is unset (dev, tests, CI).
 */
function sentryOptions(env = process.env) {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return null;

  return {
    dsn,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || "development",
    // Unset: the SDK looks for a commit SHA in the usual CI/platform variables
    release: env.SENTRY_RELEASE || undefined,
    // Errors and cron check-ins only: no tracesSampleRate, so no spans are recorded or billed
    dataCollection: {
      userInfo: false, // no client IP
      cookies: false,
      httpBodies: [], // signup/login bodies, base64 scans, Stripe and Onfido webhook payloads
      urlQueryParams: false, // reset and verification links carry tokens
      httpHeaders: { request: { allow: ["user-agent", "content-type", "content-length"] }, response: false },
      stackFrameVariables: false, // locals hold user rows and request objects
      databaseQueryData: false,
      genAI: { inputs: false, outputs: false }, // label photos and players' guesses
    },
  };
}

module.exports = { sentryOptions };
