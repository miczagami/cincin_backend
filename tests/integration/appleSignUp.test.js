/**
 * Apple sign-up through the agreement step (backend#46). A first Apple sign-in that sends no consents
 * gets a short-lived, single-use sign-up token instead of an account: Apple's identity token expires
 * quickly and is meant to be verified once, so the app can't hold it while the player reads the
 * agreement step. The app then finishes the sign-up with the sign-up token and the consents.
 */
const { startServer, client, prisma } = require("./helpers");
const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = require("jose");
const config = require("../../src/config");
const { PROVIDERS } = require("../../src/services/socialAuthService");

const APPLE_CLIENT = "apple-signup-test";
let server;
let api;
let key;
const originalJwks = PROVIDERS.APPLE.jwks;
const originalClients = config.social.appleClientIds;
const originalConsent = structuredClone(config.consent);

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  key = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(key.publicKey)), kid: "apple-signup-test", alg: "RS256" };
  PROVIDERS.APPLE.jwks = createLocalJWKSet({ keys: [jwk] });
  config.social.appleClientIds = [APPLE_CLIENT];
});
afterAll(async () => {
  PROVIDERS.APPLE.jwks = originalJwks;
  config.social.appleClientIds = originalClients;
  await server.close();
});
afterEach(() => {
  jest.restoreAllMocks();
  config.consent = structuredClone(originalConsent);
});

let counter = 0;
const newEmail = (label) => `${label}${Date.now()}${++counter}@privaterelay.test`;

/** An Apple identity token for the Apple account `email`, as the app gets it from Apple. */
function appleToken(email, sub = `apple-${email}`) {
  return new SignJWT({ email, email_verified: "true" })
    .setProtectedHeader({ alg: "RS256", kid: "apple-signup-test" })
    .setSubject(sub)
    .setIssuer("https://appleid.apple.com")
    .setAudience(APPLE_CLIENT)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key.privateKey);
}

/** The consents the agreement step sends: both documents agreed at their current versions, marketing as given. */
function agreed({ marketingEmail = false } = {}) {
  const { versions } = config.consent;
  return [
    { type: "terms", version: versions.terms, granted: true },
    { type: "privacy_policy", version: versions.privacy_policy, granted: true },
    { type: "marketing_email", version: versions.marketing_email, granted: marketingEmail },
  ];
}

/** A first Apple sign-in that sends no consents: the sign-up token it gets back. */
async function startAppleSignUp(email) {
  const res = await api.post("/auth/social", { provider: "APPLE", token: await appleToken(email) });
  expect(res.status).toBe(200);
  return res.body.signupToken;
}

/** Move the server's clock (it runs in this process) `minutes` ahead. */
function minutesLater(minutes) {
  const now = Date.now();
  jest.spyOn(Date, "now").mockReturnValue(now + minutes * 60 * 1000);
}

describe("a first Apple sign-in", () => {
  test("without consents gets a sign-up token and creates no account", async () => {
    const email = newEmail("applenew");
    const res = await api.post("/auth/social", { provider: "APPLE", token: await appleToken(email) });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ needsConsent: true, signupToken: expect.any(String) });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("followed by consent within 10 minutes creates the account, with consent records", async () => {
    const email = newEmail("appleconsent");
    const signupToken = await startAppleSignUp(email);

    minutesLater(9);
    const res = await api.post("/auth/social/complete", { signupToken, consents: agreed({ marketingEmail: true }) },
      { headers: { "user-agent": "CinCinTest/1.0" } });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email, emailVerified: true });
    const user = await prisma.user.findUnique({ where: { email } });
    expect(user).toMatchObject({
      authProvider: "APPLE", socialProviderId: `apple-${email}`,
      termsVersion: config.consent.versions.terms, notifMarketingEmail: true,
    });
    const records = await prisma.consentRecord.findMany({ where: { userId: user.id } });
    expect(records.map(({ type, granted, source, userAgent }) => ({ type, granted, source, userAgent }))).toEqual(expect.arrayContaining([
      { type: "terms", granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
      { type: "privacy_policy", granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
      { type: "marketing_email", granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
    ]));
    expect(records).toHaveLength(3);

    jest.restoreAllMocks();
    expect((await api.get("/users/me", { token: res.body.accessToken })).status).toBe(200);
  });

  test("keeps the name the app sent with the first sign-in", async () => {
    const email = newEmail("applename");
    const first = await api.post("/auth/social", { provider: "APPLE", token: await appleToken(email), displayName: "Apple Taster" });

    const res = await api.post("/auth/social/complete", { signupToken: first.body.signupToken, consents: agreed() });

    expect(res.status).toBe(200);
    expect(res.body.user.displayName).toBe("Apple Taster");
  });

  test.each([
    ["sends no consents", undefined],
    ["declines the Terms", agreed().map((c) => (c.type === "terms" ? { ...c, granted: false } : c))],
  ])("finishing a sign-up that %s is answered consent_required and creates no account", async (_label, consents) => {
    const email = newEmail("applenoconsent");
    const signupToken = await startAppleSignUp(email);

    const res = await api.post("/auth/social/complete", { signupToken, consents });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("consent_required");
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});

describe("Apple sign-in in one step", () => {
  test("an existing Apple player signs in in one step, as today", async () => {
    const email = newEmail("applereturning");
    const signupToken = await startAppleSignUp(email);
    await api.post("/auth/social/complete", { signupToken, consents: agreed() });

    const res = await api.post("/auth/social", { provider: "APPLE", token: await appleToken(email) });

    expect(res.status).toBe(200);
    expect(res.body.signupToken).toBeUndefined();
    expect(res.body.user.email).toBe(email);
    expect((await api.get("/users/me", { token: res.body.accessToken })).status).toBe(200);
  });

  // An app from before the agreement step's sign-up token sends the consents with the Apple token
  test("a new Apple identity that sends the consents is created in one call", async () => {
    const email = newEmail("appleonecall");
    const res = await api.post("/auth/social", { provider: "APPLE", token: await appleToken(email), consents: agreed() });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeDefined();
    const user = await prisma.user.findUnique({ where: { email } });
    expect(await prisma.consentRecord.count({ where: { userId: user.id } })).toBe(3);
  });
});
