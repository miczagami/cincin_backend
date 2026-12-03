/**
 * Restoring a deleted account through support (owner decision, 2026-12-03): within the grace period
 * (ACCOUNT_DELETION_GRACE_DAYS, 30 by default), before the purge erases it, support can undo a
 * deletion with scripts/restore-account.js. The procedure: documentation/SUPPORT-ACCOUNT-RESTORE.md.
 */
const { execFile } = require("node:child_process");
const path = require("node:path");
const { startServer, client, createUser, prisma } = require("./helpers");
const { restoreDeletedAccount } = require("../../src/services/userService");
const { purgeDeletedAccounts } = require("../../src/services/accountPurgeService");

const DAY = 24 * 3600 * 1000;

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(async () => {
  server.close();
  // Each suite has its own client: let go of its connections for the suites after it
  await prisma.$disconnect();
});

/** The player deletes their account, `daysAgo` days ago. */
async function deleteAccountOf(player, { daysAgo = 1 } = {}) {
  expect((await api.delete("/users/me", { token: await api.login(player.email) })).status).toBe(200);
  await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date(Date.now() - daysAgo * DAY) } });
  return player;
}

test("an account deleted within the grace period, restored by its email, can sign in again with its password", async () => {
  const player = await deleteAccountOf(await createUser({ name: "Jane Doe" }), { daysAgo: 29 });

  const restored = await restoreDeletedAccount(player.email);

  expect(restored).toMatchObject({ id: player.id, email: player.email });
  const token = await api.login(player.email);
  const { body: profile } = await api.get("/users/me", { token });
  expect(profile).toMatchObject({ id: player.id, email: player.email, displayName: "Jane Doe" });
});

test("an account can be restored by its user ID too", async () => {
  const player = await deleteAccountOf(await createUser());

  await restoreDeletedAccount(player.id);

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
});

test("the email can be given in any letter case", async () => {
  const player = await deleteAccountOf(await createUser());

  await restoreDeletedAccount(player.email.toUpperCase());

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
});

test("a Gmail account is found by the address the player writes from, dots and +tag included, as sign-up stored it without them", async () => {
  const player = await createUser();
  const local = `janedoe${Date.now()}`;
  // What sign-up stores for Jane.Doe…+cincin@gmail.com: express-validator's normalizeEmail()
  await prisma.user.update({ where: { id: player.id }, data: { email: `${local}@gmail.com` } });
  await deleteAccountOf({ ...player, email: `${local}@gmail.com` });

  await restoreDeletedAccount(`Jane.Doe${local.slice("janedoe".length)}+cincin@gmail.com`);

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
});

test("a Yahoo address with a -keyword doesn't restore the account of its base name, which may be someone else's", async () => {
  const player = await createUser();
  const base = `mary${Date.now()}`;
  await prisma.user.update({ where: { id: player.id }, data: { email: `${base}@yahoo.com` } });
  await deleteAccountOf({ ...player, email: `${base}@yahoo.com` });

  await expect(restoreDeletedAccount(`${base}-shop@yahoo.com`)).rejects.toMatchObject({ statusCode: 404 });

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).not.toBeNull();
});

test("an email two accounts share but for letter case is refused, asking for the user ID", async () => {
  const player = await deleteAccountOf(await createUser());
  await createUser().then(({ id }) => prisma.user.update({ where: { id }, data: { email: player.email.toUpperCase() } }));

  await expect(restoreDeletedAccount(player.email)).rejects.toThrow(/user ID/);

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toEqual(expect.any(Date));
});

test("an account the purge has already erased is refused, and stays erased", async () => {
  const player = await deleteAccountOf(await createUser(), { daysAgo: 31 });
  await purgeDeletedAccounts();

  // By ID: the purge replaced the email
  await expect(restoreDeletedAccount(player.id)).rejects.toThrow(/already erased/);

  expect(await prisma.user.findUnique({ where: { id: player.id }, select: { deletedAt: true, displayName: true } }))
    .toEqual({ deletedAt: expect.any(Date), displayName: "Deleted player" });
});

test("an account past the grace period that the purge hasn't reached yet is refused: it's due to be erased", async () => {
  const player = await deleteAccountOf(await createUser(), { daysAgo: 30.5 });

  await expect(restoreDeletedAccount(player.email)).rejects.toThrow(/grace period/);

  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toEqual(expect.any(Date));
});

test("an account that isn't deleted is refused", async () => {
  const player = await createUser();

  await expect(restoreDeletedAccount(player.email)).rejects.toThrow(/isn't deleted/);
});

test("an email or ID that matches no account is refused", async () => {
  await expect(restoreDeletedAccount("nobody@example.invalid")).rejects.toThrow(/No account/);
});

test("a restored player isn't put back in the clubs they left on deleting it, but can join again", async () => {
  const admin = await createUser({ tier: "PRO" });
  const adminToken = await api.login(admin.email);
  const { body: club } = await api.post("/clubs", { name: "Club", seasonType: "ROLLING" }, { token: adminToken });
  const player = await createUser();
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);
  await deleteAccountOf(player);

  await restoreDeletedAccount(player.email);

  const token = await api.login(player.email);
  expect((await api.get("/clubs", { token })).body).toEqual([]);
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token })).status).toBe(200);
});

test("a restored player doesn't get back the club she ran: it stays with the member it passed to, and she joins again as a member", async () => {
  const player = await createUser();
  const { body: club } = await api.post("/clubs", { name: "Her club", seasonType: "ROLLING" }, { token: await api.login(player.email) });
  const sam = await createUser();
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(sam.email) })).status).toBe(200);
  await deleteAccountOf(player);

  await restoreDeletedAccount(player.email);

  const token = await api.login(player.email);
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token })).status).toBe(200);
  const { body: rejoined } = await api.get(`/clubs/${club.id}`, { token });
  expect(rejoined.isAdmin).toBe(false);
  expect(rejoined.adminId).toBe(sam.id);
  expect(rejoined.members.find(({ userId }) => userId === player.id).role).toBe("MEMBER");
});

test("a restored player whose club was archived on deleting her account can't join it again", async () => {
  const player = await createUser();
  const { body: club } = await api.post("/clubs", { name: "Her club", seasonType: "ROLLING" }, { token: await api.login(player.email) });
  await deleteAccountOf(player);

  await restoreDeletedAccount(player.email);

  const token = await api.login(player.email);
  expect((await api.get("/clubs", { token })).body).toEqual([]);
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token })).status).toBe(410);
});

// ─── The support script ───

const SCRIPT = path.join(__dirname, "../../scripts/restore-account.js");

/** Run the support script as support would, with `args`: { code, stdout, stderr }. */
function runScript(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test("the support script restores the account it's given and says what the player gets back and what not", async () => {
  const player = await deleteAccountOf(await createUser());

  const run = await runScript(player.email);

  expect(run.code).toBe(0);
  expect(run.stdout).toContain(player.id);
  expect(run.stdout).toMatch(/sign in again/i);
  expect(run.stdout).toMatch(/subscribe again/i);
  expect(run.stdout).toMatch(/clubs/i);
  expect(run.stdout).toMatch(/club they ran went to another member/i);
  expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
}, 20000);

test("the support script says why it refused, and fails", async () => {
  const player = await createUser();

  const run = await runScript(player.email);

  expect(run.code).toBe(1);
  expect(run.stderr).toMatch(/isn't deleted/);
}, 20000);

test("the support script without an email or user ID says how to use it, and fails", async () => {
  const run = await runScript();

  expect(run.code).toBe(1);
  expect(run.stderr).toMatch(/Usage: node scripts\/restore-account\.js <email or user ID>/);
}, 20000);
