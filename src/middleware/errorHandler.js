const config = require("../config");
const { errorStatus } = require("../utils/errorStatus");
const { reportError } = require("../monitoring");

/**
 * Central error handler. Catches all thrown/next(err) errors.
 */
function errorHandler(err, req, res, _next) {
  // Faults (5xx) go to error monitoring; expected client errors (4xx) don't
  reportError(err, { userId: req.user?.id });

  // Expected client errors (bad input, auth failures) get one line; everything else the full error
  if (err.statusCode && err.statusCode < 500) {
    console.warn(`[WARN] ${req.method} ${req.path}: ${err.statusCode} ${err.message}`);
  } else {
    console.error(`[ERROR] ${req.method} ${req.path}:`, err);
  }

  // Prisma known errors
  const status = errorStatus(err);
  if (err.code === "P2002") {
    return res.status(status).json({
      error: "Duplicate entry",
      field: err.meta?.target?.[0],
    });
  }
  if (err.code === "P2025") {
    return res.status(status).json({ error: "Record not found" });
  }

  // Validation errors (from express-validator)
  if (err.type === "validation") {
    return res.status(status).json({
      error: "Validation failed",
      details: err.errors,
    });
  }

  // Application errors with status codes
  if (err.statusCode) {
    return res.status(status).json({
      error: err.message,
      ...(err.details && { details: err.details }),
    });
  }

  // Default 500
  res.status(status).json({
    error: config.env === "production"
      ? "Internal server error"
      : err.message,
  });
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
