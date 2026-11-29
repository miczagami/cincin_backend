/**
 * Keys written in text: the words a key can hold, the forms it can take, what parts it from its value,
 * and a value written with nothing between it and its key.
 */
const { scrubEvent } = require("../src/monitoring");

const scrub = (message) => scrubEvent({ message }).message;

function expectGone(text, parts) {
  const once = scrub(text);
  for (const part of parts) expect(once).not.toContain(part);
  expect(once).toContain("[Filtered]");
  expect(scrub(once)).toBe(once);
}

// Credentials, sessions and the people a record names
test.each([
  "credentials", "pass", "pw", "session", "sid", "jwt", "auth", "x-access", "fcm", "holder", "owner", "recipient", "contact",
  "To", "from", "author", "mailingList", "nick", "label", "mob", "ph", "acc",
])("scrubbing removes the value under the key %s, in text and under an object key", (key) => {
  expect(scrub(`lookup failed: ${key}=Jane Citizen x7`)).toBe(`lookup failed: ${key}=[Filtered]`);
  expect(scrubEvent({ extra: { [key]: "Jane Citizen x7" } }).extra).toEqual({ [key]: "[Filtered]" });
});

test.each([
  ["a credential holding a colon", "credentials=jane:hunter2", ["jane", "hunter2"]],
  ["a session cookie", "session=abc123def456; Path=/", ["abc123"]],
  ["an FCM token", "FCM: fGx1Yk3nQ2a_bc:APA91bHk8sLm0pQrStUvWxYz registered", ["fGx1Yk3n", "APA91"]],
  ["a mobile number after Mob", "Mob: 412 345 678", ["412"]],
  ["a mobile number after Ph", "Ph 412 345 678", ["412"]],
  ["an account number after Acc", "payout failed: Acc 12345678", ["12345678"]],
  ["an account number after Acc no", "Acc no: 12345678", ["12345678"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

// Short words are keys only whole, and words they start keep their values
test.each([
  "passport=X1234567", "passenger=Jane Citizen", "Failed to connect: ECONNREFUSED", "Error from server: 503 Service Unavailable",
  "Session expired: please sign in again", "accept=application/json",
])("scrubbing keeps %s", (text) => {
  expect(scrub(text)).toBe(text);
});

// A key can carry a mark, a number or a list of keys in brackets, or be in brackets itself
test.each([
  ["a plural in brackets", "Guest name(s): Jane Citizen, Bob Smith", ["Jane", "Bob"]],
  ["a star", "Name*: Jane Citizen", ["Jane"]],
  ["a number after a hash", "Name #2: Jane Citizen", ["Jane"]],
  ["a number", "Guest name 2: Jane Citizen", ["Jane"]],
  ["brackets around it", "(name): Jane Citizen", ["Jane"]],
  ["a list of keys in brackets", "Key (email, display_name)=(x, Jane Citizen) already exists.", ["Jane"]],
  ["a hash straight after it", "Acc#12345678", ["12345678"]],
  ["a hash after an account word", "acct#12345678", ["12345678"]],
  ["a slash in it", "A/C 12345678", ["12345678"]],
])("scrubbing removes the value after a key with %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["a number that is the value", "payout failed: account 12 3456 7890 now", "payout failed: account [Filtered]"],
])("scrubbing reads %s as the value, not part of its key", (_kind, text, expected) => {
  expect(scrub(text)).toBe(expected);
});

// What parts a key from its value: a fullwidth colon, a dash, a bar or a tilde between spaces, and
// the words of a sentence that says what it is
test.each([
  ["a fullwidth colon", "displayName：Jane Citizen", ["Jane"]],
  ["a fullwidth colon after a password", "password：hunter2", ["hunter2"]],
  ["an em dash", "name — Jane Citizen", ["Jane"]],
  ["an en dash", "name – Jane Citizen", ["Jane"]],
  ["a dash", "name - Jane Citizen", ["Jane"]],
  ["a bar", "name | Jane Citizen", ["Jane"]],
  ["a tilde", "name ~ Jane Citizen", ["Jane"]],
  ["set to", "Display name set to Jane Citizen", ["Jane"]],
  ["changed to", "Name changed to Jane Citizen", ["Jane"]],
  ["updated to", 'Guest name updated to "Jane Citizen"', ["Jane"]],
  ["named", "Guest named Jane Citizen already exists", ["Jane"]],
  ["are", "Names are Jane Citizen and Bob Smith", ["Jane", "Bob"]],
  ["were", "Names were Jane Citizen, Bob Smith", ["Jane", "Bob"]],
  ["a separator URL-encoded twice", "name%253DJane", ["Jane"]],
])("scrubbing removes the value after %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  "Retrying in 5s - attempt 2", "Updated to v2.3", "Settings changed to default", "issue #42: fixed",
])("scrubbing keeps %s", (text) => {
  expect(scrub(text)).toBe(text);
});
