/**
 * Fetch a page or image from the public web, for a URL the server didn't choose (one an AI web
 * search returned). Only https on the standard port, only to public addresses: a URL that names,
 * or resolves to, a private, loopback, link-local or other reserved address is refused, so such a
 * URL can't reach the server's own network. Redirects are followed a few times, each one checked
 * the same way. Answers are capped in size and time.
 */
const https = require("https");
const dns = require("dns");
const net = require("net");

const USER_AGENT = "CinCinBot/1.0 (+https://playcincin.com)";
const MAX_REDIRECTS = 3;

// Separate lists: a BlockList also matches an IPv4 address against IPv6 rules (as ::ffff:a.b.c.d)
const RESERVED_V4 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) RESERVED_V4.addSubnet(address, prefix, "ipv4");
const RESERVED_V6 = new net.BlockList();
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) RESERVED_V6.addSubnet(address, prefix, "ipv6");

/** Whether an IP address is one the public web can't have */
function isReserved(address) {
  const family = net.isIP(address);
  if (family === 4) return RESERVED_V4.check(address, "ipv4");
  if (family !== 6) return true;
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d): judge the IPv4 address
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isReserved(mapped[1]);
  if (/^::ffff:/i.test(address)) return true;
  return RESERVED_V6.check(address, "ipv6");
}

class RefusedUrl extends Error {}

/** A DNS lookup for https.request that refuses a name with any reserved address */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isReserved(a.address))) {
      return callback(new RefusedUrl(`${hostname} is not a public address`));
    }
    if (options && options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/** The URL, parsed, if it's one this may fetch; else throws RefusedUrl */
function checkUrl(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new RefusedUrl("Not a URL");
  }
  if (url.protocol !== "https:") throw new RefusedUrl("Only https URLs");
  if (url.username || url.password) throw new RefusedUrl("No credentials in URLs");
  if (url.port && url.port !== "443") throw new RefusedUrl("Only the standard https port");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isReserved(host)) throw new RefusedUrl(`${host} is not a public address`);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new RefusedUrl(`${host} is not a public address`);
  }
  return url;
}

function requestOnce(url, { accept, maxBytes, headersOnly, deadline }) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("Timed out"));
    const req = https.request(url, {
      method: "GET",
      lookup: publicLookup,
      headers: { "user-agent": USER_AGENT, accept, "accept-encoding": "identity" },
      timeout: remaining,
    }, (res) => {
      const done = (body) => resolve({ status: res.statusCode, headers: res.headers, body, url: url.href });
      if (headersOnly || (res.statusCode >= 300 && res.statusCode < 400)) {
        res.destroy();
        return done(Buffer.alloc(0));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          // Enough to read: keep what fits and stop
          chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
          res.destroy();
          return done(Buffer.concat(chunks));
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    const timer = setTimeout(() => req.destroy(new Error("Timed out")), remaining);
    req.on("timeout", () => req.destroy(new Error("Timed out")));
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end();
  });
}

/**
 * GET a public https URL. Resolves to { status, headers, body, url } (url: where it ended up,
 * after redirects); body is at most maxBytes, and empty with headersOnly. Rejects a URL it may not
 * fetch (RefusedUrl), a network error, or a fetch that takes longer than timeoutMs in all.
 */
async function fetchPublic(value, { accept = "*/*", maxBytes = 1024 * 1024, headersOnly = false, timeoutMs = 4000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let url = checkUrl(value);
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, { accept, maxBytes, headersOnly, deadline });
    const location = res.headers.location;
    if (res.status < 300 || res.status >= 400 || !location) return res;
    if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
    url = checkUrl(location, url);
  }
}

module.exports = { fetchPublic, checkUrl, isReserved, publicLookup, RefusedUrl };
