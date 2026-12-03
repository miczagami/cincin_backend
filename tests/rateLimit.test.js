/**
 * Rate limits (miczagami/cincin_backend#35). A signed-in player's requests count against their own
 * limit, wherever they come from, so a group on one venue network doesn't share one; everything
 * else counts against its client IP, read from the header the proxy sets. Credential routes keep a
 * strict per-IP limit, and a loose per-IP limit backs up the per-player one. The limits are made
 * small here, so a test reaches them in a few requests.
 */
process.env.CLIENT_IP_HEADER = "CF-Connecting-IP";
process.env.PLAYER_RATE_LIMIT_MAX = "3";
process.env.IP_RATE_LIMIT_MAX = "8";
process.env.AUTH_RATE_LIMIT_MAX = "2";

jest.mock("../src/config/database", () => ({
  session: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
}));

const jwt = require("jsonwebtoken");
const config = require("../src/config");
const prisma = require("../src/config/database");
const app = require("../src/app");
const { unsubscribeUrl } = require("../src/services/emailUnsubscribe");
const { signIn } = require("./signedIn");
const { listenDuringTests } = require("./listening");

const server = listenDuringTests(app);

// Each test sends from its own addresses, so no test spends another's per-IP limit
let lastIp = 0;
const newIp = () => `203.0.113.${(lastIp += 1)}`;

/** An access token for the player `userId`, as signing in gives one. */
const accessToken = (userId) => jwt.sign({ userId, sid: `session-${userId}`, type: "access" }, config.jwt.secret);

// An unknown API path: passes the limiters, then 404s without touching the database
async function probe(ip, { token } = {}) {
  const res = await fetch(`${server.base}/api/__limit-probe`, {
    headers: { "cf-connecting-ip": ip, ...(token && { authorization: `Bearer ${token}` }) },
  });
  return res.status;
}

/** The statuses of `times` requests, sent one after another. */
async function statuses(times, send) {
  const sent = [];
  for (let i = 0; i < times; i += 1) sent.push(await send());
  return sent;
}

test("two signed-in players behind one IP each get their own limit", async () => {
  const ip = newIp();
  const first = accessToken("player-a");
  const second = accessToken("player-b");

  expect(await statuses(4, () => probe(ip, { token: first }))).toEqual([404, 404, 404, 429]);

  expect(await probe(ip, { token: second })).toBe(404);
});

test("a player signed in on two devices has one limit across both", async () => {
  const phone = jwt.sign({ userId: "player-j", sid: "session-phone", type: "access" }, config.jwt.secret);
  const tablet = jwt.sign({ userId: "player-j", sid: "session-tablet", type: "access" }, config.jwt.secret);

  expect(await statuses(2, () => probe(newIp(), { token: phone }))).toEqual([404, 404]);

  expect(await statuses(2, () => probe(newIp(), { token: tablet }))).toEqual([404, 429]);
});

test("requests without a token are limited per IP", async () => {
  const ip = newIp();

  expect(await statuses(4, () => probe(ip))).toEqual([404, 404, 404, 429]);

  expect(await probe(newIp())).toBe(404);
});

test("requests with a token we didn't sign are limited per IP, whoever it names", async () => {
  const ip = newIp();
  let forged = 0;
  const forgedToken = () => jwt.sign({ userId: `forged-${(forged += 1)}`, type: "access" }, "not-our-secret");

  expect(await statuses(4, () => probe(ip, { token: forgedToken() }))).toEqual([404, 404, 404, 429]);
});

// We sign other tokens with the same secret, naming the player too. An email verification link's
// lasts a day and travels by email: sent from many addresses, it must not spend its owner's limit.
// A body is parsed only for a client the limit lets through: a flood of large bodies is refused
// before any is read. A body that isn't JSON shows which came first.
test("a client past its limit is refused before its body is read", async () => {
  const ip = newIp();
  await statuses(3, () => probe(ip));

  const res = await fetch(`${server.base}/api/__limit-probe`, {
    method: "POST",
    headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
    body: "{not json",
  });

  expect(res.status).toBe(429);
});

test("a token that isn't an access token doesn't count against the player it names", async () => {
  const emailToken = jwt.sign({ userId: "player-h", type: "email_verify" }, config.jwt.secret);

  for (let i = 0; i < 4; i += 1) await probe(newIp(), { token: emailToken });

  expect(await probe(newIp(), { token: accessToken("player-h") })).toBe(404);
});

// A sign-up token names no account yet: whatever it carries, its requests count against their IP
test("a sign-up token doesn't count against the player it names", async () => {
  const signupToken = jwt.sign({ userId: "player-s", sub: "apple-player-s", type: "social_signup" }, config.jwt.secret);

  for (let i = 0; i < 4; i += 1) await probe(newIp(), { token: signupToken });

  expect(await probe(newIp(), { token: accessToken("player-s") })).toBe(404);
});

// An unsubscribe link (#41) names its player and is followed without signing in
test("an email's unsubscribe link doesn't count against the player it names", async () => {
  const token = new URL(unsubscribeUrl("player-k", "service")).searchParams.get("token");

  for (let i = 0; i < 4; i += 1) await probe(newIp(), { token });

  expect(await probe(newIp(), { token: accessToken("player-k") })).toBe(404);
});

test("following unsubscribe links from one IP is limited per IP", async () => {
  const ip = newIp();
  const follow = () => fetch(`${server.base}/api/unsubscribe?token=not-a-token`, { headers: { "cf-connecting-ip": ip } })
    .then((res) => res.status);

  expect(await statuses(4, follow)).toEqual([400, 400, 400, 429]);
});

test("one IP sending for many accounts is still stopped by the per-IP limit", async () => {
  const ip = newIp();
  // Two requests each from five accounts: none near its own limit, ten from the IP in all
  const sent = [];
  for (const player of ["c1", "c2", "c3", "c4", "c5"]) {
    sent.push(...await statuses(2, () => probe(ip, { token: accessToken(player) })));
  }

  expect(sent).toEqual([...Array(8).fill(404), 429, 429]);
  expect(await probe(newIp(), { token: accessToken("c6") })).toBe(404);
});

async function login(ip) {
  const res = await fetch(`${server.base}/api/auth/login`, {
    method: "POST",
    headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
    body: JSON.stringify({ email: "not-an-email", password: "x" }), // refused before any lookup
  });
  return res.status;
}

test("login attempts from one IP past the credential limit are refused, though no one signed in", async () => {
  const ip = newIp();

  expect(await statuses(3, () => login(ip))).toEqual([400, 400, 429]);

  expect(await login(newIp())).toBe(400);
});

/** The status of one request to `path` from `ip`, with no token and an empty JSON body. */
async function send(ip, method, path) {
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers: { "cf-connecting-ip": ip, ...(method !== "GET" && { "content-type": "application/json" }) },
    ...(method !== "GET" && { body: "{}" }),
  });
  return res.status;
}

// Each request is refused before any lookup (a bad body or no token), so none reaches the database
// or a provider. Past the credential limit the IP is refused, though the per-IP limit has room.
test.each([
  ["POST", "/api/auth/signup"],
  ["POST", "/api/auth/login"],
  ["POST", "/api/auth/social"],
  ["POST", "/api/auth/social/complete"],
  ["POST", "/api/auth/password-reset/request"],
  ["POST", "/api/auth/password-reset"],
  ["POST", "/api/auth/verify-email"],
  ["POST", "/api/auth/verify-email/resend"],
  ["POST", "/api/auth/change-password"],
  // Starting an age check, and submitting it, each call the provider (submitting is a billed check)
  ["POST", "/api/auth/age-verify/initiate"],
  ["POST", "/api/auth/age-verify/submit"],
  ["POST", "/api/auth/age-verify/manual"],
])("%s %s from one IP past the credential limit is refused", async (method, path) => {
  const ip = newIp();

  const sent = await statuses(3, () => send(ip, method, path));

  expect(sent.slice(0, 2)).not.toContain(429);
  expect(sent[2]).toBe(429);
});

// A player does these all the time, so they count only against the per-player limit, which a
// signed-out client spends per IP: one more than the credential limit allows still gets through
test.each([
  ["POST", "/api/auth/logout"],
  ["POST", "/api/auth/refresh"],
  ["GET", "/api/auth/age-verify/status"],
])("%s %s isn't held to the credential limit", async (method, path) => {
  const ip = newIp();

  expect(await statuses(3, () => send(ip, method, path))).not.toContain(429);
});

// The age check page polls its status every few seconds while the provider checks the player
test("a signed-in player polling their age check status isn't held to the credential limit", async () => {
  const token = signIn(prisma, { id: "player-poll", ageVerified: false });
  prisma.user.findUnique.mockResolvedValue({ ageVerified: false, ageVerifiedAt: null });
  const ip = newIp();
  const poll = async () => (await fetch(`${server.base}/api/auth/age-verify/status`, {
    headers: { "cf-connecting-ip": ip, authorization: `Bearer ${token}` },
  })).status;

  expect(await statuses(3, poll)).toEqual([200, 200, 200]);
});

async function refresh(ip, refreshToken) {
  const res = await fetch(`${server.base}/api/auth/refresh`, {
    method: "POST",
    headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });
  return res.status;
}

// A refresh has no access token (it is how the app gets a new one), so its refresh token names the player
test("token refreshes count against the player the refresh token names, not against their IP", async () => {
  const ip = newIp();
  const refreshToken = (userId) => jwt.sign({ userId, sid: `session-${userId}`, type: "refresh" }, config.jwt.secret);
  prisma.session.findUnique.mockResolvedValue(null); // the sessions have ended: each refresh is refused

  expect(await statuses(4, () => refresh(ip, refreshToken("player-d")))).toEqual([401, 401, 401, 429]);

  expect(await refresh(ip, refreshToken("player-e"))).toBe(401);
});

test("a refresh carrying a token that isn't a refresh token doesn't count against the player it names", async () => {
  const emailToken = jwt.sign({ userId: "player-i", type: "email_verify" }, config.jwt.secret);

  for (let i = 0; i < 4; i += 1) await refresh(newIp(), emailToken);

  expect(await probe(newIp(), { token: accessToken("player-i") })).toBe(404);
});

// The app, and the runbook's check that CLIENT_IP_HEADER arrives, read how many requests are left
test("each response says how many requests are left of the player's own limit", async () => {
  const ip = newIp();
  const remaining = async (token) => (await fetch(`${server.base}/api/__limit-probe`, {
    headers: { "cf-connecting-ip": ip, authorization: `Bearer ${token}` },
  })).headers.get("ratelimit-remaining");

  expect(await remaining(accessToken("player-f"))).toBe("2");
  expect(await remaining(accessToken("player-f"))).toBe("1");
  expect(await remaining(accessToken("player-g"))).toBe("2");
});
