/**
 * Label scan photos: kept in the private scans bucket, so the player (on their Buy tab) and admin
 * staff (on the player's page in the admin dashboard) can check a scan against the bottle it
 * found; shown only through short-lived signed links; deleted with the player's account.
 *
 * The bucket is stood in for: the S3 client's requests are answered here (links are signed
 * locally, as they are for real). Claude is answered here too.
 */
const { S3Client } = require("@aws-sdk/client-s3");
const { startServer, client, createUser, prisma } = require("./helpers");
const config = require("../../src/config");
const { setStaffRole } = require("../../scripts/set-staff-role");
const { purgeDeletedAccounts } = require("../../src/services/accountPurgeService");
const { deleteOldScanPhotos } = require("../../src/services/storageService");
const { captureConsole } = require("../captureConsole");

const mockCreateMessage = jest.fn();
jest.mock("../../src/services/aiClient", () => ({ createMessage: (...args) => mockCreateMessage(...args) }));

const DAY = 24 * 3600 * 1000;
const BOTTLE_ID = "seed-penfolds-bin-389-cabernet-shiraz";
const PHOTO = Buffer.from("a photo of a label").toString("base64");
const STORAGE = {
  endpoint: "https://account.r2.example",
  region: "auto",
  accessKeyId: "test-key-id",
  secretAccessKey: "test-secret",
  scansBucket: "cincin-scans",
};

let server;
let api;
let sent;
const unconfigured = { ...config.storage };

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(async () => {
  server.close();
  await prisma.$disconnect();
});
beforeEach(() => {
  Object.assign(config.storage, STORAGE);
  sent = [];
  jest.spyOn(S3Client.prototype, "send").mockImplementation(async (command) => {
    sent.push({ name: command.constructor.name, input: command.input });
    if (command.constructor.name === "ListObjectsV2Command") {
      return { Contents: [{ Key: `${command.input.Prefix}a.jpg` }, { Key: `${command.input.Prefix}b.jpg` }], IsTruncated: false };
    }
    return {};
  });
  // Claude reads the seeded Penfolds Bin 389 off the label
  mockCreateMessage.mockResolvedValue({
    text: JSON.stringify({ brand: "Penfolds", product: "Bin 389 Cabernet Shiraz", vintage: null, category: "WINE", confidence: 0.95 }),
    model: "claude-sonnet-5-5",
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(config.storage, unconfigured);
});

const scanLabel = (token) => api.post("/scan/label", { imageBase64: PHOTO, mimeType: "image/jpeg" }, { token });
const uploads = () => sent.filter((c) => c.name === "PutObjectCommand");

test("a label scan keeps its photo in the scans bucket, under the player, and links to it", async () => {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);

  const res = await scanLabel(token);

  expect(res.status).toBe(200);
  expect(res.body.bottle.id).toBe(BOTTLE_ID);
  const [upload] = uploads();
  expect(upload.input).toEqual(expect.objectContaining({
    Bucket: "cincin-scans",
    Key: `scans/${player.id}/${res.body.scanId}.jpg`,
    ContentType: "image/jpeg",
  }));
  expect(upload.input.Body.toString("base64")).toBe(PHOTO);
  const scan = await prisma.bottleScan.findUnique({ where: { id: res.body.scanId } });
  expect(scan.rawImageUrl).toBe(upload.input.Key);
  // A signed link to that photo, good for 15 minutes
  const link = new URL(res.body.photoUrl);
  expect(`${link.origin}${link.pathname}`).toBe(`https://account.r2.example/cincin-scans/scans/${player.id}/${res.body.scanId}.jpg`);
  expect(link.searchParams.has("x-amz-checksum-mode")).toBe(false);
  expect(link.searchParams.get("X-Amz-Expires")).toBe("900");
  expect(link.searchParams.get("X-Amz-Signature")).toBeTruthy();
});

test("with no storage set up, photos aren't kept", async () => {
  Object.assign(config.storage, unconfigured);
  const token = await api.login((await createUser({ tier: "PRO" })).email);

  const res = await scanLabel(token);

  expect(res.status).toBe(200);
  expect(res.body.photoUrl).toBeNull();
  expect(sent).toEqual([]);
  expect((await prisma.bottleScan.findUnique({ where: { id: res.body.scanId } })).rawImageUrl).toBeNull();
});

test("a photo that can't be kept doesn't fail the scan", async () => {
  S3Client.prototype.send.mockRejectedValue(new Error("R2 is down"));
  const token = await api.login((await createUser({ tier: "PRO" })).email);
  const logs = captureConsole();

  const res = await scanLabel(token).finally(() => logs.restore());

  expect(res.status).toBe(200);
  expect(res.body.bottle.id).toBe(BOTTLE_ID);
  expect(res.body.photoUrl).toBeNull();
  expect((await prisma.bottleScan.findUnique({ where: { id: res.body.scanId } })).rawImageUrl).toBeNull();
});

test("the player sees their photo of each bottle on the Buy tab, while it's kept", async () => {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);
  const { body: scanned } = await scanLabel(token);

  const tab = await api.get("/commerce/buy-tab", { token });

  const bottle = tab.body.bottles.find((b) => b.bottleId === BOTTLE_ID);
  expect(bottle.labelPhotoUrl).toContain(`scans/${player.id}/${scanned.scanId}.jpg`);

  // Past the 90 days the bucket keeps photos, there is nothing to link to
  await prisma.bottleScan.update({ where: { id: scanned.scanId }, data: { createdAt: new Date(Date.now() - 91 * DAY) } });
  const later = await api.get("/commerce/buy-tab", { token });
  expect(later.body.bottles.find((b) => b.bottleId === BOTTLE_ID).labelPhotoUrl).toBeNull();
});

test("admin staff see a player's scan photos; support staff see only that there are some", async () => {
  const player = await createUser({ tier: "PRO" });
  const { body: scanned } = await scanLabel(await api.login(player.email));
  const admin = await createUser();
  const support = await createUser();
  await setStaffRole(admin.id, "admin");
  await setStaffRole(support.id, "support");

  const asAdmin = await api.get(`/admin/users/${player.id}`, { token: await api.login(admin.email) });
  const asSupport = await api.get(`/admin/users/${player.id}`, { token: await api.login(support.email) });

  const [adminSees] = asAdmin.body.recentScans;
  expect(adminSees).toEqual(expect.objectContaining({
    id: scanned.scanId, inputMethod: "CAMERA", hasPhoto: true, bottle: expect.objectContaining({ id: BOTTLE_ID }),
  }));
  expect(adminSees.photoUrl).toContain(`scans/${player.id}/${scanned.scanId}.jpg`);
  expect(adminSees).not.toHaveProperty("rawImageUrl");
  expect(asSupport.body.recentScans[0]).toEqual(expect.objectContaining({ id: scanned.scanId, hasPhoto: true, photoUrl: null }));
});

test("a deleted account's scan photos are deleted with its personal data", async () => {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);
  await scanLabel(token);
  expect((await api.delete("/users/me", { token })).status).toBe(200);
  await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date(Date.now() - 31 * DAY) } });
  sent = [];

  await purgeDeletedAccounts();

  expect(sent).toContainEqual({ name: "ListObjectsV2Command", input: expect.objectContaining({ Bucket: "cincin-scans", Prefix: `scans/${player.id}/` }) });
  expect(sent).toContainEqual({
    name: "DeleteObjectsCommand",
    input: { Bucket: "cincin-scans", Delete: { Objects: [{ Key: `scans/${player.id}/a.jpg` }, { Key: `scans/${player.id}/b.jpg` }], Quiet: true } },
  });
});

test("a deleted account whose photos can't be deleted keeps its scans until they can be", async () => {
  const player = await createUser({ tier: "PRO" });
  const token = await api.login(player.email);
  const { body: scanned } = await scanLabel(token);
  expect((await api.delete("/users/me", { token })).status).toBe(200);
  await prisma.user.update({ where: { id: player.id }, data: { deletedAt: new Date(Date.now() - 31 * DAY) } });
  S3Client.prototype.send.mockRejectedValue(new Error("storage is down"));
  const logs = captureConsole();

  await purgeDeletedAccounts().finally(() => logs.restore());

  // Erasing the scans would leave their photos with nothing pointing at them, never to be deleted
  expect(await prisma.bottleScan.findUnique({ where: { id: scanned.scanId } })).not.toBeNull();
  expect((await prisma.user.findUnique({ where: { id: player.id } })).purgedAt).toBeNull();
});

describe("the daily job that deletes old photos", () => {
  const deletions = () => sent.filter((c) => c.name === "DeleteObjectsCommand").flatMap((c) => c.input.Delete.Objects.map((o) => o.Key));

  test("deletes photos taken more than 90 days ago, and forgets them; newer ones stay", async () => {
    const token = await api.login((await createUser({ tier: "PRO" })).email);
    const { body: old } = await scanLabel(token);
    const { body: recent } = await scanLabel(token);
    await prisma.bottleScan.update({ where: { id: old.scanId }, data: { createdAt: new Date(Date.now() - 91 * DAY) } });
    await prisma.bottleScan.update({ where: { id: recent.scanId }, data: { createdAt: new Date(Date.now() - 89 * DAY) } });
    const oldKey = (await prisma.bottleScan.findUnique({ where: { id: old.scanId } })).rawImageUrl;
    sent = [];

    const deleted = await deleteOldScanPhotos();

    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(deletions()).toContain(oldKey);
    expect(deletions()).not.toContain(expect.stringContaining(recent.scanId));
    expect((await prisma.bottleScan.findUnique({ where: { id: old.scanId } })).rawImageUrl).toBeNull();
    expect((await prisma.bottleScan.findUnique({ where: { id: recent.scanId } })).rawImageUrl).not.toBeNull();
    // Nothing left to delete on the next run
    sent = [];
    expect(await deleteOldScanPhotos()).toBe(0);
    expect(deletions()).toEqual([]);
  });

  test("a photo storage couldn't delete is kept on its scan, for the next run", async () => {
    const token = await api.login((await createUser({ tier: "PRO" })).email);
    const { body: old } = await scanLabel(token);
    await prisma.bottleScan.update({ where: { id: old.scanId }, data: { createdAt: new Date(Date.now() - 91 * DAY) } });
    const key = (await prisma.bottleScan.findUnique({ where: { id: old.scanId } })).rawImageUrl;
    S3Client.prototype.send.mockImplementation(async (command) => (
      command.constructor.name === "DeleteObjectsCommand" ? { Errors: [{ Key: key, Code: "InternalError" }] } : {}
    ));

    await expect(deleteOldScanPhotos()).rejects.toThrow(/not deleted: InternalError/);

    expect((await prisma.bottleScan.findUnique({ where: { id: old.scanId } })).rawImageUrl).toBe(key);
  });

  test("with no storage set up, it does nothing", async () => {
    Object.assign(config.storage, unconfigured);
    expect(await deleteOldScanPhotos()).toBe(0);
    expect(sent).toEqual([]);
  });
});
