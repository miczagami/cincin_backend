/**
 * Consent records (backend#40): what a player agreed to at sign-up, the current Terms and Privacy
 * Policy versions they have accepted, and their marketing opt-ins.
 */
const { startServer, client, createUser, prisma, PASSWORD } = require("./helpers");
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

describe("players behind on the documents", () => {
  test("while consent is required, a player who hasn't accepted the current Terms is answered 409 consent_required", async () => {
    config.consent.required = true;
    const user = await createUser();
    const token = await api.login(user.email);

    const res = await api.get("/users/me", { token });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_required",
      details: { required: [
        { type: "terms", version: config.consent.versions.terms },
        { type: "privacy_policy", version: config.consent.versions.privacy_policy },
      ] },
    });
  });

  test("a player who signed up agreeing to the current documents is let through", async () => {
    config.consent.required = true;
    const signup = await api.post("/auth/signup", {
      email: newEmail("current"), password: PASSWORD, displayName: "Current", consents: agreed(),
    });
    expect((await api.get("/users/me", { token: signup.body.accessToken })).status).toBe(200);
  });

  test("until consent is required, a player who hasn't accepted the documents is let through", async () => {
    const user = await createUser();
    const token = await api.login(user.email);
    expect((await api.get("/users/me", { token })).status).toBe(200);
  });

  test("declining the new Terms keeps the player stopped", async () => {
    config.consent.required = true;
    const user = await createUser();
    const token = await api.login(user.email);

    const decline = await api.post("/consents", { consents: [
      { type: "terms", version: config.consent.versions.terms, granted: false },
      { type: "privacy_policy", version: config.consent.versions.privacy_policy, granted: true },
    ] }, { token });
    expect(decline.status).toBe(200);

    const res = await api.get("/users/me", { token });
    expect(res.status).toBe(409);
    expect(res.body.details.required).toEqual([{ type: "terms", version: config.consent.versions.terms }]);
  });

  test("bumping the Terms version stops the player with 409 until they accept the new one", async () => {
    config.consent.required = true;
    const signup = await api.post("/auth/signup", {
      email: newEmail("bumped"), password: PASSWORD, displayName: "Bumped", consents: agreed(),
    });
    const token = signup.body.accessToken;

    config.consent.versions.terms = "terms-2027-01-01";
    const stopped = await api.get("/users/me", { token });
    expect(stopped.status).toBe(409);
    expect(stopped.body.details.required).toEqual([{ type: "terms", version: "terms-2027-01-01" }]);

    const accept = await api.post("/consents", {
      consents: [{ type: "terms", version: "terms-2027-01-01", granted: true }],
    }, { token });
    expect(accept.status).toBe(200);
    expect((await api.get("/users/me", { token })).status).toBe(200);

    const records = await recordsOf(signup.body.user.id);
    expect(records.at(-1)).toMatchObject({ type: "terms", version: "terms-2027-01-01", granted: true, source: "consent_step" });
  });
});

describe("what a player behind on the documents can still do", () => {
  let user;
  beforeEach(async () => {
    config.consent.required = true;
    user = await createUser();
  });

  test("read the current versions, signed in or not", async () => {
    config.consent.versions.terms = "terms-2027-01-01";
    const token = await api.login(user.email);
    for (const opts of [{ token }, {}]) {
      const res = await api.get("/consents/current", opts);
      expect(res.status).toBe(200);
      expect(res.body.versions).toMatchObject({ terms: "terms-2027-01-01", privacy_policy: config.consent.versions.privacy_policy });
    }
  });

  test("refresh their tokens", async () => {
    const login = await api.post("/auth/login", { email: user.email, password: PASSWORD });
    const res = await api.post("/auth/refresh", { refreshToken: login.body.refreshToken });
    expect(res.status).toBe(200);
  });

  test("sign out", async () => {
    const token = await api.login(user.email);
    expect((await api.post("/auth/logout", undefined, { token })).status).toBe(200);
  });

  test("delete their account", async () => {
    const token = await api.login(user.email);
    expect((await api.delete("/users/me", { token })).status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).deletedAt).not.toBeNull();
  });
});

describe("giving consents when signed in", () => {
  test("a request with no consents is refused as invalid", async () => {
    const user = await createUser();
    const token = await api.login(user.email);
    expect((await api.post("/consents", {}, { token })).status).toBe(400);
  });
});
