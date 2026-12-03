/**
 * The default rate limits fit how the app is played (research/deploys-and-live-games.md, frontend):
 * the age check page polls its status every 3 seconds, and a pass-the-phone game on one phone
 * makes about 7 requests a turn, some 100 to 140 in 15 minutes.
 */
delete process.env.PLAYER_RATE_LIMIT_MAX;
delete process.env.IP_RATE_LIMIT_MAX;
delete process.env.AUTH_RATE_LIMIT_MAX;

jest.mock("../src/config/database", () => ({
  session: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
}));

const prisma = require("../src/config/database");
const app = require("../src/app");
const { listenDuringTests } = require("./listening");
const { signIn } = require("./signedIn");

const server = listenDuringTests(app);

test("a player can poll their age check every 3 seconds for 5 minutes, refreshing their token, then play a game", async () => {
  const token = signIn(prisma, { id: "player-new", ageVerified: false });
  prisma.user.findUnique.mockResolvedValue({ ageVerified: false, ageVerifiedAt: null });
  const send = async (path, init = {}) => (await fetch(`${server.base}/api${path}`, init)).status;
  const sent = [];

  for (let poll = 0; poll < 100; poll += 1) {
    sent.push(await send("/auth/age-verify/status", { headers: { authorization: `Bearer ${token}` } }));
    // An access token lasts an hour; the app refreshes on a 401, a few times in a long session
    if (poll % 20 === 0) {
      sent.push(await send("/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: "expired" }),
      }));
    }
  }
  // A long pass-the-phone game on the same phone: searches, guesses, turns and their states
  for (let request = 0; request < 140; request += 1) {
    sent.push(await send("/__limit-probe", { headers: { authorization: `Bearer ${token}` } }));
  }

  expect(sent).not.toContain(429);
});
