/**
 * A route taking consents gets the whole check from one place (backend#40): the request rules,
 * then a stale Terms or Privacy Policy version answered 409, so no route can accept any version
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

test("the consent rules are only to be had with the version check", () => {
  expect(validators.consentsRules).toBeUndefined();
  expect(validators.requireCurrentDocumentVersions).toBeUndefined();
});
