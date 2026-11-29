/**
 * Error monitoring under the production start command, against the real database:
 * errors the API answers with a 4xx are not reported, even those that carry no status code
 * of their own (express-validator failures, Prisma's "not found" and "duplicate").
 */
const prisma = require("../../src/config/database");
const { createUser, client } = require("./helpers");
const { startIngest, startApi } = require("../startedApi");

let ingest;
let api;
let http;
beforeAll(async () => {
  ingest = await startIngest();
  api = await startApi({ DATABASE_URL: process.env.DATABASE_URL, SENTRY_DSN: ingest.dsn });
  http = client(api.base);
}, 30000);
afterAll(async () => {
  await api?.stop();
  ingest?.close();
  await prisma.$disconnect();
});

// The SDK sends as soon as it captures; give a request a moment to land
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

test("a validation failure passed to the error handler (400) is not reported", async () => {
  const user = await createUser();
  const token = await http.login(user.email);

  const res = await http.post("/clubs", { name: "x" }, { token });
  await settle();

  expect(res.status).toBe(400);
  expect(ingest.events()).toEqual([]);
});
