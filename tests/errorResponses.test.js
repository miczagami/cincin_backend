/**
 * What the API answers an error with: its status and JSON body, for each kind of error
 * the error handler knows (Prisma's duplicate and not found, validation failures, AppError,
 * and anything unexpected).
 */
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  session: { findUnique: jest.fn() },
}));

const jwt = require("jsonwebtoken");
const prisma = require("../src/config/database");
const config = require("../src/config");
const { captureConsole } = require("./captureConsole");

const app = require("../src/app");

const USER = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "FREE", ageVerified: true, emailVerified: true, deletedAt: null };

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
});
let consoleOut;
beforeEach(() => { consoleOut = captureConsole(); });
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

const login = () => fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "jane.doe@example.com", password: "x" }),
});
const answer = async (res) => ({ status: res.status, body: await res.json() });

test("a duplicate (Prisma P2002) is a 409 that names the field", async () => {
  prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["email"] } }));

  expect(await answer(await login())).toEqual({ status: 409, body: { error: "Duplicate entry", field: "email" } });
});

test("a record that isn't there (Prisma P2025) is a 404", async () => {
  prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Record to update not found."), { code: "P2025" }));

  expect(await answer(await login())).toEqual({ status: 404, body: { error: "Record not found" } });
});

test("a validation failure is a 400 with the failing fields", async () => {
  prisma.session.findUnique.mockResolvedValue({ userId: USER.id, expiresAt: new Date(Date.now() + 60000), user: USER });
  const token = jwt.sign({ userId: USER.id, sid: "session-1", type: "access" }, config.jwt.secret);

  const res = await fetch(`${base}/api/clubs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "x" }),
  });

  expect(await answer(res)).toEqual({
    status: 400,
    body: {
      error: "Validation failed",
      details: [{ type: "field", location: "body", path: "name", value: "x", msg: "Club name must be 2–50 characters" }],
    },
  });
});

test("an application error answers with its own status and message", async () => {
  prisma.user.findUnique.mockResolvedValue(null);

  expect(await answer(await login())).toEqual({ status: 401, body: { error: "Invalid email or password" } });
});

test("an unexpected error is a 500 with its message outside production", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error("Connection pool timed out"));

  expect(await answer(await login())).toEqual({ status: 500, body: { error: "Connection pool timed out" } });
});
