/**
 * Consent records (backend#40): the proof of what a player agreed to or declined, and when.
 * Records are append-only: a change of mind is a new record, never an edit.
 */
const { clientIp } = require("../utils/clientIp");

/** Where a consent was given and from what device, stored with every record. */
function requestContext(req) {
  return { ip: clientIp(req) || null, userAgent: req.get("user-agent") || null };
}

/**
 * Store one record per consent the player was offered, granted or not.
 * `db` is the Prisma client or the transaction the consents are part of.
 */
async function recordConsents(db, userId, consents, { source, ip, userAgent }) {
  await db.consentRecord.createMany({
    data: consents.map(({ type, version, granted, wording }) => ({
      userId, type, version, granted, source, wording: wording ?? null, ip, userAgent,
    })),
  });
}

module.exports = { requestContext, recordConsents };
