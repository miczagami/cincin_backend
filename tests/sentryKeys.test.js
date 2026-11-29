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
