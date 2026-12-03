/**
 * The unsubscribe link in a notification email (#41): following it, without signing in, turns that
 * email off at once. A link that was tampered with, has expired, or isn't an unsubscribe link
 * changes nothing.
 */
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: jest.fn(async () => [{ statusCode: 202 }]) }));

const sgMail = require("@sendgrid/mail");
const { startServer, client, createUser, prisma } = require("./helpers");
const config = require("../../src/config");
const notificationService = require("../../src/services/notificationService");
const { unsubscribeUrl } = require("../../src/services/emailUnsubscribe");

let server;
let api;
const originalApiUrl = config.apiUrl;
const originalKey = config.email.sendgridApiKey;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
  config.apiUrl = server.url; // links point at the API under test
  config.email.sendgridApiKey = "SG.test"; // send through the (mocked) SendGrid client
});
afterAll(() => {
  config.apiUrl = originalApiUrl;
  config.email.sendgridApiKey = originalKey;
  return server.close();
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** Follow a link as a mail client or browser would, signed out: { status, contentType, text }. */
async function follow(url, method = "GET") {
  const res = await fetch(url, {
    method,
    // RFC 8058: a one-click unsubscribe is a POST of this form body to the List-Unsubscribe URL
    ...(method === "POST" && {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    }),
  });
  return { status: res.status, contentType: res.headers.get("content-type"), text: await res.text() };
}

/**
 * Unsubscribe as a player does from the link in an email's footer: open it (a page that changes
 * nothing yet), then press its Unsubscribe button, which posts the page's form. The page's answer.
 */
async function confirm(url, headers = {}) {
  const opened = await follow(url);
  expect(opened.status).toBe(200);
  const action = opened.text.match(/<form method="post" action="([^"]+)"/)[1].replace(/&amp;/g, "&");
  const res = await fetch(action, { method: "POST", headers });
  return { status: res.status, contentType: res.headers.get("content-type"), text: await res.text() };
}

/** The player's notification preferences, as Settings reads them. */
async function preferencesOf(user) {
  const { body } = await api.get("/users/me", { token: await api.login(user.email) });
  return Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith("notif")));
}

/** A link signed `daysAgo` days ago, as if it went out in an email then. */
function linkSent(daysAgo, userId, list) {
  const now = Date.now();
  const spy = jest.spyOn(Date, "now").mockReturnValue(now - daysAgo * DAY_MS);
  try {
    return unsubscribeUrl(userId, list);
  } finally {
    spy.mockRestore();
  }
}

describe("a notification email's unsubscribe link", () => {
  // Mail security scanners and link previews open every link in an email: opening it can't unsubscribe
  // (RFC 8058: a GET of a List-Unsubscribe URL must change nothing)
  test.each([["GET"], ["HEAD"]])("opened (%s), as a mail scanner would, changes nothing", async (method) => {
    const user = await createUser();
    const before = await preferencesOf(user);

    const res = await fetch(unsubscribeUrl(user.id, "service"), { method });

    expect(res.status).toBe(200);
    expect(await preferencesOf(user)).toEqual(before);
  });

  test("opened, asks the player to confirm with one button", async () => {
    const user = await createUser();

    const res = await follow(unsubscribeUrl(user.id, "service"));

    expect(res.contentType).toMatch(/text\/html/);
    expect(res.text).toMatch(/<form method="post" action="[^"]+"><button type="submit"[^>]*>Unsubscribe<\/button><\/form>/);
  });

  test("confirmed signed out, turns off the player's email notifications and nothing else", async () => {
    const user = await createUser();
    const before = await preferencesOf(user);

    const res = await confirm(unsubscribeUrl(user.id, "service"));

    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/text\/html/);
    expect(await preferencesOf(user)).toEqual({ ...before, notifEmail: false });
    expect(before.notifEmail).toBe(true);
  });

  test("a mail client's one-click POST turns them off too, and is answered 200", async () => {
    const user = await createUser();
    const before = await preferencesOf(user);

    const res = await follow(unsubscribeUrl(user.id, "service"), "POST");

    expect(res.status).toBe(200);
    expect(await preferencesOf(user)).toEqual({ ...before, notifEmail: false });
  });

  test("following it again still answers that the player is unsubscribed", async () => {
    const user = await createUser();
    const link = unsubscribeUrl(user.id, "service");

    await follow(link, "POST");
    const again = await confirm(link);

    expect(again.status).toBe(200);
    expect((await preferencesOf(user)).notifEmail).toBe(false);
  });

  test("still works 89 days after the email was sent", async () => {
    const user = await createUser();

    const res = await confirm(linkSent(89, user.id, "service"));

    expect(res.status).toBe(200);
    expect((await preferencesOf(user)).notifEmail).toBe(false);
  });

  test("names only the player it was sent to", async () => {
    const user = await createUser();
    const other = await createUser();

    await confirm(unsubscribeUrl(user.id, "service"));

    expect((await preferencesOf(other)).notifEmail).toBe(true);
  });
});

describe("the unsubscribe link in a notification email", () => {
  const SEASON_ENDED = { type: "season_ended", title: "Season over", body: "See the final standings." };

  /** Email `user` a notification, and return what SendGrid was asked to send (null: nothing). */
  async function emailed(user, notification) {
    sgMail.send.mockClear();
    await notificationService.createNotification(user.id, notification);
    return sgMail.send.mock.calls.at(-1)?.[0] ?? null;
  }

  test("in its footer, followed and confirmed, stops the next such email", async () => {
    const user = await createUser();
    const email = await emailed(user, SEASON_ENDED);
    const footerLink = email.html.match(/<a href="([^"]+)"[^>]*>Unsubscribe<\/a>/)[1];

    expect((await confirm(footerLink)).status).toBe(200);

    expect(await emailed(user, SEASON_ENDED)).toBeNull();
  });

  test("in its List-Unsubscribe header, posted in one click, stops the next such email", async () => {
    const user = await createUser();
    const email = await emailed(user, SEASON_ENDED);
    const headerLink = email.headers["List-Unsubscribe"].slice(1, -1); // <url>

    expect((await follow(headerLink, "POST")).status).toBe(200);

    expect(await emailed(user, SEASON_ENDED)).toBeNull();
  });
});

// Marketing email needs the player's opt-in (Spam Act), and the unsubscribe withdraws it: the
// consent record is the proof it was honoured (frontend#28, decision 2)
describe("the unsubscribe link in a marketing email", () => {
  const OFFER = { type: "marketing", title: "New in the cellar", body: "Three new bottles to taste this month." };
  const SEASON_ENDED = { type: "season_ended", title: "Season over", body: "See the final standings." };

  /** A player who opted in to marketing email in Settings. */
  async function optedIn() {
    const user = await createUser();
    await api.patch("/users/me/notifications", { notifMarketingEmail: true }, { token: await api.login(user.email) });
    return user;
  }

  /** The unsubscribe link in the footer of the marketing email `user` is sent. */
  async function linkInOfferTo(user) {
    sgMail.send.mockClear();
    expect((await notificationService.createNotification(user.id, OFFER)).emailSent).toBe(true);
    return sgMail.send.mock.calls.at(-1)[0].html.match(/<a href="([^"]+)"[^>]*>Unsubscribe<\/a>/)[1];
  }

  const marketingRecordsOf = (user) =>
    prisma.consentRecord.findMany({ where: { userId: user.id, type: "marketing_email" }, orderBy: { createdAt: "asc" } });

  test("confirmed, stops marketing email; service email and push stay as they were", async () => {
    const user = await optedIn();
    const before = await preferencesOf(user);

    expect((await confirm(await linkInOfferTo(user))).status).toBe(200);

    expect(await preferencesOf(user)).toEqual({ ...before, notifMarketingEmail: false });
    expect((await notificationService.createNotification(user.id, OFFER)).emailSent).toBe(false);
    expect((await notificationService.createNotification(user.id, SEASON_ENDED)).emailSent).toBe(true);
  });

  test("records the marketing email consent as withdrawn by the unsubscribe link", async () => {
    const user = await optedIn();
    const link = await linkInOfferTo(user);

    await confirm(link, { "user-agent": "MailClient/2.0" });

    expect((await marketingRecordsOf(user)).at(-1)).toMatchObject({
      type: "marketing_email",
      version: config.consent.versions.marketing_email,
      granted: false,
      source: "unsubscribe_link",
      userAgent: "MailClient/2.0",
    });
  });

  test("followed again, or posted by the mail client too, records the withdrawal once", async () => {
    const user = await optedIn();
    const link = await linkInOfferTo(user);
    const recordsBefore = (await marketingRecordsOf(user)).length;

    await Promise.all([follow(link, "POST"), confirm(link)]);
    await confirm(link);

    expect((await marketingRecordsOf(user)).length).toBe(recordsBefore + 1);
  });

  test("opened by a mail scanner, records nothing and leaves the player opted in", async () => {
    const user = await optedIn();
    const link = await linkInOfferTo(user);
    const recordsBefore = (await marketingRecordsOf(user)).length;

    await Promise.all([fetch(link), fetch(link, { method: "HEAD" })]);

    expect((await preferencesOf(user)).notifMarketingEmail).toBe(true);
    expect((await marketingRecordsOf(user)).length).toBe(recordsBefore);
  });

  test("tampered with, records nothing and leaves the player opted in", async () => {
    const user = await optedIn();
    const link = await linkInOfferTo(user);
    const recordsBefore = (await marketingRecordsOf(user)).length;

    const res = await follow(link.slice(0, -1) + (link.endsWith("A") ? "B" : "A"));

    expect(res.status).toBe(400);
    expect((await preferencesOf(user)).notifMarketingEmail).toBe(true);
    expect((await marketingRecordsOf(user)).length).toBe(recordsBefore);
  });
});

describe("a link that isn't a good unsubscribe link changes nothing", () => {
  /** Follow `link` (built for `user`), and check it was refused with a page and nothing changed. */
  async function expectRefused(user, link, method = "GET") {
    const before = await preferencesOf(user);
    const res = await follow(link, method);
    expect(res.status).toBe(400);
    expect(res.contentType).toMatch(/text\/html/);
    expect(res.text).toContain(`href="${config.appUrl}/settings"`); // where to manage email instead
    expect(await preferencesOf(user)).toEqual(before);
  }

  test("one whose token was tampered with", async () => {
    const user = await createUser();
    const link = unsubscribeUrl(user.id, "service");
    // Swap the last character of the signature for another one
    const tampered = link.slice(0, -1) + (link.endsWith("A") ? "B" : "A");

    await expectRefused(user, tampered);
  });

  test("one whose token was tampered with, by one-click POST", async () => {
    const user = await createUser();
    const link = unsubscribeUrl(user.id, "service");

    await expectRefused(user, link.slice(0, -1) + (link.endsWith("A") ? "B" : "A"), "POST");
  });

  test("one sent 91 days ago, which has expired", async () => {
    const user = await createUser();

    await expectRefused(user, linkSent(91, user.id, "service"));
  });

  test("one carrying the player's access token in place of an unsubscribe token", async () => {
    const user = await createUser();
    const accessToken = await api.login(user.email);

    await expectRefused(user, `${server.url}/api/unsubscribe?token=${encodeURIComponent(accessToken)}`);
  });

  test("one with no token", async () => {
    const user = await createUser();

    await expectRefused(user, `${server.url}/api/unsubscribe`);
  });
});

test("an unsubscribe token doesn't sign anyone in", async () => {
  const user = await createUser();
  const token = new URL(unsubscribeUrl(user.id, "service")).searchParams.get("token");

  const res = await api.get("/users/me", { token });

  expect(res.status).toBe(401);
});
