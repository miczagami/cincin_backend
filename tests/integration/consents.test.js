/**
 * Consent records (backend#40): what a player agreed to at sign-up, the current Terms and Privacy
 * Policy versions they have accepted, and their marketing opt-ins.
 */
const { startServer, client, prisma, PASSWORD } = require("./helpers");
const config = require("../../src/config");

let server;
let api;
const originalConsent = structuredClone(config.consent);

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());
afterEach(() => {
  config.consent = structuredClone(originalConsent);
});

let counter = 0;
const newEmail = (label) => `${label}${Date.now()}${++counter}@test.com`;

/** The consents a sign-up form sends: both documents agreed at their current versions, marketing as given. */
function agreed({ marketingEmail = false } = {}) {
  const { versions } = config.consent;
  return [
    { type: "terms", version: versions.terms, granted: true },
    { type: "privacy_policy", version: versions.privacy_policy, granted: true },
    { type: "marketing_email", version: versions.marketing_email, granted: marketingEmail },
  ];
}

const recordsOf = (userId) =>
  prisma.consentRecord.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });

describe("email sign-up", () => {
  test("stores one record per consent offered, the unticked marketing box included", async () => {
    const res = await api.post("/auth/signup", {
      email: newEmail("consent"), password: PASSWORD, displayName: "Consenting Taster", consents: agreed(),
    }, { headers: { "user-agent": "CinCinTest/1.0" } });
    expect(res.status).toBe(201);

    const records = await recordsOf(res.body.user.id);
    expect(records.map(({ type, version, granted, source, userAgent }) => ({ type, version, granted, source, userAgent })))
      .toEqual(expect.arrayContaining([
        { type: "terms", version: config.consent.versions.terms, granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
        { type: "privacy_policy", version: config.consent.versions.privacy_policy, granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
        { type: "marketing_email", version: config.consent.versions.marketing_email, granted: false, source: "signup", userAgent: "CinCinTest/1.0" },
      ]));
    expect(records).toHaveLength(3);
    expect(records[0].ip).toBeTruthy();
  });
});
