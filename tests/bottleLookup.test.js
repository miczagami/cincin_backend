/**
 * Finding bottles the catalogue doesn't have: a label scan, or a manual search, looks the
 * bottle up on the web with Claude and saves it, so the next scan or search finds it in
 * the catalogue. The database and the Claude client are mocked; nothing calls the API.
 */
const mockDb = {
  user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  bottle: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  bottleScan: { create: jest.fn() },
  tastingNote: { findMany: jest.fn() },
};
jest.mock("../src/config/database", () => mockDb);

const mockCreateMessage = jest.fn();
jest.mock("../src/services/aiClient", () => ({ createMessage: (...args) => mockCreateMessage(...args) }));

const mockFindBottleImage = jest.fn();
jest.mock("../src/services/bottleImageService", () => ({ findBottleImage: (...args) => mockFindBottleImage(...args) }));

const scanService = require("../src/services/scanService");

const label = (fields) => ({ text: JSON.stringify(fields), model: "claude-sonnet-5-5" });
const web = (products) => ({ text: JSON.stringify(products), model: "claude-sonnet-5-5" });

const GRANGE = {
  name: "Grange", producer: "Penfolds", vintage: "2018", region: "South Australia", country: "Australia",
  category: "WINE", subcategory: "Shiraz", varietal: "Shiraz", abv: 14.5, volume: "750ml",
  description: "Penfolds' flagship Shiraz.",
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.user.findUnique.mockResolvedValue({ subscriptionTier: "PRO" });
  mockDb.user.updateMany.mockResolvedValue({ count: 1 });
  mockDb.bottleScan.create.mockResolvedValue({ id: "scan1" });
  mockDb.tastingNote.findMany.mockResolvedValue([]);
  mockDb.bottle.findMany.mockResolvedValue([]);
  mockDb.bottle.findFirst.mockResolvedValue(null);
  mockDb.bottle.create.mockImplementation(async ({ data }) => ({ id: "new1", ...data }));
  mockDb.bottle.update.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }));
  mockFindBottleImage.mockResolvedValue(null);
});

const scan = () => scanService.scanLabel("u1", { imageBase64: "aGk=", mimeType: "image/jpeg" });

test("a label the catalogue doesn't have is found on the web and saved", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Penfolds", product: "Grange", vintage: 2018, category: "WINE", confidence: 0.9 }))
    .mockResolvedValueOnce(web([GRANGE]));

  const result = await scan();

  const [role, request] = mockCreateMessage.mock.calls[1];
  expect(role).toBe("lookup");
  expect(request.tools).toEqual([expect.objectContaining({ type: "web_search_20260318", name: "web_search" })]);
  expect(request.content).toMatch(/Penfolds[\s\S]*Grange[\s\S]*2018/);
  expect(mockDb.bottle.create).toHaveBeenCalledWith(expect.objectContaining({ data: GRANGE }));
  expect(result.bottle).toEqual(expect.objectContaining({ id: "new1", name: "Grange" }));
  expect(result.confidence).toBe(0.9);
  expect(mockDb.bottleScan.create.mock.calls[0][0].data.bottleId).toBe("new1");
});

test("a label the catalogue has is not looked up on the web", async () => {
  mockCreateMessage.mockResolvedValueOnce(label({ brand: "Penfolds", product: "Grange", vintage: 2018, confidence: 0.9 }));
  mockDb.bottle.findMany.mockResolvedValue([{ id: "b1", name: "Penfolds Grange", producer: "Penfolds", vintage: "2018" }]);

  const result = await scan();

  expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  expect(mockDb.bottle.create).not.toHaveBeenCalled();
  expect(result.bottle.id).toBe("b1");
});

test("another bottle by the same producer is not taken for the scanned one, but offered as an alternative", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Penfolds", product: "Grange", vintage: 2018, confidence: 0.9 }))
    .mockResolvedValueOnce(web([GRANGE]));
  mockDb.bottle.findMany.mockResolvedValue([{ id: "b389", name: "Penfolds Bin 389 Cabernet Shiraz", producer: "Penfolds", vintage: "2021" }]);

  const result = await scan();

  expect(result.bottle.name).toBe("Grange");
  expect(result.alternatives.map((b) => b.id)).toEqual(["b389"]);
});

test("another vintage of a catalogue bottle is looked up as its own bottle", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Penfolds", product: "Grange", vintage: 2018, confidence: 0.9 }))
    .mockResolvedValueOnce(web([GRANGE]));
  mockDb.bottle.findMany.mockResolvedValue([{ id: "g2010", name: "Grange", producer: "Penfolds", vintage: "2010" }]);

  const result = await scan();

  expect(result.bottle.vintage).toBe("2018");
  expect(mockDb.bottle.create).toHaveBeenCalled();
});

test("a bottle saved by an earlier lookup is returned rather than saved twice", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Penfolds", product: "Grange", confidence: 0.9 }))
    .mockResolvedValueOnce(web([GRANGE]));
  mockDb.bottle.findFirst.mockResolvedValue({ id: "saved1", name: "Grange" });

  const result = await scan();

  expect(mockDb.bottle.create).not.toHaveBeenCalled();
  expect(result.bottle.id).toBe("saved1");
});

test("when the web finds nothing, a clearly read label is saved as Claude read it", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Tiny Winery", product: "Backyard Red", vintage: 2023, category: "WINE", confidence: 0.8 }))
    .mockResolvedValueOnce(web([]));

  const result = await scan();

  expect(mockDb.bottle.create.mock.calls[0][0].data).toEqual(expect.objectContaining({
    name: "Backyard Red", producer: "Tiny Winery", vintage: "2023", category: "WINE",
  }));
  expect(result.bottle.name).toBe("Backyard Red");
});

test("a failed web lookup doesn't fail the scan", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Tiny Winery", product: "Backyard Red", confidence: 0.8 }))
    .mockRejectedValueOnce(new Error("timeout"));
  jest.spyOn(console, "error").mockImplementation(() => {});

  const result = await scan();

  expect(result.bottle.name).toBe("Backyard Red");
});

test("an unreadable label is neither looked up nor saved", async () => {
  mockCreateMessage.mockResolvedValueOnce(label({ brand: null, product: null, confidence: 0 }));

  const result = await scan();

  expect(mockCreateMessage).toHaveBeenCalledTimes(1);
  expect(mockDb.bottle.create).not.toHaveBeenCalled();
  expect(result.bottle).toBeNull();
});

test("a vaguely read label the web can't place is not saved", async () => {
  mockCreateMessage
    .mockResolvedValueOnce(label({ brand: "Something", product: "Red", confidence: 0.4 }))
    .mockResolvedValueOnce(web([]));

  const result = await scan();

  expect(mockDb.bottle.create).not.toHaveBeenCalled();
  expect(result.bottle).toBeNull();
});

test("a manual lookup saves what the web finds and counts as a scan", async () => {
  const BIN_389 = { ...GRANGE, name: "Bin 389 Cabernet Shiraz", vintage: "2021" };
  mockCreateMessage.mockResolvedValueOnce(web([GRANGE, BIN_389]));
  mockDb.bottle.create
    .mockResolvedValueOnce({ id: "g", name: "Grange" })
    .mockResolvedValueOnce({ id: "b", name: "Bin 389 Cabernet Shiraz" });

  const result = await scanService.lookUpBottles("u1", "penfolds");

  expect(mockCreateMessage.mock.calls[0][1].content).toMatch(/"penfolds"/);
  expect(result.map((b) => b.id)).toEqual(["g", "b"]);
  expect(mockDb.bottleScan.create.mock.calls[0][0].data).toEqual(expect.objectContaining({ inputMethod: "MANUAL_SEARCH", bottleId: "g" }));
  expect(mockDb.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { monthlyScansUsed: { increment: 1 } } }));
});

test("a free player out of scans can't look bottles up", async () => {
  mockDb.user.findUnique.mockResolvedValue({ subscriptionTier: "FREE", monthlyScansUsed: 999, scanResetDate: new Date() });

  await expect(scanService.lookUpBottles("u1", "penfolds")).rejects.toMatchObject({ statusCode: 429 });
  expect(mockCreateMessage).not.toHaveBeenCalled();
});

test("what the web returns is cleaned before it's saved", async () => {
  mockCreateMessage.mockResolvedValueOnce({
    text: "```json\n" + JSON.stringify([
      { name: "  Grange  ", producer: "Penfolds", vintage: "circa 2018", category: "wine", abv: 900, admin: true },
      { producer: "No name" },
    ]) + "\n```",
  });

  const result = await scanService.lookUpBottles("u1", "grange");

  expect(result).toHaveLength(1);
  const saved = mockDb.bottle.create.mock.calls[0][0].data;
  expect(saved).toEqual(expect.objectContaining({ name: "Grange", vintage: null, category: "WINE", abv: null }));
  expect(saved).not.toHaveProperty("admin");
});

test("a reply that isn't JSON finds nothing", async () => {
  mockCreateMessage.mockResolvedValueOnce({ text: "I couldn't find that." });
  jest.spyOn(console, "error").mockImplementation(() => {});

  expect(await scanService.lookUpBottles("u1", "zzzz")).toEqual([]);
});

test("a bottle found on the web is saved with its public picture", async () => {
  const picture = "https://penfolds.example/grange-2018.jpg";
  mockCreateMessage.mockResolvedValueOnce(web([{ ...GRANGE, pageUrl: "https://penfolds.example/grange", imageUrl: "https://made.up/x.jpg" }]));
  mockFindBottleImage.mockResolvedValue(picture);

  const [bottle] = await scanService.lookUpBottles("u1", "grange");

  expect(mockFindBottleImage).toHaveBeenCalledWith({ imageUrl: "https://made.up/x.jpg", pageUrl: "https://penfolds.example/grange" });
  expect(mockDb.bottle.create.mock.calls[0][0].data).toEqual({ ...GRANGE, imageUrl: picture });
  expect(bottle.imageUrl).toBe(picture);
});

test("the page and image the web gave are not saved as bottle details", async () => {
  mockCreateMessage.mockResolvedValueOnce(web([{ ...GRANGE, pageUrl: "https://penfolds.example/grange", imageUrl: "https://made.up/x.jpg" }]));

  await scanService.lookUpBottles("u1", "grange");

  expect(mockDb.bottle.create.mock.calls[0][0].data).toEqual(GRANGE);
});

test("a catalogue bottle without a picture gets the one a later lookup finds", async () => {
  const picture = "https://penfolds.example/grange-2018.jpg";
  mockCreateMessage.mockResolvedValueOnce(web([GRANGE]));
  mockFindBottleImage.mockResolvedValue(picture);
  mockDb.bottle.findFirst.mockResolvedValue({ id: "saved1", name: "Grange", imageUrl: null });

  const [bottle] = await scanService.lookUpBottles("u1", "grange");

  expect(mockDb.bottle.create).not.toHaveBeenCalled();
  expect(mockDb.bottle.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "saved1" }, data: { imageUrl: picture } }));
  expect(bottle.imageUrl).toBe(picture);
});

test("a catalogue bottle's picture is kept when a lookup finds another", async () => {
  mockCreateMessage.mockResolvedValueOnce(web([GRANGE]));
  mockFindBottleImage.mockResolvedValue("https://elsewhere.example/other.jpg");
  mockDb.bottle.findFirst.mockResolvedValue({ id: "saved1", name: "Grange", imageUrl: "https://cincin.example/grange.jpg" });

  const [bottle] = await scanService.lookUpBottles("u1", "grange");

  expect(mockDb.bottle.update).not.toHaveBeenCalled();
  expect(bottle.imageUrl).toBe("https://cincin.example/grange.jpg");
});
