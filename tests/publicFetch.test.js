/**
 * Fetching a URL a web search returned may only reach the public web over https: never the
 * server's own network. Nothing here goes to the network: refused URLs fail before connecting.
 */
const dns = require("dns");
const { checkUrl, isReserved, publicLookup, RefusedUrl } = require("../src/utils/publicFetch");

test.each([
  "127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
  "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "not an address",
])("%s is not a public address", (address) => {
  expect(isReserved(address)).toBe(true);
});

test.each(["1.1.1.1", "142.250.70.4", "2606:4700:4700::1111"])("%s is a public address", (address) => {
  expect(isReserved(address)).toBe(false);
});

test.each([
  "http://shop.example/x.jpg",
  "ftp://shop.example/x.jpg",
  "https://user:pass@shop.example/x.jpg",
  "https://shop.example:8443/x.jpg",
  "https://127.0.0.1/x.jpg",
  "https://[::1]/x.jpg",
  "https://169.254.169.254/latest/meta-data",
  "https://localhost/x.jpg",
  "https://db.internal/x.jpg",
  "nonsense",
])("%s is refused", (url) => {
  expect(() => checkUrl(url)).toThrow(RefusedUrl);
});

test("a relative URL is resolved against the page it's on", () => {
  expect(checkUrl("/media/a.jpg", "https://shop.example/wine/grange").href).toBe("https://shop.example/media/a.jpg");
});

describe("looking a host name up", () => {
  afterEach(() => jest.restoreAllMocks());
  const resolvesTo = (...addresses) =>
    jest.spyOn(dns, "lookup").mockImplementation((host, options, cb) => cb(null, addresses.map((address) => ({ address, family: net.isIP(address) }))));
  const net = require("net");
  const lookUp = (options) => new Promise((resolve) => publicLookup("shop.example", options, (err, ...rest) => resolve({ err, rest })));

  test("a name with only public addresses is connected to", async () => {
    resolvesTo("1.1.1.1");
    expect(await lookUp({})).toEqual({ err: null, rest: ["1.1.1.1", 4] });
    expect((await lookUp({ all: true })).rest[0]).toEqual([{ address: "1.1.1.1", family: 4 }]);
  });

  test("a name that resolves to a private address is refused", async () => {
    resolvesTo("1.1.1.1", "10.0.0.5");
    const { err } = await lookUp({});
    expect(err).toBeInstanceOf(RefusedUrl);
  });
});
