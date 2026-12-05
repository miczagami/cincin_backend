/**
 * A public picture of a bottle, for the catalogue: the image a web lookup saw, if it really is an
 * image, or else the picture the product's web page declares for itself (its og:image, which
 * producers and retailers set to the bottle shot). The picture stays where it's published: the
 * catalogue keeps its URL, and the app loads it from there.
 *
 * Finding one never fails a lookup: anything that goes wrong just means no picture.
 */
const { fetchPublic, checkUrl } = require("../utils/publicFetch");

// Formats every browser shows. Not SVG: a drawing is never a photo of a bottle.
const IMAGE_TYPES = /^image\/(jpeg|png|webp|avif|gif)\b/i;
const PAGE_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;
const MAX_PAGE_BYTES = 1024 * 1024; // the <head>, where og:image is, is near the start
const MAX_URL_LENGTH = 2000;
// All the fetches for one bottle together
const TIMEOUT_MS = 6000;

/** Whether the URL serves an image, by its answer's content type. */
async function isImage(url, deadline) {
  try {
    const res = await fetchPublic(url, { accept: "image/*", headersOnly: true, timeoutMs: deadline - Date.now() });
    return res.status === 200 && IMAGE_TYPES.test(res.headers["content-type"] || "") ? url : null;
  } catch {
    return null;
  }
}

/** The picture a web page declares for itself (og:image, twitter:image or image_src), as written there */
function pagePicture(html) {
  const head = html.slice(0, MAX_PAGE_BYTES);
  const tags = head.match(/<(meta|link)\b[^>]*>/gi) || [];
  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    return m ? (m[2] ?? m[3] ?? m[4]) : null;
  };
  const wanted = ["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"];
  for (const name of wanted) {
    for (const tag of tags) {
      const key = (attr(tag, "property") || attr(tag, "name") || "").toLowerCase();
      if (key === name) {
        const content = attr(tag, "content");
        if (content) return decodeEntities(content.trim());
      }
    }
  }
  for (const tag of tags) {
    if ((attr(tag, "rel") || "").toLowerCase() === "image_src" && attr(tag, "href")) return decodeEntities(attr(tag, "href").trim());
  }
  return null;
}

function decodeEntities(value) {
  return value.replace(/&amp;/g, "&").replace(/&#x2F;/gi, "/").replace(/&#47;/g, "/").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

/** The URL as an absolute https URL fit to save, or null */
function usableUrl(value, base) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_URL_LENGTH) return null;
  try {
    return checkUrl(value.trim(), base).href;
  } catch {
    return null;
  }
}

/**
 * A picture of the bottle from the web, or null: `imageUrl` if it serves an image, else the
 * picture `pageUrl` declares, if that serves one.
 */
async function findBottleImage({ imageUrl, pageUrl } = {}) {
  const deadline = Date.now() + TIMEOUT_MS;
  const direct = usableUrl(imageUrl);
  if (direct) {
    const found = await isImage(direct, deadline);
    if (found) return found;
  }

  const page = usableUrl(pageUrl);
  if (!page) return null;
  try {
    const res = await fetchPublic(page, { accept: "text/html", maxBytes: MAX_PAGE_BYTES, timeoutMs: deadline - Date.now() });
    if (res.status !== 200 || !PAGE_TYPES.test(res.headers["content-type"] || "")) return null;
    const picture = usableUrl(pagePicture(res.body.toString("utf8")), res.url);
    return picture ? await isImage(picture, deadline) : null;
  } catch {
    return null;
  }
}

module.exports = { findBottleImage, pagePicture };
