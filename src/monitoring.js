/**
 * Error monitoring (Sentry, EU region, project `cincin-api`).
 *
 * src/instrument.js starts the SDK from these options before the app loads (`node --import`).
 * With SENTRY_DSN unset nothing starts, and every function here is a no-op.
 */
const Sentry = require("@sentry/node");
const { errorStatus } = require("./utils/errorStatus");

// The only request headers an event keeps: none of them identifies a player
const KEPT_REQUEST_HEADERS = ["user-agent", "content-type", "content-length"];

/**
 * SDK options from env, or null when SENTRY_DSN is unset (dev, tests, CI).
 */
function sentryOptions(env = process.env) {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return null;

  return {
    dsn,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || "development",
    // release: the SDK reads SENTRY_RELEASE itself, else a commit SHA from the usual platform variables
    // Errors and cron check-ins only: no tracesSampleRate, so no spans are recorded or billed
    dataCollection: {
      userInfo: false, // no client IP
      cookies: false,
      httpBodies: [], // signup/login bodies, base64 scans, Stripe and Onfido webhook payloads
      urlQueryParams: false, // reset and verification links carry tokens
      httpHeaders: { request: { allow: KEPT_REQUEST_HEADERS }, response: false },
      stackFrameVariables: false, // locals hold user rows and request objects
      databaseQueryData: false,
      genAI: { inputs: false, outputs: false }, // label photos and players' guesses
    },
    // Error text can carry a player's input at any length. The SDK cuts an error's message and the
    // request's URL to this before beforeSend, which could split a shape the scrubber knows; it is
    // cut far shorter once scrubbed (scrubString)
    maxValueLength: SDK_VALUE_LENGTH,
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
    integrations: [
      // The error handler reports faults itself (reportError), with the 4xx rule the API answers by
      Sentry.expressIntegration({ shouldHandleError: false }),
      // Report, then stop the process as Node does without Sentry (the SDK's default keeps it running)
      Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
    ],
  };
}

// ─── Scrubbing (beforeSend) ───
// Sentry's server-side scrubbers are the backstop; this keeps personal data from leaving at all.

const FILTERED = "[Filtered]";
// What a shape becomes when it is scrubbed, as a value filtered does
const MARKERS = {
  filtered: FILTERED, email: "[email]", token: "[token]", stripeKey: "[stripe key]", stripeId: "[stripe id]",
  privateKey: "[private key]", date: "[date]", iban: "[iban]", card: "[card]", phone: "[phone]",
};
// The markers `names` name, as a pattern of any of them
const markerPattern = (...names) => names.map((name) => MARKERS[name].replace(/[[\]]/g, "\\$&")).join("|");

// How long the SDK lets an error's message and the request's URL be (maxValueLength), and how long
// any string leaves the API: cut after it is scrubbed, and marked as cut
const SDK_VALUE_LENGTH = 65536;
const VALUE_LENGTH = 8192;
const CUT = "[cut]";

// Keys whose values are personal data or secrets, under an object key or written in text. A key is
// compared in lower case without "_", "-" or spaces, so "account number", "Card Number" and
// "account_number" are each one key. It is sensitive when it holds one of the words below anywhere
// (a "phoneNumbers", a "guestPlayerNames", a "token1"), or is one of the short words whole, unless
// it is one of the keys that only look like one (NOT_KEYS), whole. Some harmless keys go too (a
// "microphone", a "mapping"): a key that stays when it shouldn't leaks.
// Phone words: written in text, a number straight after one is its value (numberAfter), as one is
// after a card, a bank account or a PIN
const PHONE_WORDS = ["phone", "mobile", "tel"];
const NUMBERED_WORDS = ["card", "cvc", "cvv", "iban", "bsb", "account", "acct", "pin"];
// Short for an account, as a word of a key ("Acc no")
const WHOLE_NUMBERED_KEYS = ["acc"];
const SENSITIVE_WORDS = [
  // People's names, dates of birth, addresses, phone numbers and emails
  "firstname", "lastname", "fullname", "displayname", "username", "surname", "givenname", "familyname", "customername",
  "dob", "birth", "address", ...PHONE_WORDS, "contactnumber", "cellno", "cellnumber", "email",
  // A card's expiry
  "expiry", "expiration",
  // Card and bank account numbers and PINs
  ...NUMBERED_WORDS, "routingnumber", "sortcode",
  // Passwords, secrets, credentials; cookies and signatures, which hold more than one word
  // ("t=1764400000,v1=5257a8")
  "password", "passwd", "passcode", "pwd", "secret", "authorization", "cookie", "signature",
  // Provider payloads: Onfido applicants, documents and reports; Stripe customers
  "applicant", "document", "report", "breakdown", "properties", "idnumbers", "payload", "customerdetails",
  "billingdetails", "shipping", "paymentmethoddetails",
  // Tokens, API keys and one-time codes (smsOtp, otp_code); credentials, sessions and the people a
  // record names
  "token", "apikey", "otp", "credential", "sessionid", "jwt", "auth", "msisdn", "holder", "owner", "recipient", "contact",
  "author", "mailinglist", "nick", "label",
];
// People's names: any key that holds "name" (nicknames, guestPlayerNames, adminName, hostName),
// unless it is one of the names of things in NOT_KEYS (a frame's "filename", a model's "modelName").
// Not applied under object keys where Sentry itself records names (contexts, sdk, modules), which are
// runtime, OS and package names. Other names of things go too (a "pathname", a "className").
const NAME_WORDS = ["name"];
// Words too short to be read inside a longer key, as a whole key; "cell" is a phone word too
const WHOLE_PHONE_KEYS = ["cell"];
// A card's expiry ("exp 12/29"), and a date of birth ("born 19900412")
const WHOLE_DATE_KEYS = ["exp", "expires", "born"];
const WHOLE_KEYS = [...WHOLE_PHONE_KEYS, ...WHOLE_DATE_KEYS, ...WHOLE_NUMBERED_KEYS, "raw"];
// Words that are keys only as the whole of one, so a label they are one word of stays ("Session
// expired: ...", "Failed to connect: ...", "Error from server: ..."): under an object key, or
// written alone ("To: Jane Citizen", "--pass hunter2", "x-access: ..."). Mobile numbers go
// straight after the short words for them ("Ph 412 345 678").
const ONLY_WHOLE_PHONE_KEYS = ["mob", "ph"];
const ONLY_WHOLE_KEYS = new Set([...ONLY_WHOLE_PHONE_KEYS, "pass", "pw", "session", "sid", "to", "from", "fcm", "xaccess"]);
// Codes and keys: a key that ends in "code" or "key" (a securityCode, a "Private key"), plural or
// numbered, holds a secret
const CODE_OR_KEY = /(?:code|key)$/;
// Keys that only look like a sensitive one, plural or numbered
const NOT_KEYS = new Set([
  "bottlename", "filename", "modelname", "eventname", "namespace", "mobileapp", "mobileos", "phonemodel",
  "telemetry", "spin", "spinner", "pinot", "accounttype", "hotpot",
  "errorcode", "statuscode", "httpcode", "gamecode", "countrycode", "keycode", "primarykey", "foreignkey", "sortkey", "cachekey",
  // Sentry's own: the host the event came from
  "servername",
]);

const normaliseKey = (key) => key.toLowerCase().replace(/[-_\s]/g, "");
// A key without a plural "s" or a number at its end
// (read back from its end: a pattern anchored to the end would read a long run of digits once from
// each of them)
function singular(k) {
  if (k.endsWith("s")) return k.slice(0, -1);
  let end = k.length;
  while (end > 0 && k[end - 1] >= "0" && k[end - 1] <= "9") end -= 1;
  return k.slice(0, end);
}
// Words as one test of a key run together: a key with many of them is read once
const holdsOneOf = (words, whole) => {
  const pattern = new RegExp(words.join("|"));
  const wholeKeys = new Set(whole);
  return (k) => wholeKeys.has(k) || pattern.test(k);
};
const holdsSensitive = holdsOneOf(SENSITIVE_WORDS, WHOLE_KEYS);
const holdsName = holdsOneOf(NAME_WORDS, []);
/**
 * Whether a key is sensitive: by the words it holds (`held`; names only with `names`) or by how it
 * ends (`end`), as a whole key is.
 */
const isSensitiveKey = (key, { names = true, held = true, end = true, whole = true } = {}) => {
  const k = normaliseKey(key);
  if (NOT_KEYS.has(k) || NOT_KEYS.has(singular(k))) return false;
  return (held && (holdsSensitive(k) || (names && holdsName(k)))) || (end && CODE_OR_KEY.test(singular(k))) ||
    (whole && (ONLY_WHOLE_KEYS.has(k) || ONLY_WHOLE_KEYS.has(singular(k))));
};

// Card numbers: 13 to 19 digits that pass the Luhn check, the first 2 to 6 (so a timestamp, which
// starts with 1, stays). The longest run of them that passes goes, and the digits after it stay.
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}
// The run is tried whole, then up to each gap in it from the last ("4242 4242 4242 4242 1")
function cardOrNot(match) {
  const ends = [match.length, ...[...match.matchAll(new RegExp(CARD_GAP, "g"))].map((gap) => gap.index).reverse()];
  for (const end of ends) {
    const digits = match.slice(0, end).replace(/\D/g, "");
    if (digits.length >= 13 && luhn(digits)) return `${MARKERS.card}${match.slice(end)}`;
  }
  return match;
}

// IBANs: a country's code is in capitals, as an IBAN is written. One in lower case ("de8937...") is
// one only when it is as long as that country's are and its check digits are right (mod 97), as a
// run of hex characters (an ID: "de8912ab...") seldom is.
const IBAN_LENGTHS = Object.fromEntries(("AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 " +
  "DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 " +
  "JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 " +
  "PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30")
  .split(" ").map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]));
function ibanChecks(characters) {
  const iban = characters.toUpperCase();
  if (IBAN_LENGTHS[iban.slice(0, 2)] !== iban.length) return false;
  let remainder = 0;
  for (const character of iban.slice(4) + iban.slice(0, 4)) {
    const value = parseInt(character, 36);
    remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}
// A run that only starts like one can hold one after its start, glued to a letter too (IBAN_START),
// read as the IBANs in groups are (IBAN_IN_GROUPS): "to61412345678de89370400440532013000"
const IBAN_START = /[A-Za-z]{2}\d{2}/g;
function ibanOrNot(match) {
  if (/^[A-Z]{2}/.test(match) || ibanChecks(match.replace(/[ -]/g, ""))) return MARKERS.iban;
  IBAN_START.lastIndex = 1;
  const next = IBAN_START.exec(match);
  return next ? match.slice(0, next.index) + match.slice(next.index).replace(IBAN_IN_GROUPS, ibanOrNot) : match;
}

// Between a phone number's digits: one or two spaces (no-break, thin and figure spaces too), dots or
// dashes
const GAP = String.raw`[ .\u00a0\u2007\u2009\u202f\u2013\u2014-]`;
// Between a card number's: any of those, an underscore or a slash
const CARD_GAP = String.raw`[ .\u00a0\u2007\u2009\u202f\u2013\u2014_/-]`;
const PHONE_GAP = String.raw`${GAP}{0,2}`;
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?`;
// After a date: no digit, or the start of another date ("1990-05-141990-05-14")
const DATE_END = String.raw`(?=\D|\d{1,4}[-/.]\d|$)`;
const ORDINAL_DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?`;

// A line's end, and the most lines a quote opened and not closed runs over (valueEnd), or what a tag
// holds does
const LINE_BREAK = String.raw`(?:\r\n?|\n)`;
const QUOTED_LINES = 16;
// Each is { pattern, replacement }: a pattern and what it becomes, and for the shapes that go under
// object keys too, `shape`, which shape it is (KEY_SHAPES, NUMBER_SHAPES).
// A shape can start straight after a digit, where another shape (a phone number) can end, so a shape
// gone leaves no shape after it whole for a second scrub to find ("0412345678eyJ...", "...678+61 ...")
// A shape glued on to letters or digits is one ("phone0412345678", "0412345678x5555...", "B0412345678"),
// but not inside a run of letters and digits that is an ID (inIdRun): 16 hex digits or more, with a
// letter among them (an event, trace or span ID, a hash: "5150b1070412345678abcdef0123"), or a cuid
// ("cmxzml7471078134r6vx46ghv"): Prisma's, "c", a time in base 36 that starts with "l" to "p" (2022
// to 2034), 25 characters in all, so a word that starts with "c" is none
// ("contactphone0412345678"), and with no phone number in groups running across its ends
// (phoneAcross). The run is read a fixed way either side of the shape.
const HEX_ID = /^(?=[0-9a-f]*[a-f])[0-9a-f]{16,}$/;
const CUID = /^c[l-p][a-z0-9]{23}$/;
// Where a cuid's time ends: its "c" and 8 characters. A shape is in a cuid only when it starts in
// the cuid's time or after a digit: after more letters than that the run is a word
// ("contactnumber447911123456"), whose shape is read.
const CUID_TIME_END = 9;
const isCuid = (run, before) => CUID.test(run) && (before.length <= CUID_TIME_END || /\d/.test(before));
const RUN_READ = 64;
const IS_ALNUM = /[A-Za-z0-9]/;
// `match`, at `at` in `text`, with the letters and digits either side of it: the run it is in, when
// it holds no other character (as no ID does), and the parts of it before and after the match
function runAround(match, at, text) {
  let from = at;
  while (from > 0 && at - from < RUN_READ && IS_ALNUM.test(text[from - 1])) from -= 1;
  let to = at + match.length;
  while (to < text.length && to - at - match.length < RUN_READ && IS_ALNUM.test(text[to])) to += 1;
  return { run: text.slice(from, to), before: text.slice(from, at), after: text.slice(at + match.length, to), from, to };
}
// A run is no ID when a phone number in groups runs into it or out of it: its digits at that end are
// one of the number's groups ("0412345678abc202-555-0123", "202-555-0123abc0412345678"). A number
// is read from each place a phone number's length at most before each end of the run.
const PHONE_LOOKBACK = 24;
function phoneAcross(text, from, to) {
  const crossing = (start, end, edge) => {
    for (let at = start; at < end; at += 1) {
      PHONE_AT.lastIndex = at;
      if (PHONE_AT.test(text) && PHONE_AT.lastIndex > edge) return true;
    }
    return false;
  };
  return crossing(Math.max(0, from - PHONE_LOOKBACK), from, from) || crossing(Math.max(from, to - PHONE_LOOKBACK), to, to);
}
// An ID's run, as `isId` reads the run around a shape (runAround), that no phone number in groups
// runs across
const inRunOf = (isId) => (match, at, text) => {
  const around = runAround(match, at, text);
  return isId(around) && !phoneAcross(text, around.from, around.to);
};
const inIdRun = inRunOf(({ run, before }) => HEX_ID.test(run) || isCuid(run, before));
// An IBAN is read in a run of hex digits among digits alone ("4242de89370400440532013000") or other
// IBANs, as its check digits tell it from them (ibanOrNot), but not with any other hex letter before
// or after it, as in a hash (holdsHashLetter: a hex letter that starts no IBAN)
const holdsHashLetter = (part) => /[a-f]/.test(part.replace(/[a-f]{2}(?=\d{2})/g, ""));
const ibanInId = inRunOf(({ run, before, after }) => isCuid(run, before) || (HEX_ID.test(run) && (holdsHashLetter(before) || holdsHashLetter(after))));
// Nor inside a UUID, whose groups of hex digits are apart by dashes as a phone number's can be
// ("3af51700-0412-4123-..."). A shape that runs into a UUID from before it ("0412345678 3af51700-...")
// is read up to the UUID's start, its signs there left as they are, and that part checked against
// the ID rule in the text up to the UUID, so it is in an ID only as it would be with no UUID after
// it; the UUID is left as it is. With `shape`, that part goes only when it is a whole shape of its
// own, as `shape` reads it there ("+61 2 89120023-..." is no phone number: the UUID's digits made it one).
// `marker`: what a shape found anywhere else becomes, or a function of it.
const UUID = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g;
const UUID_LENGTH = 36;
const outsideUuidsAnd = (inId) => (marker, shape) => {
  const mark = (match) => (typeof marker === "function" ? marker(match) : marker);
  // The shape read from the part's start within it: as the part starts a match and ends at a digit,
  // a shape found there reads it whole
  const shapeAt = shape && new RegExp(shape.source, `${shape.flags.replace("g", "")}y`);
  const isWhole = (before, at, text) => {
    if (!shapeAt) return true;
    shapeAt.lastIndex = at;
    return shapeAt.test(text.slice(0, at + before.length));
  };
  return (match, ...rest) => {
    const [at, text] = rest.slice(-2);
    if (inId(match, at, text)) return match;
    const from = Math.max(0, at - UUID_LENGTH);
    const around = text.slice(from, at + match.length + UUID_LENGTH);
    for (const uuid of around.matchAll(UUID)) {
      const uuidAt = from + uuid.index;
      if (uuidAt < at + match.length && at < uuidAt + uuid[0].length) {
        const before = uuidAt > at ? match.slice(0, uuidAt - at).replace(/[^A-Za-z0-9]+$/, "") : "";
        return before && isWhole(before, at, text) && !inId(before, at, text.slice(0, uuidAt)) ? mark(before) + match.slice(before.length) : match;
      }
    }
    return mark(match);
  };
};
const outsideIds = outsideUuidsAnd(inIdRun);
const outsideUuidsAndIbanIds = outsideUuidsAnd(ibanInId);
// A row Postgres failed to write and the lines after it, as many as a quote opened runs over
const FAILED_ROW = new RegExp(String.raw`(Failing row contains )(\([^\r\n]*(?:${LINE_BREAK}[^\r\n]*){0,${QUOTED_LINES}})`, "g");
// A line of a row, with its line break, and the line break a line ends in
const ROW_LINE = new RegExp(String.raw`[^\r\n]*(?:${LINE_BREAK}|$)`, "g");
const ENDS_IN_LINE_BREAK = new RegExp(`${LINE_BREAK}$`);
// The row filtered (FAILED_ROW's match), and what follows it kept (afterRow)
const filterRow = (_, before, row) => `${before}${FILTERED}${afterRow(row)}`;
/**
 * What follows a row Postgres failed to write, in `row` (the row, from its "(", and the lines after):
 * the lines after the one that closes it, where the brackets it opens are all closed and that ends
 * in ")" or ")." (its values can hold brackets and line breaks), or none when no line does. A row
 * among them is filtered too.
 */
function afterRow(row) {
  let depth = 0;
  for (const line of row.matchAll(ROW_LINE)) {
    for (const char of line[0]) depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth <= 0 && /\)\.?\s*$/.test(line[0])) {
      return row.slice(line.index + line[0].length - (line[0].match(ENDS_IN_LINE_BREAK)?.[0].length ?? 0))
        .replace(FAILED_ROW, filterRow);
    }
  }
  return "";
}
const TAKEN_KEY = /(Key \()([^()\r\n]{1,256})(\)=)\([^\r\n]*/g;
// Where an IBAN ends: before no letter or digit, or where another starts ("...3000de8937...")
const IBAN_END = String.raw`(?:(?![A-Za-z0-9])|(?=[A-Za-z]{2}\d{2}))`;
const IBAN_IN_GROUPS = new RegExp(String.raw`(?<![A-Za-z])[A-Za-z]{2}\d{2}[ -]?[A-Za-z0-9]{4}(?:[ -]?(?=[A-Za-z]{0,3}\d)[A-Za-z0-9]{4}){1,6}` +
  String.raw`(?:[ -]?(?=[A-Za-z]{0,2}\d)[A-Za-z0-9]{1,3})?${IBAN_END}`, "g");
// An address's part before its "@" and its domain, as the email shape reads them
const ADDRESS_LOCAL = String.raw`[A-Za-z0-9._%+-]+`;
const ADDRESS_DOMAIN = String.raw`[A-Za-z0-9.-]+\.[A-Za-z]{2,}`;
// More joined on to an address's domain, up to its last ".tld" ("jane@ex.com+bob@ex.org")
const MORE_JOINED_ON = String.raw`(?:[A-Za-z0-9._%+@-]*\.[A-Za-z]{2,})?`;
// An address, its "@" URL-encoded or not, and any more joined on to its domain (see TEXT_PATTERNS)
const EMAIL = new RegExp(String.raw`(?<![A-Za-z0-9._%+-])${ADDRESS_LOCAL}(?:@|%40)${ADDRESS_DOMAIN}${MORE_JOINED_ON}`, "gi");
// A word that parts a key from its value ("pin was 1234", "phone is 0412") is not a key's word, nor
// is a word that starts like an IBAN ("DE89"), a value
// ("Names are ...", "Display name set to ..."), in any case ("IS", "SET TO")
const inAnyCase = (word) => word.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
const PARTING_WORD = String.raw`(?:${["is", "was", "on", "are", "were"].map(inAnyCase).join("|")}|` +
  String.raw`(?:${["set", "changed", "updated"].map(inAnyCase).join("|")})[ \t]+${inAnyCase("to")})(?![\w-])`;
// The signs that part a key from its value: ":", "=" (URL-encoded too: "name%3DJane"), "=>", "->" or
// a fullwidth colon
const SEPARATOR_SIGN = String.raw`=>|->|[:=\uff1a]|%3[AaDd]`;
// A dash, a bar or a tilde between spaces ("name — Jane")
const SPACED_DASH = String.raw`[ \t]+(?:[\u2014\u2013|~]|--?)(?=[ \t])`;
// A quote: ", ' or `, or one escaped with a backslash, as JSON inside a string writes it, or by HTML
// ("&quot;"), JSON's "\u0022" or a URL ("%22")
const QUOTE = String.raw`(?:\\?["'\`]|&quot;|&#34;|&#x22;|\\u0022|%22)`;
// A link's password and host: its password runs to the last "@" in its run, or to the last address
// in it, gone by its shape ("u:s3cret@db.example.com" is "u:[email]"), whatever it holds before it
// ("p@ss/w0rd", "1234#hunter2/x", 'hun"ter2'), as a password can hold any sign. Its run ends at a
// space, at a double quote that closes a string (a ",", ":", "}" or "]" after it), as in compact
// JSON, and at a second link's "://", so each link is read on its own. A password with no "@"
// before its run ends runs on to a raw "@" up to 256 characters on instead, across a closing quote
// or a "://" ('hun",ter2@db', "pa://ss@db"), or to an address there, whatever is before it
// ('hun",[email]', "ab://[email]", ',"[email]"'), and the rest of the text goes with it, as what
// it crossed can be a later field or link with a key in it, its value on a later line
// (PASSWORD_TO_TEXT_END; the accepted over-filter). Its host goes with it, its port too (the
// accepted over-filter): a name whose last part holds a letter ("db", "db.example.com"), or an IPv4
// or IPv6 address. What is after it, a path, a query or a shape glued on ("@db.0412 345 678"), is
// read as any text is, its keys' values filtered by the keys.
const CLOSING_QUOTE = String.raw`"(?=[,:}\]])`;
// A link's user and its ":" (see TEXT_PATTERNS), straight after its "://": a bracket in it too
// ("admin[1]:"), and a double quote, but for one that closes a string, which ends it as in compact
// JSON, unless its ":" is next ('"admin":'), and no "://" after it, where a second link starts
// (but see USER_BEFORE_SCHEME). A user that ends in a shape's marker ("ftp://[email]:...") is none:
// the marker is a key before its ":", whose value goes to the end of its line
const URL_USER = String.raw`(?<=:\/\/)(?:(?!${CLOSING_QUOTE})[^\s/@:])*(?<!${markerPattern(...Object.keys(MARKERS))})"?:(?!\/\/)`;
// A user before a "://", whose password starts with "//" ("u://hunter2@db", "admin[1]://s3kr1t@db"),
// as any link's user, but for one with a shape's marker in it, as a link before it left
// ("http://[Filtered],ftp://jane@host"): it runs as a password with no "@" before its run ends does
// (PASSWORD_TO_TEXT_END), to a second link's user too ("http://http://[email]:...")
const USER_BEFORE_SCHEME = String.raw`(?<=:\/\/)(?:(?!${CLOSING_QUOTE}|${markerPattern(...Object.keys(MARKERS))})[^\s/@:])*"?:`;
const PASSWORD_CHAR = String.raw`(?:(?!:\/\/|${CLOSING_QUOTE})\S)`;
const HOST = String.raw`(?:\d{1,3}(?:\.\d{1,3}){3}|\[[\dA-Fa-f:.]*\]|[\w.-]*[A-Za-z][\w-]*)?(?::\d+)?`;
const PASSWORD_TO_TEXT_END = String.raw`\S{1,256}(?:@|${markerPattern("email")})[\s\S]*`;
const URL_CREDENTIALS = new RegExp(String.raw`(?:${URL_USER}(?:${PASSWORD_CHAR}*(?:@|${markerPattern("email")})|${PASSWORD_TO_TEXT_END})` +
  String.raw`|${USER_BEFORE_SCHEME}${PASSWORD_TO_TEXT_END})${HOST}`, "g");
// What a link's credentials and host become (URL_CREDENTIALS's replacement): a host that is a
// sensitive key's word ("u:p@name Jane", "u:p@password=hunter2"), written as a key is, numbered or not
// ("pin1", "secret_key"), is no host, so it is left with its "@", its port too, for the key rules; but
// not one with a "." in it, a "-" before more of it, or a digit and letters, as a host's name has
// ("auth-db", "token-service", "passwordZq9valueQ"), nor one before a quote of any form
// ('password":"...', "password&quot;:..."), which no key rule reads, where a marker before its sign
// is a key (read from its last "@", so a long name is read once). Its last word is a key's word whole
// ("guestName", "api_key"): one that only starts with a key's word has a value glued on to it
// ("passwordhunter2", "pinJane"), which goes, its key's word left for the key ("password[Filtered]")
const KEY_WORD_HOST = /^@(([A-Za-z_]+)\d*-*)(?::\d+)?$/;
// A key's words: apart by "_", or a capital after a small letter ("guestName", "api_key")
const KEY_WORD_BREAK = /_|(?<=[a-z])(?=[A-Z])/;
// A key's word that is a key whole, plural or not ("name", "PASSWORDS", the "key" of "api_key")
const WHOLE_KEY_WORDS = new Set([...SENSITIVE_WORDS, ...NAME_WORDS, ...WHOLE_KEYS, ...ONLY_WHOLE_KEYS]);
const LONGEST_KEY_WORD = Math.max(...[...WHOLE_KEY_WORDS].map((word) => word.length));
const isWholeKeyWord = (word) => {
  const k = normaliseKey(word);
  return WHOLE_KEY_WORDS.has(k) || WHOLE_KEY_WORDS.has(singular(k)) || CODE_OR_KEY.test(singular(k));
};
// The longest key's word a name starts with ("password" of "passwordJane"), or ""; read up to the
// longest key's word only, so a long name is read once
const leadingKeyWord = (name) => {
  let word = "";
  let lead = 0;
  for (let i = 0; i < name.length && word.length < LONGEST_KEY_WORD; i += 1) {
    if (name[i] !== "_") {
      word += name[i].toLowerCase();
      if (WHOLE_KEY_WORDS.has(word)) lead = i + 1;
    }
  }
  return name.slice(0, lead);
};
const QUOTE_HERE = new RegExp(QUOTE, "y");
const filterLinkCredentials = (credentials, at, text) => {
  const host = KEY_WORD_HOST.exec(credentials.slice(credentials.lastIndexOf("@")));
  QUOTE_HERE.lastIndex = at + credentials.length;
  if (!host || QUOTE_HERE.test(text) || !isSensitiveKey(host[1])) return FILTERED;
  if (isWholeKeyWord(host[2].split(KEY_WORD_BREAK).at(-1))) return `${FILTERED}${host[0]}`;
  const keyWord = leadingKeyWord(host[2]);
  return keyWord ? `${FILTERED}@${keyWord}${FILTERED}` : FILTERED;
};
// A phone number (see TEXT_PATTERNS), which ends before a digit only where a UUID starts
// ("202-555-0123" of "202-555-012312345678-1234-...")
const PHONE_NUMBER_END = String.raw`(?:(?!\d)|(?=${UUID.source}))`;
const PHONE_NUMBER = new RegExp([
  String.raw`(?:(?<!\+)\+|\(\+)\d{1,3}\)?(?:${PHONE_GAP}(?:\(\d{1,4}\)|\d)){7,13}${PHONE_NUMBER_END}`,
  String.raw`(?<![\d+])0(?:${PHONE_GAP}\d){8,12}${PHONE_NUMBER_END}`,
  String.raw`\((?:0\d{1,3}|[2-9]\d{2})\)(?:${PHONE_GAP}\d){7,12}${PHONE_NUMBER_END}`,
  String.raw`(?<![\d+.])(?:(?:61|64|44)\d{8,13}|1\d{10})${PHONE_NUMBER_END}`,
  String.raw`(?<![\d+.])(?:1[ .-])?[2-9]\d{2}([ .-]?)\d{3}\1\d{4}${PHONE_NUMBER_END}`,
].join("|"), "g");
const TEXT_PATTERNS = [
  // A private key or certificate, over lines, to its END line, or to the next BEGIN or the end of the
  // text if it has none: the loop stops before either, so each block is read once
  { pattern: /-----BEGIN [A-Z0-9 ]{1,40}-----(?:(?!-----(?:BEGIN|END) )[\s\S])*(?:-----END [A-Z0-9 ]{1,40}-----)?/g, replacement: MARKERS.privateKey },
  // A token in a link's path, after its reset, verification, invite, token, magic or share part (a
  // game's share token reads its results unsigned in), before any shape its characters could hold
  { pattern: /(\/(?:reset|verify|invite|token|magic|shared)[\w-]*\/)[\w-]{20,}/gi, replacement: `$1${MARKERS.token}` },
  // The row Postgres failed to write, which holds its columns' values, over lines too (failedRow)
  { pattern: FAILED_ROW, replacement: filterRow },
  // The values Postgres found taken ("Key (email)=(jane@example.com) already exists."), to the end of
  // the line, when a column of them is a sensitive key, quoted or not ('Key ("userId", token)=(...)'),
  // read as the shapes the patterns after this one find in it leave it ("Key (jane@x.com)=" is
  // "Key ([email])="), so a text scrubbed again reads it as it did; a column is sensitive with a value
  // gone from it too ("code123456" is "code[Filtered]")
  {
    pattern: TAKEN_KEY,
    replacement: (key, open, columns, close) => (shaped(columns, AFTER_TAKEN_KEY).split(",").some((column) => {
      const unquoted = column.replace(/"/g, "");
      return isSensitiveKey(unquoted) || isSensitiveKey(unquoted.replaceAll(FILTERED, ""));
    }) ? `${open}${columns}${close}${FILTERED}` : key),
  },
  // A Slack webhook's path, which posts to its channel
  { pattern: /(hooks\.slack\.com\/services\/)[\w/-]+/gi, replacement: `$1${MARKERS.token}` },
  // The lookbehind starts a match only where an address can start, so a long run of word
  // characters is read once, not once from every position in it. It reads the text as it was,
  // so an address joined on to the one before ("jane@ex.com+bob@ex.org") can't start a match of
  // its own: the match goes on to the end of the run instead, up to its last ".tld". That tail
  // can't fail, so it reads the run once.
  { pattern: EMAIL, replacement: MARKERS.email, shape: "email" },
  // The user, password and host in a link ("postgresql://cincin:s3cret@db"), after the addresses, so
  // one in it is already gone and holds no "@", and before the other shapes, so none is read with
  // its host's port (URL_CREDENTIALS)
  { pattern: URL_CREDENTIALS, replacement: filterLinkCredentials },
  // AWS access and Google API keys, by their shape alone, glued on to letters or digits too
  // ("0412345678AKIA...", "AKIA...0412345678"), before the other keys, which can follow them
  { pattern: /AKIA[0-9A-Z]{16,}/g, replacement: MARKERS.token },
  { pattern: /AIza[\w-]{30,}/g, replacement: MARKERS.token },
  // JWTs: our access tokens, Onfido SDK tokens, and one of two parts, its header and payload. The
  // first part stops before a "eyJ" after a "-" or a digit, where the next token can start, so no
  // part is read again from each start inside it.
  { pattern: /(?<![A-Za-z_])eyJ(?:[A-Za-z_]|(?:\d|-)(?!eyJ))+\.(?:[\w-]+\.[\w-]+|eyJ[\w-]+)/g, replacement: MARKERS.token },
  { pattern: /(?<![A-Za-z])(?:sk|rk|pk)_(?:live|test)_\w+/g, replacement: MARKERS.stripeKey },
  { pattern: /(?<![A-Za-z])whsec_\w+/g, replacement: MARKERS.stripeKey },
  // A Stripe payment's or setup's client secret
  { pattern: /(?<![A-Za-z])(?:pi|seti|src)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, replacement: MARKERS.stripeKey },
  // Stripe customers and payment methods, Slack and GitHub tokens (classic and fine-grained)
  { pattern: /(?<![A-Za-z])(?:cus|pm)_[A-Za-z0-9]{8,}/g, replacement: MARKERS.stripeId },
  { pattern: /(?<![A-Za-z])xox[abpors]-[\w-]+/g, replacement: MARKERS.token },
  { pattern: /(?<![A-Za-z])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, replacement: MARKERS.token },
  // Anthropic and OpenAI project keys and SendGrid keys, by their shape alone
  { pattern: /(?<![A-Za-z])sk-(?:ant|proj)-[\w-]+/g, replacement: MARKERS.token },
  { pattern: /(?<![A-Za-z])SG\.[\w-]{8,}\.[\w-]{8,}/g, replacement: MARKERS.token },
  // The credentials after "Bearer" or "Basic": a word of eight or more with a capital, a digit or a
  // base64 sign in it, so "Basic information" stays. Read from the word "Bearer" on, not back from
  // each place after it, so a long run of spaces is read once, wherever the word starts
  // ("678Bearer ...", where a phone number ends).
  { pattern: /([Bb]earer|BEARER|[Bb]asic|BASIC)([ \t]+)(?=[\w.~+/=-]*[A-Z\d+/=])[\w.~+/=-]{8,}/g, replacement: `$1$2${MARKERS.token}` },
  // Dates: year first or last, apart by "-", "/" or ".", the same each time ("1990-05-14",
  // "14/05/1990", "12.04.90"), or with the month by name ("12 April 1990", "April 12, 1990",
  // "12-Apr-1990"), even straight after a digit, where another shape can end (but not inside a year
  // first: "2026-11-29"), and before IBANs, card and phone numbers, which could take a date's first
  // digits. A date with a time after it ("2026-11-29T10:00:00Z", "2026-11-29 at 09:30", or its hour
  // alone after a "T", where a value after it went: "...T10:[Filtered]") is a timestamp, and stays, as does a version ("v1.10.20", "18.20.4"). A date can end straight before
  // a digit: year first, only where another date starts (DATE_END), so a timestamp's day is read
  // whole.
  { pattern: new RegExp(String.raw`(?<![A-Za-z_./-])(?:19|20)\d{2}([-/.])(?:1[0-2]|0?[1-9])\1(?:3[01]|[12]\d|0?[1-9])(?![./-]|T\d{1,2}:|(?: | at )\d{1,2}:\d{2})${DATE_END}`, "g"), replacement: MARKERS.date },
  { pattern: new RegExp(String.raw`(?<![A-Za-z_./-]|(?:19|20)\d?)(?:3[01]|[12]\d|0?[1-9])([-/.])(?:3[01]|[12]\d|0?[1-9])\1(?:(?:19|20)\d{2}|\d{2})(?![./-])`, "g"), replacement: MARKERS.date },
  { pattern: new RegExp(String.raw`(?<!\w)${ORDINAL_DAY}[ -]${MONTH},?[ -](?:19|20)\d{2}(?!\d)`, "gi"), replacement: MARKERS.date },
  { pattern: new RegExp(String.raw`(?<!\w)${MONTH}[ -]${ORDINAL_DAY},?[ -](?:19|20)\d{2}(?!\d)`, "gi"), replacement: MARKERS.date },
  // IBANs: two letters, two digits, then groups of four, apart by a space or a dash or not, each with
  // a digit in it but the first (a bank's code: "GB33 BUKB 2020 ..."), and a last group of one to
  // three; in either case (ibanOrNot, which reads one inside a run that only starts like one). Or
  // two capitals, two digits, then 11 to 30 capitals or digits.
  // Not glued on to a letter, but straight after a digit, where another shape can end
  // ("0412345678DE89...", "4242 4242 4242 4242de89..."), and not to a letter or a digit after it, but
  // for another IBAN's start (IBAN_END)
  { pattern: IBAN_IN_GROUPS, replacement: outsideUuidsAndIbanIds(ibanOrNot) },
  { pattern: new RegExp(String.raw`(?<![A-Za-z])[A-Z]{2}\d{2}[A-Z0-9]{11,30}${IBAN_END}`, "g"), replacement: outsideUuidsAndIbanIds(MARKERS.iban) },
  // Not inside a run of digits, nor straight after a phone number's group ("+61 412 345 678 4242...",
  // "(02) 9876 5432..." are a phone number's digits), so each digit starts a number at most once, but after a number of
  // its own ("order 12 4242...", "...4242 5555..."), and not in an ID (outsideIds).
  { pattern: new RegExp(String.raw`(?<![\d+]|\d[.-]|(?:\d[ .-]|\+|\()\d{1,4}\)?[ ]|\)[ .-]?\d{1,4}[ ])[2-6]\d(?:${CARD_GAP}?\d){11,17}(?!\d)`, "g"),
    replacement: outsideIds(cardOrNot), shape: "card" },
  // Phone numbers, wherever they are written ("phone0412345678"): a country code ("+61", "(+61)")
  // and 7 to 13 digits more, among them an area or trunk code in brackets ("+61 (0) 412 ...",
  // "+1 (555) 123-4567"); a "0" and 8 to 12 more; an area code in brackets ("(02) 9876 5432",
  // "(202) 555-0123") and 7 to 12 more; or a country code with no "+": 61, 64 or 44 and 8 to 13 more,
  // or 1 and 10 more; or a US number, three, three and four digits, apart the same way or not, with
  // a "1-" or not ("202-555-0123", "2025550123"). Digits can be apart by a PHONE_GAP. A number
  // never starts inside a run of digits, so each digit starts one at most once, and is not read in an
  // ID (outsideIds).
  { pattern: PHONE_NUMBER, replacement: outsideIds(MARKERS.phone, PHONE_NUMBER), shape: "phone" },
  // and again once they are gone, as a run a spaced shape split is whole then ("u:+61 412 345 678pw@db")
  { pattern: URL_CREDENTIALS, replacement: filterLinkCredentials },
  // What a sentence names ("Guest named Jane Citizen ..."), and an account number after "A/C", to the
  // end of the line, after no letter, but after a digit ("678A/C ...")
  { pattern: /(?<![A-Za-z_])([Nn]amed[ \t]+)\S[^\r\n]*/g, replacement: `$1${FILTERED}` },
  { pattern: /(?<![A-Za-z_])([Aa]\/[Cc](?:[ \t]*(?:[:#=]|no\.?))?[ \t]*)\d[^\r\n]*/g, replacement: `$1${FILTERED}` },
  // What a tag holds in XML or HTML, when its name is a sensitive key ("<password>hunter2</password>"),
  // to the next tag, over lines too, as many as a quote opened runs over (QUOTED_LINES)
  { pattern: new RegExp(String.raw`<([A-Za-z][\w:.-]{0,63})((?:[ \t][^<>\r\n]{0,256})?>)` +
    String.raw`([^<\r\n]+(?:${LINE_BREAK}[^<\r\n]*){0,${QUOTED_LINES}}|(?:${LINE_BREAK}[^<\r\n]*){1,${QUOTED_LINES}})`, "g"),
    replacement: (tag, name, rest) => (isSensitiveKey(name) ? `<${name}${rest}${FILTERED}` : tag) },
  // Who is signed in ("signed in as Jane Citizen"), to the end of the line
  { pattern: /(?<![A-Za-z_])([Ss]igned (?:in |up )?as[ \t]+)\S[^\r\n]*/g, replacement: `$1${FILTERED}` },
  // A code written straight on to its key ("OTP482913", "pin1234"), but in an ID ("cmxb7cvc308...", a UUID),
  // or before the words that say what it is ("482913 is your verification code")
  { pattern: /(?<![A-Za-z])(otp|pin|code|cvc|cvv)\d{3,}/gi, replacement: outsideIds((code) => code.replace(/\d+$/, FILTERED)) },
  { pattern: /(?<![\w.])\d{4,8}(?=[ \t]+is[ \t]+your[ \t]+(?:[\w-]+[ \t]+){0,2}(?:code|otp|pin|passcode|password)\b)/gi, replacement: FILTERED },
];
// The patterns after the one that reads the values Postgres found taken
const AFTER_TAKEN_KEY = TEXT_PATTERNS.slice(TEXT_PATTERNS.findIndex(({ pattern }) => pattern === TAKEN_KEY) + 1);

// Keys inside text: JSON, JS object literals (Prisma echoes its arguments), key=value and
// command-line options ("--password=..."). A key is a word, which can start with a digit
// ("2fa_secret"), or up to five words apart, one of them in brackets ("Phone number", "account  no",
// "Password (old)", "Guest name already taken"), or in quotes any number of words ("Bank Account
// Number"), or in brackets ("[password]="), joined with "_" or "-" as it likes, then ":", "=", "=>",
// "->" or a parting word ("is", "was", "on"). It starts only where a run of word characters and "-"
// starts, or straight after a URL-encoded character ("a%26password="), not inside one ("%2Fx"), after
// any "-" that start the run, so a long run is read once, not once from every position in it, and a
// quoted key is read only from its quote. A number can
// also follow a phone, card or bank number key straight after a space ("account number 12 3456").
const KEY_WORD = String.raw`\w[\w-]*`;
// A word of a key, or words in brackets ("Password (old)", "Key (email, display_name)"), or a number
// that a separator follows ("Name #2:", "Guest name 2:"; after a key not a name's it is the value:
// numberInKey), else a number after a key is its value
const NEXT_WORD = String.raw`[ \t]+(?:(?![A-Za-z]{2}\d{2}|${PARTING_WORD})[A-Za-z_][\w-]*|\([\w ,-]{1,64}\)|#?\d{1,4}(?=[ \t]*[:=]))`;
// A quoted key ends at its closing quote, so a parting word in it is one of its words ("Error on password")
const NEXT_QUOTED_WORD = String.raw`[ \t]+(?:(?![A-Za-z]{2}\d{2})[A-Za-z_][\w-]*|\([\w -]{1,32}\))`;
// A shape's marker, in quotes or brackets or not ('"[email]"', "<[email]>", "([email])", "[[email]]"),
// in three brackets or quotes at most around those ("(([email]))", "<([date])>", '"([card])"',
// "((([email])))"), each spaced from the next or not, by a few spaces or tabs at most ("( [card] )",
// "< ( [date] ) >")
// Its brackets and quotes are plain ones, an encoded quote opening none, so none closes one either.
// A brace closes one too, as one opened in a brace is a key ("{[date]} is ...": OPENED_BEFORE)
const MARKER_OPENER = String.raw`[<(["'\`]`;
const MARKER_CLOSER = String.raw`[>)\]}"'\`]`;
const MARKER_NESTING = 3;
const MARKER_SPACING_LENGTH = 4;
const MARKER_SPACING = String.raw`[ \t]{0,${MARKER_SPACING_LENGTH}}`;
const MARKER_IN_QUOTES = String.raw`(?:${MARKER_OPENER}${MARKER_SPACING}){0,${MARKER_NESTING}}["'\`]?(?:${markerPattern(...Object.keys(MARKERS))})["'\`]?` +
  String.raw`(?:${MARKER_SPACING}${MARKER_CLOSER}){0,${MARKER_NESTING}}`;
// A shape gone between a key and a parting word or a sign is no key of its own, quoted, in brackets or
// not: the key reads past it ("password for jane@example.com is ...", "password for
// <jane@example.com> is ...", "password for (1990-05-14): ...")
const MARKED_SEPARATOR = String.raw`[ \t]*(?:${SEPARATOR_SIGN})`;
// A "#" ("Acc#1234") or a sign URL-encoded twice ("name%253DJane")
const HASH_OR_TWICE_ENCODED = String.raw`#|%253[AaDd]`;
// What can part a shape's marker from the value after it: a sign, a "#" or a sign URL-encoded twice,
// or a spaced dash ("pin ([date]) — 1234")
const AFTER_MARKER = String.raw`(?:${MARKED_SEPARATOR}|[ \t]*(?:${HASH_OR_TWICE_ENCODED})|${SPACED_DASH})`;
// A sign, a "#" too or a sign URL-encoded twice, a parting word and any ":" or "=" after it ("is:
// ..."), or a spaced dash
const SEPARATOR = String.raw`(?:\s*(?:${SEPARATOR_SIGN}|${HASH_OR_TWICE_ENCODED})|[ \t]+${MARKER_IN_QUOTES}${AFTER_MARKER}|` +
  String.raw`[ \t]+(?:${MARKER_IN_QUOTES}[ \t]+)?${PARTING_WORD}(?:[ \t]*[:=])?|${SPACED_DASH})`;
// An index or a key in brackets after a key, as a query string or a flattened object writes it
// ("guestPlayerNames[]=", "names.1:", "name[first]=", "user[phone]="). A key can start after a
// dot ("card.number", "user.2fa_secret"), the path before it read with it (parentPath), but not at
// an index's digits alone, so a long run of indexes is read once.
// What brackets hold can be spaced or quoted ("names[ 1 ]", "user['first name']"), and brackets can
// be URL-encoded ("guestPlayerNames%5B0%5D"), what they hold too, but for another bracket, unless it
// is a shape's marker's, spaced in them or not ("password[[date]]", "password[<[email]>]",
// "password[ [phone] ]")
const IN_BRACKETS = String.raw`\[(?:[^\][\r\n]{0,64}|${MARKER_SPACING}${MARKER_IN_QUOTES}${MARKER_SPACING})\]|%5[Bb](?:[^\r\n%[\]]|%2[\dA-Fa-f]){0,64}%5[Dd]`;
// A key can carry a mark or a plural in brackets too ("Name*:", "name(s):")
const INDEX = String.raw`(?:${IN_BRACKETS}|\.\d+|\*|\([\w ,-]{0,32}\))*`;
// In quotes, a dotted path is one key ('"card.number"')
const QUOTED_INDEX = String.raw`(?:${IN_BRACKETS}|\.[\w-]+)*`;
// How a number after a key with no separator starts (numberAfter), or a phone, card or IBAN number or
// a date already gone by its shape, or a value already filtered, so a text scrubbed again reads as it did
const NUMBER_STARTS = String.raw`[+(]?\d|[A-Za-z]{2}\d{2}|${markerPattern("phone", "iban", "card", "date", "filtered")}`;
// The value's opening quote is not read with the key, so a quoted key straight after a key that
// isn't sensitive ('Unknown arg: "name": ...') is read from its own quote. A key in brackets can be
// quoted too, as a shape's marker is where the shape was ('"jane@example.com": ...' is '"[email]": ...')
// What closes a key in brackets, as MARKER_IN_QUOTES's closers do a marker: brackets or quotes, as
// many at most, each spaced from the one before or not ("[date]  ): ...", '[email])": ...', '[date] ": ...'),
// a quote escaped or encoded too, as QUOTE reads one, as a key's quotes can be
const KEY_CLOSERS = String.raw`(?:${MARKER_SPACING}(?:${QUOTE}|${MARKER_CLOSER})){0,${MARKER_NESTING}}`;
const KEY_IN_TEXT = new RegExp(
  String.raw`(?:(${QUOTE})-*(${KEY_WORD}(?:${NEXT_QUOTED_WORD})*)(${QUOTED_INDEX})\1|[[(]-*(${KEY_WORD}(?:${NEXT_WORD}){0,4})[\])]${KEY_CLOSERS}|` +
  String.raw`(?:(?<=%[\dA-Fa-f]{2})|(?<![\w%-]))(?!(?<=\.)\d+(?!\w))-*(${KEY_WORD}(?:${NEXT_WORD}){0,4})(${INDEX}))` +
  String.raw`(?:${SEPARATOR}[^\S\r\n]*(?=(${QUOTE}|))|(\.?[ \t]+(?=\S)|[ \t]*(?=[\r\n]|$)))`, "g");
/**
 * The keys a key written in text can be: its words run together ("payment method details", and so
 * any two side by side, as "sort code" or "cell no", since a key is sensitive by the words it
 * holds), each word alone ("failed name=...", "{"name of guest": ...}"), its last word from one of
 * its last few "-" on ("x-name" is a name), and the keys in brackets after it ("user[phone]"). A
 * fixed few for each word, so a long run of "-" joined words is read a fixed number of times. A label whose first word is a key goes too ("Password reset: link expired"), as
 * would a "card holder: Jane Citizen". `lastTwoWords`: the key whose end tells a code or a key, and
 * whether a number straight after it is its value: its last two words run together ("Security
 * code", not the "code" of "failed with status code").
 */
function keysWritten(written, index) {
  const words = written.split(/[ \t]+/);
  const inBrackets = index.replace(/%5[BbDd]|%2[\dA-Fa-f]/g, " ").match(/[A-Za-z_][\w-]*/g) ?? [];
  const parts = words.at(-1).split("-");
  const lastParts = parts.map((_, i) => (i === 0 || i >= parts.length - 3 ? parts.slice(i).join("-") : "")).filter(Boolean);
  // A word that only looks like a key is no part of one run together with another ("v2 mobile_os=")
  const keyWords = words.map((word) => (NOT_KEYS.has(normaliseKey(word)) ? "|" : word));
  return {
    keys: [...new Set([keyWords.join(""), ...words, ...lastParts, ...inBrackets])],
    whole: written,
    lastTwoWords: words.slice(-2).join(""),
    pairs: words.slice(1).map((word, i) => words[i] + word),
  };
}

// Where a value written in text ends can't be told from the text (a name can hold brackets, commas
// and quotes, a list can hold more than its first value), so a sensitive key's value is filtered to
// the end of its line.
const TO_LINE_END = /[^\r\n]+/y;
// A value runs on to the lines after it. An empty value is the next line that has text, whatever it
// holds ("password:\nhunter2"), and so is one of empty quotes ('name: ""'). A quote the value opens
// and doesn't close runs on over lines to its close (QUOTED_LINES at most). After a line that ends
// in a comma, opens a bracket or ends in a backslash (a list, an object or a line continued), the
// next line goes with it. After any other, the next lines that start with a space of any kind, a
// tab, a "-", "*", "•" or "," (a list written with its commas first), or a list's number ("2. ") go, as a list's, an address's or a YAML block's
// do. An address's lines all go, up to a blank line, a line that starts with a key and a separator,
// or one that closes a bracket.
// Blank lines are passed over, after an open list too ("Jane,\n\nBob"), and go only with a line
// after them. Each line is read once.
const NEXT_LINE = new RegExp(String.raw`${LINE_BREAK}([^\r\n]*)`, "y");
const opensNext = (line) => /[,[{(\\]$/.test(line.trimEnd());
const LIST_LINE = /^(?:\s|[-*•,]|\d{1,3}[.)]\s)/;
// A line that starts with a key and a separator, or closes a bracket
const KEY_LINE = /^\s*(?:[\w ."'-]{1,40}?[ \t]*[:=]|[\]})])/;
function valueEnd(text, valueAt, lineEnd, { quote, address: isAddress = false } = {}) {
  const first = text.slice(valueAt, lineEnd).trim();
  // A value already filtered took the lines that went with it then, so a text scrubbed again keeps
  // the lines it kept
  const filtered = first === FILTERED;
  let address = isAddress && !filtered;
  let empty = first === "" || first === quote;
  let open = opensNext(first);
  let quotedLines = quote && !filtered && !first.includes(quote) ? QUOTED_LINES : 0;
  let end = lineEnd;
  let at = lineEnd;
  for (;;) {
    NEXT_LINE.lastIndex = at;
    const next = NEXT_LINE.exec(text);
    if (!next) return end;
    at = NEXT_LINE.lastIndex;
    const line = next[1];
    if (line.trim() === "") {
      // An address ends at a blank line; lines after it go as after any value
      if (!empty) address = false;
      continue;
    }
    const goes = quotedLines > 0 || empty || open || LIST_LINE.test(line) || (address && !KEY_LINE.test(line));
    if (!goes) return end;
    end = at;
    quotedLines = quotedLines > 0 && !line.includes(quote) ? quotedLines - 1 : 0;
    empty = false;
    open = opensNext(line);
  }
}
// With no ":" or "=", a number straight after a phone, account, card or PIN key is its value
// ("phone 0412", "bank account 12 3456", "pin 1234"), from it to the end of the line, as is one after
// any sensitive key that ends in "number" or "no" ("Mobile Number 1234"), in "code" or "key"
// ("security code 123"), or is a token's ("otp 482913"). So is an IBAN, which starts with letters
// ("iban DE89 3704"), and a phone number with its area code in brackets ("phone (02) 9876 5432").
// After a phone word any number goes ("mobile 5G" goes too); after an "iPhone" only a phone number
// does, one that starts with "+" or "0", of six digits or more or already gone by its shape, so an
// "iPhone 15" stays. The key is read as its last two words run together.
const NUMBER_ENDING = /(?:number|no|num|nr|token|apikey|otp)$/;
const endsInOneOf = (words) => new RegExp(`(?:${words.join("|")})$`);
const PHONE_END = endsInOneOf([...PHONE_WORDS, ...WHOLE_PHONE_KEYS]);
// A date straight after an expiry or a date of birth word is its value ("card expires 12/2029")
const NUMBER_END = endsInOneOf([...NUMBERED_WORDS, ...WHOLE_NUMBERED_KEYS, ...WHOLE_DATE_KEYS, "expiry", "expire", "expiration", "dob", "birth", "birthday", "birthdate"]);
const PHONE_NUMBER_AFTER_KEY = new RegExp(String.raw`(?:${markerPattern("phone")}|\+\d|\(?0|\d(?:[ -]?\d){5})[^\r\n]*`, "y");
const NUMBER_START = new RegExp(NUMBER_STARTS, "y");
const startsNumber = (text, at) => {
  NUMBER_START.lastIndex = at;
  return NUMBER_START.test(text);
};
const NUMBER_AFTER_KEY = new RegExp(String.raw`(?:${NUMBER_STARTS})[^\r\n]*`, "y");
function numberAfter(lastTwoWords, whole) {
  if (ONLY_WHOLE_PHONE_KEYS.includes(normaliseKey(whole))) return NUMBER_AFTER_KEY;
  const k = singular(normaliseKey(lastTwoWords));
  if (NUMBER_ENDING.test(k) || CODE_OR_KEY.test(k)) return NUMBER_AFTER_KEY;
  if (PHONE_END.test(k)) return k.endsWith("iphone") ? PHONE_NUMBER_AFTER_KEY : NUMBER_AFTER_KEY;
  return NUMBER_END.test(k) ? NUMBER_AFTER_KEY : null;
}

// A word that starts like a number or an IBAN ends a key's words (NEXT_WORD), so that the number is
// read as the key's value. When no number goes with the key, the key goes on past that word to its
// separator ("password DE89: x", "name DE89 x: y"), and the value is after it (`rest` is the rest of
// the key).
const KEY_GOES_ON = new RegExp(
  String.raw`(?<rest>(?:${NUMBER_STARTS})[\w-]*(?:${NEXT_WORD}){0,3}${INDEX}${SEPARATOR}[^\S\r\n]*(?:${QUOTE})?)` +
  String.raw`[^\r\n]*`, "y");
// A timestamp straight after a key is its value, whole ("address 2026-11-29T10:00:00Z")
const TIMESTAMP_AFTER_KEY = /(?:19|20)\d{2}-\d{2}-\d{2}(?:T|[ \t]+(?:at[ \t]+)?)\d{1,2}:\d{2}[^\r\n]*/y;

// Words a secret's value can follow with nothing between them ("password hunter2", "token abc123")
const holdsSecret = holdsOneOf(["token", "secret", "password", "passwd", "pwd", "passcode", "credential", "apikey", "jwt"],
  ["pass", "pw", "sid", "session"]);
// Words after a secret's key that say what happened to it, not what it is ("token expired"). Not
// "refresh", "rotated", "stored", "registered" or "failed": a value is written after them as often
// ("token rotated to ...", "password stored as ..."), so they go as a value's first word would
// ("Token registered (android)" is "Token [Filtered]")
const SAYS_WHAT_HAPPENED = String.raw`(?:expired|invalid|missing|required|revoked|rejected|refreshed|mismatch|incorrect|` +
  String.raw`changed|updated|verified|created|deleted|provided|accepted|generated|unavailable|malformed|length|policy|` +
  String.raw`strength|format)(?![\w-])`;
// A secret's value with nothing between it and its key: a quote or a bracket, or a word with a digit
// in it or of six letters or more, but for one that says what happened to the secret, and the rest
// of the line after it
const SECRET_VALUE_START = String.raw`(?:["'(]|(?!${SAYS_WHAT_HAPPENED})(?:[^\s"'(]*\d|[^\s"'(]{6}))`;
const HAPPENED_AT = new RegExp(SAYS_WHAT_HAPPENED, "iy");
// Where a value starts after a word that says what happened to a secret or a name: at the next word
// on its line, in any script ("пароль123", "Élodie", "李明"), past the spaces and signs before it
// ("expired, abc", "expired,abc", "expired 'abc'"), or at a filtered value's "[", so a text scrubbed
// again reads it as it did; none when only signs are left on the line ("token expired.")
const VALUE_AFTER_HAPPENED = /[^\p{L}\p{N}_\r\n[]*(?=[\p{L}\p{N}_[])/uy;
const SECRET_AFTER_KEY = new RegExp(String.raw`${SECRET_VALUE_START}[^\r\n]*`, "iy");
const SECRET_WORD = new RegExp(String.raw`^${SECRET_VALUE_START}`, "i");
// A name's: a quote or a bracket, or a capitalised word ("name Jane Citizen", "Name Jane")
const NAME_AFTER_KEY = /["'(A-Z][^\r\n]*/y;

// A value in text is personal data whatever it is under ('"value": ...', as an express-validator
// error holds the input it refused). Not under an object key: Sentry's own exception values are one.
const TEXT_ONLY_KEYS = new Set(["value"]);
const isSensitiveWritten = ({ keys, whole, lastTwoWords, pairs }) =>
  TEXT_ONLY_KEYS.has(normaliseKey(whole)) || keys.some((key) => isSensitiveKey(key, { end: false, whole: false })) ||
  [lastTwoWords, ...pairs].some((key) => isSensitiveKey(key, { held: false, whole: false })) ||
  isSensitiveKey(whole, { held: false, end: false });

/**
 * Where the value after a sensitive key written in text is: { at, lineEnd }, where it starts and
 * where its line's part of it ends, or null. `keyEnd`: where the key and any separator end;
 * `writtenAt`: where its words start. After a separator the value runs to the end of the line, or
 * starts among the key's words, after a secret's or a name's ("Guest name (Jane Citizen) is taken").
 * With none, it is a number after the key (numberAfter), or what the key goes on to (KEY_GOES_ON),
 * or the word after the key's first word that is a secret's or a name's (SECRET_AFTER_KEY,
 * NAME_AFTER_KEY), first when the key ends in a secret's: the key's words can have run on into the
 * value ("name Jane Citizen").
 */
function valueSpan(text, written, { noSeparator, writtenAt, keyEnd }) {
  const words = [...written.whole.matchAll(/\S+/g)];
  const read = (reader, at) => {
    reader.lastIndex = at;
    const value = reader.exec(text);
    return value && { at: at + (value.groups?.rest.length ?? 0), lineEnd: at + value[0].length };
  };
  const afterWord = wordValue(text, words, { writtenAt, keyEnd }, read);
  if (!noSeparator) {
    return (afterWord?.inKey && afterWord) || numberInKey(text, words, { writtenAt, keyEnd }) || read(TO_LINE_END, keyEnd) ||
      { at: keyEnd, lineEnd: keyEnd };
  }
  // After a secret's word, its value is read first ("password 12345678: too common"), as is one the
  // key's words ran on into, whatever is after it ("password hunter2 2026-11-29T10:00:00Z rejected")
  if (afterWord && (afterWord.inKey || isSecretWord(words, words.length - 1))) return afterWord;
  for (const reader of [numberAfter(written.lastTwoWords, written.whole), TIMESTAMP_AFTER_KEY, KEY_GOES_ON]) {
    const value = reader && read(reader, keyEnd);
    if (value) return value;
  }
  return afterWord;
}
// The value after the key's first word that is a secret's or a name's and has one after it, as `read`
// reads it, so a secret's or a name's word in the value is the value's ("token abc123 secret rotated",
// "secret key1 Jane Doe"). The key's words can have run on into it, as they can before a separator
// too ("token fcm_abc:..."): then its line is read from the key's end, as any value's (`from`).
// After a word that says what happened to a secret or a name, the value is the next word on its line,
// whatever it holds, and the rest of the line ("password expired hunter2xyz", "token expired; password
// correcthorse retry 2", "name changed Jane Citizen"), and none when no word is left on it ("token
// expired", "token expired.\nretry 42").
function wordValue(text, words, { writtenAt, keyEnd }, read) {
  // A word past the key's words, before its end, is in the separator or the quote after it ("expired:
  // &quot;x"): the value starts at the key's end, as after any separator
  const wordsEnd = writtenAt + words.at(-1).index + words.at(-1)[0].length;
  const afterHappened = (from) => {
    VALUE_AFTER_HAPPENED.lastIndex = from;
    if (!VALUE_AFTER_HAPPENED.test(text)) return null;
    const at = VALUE_AFTER_HAPPENED.lastIndex < wordsEnd ? VALUE_AFTER_HAPPENED.lastIndex : Math.max(VALUE_AFTER_HAPPENED.lastIndex, keyEnd);
    return at < keyEnd ? valueAtWord(text, at, keyEnd) : { at, lineEnd: lineEndOf(text, at) };
  };
  const happenedAt = (at) => {
    HAPPENED_AT.lastIndex = at;
    return HAPPENED_AT.test(text) ? afterHappened(HAPPENED_AT.lastIndex) : null;
  };
  for (let i = 0; i < words.length; i += 1) {
    const k = normaliseKey(words[i][0]);
    const secret = isSecretWord(words, i);
    if (!secret && !(holdsName(k) && !NOT_KEYS.has(singular(k)))) continue;
    if (i === words.length - 1) return read(secret ? SECRET_AFTER_KEY : NAME_AFTER_KEY, keyEnd) ?? happenedAt(keyEnd);
    const next = words[i + 1][0];
    const value = happenedAt(writtenAt + words[i + 1].index);
    if (value) return value;
    // A number a separator follows is the key's index ("password 2: ..."), not its value
    const startsValue = /^["'(]/.test(next) || (secret ? !/^#?\d+$/.test(next) && SECRET_WORD.test(next) : /^[A-Z]/.test(next));
    if (startsValue) return valueAtWord(text, writtenAt + words[i + 1].index, keyEnd);
  }
  return null;
}
// A number that ends a key's words before its separator is the key's index only after a name ("Guest
// name 2:"; "Name #2:" is one after any key): after a secret's, a code's or a number's it is the
// value ("pin 1234: wrong", "PIN for card 4242: 1234"); a number alone is no key's
function numberInKey(text, words, { writtenAt, keyEnd }) {
  const last = words.at(-1);
  if (words.length < 2 || !/^\d{1,4}$/.test(last[0]) || holdsName(normaliseKey(words.at(-2)[0]))) return null;
  return valueAtWord(text, writtenAt + last.index, keyEnd);
}
// A value that starts at `at`, among the key's words (`inKey`), whose line is read from the key's end
const valueAtWord = (text, at, keyEnd) => ({ at, from: keyEnd, lineEnd: lineEndOf(text, keyEnd), inKey: true });
// Whether the key's word `i` is a secret's: by itself, or as a "key" or a "code" after another word
// ("API key", "access key", "invite code"); a key that only looks like one ("primary key") is not
// sensitive
function isSecretWord(words, i) {
  const k = normaliseKey(words[i][0]);
  return holdsSecret(k) || (i > 0 && CODE_OR_KEY.test(singular(k)));
}
const lineEndOf = (text, at) => {
  TO_LINE_END.lastIndex = at;
  return TO_LINE_END.exec(text) ? TO_LINE_END.lastIndex : at;
};

// The path a key after a dot is in ("card." of "card.number", "cards[0]." of "cards[0].number"): its
// parts are keys of it too. Read back a fixed way at most, so each key reads a fixed amount.
const PATH_LENGTH = 128;
function parentPath(text, keyAt) {
  if (text[keyAt - 1] !== ".") return "";
  let from = keyAt - 1;
  while (from > 0 && keyAt - from < PATH_LENGTH && /[\w.[\]-]/.test(text[from - 1])) from -= 1;
  return text.slice(from, keyAt);
}

// A shape's marker a key reads past before a parting word or a separator ("password for [email] is",
// "Mail to <[email]>: ...", "user[[private key]] | ..."): a key of the key's, as the marker is one
// alone ("[email] is ...")
const MARKER_BEFORE_SEPARATOR = new RegExp(
  String.raw`${MARKER_IN_QUOTES}(?=[ \t]+${PARTING_WORD}|${AFTER_MARKER})`);

// A shape's marker is a key of its own, whatever shape it marks: before a sign ("[date]: ..."), and
// in brackets or quotes, spaced or not, before a parting word too ("<[date]> is ...", "( [date] ) is
// ...", "'[stripe id]': ..."), so a value after a shape goes ("<1990-05-14>: hunter2"); one alone
// before a parting word is no key ("[date] was retried") but after a key's word, one only as the whole
// of a key too ("Mail to [date] is ..."), nor one with a "#" or a sign URL-encoded twice on a next line
// ("[Filtered]\n#3", as such a line starts a line of its own), but one with any other sign there is
// ("[date]\n= hunter2")
const MARKER_NAMES = new Set(Object.values(MARKERS));
const HASH_ON_NEXT_LINE = new RegExp(String.raw`[\r\n][ \t\r\n]*(?:${HASH_OR_TWICE_ENCODED})`);
const HAS_PARTING_WORD = new RegExp(PARTING_WORD);
// A bracket or quote a marker is opened in, spaced from it as MARKER_IN_QUOTES reads it, or a brace
// ("{1990-05-14 is ..."), read back that far at most
const OPENED_BEFORE = new RegExp(String.raw`(?:${MARKER_OPENER}|\{)${MARKER_SPACING}$`);
const OPENED_LENGTH = 1 + MARKER_SPACING_LENGTH;
// The word before a marker, from its first letter ("from" of "2from"), read back a fixed way at most
const WORD_BEFORE = /([A-Za-z][\w-]*)[ \t]+$/;
const WORD_BEFORE_LENGTH = 64;
function isMarkerKey(text, keyAt, match, keyInBrackets) {
  const marker = `[${keyInBrackets}]`;
  if (!MARKER_NAMES.has(marker) || !match.startsWith(marker) || HASH_ON_NEXT_LINE.test(match.slice(marker.length))) return false;
  if (OPENED_BEFORE.test(text.slice(Math.max(0, keyAt - OPENED_LENGTH), keyAt)) || !HAS_PARTING_WORD.test(match.slice(marker.length))) return true;
  const wordBefore = text.slice(Math.max(0, keyAt - WORD_BEFORE_LENGTH), keyAt).match(WORD_BEFORE)?.[1];
  return wordBefore !== undefined && isSensitiveKey(wordBefore);
}

// Emails, tokens, phone numbers and IBANs go by their shape first, so a key's value is read with
// them gone, and a text scrubbed once is scrubbed whole ("user[]jane@ex.com=x" is "user[][email]=").
function scrubText(original) {
  let text = original;
  for (const { pattern, replacement } of TEXT_PATTERNS) text = text.replace(pattern, replacement);
  // Each sensitive key's value is read once
  let out = "";
  let kept = 0;
  KEY_IN_TEXT.lastIndex = 0;
  for (let key = KEY_IN_TEXT.exec(text); key; key = KEY_IN_TEXT.exec(text)) {
    const [match, , quotedKey, quotedIndex, keyInBrackets, bareKey, bareIndex, openingQuote, noSeparator] = key;
    const markerRead = MARKER_BEFORE_SEPARATOR.exec(match);
    const marker = markerRead?.[0] ?? "";
    const written = keysWritten(quotedKey ?? keyInBrackets ?? bareKey, `${parentPath(text, key.index)}${quotedIndex ?? bareIndex ?? ""}${marker}`);
    // A key in brackets is one only with a separator or a number after it, so a marker ("[token] ...")
    // isn't one
    const keyEnd = key.index + match.length + (openingQuote?.length ?? 0);
    const keyed = keyInBrackets === undefined || noSeparator === undefined || startsNumber(text, keyEnd);
    const markerKey = keyInBrackets !== undefined && noSeparator === undefined && isMarkerKey(text, key.index, match, keyInBrackets);
    const span = keyed && (markerKey || isSensitiveWritten(written)) && valueSpan(text, written, {
      noSeparator: noSeparator !== undefined,
      writtenAt: key.index + match.indexOf(written.whole),
      keyEnd,
    });
    const end = span && valueEnd(text, span.from ?? span.at, span.lineEnd, {
      quote: openingQuote ? openingQuote.replace(/^\\/, "") : undefined,
      address: written.keys.some((k) => normaliseKey(k).includes("address")),
    });
    if (!span || end === span.at) {
      // A key that read past a shape's marker, and has no value, leaves the marker to be read as a key
      // of its own ("Stripe [stripe key]: ...", "Mail to '[stripe key]': ..."). A key with no separator
      // and a word after it may have run on into words that start another key: try from its next
      // word. One with a number after it is not sensitive ("status code 500").
      if (markerRead?.index > 0) KEY_IN_TEXT.lastIndex = key.index + markerRead.index;
      else if (noSeparator !== undefined && !startsNumber(text, key.index + match.length)) KEY_IN_TEXT.lastIndex = key.index + 1;
      continue;
    }
    const valueAt = span.at;
    // A quoted value that ends in its quote keeps the closing quote ('password: "[Filtered]"'), an
    // empty one too ('password: ""'); no quote ends in its own start, so it is never the opening one.
    // A value that starts among the key's words takes the opening quote with it, and so the closing
    // one too ('api key refresh: "x"' is "api key [Filtered]")
    const closing = openingQuote && valueAt >= keyEnd && text.startsWith(openingQuote, end - openingQuote.length) ? openingQuote : "";
    out += text.slice(kept, valueAt) + FILTERED + closing;
    kept = end;
    KEY_IN_TEXT.lastIndex = kept;
  }
  return out + text.slice(kept);
}

// `text` without the start of a marker it ends in ("...[pho"), where a cut split one
function withoutSplitMarker(text) {
  for (const marker of Object.values(MARKERS)) {
    for (let length = marker.length - 1; length > 0; length -= 1) {
      if (text.endsWith(marker.slice(0, length))) return text.slice(0, -length);
    }
  }
  return text;
}

// Room left under VALUE_LENGTH for the markers a text cut short can gain when it is scrubbed again
const CUT_MARGIN = 64;
/**
 * A string scrubbed, and cut to VALUE_LENGTH once scrubbed, ending in CUT: a shape or value split
 * by the cut would no longer be one the scrubber knows. What is kept is scrubbed again, and keeps
 * none of a marker the cut splits ("[pho"), so a cut text scrubs to itself: one ending in CUT is
 * scrubbed without it, and keeps it. A string longer than the SDK keeps an error's message (one it cut, or one it
 * doesn't cut, as an error's detail) is read only that far, and cut, however short it scrubs to.
 * A string the scrubber fails on is filtered whole, and the rest of the event is kept; it is counted
 * (failedStrings), so scrubEvent can say so in the log.
 */
let failedStrings = 0;
function scrubString(text, length = VALUE_LENGTH) {
  try {
    const wasCut = text.endsWith(CUT);
    const body = wasCut ? text.slice(0, -CUT.length) : text;
    const tooLong = body.length > SDK_VALUE_LENGTH;
    const scrubbed = tooLong ? scrubbedBeforeSplit(body.slice(0, SDK_VALUE_LENGTH)) : scrubText(body);
    if (scrubbed.length <= length && !tooLong) return wasCut ? scrubbed + CUT : scrubbed;
    return scrubText(withoutSplitMarker(scrubbed.slice(0, length - CUT_MARGIN))) + CUT;
  } catch {
    failedStrings += 1;
    return FILTERED;
  }
}

/**
 * What a log line prints of a text that can quote a player's input (an error's message), scrubbed.
 * A text longer than VALUE_LENGTH (a message quoting a request body of megabytes) is read only that
 * far, and cut, as scrubString cuts one. A text the scrubber fails on is printed filtered, as
 * scrubString sends it.
 */
function scrubLogText(text) {
  try {
    if (text.length <= VALUE_LENGTH) return scrubText(text);
    return scrubbedBeforeSplit(text.slice(0, VALUE_LENGTH)) + CUT;
  } catch {
    return FILTERED;
  }
}

/**
 * What a log line prints of an error: its name, its code if it has one and its message, scrubbed
 * (scrubLogText), then with `frames` its stack's frames. Never fields such as a Prisma error's meta
 * or an error's cause: their free text (a guess, a name) is no shape the scrubber knows.
 */
function errorLogText(err, { frames = false } = {}) {
  const message = String(err?.message ?? err);
  const code = err?.code === undefined ? "" : ` (${err.code})`;
  const head = scrubLogText(`${err?.name ?? "Error"}${code}: ${message}`);
  if (!frames) return head;
  const stackFrames = String(err?.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).join("\n");
  return stackFrames ? `${head}\n${scrubLogText(stackFrames)}` : head;
}

// Longer than any shape the scrubber reads
const SPLIT_MARGIN = 4096;
/**
 * A text cut where reading it stops, scrubbed up to where it may hold part of a shape or value the
 * cut split: that part scrubs another way with the text cut shorter, so only what scrubs the same
 * both ways is kept.
 */
function scrubbedBeforeSplit(text) {
  const whole = scrubText(text);
  const shorter = scrubText(text.slice(0, text.length - SPLIT_MARGIN));
  let same = 0;
  while (same < shorter.length && whole[same] === shorter[same]) same += 1;
  return whole.slice(0, same);
}

// An object key that is itself an email address or a phone number becomes its marker, and a number
// in the shape of a card's or a phone's goes under any key
const KEY_SHAPES = TEXT_PATTERNS.filter(({ shape }) => shape === "email" || shape === "phone");
const NUMBER_SHAPES = TEXT_PATTERNS.filter(({ shape }) => shape === "phone" || shape === "card");
// A phone number, read where it starts (phoneAcross)
const PHONE_AT = new RegExp(TEXT_PATTERNS.find(({ shape }) => shape === "phone").pattern.source, "y");
const shaped = (text, shapes) => shapes.reduce((scrubbed, { pattern, replacement }) => scrubbed.replace(pattern, replacement), text);
function scrubNumber(number) {
  if (!Number.isSafeInteger(number)) return number;
  const scrubbed = shaped(String(number), NUMBER_SHAPES);
  return scrubbed === String(number) ? number : scrubbed;
}

/**
 * `names`: whether a key that holds "name" is sensitive; `kept`: the keys of this object whose values
 * are kept as they are, Sentry's own. Only this object's: the same names deeper in are scrubbed as any
 * key is.
 */
function scrubValue(value, { names = true, kept = () => false } = {}) {
  const rules = { names };
  if (typeof value === "string") return scrubString(value);
  if (typeof value === "number") return scrubNumber(value);
  if (Array.isArray(value)) return value.map((inner) => scrubValue(inner, rules));
  if (value && typeof value === "object") {
    const used = new Set();
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => {
      if (kept(key, inner)) return [key, inner];
      // A key that is an address or a phone number is sensitive as its marker is
      const shapedKey = shaped(key, KEY_SHAPES);
      return [unused(shapedKey, used), isSensitiveKey(shapedKey, { names }) ? FILTERED : scrubValue(inner, rules)];
    }));
  }
  return value;
}

// `key`, or, when another key is already it (two addresses that are each "[email]"), it numbered:
// "[email]#2". Marked as used.
function unused(key, used) {
  let free = key;
  for (let n = 2; used.has(free); n += 1) free = `${key}#${n}`;
  used.add(free);
  return free;
}

// What Sentry records itself, kept as it is: IDs, so an event and its trace can be found, and the
// packages, SDK and host it came from
const SENTRY_OWN_FIELDS = ["event_id", "modules", "sdk", "release", "environment", "server_name"];
// Under contexts, where Sentry also records the runtime's and OS's names: a trace's IDs, and the
// numbers and versions of the host's device, OS, runtime and app (its memory, a kernel's version)
const TRACE_IDS = ["trace_id", "span_id", "parent_span_id"];
const HOST_CONTEXTS = ["device", "os", "runtime", "app"];
const VERSION_KEYS = ["version", "kernel_version", "build"];
// A version of three numbers alone ("6.18.44"), which the scrubber would read as a date; any other is
// scrubbed, as it keeps a version with more to it ("v22.23.5", "6.8.0-1015-gcp")
const VERSION = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/;
const isVersion = (value) => typeof value === "string" && VERSION.test(value);
const keptInContexts = (context) => (key, value) =>
  (context === "trace" && TRACE_IDS.includes(key)) ||
  (HOST_CONTEXTS.includes(context) && !isSensitiveKey(key, { names: false }) &&
    (typeof value === "number" || (VERSION_KEYS.includes(key) && isVersion(value))));
function scrubContexts(contexts) {
  return Object.fromEntries(Object.entries(contexts).map(([context, value]) =>
    [context, scrubValue(value, { names: false, kept: keptInContexts(context) })]));
}

const withoutQuery = (url) => (typeof url === "string" ? url.split(/[?#]/)[0] : url);

/**
 * Remove players' personal data from an event before it is sent. Keeps the user ID, the error,
 * its stack and the request's method, path and harmless headers.
 */
function scrubEvent(event) {
  // The player's ID, as it is
  if (event.user) event.user = { id: event.user.id };

  if (event.request) {
    const { method, url, headers } = event.request;
    event.request = {
      method,
      url: withoutQuery(url),
      headers: headers && Object.fromEntries(Object.entries(headers)
        .filter(([name]) => KEPT_REQUEST_HEADERS.includes(name.toLowerCase()))),
    };
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs
      .filter((crumb) => crumb.category !== "console")
      .map((crumb) => (crumb.data?.url ? { ...crumb, data: { ...crumb.data, url: withoutQuery(crumb.data.url) } } : crumb));
  }

  failedStrings = 0;
  // The player's ID is kept as it is, and contexts are scrubbed as Sentry records them
  const scrubbed = scrubValue(event, { kept: (part) => ["user", "contexts", ...SENTRY_OWN_FIELDS].includes(part) });
  if (event.contexts) scrubbed.contexts = scrubContexts(event.contexts);
  // A scrubber that fails is a fault of its own, seen once for the event, with none of the text
  if (failedStrings > 0) {
    console.warn(`[Sentry] scrubbing failed on ${failedStrings} of an event's strings, sent as ${FILTERED}`);
  }
  return scrubbed;
}

// How long the SDK lets a breadcrumb's message be: it cuts it there, and adds "...", as the breadcrumb
// is added, after beforeBreadcrumb and long before beforeSend
const BREADCRUMB_MESSAGE_LENGTH = 2048;
/**
 * A breadcrumb with its message scrubbed as it is added, and cut short of where the SDK cuts it, with
 * room for CUT (scrubString), so the SDK's cut splits no shape; the event it goes with is scrubbed
 * whole after. A console breadcrumb, which scrubEvent drops, is dropped here, unread (null).
 */
function scrubBreadcrumb(crumb) {
  if (crumb.category === "console") return null;
  if (typeof crumb.message !== "string") return crumb;
  return { ...crumb, message: scrubString(crumb.message, BREADCRUMB_MESSAGE_LENGTH - CUT.length) };
}

// ─── Reporting ───

/**
 * Report a fault: an error the API answers with a 5xx. Expected client errors (4xx) are skipped.
 * The player is named by ID only. Tagged with `tags`, and with the error's own `reportTags`, set
 * where it was raised for a caller that can't tell what failed (the error handler). A no-op while
 * the SDK isn't started.
 */
function reportError(err, { userId, tags } = {}) {
  if (errorStatus(err) < 500) return;
  const allTags = err.reportTags || tags ? { ...err.reportTags, ...tags } : undefined;
  const extra = err.reportDetail === undefined ? undefined : { detail: err.reportDetail };
  Sentry.captureException(err, { user: userId ? { id: userId } : undefined, tags: allTags, extra });
}

/**
 * `err`, with `detail` for its report alone (extra.detail, scrubbed as all of an event is): what a
 * provider answered, which can echo a player's fields, for an error whose message the player is
 * told. The detail isn't one of the error's own enumerable properties, so a log of the error
 * leaves it out.
 */
function withReportDetail(err, detail) {
  return Object.defineProperty(err, "reportDetail", { value: detail, enumerable: false });
}

// ─── Cron monitors ───

// node-cron runs on the process clock, so the monitor's schedule is read in the same zone
const processTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Run one scheduled job under its Sentry cron monitor `slug`: checks in "in_progress",
 * then "ok", or "error" if `run` rejects (the rejection is passed on). The schedule
 * creates or updates the monitor, so Sentry alerts on a run that is missed or late.
 * Without the SDK, it just runs the job.
 */
function monitorCronJob(slug, schedule, run) {
  return Sentry.withMonitor(slug, run, {
    schedule: { type: "crontab", value: schedule },
    timezone: processTimeZone(),
  });
}

// ─── Process ───

/**
 * Warn when SENTRY_DSN is set but the SDK isn't running: the API was started without
 * the `--import ./src/instrument.js` preload, so nothing would be reported.
 */
function warnIfMonitoringNotStarted(env = process.env) {
  if (sentryOptions(env) && !Sentry.isInitialized()) {
    console.warn("[Sentry] SENTRY_DSN is set, but error monitoring isn't running: start the API with " +
      "`node --import ./src/instrument.js src/server.js` (the Dockerfile's CMD, `npm start`).");
  }
}

/** Send what is still queued before the process exits. Resolves within `timeoutMs`. */
const flushReports = (timeoutMs = 2000) => Sentry.close(timeoutMs);

module.exports = { sentryOptions, scrubEvent, scrubLogText, errorLogText, reportError, withReportDetail, monitorCronJob, warnIfMonitoringNotStarted, flushReports };
