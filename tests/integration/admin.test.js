/**
 * The admin dashboard's API (/api/admin, documentation/ADMIN-DASHBOARD.md): staff only, by role;
 * the support fixes, comped Pro, settings and flags, announcements, and the audit log behind them.
 */
const { startServer, client, createUser, prisma } = require("./helpers");
const subscriptionService = require("../../src/services/subscriptionService");
const { setStaffRole } = require("../../scripts/set-staff-role");

const DAY = 24 * 3600 * 1000;
const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";

let server;
let api;
let supportStaff;
let adminStaff;
let supportToken;
let adminToken;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  supportStaff = await createUser({ name: "Sam Support" });
  adminStaff = await createUser({ name: "Ada Admin" });
  await setStaffRole(supportStaff.id, "support");
  await setStaffRole(adminStaff.id, "admin");
  supportToken = await api.login(supportStaff.email);
  adminToken = await api.login(adminStaff.email);
});
afterEach(async () => {
  // Settings are shared by the whole database: put each back for the next test and suite
  for (const { key } of (await api.get("/admin/settings", { token: adminToken })).body.settings) {
    await api.delete(`/admin/settings/${key}`, { token: adminToken });
  }
});
afterAll(async () => {
  server.close();
  await prisma.$disconnect();
});

const lastAction = (targetId) =>
  prisma.staffAction.findFirst({ where: { targetId }, orderBy: { createdAt: "desc" } });

describe("who can use it", () => {
  test("a request without a sign-in is refused 401", async () => {
    expect((await api.get("/admin/me")).status).toBe(401);
  });

  test("a player who isn't staff is refused 403", async () => {
    const token = await api.login((await createUser()).email);
    const res = await api.get("/admin/users", { token });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Staff access required");
  });

  test("staff see their role", async () => {
    const res = await api.get("/admin/me", { token: supportToken });
    expect(res.body.staff).toEqual({ id: supportStaff.id, email: supportStaff.email, role: "SUPPORT" });
  });

  test("support staff can't change settings, comp Pro, send announcements or read the whole audit log", async () => {
    const player = await createUser();
    expect((await api.put("/admin/settings/freeMonthlyScans", { value: 9 }, { token: supportToken })).status).toBe(403);
    expect((await api.post(`/admin/users/${player.id}/comp-pro`, { days: 7, reason: "ticket 1" }, { token: supportToken })).status).toBe(403);
    expect((await api.post("/admin/announcements", { audience: "all", title: "Hi", body: "Hello" }, { token: supportToken })).status).toBe(403);
    expect((await api.get("/admin/audit-log", { token: supportToken })).status).toBe(403);
  });

  test("taking a staff role away stops it working at once, and signs them out", async () => {
    const staff = await createUser();
    await setStaffRole(staff.id, "support");
    const token = await api.login(staff.email);
    expect((await api.get("/admin/me", { token })).status).toBe(200);

    await setStaffRole(staff.email, "none");

    expect((await api.get("/admin/me", { token })).status).toBe(401);
    const again = await api.login(staff.email);
    expect((await api.get("/admin/me", { token: again })).status).toBe(403);
  });

  test("a staff role can't go to an account without a password", async () => {
    const social = await prisma.user.create({ data: { email: `social${Date.now()}@test.com`, displayName: "Social", authProvider: "GOOGLE" } });
    await expect(setStaffRole(social.id, "support")).rejects.toThrow(/Google or Apple only/);
  });
});

describe("looking a player up", () => {
  test("by part of their email, then their details", async () => {
    const player = await createUser({ name: "Findable Fran" });
    await api.login(player.email);

    const found = await api.get(`/admin/users?q=${encodeURIComponent(player.email.slice(0, 12).toUpperCase())}`, { token: supportToken });
    expect(found.body.users.map((u) => u.id)).toContain(player.id);

    const detail = await api.get(`/admin/users/${player.id}`, { token: supportToken });
    expect(detail.status).toBe(200);
    expect(detail.body.user).toMatchObject({ id: player.id, displayName: "Findable Fran", subscriptionTier: "FREE", compActive: false });
    expect(detail.body.user).not.toHaveProperty("passwordHash");
    expect(detail.body.sessions).toHaveLength(1);
  });

  test("an unknown ID is 404", async () => {
    expect((await api.get("/admin/users/nobody", { token: supportToken })).status).toBe(404);
  });
});

describe("account fixes", () => {
  test("restoring a deleted account lets the player sign in again, and is in the audit log", async () => {
    const player = await createUser();
    expect((await api.delete("/users/me", { token: await api.login(player.email) })).status).toBe(200);

    const res = await api.post(`/admin/users/${player.id}/restore`, {}, { token: supportToken });

    expect(res.status).toBe(200);
    await api.login(player.email);
    expect(await lastAction(player.id)).toMatchObject({ action: "user.restore", actorId: supportStaff.id, targetType: "user" });
  });

  test("signing a player out everywhere ends their sessions", async () => {
    const player = await createUser();
    const token = await api.login(player.email);

    const res = await api.post(`/admin/users/${player.id}/sign-out`, {}, { token: supportToken });

    expect(res.body.sessionsEnded).toBe(1);
    expect((await api.get("/users/me", { token })).status).toBe(401);
  });

  test("resetting scans gives a Free player this month's scans back", async () => {
    const player = await createUser();
    await prisma.user.update({ where: { id: player.id }, data: { monthlyScansUsed: 5 } });

    await api.post(`/admin/users/${player.id}/reset-scans`, {}, { token: supportToken });

    expect((await prisma.user.findUnique({ where: { id: player.id } })).monthlyScansUsed).toBe(0);
    expect((await lastAction(player.id)).details).toEqual({ scansUsedBefore: 5 });
  });

  test("marking an email verified needs a reason", async () => {
    const player = await createUser({ emailVerified: false });
    expect((await api.post(`/admin/users/${player.id}/verify-email`, {}, { token: supportToken })).status).toBe(400);

    const res = await api.post(`/admin/users/${player.id}/verify-email`, { reason: "Ticket 42, confirmed by reply" }, { token: supportToken });

    expect(res.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: player.id } })).emailVerified).toBe(true);
  });

  test("staff can't fix their own account, and support staff can't change another staff member's", async () => {
    expect((await api.post(`/admin/users/${supportStaff.id}/reset-scans`, {}, { token: supportToken })).status).toBe(403);
    expect((await api.post(`/admin/users/${adminStaff.id}/sign-out`, {}, { token: supportToken })).status).toBe(403);
  });
});

describe("deleting a player", () => {
  const remove = (player, body, token = adminToken) => api.post(`/admin/users/${player.id}/delete`, body, { token });

  test("an admin deletes an account as the player would, and can restore it in the grace period", async () => {
    const player = await createUser();
    const playerToken = await api.login(player.email);

    const res = await remove(player, { confirmEmail: player.email.toUpperCase(), reason: "Ticket 12, asked by email" });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    const deleted = await prisma.user.findUnique({ where: { id: player.id } });
    expect(deleted.deletedAt).not.toBeNull();
    expect(await prisma.session.count({ where: { userId: player.id } })).toBe(0);
    expect((await api.get("/users/me", { token: playerToken })).status).toBe(401);
    expect((await lastAction(player.id))).toMatchObject({ action: "user.delete", actorId: adminStaff.id, details: { reason: "Ticket 12, asked by email" } });
    const detail = await api.get(`/admin/users/${player.id}`, { token: adminToken });
    expect(detail.body.user.graceEndsAt).not.toBeNull();

    expect((await api.post(`/admin/users/${player.id}/restore`, {}, { token: adminToken })).status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
  });

  test("needs the player's email typed to confirm, and a reason", async () => {
    const player = await createUser();

    expect((await remove(player, { confirmEmail: "someone@else.test", reason: "Ticket 12" })).status).toBe(400);
    expect((await remove(player, { reason: "Ticket 12" })).status).toBe(400);
    expect((await remove(player, { confirmEmail: player.email })).status).toBe(400);
    expect((await prisma.user.findUnique({ where: { id: player.id } })).deletedAt).toBeNull();
  });

  test("support staff can't, staff accounts and staff's own are refused, and a deleted one can't be deleted again", async () => {
    const player = await createUser();
    const body = (p) => ({ confirmEmail: p.email, reason: "Ticket 12" });

    expect((await remove(player, body(player), supportToken)).status).toBe(403);
    expect((await remove(adminStaff, body(adminStaff))).status).toBe(403);
    expect((await remove(supportStaff, body(supportStaff))).status).toBe(409);
    expect((await prisma.user.findUnique({ where: { id: supportStaff.id } })).deletedAt).toBeNull();

    expect((await remove(player, body(player))).status).toBe(200);
    expect((await remove(player, body(player))).status).toBe(409);
  });
});

describe("extra scans", () => {
  const scan = (token) => api.post("/scan/barcode", { barcode: "0000000000017" }, { token });
  const user = (id) => prisma.user.findUnique({ where: { id } });

  test("an admin grants extra scans, used once the month's free scans run out", async () => {
    const player = await createUser();
    const playerToken = await api.login(player.email);
    await api.put("/admin/settings/freeMonthlyScans", { value: 2 }, { token: adminToken });
    await prisma.user.update({ where: { id: player.id }, data: { monthlyScansUsed: 2 } });
    expect((await scan(playerToken)).status).toBe(429);

    const res = await api.post(`/admin/users/${player.id}/grant-scans`, { amount: 2, reason: "Ticket 9, scans failed" }, { token: adminToken });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bonusScans: 2 });
    expect((await api.get("/users/me", { token: playerToken })).body.bonusScans).toBe(2);
    expect((await scan(playerToken)).status).toBe(200);
    expect(await user(player.id)).toMatchObject({ monthlyScansUsed: 2, bonusScans: 1 });
    expect((await scan(playerToken)).status).toBe(200);
    expect((await scan(playerToken)).status).toBe(429);
    expect(await user(player.id)).toMatchObject({ monthlyScansUsed: 2, bonusScans: 0 });
    const action = await prisma.staffAction.findFirst({ where: { targetId: player.id, action: "user.grant_scans" } });
    expect(action.details).toEqual({ amount: 2, reason: "Ticket 9, scans failed" });
  });

  test("free scans are used first, and extra scans carry over into a new month", async () => {
    const player = await createUser();
    const playerToken = await api.login(player.email);
    await api.post(`/admin/users/${player.id}/grant-scans`, { amount: 3, reason: "Competition prize" }, { token: adminToken });

    expect((await scan(playerToken)).status).toBe(200);
    expect(await user(player.id)).toMatchObject({ monthlyScansUsed: 1, bonusScans: 3 });

    await prisma.user.update({ where: { id: player.id }, data: { scanResetDate: new Date(Date.now() - 40 * DAY) } });
    expect((await scan(playerToken)).status).toBe(200);
    expect(await user(player.id)).toMatchObject({ monthlyScansUsed: 1, bonusScans: 3 });
  });

  test("an admin can grant them to their own account, and the audit log says so", async () => {
    const res = await api.post(`/admin/users/${adminStaff.id}/grant-scans`, { amount: 5, reason: "Testing scans" }, { token: adminToken });

    expect(res.status).toBe(200);
    expect((await user(adminStaff.id)).bonusScans).toBeGreaterThanOrEqual(5);
    expect((await lastAction(adminStaff.id)).details).toEqual({ amount: 5, reason: "Testing scans", self: true });
  });

  test("support staff can't, and a grant needs an amount, a reason and an open account", async () => {
    const player = await createUser();
    const grant = (body, token = adminToken, id = player.id) => api.post(`/admin/users/${id}/grant-scans`, body, { token });

    expect((await grant({ amount: 2, reason: "Ticket 9" }, supportToken)).status).toBe(403);
    expect((await grant({ amount: 2, reason: "Ticket 9" }, supportToken, supportStaff.id)).status).toBe(403);
    expect((await grant({ reason: "Ticket 9" })).status).toBe(400);
    expect((await grant({ amount: 0, reason: "Ticket 9" })).status).toBe(400);
    expect((await grant({ amount: 2 })).status).toBe(400);
    expect((await grant({ amount: 1000, reason: "Ticket 9" })).status).toBe(200);
    expect((await grant({ amount: 1, reason: "Ticket 9" })).status).toBe(422);
    await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date() } });
    expect((await grant({ amount: 1, reason: "Ticket 9" })).status).toBe(409);
    expect((await user(player.id)).bonusScans).toBe(1000);
  });

  test("other support changes to staff's own account are still refused", async () => {
    expect((await api.post(`/admin/users/${adminStaff.id}/reset-scans`, {}, { token: adminToken })).status).toBe(403);
  });
});

describe("age verification override", () => {
  const yearsAgo = (n) => `${new Date().getUTCFullYear() - n}-01-15`;

  test("an admin marks a player's age verified, which lets them play, and the audit log keeps no date of birth", async () => {
    const player = await createUser({ ageVerified: false });
    const playerToken = await api.login(player.email);
    expect((await api.get(`/bottles/${BOTTLE_ID}`, { token: playerToken })).status).toBe(403);

    const res = await api.post(`/admin/users/${player.id}/age-verify`,
      { dateOfBirth: yearsAgo(30), region: "AU", reason: "Ticket 7, saw their licence" }, { token: adminToken });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ageVerified: true, region: "AU" });
    const after = await prisma.user.findUnique({ where: { id: player.id } });
    expect(after).toMatchObject({ ageVerified: true, ageVerifyRegion: "AU", ageVerifyMethod: "STAFF" });
    expect(after.dateOfBirth.toISOString().slice(0, 10)).toBe(yearsAgo(30));
    expect((await api.get(`/bottles/${BOTTLE_ID}`, { token: playerToken })).status).toBe(200);
    const action = await lastAction(player.id);
    expect(action.action).toBe("user.mark_age_verified");
    expect(action.details).toEqual({ reason: "Ticket 7, saw their licence", region: "AU" });
  });

  test("is refused under the region's drinking age", async () => {
    const player = await createUser({ ageVerified: false });
    const res = await api.post(`/admin/users/${player.id}/age-verify`,
      { dateOfBirth: yearsAgo(19), region: "US", reason: "Ticket 8" }, { token: adminToken });

    expect(res.status).toBe(422);
    expect((await prisma.user.findUnique({ where: { id: player.id } })).ageVerified).toBe(false);
  });

  test("needs a date of birth, a known region and a reason", async () => {
    const player = await createUser({ ageVerified: false });
    const post = (body) => api.post(`/admin/users/${player.id}/age-verify`, body, { token: adminToken });
    expect((await post({ region: "AU", reason: "Ticket 9" })).status).toBe(400);
    expect((await post({ dateOfBirth: "15/01/1990", region: "AU", reason: "Ticket 9" })).status).toBe(400);
    expect((await post({ dateOfBirth: yearsAgo(30), region: "FR", reason: "Ticket 9" })).status).toBe(400);
    expect((await post({ dateOfBirth: yearsAgo(30), region: "AU" })).status).toBe(400);
  });

  test("support staff require a reported player to prove their age, which stops them playing until an admin sees proof", async () => {
    const player = await createUser();
    const playerToken = await api.login(player.email);
    await api.post("/auth/age-verify/declare", { dateOfBirth: "1990-01-15", region: "AU" }, { token: playerToken });
    const requireProof = (body) => api.post(`/admin/users/${player.id}/require-age-proof`, body, { token: supportToken });

    expect((await requireProof({})).status).toBe(400); // a reason is needed
    const res = await requireProof({ reason: "Ticket 11: reported as under age" });

    expect(res.status).toBe(200);
    const after = await prisma.user.findUnique({ where: { id: player.id } });
    expect(after).toMatchObject({ ageVerified: false, ageProofRequired: "REPORTED", dateOfBirth: null, ageVerifyMethod: null });
    expect((await api.get(`/bottles/${BOTTLE_ID}`, { token: playerToken })).status).toBe(403);
    expect((await api.post("/auth/age-verify/declare", { dateOfBirth: "1990-01-15", region: "AU" }, { token: playerToken })).body)
      .toEqual({ status: "proof_required" });
    expect((await lastAction(player.id))).toMatchObject({ action: "user.require_age_proof", details: { reason: "Ticket 11: reported as under age" } });
    expect((await requireProof({ reason: "Ticket 12" })).status).toBe(409);

    await api.post(`/admin/users/${player.id}/age-verify`,
      { dateOfBirth: yearsAgo(30), region: "AU", reason: "Ticket 11: saw their passport" }, { token: adminToken });
    expect(await prisma.user.findUnique({ where: { id: player.id } }))
      .toMatchObject({ ageVerified: true, ageProofRequired: null, ageVerifyMethod: "STAFF" });
    expect((await api.get(`/bottles/${BOTTLE_ID}`, { token: playerToken })).status).toBe(200);
  });

  test("is for admin staff only, not on their own account, and not twice", async () => {
    const body = { dateOfBirth: yearsAgo(30), region: "AU", reason: "Ticket 10" };
    const player = await createUser({ ageVerified: false });
    expect((await api.post(`/admin/users/${player.id}/age-verify`, body, { token: supportToken })).status).toBe(403);
    expect((await api.post(`/admin/users/${adminStaff.id}/age-verify`, body, { token: adminToken })).status).toBe(403);
    const verified = await createUser();
    expect((await api.post(`/admin/users/${verified.id}/age-verify`, body, { token: adminToken })).status).toBe(409);
  });
});

describe("comped Pro", () => {
  const comp = (player, days = 7) =>
    api.post(`/admin/users/${player.id}/comp-pro`, { days, reason: "Ticket 7: app outage" }, { token: adminToken });

  test("makes a Free player Pro until it runs out, which the app is told", async () => {
    const player = await createUser();

    const res = await comp(player);

    expect(res.status).toBe(200);
    const { body: status } = await api.get("/subscription/status", { token: await api.login(player.email) });
    expect(status).toMatchObject({ tier: "PRO", status: "comped", isActive: true });
    expect(new Date(status.currentPeriodEnd).getTime()).toBeCloseTo(Date.now() + 7 * DAY, -5);
  });

  test("a second comp adds to the first", async () => {
    const player = await createUser();
    await comp(player, 7);
    const { body } = await comp(player, 3);
    expect(new Date(body.compProUntil).getTime()).toBeCloseTo(Date.now() + 10 * DAY, -5);
  });

  test("is refused for a player with a paid subscription", async () => {
    const player = await createUser({ tier: "PRO" });
    await prisma.user.update({ where: { id: player.id }, data: { subscriptionId: "sub_paid", subscriptionStatus: "active" } });
    const res = await comp(player);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Stripe/);
  });

  test("outlasts a paid subscription Stripe ends", async () => {
    const player = await createUser({ tier: "PRO" });
    await prisma.user.update({ where: { id: player.id }, data: { stripeCustomerId: `cus_${player.id}`, subscriptionId: "sub_x", subscriptionStatus: "past_due" } });
    expect((await comp(player)).status).toBe(200);

    await subscriptionService.handleWebhookEvent({ type: "customer.subscription.deleted", data: { object: { customer: `cus_${player.id}` } } });

    expect((await prisma.user.findUnique({ where: { id: player.id } })).subscriptionTier).toBe("PRO");
  });

  test("once run out, the hourly job makes the player Free again, leaving clubs past the Free limit", async () => {
    const player = await createUser();
    await comp(player);
    const clubs = [];
    for (const name of ["First", "Second"]) {
      const host = await createUser();
      const club = await prisma.cellarClub.create({ data: { name, adminId: host.id, inviteCode: Math.random().toString(36).slice(2, 8).toUpperCase() } });
      await prisma.cellarMember.create({ data: { clubId: club.id, userId: player.id, joinedAt: new Date(Date.now() - (clubs.length + 1) * 1000) } });
      clubs.push(club);
    }
    await prisma.user.update({ where: { id: player.id }, data: { compProUntil: new Date(Date.now() - 1000) } });

    expect(await subscriptionService.expireCompedPro()).toBeGreaterThanOrEqual(1);

    const after = await prisma.user.findUnique({ where: { id: player.id } });
    expect(after).toMatchObject({ subscriptionTier: "FREE", compProUntil: null });
    const still = await prisma.cellarMember.count({ where: { userId: player.id, leftAt: null } });
    expect(still).toBe(1);
  });

  test("ending it early makes the player Free", async () => {
    const player = await createUser();
    await comp(player);
    const res = await api.post(`/admin/users/${player.id}/end-comp-pro`, { reason: "Given in error" }, { token: adminToken });
    expect(res.body).toEqual({ tier: "FREE" });
  });

  test("ends when the player deletes their account, and a restore doesn't bring it back", async () => {
    const player = await createUser();
    await comp(player);
    await api.delete("/users/me", { token: await api.login(player.email) });
    await api.post(`/admin/users/${player.id}/restore`, {}, { token: supportToken });
    expect(await prisma.user.findUnique({ where: { id: player.id } })).toMatchObject({ subscriptionTier: "FREE", compProUntil: null });
  });
});

describe("settings", () => {
  test("a change reaches the app's config and the API's checks, and is in the audit log", async () => {
    const pro = await createUser({ tier: "PRO" });
    const token = await api.login(pro.email);
    expect((await api.post("/games", { bottleId: BOTTLE_ID, maxRounds: 15 }, { token })).status).toBe(201);

    const res = await api.put("/admin/settings/gameMaxRounds", { value: 10 }, { token: adminToken });

    expect(res.body).toEqual({ previous: 20, value: 10 });
    expect((await api.get("/app-config")).body.settings.gameMaxRounds).toBe(10);
    const refused = await api.post("/games", { bottleId: BOTTLE_ID, maxRounds: 15 }, { token });
    expect(refused.status).toBe(400);
    expect(refused.body.details[0].message).toBe("Max rounds must be 1–10");
    expect(await lastAction("gameMaxRounds")).toMatchObject({ action: "setting.update", details: { previous: 20, value: 10 } });
  });

  test("a value out of bounds, of the wrong type, or out of order with its pair is refused", async () => {
    expect((await api.put("/admin/settings/freeMonthlyScans", { value: 1000 }, { token: adminToken })).status).toBe(400);
    expect((await api.put("/admin/settings/freeMonthlyScans", { value: "5" }, { token: adminToken })).status).toBe(400);
    const res = await api.put("/admin/settings/gameMinTimerSecs", { value: 400 }, { token: adminToken });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not be more than longest guess timer/);
    expect((await api.put("/admin/settings/nope", { value: 1 }, { token: adminToken })).status).toBe(404);
  });

  test("a Free player's scans follow the monthly limit staff set", async () => {
    const player = await createUser();
    await prisma.user.update({ where: { id: player.id }, data: { monthlyScansUsed: 5 } });
    await api.put("/admin/settings/freeMonthlyScans", { value: 8 }, { token: adminToken });
    const { checkScanLimit } = require("../../src/utils/helpers");
    expect(checkScanLimit(await prisma.user.findUnique({ where: { id: player.id } }))).toMatchObject({ allowed: true, remaining: 3 });
  });

  test("maintenance mode answers players 503, but staff can still sign in and use the dashboard", async () => {
    const player = await createUser();
    const token = await api.login(player.email);
    await api.put("/admin/settings/maintenanceMessage", { value: "Back at 5pm" }, { token: adminToken });

    await api.put("/admin/settings/maintenanceMode", { value: true }, { token: adminToken });

    const res = await api.get("/users/me", { token });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "maintenance", message: "Back at 5pm" });
    expect((await api.get("/app-config")).body.settings).toMatchObject({ maintenanceMode: true, maintenanceMessage: "Back at 5pm" });
    expect(await api.login(adminStaff.email)).toBeTruthy();
    expect((await api.get("/admin/overview", { token: adminToken })).body.maintenanceMode).toBe(true);

    await api.delete("/admin/settings/maintenanceMode", { token: adminToken });
    expect((await api.get("/users/me", { token })).status).toBe(200);
  });

  test("requiring consent stops a player who hasn't accepted the documents", async () => {
    const token = await api.login((await createUser()).email);
    expect((await api.get("/users/me", { token })).status).toBe(200);

    await api.put("/admin/settings/consentRequired", { value: true }, { token: adminToken });

    const res = await api.get("/users/me", { token });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("consent_required");
  });

  test("the config view says which integrations are set, never their secrets", async () => {
    const res = await api.get("/admin/config", { token: supportToken });
    expect(res.status).toBe(200);
    expect(res.body.integrations).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Database", configured: true })]));
    expect(JSON.stringify(res.body)).not.toContain(process.env.DATABASE_URL);
  });
});

describe("Cellar Clubs", () => {
  async function clubWith(...members) {
    const [admin] = members;
    const club = await prisma.cellarClub.create({ data: { name: `Club ${Date.now()}`, adminId: admin.id, inviteCode: Math.random().toString(36).slice(2, 8).toUpperCase() } });
    for (const [i, m] of members.entries()) {
      await prisma.cellarMember.create({ data: { clubId: club.id, userId: m.id, role: i === 0 ? "ADMIN" : "MEMBER" } });
    }
    return club;
  }

  test("handing a club to a member makes them its admin, and the old admin a member", async () => {
    const [owner, member] = [await createUser(), await createUser()];
    const club = await clubWith(owner, member);

    const res = await api.post(`/admin/clubs/${club.id}/hand-over`, { userId: member.id, reason: "Owner asked, ticket 9" }, { token: supportToken });

    expect(res.status).toBe(200);
    expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).adminId).toBe(member.id);
    const roles = await prisma.cellarMember.findMany({ where: { clubId: club.id }, select: { userId: true, role: true } });
    expect(roles).toEqual(expect.arrayContaining([{ userId: owner.id, role: "MEMBER" }, { userId: member.id, role: "ADMIN" }]));
    const detail = await api.get(`/admin/clubs/${club.id}`, { token: supportToken });
    expect(detail.body.staffActions[0]).toMatchObject({ action: "club.hand_over", details: { fromUserId: owner.id, toUserId: member.id } });
  });

  test("a club can't be handed to someone who isn't in it", async () => {
    const club = await clubWith(await createUser());
    const res = await api.post(`/admin/clubs/${club.id}/hand-over`, { userId: (await createUser()).id, reason: "ticket 10" }, { token: supportToken });
    expect(res.status).toBe(409);
  });

  test("archiving and unarchiving", async () => {
    const club = await clubWith(await createUser());
    expect((await api.post(`/admin/clubs/${club.id}/archive`, { reason: "abuse report 3" }, { token: supportToken })).status).toBe(200);
    expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).not.toBeNull();
    expect((await api.post(`/admin/clubs/${club.id}/unarchive`, { reason: "resolved" }, { token: supportToken })).status).toBe(200);
    expect((await prisma.cellarClub.findUnique({ where: { id: club.id } })).archivedAt).toBeNull();
  });

  test("found by invite code", async () => {
    const club = await clubWith(await createUser());
    const res = await api.get(`/admin/clubs?q=${club.inviteCode.toLowerCase()}`, { token: supportToken });
    expect(res.body.clubs.map((c) => c.id)).toEqual([club.id]);
  });
});

describe("announcements", () => {
  test("go to the notification list of every open account in the audience, not a deleted one's", async () => {
    const pro = await createUser({ tier: "PRO" });
    const gone = await createUser({ tier: "PRO" });
    await prisma.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const count = (await api.get("/admin/announcements/audience?audience=pro", { token: adminToken })).body.count;

    const res = await api.post("/admin/announcements", { audience: "pro", title: "New: Seasons", body: "Clubs can now run seasons." }, { token: adminToken });

    expect(res.body).toMatchObject({ audience: "pro", recipientCount: count });
    const note = await prisma.notification.findFirst({ where: { userId: pro.id, type: "announcement" } });
    expect(note).toMatchObject({ title: "New: Seasons", body: "Clubs can now run seasons.", channel: "in_app" });
    expect(await prisma.notification.count({ where: { userId: gone.id, type: "announcement" } })).toBe(0);
    const { body: list } = await api.get("/notifications", { token: await api.login(pro.email) });
    expect(JSON.stringify(list)).toContain("New: Seasons");
  });
});

describe("the audit log", () => {
  test("lists changes newest first, a page at a time", async () => {
    const player = await createUser();
    await api.post(`/admin/users/${player.id}/reset-scans`, {}, { token: supportToken });
    await api.post(`/admin/users/${player.id}/sign-out`, {}, { token: supportToken });

    const first = await api.get(`/admin/audit-log?targetId=${player.id}&limit=1`, { token: adminToken });
    expect(first.body.entries.map((e) => e.action)).toEqual(["user.sign_out_everywhere"]);
    const second = await api.get(`/admin/audit-log?targetId=${player.id}&limit=1&before=${first.body.nextBefore}`, { token: adminToken });
    expect(second.body.entries.map((e) => e.action)).toEqual(["user.reset_scans"]);
  });
});
