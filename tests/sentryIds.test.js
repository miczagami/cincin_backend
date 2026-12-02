/**
 * IDs are not personal data: Sentry's own fields and the records' IDs reach Sentry as they are, so an
 * event can be found by its ID and a record by its, wherever the ID is written.
 */
const { isDeepStrictEqual } = require("util");
const { scrubEvent } = require("../src/monitoring");
const { scrub, expectGone } = require("./scrubHelpers");

// Random IDs from a fixed seed (mulberry32), so a run is repeatable
function randomFrom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = randomFrom(12);
const charsOf = (alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
const HEX = "0123456789abcdef";
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
// Sentry's event and trace IDs (32 hex), span IDs (16 hex), UUIDs, and Prisma's cuid(): "c", a time,
// a count, a fingerprint and random characters, in base 36
const hexId = () => charsOf(HEX, 32);
const spanId = () => charsOf(HEX, 16);
const uuid = () => [8, 4, 4, 4, 12].map((length) => charsOf(HEX, length)).join("-");
const cuid = () => `c${(1764400000000 + Math.floor(random() * 1e10)).toString(36)}${charsOf(BASE36, 16)}`;
const ids = (make) => Array.from({ length: 5000 }, make);

test.each([
  ["event and trace IDs", hexId],
  ["span IDs", spanId],
  ["UUIDs", uuid],
  ["record IDs", cuid],
])("scrubbing keeps %s whole, in Sentry's fields and written in text", (_kind, make) => {
  const changed = ids(make).filter((id) => {
    const event = {
      event_id: id,
      contexts: { trace: { trace_id: id, span_id: id, parent_span_id: id } },
      user: { id },
      transaction: `POST /api/games/${id}/opt-out`,
      message: `Game ${id} not found`,
      request: { method: "POST", url: `https://api.playcincin.com/api/games/${id}/opt-out`, headers: { "content-type": "application/json" } },
      tags: { gameId: id },
      extra: { game: `{"id":"${id}","hostId":"${id}"}` },
    };
    return !isDeepStrictEqual(scrubEvent(structuredClone(event)), event);
  });

  expect(changed).toEqual([]);
});

test("scrubbing keeps the player's ID as it is, whatever it holds", () => {
  expect(scrubEvent({ user: { id: "user-0412345678", email: "jane@example.com" } }).user).toEqual({ id: "user-0412345678" });
});

test("scrubbing keeps the numbers and versions Sentry records about the host", () => {
  const contexts = {
    device: { memory_size: 16777216000, free_memory: 8123456789, processor_count: 8 },
    os: { name: "Linux", kernel_version: "6.18.44", version: "1.10.20" },
    runtime: { name: "node", version: "v22.23.5" },
    app: { app_memory: 104857600, build: "6.8.0-1015-gcp" },
  };

  expect(scrubEvent({ contexts: structuredClone(contexts) }).contexts).toEqual(contexts);
});

test("scrubbing keeps the event's and trace's IDs, the modules, SDK, release, environment and server Sentry records, whatever they hold", () => {
  const event = {
    event_id: "DE89370400440532013000ABCDEF0123",
    contexts: { trace: { trace_id: "DE89370400440532013000ABCDEF0123", span_id: "0412345678901234", parent_span_id: "0412345678901234" } },
    modules: { "google-auth-library": "9.15.1", "@sentry/node": "10.20.0", semver: "4.12.25" },
    sdk: { name: "sentry.javascript.node", version: "10.20.0", packages: [{ name: "npm:@sentry/node", version: "10.20.0" }] },
    release: "cincin-api@0412345678",
    environment: "staging_0412345678",
    server_name: "srv-0412345678",
  };

  expect(scrubEvent(structuredClone(event))).toEqual(event);
});

// A shape is not read inside an ID, but a word glued on to it is no ID: the shape goes
test.each([
  ["a word before a phone number", "phone0412345678", ["0412345678"]],
  ["a word before a card number", "Payment4242424242424242", ["4242424242424242"]],
  ["a word and a digit after a phone number", "0412345678x1", ["0412345678"]],
  ["letters and digits after a phone number with a country code", "+61412345678a1", ["412345678"]],
  ["letters and digits after a phone number in brackets", "(02) 9876 5432a1", ["9876"]],
  ["letters and digits after a card number in groups", "4242 4242 4242 4242a1", ["4242"]],
  ["an IBAN in capitals straight after a phone number", "0412345678DE89370400440532013000", ["0412345678", "DE89"]],
  ["an IBAN in lower case", "iban: x, de89370400440532013000", ["de89", "3704"]],
  ["hex letters after a phone number in groups", "Call 0412 345 678abc now", ["345 678"]],
  ["hex letters after a phone number in dotted groups", "Call 0412.345.678fa now", ["345.678"]],
  ["hex letters before a phone number in groups", "abc0412 345 678", ["345 678"]],
  ["a word after a phone number with a country code", "SMS +61412345678x", ["412345678"]],
  ["a dash and hex letters after a phone number", "Call 0412 345 678-abc now", ["345 678"]],
  ["hex letters after a card number in groups", "4242 4242 4242 4242abc", ["4242"]],
  ["hex letters before a card number in groups", "abc4242 4242 4242 4242", ["4242"]],
  ["an IBAN in capitals, in groups, straight after a phone number", "0412345678DE89 3704 0044 0532 0130 00", ["0412345678", "DE89", "3704"]],
  // No ID: a shape glued to letters is one, but in a run that is an ID's
  ["a card glued to letters glued to a card", "4242424242424242exp4242424242424242", ["4242"]],
  ["a card glued to a letter glued to a phone number", "0412345678x5555555555554444", ["0412345678", "5555"]],
  ["a phone number glued to a name glued to a phone number", "61412345678Jane61412345678", ["412345678"]],
  ["an IBAN in lower case glued to a card in groups", "4242 4242 4242 4242de89370400440532013000", ["4242", "de89", "3704"]],
  ["an IBAN in lower case glued to a card in groups, after words", "Paid 4242 4242 4242 4242de89370400440532013000 then failed", ["4242", "de89", "3704"]],
  ["an IBAN in lower case straight after a digit", "9de89370400440532013000", ["de89", "3704"]],
  ["a Google key glued to a phone number", "0412 345 678AIzaSyA-1234567890abcdefghijklmnopqrs", ["345 678", "AIzaSy"]],
  ["an AWS key glued to a phone number", "0412345678AKIAIOSFODNN7EXAMPLE", ["0412345678", "AKIAIOSFODNN7"]],
  ["a phone number glued to an AWS key", "key AKIAIOSFODNN7EXAMPLE0412345678", ["0412345678", "AKIAIOSFODNN7"]],
  ["a phone number glued to letters glued to a digit", "acc1phone0412345678", ["0412345678"]],
  ["a mobile number glued to letters glued to a digit", "user2mobile0412345678", ["0412345678"]],
  ["a capital before a phone number", "B0412345678", ["0412345678"]],
  ["hex letters before a phone number", "add0412345678", ["0412345678"]],
  ["hex letters and a capital before a phone number", "Bea0412345678", ["0412345678"]],
  ["a short run of hex letters and digits around a phone number", "dea0412345678", ["0412345678"]],
  ["hex letters after a phone number", "0412345678fa", ["0412345678"]],
  ["a hex letter and a digit after a phone number", "0412345678a1", ["0412345678"]],
  ["a digit and letters before a phone number", "3ab0412345678", ["0412345678"]],
  ["a run longer than a cuid's around a phone number", "cx0412345678abcdefghijklmnopqrstuv", ["0412345678"]],
  ["two IBANs in lower case glued together", "de89370400440532013000de89370400440532013000", ["de89", "3704"]],
  // A word that starts with "c", a run as long as a cuid's or not, is no cuid: a cuid is Prisma's,
  // "c", a time and then 16 more, 25 in all
  ["a contact word before a phone number", "SMS to contactphone0412345678 failed", ["0412345678"]],
  ["a customer word before a phone number", "customerphone0412345678 bounced", ["0412345678"]],
  ["a callback word before a mobile number, as long as a cuid", "callbackmobile61412345678", ["412345678"]],
  ["a card word before a card number", "cardnumber4242424242424242 declined", ["4242"]],
  ["a short run that starts with c around a phone number", "Game cx0412345678abcdefghi", ["0412345678"]],
  ["a contact number word before a phone number", "contactnumber0412345678", ["0412345678"]],
  ["a callback number word before a phone number", "callbacknumber0412345678", ["0412345678"]],
  ["a customer word before a phone number with a country code", "customerphone61412345678", ["412345678"]],
  ["a contact word before a phone number, a run one shorter than a cuid's", "contactphone0412345678ab", ["0412345678"]],
  ["a contact word before a phone number, a run one longer than a cuid's", "contactmobile0412345678abc", ["0412345678"]],
  ["a customer word before a phone number, after words", "SMS failed for customerphone0412345678", ["0412345678"]],
  ["a contact word before a phone number, alone", "contactphone0412345678", ["0412345678"]],
  ["a contact number word before a phone number, a run as long as a cuid", "SMS to contactnumber447911123456 failed", ["447911123456"]],
  ["a contact mobile word before a phone number, a run as long as a cuid", "contactmobile447911123456 unreachable", ["447911123456"]],
  ["a client mobile word before a phone number, a run as long as a cuid", "clientmobile0061412345678", ["0061412345678"]],
  ["a company phone word before a phone number, a run as long as a cuid", "companyphone0061412345678 bounced", ["0061412345678"]],
  ["a client card word before a card number, a run as long as a cuid", "clientcard378282246310005 declined", ["378282246310005"]],
  ["a word one letter longer than a cuid's time before a phone number, a run as long as a cuid", "contactnum0412345678abcde", ["0412345678"]],
  ["a credit card word before a card number", "creditcard4242424242424242", ["4242"]],
  ["a card word before a card number and a letter after it", "card4242424242424242x", ["4242"]],
  ["a cell number word before a phone number with a country code", "cellnumber61412345678", ["412345678"]],
  ["a card code word before a long run of digits", "cvc1234567890123456789", ["1234567890123456789"]],
  // A run of hex digits is no ID when a number in groups runs out of it or into it: its digits at
  // that end are one of the number's groups
  ["a hex run whose end is a grouped number's first group", "0412345678abc202-555-0123", ["0412345678", "555-0123"]],
  ["a hex run whose start is a grouped number's last group", "202-555-0123abc0412345678", ["0412345678", "555-0123"]],
  ["a hex run whose end is a card number's first group", "0412345678abc4242 4242 4242 4242", ["0412345678", "4242 4242"]],
  ["a hex run a number with a country code and a trunk prefix runs into", "+61 (0) 412 345 678abc0412345678", ["0412345678", "412 345"]],
  ["a hex run a grouped number runs into from as far back as is read", "+61  (0)  (412)  (345)  6789abc0412345678", ["0412345678", "6789"]],
  ["an IBAN in a hash that a grouped number runs into", "202-555-0123abcd4567abcd8901234567890123de89370400440532013000", ["555-0123", "de89", "3704"]],
  // A run that only starts like an IBAN holds a real one after it, glued to a letter too
  ["an IBAN in lower case after a run that only starts like one", "to61412345678de89370400440532013000", ["412345678", "de89", "3704"]],
  ["an IBAN in lower case glued to a letter after a run that only starts like one", "to6141234567xde89370400440532013000", ["41234567", "de89", "3704"]],
])("scrubbing removes a shape with %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

// Part of an ID's run, of 16 hex digits or more, a cuid's or a UUID's, is no shape
test.each([
  ["hex letters and a digit after a card number", "4242424242424242a1"],
  ["an event ID holding a phone number's digits", "Event 5150b1070412345678abcdef0123 dropped"],
  ["a cuid holding a phone number's digits", "Game cmxzml7471078134r6vx46ghv not found"],
  ["a cuid holding a phone number's digits after its time", "Game cmi0412345678abcdefghijkl not found"],
  ["a cuid from 2022 holding a phone number's digits", "Game cl0412345678abcdefghijklm not found"],
  ["a cuid from 2034 holding a phone number's digits", "Game cp0412345678abcdefghijklm not found"],
  ["a cuid holding an IBAN's letters and digits", "Game cm9de89370400440532013000 not found"],
  ["a hash with pairs of letters, ending in an IBAN's letters and digits", "Hash 0123abcd4567abcd8901234567890123de89370400440532013000 seen"],
  ["an event ID holding an IBAN's letters and digits", "Game 6de89370400440532013000ea213787f2f0aef not found"],
  ["a hash ending in an IBAN's letters and digits", "Hash 1282dded0176019f7a583e9cff8e9d112f4cef5540de89370400440532013000 seen"],
  ["a cuid holding a card code's word and digits", "Game cmxb7cvc308s0134r2k316rce not found"],
  ["a cuid holding a phone number's digits after letters in its time", "Game cmxzml7471078134rbx7f2k9a not found"],
  ["a cuid holding a card code's word after a digit", "Game cmxb7cvc3081a2b3c4d5e6f7g not found"],
  ["a cuid holding a phone number's digits straight after its time", "Game cmxzmlabc0412345678abcdef not found"],
  ["a cuid holding a phone number's digits after a digit past its time", "Game cmxzml7471a0412345678bcde not found"],
  ["a cuid holding a PIN's word and digits", "Game cmxhj2uhj0fqj134r74pin990 not found"],
  ["a cuid holding a one-time code's word and digits", "Game cmxqfo8kn0otp134rdqe7dylm not found"],
  ["an IBAN in lower case whose check digits are wrong", "de89370400440532013001"],
  ["an IBAN in lower case longer than its country's, with right check digits", "de543704004405320130001"],
  ["a UUID's groups of digits", "3af51700-0412-4123-8123-ab12cd34ef56"],
  ["a UUID's last group of digits", "3af51700-ab12-4c34-8d56-041234567890"],
  ["a hash ending in a phone number's digits, before a UUID", "Hash deadbeefdeadbeef0412345678 3af51700-0412-4123-8123-ab12cd34ef56"],
  // QA round 19: a part of a phone number before a UUID is none of its own, the UUID's digits after it
  // no phone number's, so both stay
  ["a country code and a digit before a UUID", "game +61 2 89120023-7758-433e-9e28-5d0b2e89ab53 ended"],
  ["an area code and four digits before a UUID", "game (02) 9876 89120023-7758-433e-9e28-5d0b2e89ab53 ended"],
  ["an area code alone before a UUID", "game (02) 12345678-1234-4123-8123-123456789abc ended"],
])("scrubbing keeps %s", (_kind, text) => {
  expect(scrub(text)).toBe(text);
});

// A phone number before a UUID goes, though its last group could run into the UUID's first; the
// UUID after its marker is then read as the number's value, as any number after it is
test.each([
  ["SMS to 0412345678 3af51700-0412-4123-8123-ab12cd34ef56", "SMS to [phone] [Filtered]"],
  ["SMS to +61 412 345 678 8c433548-0412-4123-8123-ab12cd34ef56", "SMS to [phone] [Filtered]"],
  // glued on to it: the number ends where the UUID starts, which stays whole
  ["SMS to 202-555-012312345678-1234-4123-8123-123456789012", "SMS to [phone]12345678-1234-4123-8123-123456789012"],
])("scrubbing removes a phone number before a UUID: %s", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// Only the event's own Sentry fields are kept: the same names deeper in, in the extra data, a
// breadcrumb or a context's own data, are scrubbed as any key is
test.each([
  ["contexts in the extra data", { extra: { contexts: { password: "hunter2", email: "jane@example.com" } } }, ["hunter2", "jane@"]],
  ["an environment in the extra data", { extra: { environment: "jane@example.com" } }, ["jane@"]],
  ["a release in a request body", { extra: { body: { release: { password: "hunter2" } } } }, ["hunter2"]],
  ["an SDK in the extra data", { extra: { sdk: { token: "abc123secret" } } }, ["abc123secret"]],
  ["modules in a breadcrumb", { breadcrumbs: [{ category: "http", data: { modules: { pin: "4821" } } }] }, ["4821"]],
  ["an environment in a breadcrumb", { breadcrumbs: [{ category: "http", data: { environment: "0412345678" } }] }, ["0412345678"]],
  ["a runtime's version", { contexts: { runtime: { name: "node", version: "password hunter2" } } }, ["hunter2"]],
  ["a number in an app context's own data", { contexts: { app: { custom: { phone: 61412345678 } } } }, ["61412345678"]],
  ["a release in the extra data", { extra: { release: "password=hunter2" } }, ["hunter2"]],
  ["a card under an SDK in the extra data", { extra: { sdk: { card: "4242 4242 4242 4242" } } }, ["4242"]],
  ["a key under modules in the extra data", { extra: { modules: { token: "sk_live_abc123" } } }, ["sk_live"]],
  ["an environment tag", { tags: { environment: "jane@example.com" } }, ["jane@"]],
  ["an event ID in a breadcrumb", { breadcrumbs: [{ category: "http", data: { event_id: "jane@example.com" } }] }, ["jane@"]],
  ["a phone number in an OS's version", { contexts: { os: { name: "Linux", kernel_version: "6.1.0+0412345678" } } }, ["0412345678"]],
  ["a phone number written as a version", { contexts: { os: { name: "Linux", version: "0412.345.678" } } }, ["345.678"]],
  ["a date written as a version", { contexts: { device: { version: "14.05.1990" } } }, ["05.1990"]],
  ["a number under a sensitive key in a device context", { contexts: { device: { phone: 61412345678, pin: 4821 } } }, ["61412345678", "4821"]],
])("scrubbing removes personal data under a Sentry field's name in %s", (_kind, event, parts) => {
  const once = JSON.stringify(scrubEvent(structuredClone(event)));
  for (const part of parts) expect(once).not.toContain(part);
});
