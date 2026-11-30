/**
 * Personal data and secrets with a shape of their own go wherever they are written, with no key
 * before them: card numbers, dates, IBANs, phone numbers, credentials in a URL and provider keys.
 * A text scrubbed once is scrubbed whole.
 */
const { scrub, expectGone } = require("./scrubHelpers");

test.each([
  ["a database URL", "connect failed: postgresql://cincin:s3cret@db:5432/x", ["cincin:", "s3cret"]],
  ["a URL with a password and no user", "redis://:s3cret@redis:6379 refused", ["s3cret"]],
  ["a URL whose password holds an @", "connect failed: postgresql://cincin:p@ssw0rd@db:5432/x", ["cincin:", "ssw0rd"]],
  ["a URL whose password holds a /", "connect failed: postgresql://u:s3/cret@db/x", ["s3/", "cret"]],
  ["a URL whose password holds a ?", "connect failed: postgresql://cincin:pa?ss@db:5432/x", ["pa?", "ss@"]],
  ["a URL whose password holds a #", "connect failed: postgresql://cincin:pa#ss@db:5432/x", ["pa#", "ss@"]],
  ["a URL whose password holds a # before more", "postgresql://cincin:p#ss3cret@db:5432/app", ["ss3cret"]],
  ["a URL with no user whose password holds a ?", "redis://:hunter2?x@redis refused", ["hunter2"]],
  ["a URL whose password holds an @ and a ?", "postgresql://cincin:p@ss?w0rd@db/x", ["ss?", "w0rd"]],
  ["a URL whose password holds a # and digits", "connect failed: postgresql://cincin:Abc#123@db.internal:5432", ["Abc", "123"]],
  ["a URL whose user and password are short", "postgres://u:a#b@db/x", ["a#b"]],
  ["a URL whose query straight after the host holds an address", "connect failed: redis://:s3cret@redis?client=ops@example.com", ["s3cret"]],
  // An "@" after the URL more than a password's length on is no end of the password
  ["a URL with a query in compact JSON, an address far after it", `{"url":"postgres://u:s3cret@db?ssl=1","a":"${"x".repeat(300)}","b":"ops@example.com"}`, ["s3cret"]],
  ["a URL with a long query that holds an @ at its end", `postgres://u:s3cret@db?application_name=${"x".repeat(300)}@x`, ["s3cret"]],
  ["a URL with no query in compact JSON, an address far after it", `{"url":"postgres://u:s3cret@db","a":"${"x".repeat(300)}","b":"ops@example.com"}`, ["s3cret"]],
  ["a URL with a port and no query in compact JSON, an address far after it", `{"url":"postgres://u:s3cret@db:5432","a":"${"x".repeat(300)}","b":"ops@example.com"}`, ["s3cret"]],
  ["a URL whose password is longer than any other is read", `postgresql://u:${"p".repeat(300)}@db/x`, ["ppp"]],
  ["a URL whose password holds a ' in compact JSON, an address far after it", `{"url":"mysql://u:p'w@db","a":"${"x".repeat(300)}","b":"ops@example.com"}`, ["p'w"]],
  ["a URL whose password holds a / in compact JSON, an address far after it", `{"dsn":"redis://u:s3cr/et@cache","a":"${"x".repeat(260)}","to":"ops@example.com"}`, ["s3cr", "et@"]],
  ["a URL whose password holds a # in compact JSON, an address far after it", `{"dsn":"postgres://u:Abc#123@db","a":"${"x".repeat(260)}","to":"ops@example.com"}`, ["Abc", "123"]],
  ["a URL whose password holds a ? in compact JSON, an address far after it", `{"dsn":"postgres://u:Abc?123@db","a":"${"x".repeat(260)}","to":"ops@example.com"}`, ["Abc", "123"]],
  // a password that starts with digits, as a port does, before a "#" or a "?"
  ...["2024#Secret", "12?ab", "1234#", "123#abc", "007#bond"].map((password) => [`a URL whose password is ${password} in compact JSON, an address far after it`,
    `{"dsn":"postgres://u:${password}@db","a":"${"x".repeat(260)}","to":"ops@example.com"}`, [password, password.split(/[#?]/)[1] || password]]),
  // a password that starts with digits and a "/", as a port and a path do, after a user, not a host
  ...["12345/", "2024/(x)", "2024/<x>", "2024/[x]"].map((password) => [`a URL whose password is ${password} in a query, an address far after it`,
    `dsn=postgres://u:${password}@db.example.com&a=${"x".repeat(260)}&to=ops@example.com`, [password]]),
  ["a URL whose password starts with digits and a long path, then a sign no address starts with",
    `postgres://u:1234/${"a/".repeat(150)}#@db.example.com`, ["1234/", "#@"]],
  ["a URL whose password starts with digits and a / before more, in a query, an address far after it",
    `dsn=postgres://u:2024/pw@db.example.com&a=${"x".repeat(260)}&to=ops@example.com`, ["2024"]],
  ["a URL whose password starts with digits and holds a short path", "postgres://u:2024/x/y@db.example.com/x", ["2024/x"]],
  ["a URL whose password starts with digits and a #, in a query, an address far after it",
    `dsn=postgres://u:007#bond@db.example.com&a=${"x".repeat(260)}&to=ops@example.com`, ["007#", "bond"]],
  // once its address is gone, a host's port and path are still read as before another "@"
  ["a long path after a host's port to an address with more joined on to its domain",
    `GET http://db:4194/${"a/".repeat(150)}jane@example.com_x/t failed`, ["jane", "example.com"]],
  ["a URL whose password starts with digits and a long path to an address, an @ after it",
    `postgres://u:1234/${"a/".repeat(150)}Secret@db.example.com@later`, ["Secret"]],
  // a user that reads as a host, with a dot in it or localhost, then digits as a port's: a URL's user
  // part can't be told from a host, so its password is read up to its "@" all the same
  ["a URL whose dotted user's password starts with digits and a #", "postgresql://postgres.abcdefgh:1234#hunter2/x@db.example.com/postgres", ["hunter2"]],
  ["a URL whose dotted user's password starts with digits and a path", "postgresql://app.user:2024/pw/s3cret@db.example.com", ["pw/", "s3cret"]],
  ["a URL whose dotted user's password starts with digits and a short path", "postgres://jane.doe:2024/x/y@db.example.com/x", ["2024", "x/y"]],
  ["a URL whose user is localhost, its password digits, a # and a path", "connect postgresql://localhost:1234#hunter2/x@db.example.com failed", ["hunter2"]],
  // and a user's password that starts with digits, a "#" and a path, with an address far after it
  ["a URL whose password starts with digits, a # and a path, in a query, an address far after it",
    `dsn=postgresql://u:1234#hunter2/x@db.example.com&a=${"x".repeat(260)}&to=ops@example.com`, ["hunter2"]],
])("scrubbing removes the credentials in %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

// After a URL's password, the rest of its run goes with it, its host, port and path too (the accepted
// over-filter), up to a space, a quote or a closing bracket, so what follows the URL stays
test.each([
  "connect failed: postgresql://cincin:s3cret@db:5432/x", "connect failed: postgresql://cincin:p@ssw0rd@db:5432/x",
  "connect failed: postgresql://cincin:s3cret@db:5432/x?owner=ops@example.com",
  "connect failed: postgresql://cincin:s3cret@db:5432/x/@archive",
  "connect failed: postgresql://cincin:pa?ss@db:5432/x?owner=ops@example.com",
])("scrubbing removes the host of a URL whose credentials it removes: %s", (text) => {
  expect(scrub(text)).toBe("connect failed: postgresql://[Filtered]");
});

test.each(["postgresql://cincin:s3cret@db.example.com/x", "postgresql://cincin:p@ss.w0rd@db.example.com/x"])("scrubbing removes the host with a dot in it of a URL whose credentials it removes: %s", (text) => {
  expect(scrub(text)).toBe("postgresql://[Filtered]");
});

test.each([
  ['{"url":"postgres://u:pw@db:5432/x","b":1}', '{"url":"postgres://[Filtered]","b":1}'],
  ['{\\"url\\":\\"postgres://u:pw@db:5432/x\\",\\"b\\":1}', '{\\"url\\":\\"postgres://[Filtered]\\",\\"b\\":1}'],
  ["url=&quot;postgres://u:pw@db/x&quot; b=1", "url=&quot;postgres://[Filtered]&quot; b=1"],
  ["'mysql://u:pw@db/x' and 'b'", "'mysql://[Filtered]' and 'b'"],
  ["see <http://u:pw@db/x> now", "see <http://[Filtered]> now"],
  ["(redis://:pw@cache:6379) refused", "(redis://[Filtered]) refused"],
  ["[mongodb://u:pw@db/x] down", "[mongodb://[Filtered]] down"],
])("scrubbing stops a URL's credentials at a quote or a closing bracket after its host: %j", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A number in groups glued on to the end of a link's run goes whole with it, so none of its groups
// is left after the run
test.each([
  "postgresql://u:p@h:5432/x+61 412 345 678 failed", "postgresql://u:p@h:5432/x(02) 9876 5432 failed",
  "postgresql://u:p@h:5432/x4242 4242 4242 4242 failed", "postgresql://u:p@h:5432/x+61  412  345  678 failed",
])("scrubbing removes a number in groups glued on to a link's credentials: %j", (text) => {
  const once = scrub(text);
  expect(once).toBe("postgresql://[Filtered] failed");
  expect(scrub(once)).toBe(once);
});

// but not a number after a run that doesn't end in a digit
test("scrubbing keeps a count after a link's credentials whose run ends in a letter", () => {
  expect(scrub("connect to postgresql://u:pw@db 3 times")).toBe("connect to postgresql://[Filtered] 3 times");
});

// A key in a link's run, after its password, keeps its value: when the run holds a sign that parts a
// key from its value ("=", a ":" that starts no port, "%3A" or "%3D"), or a parting word or a sign
// follows it, the rest of the line goes too, and the next line with text when the sign ends the line
// (not across a double quote)
test.each([
  ["postgres://u:pw@db/x?password= hunter2", "postgres://[Filtered]"],
  ["GET http://u:pw@db/x?name=Jane Citizen failed", "GET http://[Filtered]"],
  ["GET http://u:pw@db/x?address=12 Vine St, Sydney", "GET http://[Filtered]"],
  ["GET http://u:pw@db/x?password=correct horse battery staple", "GET http://[Filtered]"],
  ["http://u:pw@db/x,name: Jane Citizen", "http://[Filtered]"],
  ["http://u:pw@db/x;token= abc123", "http://[Filtered]"],
  ["http://u:pw@db/x?pin= 1234", "http://[Filtered]"],
  ["http://u:pw@db/x?pin%3D 1234", "http://[Filtered]"],
  ["http://u:pw@db/x?password:\nhunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password: \nhunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password:\n\nhunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password \u2014 hunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password-is hunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password is hunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?password = hunter2", "http://[Filtered]"],
  ["http://u:pw@db/x?a=1\nnext line", "http://[Filtered]\nnext line"],
  ["postgres://u:pw@db:5432/x next", "postgres://[Filtered] next"],
  ['{"url":"postgres://u:pw@db/x?a=1","b":"v"}', '{"url":"postgres://[Filtered]","b":"v"}'],
  ['{\\"url\\":\\"postgres://u:pw@db/x?a=1\\",\\"b\\":\\"v\\"}', '{\\"url\\":\\"postgres://[Filtered]\\",\\"b\\":\\"v\\"}'],
  [`{"url":"postgres://u:${"p".repeat(300)}@db","game":"g-42","b":"ops@example.com"}`, '{"url":"postgres://[Filtered]","game":"g-42","b":"[email]"}'],
])("scrubbing removes a link's credentials and a key's value in its run: %j", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// QA round 19: a second link joined on to a first after a sign goes with the first's run, in one pass
test.each([
  ["postgresql://u:pa?ss@db.example.com,postgresql://v:s3cret@db2.example.com", "postgresql://[Filtered]"],
  ["redirect https://u:pw@app.example.com?next=jane@example.com&cb=https://v:x@cb.example.com", "redirect https://[Filtered]"],
  ["GET http://127.0.0.1:4194/a/jane@example.com,http://u:pw@db failed", "GET http://[Filtered]"],
  ["dsn=postgres://u:pa?ss@db.example.com;postgres://v:pw@db2/x", "dsn=postgres://[Filtered]"],
  ["dsn=postgresql://u:p#ss@db.example.com|http://v:pw@db", "dsn=postgresql://[Filtered]"],
  ["sources=postgres://u:2024/a@db1.internal,postgres://v:2025/b@db2.internal", "sources=postgres://[Filtered]"],
])("scrubbing removes a link's credentials and another link joined on to it, once for all: %j", (text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// QA round 19: in compact JSON a link's password is no longer than its string, so a double quote
// ends it, and an address in a later field goes by its shape, the field's key staying
test.each([
  ['{"url":"http://localhost:4100/api/users","email":"jane.citizen@example.com"}', '{"url":"http://localhost:4100/api/users","email":"'],
  ['{"dsn":"http://u:pw@db.example.com","to":"ops@example.com"}', '{"dsn":"http://[Filtered]","to":"'],
  ['{"dsn":"postgres://u:9#Secret@db","to":"ops@example.com"}', '{"dsn":"postgres://[Filtered]","to":"'],
  ['{"dsn":"http://127.0.0.1:4194/a@db.example.com","to":"ops@example.com"}', '{"dsn":"http://[Filtered]","to":"'],
  ['{"dsn":"postgres://u:2024/a@db.example.com","to":"jane.citizen@example.com"}', '{"dsn":"postgres://[Filtered]","to":"'],
])("scrubbing ends a link's password at a double quote in compact JSON: %j", (text, start) => {
  const once = scrub(text);
  expect(once.startsWith(start)).toBe(true);
  for (const part of ["example.com", "jane", "ops@", "Secret", "pw@"]) expect(once).not.toContain(part);
  expect(scrub(once)).toBe(once);
});

// An address glued on to a host after any sign goes whole, its domain too
test.each([",", "(", ";", ":", "!", "*", "'", "~", "$", "|", "+", "%3F", "?a=1;"])("scrubbing removes the credentials and an address after a host and a %j", (sign) => {
  const scrubbed = scrub(`GET http://u:pw@127.0.0.1:4194${sign}jane@mail-x.org failed`);
  expect(scrubbed).toBe("GET http://[Filtered] failed");
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A host's port and path read as a password before an address in them, which goes whole, its domain
// too: a link's user part can't be told from its host, so its password is read up to its "@"
test.each(["127.0.0.1", "db"])("scrubbing removes a host's port and long path as a password, with the address in it, the host %s", (host) => {
  const scrubbed = scrub(`GET http://${host}:4194/${"a/".repeat(150)}jane@example.com/tail failed`);
  expect(scrubbed).toBe("GET http://[Filtered] failed");
  expect(scrub(scrubbed)).toBe(scrubbed);
});
// and with more joined on to the address's domain, as the email shape reads it
test("scrubbing removes a host's port and long path as a password, with an address and another joined on to it", () => {
  expect(scrub(`GET http://db:4194/${"a/".repeat(150)}jane@ex.com+bob@ex.org/t failed`)).toBe("GET http://[Filtered] failed");
});

// and a short path, or a query
test.each([
  ["GET http://127.0.0.1:4194/a/{b}/jane@example.com/tail failed", "GET http://[Filtered] failed"],
  ["GET http://127.0.0.1:4194/jane@example.com/tail failed", "GET http://[Filtered] failed"],
  ['{"url":"http://localhost:4194/a/{b}/jane@example.com","x":"y"}', '{"url":"http://[Filtered]","x":"y"}'],
  ["GET https://example.com:8443?next=jane@x.com failed", "GET https://[Filtered] failed"],
  // where the email shape reads one, with more joined on to its domain
  ["GET http://127.0.0.1:4194/a/jane@example.com-x/t failed", "GET http://[Filtered] failed"],
  ["GET http://127.0.0.1:4194/a/jane@example.com.evil.org/t failed", "GET http://[Filtered] failed"],
  ["GET http://127.0.0.1:4194/a/jane@ex.com+bob@ex.org/t failed", "GET http://[Filtered] failed"],
  // an address straight after a "?", a "#" or a "&"
  ["GET https://example.com:8443?jane@x.com failed", "GET https://[Filtered] failed"],
  ["GET https://example.com:8443/#jane@x.com failed", "GET https://[Filtered] failed"],
  ["GET https://example.com:8443?a=1&jane@x.com failed", "GET https://[Filtered] failed"],
  // before another "@", the rest of the run going with them, and the rest of the line after a key's "="
  ["GET http://127.0.0.1:4194/a/b/jane@example.com/t@later failed", "GET http://[Filtered] failed"],
  [`GET http://db.internal:4194/jane@example.com?pad=${"x".repeat(300)}@y.com failed`, "GET http://[Filtered]"],
  [`GET http://db:4194?next=jane@example.com&pad=${"x".repeat(300)}@y.com failed`, "GET http://[Filtered]"],
  [`GET https://example.com:8443?next=jane@x.com?pad=${"x".repeat(300)}@y.com failed`, "GET https://[Filtered]"],
  // and a "#" in it; a key's "=" in the run takes the rest of the line too
  [`GET https://example.com:8443#next=jane@x.com#pad=${"x".repeat(300)}@y.com failed`, "GET https://[Filtered]"],
])("scrubbing removes a host's port and path or query as a password, with the address in it: %s", (text, scrubbed) => {
  const b = "b".repeat(40);
  expect(scrub(text.replace("{b}", b))).toBe(scrubbed.replace("{b}", b));
  expect(scrub(scrubbed.replace("{b}", b))).toBe(scrubbed.replace("{b}", b));
});

// QA round 18: a link's credentials before a host, then an address straight after its "?" or "#",
// with a port or not: the password is read to the address's "@", and its domain goes too
test.each(["127.0.0.1:4194", "127.0.0.1", "localhost:4194", "db:4194", "db.internal", "example.com:8443"].flatMap((host) => ["?", "#"].map((mark) => [host, mark])))(
  "scrubbing removes the credentials and an address after a %s and a %s", (host, mark) => {
    const text = `GET http://u:pw@${host}${mark}next=jane.citizen@example.com failed`;
    const once = scrub(text);
    expect(once).toBe("GET http://[Filtered] failed");
    expect(scrub(once)).toBe(once);
  });
test.each([
  ["a user's digits and a short path, an address far after it", `dsn=postgres://u:2024/admin/b@db.internal&a=${"x".repeat(260)}&to=ops@example.com`,
    "dsn=postgres://[Filtered]"],
  ["a host's port and a path before an @", "postgres://127.0.0.1:4194/a@db.example.com", "postgres://[Filtered]"],
  ["a dotted user's digits and a path", "http://first.last:4194/x/Secret@db.example.com", "http://[Filtered]"],
  ["a user's digits and a long path before //", `postgres://u:1234/${"a".repeat(300)}//Secret@db.example.com`, "postgres://[Filtered]"],
])("scrubbing removes a link's password read to its @ in %s", (_kind, text, scrubbed) => {
  expect(scrub(text)).toBe(scrubbed);
  expect(scrub(scrubbed)).toBe(scrubbed);
});

// A link's query is no credentials, though it holds a ":" and an "@" (the address in it goes)
test("scrubbing keeps the host and path of a link whose query holds a colon and an @", () => {
  expect(scrub("GET https://example.com/a?u=x:y@z.com failed")).toBe("GET https://example.com/a?u=x:[email] failed");
});

// Nor is a host's port in compact JSON, where a double quote ends it before an "@" far on
test("scrubbing keeps the host and port of a link in compact JSON, an address far after it", () => {
  expect(scrub(`{"url":"https://example.com:8443","a":"${"x".repeat(300)}","b":"ops@example.com"}`))
    .toMatch(/^\{"url":"https:\/\/example\.com:8443"/);
});

// A number of 13 to 19 digits that passes the Luhn check, apart by spaces, dashes or dots or not
test.each([
  ["a card number alone", "4242424242424242 declined", ["4242"]],
  ["a card number in dashes", "charge on 4111-1111-1111-1111 failed", ["1111"]],
  ["a Mastercard number", "5555555555554444", ["4444"]],
  ["an Amex number", "Payment with 378282246310005 failed", ["378282", "246310005"]],
  ["a card number in groups", "number 4242 4242 4242 4242", ["4242"]],
  ["a card number in dots", "card 4242.4242.4242.4242", ["4242"]],
  ["a card number after words", "Card ending 4242 4242 4242 4242", ["4242"]],
  ["a card number with a group of digits after it", "paid with 4242 4242 4242 4242 99 times", ["4242"]],
  ["a card number after a number", "order 12 4242424242424242 declined", ["4242"]],
  ["a card number in no-break spaces", "card 4242\u00a04242\u00a04242\u00a04242", ["4242"]],
  ["a card number in thin spaces", "4242\u20094242\u20094242\u20094242", ["4242"]],
  ["a card number in en dashes", "4242\u20134242\u20134242\u20134242", ["4242"]],
  ["a card number in underscores", "4242_4242_4242_4242", ["4242"]],
  ["a card number in slashes", "4242/4242/4242/4242", ["4242"]],
  ["a card number in underscores with a group of digits after it", "paid with 4242_4242_4242_4242_99 times", ["4242"]],
  ["a card number in groups after a number", "qty 3 4242 4242 4242 4242", ["4242"]],
  ["a card number after a digit", "Card ending 2 4242424242424242", ["4242"]],
  ["a phone number with its area code in brackets, and a date straight after it", "(02) 9876 54321990-05-141", ["9876", "5432"]],
  ["a card number after another glued on to a word", "Payment4242424242424242 5555555555554444", ["4242", "5555"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["a number that fails the Luhn check", "order 4242424242424241 shipped"],
  ["a timestamp in milliseconds", "ts=1764400000123 took 12ms"],
  ["a timestamp in seconds", "ts=1764400000 took 12ms"],
  ["a time with a date", "2026-11-29T10:00:00Z started"],
  ["a version", "node v18.20.4"],
  ["a version of three numbers", "upgraded to 18.20.4"],
  ["words of four letters after a word like an IBAN's start", "ab12 then some more text here"],
  ["a word like an IBAN's start before groups of letters", "Error XY12 ABCD EFGH IJKL raised"],
])("scrubbing keeps %s", (_kind, text) => {
  expect(scrub(text)).toBe(text);
});

test.each([
  ["a date of birth", "born 1990-05-14", ["1990", "05-14"]],
  ["a day first", "14/05/1990", ["1990"]],
  ["a month first", "05/14/1990 is too young", ["1990"]],
  ["a date in dots", "birthday 14.05.1990", ["1990"]],
  ["a date after DOB", "DOB 14/05/1990", ["1990"]],
  ["a date after dob", "dob 1990-05-14", ["1990"]],
  ["a date after date of birth", "date of birth 14/05/1990", ["1990"]],
  ["a year first in slashes", "Age check failed for 1990/04/12", ["1990"]],
  ["a year first in dots", "born 1990.04.12", ["1990"]],
  ["a year of two digits", "dob 12/04/90", ["04/90"]],
  ["a year of two digits in dots", "DOB 12.04.90", ["04.90"]],
  ["a month by name", "Age check failed for 12 April 1990", ["April", "1990"]],
  ["a month by name first", "Age check failed for April 12, 1990", ["April", "1990"]],
  ["a short month by name", "Age check failed for 12-Apr-1990", ["Apr", "1990"]],
  ["an ordinal day", "born 12th April 1990", ["April", "1990"]],
  ["a date after Born on", "Born on 12/04/1990", ["1990"]],
  ["a date run together after born", "born 19900412", ["19900412"]],
  ["a card's expiry", "expiry date: 12/29", ["12/29"]],
  ["a card's expiry after exp", "exp 12/29", ["12/29"]],
  ["a card's expiry with its year whole", "card expires 12/2029", ["2029"]],
  ["a card's expiry after expires", "expires: 12/29", ["12/29"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["an IBAN in groups", "DE89 3704 0044 0532 0130 00", ["3704", "0044", "0532"]],
  ["an IBAN in groups with letters", "GB33 BUKB 2020 1555 5555 55", ["BUKB", "2020", "1555"]],
  ["an IBAN in lower case", "de89370400440532013000", ["de89", "3704"]],
  ["an IBAN in dashes", "DE89-3704-0044-0532-0130-00", ["3704", "0044"]],
  ["an IBAN in dashes with letters", "Pay to GB82-WEST-1234-5698-7654-32", ["WEST", "1234"]],
  ["an IBAN in lower-case groups", "iban de89 3704 0044 0532 0130 00 rejected", ["de89", "3704"]],
])("scrubbing removes %s whole", (_kind, text, parts) => {
  expectGone(text, parts);
});

test("an IBAN in groups goes as one marker", () => {
  expect(scrub("Pay to DE89 3704 0044 0532 0130 00 now")).toBe("Pay to [iban] now");
});

test.each([
  ["a trunk prefix in brackets", "+61 (0) 412 345 678", ["412", "345"]],
  ["a country code in brackets", "(+61) 412 345 678", ["412", "345"]],
  ["an area code in brackets after a country code", "+1 (555) 123-4567", ["555", "4567"]],
  ["a US area code in brackets", "Call (202) 555-0123 now", ["202", "0123"]],
  ["a US number with its country code", "Call +1 (202) 555-0123 now", ["202", "0123"]],
  ["groups in dots", "0412.345.678", ["412", "345"]],
  ["groups in dots after a country code", "+61.412.345.678", ["412", "345"]],
  ["groups two spaces apart", "0412  345  678", ["412", "345"]],
  ["groups apart by no-break spaces", "Call 0412 345 678 now", ["412", "345"]],
  ["groups apart by en dashes", "Call 0412–345–678 now", ["412", "345"]],
  ["a country code with no plus", "61412345678", ["412345678"]],
  ["a number under a key that isn't a phone word", "msisdn=61412345678", ["412345678"]],
  ["a UK number with no plus", "SMS to 447911123456 failed", ["7911123456"]],
  ["a US number with no plus", "SMS to 12025550123 failed", ["2025550123"]],
  ["a US number in dashes", "Call 202-555-0123 now", ["202-555", "0123"]],
  ["a US number in dots", "Call 202.555.0123", ["202.555", "0123"]],
  ["a US number in spaces", "Call 202 555 0123", ["202 555", "0123"]],
  ["a US number with its country code in dashes", "Call 1-202-555-0123", ["202-555", "0123"]],
  ["a US number written whole", "Call 2025550123", ["2025550123"]],
  ["groups apart by thin spaces", "+61\u2009412\u2009345\u2009678", ["412", "345"]],
  ["groups apart by narrow no-break spaces", "+61\u202f412\u202f345\u202f678", ["412", "345"]],
  ["groups apart by figure spaces", "0412\u2007345\u2007678", ["412", "345"]],
])("scrubbing removes a phone number with %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test("scrubbing keeps the values of columns Postgres found taken that are not personal", () => {
  expect(scrub('DETAIL: Key ("gameId", "roundNumber")=(g-42, 3) already exists.')).toBe('DETAIL: Key ("gameId", "roundNumber")=(g-42, 3) already exists.');
});

// What follows the row's values is kept: they end at the line that closes the row, 16 lines on at most
test.each(["\n", "\r\n", "\r"])("scrubbing keeps the lines after the row Postgres failed on, its lines apart by %j", (lineBreak) => {
  expect(scrub(`Failing row contains (u1, Jane${lineBreak}Citizen).${lineBreak}    at insert (/app/src/x.js:1:2)`))
    .toBe(`Failing row contains [Filtered]${lineBreak}    at insert (/app/src/x.js:1:2)`);
});

test("a US number's country code goes with it", () => {
  expect(scrub("Call 1-202-555-0123 now")).toBe("Call [phone] now");
});

test.each([
  ["a JWT of two parts", "sent eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0 back", ["eyJhbGci", "eyJzdWIi"]],
  ["a row Postgres failed on", 'new row for relation "users" violates check constraint\nDETAIL: Failing row contains (u1, Jane Citizen, jane, 1990-05-14 00:00:00, x).',
    ["Jane", "jane,", "1990-05-14"]],
  ["a row Postgres failed on over lines", "DETAIL: Failing row contains (u1, Jane\nCitizen, jane@x\n, 1990-05-14, x).\nnext", ["Citizen", "1990-05-14", "x)"]],
  ["the value of a quoted column Postgres found taken", 'Unique constraint failed\nDETAIL: Key ("displayName")=(Jane Citizen) already exists.', ["Jane", "Citizen"]],
  ["the values of columns Postgres found taken together", 'DETAIL: Key ("userId", token)=(cmx2iis9z0000134rxwbgndga, ExponentPushToken[abc123]) already exists.', ["ExponentPushToken", "abc123"]],
  ["the values of quoted columns Postgres found taken together", 'DETAIL: Key ("userId", "fcm")=(cmx2iis9z0000134rxwbgndga, fcm-abc123) already exists.', ["fcm-abc123"]],
  // A column is read as the shapes in it leave it, so a text scrubbed again reads it as it did
  ["the value of a column Postgres found taken whose name holds a card number", "cvcKey (/4242424242424242)=(jane@x.com) already exists.", ["4242", "jane@"]],
  ["the value of a column Postgres found taken whose name is an address", "Key (jane@x.com)=(hunter2) already exists.", ["jane@", "hunter2"]],
  ["the value of a column Postgres found taken whose name is a phone number", "Key (0412345678)=(Jane Citizen) already exists.", ["0412345678", "Jane"]],
  ["the value of a column Postgres found taken whose name is a code with digits glued on", "Key (code123456)=(Jane Citizen) already exists.", ["123456", "Jane"]],
  ["two rows Postgres failed on", "Failing row contains (u1, Jane).\nFailing row contains (u2,\nBob Smith).", ["Jane", "Bob"]],
  ["a row Postgres failed on with a value holding a closing bracket", "Failing row contains (u1, ':-)' Jane\nCitizen, x).", ["Citizen"]],
  ["a row Postgres failed on that the text cuts before it closes", "Failing row contains (u1, Jane\nCitizen", ["Citizen"]],
  ["a row Postgres failed on with a value holding a bracket", "Failing row contains (u1, Jane (JC)\nCitizen, x)", ["Citizen"]],
  ["a Slack token", "xoxb-123456789012-abcdefABCDEF", ["xoxb", "abcdefABCDEF"]],
  ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", ["ghp_", "abcdefghij"]],
  ["a GitHub fine-grained token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", ["github_pat_", "11ABCDEFG", "abcdefghij"]],
  ["a Stripe payment's client secret", "pi_3ABCdef123456_secret_XYZabc123", ["3ABCdef", "XYZabc123"]],
  ["a Stripe setup's client secret", "seti_1ABC_secret_DEFghi456", ["1ABC", "DEFghi456"]],
  ["an Anthropic key", "sk-ant-api03-abcDEF123456ghiJKL789", ["sk-ant", "abcDEF"]],
  ["an OpenAI project key", "sk-proj-abcDEF123456ghiJKL789", ["sk-proj", "abcDEF"]],
  ["a SendGrid key", "SG.abcdefghijklmnop.qrstuvwxyz0123456789ABCDEFG", ["SG.", "abcdefghij", "qrstuvwxyz"]],
  ["an AWS access key", "AKIAIOSFODNN7EXAMPLE rejected", ["AKIAIOSFODNN7"]],
  ["a Google API key", "AIzaSyA1234567890abcdefghijklmnopqrstu", ["AIzaSy", "abcdefghij"]],
  ["a Slack webhook", "POST https://hooks.slack.com/services/T000/B000/XXXXabcdXXXXabcd failed", ["T000", "B000", "XXXXabcd"]],
  ["a Stripe customer", "No such customer cus_NffrFeUfNV2Hib", ["cus_", "NffrFeUfNV2Hib"]],
  ["a Stripe payment method", "pm_1MqLiJLkdIwHu7ixUEgbFdYF declined", ["pm_", "1MqLiJ"]],
  ["a restricted Stripe key", "rk_live_abc123", ["abc123"]],
  ["a bearer token", "bearer abc123def456", ["abc123def456"]],
  ["basic credentials", "Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
  ["a private key over lines", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\nBgkqhkiG9w0B\n-----END PRIVATE KEY-----\nnext", ["MIIEvQ", "BgkqhkiG"]],
  ["a private key never ended", "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADAN\nBgkqhkiG9w0B", ["MIIEvQ", "BgkqhkiG"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});

test.each([
  ["the word after basic", "Basic information missing"],
  ["a line after a private key", "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\nretrying in 5s"],
])("scrubbing keeps %s", (_kind, text) => {
  expect(scrub(text)).toContain(text.split("\n").at(-1));
});

test("a private key goes as one marker, its END line with it", () => {
  expect(scrub("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----\nnext")).toBe("[private key]\nnext");
});

// A number in groups doesn't start a card number inside a phone number before it
test("a card number's digits straight after a phone number's go too", () => {
  expectGone("+61 412 345 67804123456781", ["412", "345"]);
});

// Credentials, who is signed in and an account number go straight after a digit or a word too, as a
// shape gone before them leaves them, so one scrub reads them
test.each([
  ["credentials straight after a phone number", "0412 345 678Bearer abc12345", ["abc12345"]],
  ["credentials straight after a letter", "xBearer abc12345", ["abc12345"]],
  ["credentials straight after a digit", "1Bearer abc12345", ["abc12345"]],
  ["who is signed in, straight after a digit", "1signed in as Jane Citizen", ["Jane"]],
  ["an account number straight after a digit", "1A/C 12345678", ["12345678"]],
  ["an account number straight after a phone number", "0412 345 678A/C 12345678", ["12345678"]],
])("scrubbing removes %s", (_kind, text, parts) => {
  expectGone(text, parts);
});
