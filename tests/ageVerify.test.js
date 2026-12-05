/**
 * Age verification: players declare their date of birth, and only a player who must prove their
 * age can start an ID check (ADR 0001). Webhooks are a trigger only, results are fetched from the
 * provider and mapped via the stored reference; dev shortcuts stay dev-only.
 */
const crypto = require("crypto");

jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));

const prisma = require("../src/config/database");
const config = require("../src/config");
const ageVerifyService = require("../src/services/ageVerifyService");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");
const { reportError } = require("../src/monitoring");
const { errorResponse } = require("../src/utils/errorStatus");
const { errorHandler } = require("../src/middleware/errorHandler");

const sentry = startRecordingSentry();
afterAll(() => sentry.stop());

const SECRET = "whsec_test";
const sign = (body) => crypto.createHmac("sha256", SECRET).update(body).digest("hex");
const yearsAgo = (n) => { const d = new Date(); d.setFullYear(d.getFullYear() - n); d.setDate(d.getDate() - 1); return d.toISOString().slice(0, 10); };

const completedEvent = Buffer.from(JSON.stringify({
  payload: { resource_type: "check", action: "check.completed", object: { id: "check-1", status: "complete" } },
}));

function mockOnfido({ result = "clear", applicantId = "applicant-1", dob = yearsAgo(30) } = {}) {
  global.fetch = jest.fn(async (url) => {
    if (url.endsWith("/checks/check-1")) return { ok: true, json: async () => ({ id: "check-1", applicant_id: applicantId, result }) };
    if (url.includes("/reports?check_id=check-1")) {
      return { ok: true, json: async () => ({ reports: [{ name: "document", properties: { date_of_birth: dob } }] }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  config.env = "development";
  config.ageVerifyProvider = "onfido";
  process.env.AGE_VERIFY_WEBHOOK_SECRET = SECRET;
  process.env.AGE_VERIFY_API_KEY = "key";
});
afterAll(() => { process.env = savedEnv; });

describe("a declared date of birth", () => {
  const declare = (dateOfBirth, region = "AU") => ageVerifyService.declareAge("user-1", { dateOfBirth, region });
  beforeEach(() => {
    prisma.user.findUnique.mockResolvedValue({ ageVerified: false, ageProofRequired: null });
    prisma.user.updateMany.mockResolvedValue({ count: 1 });
  });

  test("of age for the region verifies the player as self-declared, keeping the date and region", async () => {
    await expect(declare(yearsAgo(19), "nz")).resolves.toEqual({ status: "verified" });

    const { where, data } = prisma.user.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: "user-1", ageVerified: false, ageProofRequired: null });
    expect(data).toMatchObject({ ageVerified: true, ageVerifyMethod: "SELF_DECLARED", ageVerifyRegion: "NZ" });
    expect(data.dateOfBirth.toISOString().slice(0, 10)).toBe(yearsAgo(19));
  });

  test("under the region's age keeps nothing the player entered, and requires proof", async () => {
    await expect(declare(yearsAgo(20), "US")).resolves.toEqual({ status: "proof_required" });

    expect(prisma.user.updateMany.mock.calls[0][0].data).toEqual({ ageProofRequired: "DECLARED_UNDER_AGE" });
  });

  test("can't be made again by a player who must prove their age", async () => {
    prisma.user.findUnique.mockResolvedValue({ ageVerified: false, ageProofRequired: "DECLARED_UNDER_AGE" });

    await expect(declare(yearsAgo(40))).resolves.toEqual({ status: "proof_required" });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  test("changes nothing for a player already verified", async () => {
    prisma.user.findUnique.mockResolvedValue({ ageVerified: true, ageProofRequired: null });

    await expect(declare(yearsAgo(40))).resolves.toEqual({ status: "already_verified" });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  test("sent twice at once, is answered by the first: the second changes nothing", async () => {
    prisma.user.findUnique
      .mockResolvedValueOnce({ ageVerified: false, ageProofRequired: null })
      .mockResolvedValueOnce({ ageVerified: false, ageProofRequired: "DECLARED_UNDER_AGE" });
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(declare(yearsAgo(40))).resolves.toEqual({ status: "proof_required" });
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
  });

  test.each([["in the future", "2999-01-01"], ["over 120 years ago", "1890-01-01"]])("%s is refused with 400", async (_when, dob) => {
    await expect(declare(dob)).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});

describe("starting an ID check", () => {
  test("is refused, before any provider call, for a player who hasn't been asked for proof", async () => {
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", email: "a@b.c", displayName: "A", ageVerified: false, ageProofRequired: null });
    global.fetch = jest.fn();

    await expect(ageVerifyService.initiateVerification("user-1")).rejects.toMatchObject({ statusCode: 409 });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("Onfido webhook", () => {
  test("rejects a bad signature with 403", async () => {
    await expect(ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": "0".repeat(64) }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test("rejects a signature of the wrong length with 403, not a crash", async () => {
    await expect(ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": "short" }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test("rejects everything when no webhook secret is configured", async () => {
    delete process.env.AGE_VERIFY_WEBHOOK_SECRET;
    await expect(ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test("verifies the user found via the stored reference, using the fetched result", async () => {
    mockOnfido();
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", ageVerifyRegion: "AU" });

    const res = await ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) });

    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { ageVerifyRef: "applicant-1" } }));
    expect(res).toMatchObject({ userId: "user-1", passed: true });
    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({
      ageVerified: true, ageVerifyRef: null, ageVerifyMethod: "DOCUMENT_CHECK", ageProofRequired: null,
    });
  });

  test("does not verify a user who is under age for their region", async () => {
    mockOnfido({ dob: yearsAgo(19) });
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", ageVerifyRegion: "US" });

    const res = await ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) });

    expect(res.passed).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  test("does not verify when the provider result is not clear", async () => {
    mockOnfido({ result: "consider" });
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", ageVerifyRegion: "AU" });

    const res = await ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) });
    expect(res.passed).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  test("ignores results for unknown references", async () => {
    mockOnfido();
    prisma.user.findUnique.mockResolvedValue(null);
    const res = await ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) });
    expect(res).toEqual({ ignored: true });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

// Onfido's SDK token only loads on a page matching its referrer: one URL pattern, the player
// app's. CORS_ORIGIN lists every origin allowed to call the API (the admin dashboard's too), so it
// can't be that pattern.
describe("the Onfido SDK token", () => {
  const savedAppUrl = config.appUrl;
  afterEach(() => { config.appUrl = savedAppUrl; });

  async function referrerSent() {
    prisma.user.findUnique.mockResolvedValue({ id: "user-7f3a", email: "jane@ex.com", displayName: "Jane Citizen", ageVerified: false, ageProofRequired: "REPORTED" });
    global.fetch = jest.fn(async (url) => {
      if (url.endsWith("/applicants")) return { ok: true, json: async () => ({ id: "applicant-1" }) };
      if (url.endsWith("/sdk_token")) return { ok: true, json: async () => ({ token: "sdk-token" }) };
      throw new Error(`unexpected fetch ${url}`);
    });
    await ageVerifyService.initiateVerification("user-7f3a");
    const [, request] = global.fetch.mock.calls.find(([url]) => url.endsWith("/sdk_token"));
    return JSON.parse(request.body).referrer;
  }

  test.each([
    ["https://app.playcincin.com", "https://app.playcincin.com/*"],
    ["https://app.playcincin.com/", "https://app.playcincin.com/*"],
  ])("is for the player app's pages (APP_URL %s), however many origins CORS_ORIGIN lists", async (appUrl, referrer) => {
    process.env.CORS_ORIGIN = "https://app.playcincin.com,https://admin.playcincin.com";
    config.appUrl = appUrl;

    expect(await referrerSent()).toBe(referrer);
  });
});

// A refused Onfido request is reported with what Onfido answered, scrubbed: which request it was
// and how Onfido answered stay, so it can be diagnosed, and the personal fields Onfido echoes go.
// The player, and the server's log, are told only that age verification is unavailable.
describe("a refused Onfido request", () => {
  const ECHO = '{"error":{"type":"validation_error","fields":{"first_name":"Jane","email":"jane@ex.com","dob":"1990-05-14"}}}';
  const FIELDS = ["Jane", "jane@ex.com", "1990"];
  const refuse = (refused) => {
    global.fetch = jest.fn(async (url) => {
      if (url.includes(refused)) return { ok: false, status: 422, statusText: "Unprocessable Entity", text: async () => ECHO };
      if (url.endsWith("/checks/check-1")) return { ok: true, json: async () => ({ id: "check-1", applicant_id: "applicant-1", result: "clear" }) };
      throw new Error(`unexpected fetch ${url}`);
    });
  };
  const REQUESTS = [
    ["creating the applicant", "/applicants", "POST /applicants", () => {
      prisma.user.findUnique.mockResolvedValue({ id: "user-7f3a", email: "jane@ex.com", displayName: "Jane Citizen", ageVerified: false, ageProofRequired: "REPORTED" });
      return ageVerifyService.initiateVerification("user-7f3a");
    }],
    ["reading the check's reports", "/reports", "GET /reports", () => ageVerifyService.processWebhook(completedEvent, { "x-sha2-signature": sign(completedEvent) })],
  ];
  beforeEach(() => sentry.clear());

  test.each(REQUESTS)("when %s is reported with its status and request, and none of the fields Onfido echoes", async (_request, path, request, act) => {
    refuse(path);
    const err = await act().catch((e) => e);

    reportError(err);

    const [event] = await sentry.events();
    const report = JSON.stringify(event);
    expect(report).toContain("Onfido 422");
    expect(report).toContain(request);
    expect(report).toContain("validation_error");
    for (const field of FIELDS) expect(report).not.toContain(field);
  });

  test.each(REQUESTS)("when %s, the player and the server's log are told only that age verification is unavailable", async (_request, path, _r, act) => {
    refuse(path);
    const err = await act().catch((e) => e);
    const logged = captureConsole();
    const res = { status: jest.fn(() => res), json: jest.fn() };

    errorHandler(err, { method: "POST", path: "/api/auth/age-verify/initiate" }, res, () => {});
    logged.restore();

    expect(errorResponse(err, { production: false })).toEqual({ status: 502, body: { error: "Age verification is unavailable right now" } });
    expect(res.json).toHaveBeenCalledWith({ error: "Age verification is unavailable right now" });
    for (const echoed of [...FIELDS, "validation_error", "Onfido 422"]) expect(logged.output()).not.toContain(echoed);
  });
});

describe("dev-only shortcuts", () => {
  test("mock provider is refused in production", async () => {
    config.env = "production";
    config.ageVerifyProvider = "mock";
    await expect(ageVerifyService.processWebhook(Buffer.from("{}"), {})).rejects.toMatchObject({ statusCode: 503 });
  });

  test("manual verification requires the mock provider", async () => {
    await expect(ageVerifyService.manualVerify("user-1", { passed: true })).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  test("manual verification is refused in production even with the mock provider", async () => {
    config.env = "production";
    config.ageVerifyProvider = "mock";
    await expect(ageVerifyService.manualVerify("user-1", { passed: true })).rejects.toMatchObject({ statusCode: 403 });
  });

  test("manual verification works with the mock provider in development", async () => {
    config.ageVerifyProvider = "mock";
    await expect(ageVerifyService.manualVerify("user-1", { passed: true, dateOfBirth: yearsAgo(30) }))
      .resolves.toMatchObject({ passed: true });
  });
});
