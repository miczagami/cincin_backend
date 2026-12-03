/**
 * Consent records (backend#40): the proof of what a player agreed to or declined, and when.
 * Records are append-only: a change of mind is a new record, never an edit.
 */
const config = require("../config");
const { AppError } = require("../utils/helpers");
const { clientIp } = require("../utils/clientIp");

// The documents a player must accept, at their current versions, to have an account
const DOCUMENTS = ["terms", "privacy_policy"];
// Where User keeps the version of each document the player last accepted
const ACCEPTED_VERSION_FIELD = { terms: "termsVersion", privacy_policy: "privacyVersion" };

/** Where a consent was given and from what device, stored with every record. */
function requestContext(req) {
  return { ip: clientIp(req) || null, userAgent: req.get("user-agent") || null };
}

/**
 * Store one record per consent the player was offered, granted or not, and note on the player the
 * version of each document they accepted. `db` is the Prisma client or the transaction the consents are part of.
 */
async function recordConsents(db, userId, consents, { source, ip, userAgent }) {
  await db.consentRecord.createMany({
    data: consents.map(({ type, version, granted, wording }) => ({
      userId, type, version, granted, source, wording: wording ?? null, ip, userAgent,
    })),
  });

  const accepted = {};
  for (const { type, version, granted } of consents) {
    if (DOCUMENTS.includes(type) && granted) {
      accepted[ACCEPTED_VERSION_FIELD[type]] = version;
    }
  }
  if (Object.keys(accepted).length) await db.user.update({ where: { id: userId }, data: accepted });
}

/**
 * Refuse a sign-up that hasn't agreed to every document (`consents` undefined: none sent). The 409 names what to show again, so the
 * app can put the player back on the agreement step.
 */
function requireDocumentsAgreed(consents) {
  // An app from before the agreement step sends no consents: let it in until consent is required
  if (consents === undefined && !config.consent.required) return;
  const { versions } = config.consent;
  const required = DOCUMENTS
    .filter((type) => !(consents ?? []).some((c) => c.type === type && c.granted === true && c.version === versions[type]))
    .map((type) => ({ type, version: versions[type] }));
  if (required.length) throw new AppError("consent_required", 409, { required });
}

/**
 * The documents `user` hasn't accepted at their current versions, as [{ type, version }]: what a
 * signed-in player must agree to before using the API, while consent is required.
 */
function documentsToAccept(user) {
  const { versions } = config.consent;
  return DOCUMENTS
    .filter((type) => user[ACCEPTED_VERSION_FIELD[type]] !== versions[type])
    .map((type) => ({ type, version: versions[type] }));
}

module.exports = { requestContext, recordConsents, requireDocumentsAgreed, documentsToAccept };
