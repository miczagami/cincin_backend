/**
 * Consent records (backend#40): what a player agreed to at sign-up, the current Terms and Privacy
 * Policy versions they have accepted, and their marketing opt-ins.
 */
const { startServer, client, createUser, connectSocket, faultWrites, clearWriteFault, prisma, PASSWORD } = require("./helpers");
const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = require("jose");
const config = require("../../src/config");
const { PROVIDERS } = require("../../src/services/socialAuthService");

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
    // Only consent to the ID check names a provider and region
    expect(records.map(({ provider, region }) => ({ provider, region }))).toEqual(Array(3).fill({ provider: null, region: null }));
  });

  // The form always offers the marketing box: an app that leaves out an unticked box still offered it
  test("a sign-up that leaves out marketing email records it as offered and declined", async () => {
    const consents = agreed().filter((c) => c.type !== "marketing_email");
    const res = await api.post("/auth/signup", { email: newEmail("nomarketing"), password: PASSWORD, displayName: "No Box", consents });
    expect(res.status).toBe(201);

    const records = await recordsOf(res.body.user.id);
    expect(records.map(({ type, version, granted, source }) => ({ type, version, granted, source }))).toEqual(expect.arrayContaining([
      { type: "marketing_email", version: config.consent.versions.marketing_email, granted: false, source: "signup" },
    ]));
    expect(records).toHaveLength(3);
  });

  test("keeps the wording the app showed with the consent", async () => {
    const wording = "Send me news and offers by email. You can unsubscribe at any time.";
    const consents = agreed().map((c) => (c.type === "marketing_email" ? { ...c, wording } : c));
    const res = await api.post("/auth/signup", { email: newEmail("wording"), password: PASSWORD, displayName: "Worded", consents });

    const records = await recordsOf(res.body.user.id);
    expect(records.find((r) => r.type === "marketing_email").wording).toBe(wording);
    expect(records.find((r) => r.type === "terms").wording).toBeNull();
  });

  test("if the consents can't be stored, no account is created", async () => {
    const email = newEmail("unrecorded");
    await faultWrites({ op: "INSERT", table: "consent_records", where: "TRUE" });
    try {
      const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Unrecorded", consents: agreed() });
      expect(res.status).toBe(500);
    } finally {
      await clearWriteFault();
    }
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("more consents than a form could offer are refused as invalid", async () => {
    const email = newEmail("flood");
    const consents = [...agreed(), ...Array(10).fill(agreed()[2])];
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Flood", consents });
    expect(res.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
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

  // The player read Terms that have since changed: the app fetches the current ones and asks again
  test("agreeing to an older Terms version is answered consent_version_stale, naming the current one, and creates no account", async () => {
    const email = newEmail("stale");
    const consents = agreed().map((c) => (c.type === "terms" ? { ...c, version: "terms-2020-01-01" } : c));
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Stale", consents });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_version_stale",
      details: { required: [{ type: "terms", version: config.consent.versions.terms }] },
    });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  // Only the wording at the configured version is published: a record of any other is proof of
  // nothing. The player saw wording that has since changed, so the app reloads and asks again.
  test("a marketing consent at a version that isn't the current one is answered consent_version_stale and creates no account", async () => {
    const email = newEmail("futuremarketing");
    const consents = agreed().map((c) => (c.type === "marketing_email" ? { ...c, version: "marketing-email-2099-01-01" } : c));
    const res = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "Future", consents });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_version_stale",
      details: { required: [{ type: "marketing_email", version: config.consent.versions.marketing_email }] },
    });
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
    // That app showed no marketing box, so there is nothing to prove was offered
    expect(await recordsOf(res.body.user.id)).toEqual([]);
  });

  test.each([
    ["of an unknown type", { type: "newsletter", version: "v1", granted: true }],
    ["without a yes or no", { type: "marketing_email", version: "marketing-email-draft", granted: "yes" }],
    ["without a version", { type: "marketing_email", granted: false }],
    ["to the Terms with an empty version", { type: "terms", version: "", granted: true }],
    ["whose region isn't text", { type: "biometric_id_check", version: "biometric-draft", granted: true, region: 61 }],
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

describe("marketing preferences", () => {
  test("ticking marketing email at sign-up turns marketing email on, and leaving it unticked leaves it off", async () => {
    const ticked = await api.post("/auth/signup", {
      email: newEmail("ticked"), password: PASSWORD, displayName: "Ticked", consents: agreed({ marketingEmail: true }),
    });
    const unticked = await api.post("/auth/signup", {
      email: newEmail("unticked"), password: PASSWORD, displayName: "Unticked", consents: agreed(),
    });

    expect((await api.get("/users/me", { token: ticked.body.accessToken })).body.notifMarketingEmail).toBe(true);
    expect((await api.get("/users/me", { token: unticked.body.accessToken })).body.notifMarketingEmail).toBe(false);
  });
});

describe("marketing preferences in Settings", () => {
  test("turning marketing email on and then off writes a record each time", async () => {
    const user = await createUser();
    const token = await api.login(user.email);

    const on = await api.patch("/users/me/notifications", { notifMarketingEmail: true },
      { token, headers: { "user-agent": "CinCinTest/1.0" } });
    expect(on.body.notifMarketingEmail).toBe(true);
    const off = await api.patch("/users/me/notifications", { notifMarketingEmail: false }, { token });
    expect(off.body.notifMarketingEmail).toBe(false);

    const records = await recordsOf(user.id);
    expect(records.map(({ type, version, granted, source }) => ({ type, version, granted, source }))).toEqual([
      { type: "marketing_email", version: config.consent.versions.marketing_email, granted: true, source: "settings" },
      { type: "marketing_email", version: config.consent.versions.marketing_email, granted: false, source: "settings" },
    ]);
    expect(records[0]).toMatchObject({ userAgent: "CinCinTest/1.0", ip: expect.any(String) });
  });

  // Settings sends every preference on each save: a marketing choice the player didn't change is
  // no new consent, and recording it would stamp it with wording they were never shown
  test("saving another setting writes no record for marketing left as it was", async () => {
    const user = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { notifMarketingPush: true } });
    const token = await api.login(user.email);

    const res = await api.patch("/users/me/notifications",
      { notifGameInvites: false, notifMarketingEmail: false, notifMarketingPush: true }, { token });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ notifGameInvites: false, notifMarketingEmail: false, notifMarketingPush: true });
    expect(await recordsOf(user.id)).toEqual([]);
  });

  test("changing one marketing preference records only that one", async () => {
    const user = await createUser();
    const token = await api.login(user.email);

    await api.patch("/users/me/notifications", { notifMarketingEmail: false, notifMarketingPush: true }, { token });

    expect((await recordsOf(user.id)).map(({ type, granted }) => ({ type, granted })))
      .toEqual([{ type: "marketing_push", granted: true }]);
  });
});

describe("marketing preferences in onboarding", () => {
  test("the records say they came from onboarding", async () => {
    const user = await createUser();
    const token = await api.login(user.email);

    await api.patch("/users/me/notifications", { notifMarketingPush: true, notifMarketingEmail: true, source: "onboarding" }, { token });

    const records = await recordsOf(user.id);
    expect(records.map(({ type, granted, source }) => ({ type, granted, source }))).toEqual(expect.arrayContaining([
      { type: "marketing_email", granted: true, source: "onboarding" },
      { type: "marketing_push", granted: true, source: "onboarding" },
    ]));
    expect(records).toHaveLength(2);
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

  test("while consent is required, a player who hasn't accepted the current Terms can't open a live game connection", async () => {
    config.consent.required = true;
    const user = await createUser();
    const token = await api.login(user.email);

    const refused = await connectSocket(server.url, token).then((socket) => socket.close(), (err) => err);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).toBe("consent_required");
    expect(refused.data).toEqual({ required: [
      { type: "terms", version: config.consent.versions.terms },
      { type: "privacy_policy", version: config.consent.versions.privacy_policy },
    ] });
  });

  test("a player who has accepted the current documents opens a live game connection while consent is required", async () => {
    config.consent.required = true;
    const signup = await api.post("/auth/signup", {
      email: newEmail("socket"), password: PASSWORD, displayName: "Socket", consents: agreed(),
    });
    await prisma.user.update({ where: { id: signup.body.user.id }, data: { ageVerified: true } });

    const socket = await connectSocket(server.url, signup.body.accessToken);
    socket.close();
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

  test("withdrawing agreement to the Terms they accepted stops the player again", async () => {
    config.consent.required = true;
    const signup = await api.post("/auth/signup", {
      email: newEmail("withdrawn"), password: PASSWORD, displayName: "Withdrawn", consents: agreed(),
    });
    const token = signup.body.accessToken;

    const withdraw = await api.post("/consents", {
      consents: [{ type: "terms", version: config.consent.versions.terms, granted: false }],
    }, { token });
    expect(withdraw.status).toBe(200);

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
    expect(accept.body).toEqual({ recorded: 1 });
    expect((await api.get("/users/me", { token })).status).toBe(200);

    const records = await recordsOf(signup.body.user.id);
    expect(records.at(-1)).toMatchObject({ type: "terms", version: "terms-2027-01-01", granted: true, source: "consent_step" });
  });
});

describe("sharing data with partners", () => {
  // Sharing data is a new use of it, under Terms the player hasn't accepted; stopping it is not
  test("while consent is required, a player behind on the documents can't opt in, and is answered consent_required", async () => {
    config.consent.required = true;
    const user = await createUser({ tier: "PRO" });
    const token = await api.login(user.email);

    const res = await api.patch("/users/me/b2b-consent", { optIn: true }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_required",
      details: { required: [
        { type: "terms", version: config.consent.versions.terms },
        { type: "privacy_policy", version: config.consent.versions.privacy_policy },
      ] },
    });
    expect((await prisma.user.findUnique({ where: { id: user.id } })).b2bDataOptIn).toBe(false);
  });

  test("until consent is required, a player behind on the documents can still opt in", async () => {
    const user = await createUser({ tier: "PRO" });
    const token = await api.login(user.email);

    expect((await api.patch("/users/me/b2b-consent", { optIn: true }, { token })).status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).b2bDataOptIn).toBe(true);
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

  // A player who won't accept new Terms must still be able to stop paying
  describe("with a subscription", () => {
    let token;
    beforeEach(async () => {
      token = await api.login(user.email);
      config.consent.required = false; // subscribed before the new Terms were published
      expect((await api.post("/subscription/checkout", { plan: "monthly" }, { token })).status).toBe(200);
      config.consent.required = true;
    });

    test("see their subscription", async () => {
      const res = await api.get("/subscription/status", { token });
      expect(res.status).toBe(200);
    });

    test("cancel their subscription", async () => {
      expect((await api.post("/subscription/cancel", undefined, { token })).status).toBe(200);
      expect((await prisma.user.findUnique({ where: { id: user.id } })).subscriptionStatus).toBe("canceled");
    });

    test("open billing to manage it", async () => {
      expect((await api.post("/subscription/portal", undefined, { token })).status).toBe(200);
    });
  });

  test.each([["/users/me/export"], ["/users/me/export/csv"]])("take a copy of their data from %s", async (path) => {
    const token = await api.login(user.email);
    expect((await api.get(path, { token })).status).toBe(200);
  });

  test("turn marketing off", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { notifMarketingEmail: true, notifMarketingPush: true } });
    const token = await api.login(user.email);

    const res = await api.patch("/users/me/notifications", { notifMarketingEmail: false, notifMarketingPush: false }, { token });

    expect(res.status).toBe(200);
    expect(await prisma.user.findUnique({ where: { id: user.id } }))
      .toMatchObject({ notifMarketingEmail: false, notifMarketingPush: false });
  });

  // Marketing is a new use of their data, under documents they haven't accepted; stopping it is not
  // (decision 2026-12-03)
  test.each([["notifMarketingEmail"], ["notifMarketingPush"]])("not turn %s on, answered consent_required", async (field) => {
    const token = await api.login(user.email);

    const res = await api.patch("/users/me/notifications", { [field]: true, notifGameInvites: false }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_required",
      details: { required: [
        { type: "terms", version: config.consent.versions.terms },
        { type: "privacy_policy", version: config.consent.versions.privacy_policy },
      ] },
    });
    expect(await prisma.user.findUnique({ where: { id: user.id } }))
      .toMatchObject({ notifMarketingEmail: false, notifMarketingPush: false, notifGameInvites: true });
    expect(await recordsOf(user.id)).toEqual([]);
  });

  // Settings sends every preference on each save: marketing left on as it was is no opt-in
  test("change their other notification settings, marketing they already had on left as it was", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { notifMarketingPush: true } });
    const token = await api.login(user.email);

    const res = await api.patch("/users/me/notifications",
      { notifGameInvites: false, notifMarketingEmail: false, notifMarketingPush: true }, { token });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ notifGameInvites: false, notifMarketingEmail: false, notifMarketingPush: true });
  });

  test("withdraw a marketing consent from the agreement step", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { notifMarketingEmail: true } });
    const token = await api.login(user.email);

    const res = await api.post("/consents", {
      consents: [{ type: "marketing_email", version: config.consent.versions.marketing_email, granted: false }],
    }, { token });

    expect(res.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).notifMarketingEmail).toBe(false);
    expect((await recordsOf(user.id)).map(({ type, granted }) => ({ type, granted }))).toEqual([{ type: "marketing_email", granted: false }]);
  });

  test("not opt in to marketing from the agreement step, answered consent_required", async () => {
    const token = await api.login(user.email);

    const res = await api.post("/consents", {
      consents: [{ type: "marketing_push", version: config.consent.versions.marketing_push, granted: true }],
    }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_required",
      details: { required: [
        { type: "terms", version: config.consent.versions.terms },
        { type: "privacy_policy", version: config.consent.versions.privacy_policy },
      ] },
    });
    expect((await prisma.user.findUnique({ where: { id: user.id } })).notifMarketingPush).toBe(false);
    expect(await recordsOf(user.id)).toEqual([]);
  });

  // Once the documents in the same request are recorded, the player is no longer behind
  test("accept the current documents and opt in to marketing in one go", async () => {
    const token = await api.login(user.email);

    const res = await api.post("/consents", { consents: agreed({ marketingEmail: true }) }, { token });

    expect(res.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).notifMarketingEmail).toBe(true);
    expect(await recordsOf(user.id)).toHaveLength(3);
    expect((await api.get("/users/me", { token })).status).toBe(200);
  });

  test("not opt in to marketing while accepting only some of the documents, which are then not recorded either", async () => {
    const token = await api.login(user.email);

    const res = await api.post("/consents", { consents: [
      { type: "terms", version: config.consent.versions.terms, granted: true },
      { type: "marketing_email", version: config.consent.versions.marketing_email, granted: true },
    ] }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_required",
      details: { required: [{ type: "privacy_policy", version: config.consent.versions.privacy_policy }] },
    });
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toMatchObject({ termsVersion: null, notifMarketingEmail: false });
    expect(await recordsOf(user.id)).toEqual([]);
  });

  test("anonymise their data", async () => {
    const token = await api.login(user.email);
    expect((await api.post("/users/me/anonymise", undefined, { token })).status).toBe(200);
  });

  test("stop push notifications to a device", async () => {
    const token = await api.login(user.email);
    expect((await api.delete("/notifications/push-token", { token, body: { token: "device-token" } })).status).toBe(200);
  });

  test("stop sharing their data with partners", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { b2bDataOptIn: true } });
    const token = await api.login(user.email);
    expect((await api.patch("/users/me/b2b-consent", { optIn: false }, { token })).status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).b2bDataOptIn).toBe(false);
  });
});

describe("giving consents when signed in", () => {
  test("a request with no consents is refused as invalid", async () => {
    const user = await createUser();
    const token = await api.login(user.email);
    expect((await api.post("/consents", {}, { token })).status).toBe(400);
  });

  test("consent to the ID check is stored with the age-check provider and the region", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    const res = await api.post("/consents", {
      source: "age_check",
      consents: [{ type: "biometric_id_check", version: config.consent.versions.biometric_id_check, granted: true, region: "au" }],
    }, { token });
    expect(res.status).toBe(200);

    const [record] = await recordsOf(user.id);
    expect(record).toMatchObject({
      type: "biometric_id_check", version: config.consent.versions.biometric_id_check, granted: true,
      source: "age_check", provider: config.ageVerifyProvider, region: "AU",
    });
  });

  test("consents said to come from an unknown place are refused as invalid", async () => {
    const user = await createUser();
    const token = await api.login(user.email);
    const res = await api.post("/consents", {
      source: "signup",
      consents: [{ type: "marketing_push", version: config.consent.versions.marketing_push, granted: true }],
    }, { token });
    expect(res.status).toBe(400);
    expect(await recordsOf(user.id)).toEqual([]);
  });

  test.each([
    ["accepting the documents", (token) => api.post("/consents", { consents: agreed() }, { token })],
    ["a change in Settings", (token) => api.patch("/users/me/notifications", { notifMarketingEmail: true }, { token })],
  ])("if %s can't be saved on the player, no record of it is kept", async (_label, send) => {
    const user = await createUser();
    const token = await api.login(user.email);
    await faultWrites({ op: "UPDATE", table: "users", where: `NEW.id = '${user.id}'` });
    try {
      expect((await send(token)).status).toBe(500);
    } finally {
      await clearWriteFault();
    }
    expect(await recordsOf(user.id)).toEqual([]);
  });

  // Otherwise a player could accept Terms not yet published, and skip them once they are
  test("accepting a Terms version that isn't the current one is answered consent_version_stale, and records nothing", async () => {
    config.consent.required = true;
    const user = await createUser();
    const token = await api.login(user.email);

    const res = await api.post("/consents", {
      consents: [{ type: "terms", version: "terms-2099-01-01", granted: true }],
    }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_version_stale",
      details: { required: [{ type: "terms", version: config.consent.versions.terms }] },
    });
    expect(await recordsOf(user.id)).toEqual([]);
    config.consent.versions.terms = "terms-2099-01-01";
    expect((await api.get("/users/me", { token })).status).toBe(409);
  });

  test.each([
    ["marketing push", "marketing_push", "marketing-push-2020-01-01", undefined],
    ["the ID check", "biometric_id_check", "biometric-2020-01-01", "age_check"],
  ])("consent to %s at wording that isn't the current one is answered consent_version_stale, and records nothing", async (_label, type, version, source) => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);

    const res = await api.post("/consents", { source, consents: [{ type, version, granted: true, region: "au" }] }, { token });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "consent_version_stale", details: { required: [{ type, version: config.consent.versions[type] }] } });
    expect(await recordsOf(user.id)).toEqual([]);
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toMatchObject({ notifMarketingPush: false });
  });

  test("opting in to marketing push turns it on", async () => {
    const user = await createUser();
    const token = await api.login(user.email);
    const res = await api.post("/consents", {
      consents: [{ type: "marketing_push", version: config.consent.versions.marketing_push, granted: true }],
    }, { token });
    expect(res.status).toBe(200);
    expect((await api.get("/users/me", { token })).body).toMatchObject({ notifMarketingPush: true, notifMarketingEmail: false });
  });
});

describe("Apple and Google sign-up", () => {
  const GOOGLE_CLIENT = "google-consent-test";
  let key;
  const originalJwks = PROVIDERS.GOOGLE.jwks;
  const originalClients = config.social.googleClientIds;

  beforeAll(async () => {
    key = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(key.publicKey)), kid: "consent-test", alg: "RS256" };
    PROVIDERS.GOOGLE.jwks = createLocalJWKSet({ keys: [jwk] });
    config.social.googleClientIds = [GOOGLE_CLIENT];
  });
  afterAll(() => {
    PROVIDERS.GOOGLE.jwks = originalJwks;
    config.social.googleClientIds = originalClients;
  });

  /** A Google ID token for a new Google account, as the app gets it from Google. */
  function googleToken(email, sub = `google-${email}`) {
    return new SignJWT({ email, email_verified: true, name: "Google Taster" })
      .setProtectedHeader({ alg: "RS256", kid: "consent-test" })
      .setSubject(sub)
      .setIssuer("https://accounts.google.com")
      .setAudience(GOOGLE_CLIENT)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(key.privateKey);
  }

  // As for Apple (#55): the app finishes the sign-up from its agreement step (tests/integration/socialSignUp.test.js)
  test("while consent is required, a new Google account that sends no consents gets a sign-up token and is not created", async () => {
    config.consent.required = true;
    const email = newEmail("google");
    const res = await api.post("/auth/social", { provider: "GOOGLE", token: await googleToken(email) });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ needsConsent: true, signupToken: expect.any(String) });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("signing in again with the same Google token and the consents creates the account and records them", async () => {
    config.consent.required = true;
    const email = newEmail("google");
    const token = await googleToken(email);
    await api.post("/auth/social", { provider: "GOOGLE", token });

    const res = await api.post("/auth/social", { provider: "GOOGLE", token, consents: agreed() },
      { headers: { "user-agent": "CinCinTest/1.0" } });
    expect(res.status).toBe(200);

    const records = await recordsOf(res.body.user.id);
    expect(records.map(({ type, granted, source, userAgent }) => ({ type, granted, source, userAgent }))).toEqual(expect.arrayContaining([
      { type: "terms", granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
      { type: "privacy_policy", granted: true, source: "signup", userAgent: "CinCinTest/1.0" },
      { type: "marketing_email", granted: false, source: "signup", userAgent: "CinCinTest/1.0" },
    ]));
    expect(records).toHaveLength(3);
    expect((await api.get("/users/me", { token: res.body.accessToken })).status).toBe(200);
  });

  test("a Google sign-up that leaves out marketing email records it as offered and declined", async () => {
    const consents = agreed().filter((c) => c.type !== "marketing_email");
    const res = await api.post("/auth/social", { provider: "GOOGLE", token: await googleToken(newEmail("googlenobox")), consents });
    expect(res.status).toBe(200);

    const records = await recordsOf(res.body.user.id);
    expect(records.find((r) => r.type === "marketing_email")).toMatchObject({ granted: false, source: "signup" });
  });

  test("if the consents can't be stored, no Google account is created", async () => {
    const email = newEmail("googleunrecorded");
    await faultWrites({ op: "INSERT", table: "consent_records", where: "TRUE" });
    try {
      const res = await api.post("/auth/social", { provider: "GOOGLE", token: await googleToken(email), consents: agreed() });
      expect(res.status).toBe(500);
    } finally {
      await clearWriteFault();
    }
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("a Google sign-up agreeing to an older Privacy Policy is answered consent_version_stale and not created", async () => {
    const email = newEmail("googlestale");
    const consents = agreed().map((c) => (c.type === "privacy_policy" ? { ...c, version: "privacy-2020-01-01" } : c));
    const res = await api.post("/auth/social", { provider: "GOOGLE", token: await googleToken(email), consents });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_version_stale",
      details: { required: [{ type: "privacy_policy", version: config.consent.versions.privacy_policy }] },
    });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("a Google sign-up with marketing at wording that isn't the current one is answered consent_version_stale and not created", async () => {
    const email = newEmail("googlestalemarketing");
    const consents = agreed({ marketingEmail: true }).map((c) => (c.type === "marketing_email" ? { ...c, version: "marketing-email-2020-01-01" } : c));
    const res = await api.post("/auth/social", { provider: "GOOGLE", token: await googleToken(email), consents });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "consent_version_stale",
      details: { required: [{ type: "marketing_email", version: config.consent.versions.marketing_email }] },
    });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  test("a returning Google player signs in without sending consents", async () => {
    const email = newEmail("returning");
    const token = await googleToken(email);
    expect((await api.post("/auth/social", { provider: "GOOGLE", token, consents: agreed() })).status).toBe(200);

    config.consent.required = true;
    const again = await api.post("/auth/social", { provider: "GOOGLE", token });
    expect(again.status).toBe(200);
    expect(again.body.accessToken).toBeDefined();
  });

  test("a consent of an unknown type is refused as invalid", async () => {
    const email = newEmail("googleinvalid");
    const res = await api.post("/auth/social", {
      provider: "GOOGLE", token: await googleToken(email),
      consents: [...agreed(), { type: "newsletter", version: "v1", granted: true }],
    });
    expect(res.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});
