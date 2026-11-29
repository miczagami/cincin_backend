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
    // Error text can carry a player's input at any length; the SDK cuts it short before beforeSend
    maxValueLength: 8192,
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
];
// A token, an API key or a one-time code (smsOtp, otp_code): written in text, its value is one word
const TOKEN_WORDS = ["token", "apikey", "otp"];
// People's names: name, nicknames, guestPlayerNames, playerName, guestName, hostName. Not applied
// under object keys where Sentry itself records names (contexts, sdk, modules), which are runtime,
// OS and package names. A key of one name says whose it is, so a frame's "filename" and a model's
// "modelName" stay.
const NAME_WORDS = ["names", "nickname", "playername", "guestname", "membername", "hostname", "accountname"];
// Words too short to be read inside a longer key, as a whole key; "cell" is a phone word too
const WHOLE_PHONE_KEYS = ["cell"];
const WHOLE_KEYS = [...WHOLE_PHONE_KEYS, "raw"];
const WHOLE_NAME_KEYS = ["name"];
// Codes and keys: a key that ends in "code" or "key" (a securityCode, a "Private key"), plural or
// numbered, holds a secret
const CODE_OR_KEY = /(?:code|key)$/;
// Keys that only look like a sensitive one, plural or numbered
const NOT_KEYS = new Set([
  "bottlenames", "filenames", "modelnames", "eventnames", "namespace", "mobileapp", "mobileos", "phonemodel",
  "telemetry", "spin", "spinner", "pinot", "accounttype", "hotpot",
  "errorcode", "statuscode", "httpcode", "gamecode", "countrycode", "keycode", "primarykey", "foreignkey", "sortkey", "cachekey",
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
// The kinds of sensitive key, in the order a key is tried: a token's value is one word in text, any
// other's runs to the end of its line. A name key only where names are filtered.
// A code or key that is also a token's (an otp_code, an apiKey) is a token's.
const KEY_KINDS = [
  { matches: holdsOneOf(SENSITIVE_WORDS, WHOLE_KEYS), matchesName: holdsOneOf(NAME_WORDS, WHOLE_NAME_KEYS), oneWord: false },
  { matches: holdsOneOf(TOKEN_WORDS, []), oneWord: true },
  { matchesEnd: (k) => CODE_OR_KEY.test(singular(k)), oneWord: false },
];
/**
 * The kind of a sensitive key, or undefined for any other key. Read by the words it holds (`held`)
 * and by how it ends (`end`), as a whole key is.
 */
const kindOf = (key, { names = true, held = true, end = true } = {}) => {
  const k = normaliseKey(key);
  if (NOT_KEYS.has(k) || NOT_KEYS.has(singular(k))) return undefined;
  return KEY_KINDS.find((kind) => (held && (kind.matches?.(k) || (names && kind.matchesName?.(k)))) ||
    (end && kind.matchesEnd?.(k)));
};
const isSensitiveKey = (key, keyRules) => kindOf(key, keyRules) !== undefined;

const TEXT_PATTERNS = [
  // The lookbehind starts a match only where an address can start, so a long run of word
  // characters is read once, not once from every position in it. It reads the text as it was,
  // so an address joined on to the one before ("jane@ex.com+bob@ex.org") can't start a match of
  // its own: the match goes on to the end of the run instead, up to its last ".tld". That tail
  // can't fail, so it reads the run once.
  [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+(?:@|%40)[A-Z0-9.-]+\.[A-Z]{2,}(?:[A-Z0-9._%+@-]*\.[A-Z]{2,})?/gi, "[email]"],
  // JWTs: our access tokens, Onfido SDK tokens. The first part stops before a "-eyJ", where the
  // next token can start, so no part is read again from each start inside it.
  [/\beyJ(?:\w|-(?!eyJ))+\.[\w-]+\.[\w-]+/g, "[token]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_\w+/g, "[stripe key]"],
  [/\bwhsec_\w+/g, "[stripe key]"],
];

// What scrubbing leaves in place of a value
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARKER = `(?:${[FILTERED, ...TEXT_PATTERNS.map(([, replacement]) => replacement)].map(escapeRegExp).join("|")})`;

// Keys inside text: JSON, JS object literals (Prisma echoes its arguments), key=value and
// command-line options ("--password=..."). A key is a word, which can start with a digit
// ("2fa_secret"), or two or three words apart ("Phone number", "account  no", "user PIN num"), or in
// quotes any number of words ("Bank Account Number"), or in brackets ("[password]="), joined with
// "_" or "-" as it likes, then ":" or "=". It starts only where a run of word characters and "-" starts, after
// any "-" that start the run, so a long run is read once, not once from every position in it, and a
// quoted key is read only from its quote. A number can also follow a phone, card or bank number key
// straight after a space ("account number 12 3456").
const KEY_WORD = String.raw`\w[\w-]*`;
const NEXT_WORD = String.raw`[ \t]+[A-Za-z_][\w-]*`;
// An index or a key in brackets after a key, as a query string or a flattened object writes it
// ("guestPlayerNames[]=", "names.1:", "name[first]=", "user[phone]="). A key can start after a
// dot ("card.number", "user.2fa_secret"), the path before it read with it (parentPath), but not at
// an index's digits alone, so a long run of indexes is read once.
const INDEX = String.raw`(?:\[[\w-]*\]|\.\d+)*`;
// In quotes, a dotted path is one key ('"card.number"')
const QUOTED_INDEX = String.raw`(?:\[[\w-]*\]|\.[\w-]+)*`;
// A quote: ", ' or `, or one escaped with a backslash, as JSON inside a string writes it
const QUOTE = String.raw`\\?["'\`]`;
// The value's opening quote is not read with the key, so a quoted key straight after a key that
// isn't sensitive ('Unknown arg: "name": ...') is read from its own quote
const KEY_IN_TEXT = new RegExp(
  String.raw`(?:(${QUOTE})-*(${KEY_WORD}(?:${NEXT_WORD})*)(${QUOTED_INDEX})\1|\[-*(${KEY_WORD}(?:${NEXT_WORD}){0,2})\]|` +
  String.raw`(?<![\w-])(?!(?<=\.)\d+(?!\w))-*(${KEY_WORD}(?:${NEXT_WORD}){0,2})(${INDEX}))` +
  String.raw`(?:\s*[:=][^\S\r\n]*(?=(${QUOTE}|))|(\.?[ \t]+)(?=\+?\d))`, "g");
/**
 * The keys a key written in text can be: its words run together ("Phone number", "PIN num",
 * "Customer Phone Number Here"), each word alone ("failed name=...", "{"name of guest": ...}"), its
 * last word from one of its last few "-" on ("x-name" is a name), and the keys in brackets after it
 * ("user[phone]"). A fixed few for each word, so a long run of "-" joined words is read a fixed
 * number of times. A label whose first word is a key goes too ("Password reset: link expired"), as
 * would a "card holder: Jane Citizen". `lastTwoWords`: the key whose end tells a code or a key, and
 * whether a number straight after it is its value: its last two words run together ("Security
 * code", not the "code" of "failed with status code").
 */
function keysWritten(written, index) {
  const words = written.split(/[ \t]+/);
  const inBrackets = index.match(/[A-Za-z_][\w-]*/g) ?? [];
  const parts = words.at(-1).split("-");
  const lastParts = parts.map((_, i) => (i === 0 || i >= parts.length - 3 ? parts.slice(i).join("-") : "")).filter(Boolean);
  // A word that only looks like a key is no part of one run together with others ("v2 mobile_os=")
  const joined = words.map((word) => (NOT_KEYS.has(normaliseKey(word)) ? "|" : word)).join("");
  return { keys: [...new Set([joined, ...words, ...lastParts, ...inBrackets])], lastTwoWords: words.slice(-2).join("") };
}

// Where a value written in text ends can't be told from the text (a name can hold brackets, commas
// and quotes, a list can hold more than its first value), so a sensitive key's value is filtered to
// the end of its line.
const TO_LINE_END = /[^\r\n]+/y;
// A value runs on to the lines after it when it is empty on its line, or ends in a comma or opens a
// bracket (a list or an object written over lines). An empty value is the next line that has text,
// whatever it holds ("password:\nhunter2"), past any blank lines. After a line that ends in a comma
// or opens a bracket, the next line goes with it; after any other, the next line goes when it
// starts with a space, a tab or a "-", as a list's lines do. Each line is read once.
const NEXT_LINE = /(?:\r\n?|\n)([^\r\n]*)/y;
const opensNext = (line) => /[,[{(]$/.test(line.trimEnd());
function valueEnd(text, valueAt, lineEnd) {
  const value = text.slice(valueAt, lineEnd);
  let empty = value.trim() === "";
  let open = opensNext(value);
  if (!open && !empty) return lineEnd;
  let end = lineEnd;
  let at = lineEnd;
  for (;;) {
    NEXT_LINE.lastIndex = at;
    const next = NEXT_LINE.exec(text);
    if (!next) return end;
    at = NEXT_LINE.lastIndex;
    if (empty && next[1].trim() === "") continue;
    if (!(empty || open || /^[ \t-]/.test(next[1]))) return end;
    end = at;
    empty = false;
    open = opensNext(next[1]);
  }
}
// A token is one word, so a URL's query after it stays. A "Bearer <token>" is the token, and digits
// in groups apart by a space or "-" ("otp=4242 4242") are one code, as a code can be written, up to
// the last group that ends a word. Scrubbed again, a marker is that word. A token that opens with a
// quote, a list, an object or a bracket runs to the end of its line, as any other value does.
const ONE_WORD = new RegExp(String.raw`${MARKER}|Bearer\s+[^\s,&}\]]+|\d+(?:[ -]\d+)*(?![^\s,&}\]])|[^\s"'[{(,&}\]][^\s,&}\]]*`, "y");
// With no ":" or "=", a number straight after a phone, account, card or PIN key is its value
// ("phone 0412", "bank account 12 3456", "pin 1234"), from it to the end of the line, as is one after
// any sensitive key that ends in "number" or "no" ("Mobile Number 1234"). After a phone word alone
// only a phone number is: one that starts with "+" or "0", or of six digits or more, so "mobile 5G",
// "phone 2FA", "Safari mobile 17.2" and an "iPhone 15" stay. The key is read as its last two words
// run together.
const NUMBER_ENDING = /(?:number|no|num|nr)$/;
const endsInOneOf = (words) => new RegExp(`(?:${words.join("|")})$`);
const PHONE_END = endsInOneOf([...PHONE_WORDS, ...WHOLE_PHONE_KEYS]);
const NUMBER_END = endsInOneOf(NUMBERED_WORDS);
const PHONE_NUMBER_AFTER_KEY = /(?:\+\d|0|\d(?:[ -]?\d){5})[^\r\n]*/y;
const NUMBER_AFTER_KEY = /\+?\d[^\r\n]*/y;
function numberAfter(lastTwoWords) {
  const k = singular(normaliseKey(lastTwoWords));
  if (NUMBER_ENDING.test(k)) return NUMBER_AFTER_KEY;
  if (PHONE_END.test(k)) return PHONE_NUMBER_AFTER_KEY;
  return NUMBER_END.test(k) ? NUMBER_AFTER_KEY : null;
}

// How the value after a written key is read, or null when the key isn't sensitive. `quoted`: the
// value opens with a quote.
function valueReader({ keys, lastTwoWords }, { noSeparator, quoted }) {
  const kinds = [...keys.map((key) => kindOf(key, { end: false })), kindOf(lastTwoWords, { held: false })];
  // Read as the kind that reads the most: a key that is a password as well as a token runs on
  const kind = KEY_KINDS.find((each) => kinds.includes(each));
  if (!kind) return null;
  if (noSeparator) {
    const reader = numberAfter(lastTwoWords);
    return reader && [reader];
  }
  return kind.oneWord && !quoted ? [ONE_WORD, TO_LINE_END] : [TO_LINE_END];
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

function scrubText(text) {
  // Each sensitive key's value is read once, by its kind: as the first of its readers that reads it
  let out = "";
  let kept = 0;
  KEY_IN_TEXT.lastIndex = 0;
  for (let key = KEY_IN_TEXT.exec(text); key; key = KEY_IN_TEXT.exec(text)) {
    const [match, , quotedKey, quotedIndex, keyInBrackets, bareKey, bareIndex, openingQuote, noSeparator] = key;
    const written = quotedKey ?? keyInBrackets ?? bareKey;
    const readers = valueReader(keysWritten(written, `${parentPath(text, key.index)}${quotedIndex ?? bareIndex ?? ""}`), {
      noSeparator: noSeparator !== undefined, quoted: Boolean(openingQuote),
    });
    if (!readers) continue;
    const valueAt = key.index + match.length + (openingQuote?.length ?? 0);
    let value = null;
    for (const reader of readers) {
      reader.lastIndex = valueAt;
      value = reader.exec(text);
      if (value) break;
    }
    const end = valueEnd(text, valueAt, valueAt + (value?.[0].length ?? 0));
    if (end === valueAt) continue;
    out += text.slice(kept, valueAt) + FILTERED;
    kept = end;
    KEY_IN_TEXT.lastIndex = kept;
  }
  out += text.slice(kept);
  for (const [pattern, replacement] of TEXT_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function scrubValue(value, keyRules) {
  if (typeof value === "string") return scrubText(value);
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
  Sentry.captureException(err, { user: userId ? { id: userId } : undefined, tags: allTags });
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

module.exports = { sentryOptions, scrubEvent, reportError, monitorCronJob, warnIfMonitoringNotStarted, flushReports };
