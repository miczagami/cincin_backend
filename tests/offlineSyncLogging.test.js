/**
 * What the log prints when a game played offline fails to sync: the error's name, code and
 * scrubbed message, never the player's input that Prisma's errors quote or carry in their meta.
 */
jest.mock("../src/config/database", () => ({
  session: { findUnique: jest.fn() },
  offlineSyncQueue: { create: jest.fn(), update: jest.fn() },
}));

const { Prisma } = require("@prisma/client");
const prisma = require("../src/config/database");
const { signIn } = require("./signedIn");
const { captureConsole } = require("./captureConsole");
const app = require("../src/app");
const { listenDuringTests } = require("./listening");

const USER = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "PRO", ageVerified: true, emailVerified: true, deletedAt: null };
const PLANTED_EMAIL = "planted.taster@example.com";

const server = listenDuringTests(app);
let consoleOut;
beforeEach(() => { consoleOut = captureConsole(); });
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

test("a sync that fails is logged by the error's name and code, without the player's input", async () => {
  prisma.offlineSyncQueue.create.mockResolvedValue({ id: "queue-1" });
  prisma.offlineSyncQueue.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
    `Foreign key constraint failed for ${PLANTED_EMAIL}`,
    { code: "P2003", clientVersion: "5.22.0", meta: { field_name: "Guess_roundId_fkey (index)", guessText: "Jane Citizen hunter2xyz" } },
  ));

  const res = await fetch(`${server.base}/api/games/offline-sync`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${signIn(prisma, USER)}` },
    body: JSON.stringify({ bottleId: "bottle-1", rounds: [{ guesses: [{ guessText: "Jane Citizen hunter2xyz" }] }] }),
  });

  expect(res.status).toBe(202);
  const out = consoleOut.output();
  expect(out).toContain("[Offline Sync] Error processing: PrismaClientKnownRequestError (P2003): Foreign key constraint failed for [email]");
  expect(out).not.toMatch(/\n\s+at /);
  expect(out).not.toContain(PLANTED_EMAIL);
  expect(out).not.toContain("hunter2xyz");
});
