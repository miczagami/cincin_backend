/**
 * Pro ending (Stripe's customer.subscription.deleted webhook) takes a player out of the clubs past
 * the Free limit, keeping the oldest. A club they run among those passes on as it does when an
 * admin deletes their account (#59): to its longest-standing member, who is told (#50), or is
 * archived with nobody left to run it. Webhooks are signed with the real SDK, as Stripe signs them.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_cincinDowngradeClubs";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_cincinDowngradeClubs";

// Deleting an account cancels its subscription in Stripe at once
const mockStripeApi = { subscriptions: { cancel: jest.fn(async (id) => ({ id, status: "canceled" })) } };
jest.mock("stripe", () => require("./helpers").stripeWithMockedCalls(mockStripeApi));

const { webhooks } = jest.requireActual("stripe");
const {
  startServer, client, createUser, prisma, holdWrites, faultedWriteStarted, writeWaitingForRow, clearWriteFault,
} = require("./helpers");

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());
afterEach(() => clearWriteFault());

/** A player paying for Pro through Stripe, so allowed several clubs. */
async function subscriber() {
  const player = await createUser({ tier: "PRO" });
  const stripe = { subscriptionId: `sub_${player.id}`, stripeCustomerId: `cus_${player.id}` };
  await prisma.user.update({ where: { id: player.id }, data: { ...stripe, subscriptionStatus: "active", subscriptionPlan: "monthly" } });
  return { ...player, ...stripe };
}

let events = 0;
/** Stripe tells the API the player's subscription has ended: they are Free from now. */
function proEnds(player) {
  events += 1;
  const payload = JSON.stringify({
    id: `evt_downgrade_${events}`,
    object: "event",
    type: "customer.subscription.deleted",
    data: { object: { id: player.subscriptionId, object: "subscription", customer: player.stripeCustomerId, status: "canceled" } },
  });
  return fetch(`${server.url}/api/subscription/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET }),
    },
    body: payload,
  });
}

/** `player`'s membership of a club joined (or created) on `joinedAt`, so the oldest is the one Free keeps. */
const joinedOn = (clubId, player, joinedAt) => prisma.cellarMember.update({
  where: { clubId_userId: { clubId, userId: player.id } }, data: { joinedAt },
});

/** A club `admin` runs, named `name`, with each of `joiners` ({ member, joinedAt }) in it. */
async function clubRunBy(admin, { name = "Her club", joiners = [] } = {}) {
  const { body: club } = await api.post("/clubs", { name, seasonType: "ROLLING" }, { token: await api.login(admin.email) });
  for (const { member, joinedAt } of joiners) {
    expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(member.email) })).status).toBe(200);
    await joinedOn(club.id, member, joinedAt);
  }
  return club;
}

/** The player's oldest club, run by someone else: the one Free lets them keep. */
async function oldestClubOf(player) {
  const club = await clubRunBy(await createUser({ tier: "PRO" }), { name: "Kept club" });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);
  await joinedOn(club.id, player, new Date("2024-01-01"));
  return club;
}

const membershipOf = (clubId, userId) => prisma.cellarMember.findUnique({
  where: { clubId_userId: { clubId, userId } }, select: { role: true, leftAt: true },
});
const clubState = (clubId) => prisma.cellarClub.findUnique({ where: { id: clubId }, select: { adminId: true, archivedAt: true } });
const handedToThem = (player) => prisma.notification.findMany({
  where: { userId: player.id, type: "club_handed_to_you" }, select: { title: true, body: true, data: true },
});

test("a club the player runs past the Free limit passes to its longest-standing member, who is told they now run it", async () => {
  const player = await subscriber();
  const kept = await oldestClubOf(player);
  const [sam, alex] = [await createUser(), await createUser()];
  const club = await clubRunBy(player, {
    name: "Friday Reds",
    joiners: [{ member: sam, joinedAt: new Date("2026-03-01") }, { member: alex, joinedAt: new Date("2025-06-01") }],
  });

  expect((await proEnds(player)).status).toBe(200);

  expect(await clubState(club.id)).toEqual({ adminId: alex.id, archivedAt: null });
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await membershipOf(kept.id, player.id)).toEqual({ role: "MEMBER", leftAt: null });
  const { body: asAlex } = await api.get(`/clubs/${club.id}`, { token: await api.login(alex.email) });
  expect(asAlex.isAdmin).toBe(true);
  expect(asAlex.members.map(({ userId }) => userId)).not.toContain(player.id);
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "MEMBER_LEFT", actorId: player.id } })).toBe(1);

  expect(await handedToThem(alex)).toEqual([{
    title: "You now run Friday Reds",
    body: expect.stringContaining("Friday Reds"),
    data: expect.objectContaining({ clubId: club.id, appPath: `/clubs/${club.id}` }),
  }]);
  expect(await handedToThem(sam)).toEqual([]);
  const [notice] = await prisma.notification.findMany({ where: { userId: player.id, type: "club_membership_reduced" }, select: { body: true } });
  expect(notice.body).toMatch(/longest-standing member/);
});

test("a club the player runs alone past the Free limit is archived, as its admin would archive it", async () => {
  const player = await subscriber();
  await oldestClubOf(player);
  const club = await clubRunBy(player);

  expect((await proEnds(player)).status).toBe(200);

  expect(await clubState(club.id)).toEqual({ adminId: player.id, archivedAt: expect.any(Date) });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "SEASON_ENDED" } })).toBe(1);
  expect(await prisma.notification.count({ where: { type: "club_handed_to_you", data: { path: ["clubId"], equals: club.id } } })).toBe(0);
});

test("a club the player only belongs to past the Free limit is left as before: its admin stays, and its feed says nothing", async () => {
  const player = await subscriber();
  await oldestClubOf(player);
  const admin = await createUser({ tier: "PRO" });
  const club = await clubRunBy(admin, { name: "Their club" });
  expect((await api.post("/clubs/join", { inviteCode: club.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);

  expect((await proEnds(player)).status).toBe(200);

  expect(await clubState(club.id)).toEqual({ adminId: admin.id, archivedAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await prisma.clubActivity.count({ where: { clubId: club.id, type: "MEMBER_LEFT" } })).toBe(0);
  expect(await handedToThem(admin)).toEqual([]);
  const [notice] = await prisma.notification.findMany({ where: { userId: player.id, type: "club_membership_reduced" }, select: { body: true } });
  expect(notice.body).not.toMatch(/longest-standing member/);
});

test("the club the player keeps under the Free limit stays theirs to run", async () => {
  const player = await subscriber();
  const sam = await createUser();
  const club = await clubRunBy(player, { joiners: [{ member: sam, joinedAt: new Date("2025-01-01") }] });
  await joinedOn(club.id, player, new Date("2024-01-01"));
  const admin = await createUser({ tier: "PRO" });
  const theirs = await clubRunBy(admin, { name: "Their club" });
  expect((await api.post("/clubs/join", { inviteCode: theirs.inviteCode }, { token: await api.login(player.email) })).status).toBe(200);

  expect((await proEnds(player)).status).toBe(200);

  expect(await clubState(club.id)).toEqual({ adminId: player.id, archivedAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(theirs.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await handedToThem(sam)).toEqual([]);
});

test("a member who leaves just after being chosen to run the club is passed over for the next", async () => {
  const player = await subscriber();
  await oldestClubOf(player);
  const [sam, alex] = [await createUser(), await createUser()];
  const club = await clubRunBy(player, {
    joiners: [{ member: sam, joinedAt: new Date("2025-01-01") }, { member: alex, joinedAt: new Date("2025-06-01") }],
  });
  // The downgrade has chosen Sam, and waits before making him admin, while he leaves the club
  const release = await holdWrites({ op: "UPDATE", table: "cellar_clubs", where: `NEW."adminId" = '${sam.id}'` });
  const ending = proEnds(player);
  await faultedWriteStarted();
  expect((await api.post(`/clubs/${club.id}/leave`, {}, { token: await api.login(sam.email) })).status).toBe(200);
  await release();

  expect((await ending).status).toBe(200);
  expect(await clubState(club.id)).toEqual({ adminId: alex.id, archivedAt: null });
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, sam.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
  expect(await handedToThem(alex)).toHaveLength(1);
  expect(await handedToThem(sam)).toEqual([]);
});

test("a club handed to the player just as Pro ends takes them out as its admin, and passes on in turn", async () => {
  const player = await subscriber();
  await oldestClubOf(player);
  const admin = await subscriber();
  const alex = await createUser();
  const club = await clubRunBy(admin, {
    name: "Their club",
    joiners: [{ member: player, joinedAt: new Date("2025-01-01") }, { member: alex, joinedAt: new Date("2025-06-01") }],
  });
  // Deleting the admin's account has made the player admin, not yet for everyone to see, when the
  // downgrade takes them out of the club
  const release = await holdWrites({
    op: "UPDATE", table: "cellar_members", where: `NEW."userId" = '${admin.id}' AND OLD.role = 'ADMIN' AND NEW.role = 'MEMBER'`,
  });
  const deleting = api.delete("/users/me", { token: await api.login(admin.email) });
  await faultedWriteStarted();
  const ending = proEnds(player);
  await writeWaitingForRow();
  await release();

  expect((await deleting).status).toBe(200);
  expect((await ending).status).toBe(200);
  expect(await clubState(club.id)).toEqual({ adminId: alex.id, archivedAt: null });
  expect(await membershipOf(club.id, alex.id)).toEqual({ role: "ADMIN", leftAt: null });
  expect(await membershipOf(club.id, player.id)).toEqual({ role: "MEMBER", leftAt: expect.any(Date) });
});
