/**
 * Clubs whose admin deleted their account before deleting one handed the club over (#49): support
 * runs scripts/hand-over-deleted-admins-clubs.js once (owner decision, 2026-12-03), and each passes
 * on as a deletion now passes it on.
 */
const { execFile } = require("node:child_process");
const path = require("node:path");
const { startServer, client, createUser, prisma } = require("./helpers");
const { handOverClubsOfDeletedAdmins } = require("../../src/services/cellarClubService");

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

/** A club `admin` runs, with each of `joiners` ({ member, joinedAt }) in it. */
async function clubRunBy(admin, joiners = []) {
  const { body: club } = await api.post("/clubs", { name: "Old club", seasonType: "ROLLING" }, { token: await api.login(admin.email) });
  for (const { member, joinedAt } of joiners) {
    expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) })).status).toBe(200);
    await prisma.cellarMember.update({ where: { clubId_userId: { clubId: club.id, userId: member.id } }, data: { joinedAt } });
  }
  return club;
}

/** Mark the account deleted as deleting one did before 2026-12-03: its memberships untouched. */
const deletedBeforeHandOvers = (player) => prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date("2026-11-15") } });

const membershipOf = (clubId, userId) => prisma.cellarMember.findUnique({
  where: { clubId_userId: { clubId, userId } }, select: { role: true, leftAt: true },
});
const clubState = (clubId) => prisma.cellarClub.findUnique({ where: { id: clubId }, select: { adminId: true, archivedAt: true } });

test("a club whose admin was deleted before hand-overs passes to its longest-standing live member, and the deleted admin leaves it", async () => {
  const [admin, sam, alex] = [await createUser(), await createUser(), await createUser()];
  const club = await clubRunBy(admin, [
    { member: alex, joinedAt: new Date("2025-06-01") }, { member: sam, joinedAt: new Date("2025-01-01") },
  ]);
  await deletedBeforeHandOvers(admin);

  const { handedOver, archived } = await handOverClubsOfDeletedAdmins();

  expect(handedOver).toContainEqual({ clubId: club.id, from: admin.id, to: sam.id });
  expect(archived).not.toContainEqual(expect.objectContaining({ clubId: club.id }));
  expect(await clubState(club.id)).toEqual({ adminId: sam.id, archivedAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, admin.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect((await api.post(`/clubs/${club.id}/archive`, {}, { token: await api.login(sam.email) })).status).toBe(200);
});

test("such a club with nobody live left in it is archived", async () => {
  const [admin, ghost] = [await createUser(), await createUser()];
  const club = await clubRunBy(admin, [{ member: ghost, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(ghost);
  await deletedBeforeHandOvers(admin);

  const { handedOver, archived } = await handOverClubsOfDeletedAdmins();

  expect(archived).toContainEqual({ clubId: club.id, from: admin.id });
  expect(handedOver).not.toContainEqual(expect.objectContaining({ clubId: club.id }));
  expect(await clubState(club.id)).toEqual({ adminId: admin.id, archivedAt: expect.any(Date) });
});

test("clubs run by live admins, and clubs already archived, are left as they are", async () => {
  const [live, deleted, sam, alex] = [await createUser(), await createUser(), await createUser(), await createUser()];
  const running = await clubRunBy(live, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  const archivedClub = await clubRunBy(deleted, [{ member: alex, joinedAt: new Date("2025-01-01") }]);
  expect((await api.post(`/clubs/${archivedClub.id}/archive`, {}, { token: await api.login(deleted.email) })).status).toBe(200);
  const archivedAt = (await clubState(archivedClub.id)).archivedAt;
  await deletedBeforeHandOvers(deleted);

  const { pending } = await handOverClubsOfDeletedAdmins({ dryRun: true });
  const { handedOver, archived } = await handOverClubsOfDeletedAdmins();

  expect(pending.map(({ clubId }) => clubId)).not.toEqual(expect.arrayContaining([running.id]));
  expect(pending.map(({ clubId }) => clubId)).not.toEqual(expect.arrayContaining([archivedClub.id]));

  const touched = [...handedOver, ...archived].map(({ clubId }) => clubId);
  expect(touched).not.toContain(running.id);
  expect(touched).not.toContain(archivedClub.id);
  expect(await clubState(running.id)).toEqual({ adminId: live.id, archivedAt: null });
  expect(await clubState(archivedClub.id)).toEqual({ adminId: deleted.id, archivedAt });
});

test("run again, it finds nothing left to do", async () => {
  const [admin, sam] = [await createUser(), await createUser()];
  const club = await clubRunBy(admin, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(admin);
  await handOverClubsOfDeletedAdmins();

  const { handedOver, archived } = await handOverClubsOfDeletedAdmins();

  expect([...handedOver, ...archived].map(({ clubId }) => clubId)).not.toContain(club.id);
  expect(await clubState(club.id)).toEqual({ adminId: sam.id, archivedAt: null });
});

test("a dry run lists the clubs it would hand over and changes nothing", async () => {
  const [admin, sam] = [await createUser(), await createUser()];
  const club = await clubRunBy(admin, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(admin);

  const { pending } = await handOverClubsOfDeletedAdmins({ dryRun: true });

  expect(pending).toContainEqual({ clubId: club.id, name: "Old club", from: admin.id });
  expect(await clubState(club.id)).toEqual({ adminId: admin.id, archivedAt: null });
  expect(await membershipOf(club.id, admin.id)).toEqual({ role: "ADMIN", leftAt: null });
});

// ─── The support script ───

const SCRIPT = path.join(__dirname, "../../scripts/hand-over-deleted-admins-clubs.js");

function runScript(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test("the script with --dry-run says which clubs it would hand over, and changes nothing", async () => {
  const [admin, sam] = [await createUser(), await createUser()];
  const club = await clubRunBy(admin, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(admin);

  const run = await runScript("--dry-run");

  expect(run.code).toBe(0);
  expect(run.stdout).toContain(club.id);
  expect(run.stdout).toMatch(/dry run/i);
  expect(await clubState(club.id)).toEqual({ adminId: admin.id, archivedAt: null });
}, 20000);

test("the script hands the clubs over and says where each went", async () => {
  const [admin, sam] = [await createUser(), await createUser()];
  const club = await clubRunBy(admin, [{ member: sam, joinedAt: new Date("2025-01-01") }]);
  await deletedBeforeHandOvers(admin);

  const run = await runScript();

  expect(run.code).toBe(0);
  expect(run.stdout).toMatch(new RegExp(`${club.id}.*${sam.id}`));
  expect(await clubState(club.id)).toEqual({ adminId: sam.id, archivedAt: null });
}, 20000);
