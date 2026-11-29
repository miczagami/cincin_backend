/**
 * Unexpected API errors (the ones answered with a 5xx) reach Sentry, scrubbed.
 * Expected client errors (4xx: bad input, wrong password, duplicates, missing records) don't.
 */
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn(), create: jest.fn() },
  session: { findUnique: jest.fn() },
}));

const jwt = require("jsonwebtoken");
const prisma = require("../src/config/database");
const config = require("../src/config");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const app = require("../src/app");

const USER = {
  id: "user-7f3a",
  email: "jane.doe@example.com",
  displayName: "Jane Doe",
  subscriptionTier: "FREE",
  ageVerified: true,
  emailVerified: true,
  deletedAt: null,
};

let server;
let base;
beforeAll((done) => {
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await sentry.stop();
});
let consoleOut;
beforeEach(async () => {
  consoleOut = captureConsole();
  await sentry.clear();
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

// A live session for USER, so requireAuth lets the request through
const signIn = () => prisma.session.findUnique.mockResolvedValue({
  userId: USER.id, expiresAt: new Date(Date.now() + 60000), user: USER,
});
const accessToken = () => jwt.sign({ userId: USER.id, sid: "session-1", type: "access" }, config.jwt.secret);

const login = (body) => fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer not-a-real-token" },
  body: JSON.stringify(body),
});

test("an unexpected error on an API route is reported once", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error("Connection pool timed out"));

  const res = await login({ email: "jane.doe@example.com", password: "hunter2-correct-horse" });

  expect(res.status).toBe(500);
  const events = await sentry.events();
  expect(events).toHaveLength(1);
  expect(events[0].exception.values[0]).toMatchObject({ type: "Error", value: "Connection pool timed out" });
});

test("the reported API error carries no request body, credentials or email", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error("Connection pool timed out"));

  await login({ email: "jane.doe@example.com", password: "hunter2-correct-horse" });

  const events = await sentry.events();
  expect(events).toHaveLength(1);
  const json = JSON.stringify(events);
  expect(json).not.toContain("hunter2-correct-horse");
  expect(json).not.toContain("jane.doe@example.com");
  expect(json).not.toContain("not-a-real-token");
});

test("a very long error message is cut short before it is scrubbed and sent", async () => {
  // Prisma echoes a player's input in its errors, as long as the player made it
  prisma.user.findUnique.mockRejectedValue(new Error(`Invalid invocation: ${"a".repeat(200_000)}`));

  await login({ email: "jane.doe@example.com", password: "hunter2-correct-horse" });

  const [event] = await sentry.events();
  expect(event.exception.values[0].value).toMatch(/^Invalid invocation: a+/);
  expect(event.exception.values[0].value.length).toBeLessThan(10_000);
});

test("the reported API error names the signed-in player by ID only", async () => {
  signIn();
  prisma.user.findUnique.mockRejectedValue(new Error("Connection pool timed out"));

  const res = await fetch(`${base}/api/users/me`, { headers: { authorization: `Bearer ${accessToken()}` } });

  expect(res.status).toBe(500);
  const [event] = await sentry.events();
  expect(event.user).toEqual({ id: USER.id });
});

test.each([
  ["a wrong password (401)", () => prisma.user.findUnique.mockResolvedValue(null), { email: "jane.doe@example.com", password: "wrong" }, 401],
  ["a record that isn't there (Prisma P2025, 404)", () => prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Record to update not found."), { code: "P2025" })), { email: "jane.doe@example.com", password: "x" }, 404],
  ["a duplicate (Prisma P2002, 409)", () => prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["email"] } })), { email: "jane.doe@example.com", password: "x" }, 409],
])("%s is not reported", async (_case, arrange, body, status) => {
  arrange();

  const res = await login(body);

  expect(res.status).toBe(status);
  expect(await sentry.events()).toEqual([]);
});

test("a validation failure passed to the error handler (400) is not reported", async () => {
  signIn();

  const res = await fetch(`${base}/api/clubs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken()}` },
    body: JSON.stringify({ name: "x" }),
  });

  expect(res.status).toBe(400);
  expect(await sentry.events()).toEqual([]);
});

test("a malformed JSON body (400) is not reported", async () => {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{\"email\":",
  });

  expect(res.status).toBe(400);
  expect(await sentry.events()).toEqual([]);
});
