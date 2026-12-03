/**
 * Consent records (backend#40): the proof of what a player agreed to or declined, and when.
 * Records are append-only: a change of mind is a new record, never an edit. Only the account purge
 * changes them, to erase what they hold about a deleted player (eraseConsentPersonalData).
 */
const config = require("../config");
const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const { clientIp } = require("../utils/clientIp");
const { getSetting } = require("./settingsService");

// The documents a player must accept, at their current versions, to have an account
const DOCUMENTS = ["terms", "privacy_policy"];
// Where User keeps the version of each document the player last accepted
const ACCEPTED_VERSION_FIELD = { terms: "termsVersion", privacy_policy: "privacyVersion" };
// The preference each marketing consent turns on or off
const MARKETING_PREFERENCE = { marketing_email: "notifMarketingEmail", marketing_push: "notifMarketingPush" };

// Where in the app a consent was given, stored as each record's source
const SOURCES = {
  signup: "signup", // the sign-up form, or the agreement step finishing an Apple/Google sign-up
  consentStep: "consent_step", // the agreement step a signed-in player is sent back to
  ageCheck: "age_check", // the age check's consent screen
  onboarding: "onboarding", // the notifications screen in onboarding
  settings: "settings", // Settings
  unsubscribeLink: "unsubscribe_link", // the unsubscribe link in an email (#41)
};
// The sources a signed-in player may name when giving consents (POST /api/consents)
const GIVEN_SOURCES = [SOURCES.consentStep, SOURCES.ageCheck];

/** Where a consent was given and from what device, stored with every record. */
function requestContext(req) {
  return { ip: clientIp(req), userAgent: req.get("user-agent") };
}

/**
 * Store one record per consent the player was offered, granted or not, and note on the player the
 * version of each document they accepted and the marketing they opted in to or out of. `db` is the Prisma client or the transaction the consents are part of.
 *
 * While consent is required, a player still behind on the documents once these consents are
 * recorded can't opt in to marketing (a new use of their data, under documents they haven't
 * accepted): 409 consent_required, naming what to accept, as on a gated route. Opting out always
 * works. Thrown after the writes, so `db` must be a transaction for nothing to be kept.
 */
async function recordConsents(db, userId, consents, { source, ip, userAgent }) {
  await db.consentRecord.createMany({
    data: consents.map(({ type, version, granted, wording, region }) => ({
      userId, type, version, granted, source, wording: wording ?? null, ip, userAgent,
      // Consent to the ID check is consent to this provider checking the player's ID for this region
      ...(type === "biometric_id_check" && { provider: config.ageVerifyProvider, region: region?.toUpperCase() ?? null }),
    })),
  });

  const update = {};
  for (const { type, version, granted } of consents) {
    // Declining a document (only ever its current version) leaves the player holding none: having
    // withdrawn agreement, they are asked again while consent is required
    if (DOCUMENTS.includes(type)) update[ACCEPTED_VERSION_FIELD[type]] = granted ? version : null;
    if (MARKETING_PREFERENCE[type]) update[MARKETING_PREFERENCE[type]] = granted;
  }
  if (!Object.keys(update).length) return;
  const user = await db.user.update({ where: { id: userId }, data: update, select: { termsVersion: true, privacyVersion: true } });

  if (consents.some(({ type, granted }) => MARKETING_PREFERENCE[type] && granted)) {
    const required = documentsStillRequired(user);
    if (required.length) throw new AppError("consent_required", 409, { required });
  }
}

/**
 * A signed-in player gives or withdraws consents, from the agreement step (`source` consent_step)
 * or the age check's consent screen: the records and their effect on the player, together or not at all.
 */
function giveConsents(userId, consents, { source = SOURCES.consentStep, ...context }) {
  return prisma.$transaction((tx) => recordConsents(tx, userId, consents, { ...context, source }));
}

/**
 * Create an account (`data`, answering `select`) together with the consents its sign-up sent: the
 * account and the proof of what it agreed to exist together, or not at all. `first(tx)`, if given,
 * runs in the same transaction before the account is created, and is undone with it.
 */
function createWithConsents({ data, select }, consents, context, { first } = {}) {
  return prisma.$transaction(async (tx) => {
    if (first) await first(tx);
    const created = await tx.user.create({ data, select });
    await recordSignUpConsents(tx, created.id, consents, context);
    return created;
  });
}

/**
 * Store the consents a sign-up sent (`consents` undefined: an app from before the agreement step,
 * which offered none). The form always offers the marketing email box, unticked, so a sign-up that
 * leaves it out still records it as declined: the proof it was offered and not ticked.
 */
async function recordSignUpConsents(db, userId, consents, context) {
  if (!consents) return;
  const marketingEmailOffered = { type: "marketing_email", version: config.consent.versions.marketing_email, granted: false };
  const offered = consents.some((c) => c.type === "marketing_email") ? consents : [...consents, marketingEmailOffered];
  await recordConsents(db, userId, offered, { ...context, source: SOURCES.signup });
}

/**
 * Refuse a sign-up that hasn't agreed to every document (`consents` undefined: none sent). The 409 names what to show again, so the
 * app can put the player back on the agreement step.
 */
function requireDocumentsAgreed(consents) {
  // An app from before the agreement step sends no consents: let it in until consent is required
  if (consents === undefined && !getSetting("consentRequired")) return;
  const { versions } = config.consent;
  const required = DOCUMENTS
    .filter((type) => !(consents ?? []).some((c) => c.type === type && c.granted === true && c.version === versions[type]))
    .map((type) => ({ type, version: versions[type] }));
  if (required.length) throw new AppError("consent_required", 409, { required });
}

/**
 * Refuse consents to a version other than the current one, of a document or of a wording (marketing,
 * the ID check) (`consents` undefined: none sent): the player was shown something that has since
 * changed. The 409 names the current version of each such type, so the app fetches the current
 * versions and shows the step again. Nothing is recorded, so a version not yet published can't be
 * accepted early either.
 *
 * Versions are free text set by config (TERMS_VERSION…), with no order and no list of past ones,
 * so an older version can't be told from an unknown or future one: any other version counts as stale.
 */
function requireCurrentVersions(consents = []) {
  const { versions } = config.consent;
  const required = Object.keys(versions)
    .filter((type) => consents.some((c) => c.type === type && c.version !== versions[type]))
    .map((type) => ({ type, version: versions[type] }));
  if (required.length) throw new AppError("consent_version_stale", 409, { required });
}

/**
 * What a signed-in player (`user`: their termsVersion and privacyVersion) must still accept before
 * going on, as [{ type, version }]: each document not held at its current version while consent is
 * required, nothing while it isn't. The one check behind every consent_required a signed-in player gets.
 */
function documentsStillRequired(user) {
  if (!getSetting("consentRequired")) return [];
  const { versions } = config.consent;
  return DOCUMENTS
    .filter((type) => user[ACCEPTED_VERSION_FIELD[type]] !== versions[type])
    .map((type) => ({ type, version: versions[type] }));
}

/**
 * The marketing consents a change of notification preferences gives or withdraws, at the current
 * wording's version: { notifMarketingEmail: true } is a granted marketing_email consent. Only a
 * preference that differs from the player's `current` one is a change: Settings sends every
 * preference on each save, and re-recording an unchanged choice would stamp it with wording the
 * player was never shown.
 */
function marketingConsents(prefs, current) {
  return Object.entries(MARKETING_PREFERENCE)
    .filter(([, field]) => typeof prefs[field] === "boolean" && prefs[field] !== current[field])
    .map(([type, field]) => ({ type, version: config.consent.versions[type], granted: prefs[field] }));
}

/**
 * Erase what a deleted account's consent records hold about the player (account purge, #39): where
 * and on what device each consent was given, the wording shown, and the region an ID-check consent
 * was for. What was agreed to, at which version, with which provider, and when, stays as proof. The
 * one change records ever get. `tx`: the purge's transaction.
 */
async function eraseConsentPersonalData(tx, userId) {
  await tx.consentRecord.updateMany({ where: { userId }, data: { ip: null, userAgent: null, wording: null, region: null } });
}

module.exports = {
  DOCUMENTS, SOURCES, GIVEN_SOURCES, requestContext, recordConsents, giveConsents, createWithConsents,
  requireDocumentsAgreed, requireCurrentVersions, documentsStillRequired, marketingConsents, eraseConsentPersonalData,
};
