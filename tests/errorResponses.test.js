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

// body-parser's error for a body that isn't JSON quotes the body, and so what the player typed
const notJson = (body) => fetch(`${server.base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});

test("a body that isn't JSON is logged as one line, without the body it quotes", async () => {
  const res = await notJson(`{"email": "${PLANTED_EMAIL}", "password": hunter2xyz}`);

  expect(res.status).toBe(400);
  const out = consoleOut.output();
  expect(out).toMatch(/^\[WARN\] POST \/api\/auth\/login: 400 Unexpected token/);
  expect(out).not.toContain("hunter2xyz");
});

// Scrubbing fails on a string that holds `text`, as a crash in the scrubber would (the spy, to restore)
function failingOn(text) {
  const replace = String.prototype.replace;
  return jest.spyOn(String.prototype, "replace").mockImplementation(function (...args) {
    if (String(this).includes(text)) throw new RangeError("Maximum call stack size exceeded");
    return replace.apply(this, args);
  });
}

test("a one-line error the scrubber fails on is logged filtered, never as it was", async () => {
  prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("No such taster: hunter2xyz"), { statusCode: 400 }));
  const spy = failingOn("hunter2xyz");
  let res;
  try {
    res = await login();
  } finally {
    spy.mockRestore();
  }

  expect(res.status).toBe(400);
  expect(consoleOut.output()).toBe("[WARN] POST /api/auth/login: 400 [Filtered]");
});

// A message can quote a whole request body, megabytes of it: the log reads and prints its start
const LOG_LENGTH = 8192;
test("a one-line error with a message megabytes long is logged cut short, marked as cut", async () => {
  prisma.user.findUnique.mockRejectedValue(Object.assign(new Error("word ".repeat(2_000_000)), { statusCode: 400 }));

  await login();

  const out = consoleOut.output();
  expect(out).toMatch(/^\[WARN\] POST \/api\/auth\/login: 400 word word /);
  expect(out.length).toBeLessThan(LOG_LENGTH + 100);
  expect(out).toMatch(/\[cut\]$/);
});

test("an email the cut splits is not logged in part", async () => {
  const message = `${"word ".repeat(LOG_LENGTH / 5)}${PLANTED_EMAIL}`.slice(0, LOG_LENGTH - 10) + PLANTED_EMAIL + " and more";
  prisma.user.findUnique.mockRejectedValue(Object.assign(new Error(message), { statusCode: 400 }));

  await login();

  expect(consoleOut.output()).not.toContain(PLANTED_EMAIL.slice(0, 8));
});

// A Prisma error's meta holds free text the scrubber can't tell from any other (a guess, a name in
// its cause): the log names the error and its code, and prints its message, never its meta
test.each([
  ["P2025", "a record that isn't there", { modelName: "Guess", cause: "No GamePlayer found for Jane Citizen." }],
  ["P2003", "a foreign key that fails", { field_name: "Guess_roundId_fkey (index)", guessText: "Jane Citizen hunter2xyz" }],
])("a Prisma %s (%s) is logged by its name and code, without the free text in its meta", async (code, _what, meta) => {
  prisma.user.findUnique.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
    "An operation failed because it depends on one or more records that were required but not found.",
    { code, clientVersion: "5.22.0", meta },
  ));

  await login();

  const out = consoleOut.output();
  expect(out).toContain(`[ERROR] POST /api/auth/login: PrismaClientKnownRequestError (${code}): An operation failed`);
  expect(out).toMatch(STACK_FRAME);
  expect(out).not.toContain("Jane");
  expect(out).not.toContain("hunter2xyz");
});

test("a fault the scrubber fails on is logged filtered, with its stack, never as it was", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error("Connection lost reading hunter2xyz"));
  const spy = failingOn("hunter2xyz");
  try {
    await login();
  } finally {
    spy.mockRestore();
  }

  const out = consoleOut.output();
  expect(out).toMatch(/^\[ERROR\] POST \/api\/auth\/login: \[Filtered\]\n\s+at /);
  expect(out).not.toContain("hunter2xyz");
});

test("a fault with a message megabytes long is logged cut short, with its stack", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error("word ".repeat(2_000_000)));

  await login();

  const [head, ...frames] = consoleOut.output().split("\n");
  expect(head).toMatch(/^\[ERROR\] POST \/api\/auth\/login: Error: word word .*\[cut\]$/);
  expect(head.length).toBeLessThan(LOG_LENGTH + 100);
  expect(frames.length).toBeGreaterThan(0);
  frames.forEach((frame) => expect(frame).toMatch(/^\s+at /));
});

test("a fault's message line in the shape of a frame of its stack is scrubbed as a frame too", async () => {
  prisma.user.findUnique.mockRejectedValue(new Error(`Lookup failed\n    at ${PLANTED_EMAIL}`));

  await login();

  expect(consoleOut.output()).not.toContain(PLANTED_EMAIL);
});

test("a thrown value that isn't an Error is logged as its text", async () => {
  prisma.user.findUnique.mockRejectedValue(`Lookup failed for ${PLANTED_EMAIL}`);

  await login();

  expect(consoleOut.output()).toBe("[ERROR] POST /api/auth/login: Error: Lookup failed for [email]");
});
