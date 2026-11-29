const config = require("../config");
const { errorResponse } = require("../utils/errorStatus");
const { reportError } = require("../monitoring");

/**
 * Central error handler. Catches all thrown/next(err) errors.
 */
function errorHandler(err, req, res, _next) {
  // Faults (5xx) go to error monitoring; expected client errors (4xx) don't
  reportError(err, { userId: req.user?.id });

  const { status, body } = errorResponse(err, { production: config.env === "production" });

  // Expected client errors (bad input, auth failures) get one line; faults the full error
  if (status < 500) {
    console.warn(`[WARN] ${req.method} ${req.path}: ${status} ${err.message}`);
  } else {
    console.error(`[ERROR] ${req.method} ${req.path}:`, err);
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
