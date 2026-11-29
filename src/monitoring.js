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

// Keys whose values are personal data or secrets, under an object key or written in text.
// Compared lowercase without "_", "-" or spaces, so "account number", "Card Number" and
// "account_number" are each one key. A key matches whole, or with a "*", as the start ("password*")
// or the end ("*token") of a longer key, or by its words (byWords, below).
// People's names, dates of birth and addresses: written bare in text, their values can hold spaces.
const PERSONAL_KEYS = [
  "displayname", "firstname", "lastname", "fullname", "username", "customername",
  "dob", "dateofbirth", "birthdate", "address", "addresses",
];

// Keys told by their words, as a short word is part of many longer ones that are no key (a
// "phoneModel", a "mobileApp", a "spin"). A key is one when its last words are one of the forms
// ("mobile_phone" ends in "phone", "contactMobile" in "mobile"), or when, run together in lower
// case, it is a form or one of the other spellings ("phonenumber", "contactnumber").
const byWords = (forms, spellings = []) => ({
  forms: forms.map((form) => form.split(" ")),
  spellings: [...forms.map((form) => form.replace(/ /g, "")), ...spellings],
});

// Phone numbers, card and bank account numbers and PINs: written bare in text, they can hold spaces
// ("phone=+61 400 123 456", "cardNumber=4242 4242 4242 4242", "iban=DE89 3704 0044"), and end as a
// name does. A PIN and an account are told by their words, so a "spin", a "pinot" and an
// "accountType" stay.
const PHONE_KEYS = [
  byWords([
    "phone", "phone no", "phone number", "telephone", "telephone number", "tel", "tel no", "tel number",
    "cell no", "cell number",
  ], ["contactnumber", "mobilephone", "cellphone", "homephone", "contactphone"]),
  byWords(["mobile", "mobile no", "mobile number"], ["contactmobile"]),
];
const CARD_AND_BANK_KEYS = [
  "card", "cardnumber", "cvc", "cvv", "iban", "bsb", "bankaccount", "*accountnumber", "routingnumber", "sortcode",
  byWords(["account", "account no", "account number", "acct", "acct no", "acct number"]),
  byWords(["pin", "pin code", "pin no", "pin number"], ["userpin"]),
];
// Passwords and secrets: they can hold spaces ("password=two words"), and any character a word can
const PASSWORD_KEYS = ["password*", "*password", "pwd", "passwd", "*passcode", "*secret"];
// A token, or a one-time code (smsOtp, otp_code), stays one word. An otp is told by its words, so a
// "hotpot" stays.
const SENSITIVE_KEYS = [
  ...PERSONAL_KEYS, ...PHONE_KEYS, ...CARD_AND_BANK_KEYS, ...PASSWORD_KEYS, "email",
  "authorization", "cookie", "cookies", "setcookie", "signature",
  "stripesignature", "xsha2signature", "apikey", "*token", byWords(["otp", "otp code"]),
  // Provider payloads: Onfido applicants, documents and reports; Stripe customers and raw errors
  "applicant", "applicants", "document", "documents", "report", "reports", "breakdown", "properties",
  "idnumbers", "documentnumbers", "raw", "payload", "customeremail", "customerdetails", "billingdetails",
  "shipping", "shippingdetails", "receiptemail", "paymentmethoddetails",
];
// People's names: name, nicknames, playerName, guestName, guestPlayerNames, hostName, accountName.
// Not applied under object keys where Sentry itself records names (contexts, sdk, modules), which
// are runtime, OS and package names. Whose names they are is listed in full, so a frame's
// "filename", a model's "modelName" and a list of "bottleNames" stay readable.
const NAME_KEYS = [
  "name", "nickname", "nicknames", "*playername", "*guestname", "*membername",
  byWords(["player name", "player names", "guest name", "guest names", "host name", "host names", "account name",
    "account names", "member name", "member names"], ["guestplayernames"]),
];

const normaliseKey = (key) => key.toLowerCase().replace(/[-_\s]/g, "");
// Only a key's last words are matched to a form, so only its end is split into words, and a long
// key costs no more than a short one. Longer than any form; the word it cuts into is left out.
const KEY_END = 48;
/**
 * A key's words: apart at "-", "_", spaces and a capital after a small letter or digit ("homePhone"),
 * and an acronym apart from a capitalised word after it ("userPINCode" is user pin code).
 */
function keyWords(key) {
  const end = key.slice(-KEY_END);
  const words = end.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  return end.length < key.length ? words.slice(1) : words;
}
// How a rule with a "*" matches a key, worked out once for each rule
const partMatcher = (rule) => {
  const part = rule.replace(/^\*|\*$/g, "");
  return rule.startsWith("*") ? (k) => k.endsWith(part) : (k) => k.startsWith(part);
};
const endsWithForm = (words, form) => form.every((word, i) => words[words.length - form.length + i] === word);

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

// What scrubbing leaves in place of a value. Scrubbed again (an error can wrap a scrubbed message),
// a marker after a key stays as it is.
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARKER = `(?:${[FILTERED, ...TEXT_PATTERNS.map(([, replacement]) => replacement)].map(escapeRegExp).join("|")})`;

// Keys inside text: JSON, JS object literals (Prisma echoes its arguments), key=value and
// command-line options ("--password=..."). A key is a word, which can start with a digit
// ("2fa_secret"), or two words apart ("Phone number", "account  no"), or in quotes any number of
// words ("Bank Account Number"), joined with "_" or "-" as it likes, then ":" or "=". It starts only
// where a run of word characters and "-" starts, after any "-" that start the run, so a long run is
// read once, not once from every position in it, and a quoted key is read only from its quote. A
// number can also follow a phone, card or bank number key straight after a space ("account number
// 12 3456").
const KEY_WORD = String.raw`\w[\w-]*`;
const NEXT_WORD = String.raw`[ \t]+[A-Za-z_][\w-]*`;
const KEY_IN_TEXT = new RegExp(
  String.raw`(?:(["'])(?<![\w-])-*(${KEY_WORD}(?:${NEXT_WORD})*)\1|(?<![\w-])-*(${KEY_WORD}(?:${NEXT_WORD})?))` +
  String.raw`(?:\s*[:=](?!\s*(?:Bearer\s+)?${MARKER})\s*|(\.?[ \t]+)(?=\+?\d))`, "g");
// The keys a written key can be: its words run together, when that is a key whole or by its words
// ("Phone number", "account no", "Sort code"; not "Password reset"), and else the last word alone
// ("failed name=..."), and that word from one of its last few "-" on ("x-api-key" is apikey too).
// A fixed few, so a long run of "-" joined words is read a fixed number of times.
function keysWritten(written) {
  const words = written.split(/[ \t]+/);
  const parts = words.at(-1).split("-");
  const alone = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i === 0 || i >= parts.length - 3) alone.push(parts.slice(i).join("-"));
  }
  return { joined: words.length > 1 ? words.join(" ") : undefined, alone };
}

// A value is a quoted string (to its closing quote: an escaped one doesn't close it), a Date as
// Prisma prints it, an object (one level of nesting inside), a list, a "Bearer <token>", or a bare
// value. A Date or list that is never closed runs to the end of the text: were its ")" or "]"
// required, each key before it would read on to the end and fail, which is quadratic.
const VALUE_IN_TEXT = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:new\s+)?Date\([^)]*\)?|\{(?:[^{}]|\{[^{}]*\})*\}|\[[^\]]*\]?|Bearer\s+[^\s,&}\]]+`;
const valueAfterKey = (bareValue) => new RegExp(`(?:${VALUE_IN_TEXT}|${bareValue})`, "iy");
// A bare secret is one word, or digits in groups apart by a space or "-" ("otp=4242 4242"), as a
// code can be written, up to the last group that ends a word
const WORD = String.raw`\d+(?:[ -]\d+)*(?![^\s,&}\]])|[^\s,&}\]]+`;
// A bare name, phone or card number can hold spaces ("name=Jane Doe"), so it runs on to a
// delimiter that plainly ends a value, or the end of the line: the rest of a sentence may go with
// it, but never a surname or the rest of a card number
const SPACED = String.raw`[^&,;})\n]`;
// A password or other secret first reads one whole word, as a one-word secret would, so a ";" or
// ")" inside it doesn't end it, then runs on to the same delimiters as a name. A ")" that ends the
// word ends the password ("login(password=hunter2) failed"), so the text after it stays.
const PASSWORD_WORD = String.raw`[^\s,&}\]]*[^\s,&}\])]`;
// A key's rules as one test of a key, as readKey reads it. Words written apart and `joined` are a
// key only whole or by their words, as a "*" rule would take "Password reset" for a password. A key
// whole is looked up, and only the few rules with a "*" and forms of words are tried in turn, so
// text with many keys in it is read quickly. A key whose words end in a form ends in its words run
// together, which is quicker to tell, so its words are split only then.
const ruleMatcher = (rules) => {
  const named = rules.filter((rule) => typeof rule === "string");
  const byWord = rules.filter((rule) => typeof rule !== "string");
  const whole = new Set([...named.filter((rule) => !rule.includes("*")), ...byWord.flatMap((rule) => rule.spellings)]);
  const parts = named.filter((rule) => rule.includes("*")).map(partMatcher);
  const forms = byWord.flatMap((rule) => rule.forms).map((form) => ({ form, end: form.join("") }));
  return ({ k, words }, { joined }) => whole.has(k) || (!joined && parts.some((matches) => matches(k))) ||
    forms.some(({ form, end }) => k.endsWith(end) && endsWithForm(words(), form));
};
// A key as it is matched: run together in lower case, and its words, split only when asked for
const readKey = (key) => {
  let words;
  return { k: normaliseKey(key), words: () => (words ??= keyWords(key)) };
};

// The kinds of sensitive key, in the order a key is tried, with how a bare value after each is read
// in text. Every sensitive key is of one kind; a name key only where names are filtered.
const KEY_KINDS = [
  { matches: ruleMatcher(PASSWORD_KEYS), value: valueAfterKey(`${PASSWORD_WORD}${SPACED}*`) },
  {
    matches: ruleMatcher([...PERSONAL_KEYS, ...PHONE_KEYS, ...CARD_AND_BANK_KEYS]),
    matchesName: ruleMatcher(NAME_KEYS),
    value: valueAfterKey(`${SPACED}+`),
  },
  { matches: ruleMatcher(SENSITIVE_KEYS), value: valueAfterKey(WORD) },
];
/** The kind of a sensitive key, or undefined for any other key. `joined`: as ruleMatcher takes it. */
const kindOf = (key, { names = true, joined = false } = {}) => {
  const read = readKey(key);
  return KEY_KINDS.find((kind) => kind.matches(read, { joined }) || (names && kind.matchesName?.(read, { joined })));
};
const isSensitiveKey = (key, keyRules) => kindOf(key, keyRules) !== undefined;

// With no ":" or "=", only a key that ends in "number" or "no" ("account number 12", "mobile no.
// 0412"), or is a phone written whole ("phone 0412", "tel +61", "mobile phone 0412"), takes a value,
// so a user agent's "iPhone OS 18_0" and an "iPhone 15" stay. The value is digits apart by a space
// or "-", with a "+" first for a phone number.
const NUMBER_KEY = /(?:number|no)$/;
const PHONE_SPELLINGS = new Set(PHONE_KEYS.flatMap((rule) => rule.spellings));
const NUMBER_AFTER_KEY = /\+?\d(?:[ -]?\d)*/y;

// How the value after a written key is read, or null when the key isn't sensitive
function valueReader({ joined, alone }, noSeparator) {
  const kind = (joined && kindOf(joined, { joined: true })) || alone.map((key) => kindOf(key)).find(Boolean);
  if (!kind) return null;
  if (!noSeparator) return kind.value;
  const key = normaliseKey(alone[0]);
  return NUMBER_KEY.test(key) || PHONE_SPELLINGS.has(key) ? NUMBER_AFTER_KEY : null;
}

function scrubText(text) {
  // Each sensitive key's value is read once, by its kind: read as one word, a name would leave its
  // surname behind
  let out = "";
  let kept = 0;
  KEY_IN_TEXT.lastIndex = 0;
  for (let key = KEY_IN_TEXT.exec(text); key; key = KEY_IN_TEXT.exec(text)) {
    const [written, , quotedKey, bareKey, noSeparator] = key;
    const reader = valueReader(keysWritten(quotedKey ?? bareKey), noSeparator !== undefined);
    if (!reader) continue;
    const valueAt = key.index + written.length;
    reader.lastIndex = valueAt;
    const value = reader.exec(text);
    if (!value) continue;
    out += text.slice(kept, valueAt) + FILTERED;
    kept = valueAt + value[0].length;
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
