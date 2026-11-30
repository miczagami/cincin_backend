/**
 * A long value leaves the API cut short, and cut after it is scrubbed: a shape or value the cut
 * splits would no longer be one the scrubber knows, and would leave in part.
 */
const Sentry = require("@sentry/node");
const { scrubEvent, reportError, withReportDetail } = require("../src/monitoring");
const { startRecordingSentry } = require("./recordingSentry");
const { captureConsole } = require("./captureConsole");

const sentry = startRecordingSentry();
afterAll(() => sentry.stop());
beforeEach(() => sentry.clear());

const CUT_AT = 8192;
const CUT = "[cut]";

// Personal data and secrets, each with a part of it that must not be left
const SHAPES = [
  ["a phone number", "+61 412 345 678", "412"],
  ["an email address", "jane.citizen@example.com", "jane"],
  ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTdmM2EifQ.c2lnbmF0dXJl", "eyJhbGciOi"],
  ["an IBAN", "DE89370400440532013000", "DE8937"],
  ["a Stripe key", "sk_live_51HxYzAbCdEf123456", "sk_live"],
];
// Text with `shape` across the point `length` into it, half of it on each side
const across = (length, shape) => {
  const before = length - Math.ceil(shape.length / 2) - "fail: ".length;
  return "x ".repeat(length / 2).slice(0, before) + "fail: " + shape + " retrying".repeat(100);
};

test.each(SHAPES)("a long text is cut after scrubbing, so %s across the cut leaves nothing of itself", (_shape, shape, part) => {
  const { message } = scrubEvent({ message: across(CUT_AT, shape) });

  expect(message.length).toBeLessThanOrEqual(CUT_AT + CUT.length);
  expect(message.endsWith(CUT)).toBe(true);
  expect(message).not.toContain(part);
});

test.each(SHAPES)("an error's message as long as the SDK keeps reaches the report with %s across the cut scrubbed", async (_shape, shape, part) => {
  reportError(new Error(across(CUT_AT, shape)));

  const [event] = await sentry.events();
  const { value } = event.exception.values[0];
  expect(value).not.toContain(part);
  // Scrubbed and cut, not filtered whole as a string the scrubber fails on is
  expect(value.startsWith("x x x")).toBe(true);
  expect(value.endsWith(CUT)).toBe(true);
});

// The SDK cuts an error's message before scrubbing, far past where the scrubber cuts it, but a long
// run of values that each scrub short can bring what the SDK cut back within it
test.each(SHAPES)("%s split where the SDK cuts an error's message leaves nothing of itself", async (kind, shape, part) => {
  const longAddresses = `${"a".repeat(200)}@example.com\n`;
  // Each error's message starts its own way, as Sentry drops an error that repeats the last one
  const lines = `${kind}\n${longAddresses.repeat(Math.floor(65000 / longAddresses.length))}`;
  const text = lines + " ".repeat(65536 - Math.ceil(shape.length / 2) - lines.length) + shape + " retrying";
  reportError(new Error(text));

  const [event] = await sentry.events();
  const { value } = event.exception.values[0];
  expect(value).not.toContain(part);
  expect(value.endsWith(CUT)).toBe(true);
  expect(scrubEvent({ message: value }).message).toBe(value);
});

// What a long text keeps lies before the SDK's cut, past where the scrubber cuts the text
test("an error's message keeps what follows values that scrub short, up to where the SDK cuts it", async () => {
  const longAddresses = `${"a".repeat(200)}@example.com\n`.repeat(100); // 21,300 characters, scrubbed to 800
  reportError(new Error(`${longAddresses}game-42 failed to end`));

  const [event] = await sentry.events();
  expect(event.exception.values[0].value).toContain("game-42 failed to end");
});

const VALUES_ON_LINES = "password=hunter2\n".repeat(CUT_AT / 10); // each line scrubbed to 20 characters

// The cut can split a marker a value became: none of it is kept, as none of a value is
test.each(SHAPES)("a text whose cut splits the marker %s becomes keeps none of the marker", (_shape, shape) => {
  const marked = scrubEvent({ message: shape }).message;
  const parts = [...marked].map((_, i) => marked.slice(0, i + 1)).slice(0, -1);
  for (let at = 8110; at < 8128; at += 1) {
    const { message } = scrubEvent({ message: `${"x".repeat(at)}${shape} ${"y ".repeat(CUT_AT)}` });

    expect(message.endsWith(CUT)).toBe(true);
    expect(parts.some((part) => message.endsWith(part + CUT))).toBe(false);
  }
});

test.each([
  ["a long text", "x ".repeat(CUT_AT)],
  ["values on lines, one of them across the cut", VALUES_ON_LINES],
  ["values on lines, one of them across the cut further in", `${"x".repeat(16)}${VALUES_ON_LINES}`],
  ["a marker across the cut", "x ".repeat(CUT_AT / 2 - 3) + "jane@ex.com and more"],
  ["a cut text", `name=Jane${CUT}`],
])("scrubbing %s again leaves it as scrubbing it once did, no longer than the cut", (_kind, text) => {
  const once = scrubEvent({ message: text }).message;

  expect(once.length).toBeLessThanOrEqual(CUT_AT + CUT.length);
  expect(once.endsWith(CUT)).toBe(true);
  expect(scrubEvent({ message: once }).message).toBe(once);
});

// A provider's answer can be megabytes long, past where the SDK cuts an error's message: only as
// much as the SDK keeps is read, and it is cut as any long text is
test.each([
  ["a quote and then 4 MB of words", '"' + "word ".repeat(800_000)],
  ["the start of a private key and then 8 MB", "-----BEGIN PRIVATE KEY-----\n" + "MIIEvQIBADAN\n".repeat(650_000)],
])("an error's detail of %s reaches the report scrubbed and cut", async (_kind, detail) => {
  reportError(withReportDetail(new Error(`Onfido answered ${detail.length} characters`), detail));

  const [event] = await sentry.events();
  expect(event.extra.detail.length).toBeLessThanOrEqual(CUT_AT + CUT.length);
  expect(event.extra.detail.endsWith(CUT)).toBe(true);
});

// Values that scrub far shorter than they are written, so what is read can end within the cut
const COMPRESSING = [
  ["addresses", "jane.citizen.of.somewhere@example.com, "],
  ["JWTs", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTdmM2EifQ.c2lnbmF0dXJlLXNlY3JldA "],
];
const SPLIT_SHAPES = [...SHAPES, ["credentials in a URL", "postgresql://cincin:s3cret@db:5432/x", "s3cret"], ["a card number", "4242 4242 4242 4242", "4242"]];
const plantedAt = (length, prefix, shape) => {
  const before = prefix.repeat(Math.ceil(length / prefix.length)).slice(0, length - Math.ceil(shape.length / 2) - 1);
  return `${before} ${shape} retrying`;
};
describe.each(COMPRESSING)("after a run of %s", (_values, prefix) => {
  test.each(SPLIT_SHAPES)("%s across where the scrubber stops reading leaves nothing of itself", (_shape, shape, part) => {
    const { extra } = scrubEvent({ extra: { detail: plantedAt(65536, prefix, shape) + " more".repeat(1000) } });

    expect(extra.detail).not.toContain(part);
    expect(extra.detail.endsWith(CUT)).toBe(true);
    expect(scrubEvent({ extra }).extra).toEqual(extra);
  });

  test.each(SPLIT_SHAPES)("%s across where the SDK cuts an error's message leaves nothing of itself", async (kind, shape, part) => {
    reportError(new Error(`${kind} ${prefix.length}\n${plantedAt(65536, prefix, shape).slice(kind.length + 6)}`));

    const [event] = await sentry.events();
    const { value } = event.exception.values[0];
    expect(value).not.toContain(part);
    expect(value.endsWith(CUT)).toBe(true);
  });
});

// The SDK cuts a breadcrumb's message to 2048 characters and "..." when it is added, long before the
// event is scrubbed: it is scrubbed as it is added, and cut short of that, after scrubbing
const BREADCRUMB_CUT_AT = 2048;
test.each(SPLIT_SHAPES)("a breadcrumb's message with %s across where the SDK cuts it leaves nothing of itself", async (kind, shape, part) => {
  Sentry.addBreadcrumb({ category: `app ${kind}`, message: across(BREADCRUMB_CUT_AT, shape) });
  reportError(new Error(`after a breadcrumb with ${kind}`));

  const [event] = await sentry.events();
  const { message } = event.breadcrumbs.find((crumb) => crumb.category === `app ${kind}`);
  expect(message).not.toContain(part);
  expect(message.startsWith("x x x")).toBe(true);
  expect(message.length).toBeLessThanOrEqual(BREADCRUMB_CUT_AT);
  expect(message.endsWith(CUT)).toBe(true);
});

test("a breadcrumb whose message was cut short already stays within where the SDK cuts it", async () => {
  Sentry.addBreadcrumb({ category: "app cut short", message: `${"x ".repeat(1022)}ab${CUT}` });
  reportError(new Error("after a breadcrumb cut short"));

  const [event] = await sentry.events();
  const { message } = event.breadcrumbs.find((crumb) => crumb.category === "app cut short");
  expect(message.length).toBeLessThanOrEqual(BREADCRUMB_CUT_AT);
  expect(message.endsWith(CUT)).toBe(true);
});

test("a breadcrumb with no message is added with none", async () => {
  Sentry.addBreadcrumb({ category: "app no message", data: { gameId: "game-1" } });
  reportError(new Error("after a breadcrumb with no message"));

  const [event] = await sentry.events();
  expect(event.breadcrumbs.find((crumb) => crumb.category === "app no message")).not.toHaveProperty("message");
});

// Scrubbing fails on a string that holds `text`, as a crash in the scrubber would (the spy, to restore)
function failingOn(text) {
  const replace = String.prototype.replace;
  return jest.spyOn(String.prototype, "replace").mockImplementation(function (...args) {
    if (String(this).includes(text)) throw new RangeError("Maximum call stack size exceeded");
    return replace.apply(this, args);
  });
}

// A string the scrubber fails on is sent as filtered, and the rest of the event as scrubbed
test("a string scrubbing fails on is filtered, and the event is kept", () => {
  const spy = failingOn("fails here");
  const consoleOut = captureConsole();
  try {
    const event = scrubEvent({ message: "scrubbing fails here", extra: { game: "game-42 ended" } });

    expect(event).toEqual({ message: "[Filtered]", extra: { game: "game-42 ended" } });
    expect(consoleOut.output()).toContain("scrubbing failed on 1 of");
  } finally {
    consoleOut.restore();
    spy.mockRestore();
  }
});

// A crash in the scrubber is seen in the log, once for the event, with none of the text it failed on
test("a string scrubbing fails on is logged once for the event, without the string", () => {
  const spy = failingOn("fails here");
  const consoleOut = captureConsole();
  try {
    scrubEvent({ message: "password hunter2 fails here", extra: { a: "jane@example.com fails here", b: "game-42 ended" } });

    const lines = consoleOut.output().split("\n");
    expect(lines).toEqual([expect.stringContaining("[Sentry]")]);
    expect(lines[0]).toContain("on 2 of");
    expect(lines[0]).not.toMatch(/hunter2|jane|fails here/);
  } finally {
    consoleOut.restore();
    spy.mockRestore();
  }
});
