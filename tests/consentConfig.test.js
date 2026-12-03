/**
 * The current document versions and whether consent is required come from the environment
 * (backend#40), so publishing new Terms, or turning enforcement on, is a config change.
 */
jest.mock("dotenv", () => ({ config: jest.fn() })); // a local .env must not leak in

const SETTINGS = [
  "TERMS_VERSION", "PRIVACY_POLICY_VERSION", "MARKETING_EMAIL_CONSENT_VERSION",
  "MARKETING_PUSH_CONSENT_VERSION", "BIOMETRIC_CONSENT_VERSION", "CONSENT_REQUIRED",
];

/** Load config with the given consent settings (all others unset). */
function loadConfig(env) {
  const saved = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));
  SETTINGS.forEach((name) => delete process.env[name]);
  Object.assign(process.env, env);
  try {
    let config;
    jest.isolateModules(() => { config = require("../src/config"); });
    return config;
  } finally {
    SETTINGS.forEach((name) => (saved[name] === undefined ? delete process.env[name] : (process.env[name] = saved[name])));
  }
}

test("each version is read from its variable", () => {
  const { versions } = loadConfig({
    TERMS_VERSION: "terms-2026-12-01",
    PRIVACY_POLICY_VERSION: "privacy-2026-12-01",
    MARKETING_EMAIL_CONSENT_VERSION: "marketing-email-2026-12-01",
    MARKETING_PUSH_CONSENT_VERSION: "marketing-push-2026-12-01",
    BIOMETRIC_CONSENT_VERSION: "biometric-2026-12-01",
  }).consent;
  expect(versions).toEqual({
    terms: "terms-2026-12-01",
    privacy_policy: "privacy-2026-12-01",
    marketing_email: "marketing-email-2026-12-01",
    marketing_push: "marketing-push-2026-12-01",
    biometric_id_check: "biometric-2026-12-01",
  });
});

test("without the variables, every version still has a value, so sign-up works on a fresh machine", () => {
  const { versions } = loadConfig({}).consent;
  for (const version of Object.values(versions)) expect(version).toEqual(expect.stringMatching(/.+/));
  expect(Object.keys(versions)).toHaveLength(5);
});

test("consent is required only when CONSENT_REQUIRED is true", () => {
  expect(loadConfig({}).consent.required).toBe(false);
  expect(loadConfig({ CONSENT_REQUIRED: "false" }).consent.required).toBe(false);
  expect(loadConfig({ CONSENT_REQUIRED: "true" }).consent.required).toBe(true);
});
