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

  test("keeps the wording the app showed with the consent", async () => {
    const wording = "Send me news and offers by email. You can unsubscribe at any time.";
    const consents = agreed().map((c) => (c.type === "marketing_email" ? { ...c, wording } : c));
    const res = await api.post("/auth/signup", { email: newEmail("wording"), password: PASSWORD, displayName: "Worded", consents });

    const records = await recordsOf(res.body.user.id);
    expect(records.find((r) => r.type === "marketing_email").wording).toBe(wording);
    expect(records.find((r) => r.type === "terms").wording).toBeNull();
  });

  test("declining the Terms creates no account", async () => {
    const email = newEmail("declined");
    const consents = agreed().map((c) => (c.type === "terms" ? { ...c, granted: false } : c));
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Declined", consents });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: "consent_required",
      details: { required: [{ type: "terms", version: config.consent.versions.terms }] },
    });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("leaving out the Privacy Policy creates no account", async () => {
    const email = newEmail("noprivacy");
    const consents = agreed().filter((c) => c.type !== "privacy_policy");
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "No Privacy", consents });

    expect(res.status).toBe(409);
    expect(res.body.details.required).toEqual([{ type: "privacy_policy", version: config.consent.versions.privacy_policy }]);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("agreeing to an older Terms version creates no account", async () => {
    const email = newEmail("stale");
    const consents = agreed().map((c) => (c.type === "terms" ? { ...c, version: "terms-2020-01-01" } : c));
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Stale", consents });

    expect(res.status).toBe(409);
    expect(res.body.details.required).toEqual([{ type: "terms", version: config.consent.versions.terms }]);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("while consent is required, a sign-up that sends no consents creates no account", async () => {
    config.consent.required = true;
    const email = newEmail("noconsents");
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Old App" });

    expect(res.status).toBe(409);
    expect(res.body.details.required.map((r) => r.type)).toEqual(["terms", "privacy_policy"]);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("until consent is required, a sign-up from an app that sends no consents still creates the account", async () => {
    const res = await api.post("/auth/signup", { email: newEmail("oldapp"), password: PASSWORD, displayName: "Old App" });
    expect(res.status).toBe(201);
  });

  test.each([
    ["of an unknown type", { type: "newsletter", version: "v1", granted: true }],
    ["without a yes or no", { type: "marketing_email", version: "marketing-email-draft", granted: "yes" }],
    ["without a version", { type: "marketing_email", granted: false }],
    ["whose wording isn't text", { type: "marketing_email", version: "marketing-email-draft", granted: false, wording: ["Send me offers"] }],
  ])("a consent %s is refused as invalid", async (_label, consent) => {
    const email = newEmail("invalid");
    const res = await api.post("/auth/signup", {
      email, password: PASSWORD, displayName: "Invalid", consents: [...agreed().slice(0, 2), consent],
    });
    expect(res.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});
