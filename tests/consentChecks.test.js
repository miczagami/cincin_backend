/**
 * A route taking consents gets the whole check from one place (backend#40): the request rules,
 * then a stale version of a document or wording answered 409, so no route can accept any version
 * by mounting the rules alone.
 */
const http = require("http");
const express = require("express");
const { body } = require("express-validator");
const config = require("../src/config");
const validators = require("../src/validators/auth");
const { errorHandler } = require("../src/middleware/errorHandler");

let server;
let url;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.post("/", validators.withConsents([body("name").notEmpty()]), (req, res) => res.json({ ok: true }));
  app.use(errorHandler);
  server = http.createServer(app).listen(0, "127.0.0.1", () => {
    url = `http://127.0.0.1:${server.address().port}/`;
    done();
  });
});
afterAll((done) => { server.close(done); });

async function post(payload) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json() };
}

const { versions } = config.consent;

test("current consents and the route's own fields pass", async () => {
  const res = await post({ name: "Taster", consents: [{ type: "terms", version: versions.terms, granted: true }] });
  expect(res).toEqual({ status: 200, body: { ok: true } });
});

test("the route's own rules still apply", async () => {
  expect((await post({ consents: [] })).status).toBe(400);
});

test("a malformed consent is refused as invalid", async () => {
  const res = await post({ name: "Taster", consents: [{ type: "terms", version: "", granted: true }] });
  expect(res.status).toBe(400);
});

test("a document at another version is answered consent_version_stale", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  const res = await post({ name: "Taster", consents: [{ type: "privacy_policy", version: "privacy-2020-01-01", granted: true }] });
  expect(res).toEqual({
    status: 409,
    body: { error: "consent_version_stale", details: { required: [{ type: "privacy_policy", version: versions.privacy_policy }] } },
  });
});

// A wording the player read has since changed (decision 2026-12-03): the app reloads the current
// versions and shows the step again, as for a document
test.each([
  ["marketing_email", "marketing-email-2020-01-01"],
  ["marketing_push", "marketing-push-2099-01-01"],
  ["biometric_id_check", "biometric-2020-01-01"],
])("a %s consent at another version is answered consent_version_stale", async (type, version) => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  const res = await post({ name: "Taster", consents: [{ type, version, granted: false }] });
  expect(res).toEqual({
    status: 409,
    body: { error: "consent_version_stale", details: { required: [{ type, version: versions[type] }] } },
  });
});

test("every stale consent is named, documents and wordings alike", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  const res = await post({ name: "Taster", consents: [
    { type: "marketing_push", version: "marketing-push-2020-01-01", granted: true },
    { type: "terms", version: "terms-2020-01-01", granted: true },
    { type: "marketing_email", version: versions.marketing_email, granted: true },
  ] });
  expect(res.status).toBe(409);
  expect(res.body.details.required).toEqual([
    { type: "terms", version: versions.terms },
    { type: "marketing_push", version: versions.marketing_push },
  ]);
});

test.each([
  ["empty", ""],
  ["not text", 3],
  ["too long", "m".repeat(101)],
])("a wording version that is %s is refused as invalid, not stale", async (_label, version) => {
  const res = await post({ name: "Taster", consents: [{ type: "marketing_email", version, granted: false }] });
  expect(res.status).toBe(400);
});

test("the consent rules are only to be had with the version check", () => {
  expect(validators.consentsRules).toBeUndefined();
  expect(validators.requireCurrentDocumentVersions).toBeUndefined();
});
