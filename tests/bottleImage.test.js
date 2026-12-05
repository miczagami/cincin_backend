/**
 * A bottle's public picture from a web lookup: a real image the lookup saw, or the picture its
 * product page declares. Fetching is answered here; nothing goes to the network.
 */
const mockFetchPublic = jest.fn();
jest.mock("../src/utils/publicFetch", () => {
  const actual = jest.requireActual("../src/utils/publicFetch");
  return { ...actual, fetchPublic: (...args) => mockFetchPublic(...args) };
});

const { findBottleImage, pagePicture } = require("../src/services/bottleImageService");

const answers = {};
beforeEach(() => {
  for (const key of Object.keys(answers)) delete answers[key];
  mockFetchPublic.mockReset();
  mockFetchPublic.mockImplementation(async (url) => {
    const answer = answers[url];
    if (!answer) throw new Error(`not found: ${url}`);
    return { status: 200, url, body: Buffer.from(answer.body || ""), headers: { "content-type": answer.type } };
  });
});

const page = (head) => ({ type: "text/html; charset=utf-8", body: `<!doctype html><html><head>${head}</head><body></body></html>` });

test("an image the lookup saw is kept when it really is an image", async () => {
  answers["https://shop.example/grange.jpg"] = { type: "image/jpeg" };
  expect(await findBottleImage({ imageUrl: "https://shop.example/grange.jpg" })).toBe("https://shop.example/grange.jpg");
});

test("an image URL that isn't an image falls back to the product page's picture", async () => {
  answers["https://made.up/grange.jpg"] = { type: "text/html" };
  answers["https://shop.example/grange"] = page('<meta property="og:image" content="/media/grange.png?w=800&amp;h=800">');
  answers["https://shop.example/media/grange.png?w=800&h=800"] = { type: "image/png" };

  expect(await findBottleImage({ imageUrl: "https://made.up/grange.jpg", pageUrl: "https://shop.example/grange" }))
    .toBe("https://shop.example/media/grange.png?w=800&h=800");
});

test("a page without a picture, or whose picture doesn't load, gives none", async () => {
  answers["https://shop.example/plain"] = page("<title>Grange</title>");
  answers["https://shop.example/broken"] = page('<meta property="og:image" content="https://shop.example/gone.jpg">');

  expect(await findBottleImage({ pageUrl: "https://shop.example/plain" })).toBeNull();
  expect(await findBottleImage({ pageUrl: "https://shop.example/broken" })).toBeNull();
});

test("a drawing is not taken for a photo of the bottle", async () => {
  answers["https://shop.example/logo.svg"] = { type: "image/svg+xml" };
  expect(await findBottleImage({ imageUrl: "https://shop.example/logo.svg" })).toBeNull();
});

test("URLs it may not fetch are not tried", async () => {
  expect(await findBottleImage({ imageUrl: "http://shop.example/x.jpg", pageUrl: "https://127.0.0.1/admin" })).toBeNull();
  expect(await findBottleImage({ imageUrl: "javascript:alert(1)", pageUrl: "file:///etc/passwd" })).toBeNull();
  expect(await findBottleImage({})).toBeNull();
  expect(mockFetchPublic).not.toHaveBeenCalled();
});

test("a page's picture is read from og:image first, then twitter:image, then image_src", () => {
  expect(pagePicture(`<meta name="twitter:image" content="https://a/t.jpg"><meta content='https://a/o.jpg' property='og:image'>`)).toBe("https://a/o.jpg");
  expect(pagePicture(`<meta name="twitter:image" content="https://a/t.jpg">`)).toBe("https://a/t.jpg");
  expect(pagePicture(`<link rel="image_src" href="https://a/l.jpg">`)).toBe("https://a/l.jpg");
  expect(pagePicture(`<meta property="og:title" content="Grange">`)).toBeNull();
});
