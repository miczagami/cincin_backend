/**
 * How the API answers an error: its HTTP status and JSON body. Shared by the REST error handler
 * and error monitoring, so a 4xx answer is never reported as a fault, and a 5xx always is.
 */

// A fault's message can name internals, so production doesn't send it
const faultBody = (err, { production }) => ({ error: production ? "Internal server error" : err.message });

// Each kind of error the API knows, in the order they are tried. The last one matches everything.
const ERROR_KINDS = [
  {
    is: (err) => err?.code === "P2002", // Prisma: unique constraint
    status: () => 409,
    body: (err) => ({ error: "Duplicate entry", field: err.meta?.target?.[0] }),
  },
  {
    is: (err) => err?.code === "P2025", // Prisma: record not found
    status: () => 404,
    body: () => ({ error: "Record not found" }),
  },
  {
    is: (err) => err?.type === "validation", // express-validator, via the validate middleware
    status: () => 400,
    body: (err) => ({ error: "Validation failed", details: err.errors }),
  },
  {
    // A declined card is the player's to fix, and Stripe writes its message for customers
    is: (err) => err?.type === "StripeCardError",
    status: () => 402,
    body: (err) => ({ error: err.message }),
  },
  {
    // Any other Stripe error is the API failing (a price Stripe doesn't know, a rotated key, an outage),
    // whatever HTTP status Stripe answered the API with
    is: (err) => typeof err?.type === "string" && err.type.startsWith("Stripe"),
    status: () => 502,
    body: faultBody,
  },
  {
    is: (err) => Boolean(err?.statusCode), // AppError, body-parser and other http errors
    status: (err) => err.statusCode,
    body: (err) => ({ error: err.message, ...(err.details && { details: err.details }) }),
  },
  {
    is: () => true, // anything unexpected
    status: () => 500,
    body: faultBody,
  },
];

const kindOf = (err) => ERROR_KINDS.find((kind) => kind.is(err));

/** The HTTP status the API answers `err` with. */
function errorStatus(err) {
  return kindOf(err).status(err);
}

// The configured environment, read when an error is answered: monitoring loads this module at
// preload, before config may be loaded (it refuses to load without production's settings)
const configuredForProduction = () => require("../config").env === "production";

/**
 * The status and JSON body the API answers `err` with. In production (the configured environment,
 * unless `production` says otherwise) an unexpected error's message is not sent.
 */
function errorResponse(err, { production = configuredForProduction() } = {}) {
  const kind = kindOf(err);
  return { status: kind.status(err), body: kind.body(err, { production }) };
}

module.exports = { errorStatus, errorResponse };
