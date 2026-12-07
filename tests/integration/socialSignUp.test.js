/**
 * Apple and Google sign-up through the agreement step (backend#46, #55). A first sign-in with a new
 * identity that sends no consents gets a short-lived, single-use sign-up token instead of an account:
 * Apple's identity token expires quickly and is meant to be verified once, and neither provider's
 * token should sit in the app while the player reads the agreement step. The app then finishes the
 * sign-up with the sign-up token and the consents. Every test runs for both providers.
 */
const {
  startServer, client, createUser, faultWrites, clearWriteFault, holdWrites, faultedWriteStarted, prisma,
} = require("./helpers");
const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = require("jose");
const config = require("../../src/config");
const { PROVIDERS } = require("../../src/services/socialAuthService");

// What each provider's ID token looks like, as the app gets it from the provider
const ISSUERS = {
  APPLE: {
    issuer: "https://appleid.apple.com", clientIds: "appleClientIds", client: "apple-signup-test",
    claims: (email) => ({ email, email_verified: "true" }), // Apple sends no name, and a string for email_verified
  },
  GOOGLE: {
    issuer: "https://accounts.google.com", clientIds: "googleClientIds", client: "google-signup-test",
    claims: (email) => ({ email, email_verified: true, name: "Google Taster" }),
  },
};

let server;
let api;
let key;
const originals = {
  jwks: { APPLE: PROVIDERS.APPLE.jwks, GOOGLE: PROVIDERS.GOOGLE.jwks },
  clients: { appleClientIds: config.social.appleClientIds, googleClientIds: config.social.googleClientIds },
};
const originalConsent = structuredClone(config.consent);

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  key = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(key.publicKey)), kid: "social-signup-test", alg: "RS256" };
  for (const [provider, { clientIds, client: id }] of Object.entries(ISSUERS)) {
    PROVIDERS[provider].jwks = createLocalJWKSet({ keys: [jwk] });
    config.social[clientIds] = [id];
  }
});
afterAll(async () => {
  for (const provider of Object.keys(ISSUERS)) PROVIDERS[provider].jwks = originals.jwks[provider];
  Object.assign(config.social, originals.clients);
  await server.close();
});
afterEach(() => {
  jest.restoreAllMocks();
  config.consent = structuredClone(originalConsent);
});

let counter = 0;
const newEmail = (label) => `${label}${Date.now()}${++counter}@relay.test`;

/** An ID token from `provider` for its account `email`, as the app gets it from the provider. */
function idToken(provider, email, sub = `${provider.toLowerCase()}-${email}`) {
  const { issuer, client: audience, claims } = ISSUERS[provider];
  return new SignJWT(claims(email))
    .setProtectedHeader({ alg: "RS256", kid: "social-signup-test" })
    .setSubject(sub)
    .setIssuer(issuer)
    .setAudience(audience)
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

/** Resolves once `count` writes are waiting on a lock: a held write, or one waiting for a row it holds. */
async function writesWaiting(count, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ waiting }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (waiting >= count) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} writes to wait`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Move the server's clock (it runs in this process) `minutes` ahead. */
function minutesLater(minutes) {
  const now = Date.now();
  jest.spyOn(Date, "now").mockReturnValue(now + minutes * 60 * 1000);
}

describe.each(Object.keys(ISSUERS))("%s sign-up", (provider) => {
  /** A first sign-in with `provider` that sends no consents: the sign-up token it gets back. */
  async function startSignUp(email) {
    const res = await api.post("/auth/social", { provider, token: await idToken(provider, email) });
    expect(res.status).toBe(200);
    return res.body.signupToken;
  }

  describe("a first sign-in", () => {
    test("without consents gets a sign-up token and creates no account", async () => {
      const email = newEmail("new");
      const res = await api.post("/auth/social", { provider, token: await idToken(provider, email) });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ needsConsent: true, signupToken: expect.any(String) });
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
    });

    test("followed by consent within 10 minutes creates the account, with consent records", async () => {
      const email = newEmail("consent");
      const signupToken = await startSignUp(email);

      minutesLater(9);
      const res = await api.post("/auth/social/complete", { signupToken, consents: agreed({ marketingEmail: true }) },
        { headers: { "user-agent": "CinCinTest/1.0" } });

      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ email, emailVerified: true });
      const user = await prisma.user.findUnique({ where: { email } });
      expect(user).toMatchObject({
        authProvider: provider, socialProviderId: `${provider.toLowerCase()}-${email}`,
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
      const email = newEmail("name");
      const first = await api.post("/auth/social", { provider, token: await idToken(provider, email), displayName: "Picked Name" });

      const res = await api.post("/auth/social/complete", { signupToken: first.body.signupToken, consents: agreed() });

      expect(res.status).toBe(200);
      expect(res.body.user.displayName).toBe("Picked Name");
    });

    test.each([
      ["sends no consents", undefined],
      ["declines the Terms", agreed().map((c) => (c.type === "terms" ? { ...c, granted: false } : c))],
    ])("finishing a sign-up that %s is answered consent_required and creates no account", async (_label, consents) => {
      const email = newEmail("noconsent");
      const signupToken = await startSignUp(email);

      const res = await api.post("/auth/social/complete", { signupToken, consents });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("consent_required");
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
    });
  });

  describe("sign-in in one step", () => {
    test("an existing player signs in in one step, as today", async () => {
      const email = newEmail("returning");
      const signupToken = await startSignUp(email);
      await api.post("/auth/social/complete", { signupToken, consents: agreed() });

      const res = await api.post("/auth/social", { provider, token: await idToken(provider, email) });

      expect(res.status).toBe(200);
      expect(res.body.signupToken).toBeUndefined();
      expect(res.body.user.email).toBe(email);
      expect((await api.get("/users/me", { token: res.body.accessToken })).status).toBe(200);
    });

    // An app from before the agreement step's sign-up token sends the consents with the provider's token
    test("a new identity that sends the consents is created in one call", async () => {
      const email = newEmail("onecall");
      const res = await api.post("/auth/social", { provider, token: await idToken(provider, email), consents: agreed() });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeDefined();
      const user = await prisma.user.findUnique({ where: { email } });
      expect(await prisma.consentRecord.count({ where: { userId: user.id } })).toBe(3);
    });
  });

  describe("the sign-up token", () => {
    test("once used gets 401, and no second account is created", async () => {
      const email = newEmail("used");
      const signupToken = await startSignUp(email);
      expect((await api.post("/auth/social/complete", { signupToken, consents: agreed() })).status).toBe(200);

      const again = await api.post("/auth/social/complete", { signupToken, consents: agreed() });

      expect(again.status).toBe(401);
      expect(again.body.accessToken).toBeUndefined();
      expect(await prisma.user.count({ where: { email } })).toBe(1);
    });

    test("after 10 minutes gets 401, and no account is created", async () => {
      const email = newEmail("expired");
      const signupToken = await startSignUp(email);

      minutesLater(11);
      const res = await api.post("/auth/social/complete", { signupToken, consents: agreed() });

      expect(res.status).toBe(401);
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
    });

    test.each([
      ["one we didn't sign", "not-a-token"],
      ["an access token", "access"],
      ["a refresh token", "refresh"],
    ])("%s in its place gets 401", async (_label, kind) => {
      const user = await createUser();
      const tokens = (await api.post("/auth/login", { email: user.email, password: "TestPass1" })).body;
      const signupToken = kind === "access" ? tokens.accessToken : kind === "refresh" ? tokens.refreshToken : kind;

      const res = await api.post("/auth/social/complete", { signupToken, consents: agreed() });

      expect(res.status).toBe(401);
      expect(res.body.accessToken).toBeUndefined();
    });

    // The first sign-up's account is held mid-write, so the second comes while it is still running
    test("used twice at once creates one account, and the other gets 401", async () => {
      const email = newEmail("raced");
      const signupToken = await startSignUp(email);
      const release = await holdWrites({ op: "INSERT", table: "users", where: `NEW.email = '${email}'` });
      let results;
      try {
        const first = api.post("/auth/social/complete", { signupToken, consents: agreed() });
        await faultedWriteStarted();
        const second = api.post("/auth/social/complete", { signupToken, consents: agreed() });
        await writesWaiting(2);
        await release();
        results = await Promise.all([first, second]);
      } finally {
        await clearWriteFault();
      }

      expect(results.map((r) => r.status)).toEqual([200, 401]);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
    });

    test("with a stale Terms version gets consent_version_stale and stays unused, so the player can agree to the current one", async () => {
      const email = newEmail("stale");
      const signupToken = await startSignUp(email);
      const stale = agreed().map((c) => (c.type === "terms" ? { ...c, version: "terms-2020-01-01" } : c));

      const res = await api.post("/auth/social/complete", { signupToken, consents: stale });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "consent_version_stale", details: { required: [{ type: "terms", version: config.consent.versions.terms }] } });
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();

      expect((await api.post("/auth/social/complete", { signupToken, consents: agreed() })).status).toBe(200);
    });

    test("if the consents can't be stored, no account is created and the token stays unused", async () => {
      const email = newEmail("unrecorded");
      const signupToken = await startSignUp(email);
      await faultWrites({ op: "INSERT", table: "consent_records", where: "TRUE" });
      try {
        expect((await api.post("/auth/social/complete", { signupToken, consents: agreed() })).status).toBe(500);
      } finally {
        await clearWriteFault();
      }
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();

      expect((await api.post("/auth/social/complete", { signupToken, consents: agreed() })).status).toBe(200);
    });

    // Two devices signing up the same account: the second finds the account the first created
    test("of an account that got its account meanwhile signs that account in", async () => {
      const email = newEmail("twodevices");
      const phone = await startSignUp(email);
      const tablet = await startSignUp(email);
      const first = await api.post("/auth/social/complete", { signupToken: phone, consents: agreed() });

      const res = await api.post("/auth/social/complete", { signupToken: tablet, consents: agreed() });

      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(first.body.user.id);
      expect((await api.get("/users/me", { token: res.body.accessToken })).status).toBe(200);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
    });

    // As above, but the two finish at once: the tablet's account write comes while the phone's is held
    test("of an account finished on two devices at once signs the second into the account the first created", async () => {
      const email = newEmail("twoatonce");
      const phone = await startSignUp(email);
      const tablet = await startSignUp(email);
      const release = await holdWrites({ op: "INSERT", table: "users", where: `NEW.email = '${email}'` });
      let results;
      try {
        const first = api.post("/auth/social/complete", { signupToken: phone, consents: agreed() });
        await faultedWriteStarted();
        const second = api.post("/auth/social/complete", { signupToken: tablet, consents: agreed() });
        await writesWaiting(2);
        await release();
        results = await Promise.all([first, second]);
      } finally {
        await clearWriteFault();
      }

      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(results[1].body.user.id).toBe(results[0].body.user.id);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      // The tablet's token was used up signing in: it can't be used again
      expect((await api.post("/auth/social/complete", { signupToken: tablet, consents: agreed() })).status).toBe(401);
    });

    test("of an account deleted since it was issued gets 401", async () => {
      const email = newEmail("deleted");
      const phone = await startSignUp(email);
      const tablet = await startSignUp(email);
      const first = await api.post("/auth/social/complete", { signupToken: phone, consents: agreed() });
      await prisma.user.update({ where: { id: first.body.user.id }, data: { deletedAt: new Date() } });

      const res = await api.post("/auth/social/complete", { signupToken: tablet, consents: agreed() });

      expect(res.status).toBe(401);
      expect(res.body.accessToken).toBeUndefined();
    });

    // Only a token that hasn't expired needs remembering as used: its signature check refuses it after
    test("used tokens are forgotten once they have expired", async () => {
      await prisma.usedSignUpToken.create({ data: { jti: `expired-${Date.now()}`, expiresAt: new Date(Date.now() - 1000) } });
      const signupToken = await startSignUp(newEmail("housekeeping"));

      await api.post("/auth/social/complete", { signupToken, consents: agreed() });

      expect(await prisma.usedSignUpToken.count({ where: { expiresAt: { lt: new Date() } } })).toBe(0);
      expect(await prisma.usedSignUpToken.count()).toBeGreaterThan(0);
    });
  });

  describe("the sign-up token is only for finishing a sign-up", () => {
    test("it doesn't authenticate a request as an access token", async () => {
      const signupToken = await startSignUp(newEmail("asaccess"));

      expect((await api.get("/users/me", { token: signupToken })).status).toBe(401);
    });

    test("it can't be refreshed into a session", async () => {
      const signupToken = await startSignUp(newEmail("asrefresh"));

      const res = await api.post("/auth/refresh", { refreshToken: signupToken });

      expect(res.status).toBe(401);
      expect(res.body.accessToken).toBeUndefined();
    });
  });
});

// Google gives the player's name in its ID token: an account made through the agreement step takes
// it as its display name, as one made in a single call does, unless the app sent a name of its own
test("a Google sign-up finished through the agreement step takes the name Google gives", async () => {
  const email = newEmail("googlename");
  const first = await api.post("/auth/social", { provider: "GOOGLE", token: await idToken("GOOGLE", email) });

  const res = await api.post("/auth/social/complete", { signupToken: first.body.signupToken, consents: agreed() });

  expect(res.status).toBe(200);
  expect(res.body.user.displayName).toBe("Google Taster");
});
