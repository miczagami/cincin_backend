/**
 * What every notification email carries (#41): no open or click tracking, so links reach the
 * player as written and no tracking pixel reports when they read it.
 */
const mockSend = jest.fn(async () => [{ statusCode: 202 }]);
jest.mock("@sendgrid/mail", () => ({ setApiKey: jest.fn(), send: mockSend }));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn() },
  notification: { create: jest.fn(async () => ({ id: "notif-1" })), update: jest.fn() },
  pushToken: { findMany: jest.fn(async () => []) },
}));

const prisma = require("../src/config/database");
const config = require("../src/config");
const { captureConsole } = require("./captureConsole");
const notificationService = require("../src/services/notificationService");

const originalKey = config.email.sendgridApiKey;
let captured;

beforeEach(() => {
  jest.clearAllMocks();
  captured = captureConsole();
  config.email.sendgridApiKey = "SG.test";
});
afterEach(() => {
  captured.restore();
  config.email.sendgridApiKey = originalKey;
});

/** A player with every notification on, marketing email included. */
function player(prefs = {}) {
  return {
    id: "user-1", email: "taster@example.com",
    notifGameInvites: true, notifCellarClubActivity: true, notifSeasonReminders: true,
    notifPalateUpdates: true, notifWeeklyDigests: true, notifEmail: true, notifPush: true,
    notifMarketingEmail: true, notifMarketingPush: false,
    ...prefs,
  };
}

/** The message SendGrid was asked to send for a notification of `type`. */
async function emailFor(type) {
  prisma.user.findUnique.mockResolvedValue(player());
  const result = await notificationService.createNotification("user-1", { type, title: "Hello", body: "News for you." });
  expect(result.emailSent).toBe(true);
  return mockSend.mock.calls.at(-1)[0];
}

const SERVICE_EMAIL = "monthly_palate_wrapped";
const MARKETING_EMAIL = "marketing";
const ALWAYS_ON_EMAIL = "payment_failed";

describe("tracking", () => {
  test.each([SERVICE_EMAIL, MARKETING_EMAIL, ALWAYS_ON_EMAIL])("a %s email goes out with open and click tracking off", async (type) => {
    const msg = await emailFor(type);
    expect(msg.trackingSettings).toEqual({ clickTracking: { enable: false }, openTracking: { enable: false } });
  });
});

/** The href of the email's "Unsubscribe" link, or undefined when it has none. */
const unsubscribeLinkIn = (html) => html.match(/<a href="([^"]+)"[^>]*>Unsubscribe<\/a>/)?.[1];
const UNSUBSCRIBE_LINK = /^https:\/\/api\.test\/api\/unsubscribe\?token=[\w-]+\.[\w-]+\.[\w-]+$/;

describe("unsubscribing", () => {
  const originalApiUrl = config.apiUrl;
  beforeEach(() => { config.apiUrl = "https://api.test"; });
  afterEach(() => { config.apiUrl = originalApiUrl; });

  test.each([SERVICE_EMAIL, MARKETING_EMAIL])("a %s email carries an unsubscribe link to the API in its footer", async (type) => {
    const msg = await emailFor(type);
    expect(unsubscribeLinkIn(msg.html)).toMatch(UNSUBSCRIBE_LINK);
  });

  test.each([SERVICE_EMAIL, MARKETING_EMAIL])("a %s email carries List-Unsubscribe headers for one-click unsubscribe, to the same link", async (type) => {
    const msg = await emailFor(type);
    expect(msg.headers).toEqual({
      "List-Unsubscribe": `<${unsubscribeLinkIn(msg.html)}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  test("a notification email sent with a SendGrid template gives the template the unsubscribe link", async () => {
    process.env.SG_TEMPLATE_MONTHLY_WRAPPED = "d-wrapped";
    try {
      const msg = await emailFor(SERVICE_EMAIL);
      expect(msg.templateId).toBe("d-wrapped");
      expect(msg.dynamicTemplateData.unsubscribeUrl).toMatch(UNSUBSCRIBE_LINK);
      expect(msg.headers["List-Unsubscribe"]).toBe(`<${msg.dynamicTemplateData.unsubscribeUrl}>`);
    } finally {
      delete process.env.SG_TEMPLATE_MONTHLY_WRAPPED;
    }
  });

  // Billing and account messages reach the player whatever their settings, so there's nothing to
  // unsubscribe from
  test("an always-on email has no unsubscribe link and no List-Unsubscribe headers", async () => {
    const msg = await emailFor(ALWAYS_ON_EMAIL);
    expect(unsubscribeLinkIn(msg.html)).toBeUndefined();
    expect(msg.headers).toBeUndefined();
  });

  test("an always-on email sent with a SendGrid template gives it no unsubscribe link", async () => {
    process.env.SG_TEMPLATE_PAYMENT_FAILED = "d-payment";
    try {
      const msg = await emailFor(ALWAYS_ON_EMAIL);
      expect(msg.dynamicTemplateData).not.toHaveProperty("unsubscribeUrl");
    } finally {
      delete process.env.SG_TEMPLATE_PAYMENT_FAILED;
    }
  });

  test("an account email has no unsubscribe link and no List-Unsubscribe headers", async () => {
    await notificationService.sendAccountEmail("taster@example.com", {
      userId: "user-1", type: "password_reset", subject: "Reset your password", heading: "Reset your password",
      body: "Tap the button below.", actionUrl: "https://app.test/auth/forgot-password?token=abc", actionLabel: "Reset password",
    });
    const msg = mockSend.mock.calls.at(-1)[0];
    expect(unsubscribeLinkIn(msg.html)).toBeUndefined();
    expect(msg.headers).toBeUndefined();
  });
});

// A player who unsubscribes from marketing in SendGrid (its suppression group) is honoured by
// SendGrid itself: marketing email goes out in that group once one is configured
describe("the marketing suppression group", () => {
  const originalGroup = config.email.marketingUnsubscribeGroupId;
  afterEach(() => { config.email.marketingUnsubscribeGroupId = originalGroup; });

  test("a marketing email goes out in the configured suppression group", async () => {
    config.email.marketingUnsubscribeGroupId = 24680;
    const msg = await emailFor(MARKETING_EMAIL);
    expect(msg.asm).toEqual({ groupId: 24680 });
  });

  test("without a configured group, a marketing email goes out in none", async () => {
    config.email.marketingUnsubscribeGroupId = null;
    const msg = await emailFor(MARKETING_EMAIL);
    expect(msg).not.toHaveProperty("asm");
  });

  test.each([SERVICE_EMAIL, ALWAYS_ON_EMAIL])("a %s email goes out in no suppression group", async (type) => {
    config.email.marketingUnsubscribeGroupId = 24680;
    const msg = await emailFor(type);
    expect(msg).not.toHaveProperty("asm");
  });
});

describe("a club passing to the player (#50)", () => {
  const HANDED_OVER = {
    type: "club_handed_to_you",
    title: "You now run <b>Reds</b> & co",
    body: "<b>Reds</b> & co's admin has left, so the club has passed to you.",
    data: { clubId: "club-1" },
  };

  test("is emailed, with the club's name (which its admin chose) escaped, and a button to the club", async () => {
    prisma.user.findUnique.mockResolvedValue(player());

    const result = await notificationService.createNotification("user-1", HANDED_OVER);

    expect(result.emailSent).toBe(true);
    const { html } = mockSend.mock.calls.at(-1)[0];
    expect(html).toContain("You now run &lt;b&gt;Reds&lt;/b&gt; &amp; co");
    expect(html).not.toContain("<b>Reds</b>");
    expect(html).toContain(`${config.appUrl}/clubs/club-1`);
  });

  test("reaches a player who turned club notifications off in the app only", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifCellarClubActivity: false }));

    await notificationService.createNotification("user-1", HANDED_OVER);

    expect(prisma.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "club_handed_to_you", channel: "in_app" }),
    }));
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("isn't emailed to a player who turned notification emails off", async () => {
    prisma.user.findUnique.mockResolvedValue(player({ notifEmail: false }));

    const result = await notificationService.createNotification("user-1", HANDED_OVER);

    expect(result.emailSent).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

// Players choose the names that notifications carry (a season's name, a display name), so an
// email shows them as text: markup in one must not become part of mail sent from CinCin
describe("player-chosen text in an email", () => {
  test("a season_ended email shows its title and body escaped", async () => {
    prisma.user.findUnique.mockResolvedValue(player());

    const result = await notificationService.createNotification("user-1", {
      type: "season_ended",
      title: "<b>Reds</b> & Whites has ended!",
      body: "<b>Sam</b> & co wins with 42 points!",
      data: { clubId: "club-1", seasonId: "season-1" },
    });

    expect(result.emailSent).toBe(true);
    const { html } = mockSend.mock.calls.at(-1)[0];
    expect(html).toContain("&lt;b&gt;Reds&lt;/b&gt; &amp; Whites has ended!");
    expect(html).toContain("&lt;b&gt;Sam&lt;/b&gt; &amp; co wins with 42 points!");
    expect(html).not.toContain("<b>");
  });

  // game_invite has no builder of its own, so it stands for the generic email
  test.each([
    "game_invite", "monthly_palate_wrapped", "quarterly_summary", "season_end_report",
    "payment_failed", "club_membership_reduced",
  ])("a %s email shows its title and body escaped", (type) => {
    const html = notificationService.buildEmailHtml(type, {
      title: `<img src="https://evil.test/x.png"> & title`,
      body: `<a href="https://evil.test">Claim</a> & body`,
      data: {},
    });

    expect(html).toContain("&lt;img src=&quot;https://evil.test/x.png&quot;&gt; &amp; title");
    expect(html).toContain("&lt;a href=&quot;https://evil.test&quot;&gt;Claim&lt;/a&gt; &amp; body");
    expect(html).not.toMatch(/<img|<a href="https:\/\/evil/);
  });

  test("a season-end email shows the club and champion it is given escaped", () => {
    const html = notificationService.buildEmailHtml("season_end_report", {
      title: "Season over", body: "Results are in.",
      data: { clubName: "<i>Reds</i>", champion: "<i>Sam</i>", championScore: "<i>42</i>" },
    });

    expect(html).toContain("&lt;i&gt;Reds&lt;/i&gt;");
    expect(html).toContain("&lt;i&gt;Sam&lt;/i&gt;");
    expect(html).toContain("&lt;i&gt;42&lt;/i&gt; points");
    expect(html).not.toContain("<i>");
  });
});
