/**
 * What the API answers an error with: its status and JSON body, for each kind of error
 * the error handler knows (Prisma's duplicate and not found, validation failures, AppError,
 * and anything unexpected).
 */
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  session: { findUnique: jest.fn() },
}));

const prisma = require("../src/config/database");
const { signIn } = require("./signedIn");
const { captureConsole } = require("./captureConsole");

const app = require("../src/app");
const { listenDuringTests } = require("./listening");

const USER = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "FREE", ageVerified: true, emailVerified: true, deletedAt: null };

const server = listenDuringTests(app);
let consoleOut;
beforeEach(() => { consoleOut = captureConsole(); });
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

const login = () => fetch(`${server.base}/api/auth/login`, {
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
  const token = signIn(prisma, USER);

  const res = await fetch(`${server.base}/api/clubs`, {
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

// The log: an error that carries a 4xx status of its own (an AppError, an http error) is expected,
// and gets one line. Every other error is logged in full, with its stack, even when it is answered
// with a 4xx (a validation failure, Prisma's duplicate and not found).
const createClub = (body) => fetch(`${server.base}/api/clubs`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${signIn(prisma, USER)}` },
  body: JSON.stringify(body),
});
const STACK_FRAME = /\n\s+at /;

test.each([
  ["a validation failure (400)", () => createClub({ name: "x" }), "[ERROR] POST /api/clubs:"],
  ["a duplicate (Prisma P2002, 409)", () => {
    prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["email"] } }));
    return login();
  }, "[ERROR] POST /api/auth/login:"],
  ["a record that isn't there (Prisma P2025, 404)", () => {
    prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("Record to update not found."), { code: "P2025" }));
    return login();
  }, "[ERROR] POST /api/auth/login:"],
  ["an unexpected error (500)", () => {
    prisma.user.findUnique.mockRejectedValue(new Error("Connection pool timed out"));
    return login();
  }, "[ERROR] POST /api/auth/login:"],
])("%s is logged in full, with its stack", async (_case, request, line) => {
  await request();

  const out = consoleOut.output();
  expect(out).toContain(line);
  expect(out).toMatch(STACK_FRAME);
  expect(out).not.toContain("[WARN]");
});

test("an application error with a 4xx status of its own is logged as one line", async () => {
  prisma.user.findUnique.mockResolvedValue(null);

  await login();

  expect(consoleOut.output()).toBe("[WARN] POST /api/auth/login: 401 Invalid email or password");
});

// Prisma's errors quote the query they failed on, and so the player's own input. What the log
// prints of an error is scrubbed, as an error report is.
const PLANTED_EMAIL = "planted.taster@example.com";
const PLANTED_PASSWORD = "Planted-Hunter2-pw";
const { Prisma } = require("@prisma/client");

test.each([
  ["a validation error quoting the query", () => new Prisma.PrismaClientValidationError(
    `Invalid \`prisma.user.findUnique()\` invocation:\n\n{\n  where: {\n    email: "${PLANTED_EMAIL}",\n    password: "${PLANTED_PASSWORD}"\n  }\n}\n\nUnknown argument \`password\`.`,
    { clientVersion: "5.22.0" },
  )],
  ["a known request error carrying the value in its meta", () => new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (\`email\`) for ${PLANTED_EMAIL}`,
    { code: "P2002", clientVersion: "5.22.0", meta: { target: ["email"], value: PLANTED_EMAIL, password: PLANTED_PASSWORD } },
  )],
])("%s is logged with no planted value in it", async (_case, prismaError) => {
  prisma.user.findUnique.mockRejectedValue(prismaError());

  await login();

  const out = consoleOut.output();
  expect(out).toContain("[ERROR] POST /api/auth/login:");
  expect(out).toMatch(STACK_FRAME);
  expect(out).not.toContain(PLANTED_EMAIL);
  expect(out).not.toContain(PLANTED_PASSWORD);
});
