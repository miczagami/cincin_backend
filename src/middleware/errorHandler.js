const { errorResponse } = require("../utils/errorStatus");
const { inspect } = require("util");
const { reportError, scrubText } = require("../monitoring");

/**
 * Central error handler. Catches all thrown/next(err) errors.
 */
function errorHandler(err, req, res, _next) {
  // Faults (5xx) go to error monitoring; expected client errors (4xx) don't
  reportError(err, { userId: req.user?.id });

  const { status, body } = errorResponse(err);

  // An error that carries a 4xx status of its own (an AppError, an http error) is expected and
  // gets one line. Everything else is logged in full: a fault, and also a validation failure or
  // Prisma's duplicate and not found, answered 4xx but raised from deeper down. A Stripe fault
  // carries Stripe's 4xx but is answered 502, so it is logged in full too.
  if (err.statusCode < 500 && status < 500) {
    console.warn(`[WARN] ${req.method} ${req.path}: ${status} ${err.message}`);
  } else {
    // As console.error would print it (message, stack, and fields such as Prisma's meta), scrubbed:
    // Prisma's errors quote the query they failed on, and so the player's input
    console.error(`[ERROR] ${req.method} ${req.path}: ${scrubText(inspect(err))}`);
  }

  res.status(status).json(body);
}

/**
 * 404 handler for unmatched routes.
 */
function notFoundHandler(req, res) {
  res.status(404).json({
    error: "Not found",
    path: req.originalUrl,
  });
}

module.exports = { errorHandler, notFoundHandler };
