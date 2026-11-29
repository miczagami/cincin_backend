/**
 * The HTTP status the API answers an error with. Shared by the REST error handler and
 * error monitoring, so a 4xx answer is never reported as a fault, and a 5xx always is.
 */
function errorStatus(err) {
  if (err?.code === "P2002") return 409; // Prisma: unique constraint
  if (err?.code === "P2025") return 404; // Prisma: record not found
  if (err?.type === "validation") return 400; // express-validator, via the validate middleware
  return err?.statusCode || 500; // AppError, body-parser and other http errors
}

module.exports = { errorStatus };
