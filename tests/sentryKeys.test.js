/**
 * Keys written in text: the words a key can hold, the forms it can take, what parts it from its value,
 * and a value written with nothing between it and its key.
 */
const { scrubEvent } = require("../src/monitoring");
const { scrub, expectFiltered: expectGone } = require("./scrubHelpers");

// A key straight after a closing bracket, as an object printed into text or an index leaves it
test.each([
  ["Error: [object Object]password=hunter2", "hunter2"], ["a[1]password=hunter2", "hunter2"],
  ["users[0]email=jane@x", "jane"], ["[object Object]name: Jane Citizen", "Jane"],
])("scrubbing removes the value in %s", (text, part) => {
  expectGone(text, [part]);
});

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

// A number before a ":" or "=" is a key's index only after a name ("Guest name 2:"): after a secret's,
// a code's or a number's key it is the value
test.each([
  ["pin 1234: wrong", "1234"], ["Invalid pin 1234: try again", "1234"], ["cvv 123: wrong", "123"], ["otp 4829: expired", "4829"],
  ["security code 123: invalid", "123"], ["PIN 0000: rejected", "0000"], ["Acc 1234: closed", "1234"], ["bsb 062: x", "062"],
  ["mobile 0412: x", "0412"], ["token 1234: bad", "1234"], ["card 4242: declined", "4242"], ["password 1234: wrong", "1234"],
  ["user pin 9876 = locked", "9876"], ["PIN for card 4242: 1234", "4242"],
])("scrubbing removes the number after the key in %s", (text, number) => {
  expectGone(text, [number]);
});

// A timestamp is no word of a key: after a key with no separator it is the value, whole, and after
// any other word it stays
test.each(["Report", "Session", "label", "owner", "contact", "address", "password", "[email]"])(
  "scrubbing removes a timestamp after %s whole", (key) => {
    expect(scrub(`${key} 2026-11-29T10:00:00.000Z failed`)).toBe(`${key} [Filtered]`);
  });

test.each([
  "Game 2026-11-29T10:00:00.000Z ended", "Game started 2026-11-29 10:00:00 and ended",
])("scrubbing keeps a timestamp after a word that is no key: %s", (text) => {
  expect(scrub(text)).toBe(text);
});

test.each([
  "address 2026-11-29 10:00:00 x", "Report 10:00:00 failed", "password1232026-11-29T10:00:00Z",
])("scrubbing a time after a key again leaves it as scrubbing it once did: %s", (text) => {
  expectGone(text, ["00:00"]);
});

// A key of two words, run together a secret's or one that ends in "key" or "code", has its value
// straight after it too
test.each([
  ["API key abc123def", "abc123def"], ["secret key abc123def", "abc123def"], ["private key abc123def", "abc123def"],
  ["access key AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"], ["Invalid API key sk-ant-api03-abcDEF123456ghiJKL", "abcDEF123456"],
  ["invite code X7Y8Z9 rejected", "X7Y8Z9"], ["secret key1 Jane Doe", "Jane"], ['secret key1 ["Jane Citizen","Bob Smith"]', "Bob"], ["secret code_1 two words here", "words"],
])("scrubbing removes the value straight after the key in %s", (text, value) => {
  expectGone(text, [value]);
});

test.each(["error code E1234 returned", "primary key abc123 conflicts", "status code 500x seen"])(
  "scrubbing keeps a value after a key of two words that only looks like one: %s", (text) => {
    expect(scrub(text)).toBe(text);
  });

// After a secret's key, a word with a digit in it is the secret, whatever follows it
test.each([
  ["Invalid password 12345678: too common", "12345678"], ["secret 9f8e7d6c: bad", "9f8e7d6c"]
])("scrubbing removes the secret in %s", (text, secret) => {
  expectGone(text, [secret]);
});

test("scrubbing reads a number after a name's key as its index", () => {
  expect(scrub("Guest name 2: Jane Citizen")).toBe("Guest name 2: [Filtered]");
});

test("scrubbing reads a number after a hash as a key's index, after any key", () => {
  expect(scrub("Card #2: 4242 4242 4242 4242")).toBe("Card #2: [Filtered]");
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
  // a shape's marker alone before a parting word is no key
  "Backup of [date] was retried", "[date] is a holiday",
  // nor is a word in brackets that marks no shape
  "[info]: server started",
  // nor a marker with no separator after it, before a time
  "[date] 2026-11-29T10:00:00Z failed",
])("scrubbing keeps %s", (text) => {
  expect(scrub(text)).toBe(text);
});

// With nothing between them, a word after a secret's key that has a digit in it or is six letters or
// more starts its value, as a capitalised word or a quote after a name's key does: to the end of
// the line
test.each([
  ["a token after invalid", "invalid token abc123def", ["abc123def"]],
  ["a token before a word", "token abc123def expired", ["abc123def"]],
  ["a token of two words", "access_token abc123 def456", ["abc123", "def456"]],
  ["an API key", "apiKey abc123def rejected", ["abc123def"]],
  ["an API key written with a dash", "api-key abc123def456", ["abc123def456"]],
  ["a secret", "secret abc123def", ["abc123def"]],
  ["a password", "password hunter2", ["hunter2"]],
  ["a password after an option's dashes", "--password hunter2", ["hunter2"]],
  ["a password after a word", "with password hunter2", ["hunter2"]],
  ["a password in a sentence", "Wrong password hunter2 for this account", ["hunter2"]],
  ["a token after a header's name", "X-Firebase-Token abc123def", ["abc123def"]],
  ["a refresh token", "refresh_token abc123def", ["abc123def"]],
  ["a token holding a colon", "token fcm_abc123:APA91bHk8sLm0pQr", ["fcm_abc123", "APA91"]],
  ["a long password with no digit", "password correcthorsebattery", ["correcthorse"]],
  ["a name", "name Jane Citizen", ["Jane", "Citizen"]],
  ["a first name", "Name Jane", ["Jane"]],
  ["a name among its key's words before a separator", "Guest name Jane: already taken", ["Jane"]],
  ["a quoted password", 'password "hunter2"', ["hunter2"]],
  ["a name after words", "lookup failed for guest name Jane Citizen today", ["Jane", "Citizen"]],
  ["a quoted name", 'Invalid name "Jane Citizen"', ["Jane", "Citizen"]],
  ["a quoted name before words", 'Display name "Jane Citizen" already taken', ["Jane", "Citizen"]],
  ["a name in brackets", "Guest name (Jane Citizen) is already taken", ["Jane", "Citizen"]],
  ["a secret's value among its key's words, on the line after", "pass word1:\nhunter2", ["hunter2"]],
  ["who is signed in", "signed in as Jane Citizen", ["Jane", "Citizen"]],
])("scrubbing removes %s written straight after its key", (_kind, text, parts) => {
  expectGone(text, parts);
});

// When a key holds several secret's or name's words, the value starts at the first one's
test.each([
  ["Using token abc123def456 refresh token failed", "Using token [Filtered]"],
  ["password hunter2 password failed", "password [Filtered]"],
  ["token abc123def456 secret rotated", "token [Filtered]"],
  ["api key abc123def456 secret registered", "api key [Filtered]"],
  ["name Jane Citizen token stored", "name [Filtered]"],
  ["Guest name for token abc123def456: rejected", "Guest name for token [Filtered]"],
])("scrubbing %s filters from the first secret's or name's value", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A value straight after its key keeps the key's reading when a timestamp follows the value: the
// timestamp is no value of a word of the key's
test.each([
  ["a password", "password hunter2 2026-11-29T10:00:00Z rejected", ["hunter2"]],
  ["a name", "name Jane Citizen 2026-11-29T10:00:00Z", ["Jane", "Citizen"]],
  ["a token", "token abc123def456 2026-11-29T10:00:00Z", ["abc123def456"]],
  ["a secret key", "secret key s3cr3tvalue 2026-11-29T10:00:00Z", ["s3cr3tvalue"]],
])("scrubbing removes %s written straight after its key with a timestamp after it", (_kind, text, parts) => {
  expectGone(text, parts);
});

// A number alone before a separator is no key's number: the text is scrubbed, not filtered whole
// (what follows the phone number's marker goes, as a phone's value)
test("scrubbing a phone number after a digit, before a parting word, keeps the words before it", () => {
  expect(scrub("SMS failed: 2+61412345678 is unreachable (game game-42)")).toBe("SMS failed: 2[phone] is [Filtered]");
});

// A shape's marker is a key: what follows it after a parting word is its value, as it is after a
// sensitive key, whatever is before it
const PARTING_WORDS = ["is", "was", "on", "are", "were", "set to", "changed to", "updated to", "is:", "Is"];
const SHAPES_BEFORE_PARTING_WORDS = [
  ["an address", "jane@example.com"], ["a phone number", "0412345678"], ["a phone number with a country code", "+61 412 345 678"],
  ["a phone number after a digit", "2+61412345678"], ["a card number", "4242 4242 4242 4242"], ["an IBAN", "DE89370400440532013000"],
  ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk"],
];
test.each(SHAPES_BEFORE_PARTING_WORDS.flatMap(([kind, shape]) => PARTING_WORDS.flatMap((word) => [
  [kind, word, `${shape} ${word} Jane Citizen`], [kind, word, `Mail to ${shape} ${word} Jane Citizen`],
])))("scrubbing removes the value after %s and %s", (_kind, _word, text) => {
  expectGone(text, ["Jane", "Citizen"]);
});

// A sensitive key's value goes when a shape sits between the key and a parting word, quoted or not,
// or a marker is the key or its index
test.each([
  ["a password for an email", "password for jane@example.com is hunter2", ["hunter2"]],
  ["a value after a marker in a key's brackets", "user[token] was s3cr3tv4lue", ["s3cr3tv4lue"]],
  ["a token's value under a key in brackets", "Error: [token] was s3cr3tv4lue", ["s3cr3tv4lue"]],
  ["a password after a phone number", "password for jane@example.com, +61412345678 is hunter2", ["hunter2"]],
  ["a password that was", "Failed login: password for jane@example.com was hunter2 (attempt 3)", ["hunter2"]],
  ["a password changed", "Password for jane@example.com changed to hunter2", ["hunter2"]],
  ["a temporary password", "Temporary password for jane@example.com is Xy7pq2Lm", ["Xy7pq2Lm"]],
  ["a secret", "secret for jane@example.com is s3cr3tValue", ["s3cr3tValue"]],
  ["a token", "token for jane@example.com is abcdef123456", ["abcdef123456"]],
  ["a reset token", "Reset token for jane@example.com is abc123def456ghi", ["abc123def456ghi"]],
  ["a reset code", "reset code for jane@example.com is 834212", ["834212"]],
  ["a verification code", "Verification code for jane@example.com is 482913", ["482913"]],
  ["a new PIN", "New PIN for jane@example.com is 4821", ["4821"]],
  ["an API key set", "api key for jane@example.com set to sk_abc123def456", ["sk_abc123def456"]],
  ["a display name set", "display name of jane@example.com set to Jane Citizen", ["Jane", "Citizen"]],
  ["a display name changed", "Display name for jane@example.com changed to Jane Citizen", ["Jane", "Citizen"]],
  ["a password for a phone number", "password for +61412345678 is hunter2", ["hunter2"]],
  ["a password for a quoted email", 'password for "jane@example.com" is hunter2', ["hunter2"]],
  ["a quoted password for a quoted email", 'password for "jane@example.com" is "hunter2"', ["hunter2"]],
  ["a password for an email in angle brackets", "password for <jane@example.com> is hunter2", ["hunter2"]],
  ["a password for an email in brackets", "password for (jane@example.com) is hunter2", ["hunter2"]],
  ["a password for an email in square brackets", "password for [jane@example.com] is hunter2", ["hunter2"]],
  ["a token for an email in angle brackets", "token for <jane@example.com> is abcdef123456", ["abcdef123456"]],
  ["a value after a user's address", "user jane@x.com is hunter2", ["hunter2"]],
  ["a name after a quoted address", 'Mail to "jane@example.com" is Jane Citizen', ["Jane", "Citizen"]],
  ["a value after an email in a key's brackets", "user[]jane@ex.com is hunter2", ["hunter2"]],
  ["a value after a marker in a query's key", "params[email] is jane.citizen", ["jane.citizen"]],
  ["a password after an email and a parting word in capitals", "jane@example.com IS hunter2", ["hunter2"]],
  ["a password after a marker and a parting word in capitals", "[email] IS hunter2", ["hunter2"]],
  ["a name after an email and a parting word in capitals", "user jane@example.com WAS Jane Citizen", ["Jane", "Citizen"]],
  ["a password for an email set in capitals", "password for jane@example.com SET TO hunter2", ["hunter2"]],
  ["a password after a quoted email", '"jane@example.com" is hunter2', ["hunter2"]],
  ["a name after a quoted phone number", "'0412345678' was Jane Citizen", ["Jane", "Citizen"]],
  ["a password under a quoted email", '"jane@example.com": hunter2', ["hunter2"]],
  ["a password after a quoted marker", '"[email]" = hunter2', ["hunter2"]],
  // in brackets, before a separator too, with a key before it or not
  ["a password for a card in brackets, before a colon", "password for (4242 4242 4242 4242): hunter2", ["hunter2"]],
  ["a password for an email in brackets, before a colon", "password for (jane@example.com): hunter2", ["hunter2"]],
  ["a password for an email in angle brackets, before a colon", "password for <jane@example.com>: hunter2", ["hunter2"]],
  ["a password for an email in brackets, before an equals sign", "password for (jane@example.com) = hunter2", ["hunter2"]],
  ["a password for a date in angle brackets, before an arrow", "password for <1990-05-14> => hunter2", ["hunter2"]],
  ["a password for a date in brackets, before a thin arrow", "password for (1990-05-14) -> hunter2", ["hunter2"]],
  ["a password for a customer in square brackets, before a fullwidth colon", "password for [cus_abcdefgh123]\uff1a hunter2", ["hunter2"]],
  ["a name after an email in angle brackets, before a colon", "Mail to <jane@example.com>: Jane Citizen", ["Jane", "Citizen"]],
  ["a password after an email in angle brackets", "<jane@example.com> is hunter2", ["hunter2"]],
  ["a password after an email in square brackets", "[jane@example.com] is hunter2", ["hunter2"]],
  ["a password for a date in brackets, before a colon", "password for (1990-05-14): hunter2", ["hunter2"]],
  ["a password for a quoted customer, before an equals sign", "password for 'cus_abcdefgh123' = hunter2", ["hunter2"]],
  ["a password for a card in spaced brackets, before a colon", "password for ( 4242 4242 4242 4242 ): hunter2", ["hunter2"]],
  ["a password for a date in spaced brackets, before a colon", "password for ( 1990-05-14 ): hunter2", ["hunter2"]],
  ["a password for a card in brackets spaced twice, before a colon", "password for (  4242 4242 4242 4242  ): hunter2", ["hunter2"]],
  // a marker alone before a parting word, after a word that is a key only on its own
  ["a password after a date, after mail to, before a parting word", "Mail to 1990-05-14 is hunter2", ["hunter2"]],
  ["a name after a customer, after from, before a parting word", "Refund from cus_abcdefgh123 was Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a customer, after from glued on to a number, before a parting word", "Refund 2from cus_abcdefgh123 was Jane Citizen", ["Jane", "Citizen"]],
  // a marker with no key before it, spaced twice or more in its brackets, spaced in quotes, or in
  // brackets in quotes
  ["a password after a date in brackets spaced twice, before a colon", "(  1990-05-14  ): hunter2", ["hunter2"]],
  ["a name after a date in brackets spaced four times, before a parting word", "(    1990-05-14    ) is Jane Citizen", ["Jane", "Citizen"]],
  ["a password after an email's marker in brackets in quotes, before a colon", '"([email])": hunter2', ["hunter2"]],
  ["a name after a date's marker spaced in quotes, before a colon", '" [date] ": Jane Citizen', ["Jane", "Citizen"]],
  ["a password after a Stripe key in angle brackets in backticks, spaced, before a parting word", "`< sk_live_abcdefghij123456 >` is hunter2", ["hunter2"]],
  ["a password after a date in spaced double brackets in quotes, before a colon", '"(( 1990-05-14 ))": hunter2', ["hunter2"]],
  ["a password for an email in brackets spaced by a tab and a space, before a colon", "password for (\t jane@example.com \t): hunter2", ["hunter2"]],
  ["a password for a date in brackets, before a URL-encoded colon", "password for (1990-05-14)%3A hunter2", ["hunter2"]],
  ["a password for a date in brackets, before a URL-encoded equals sign", "password for (1990-05-14)%3D hunter2", ["hunter2"]],
  ["a value under an email in angle brackets in a key's brackets", "password[<jane@example.com>]: x", ["x"]],
  ["a password under a date in a key's brackets", "password[1990-05-14]: hunter2", ["hunter2"]],
  ["a password under a phone number spaced in a key's brackets, with no separator", "password[ +61412345678 ] hunter2", ["hunter2"]],
  ["a password under an email's marker spaced in a key's brackets, before what happened", "password[ [email] ] expired: hunter2", ["hunter2"]],
  ["a password under an email in double brackets in a key's brackets", "password[((jane@example.com))]: hunter2", ["hunter2"]],
  ["a password under a date in brackets in angle brackets in a key's brackets", "password[<(1990-05-14)>] = hunter2", ["hunter2"]],
  ["a password under a card in brackets in quotes in a key's brackets", 'password["(4242 4242 4242 4242)"]: hunter2', ["hunter2"]],
  // spaced between its brackets, each from the next
  ["a password under a card in spaced double brackets in a key's brackets", "password[( (4242 4242 4242 4242) )]: hunter2", ["hunter2"]],
  ["a password under a date in spaced brackets in spaced angle brackets in a key's brackets", "pin[< ( 1990-05-14 ) >] = hunter2", ["hunter2"]],
  ["a password under an email in spaced triple brackets in a key's brackets, before a parting word", "password[((( jane@example.com )))] is hunter2", ["hunter2"]],
  ["a password under a customer in a key's brackets, before a parting word", "password[cus_abcdefgh123] is hunter2", ["hunter2"]],
  // a quoted shape in brackets, with no key before it or a plain word
  ["a name after a quoted email in angle brackets", '<"jane@example.com"> is Jane Citizen', ["Jane", "Citizen"]],
  ["a password after a quoted email in brackets, before a colon", '("jane@example.com"): hunter2', ["hunter2"]],
  ["a name after a quoted phone number's marker in square brackets", '["[phone]"] was Jane Citizen', ["Jane", "Citizen"]],
  ["a password after a quoted email in angle brackets, after a label", 'Failed login: <"jane@example.com"> is hunter2', ["hunter2"]],
  ["a name after a quoted IBAN in brackets, after a plain word", 'Error ("DE89370400440532013000"): Jane Citizen', ["Jane", "Citizen"]],
  ["a name after a quoted phone number in square brackets, before an arrow", '["+61412345678"] -> Jane Citizen', ["Jane", "Citizen"]],
  ["a password after an email in spaced brackets", "( jane@example.com ): hunter2", ["hunter2"]],
  ["a password after an email in double brackets", "((jane@example.com)): hunter2", ["hunter2"]],
  // a marker that is a key alone, after a word that isn't one
  ["a name after a Stripe key, after a plain word", "Stripe sk_live_abcdefghij123456: No such customer for Jane Citizen", ["Jane", "Citizen"]],
  ["a password after a Stripe key, after a plain word", "Charge sk_live_abcdefghij123456 = hunter2", ["hunter2"]],
  ["a password after a private key's marker, after a plain word", "Error for [private key] => hunter2", ["hunter2"]],
  ["a name after a quoted Stripe key's marker, after plain words", "Mail to '[stripe key]': Jane Citizen", ["Jane", "Citizen"]],
  // any shape's marker is a key of its own: alone before a sign, or in brackets or quotes before a
  // parting word too
  ["a password after a date in angle brackets", "<1990-05-14>: hunter2", ["hunter2"]],
  ["a password after an email in escaped quotes", '\\"jane@example.com\\": hunter2', ["hunter2"]],
  ["a name after a quoted Stripe customer, after plain words", "Mail to 'cus_abcdefgh123': Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a date's marker", "[date]: Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a Stripe customer's marker", "x [stripe id] = Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a filtered value's marker", "[Filtered]: Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a date in brackets, before a parting word", "Mail to (1990-05-14) is Jane Citizen", ["Jane", "Citizen"]],
  ["a name after a date in spaced brackets, before a parting word", "( 1990-05-14 ) is Jane Citizen", ["Jane", "Citizen"]],
  ["a password after a date in spaced square brackets, before a parting word", "[ 1990-05-14 ] was hunter2", ["hunter2"]],
  ["a password after a date opened in a brace, before a parting word", "{1990-05-14 is hunter2", ["hunter2"]],
  // and closed in one, nested or not (backend QA round 20)
  ["a password after a date in braces, before a parting word", "{1990-05-14} is hunter2", ["hunter2"]],
  ["a password after a date in two braces, before a parting word", "{{1990-05-14}} is hunter2", ["hunter2"]],
  ["a password after a date's marker in braces, before a parting word", "{[date]} is hunter2", ["hunter2"]],
  ["a password after a date in spaced braces and brackets, before a parting word", "{ (1990-05-14) } was hunter2", ["hunter2"]],
  // a date in brackets after a key, before a dash, a "#", a bar or a tilde
  ...["\u2014", "#", "|", "~"].map((sign) => [`a PIN after a date in brackets, before a spaced ${sign}`, `pin (1990-05-14) ${sign} hunter2`, ["hunter2"]]),
  ["a PIN after a date in brackets, before a #", "pin (1990-05-14)# hunter2", ["hunter2"]],
  ["a password for a quoted email in angle brackets, before a spaced #", 'password for "<jane@example.com>" # hunter2', ["hunter2"]],
  // a marker in a key's brackets, before a dash, a "#" or a bar
  ["a password after a Stripe key in a key's brackets, before a dash", "customer[sk_live_abcdefghij123456] \u2014 hunter2", ["hunter2"]],
  ["a password after a Stripe key in a key's brackets, before a #", "Charge[sk_live_abcdefghij123456]# hunter2", ["hunter2"]],
  ["a password after a private key's marker in a key's brackets, before a bar", "user[[private key]] | hunter2", ["hunter2"]],
])("scrubbing removes the value of %s, with a shape or a marker before a parting word or a separator", (_kind, text, parts) => {
  expectGone(text, parts);
});

// A "#" or a sign URL-encoded twice parts a marker from its value on its own line only: a next line
// that starts with one is no value of the marker's, so a text scrubbed once scrubs to itself
test.each([
  ["pin 1234\n#2 retried", "pin [Filtered]\n#2 retried"],
  ["pin 1234\r\n# notes follow", "pin [Filtered]\r\n# notes follow"],
  ["pin 1234\n\n#1234 issue", "pin [Filtered]\n\n#1234 issue"],
  ["pin 1234 \n%253A next", "pin [Filtered]\n%253A next"],
  ["[Filtered]\n#3", "[Filtered]\n#3"],
  // after a shape's marker too, spaced on either line or not
  ["(1990-05-14) \n # hunter2", "([date]) \n # hunter2"],
  ["1990-05-14\n%253A hunter2", "[date]\n%253A hunter2"],
])("scrubbing leaves a next line that starts with a # or an encoded sign: %j", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A marker closed by a bracket then a quote is a key of the key's, so only its value goes
test("scrubbing keeps an email's marker in angle brackets and quotes after a key, and removes the value after it", () => {
  expect(scrub('password "<jane@example.com>": hunter2')).toBe('password "<[email]>": [Filtered]');
});

// Any other sign on the next line still parts a shape or its marker from its value there
test.each([
  ["pin (1990-05-14)\n: 4321", ["4321"]],
  ["password for (1990-05-14)\n= hunter2", ["hunter2"]],
  ["1990-05-14\n: hunter2", ["hunter2"]],
  ["(jane@x.com)\r\n= Jane Citizen", ["Jane", "Citizen"]],
  ["[date]\n= hunter2", ["hunter2"]],
  ["1990-05-14\n=> hunter2", ["hunter2"]],
  ["(1990-05-14)\n-> hunter2", ["hunter2"]],
  ["1990-05-14\n%3Ahunter2", ["hunter2"]],
])("scrubbing removes the value after a sign on the line after a shape: %j", (text, parts) => {
  expectGone(text, parts);
});

// A code written straight on to its key, or before the words that say what it is
test.each([
  ["a one-time code in capitals", "OTP482913", ["482913"]],
  ["a PIN in capitals", "PIN1234", ["1234"]],
  ["a one-time code", "otp482913", ["482913"]],
  ["a code", "code482913", ["482913"]],
  ["a code before what it is", "482913 is your verification code", ["482913"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

// A secret's or a name's value after a word that says what happened to it: from the first word after
// it, whatever that word holds, to the end of the line
test.each([
  ["an expired password", "Login: password expired hunter2xyz", ["hunter2xyz"]],
  ["an invalid token of digits", "token invalid 123456", ["123456"]],
  ["a token that didn't match", "CSRF token mismatch abc123def456", ["abc123def456"]],
  ["an invalid token", "token invalid abc123def456", ["abc123def456"]],
  ["an expired token said invalid", "token expired invalid abc123", ["abc123"]],
  ["a token refreshed for a user", "Token refreshed for user-7f3a", ["7f3a"]],
  ["an expired token after words", "token expired, new value abc123def456 then", ["abc123def456", "then"]],
  ["a token invalid after more words than a key has", "api token invalid for this one user again abc123def456", ["abc123def456"]],
  ["an expired token straight after a comma", "token expired,abc123def456", ["abc123def456"]],
  ["an expired token straight after a semicolon", "token expired;hunter2", ["hunter2"]],
  // after a separator, the value is all after it, as after any key
  ["an expired token after a separator", "token expired: please retry abc123", ["please", "retry", "abc123"]],
  // a key and its value after it go with it: the value starts at the first word, digit or not
  ["a password after an expired token", "token expired; password correcthorse retry 2", ["correcthorse"]],
  ["a display name after an expired session token", "session token expired, display name: Jane Citizen, retry in 30s", ["Jane", "Citizen"]],
  ["a user's password after an expired JWT", "jwt expired; user password: correcthorse; attempt 2", ["correcthorse"]],
  ["a nickname after an expired API key", "api key expired, nickname: Jane, try 2", ["Jane"]],
  ["an invalid token's words with no digit", "token invalid again", ["again"]],
  ["a word after signs after an expired token", "token expired ... retry", ["retry"]],
  ["a quoted value after an expired token", "token expired 'hunter2'", ["hunter2"]],
  ["a name changed", "name changed Jane Citizen", ["Jane", "Citizen"]],
  ["a name required for a guest", "name required for Jane Citizen", ["Jane", "Citizen"]],
  ["a value in square brackets after an expired token", "token expired [hunter2]", ["hunter2"]],
  ["a name after a nickname changed", "nickname changed, Jane", ["Jane"]],
  ["a value after what happened to a token, in capitals", "Token EXPIRED again", ["again"]],
  // a word in any script starts the value
  ["a Cyrillic password after an expired token", "token expired пароль123", ["пароль"]],
  ["a Cyrillic name changed", "name changed Анна Петрова", ["Анна", "Петрова"]],
  ["a Greek nickname updated", "nickname updated Ωμέγα", ["Ωμέγα"]],
  ["a Chinese name changed", "name changed 李明", ["李明"]],
  ["a password with umlauts after an expired token", "token expired äöü12345", ["äöü"]],
  ["an accented name changed", "name changed Élodie", ["É", "lodie"]],
])("scrubbing removes %s after what happened to it", (_kind, text, parts) => {
  expectGone(text, parts);
});

// A word that says a secret was refreshed, rotated, stored, registered or failed is read as the
// secret's value, as any word of six letters or more is: what it says happened tells no value apart
// from the words after it
test.each([
  ["a token whose refresh failed", "Token refresh failed abc123def456", ["abc123def456"]],
  ["a token rotated to a value", "token rotated to abc123def456", ["abc123def456"]],
  ["a token rotated to a new value", "token rotated, new value abc123def456", ["abc123def456"]],
  ["a password stored", "password stored as hunter2", ["hunter2"]],
  ["a token that failed", "token failed with abc123def456", ["abc123def456"]],
  ["a password that failed a check", "password failed check hunter2", ["hunter2"]],
  ["a password that failed a check, with a sign", "password failed check Hunter2!", ["Hunter2"]],
  ["a token refreshed", "token refresh for abc123def456", ["abc123def456"]],
  ["a token refreshed with a value", "token refresh with abc123def456", ["abc123def456"]],
  ["a token stored in a cache", "token stored in cache abc123def456", ["abc123def456"]],
  ["a secret rotated", "secret rotated by ops abc123def456", ["abc123def456"]],
  ["a secret stored", "secret stored in vault s3cr3t99", ["s3cr3t99"]],
  ["a password registered", "password registered as hunter22", ["hunter22"]],
  ["a token that failed validation", "token failed validation abc123def456", ["abc123def456"]],
  ["a refresh token that failed", "Refresh token failed verification 9f8e7d6c5b4a3", ["9f8e7d6c5b4a3"]],
  ["a token rotated to letters", "token rotated abcdefghijkl", ["abcdefghijkl"]],
  ["a password stored as letters", "password stored correcthorse", ["correcthorse"]],
  ["a token refreshed to letters", "token refresh abcdefghij", ["abcdefghij"]],
  ["a password that failed, as letters", "password failed hunterhunter", ["hunterhunter"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

// The accepted over-filter: what a push token was registered for goes with it
test("scrubbing filters a push token from the word that says it was registered", () => {
  expect(scrub("[Push] Token registered (android)")).toBe("[Push] Token [Filtered]");
});

test.each([
  "token expired", "password reset failed", "name taken", "Invalid password length", "the name of the game",
  "token expired\nretry 42", "token expired.", "token expired ...", "name changed", "name changed!\nretry 42",
])("scrubbing keeps %s", (text) => {
  expect(scrub(text)).toBe(text);
});

// After what happened to a secret, the value starts at the first word after it, whatever words and
// lines before the key hold a digit (a value at a line's end takes the next line, as one after any
// key does), and the signs before that word stay
test("scrubbing keeps the words and lines before a secret's value after what happened to it", () => {
  expect(scrub("a1 b2 c3 d4 e5 f6 token expired again abc123")).toBe("a1 b2 c3 d4 e5 f6 token expired [Filtered]");
  expect(scrub("a1\nb2\ntoken expired again c3 d4\ne5\nf6")).toBe("a1\nb2\ntoken expired [Filtered]\nf6");
  expect(scrub("token expired,abc123def456")).toBe("token expired,[Filtered]");
  expect(scrub("token expired; password correcthorse retry 2")).toBe("token expired; [Filtered]");
  expect(scrub("token expired 'hunter2'")).toBe("token expired '[Filtered]");
});

// A quoted value that closes its quote at the end of its line keeps the closing quote
test.each([
  ['password for "jane@example.com" is "hunter2"', 'password for "[email]" is "[Filtered]"'],
  ['password: "hunter2"', 'password: "[Filtered]"'],
  ["name='Jane Citizen'", "name='[Filtered]'"],
  ['{\\"password\\":\\"hunter2\\"', '{\\"password\\":\\"[Filtered]\\"'],
  ['password: ""', 'password: "[Filtered]"'],
  ["password: &quot;&quot;", "password: &quot;[Filtered]&quot;"],
  // a quote after what happened and a separator is the value's, however it is written
  ["password expired: &quot;x&quot;", "password expired: &quot;[Filtered]&quot;"],
  ["password expired: %22x%22", "password expired: %22[Filtered]%22"],
  ['password expired: \\"x\\"', 'password expired: \\"[Filtered]\\"'],
  ['password expired: "x"', 'password expired: "[Filtered]"'],
])("scrubbing %s keeps its closing quote", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// An index or a mark on what happened is the key's, and stays: the value starts after the separator
test.each([
  ["password expired[x]: hunter2", "password expired[x]: [Filtered]"],
  ["token revoked(s): abc123", "token revoked(s): [Filtered]"],
])("scrubbing %s keeps the index after what happened", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A value that starts among its key's words, before the quote after the separator, goes with that
// quote, so a text scrubbed again reads as once
test.each([
  ['api key refresh: "x"', "api key [Filtered]"],
  ['password hunter2: "x"', "password [Filtered]"],
  ['pin 1234: "wrong"', "pin [Filtered]"],
  ['token expired for user: "x"', "token expired [Filtered]"],
  ["token expired: 'hunter2'", "token expired: '[Filtered]'"],
  ['password expired = "hunter2"', 'password expired = "[Filtered]"'],
])("scrubbing %s keeps no closing quote of a value that starts in its key", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A value that starts at a number among its key's words, quoted after the separator, goes with its
// quotes, however they are written (backend QA round 16)
test.each([
  ['pin 1234: "5678"', "pin [Filtered]"],
  ['password 2: "hunter2"', "password [Filtered]"],
  ['card 4242: "4242424242424242"', "card [Filtered]"],
  ['secret key 123:"', "secret key [Filtered]"],
  ['token abc123:"', "token [Filtered]"],
  ["pin 1234:'", "pin [Filtered]"],
  ["pin 1234: &quot;5678&quot;", "pin [Filtered]"],
  ["pin 1234=%225678%22", "pin [Filtered]"],
])("scrubbing %s leaves no closing quote, and scrubbed again reads as once", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A value filtered after a key with no separator reads the same scrubbed again
test.each(["secret key1 +61 412 345 678", "otp code 1990-05-14", "pin 4242 4242 4242 4242"])("scrubbing %s again leaves it as once", (text) => {
  const once = scrub(text);
  expect(once).toContain("[Filtered]");
  expect(scrub(once)).toBe(once);
});
