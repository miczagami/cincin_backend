/**
 * What the log prints, the sync queue stores and the app is answered when a game played offline
 * fails to sync: the error's name, code and scrubbed message, never the player's input that
 * Prisma's errors quote or carry in their meta.
 */
jest.mock("../src/config/database", () => ({
  session: { findUnique: jest.fn() },
  offlineSyncQueue: { create: jest.fn(), update: jest.fn() },
  bottle: { findUnique: jest.fn() },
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

  expect(res.status).toBe(500);
  const out = consoleOut.output();
  expect(out).toContain("[Offline Sync] Error processing: PrismaClientKnownRequestError (P2003): Foreign key constraint failed for [email]");
  expect(out).not.toMatch(/\n\s+at /);
  expect(out).not.toContain(PLANTED_EMAIL);
  expect(out).not.toContain("hunter2xyz");
});

test("a sync that fails is stored as failed with the error's name, code and scrubbed message, never its meta", async () => {
  const payload = { bottleId: "bottle-1", rounds: [{ guesses: [{ guessText: "Jane Citizen hunter2xyz" }] }] };
  prisma.offlineSyncQueue.create.mockResolvedValue({ id: "queue-1" });
  prisma.offlineSyncQueue.update.mockResolvedValue({ id: "queue-1", userId: USER.id, gamePayload: payload });
  prisma.bottle.findUnique.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
    `Raw query failed for ${PLANTED_EMAIL}`,
    { code: "P2010", clientVersion: "5.22.0", meta: { guessText: "Jane Citizen hunter2xyz" } },
  ));

  await fetch(`${server.base}/api/games/offline-sync`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${signIn(prisma, USER)}` },
    body: JSON.stringify(payload),
  });

  const failed = prisma.offlineSyncQueue.update.mock.calls.map(([args]) => args.data).find((data) => data.status === "FAILED");
  expect(failed.error).toMatch(/^PrismaClientKnownRequestError \(P2010\): Raw query failed for \[email\]$/);
  expect(failed.error).not.toContain(PLANTED_EMAIL);
});

// A fault, unlike the game refusing the replay, may not come again: the app tries the game again
test("a sync that fails on a fault is answered 500 and failed, without the fault's message", async () => {
  prisma.offlineSyncQueue.create.mockResolvedValue({ id: "queue-1" });
  prisma.offlineSyncQueue.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
    `Foreign key constraint failed for ${PLANTED_EMAIL}`,
    { code: "P2003", clientVersion: "5.22.0" },
  ));

  const res = await fetch(`${server.base}/api/games/offline-sync`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${signIn(prisma, USER)}` },
    body: JSON.stringify({ bottleId: "bottle-1", rounds: [{ guesses: [{ guessText: "vanilla" }] }] }),
  });

  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ queueId: "queue-1", status: "FAILED", error: "The game could not be synced" });
});
