/**
 * Smoke: signup, email verification, sessions, password flows, age verification, security rejections.
 */
const { startServer, client, createUser, prisma, PASSWORD } = require("./helpers");
const notificationService = require("../../src/services/notificationService");
const { captureConsole } = require("../captureConsole");

let server;
let api;
const emailSpy = jest.spyOn(notificationService, "sendAccountEmail");
const lastLinkToken = () => new URL(emailSpy.mock.calls.at(-1)[1].actionUrl).searchParams.get("token");

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());
beforeEach(() => emailSpy.mockClear());

/** Run `fn` with every console level captured; returns its result and everything logged. */
async function withCapturedLogs(fn) {
  const captured = captureConsole();
  try {
    const result = await fn();
    return { result, output: captured.output() };
  } finally {
    captured.restore();
  }
}

describe("signup and email verification", () => {
  test("signup emails a link that verifies the account", async () => {
    const email = `signup${Date.now()}@test.com`;
    const signup = await api.post("/auth/signup", { email, password: PASSWORD, displayName: "New Taster" });
    expect(signup.status).toBe(201);
    expect(signup.body.user.emailVerified).toBe(false);
    expect(emailSpy).toHaveBeenCalledWith(email, expect.objectContaining({ type: "email_verification" }));

    const verify = await api.post("/auth/verify-email", { token: lastLinkToken() });
    expect(verify.status).toBe(200);

    const me = await api.get("/users/me", { token: signup.body.accessToken });
    expect(me.body.emailVerified).toBe(true);
  });

  test("the verification email is logged under the new user's ID, not their address", async () => {
    const email = `logged${Date.now()}@test.com`;
    const { result: signup, output } = await withCapturedLogs(() =>
      api.post("/auth/signup", { email, password: PASSWORD, displayName: "Logged Taster" }));
    expect(signup.status).toBe(201);
    expect(output).toContain(`user ${signup.body.user.id}`);
    expect(output).not.toContain(email);
  });

  test("resend sends a new link while unverified", async () => {
    const user = await createUser({ emailVerified: false });
    const token = await api.login(user.email);
    const res = await api.post("/auth/verify-email/resend", undefined, { token });
    expect(res.status).toBe(200);
    expect(emailSpy).toHaveBeenCalledWith(user.email, expect.anything());
  });

  test("a tampered link is rejected", async () => {
    const res = await api.post("/auth/verify-email", { token: "not-a-token" });
    expect(res.status).toBe(400);
  });
});

describe("sessions", () => {
  test("wrong password is rejected", async () => {
    const res = await api.post("/auth/login", { email: "host@test.com", password: "WrongPass1" });
    expect(res.status).toBe(401);
  });

  test("refresh issues a new access token; refresh tokens can't call the API", async () => {
    const login = await api.post("/auth/login", { email: "host@test.com", password: PASSWORD });
    const { accessToken, refreshToken } = login.body;

    expect((await api.get("/users/me", { token: accessToken })).status).toBe(200);
    expect((await api.get("/users/me", { token: refreshToken })).status).toBe(401);

    const refreshed = await api.post("/auth/refresh", { refreshToken });
    expect(refreshed.status).toBe(200);
    expect((await api.get("/users/me", { token: refreshed.body.accessToken })).status).toBe(200);
  });
});

describe("passwords", () => {
  test("change password", async () => {
    const user = await createUser();
    const token = await api.login(user.email);

    const wrong = await api.post("/auth/change-password", { currentPassword: "Nope1234", newPassword: "Changed123" }, { token });
    expect(wrong.status).toBe(401);

    const ok = await api.post("/auth/change-password", { currentPassword: PASSWORD, newPassword: "Changed123" }, { token });
    expect(ok.status).toBe(200);
    await expect(api.login(user.email, "Changed123")).resolves.toBeTruthy();
  });

  test("reset password via the emailed link, once", async () => {
    const user = await createUser();
    await api.post("/auth/password-reset/request", { email: user.email });
    expect(emailSpy).toHaveBeenCalledWith(user.email, expect.objectContaining({ type: "password_reset" }));
    const token = lastLinkToken();

    const reset = await api.post("/auth/password-reset", { token, newPassword: "ResetPass9" });
    expect(reset.status).toBe(200);
    await expect(api.login(user.email, "ResetPass9")).resolves.toBeTruthy();

    const reuse = await api.post("/auth/password-reset", { token, newPassword: "Another123" });
    expect(reuse.status).toBe(400);
  });

  test("the reset email is logged under the user's ID, not their address", async () => {
    const user = await createUser();
    const { result: res, output } = await withCapturedLogs(() =>
      api.post("/auth/password-reset/request", { email: user.email }));
    expect(res.status).toBe(200);
    expect(output).toContain(`user ${user.id}`);
    expect(output).not.toContain(user.email);
  });

  test("reset request doesn't reveal unknown emails", async () => {
    const res = await api.post("/auth/password-reset/request", { email: "nobody-here@test.com" });
    expect(res.status).toBe(200);
    expect(emailSpy).not.toHaveBeenCalled();
  });
});

describe("age verification (mock provider)", () => {
  test("unverified users can't play", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    expect((await api.get("/scan/search?q=Penfolds", { token })).status).toBe(403);
  });

  test("a declared date of birth of age lets the player play, as self-declared", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);

    const res = await api.post("/auth/age-verify/declare", { dateOfBirth: "1990-01-15", region: "AU" }, { token });

    expect(res.body).toEqual({ status: "verified" });
    expect((await api.get("/auth/age-verify/status", { token })).body).toMatchObject({ verified: true, method: "SELF_DECLARED", proofRequired: false });
    expect((await api.get("/scan/search?q=Penfolds", { token })).status).not.toBe(403);
  });

  test("a declared date of birth under age requires proof, keeps nothing and can't be retried", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    const underAge = `${new Date().getUTCFullYear() - 19}-01-01`; // 19 this year, 21 in the US

    expect((await api.post("/auth/age-verify/declare", { dateOfBirth: underAge, region: "US" }, { token })).body)
      .toEqual({ status: "proof_required" });
    expect((await api.post("/auth/age-verify/declare", { dateOfBirth: "1990-01-15", region: "AU" }, { token })).body)
      .toEqual({ status: "proof_required" });

    const stored = await prisma.user.findUnique({ where: { id: user.id } });
    expect(stored).toMatchObject({ ageVerified: false, ageProofRequired: "DECLARED_UNDER_AGE", dateOfBirth: null, ageVerifyRegion: null });
    expect((await api.get("/auth/age-verify/status", { token })).body).toMatchObject({ verified: false, proofRequired: true });
    expect((await api.get("/scan/search?q=Penfolds", { token })).status).toBe(403);
  });

  test("a declaration needs a real date and a known region", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    const declare = (body) => api.post("/auth/age-verify/declare", body, { token });

    expect((await declare({ dateOfBirth: "15/01/1990", region: "AU" })).status).toBe(400);
    expect((await declare({ dateOfBirth: "1990-02-30", region: "AU" })).status).toBe(400);
    expect((await declare({ dateOfBirth: "1990-01-15", region: "FR" })).status).toBe(400);
    expect((await declare({ dateOfBirth: "1990-01-15" })).status).toBe(400);
    expect((await prisma.user.findUnique({ where: { id: user.id } })).ageVerified).toBe(false);
  });

  test("only a player who must prove their age can start an ID check", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    expect((await api.post("/auth/age-verify/initiate", { region: "AU" }, { token })).status).toBe(409);
  });

  test("provider result maps to the user and enforces the region's age", async () => {
    const user = await createUser({ ageVerified: false });
    await prisma.user.update({ where: { id: user.id }, data: { ageProofRequired: "REPORTED" } });
    const token = await api.login(user.email);

    const initiate = await api.post("/auth/age-verify/initiate", { region: "US" }, { token });
    expect(initiate.status).toBe(200);
    const ref = initiate.body.checkId;

    const yearsAgo = (n) => new Date(Date.now() - n * 366 * 24 * 3600 * 1000).toISOString().slice(0, 10);

    const underage = await api.post("/auth/age-verify/webhook", { ref, dateOfBirth: yearsAgo(20) });
    expect(underage.body).toMatchObject({ passed: false });
    expect((await api.get("/auth/age-verify/status", { token })).body.verified).toBe(false);

    const ofAge = await api.post("/auth/age-verify/webhook", { ref, dateOfBirth: yearsAgo(30) });
    expect(ofAge.body).toMatchObject({ passed: true, userId: user.id });
    expect((await api.get("/auth/age-verify/status", { token })).body)
      .toMatchObject({ verified: true, method: "DOCUMENT_CHECK", proofRequired: false });
  });

  test("dev manual verification works with the mock provider", async () => {
    const user = await createUser({ ageVerified: false });
    const token = await api.login(user.email);
    const res = await api.post("/auth/age-verify/manual", { passed: true, dateOfBirth: "1990-01-15" }, { token });
    expect(res.body).toMatchObject({ passed: true });
    const stored = await prisma.user.findUnique({ where: { id: user.id } });
    expect(stored.ageVerified).toBe(true);
  });
});

describe("security rejections", () => {
  test("social login can't be forged from the request body", async () => {
    const res = await api.post("/auth/social", {
      provider: "GOOGLE", token: "forged", email: "host@test.com", socialProviderId: "x",
    });
    expect([401, 503]).toContain(res.status);
    expect(res.body.accessToken).toBeUndefined();
  });

  test("unsigned Stripe webhooks are rejected", async () => {
    const res = await api.post("/subscription/webhook", { type: "checkout.session.completed" });
    expect(res.status).toBe(503);
  });
});
