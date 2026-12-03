/**
 * The one place that says which documents a signed-in player must still accept before going on
 * (backend#40): nothing while consent isn't required, otherwise each one not held at its current version.
 */
const config = require("../src/config");
const { documentsStillRequired } = require("../src/services/consentService");

const originalConsent = structuredClone(config.consent);
afterEach(() => { config.consent = structuredClone(originalConsent); });

const { versions } = config.consent;
const current = { termsVersion: versions.terms, privacyVersion: versions.privacy_policy };

test("while consent is required, names each document not held at its current version", () => {
  config.consent.required = true;
  expect(documentsStillRequired({ termsVersion: null, privacyVersion: "privacy-2020-01-01" })).toEqual([
    { type: "terms", version: versions.terms },
    { type: "privacy_policy", version: versions.privacy_policy },
  ]);
  expect(documentsStillRequired({ ...current, termsVersion: "terms-2020-01-01" })).toEqual([{ type: "terms", version: versions.terms }]);
});

test("while consent is required, a player holding the current documents has nothing to accept", () => {
  config.consent.required = true;
  expect(documentsStillRequired(current)).toEqual([]);
});

test("until consent is required, nothing is asked of a player behind on the documents", () => {
  config.consent.required = false;
  expect(documentsStillRequired({ termsVersion: null, privacyVersion: null })).toEqual([]);
});
