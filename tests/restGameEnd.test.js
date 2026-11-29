/**
 * The host's End over the API, against a mocked database: the outcomes a real database only gives
 * in a race.
 */
jest.mock("../src/config/database", () => ({
  $transaction: jest.fn(),
  session: { findUnique: jest.fn() },
  game: { findUnique: jest.fn() },
}));

const prisma = require("../src/config/database");
const { signIn } = require("./signedIn");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
const app = require("../src/app");
const { listenDuringTests } = require("./listening");

const HOST = { id: "user-7f3a", displayName: "Jane Doe", subscriptionTier: "FREE", ageVerified: true, emailVerified: true, deletedAt: null };
const GAME = {
  id: "game-1", hostId: HOST.id, status: "IN_PROGRESS",
  bottle: { category: "WINE", tastingNotes: [] }, players: [], guestPlayers: [],
};

const server = listenDuringTests(app);
afterAll(async () => {
  await sentry.stop();
});
let consoleOut;
let token;
beforeEach(async () => {
  consoleOut = captureConsole();
  token = signIn(prisma, HOST);
  await sentry.clear();
});
afterEach(() => {
  consoleOut.restore();
  jest.resetAllMocks();
});

const post = async (path) => {
  const res = await fetch(`${server.base}/api${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};

// Another end completed the game after this End checked it was in progress, and before it ran
test("an End that finds the game already ended by another is refused as for an ended game", async () => {
  prisma.game.findUnique
    .mockResolvedValueOnce(GAME) // the End checks the game is in progress
    .mockResolvedValue({ ...GAME, status: "COMPLETED", endedAt: new Date("2026-11-29T09:30:00Z") });
  prisma.$transaction.mockResolvedValue(0); // nothing left to end

  expect(await post("/games/game-1/end")).toEqual({ status: 400, body: { error: "Game is not in progress" } });
});
