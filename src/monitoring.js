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
const SENSITIVE_WORDS = [
  // People's names, dates of birth, addresses, phone numbers and emails
  "firstname", "lastname", "fullname", "displayname", "username", "surname", "givenname", "familyname", "customername",
  "dob", "birth", "address", ...PHONE_WORDS, "contactnumber", "cellno", "cellnumber", "email",
  // Card and bank account numbers and PINs
  ...NUMBERED_WORDS, "routingnumber", "sortcode",
  // Passwords, secrets, credentials; cookies and signatures, which hold more than one word
  // ("t=1764400000,v1=5257a8")
  "password", "passwd", "passcode", "pwd", "secret", "authorization", "cookie", "signature",
  // Provider payloads: Onfido applicants, documents and reports; Stripe customers
  "applicant", "document", "report", "breakdown", "properties", "idnumbers", "payload", "customerdetails",
  "billingdetails", "shipping", "paymentmethoddetails",
  // Tokens, API keys and one-time codes (smsOtp, otp_code)
  "token", "apikey", "otp",
];
// People's names: any key that holds "name" (nicknames, guestPlayerNames, adminName, hostName),
// unless it is one of the names of things in NOT_KEYS (a frame's "filename", a model's "modelName").
// Not applied under object keys where Sentry itself records names (contexts, sdk, modules), which are
// runtime, OS and package names. Other names of things go too (a "pathname", a "className").
const NAME_WORDS = ["name"];
// Words too short to be read inside a longer key, as a whole key; "cell" is a phone word too
const WHOLE_PHONE_KEYS = ["cell"];
const WHOLE_KEYS = [...WHOLE_PHONE_KEYS, "raw"];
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
const singular = (k) => k.replace(/(?:s|\d+)$/, "");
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
const isSensitiveKey = (key, { names = true, held = true, end = true } = {}) => {
  const k = normaliseKey(key);
  if (NOT_KEYS.has(k) || NOT_KEYS.has(singular(k))) return false;
  return (held && (holdsSensitive(k) || (names && holdsName(k)))) || (end && CODE_OR_KEY.test(singular(k)));
};

// A shape can start straight after a digit, where another shape (a phone number) can end, so a shape
// gone leaves no shape after it whole for a second scrub to find ("0412345678eyJ...", "...678+61 ...")
const TEXT_PATTERNS = [
  // The lookbehind starts a match only where an address can start, so a long run of word
  // characters is read once, not once from every position in it. It reads the text as it was,
  // so an address joined on to the one before ("jane@ex.com+bob@ex.org") can't start a match of
  // its own: the match goes on to the end of the run instead, up to its last ".tld". That tail
  // can't fail, so it reads the run once.
  [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+(?:@|%40)[A-Z0-9.-]+\.[A-Z]{2,}(?:[A-Z0-9._%+@-]*\.[A-Z]{2,})?/gi, "[email]"],
  // JWTs: our access tokens, Onfido SDK tokens. The first part stops before a "eyJ" after a "-" or a
  // digit, where the next token can start, so no part is read again from each start inside it.
  [/(?<![A-Za-z_])eyJ(?:[A-Za-z_]|(?:\d|-)(?!eyJ))+\.[\w-]+\.[\w-]+/g, "[token]"],
  [/(?<![A-Za-z])(?:sk|rk|pk)_(?:live|test)_\w+/g, "[stripe key]"],
  [/(?<![A-Za-z])whsec_\w+/g, "[stripe key]"],
  // IBANs: two capitals, two digits, then 11 to 30 capitals or digits
  [/(?<![A-Za-z])[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, "[iban]"],
  // Phone numbers: a "+" or "0" and then 8 to 12 digits, with single spaces or dashes between them,
  // or an area code in brackets ("(02) 9876 5432"), wherever they are written ("phone0412345678").
  // A "0" not inside a run of digits, so each digit starts a number at most once.
  [/(?:(?<!\+)\+|(?<![\d+])0|\(0\d{1,3}\)[ -]?)(?:[ -]?\d){8,12}(?!\d)/g, "[phone]"],
];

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
// A word that parts a key from its value ("pin was 1234", "phone is 0412") is not a key's word, nor
// is a word that starts like an IBAN ("DE89"), a value
const PARTING_WORD = String.raw`(?:[Ii]s|[Ww]as|[Oo]n)(?![\w-])`;
const NEXT_WORD = String.raw`[ \t]+(?:(?![A-Za-z]{2}\d{2}|${PARTING_WORD})[A-Za-z_][\w-]*|\([\w -]{1,32}\))`;
// A quoted key ends at its closing quote, so a parting word in it is one of its words ("Error on password")
const NEXT_QUOTED_WORD = String.raw`[ \t]+(?:(?![A-Za-z]{2}\d{2})[A-Za-z_][\w-]*|\([\w -]{1,32}\))`;
// ":", "=" (URL-encoded too: "name%3DJane"), "=>", "->", or a parting word and any ":" or "=" after
// it ("is: ...")
const SEPARATOR = String.raw`(?:\s*(?:=>|->|[:=]|%3[AaDd])|[ \t]+${PARTING_WORD}(?:[ \t]*[:=])?)`;
// An index or a key in brackets after a key, as a query string or a flattened object writes it
// ("guestPlayerNames[]=", "names.1:", "name[first]=", "user[phone]="). A key can start after a
// dot ("card.number", "user.2fa_secret"), the path before it read with it (parentPath), but not at
// an index's digits alone, so a long run of indexes is read once.
// What brackets hold can be spaced or quoted ("names[ 1 ]", "user['first name']"), and brackets can
// be URL-encoded ("guestPlayerNames%5B0%5D"), what they hold too, but for another bracket
const IN_BRACKETS = String.raw`\[[^\][\r\n]{0,64}\]|%5[Bb](?:[^\r\n%[\]]|%2[\dA-Fa-f]){0,64}%5[Dd]`;
const INDEX = String.raw`(?:${IN_BRACKETS}|\.\d+)*`;
// In quotes, a dotted path is one key ('"card.number"')
const QUOTED_INDEX = String.raw`(?:${IN_BRACKETS}|\.[\w-]+)*`;
// How a number after a key with no separator starts (numberAfter), or a phone number or IBAN
// already gone by its shape
const NUMBER_STARTS = String.raw`[+(]?\d|[A-Za-z]{2}\d{2}|\[(?:phone|iban)\]`;
// A quote: ", ' or `, or one escaped with a backslash, as JSON inside a string writes it
const QUOTE = String.raw`\\?["'\`]`;
// The value's opening quote is not read with the key, so a quoted key straight after a key that
// isn't sensitive ('Unknown arg: "name": ...') is read from its own quote
const KEY_IN_TEXT = new RegExp(
  String.raw`(?:(${QUOTE})-*(${KEY_WORD}(?:${NEXT_QUOTED_WORD})*)(${QUOTED_INDEX})\1|\[-*(${KEY_WORD}(?:${NEXT_WORD}){0,4})\]|` +
  String.raw`(?:(?<=%[\dA-Fa-f]{2})|(?<![\w%-]))(?!(?<=\.)\d+(?!\w))-*(${KEY_WORD}(?:${NEXT_WORD}){0,4})(${INDEX}))` +
  String.raw`(?:${SEPARATOR}[^\S\r\n]*(?=(${QUOTE}|))|(\.?[ \t]+)(?=${NUMBER_STARTS}))`, "g");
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
  return { keys: [...new Set([keyWords.join(""), ...words, ...lastParts, ...inBrackets])], lastTwoWords: words.slice(-2).join("") };
}

// Where a value written in text ends can't be told from the text (a name can hold brackets, commas
// and quotes, a list can hold more than its first value), so a sensitive key's value is filtered to
// the end of its line.
const TO_LINE_END = /[^\r\n]+/y;
// A value runs on to the lines after it. An empty value is the next line that has text, whatever it
// holds ("password:\nhunter2"). After a line that ends in a comma or opens a bracket (a list or an
// object written over lines), the next line goes with it. After any other, the next lines that
// start with a space, a tab or a "-" go, as a list's, an address's or a YAML block's do. Blank lines
// are passed over, after an open list too ("Jane,\n\nBob"), and go only with a line after them. Each
// line is read once.
const NEXT_LINE = /(?:\r\n?|\n)([^\r\n]*)/y;
const opensNext = (line) => /[,[{(]$/.test(line.trimEnd());
function valueEnd(text, valueAt, lineEnd) {
  let empty = text.slice(valueAt, lineEnd).trim() === "";
  let open = opensNext(text.slice(valueAt, lineEnd));
  let end = lineEnd;
  let at = lineEnd;
  for (;;) {
    NEXT_LINE.lastIndex = at;
    const next = NEXT_LINE.exec(text);
    if (!next) return end;
    at = NEXT_LINE.lastIndex;
    if (next[1].trim() === "") continue;
    if (!(empty || open || /^[ \t-]/.test(next[1]))) return end;
    end = at;
    empty = false;
    open = opensNext(next[1]);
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
const NUMBER_END = endsInOneOf(NUMBERED_WORDS);
const PHONE_NUMBER_AFTER_KEY = /(?:\[phone\]|\+\d|\(?0|\d(?:[ -]?\d){5})[^\r\n]*/y;
const NUMBER_AFTER_KEY = new RegExp(String.raw`(?:${NUMBER_STARTS})[^\r\n]*`, "y");
function numberAfter(lastTwoWords) {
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
  String.raw`(?<rest>(?:${NUMBER_STARTS})[\w-]*(?:${NEXT_WORD}){0,3}${INDEX}${SEPARATOR}[^\S\r\n]*(?:${QUOTE})?)[^\r\n]*`, "y");

// How the value after a written key is read, or null when the key isn't sensitive: to the end of
// its line, or with no separator, as a number after the key, or past the rest of the key
function valueReader({ keys, lastTwoWords }, { noSeparator }) {
  const sensitive = keys.some((key) => isSensitiveKey(key, { end: false })) || isSensitiveKey(lastTwoWords, { held: false });
  if (!sensitive) return null;
  return noSeparator ? numberAfter(lastTwoWords) ?? KEY_GOES_ON : TO_LINE_END;
}

// The path a key after a dot is in ("card." of "card.number", "cards[0]." of "cards[0].number"): its
// parts are keys of it too. Read back a fixed way at most, so each key reads a fixed amount.
const PATH_LENGTH = 128;
function parentPath(text, keyAt) {
  if (text[keyAt - 1] !== ".") return "";
  let from = keyAt - 1;
  while (from > 0 && keyAt - from < PATH_LENGTH && /[\w.[\]-]/.test(text[from - 1])) from -= 1;
  return text.slice(from, keyAt);
}

// Emails, tokens, phone numbers and IBANs go by their shape first, so a key's value is read with
// them gone, and a text scrubbed once is scrubbed whole ("user[]jane@ex.com=x" is "user[][email]=").
function scrubText(original) {
  let text = original;
  for (const [pattern, replacement] of TEXT_PATTERNS) text = text.replace(pattern, replacement);
  // Each sensitive key's value is read once
  let out = "";
  let kept = 0;
  KEY_IN_TEXT.lastIndex = 0;
  for (let key = KEY_IN_TEXT.exec(text); key; key = KEY_IN_TEXT.exec(text)) {
    const [match, , quotedKey, quotedIndex, keyInBrackets, bareKey, bareIndex, openingQuote, noSeparator] = key;
    const written = quotedKey ?? keyInBrackets ?? bareKey;
    const reader = valueReader(keysWritten(written, `${parentPath(text, key.index)}${quotedIndex ?? bareIndex ?? ""}`), {
      noSeparator: noSeparator !== undefined,
    });
    if (!reader) continue;
    const keyEnd = key.index + match.length + (openingQuote?.length ?? 0);
    reader.lastIndex = keyEnd;
    const value = reader.exec(text);
    const valueAt = keyEnd + (value?.groups?.rest.length ?? 0);
    const end = valueEnd(text, valueAt, keyEnd + (value?.[0].length ?? 0));
    if (end === valueAt) continue;
    out += text.slice(kept, valueAt) + FILTERED;
    kept = end;
    KEY_IN_TEXT.lastIndex = kept;
  }
  return out + text.slice(kept);
}

// Room left under VALUE_LENGTH for the markers a text cut short can gain when it is scrubbed again
const CUT_MARGIN = 64;
/**
 * A string scrubbed, and cut to VALUE_LENGTH once scrubbed, ending in CUT: a shape or value split
 * by the cut would no longer be one the scrubber knows. What is kept is scrubbed again (a marker the
 * cut splits is whole again), so a cut text scrubs to itself: one ending in CUT is scrubbed without
 * it, and keeps it.
 */
function scrubString(text) {
  const wasCut = text.endsWith(CUT);
  const body = wasCut ? text.slice(0, -CUT.length) : text;
  const sdkCut = body.length === SDK_VALUE_LENGTH + SDK_CUT.length && body.endsWith(SDK_CUT);
  const scrubbed = sdkCut ? scrubbedBeforeSplit(body.slice(0, SDK_VALUE_LENGTH)) : scrubText(body);
  if (scrubbed.length <= VALUE_LENGTH && !sdkCut) return wasCut ? scrubbed + CUT : scrubbed;
  return scrubText(scrubbed.slice(0, VALUE_LENGTH - CUT_MARGIN)) + CUT;
}

// What the SDK ends a string it cut with
const SDK_CUT = "...";
// Longer than any shape the scrubber reads
const SPLIT_MARGIN = 4096;
/**
 * A text the SDK cut, scrubbed up to where it may hold part of a shape or value the cut split: that
 * part scrubs another way with the text cut shorter, so only what scrubs the same both ways is kept.
 */
function scrubbedBeforeSplit(text) {
  const whole = scrubText(text);
  const shorter = scrubText(text.slice(0, text.length - SPLIT_MARGIN));
  let same = 0;
  while (same < shorter.length && whole[same] === shorter[same]) same += 1;
  return whole.slice(0, same);
}

function scrubValue(value, keyRules) {
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map((inner) => scrubValue(inner, keyRules));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) =>
      [key, isSensitiveKey(key, keyRules) ? FILTERED : scrubValue(inner, keyRules)]));
  }
  return value;
}

// Where Sentry records its own names (runtime, OS, SDK and package names)
const SENTRY_OWN_PARTS = ["contexts", "sdk", "modules"];

const withoutQuery = (url) => (typeof url === "string" ? url.split(/[?#]/)[0] : url);

/**
 * Remove players' personal data from an event before it is sent. Keeps the user ID, the error,
 * its stack and the request's method, path and harmless headers.
 */
function scrubEvent(event) {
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

  const scrubbed = scrubValue(
    Object.fromEntries(Object.entries(event).filter(([part]) => !SENTRY_OWN_PARTS.includes(part))),
  );
  for (const part of SENTRY_OWN_PARTS) {
    if (part in event) scrubbed[part] = scrubValue(event[part], { names: false });
  }
  return scrubbed;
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

module.exports = { sentryOptions, scrubEvent, reportError, withReportDetail, monitorCronJob, warnIfMonitoringNotStarted, flushReports };
