/**
 * Every event passes through scrubEvent (the SDK's beforeSend) before it leaves the API,
 * so players' personal data never reaches Sentry.
 */
const { scrubEvent } = require("../src/monitoring");

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1c2VyLTdmM2EiLCJ0eXBlIjoiYWNjZXNzIn0.c2lnbmF0dXJlLXNlY3JldA";
const ONFIDO_SDK_TOKEN = "eyJhbGciOiJFUzUxMiJ9.eyJhcHBsaWNhbnRfaWQiOiJhcHAtOTkifQ.b25maWRvLXNpZ25hdHVyZQ";

// An unhandled error on a signup request, as the SDK would build it before scrubbing
function sampleEvent() {
  return {
    event_id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    level: "error",
    platform: "node",
    environment: "production",
    transaction: "POST /api/auth/signup",
    message: "Sent to jane.doe@example.com",
    exception: {
      values: [
        {
          type: "PrismaClientValidationError",
          value: [
            "Invalid `prisma.user.create()` invocation:",
            "{ data: { email: \"jane.doe@example.com\", displayName: \"Jane Doe\", dateOfBirth: \"1990-05-14\",",
            "passwordHash: \"$2a$12$abcdefghijklmnopqrstuv\" } }",
            "Unknown argument `nickname`.",
          ].join("\n"),
          stacktrace: {
            frames: [
              {
                filename: "/app/src/services/authService.js",
                function: "signUp",
                lineno: 42,
                in_app: true,
                vars: { password: "hunter2-correct-horse", email: "jane.doe@example.com" },
              },
            ],
          },
        },
      ],
    },
    request: {
      method: "POST",
      url: "https://api.playcincin.com/api/auth/signup?invite=club-77&email=jane.doe%40example.com",
      query_string: "invite=club-77&email=jane.doe%40example.com",
      data: '{"email":"jane.doe@example.com","password":"hunter2-correct-horse","displayName":"Jane Doe","dateOfBirth":"1990-05-14"}',
      cookies: { session: "s3ss10n-c00k1e" },
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
        "content-type": "application/json",
        Authorization: `Bearer ${JWT}`,
        cookie: "session=s3ss10n-c00k1e",
        "stripe-signature": "t=1764400000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd",
        "x-sha2-signature": "a3f1c9e0d2b4f6a8c0e2d4f6a8b0c2e4d6f8a0b2c4e6d8f0a2b4c6e8d0f2a4b6",
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "203.0.113.7",
      },
      env: { REMOTE_ADDR: "203.0.113.7" },
    },
    user: {
      id: "user-7f3a",
      email: "jane.doe@example.com",
      username: "Jane Doe",
      ip_address: "203.0.113.7",
      geo: { city: "Sydney", country_code: "AU" },
    },
    tags: { ws_event: "game:join" },
    contexts: {
      runtime: { name: "node", version: "v22.23.5" },
      stripe: {
        raw: { type: "invalid_request_error", message: "No such customer: 'cus_Jane'" },
        event: {
          type: "checkout.session.completed",
          data: {
            object: {
              id: "cs_live_a1",
              customer_email: "jane.doe@example.com",
              customer_details: { name: "Jane Doe", email: "jane.doe@example.com", address: { line1: "12 Vine St" } },
            },
          },
        },
      },
    },
    extra: {
      onfido: {
        applicant: { id: "app-99", first_name: "Jane", last_name: "Doe", dob: "1990-05-14", address: { street: "12 Vine St" } },
        sdk_token: ONFIDO_SDK_TOKEN,
        report: { breakdown: { date_of_birth: { result: "clear" } }, properties: { date_of_birth: "1990-05-14" } },
      },
      onfidoError: `Onfido 422: {"first_name":"Jane","last_name":"Doe","dob":"1990-05-14"}`,
      stripeError: "Invalid API Key provided: sk_live_51NcInCinSecretKeyValue",
      webhookCheck: "Signature checked against whsec_CinCinWebhookSigningSecret",
      sendgridError: "POST https://api.sendgrid.com/v3/marketing/contacts/jane.doe%40example.com failed",
      pushToken: "fcm-APA91bHopaqueDeviceToken",
    },
    breadcrumbs: [
      { category: "console", level: "log", message: "[Email] Sent to jane.doe@example.com" },
      {
        category: "http",
        type: "http",
        data: { method: "POST", url: "https://api.eu.onfido.com/v3.6/sdk_token?referrer=app", status_code: 200 },
      },
      { category: "auth", message: `refreshed with Bearer ${JWT}` },
      { category: "onfido", message: `SDK token issued: ${ONFIDO_SDK_TOKEN}` },
    ],
  };
}

const scrubbed = () => JSON.stringify(scrubEvent(sampleEvent()));

test.each([
  ["emails", ["jane.doe@example.com", "jane.doe%40example.com"]],
  ["names", ["Jane Doe", '"Jane"', "Doe\""]],
  ["dates of birth", ["1990-05-14"]],
  ["auth tokens, passwords and cookies", [JWT, "hunter2-correct-horse", "s3ss10n-c00k1e", "$2a$12$abcdefghijklmnopqrstuv", "APA91bHopaqueDeviceToken"]],
  ["Onfido payloads and tokens", [ONFIDO_SDK_TOKEN, "12 Vine St", "app-99"]],
  ["Stripe payloads, keys and signatures", ["cus_Jane", "sk_live_51NcInCinSecretKeyValue", "whsec_CinCinWebhookSigningSecret", "5257a869e7ecebeda32affa62cdca3fa"]],
  ["request bodies and query strings", ["club-77", "referrer=app"]],
  ["client IPs and location", ["203.0.113.7", "Sydney"]],
  ["the Onfido webhook signature", ["a3f1c9e0d2b4f6a8c0e2d4f6a8b0c2e4"]],
])("scrubbing removes %s", (_kind, secrets) => {
  const json = scrubbed();
  for (const secret of secrets) expect(json).not.toContain(secret);
});

test("scrubbing drops console breadcrumbs, which can carry log lines about players", () => {
  const { breadcrumbs } = scrubEvent(sampleEvent());

  expect(breadcrumbs.map((crumb) => crumb.category)).toEqual(["http", "auth", "onfido"]);
});

test("scrubbing keeps what diagnosing the error needs", () => {
  const event = scrubEvent(sampleEvent());

  expect(event.user).toEqual({ id: "user-7f3a" });
  expect(event.exception.values[0].type).toBe("PrismaClientValidationError");
  expect(event.exception.values[0].value).toContain("Unknown argument `nickname`.");
  // A reader can see what was there: the key stays, its value is marked
  expect(event.exception.values[0].value).toContain("displayName: [Filtered]");
  expect(event.exception.values[0].stacktrace.frames[0]).toMatchObject({ filename: "/app/src/services/authService.js", lineno: 42 });
  expect(event.request).toMatchObject({ method: "POST", url: "https://api.playcincin.com/api/auth/signup" });
  expect(event.request.headers).toEqual({
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    "content-type": "application/json",
  });
  expect(event.breadcrumbs[0].data).toMatchObject({ method: "POST", url: "https://api.eu.onfido.com/v3.6/sdk_token", status_code: 200 });
  expect(event.tags).toEqual({ ws_event: "game:join" });
  expect(event.contexts.runtime).toEqual({ name: "node", version: "v22.23.5" });
  expect(event.transaction).toBe("POST /api/auth/signup");
});
