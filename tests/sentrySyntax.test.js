/**
 * Keys and values in the other ways text writes them: validation errors, XML, HTML-escaped and
 * URL-encoded JSON, values over lines, and tokens in a link's path. Object keys that are themselves
 * personal data, and numbers in the shape of one, go too.
 */
const { scrubEvent } = require("../src/monitoring");
const { scrub, expectGone } = require("./scrubHelpers");

test.each([
  ["an express-validator error", '{"type":"field","value":"Jane Citizen","msg":"Invalid value","path":"displayName","location":"body"}', ["Jane"]],
  ["a field's value", '{"field":"password","value":"hunter2"}', ["hunter2"]],
  ["a password in XML", "<password>hunter2</password>", ["hunter2"]],
  ["a name in XML", "<displayName>Jane Citizen</displayName>", ["Jane"]],
  ["a name in an XML tag with attributes", '<guestName lang="en">Jane Citizen</guestName>', ["Jane"]],
  ["a password in XML over lines", "<password>\nhunter2\n</password>", ["hunter2"]],
  ["a name in XML over lines", "<displayName>Jane\nCitizen\n</displayName>", ["Jane", "Citizen"]],
  ["HTML-escaped quotes", "&quot;displayName&quot;:&quot;Jane Citizen&quot;", ["Jane"]],
  ["HTML-escaped quotes by number", "&#34;displayName&#34;:&#34;Jane Citizen&#34;", ["Jane"]],
  ["JSON's escaped quotes", "{\\u0022displayName\\u0022:\\u0022Jane Citizen\\u0022}", ["Jane"]],
  ["URL-encoded JSON", "GET /api/x?data=%7B%22displayName%22%3A%22Jane%20Citizen%22%7D", ["Jane"]],
  ["URL-encoded JSON of a password", "data=%7B%22password%22%3A%22hunter2%22%7D", ["hunter2"]],
  ["a URL-encoded quoted key", "%22name%22%3A%22Jane%20Citizen%22", ["Jane"]],
  ["a key with an encoded underscore", "first%5Fname=Jane", ["Jane"]],
  ["a key with an encoded dot", "user%2Ename=Jane", ["Jane"]],
])("scrubbing removes the value in %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["XML whose tag isn't a key", "<status>failed</status>"],
  ["a word value in a sentence", "Invalid value for this field"],
])("scrubbing keeps %s", (_kind, text) => {
  expect(scrub(text)).toBe(text);
});

// A value runs on over the lines of a list, a line continued with a backslash, an open quote, an
// empty value and an address
test.each([
  ["a list of stars", "names:\n* Jane Citizen\n* Bob Smith\nretrying", ["Jane", "Bob"]],
  ["a numbered list", "names:\n1. Jane Citizen\n2. Bob Smith\nretrying", ["Jane", "Bob"]],
  ["a list of bullets", "names:\n• Jane Citizen\n• Bob Smith\nretrying", ["Jane", "Bob"]],
  ["a line continued with a backslash", "names: Jane Citizen \\\nBob Smith", ["Jane", "Bob"]],
  ["a line indented with a no-break space", "names: Jane Citizen\n Bob Smith", ["Jane", "Bob"]],
  ["a line indented with an ideographic space", "names: Jane Citizen\n　Bob Smith", ["Jane", "Bob"]],
  ["an open quote", 'name="Jane\nCitizen"', ["Jane", "Citizen"]],
  ["an open quote over lines", 'name="Jane\nde\nCitizen" retrying', ["Jane", "Citizen"]],
  ["an empty quoted value", 'name: ""\nJane Citizen', ["Jane"]],
  ["an address over lines", "address:\n12 Vine St\nSydney 2000\n\nretrying", ["Vine", "Sydney"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["the line after an address's blank line", "address:\n12 Vine St\nSydney 2000\n\nretrying", "retrying"],
  ["a key's line after an address", "address:\n12 Vine St\nstatus: failed", "status: failed"],
  ["the line after a closed quote", 'name="Jane\nCitizen"\nretrying', "retrying"],
])("scrubbing keeps %s", (_kind, text, kept) => {
  expect(scrub(text)).toContain(kept);
});

test.each([
  ["a reset link", "GET /reset-password/9f86d081884c7d659a2feaa0c55ad015 404", ["9f86d081"]],
  ["a verification link", "GET /verify/abcDEFghiJKLmnoPQRstuVWX 404", ["abcDEFghi"]],
  ["an email verification link", "GET /verify-email/abcDEFghiJKLmnoPQRstuVWX 404", ["abcDEFghi"]],
  ["an invite link", "GET /invite/abcDEFghiJKLmnoPQRstuVWX", ["abcDEFghi"]],
  ["a game's share link", "GET /api/games/shared/0123456789abcdef0123456789abcdef", ["0123456789abcdef"]],
  ["a game's share link to its results", "https://api.playcincin.com/api/games/shared/9f86d081884c7d659a2feaa0c55ad015/results", ["9f86d081"]],
  ["a reset link by its short path", "/reset/abcdefghij0123456789XYZ", ["abcdefghij", "XYZ"]],
  ["a magic link", "GET /magic/abcDEFghiJKLmnoPQRstuVWX", ["abcDEFghi"]],
  ["a token in a path", "GET /token/abcDEFghiJKLmnoPQRstuVWX", ["abcDEFghi"]],
  ["a token holding a phone number's digits in a path", "GET /invite/abcDEF0123456789abcdef01", ["abcDEF", "abcdef01"]],
])("scrubbing removes the token in %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test("scrubbing keeps a short part of a path after a token's", () => {
  expect(scrub("GET /invite/accept 404")).toBe("GET /invite/accept 404");
});

test("object keys that become the same marker are each kept, numbered", () => {
  const { extra } = scrubEvent({ extra: { "jane@a.com": "first", "bob@b.com": "second", "[email]#2": "third" } });

  expect(Object.keys(extra).sort()).toEqual(["[email]", "[email]#2", "[email]#2#2"]);
  expect(scrubEvent({ extra }).extra).toEqual(extra);
});

// What is held under a person's address or number is theirs, as under any key that names one
test("an object key that is an email address or a phone number becomes a marker, and its value goes", () => {
  const { extra } = scrubEvent({ extra: { "jane@example.com": "joined", "+61 412 345 678": "called" } });

  expect(extra).toEqual({ "[email]": "[Filtered]", "[phone]": "[Filtered]" });
});

test.each([
  ["an address's", { "[email]": "jane-joined" }],
  ["a phone number's", { "[phone]": "jane-called" }],
  ["a numbered address's", { "[email]#2": "jane-joined" }],
])("scrubbing removes the value under %s marker as a key", (_kind, extra) => {
  expect(JSON.stringify(scrubEvent({ extra }).extra)).not.toContain("jane");
});

test.each([
  ["a card number", 4242424242424242, "[card]"],
  ["a phone number", 61412345678, "[phone]"],
])("%s held as a number goes under any key", (_kind, number, marker) => {
  expect(scrubEvent({ extra: { amount: number } }).extra).toEqual({ amount: marker });
});

test.each([
  ["a count", 42],
  ["a timestamp", 1764400000123],
])("scrubbing keeps %s held as a number", (_kind, number) => {
  expect(scrubEvent({ extra: { amount: number } }).extra).toEqual({ amount: number });
});

// One scrub is whole: a value it filtered reads the same scrubbed again
test.each([
  "Phone on record 0412 345 678", "Phone on file 0412 345 678", "pin on card 1234",
  "address: 1 Main St\n\n  Sydney NSW 2000\nretrying", 'name="Jane\nCitizen"\nretrying',
])("scrubbing %s again leaves it as once", (text) => {
  const once = scrub(text);
  expect(once).not.toBe(text);
  expect(scrub(once)).toBe(once);
});
