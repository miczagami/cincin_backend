/**
 * Every event passes through scrubEvent (the SDK's beforeSend) before it leaves the API,
 * so players' personal data never reaches Sentry.
 */
const { scrubEvent, sentryOptions } = require("../src/monitoring");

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

// Addresses joined with no space between them, as a list of recipients can be written: each one goes
test.each([
  ["an encoded comma", "sent to jane@ex.com%2Cbob@ex.org", "bob"],
  ["a plus sign", "to jane@ex.com+bob@ex.org", "bob"],
  ["a dot", "a@b.com.x@c.de", "c.de"],
])("scrubbing removes every address of a run joined by %s", (_joiner, text, second) => {
  const { message } = scrubEvent({ message: text });

  expect(message).toContain("[email]");
  expect(message).not.toContain(second);
});

test("scrubbing an address at the end of a sentence keeps the full stop after it", () => {
  expect(scrubEvent({ message: "Sent to jane@ex.com. Retrying" }).message).toBe("Sent to [email]. Retrying");
});

// A phone number or an IBAN goes wherever it is written, by its shape: a "+" or "0" and then 8 to 12
// digits, with single spaces or dashes between them, or an area code in brackets; two capitals, two
// digits and 11 to 30 capitals or digits
test.each([
  ["Call guest on 0412 345 678", "Call guest on [phone]"],
  ["Call guest on +61 412 345 678 now", "Call guest on [phone] now"],
  ["phone0412345678", "phone[phone]"],
  ["sms to +61412345678 failed", "sms to [phone] failed"],
  ["reached (02) 9876 5432 late", "reached [phone] late"],
  ["dial 0412-345-678", "dial [phone]"],
  ["payout to DE89370400440532013000 failed", "payout to [iban] failed"],
  ["payout to GB33BUKB20201555555555", "payout to [iban]"],
])("scrubbing removes a phone number or IBAN by its shape in %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test.each([
  ["an ID", "game cmx2a0pze01wexgl8tvbncas3 ended"],
  ["a time in milliseconds", "at 1764400000000 ms"],
  ["a long number holding a 0", "order 17640012345678 shipped"],
  ["a date", "on 2026-11-29 at 09:30"],
  ["a short number after 0", "retry 0 of 3, step 0123"],
])("scrubbing keeps %s that only holds digits", (_kind, text) => {
  expect(scrubEvent({ message: text }).message).toBe(text);
});

// Personal data written inside an error message, in the shapes Prisma echoes its arguments and logs use
test.each([
  ["a date of birth Prisma echoes as a Date", 'data: {\n  dateOfBirth: new Date("1990-02-03T00:00:00.000Z"),\n}', ["1990-02-03"]],
  ["an invalid date Prisma echoes", 'dateOfBirth: new Date("Invalid Date")', ["Invalid Date"]],
  ["a name under a plain name key", 'data: { name: "Alice Smith" }', ["Alice Smith"]],
  ["guest names in a list", 'guestPlayerNames: ["Bob Jones", "Carol"]', ["Bob Jones", "Carol"]],
  ["a single guest or player name", 'guestName: "Dave Grey", player_name=Erin', ["Dave Grey", "Erin"]],
  ["a bearer token after a colon", "Authorization: Bearer abcdef123456", ["abcdef123456"]],
  ["a bearer token after an equals sign", "authorization=Bearer abcdef123456", ["abcdef123456"]],
  ["a bearer token under a token key", "access_token: Bearer abcdef123456 for user-7f3a", ["abcdef123456"]],
  ["Onfido document numbers", '{"document_numbers":[{"type":"passport","value":"PA1234567"}]}', ["PA1234567"]],
  ["a quoted name holding escaped quotes", 'data: {\n  displayName: "Jane \\"JJ\\" Doe",\n}', ["JJ", "Doe"]],
  ["a single-quoted name holding an escaped quote", "lastName: 'O\\'Brien Smith'", ["Brien", "Smith"]],
  ["a bare name holding a space", "lookup failed name=Jane Doe for club", ["Jane", "Doe"]],
  ["a bare first name holding a space", "Onfido 422: first_name=Mary Ann", ["Ann"]],
  ["a bare date of birth holding spaces", "age check failed: dateOfBirth=12 April 1990", ["April", "1990"]],
  ["a bare address holding spaces", "Stripe 400: address=12 Vine St", ["Vine St"]],
  ["a bare phone number holding spaces", "SMS failed: phone=+61 400 123 456", ["400 123 456"]],
  ["a bare mobile number holding spaces", "SMS failed: mobile=+61 412 345 678", ["412 345 678"]],
  ["a bare tel number holding spaces", "SMS failed: tel=+61 412 345 678", ["412 345 678"]],
  ["a bare card number holding spaces", "Stripe 402: cardNumber=4242 4242 4242 4242 end", ["4242"]],
  ["a bare IBAN holding spaces", "payout failed: iban=DE89 3704 0044 0532 0130 00", ["3704", "0130"]],
  ["a bare account number holding spaces", "payout failed: accountNumber=12 3456 7890", ["3456", "7890"]],
  ["a bare bank account number holding spaces", "payout failed: bank_account_number=12 3456 7890", ["3456", "7890"]],
  ["a bare card holding spaces", "Stripe 402: card=4242 4242 4242 4242", ["4242"]],
  ["a card's security code", "Stripe 402: cvc=123, cvv=456", ["123", "456"]],
  ["a bare routing number or sort code holding spaces", "payout failed: routingNumber=110 000 000; sort_code=12 34 56", ["110", "34 56"]],
  ["a bare BSB holding a space", "payout failed: bsb=062 914", ["914"]],
  ["a bare password holding a space", "login failed: password=hunter2 hunter3", ["hunter3"]],
  ["a bare secret holding a space", "Onfido 401: client_secret=s3cr3t s4lt", ["s4lt"]],
  ["a bare password holding a semicolon", "login failed: password=hun;ter2x", ["ter2x"]],
  ["a bare password holding a closing parenthesis", "login failed: password=hun)ter2x", ["ter2x"]],
  ["a bare bank account holding spaces", "payout failed: bankAccount=12 3456 7890", ["3456", "7890"]],
  ["an account number whose key is two words", "payout failed: account number: 12 3456 7890", ["3456", "7890"]],
  ["a bare password written as pwd", "login failed: pwd=hunter2", ["hunter2"]],
  ["a bare password written as passwd, holding a space", "login failed: passwd=hunter2 hunter3", ["hunter2", "hunter3"]],
  ["a bare PIN", "card declined: pin=1234", ["1234"]],
  ["an API key under a header's name", "Onfido 401: x-api-key=live_abc123def", ["live_abc123def"]],
  ["a name under a key that ends in -name", "lookup failed: x-name=Jane Citizen", ["Jane", "Citizen"]],
  ["a name under a key of words, one of them name", "lookup failed: name of guest: Jane Citizen", ["Jane", "Citizen"]],
  ["a name under a key of words, another of them a token's", "lookup failed: token name: Jane Citizen", ["Jane", "Citizen"]],
])("scrubbing removes %s from message text", (_shape, text, secrets) => {
  const { message } = scrubEvent({ message: text });

  for (const secret of secrets) expect(message).not.toContain(secret);
  expect(message).toContain("[Filtered]");
});

// Where a value in text ends can't be told from the text, so a sensitive key's value is filtered to
// the end of its line, whatever it holds: a list, a quoted name with more after it, brackets
test.each([
  ["a name after a bracketed prefix", "lookup failed: name=[guest] Jane Citizen", "lookup failed: name=[Filtered]"],
  ["a quoted name with more names after it", 'guestPlayerNames="Jane Citizen", Bob Smith', 'guestPlayerNames="[Filtered]'],
  ["a list holding a bracket in a quoted value", '{"guestPlayerNames":["Jane ] Citizen","Bob Smith"]}', '{"guestPlayerNames":[Filtered]'],
  ["a list of quoted names", '"guestPlayerNames":["Jane Citizen","Bob Smith"]', '"guestPlayerNames":[Filtered]'],
  ["a comma list of names", "guestPlayerNames=Jane Citizen,Bob Smith", "guestPlayerNames=[Filtered]"],
  ["a comma list in parentheses", "create(guestPlayerNames: Jane Citizen, Bob Smith) failed", "create(guestPlayerNames: [Filtered]"],
  ["a PIN with a bracketed note after it", "pin=1234 (attempt 2)", "pin=[Filtered]"],
  ["a name holding brackets", "name=Jane (JC) Citizen", "name=[Filtered]"],
  ["an object three deep", 'address: { home: { street: { line1: "12 Vine St" } }, city: "Sydney" }', "address: [Filtered]"],
  ["a list under a token key", 'token: ["abc", "def ghi"]', "token: [Filtered]"],
  ["a quoted token holding a space", 'token: "abc def"', 'token: "[Filtered]"'],
])("a sensitive key's value in text runs to the end of its line: %s", (_shape, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A value that runs on to the lines after it goes with them: after a value that ends in a comma or
// opens a bracket, the next line, and any line after that starts with a space or a "-" as a list's do
test.each([
  ["a comma list on lines", "names=Jane Citizen, \nBob Smith,\nCarol White\nretrying", "names=[Filtered]\nretrying"],
  ["a list of lines that start with a dash", "names:\n- Jane Citizen\n- Bob Smith\nretrying", "names:[Filtered]\nretrying"],
  ["a list of lines under a key with nothing after it", "names:\n  - Jane Citizen\n  - Bob Smith\nretrying", "names:[Filtered]\nretrying"],
  ["a list of indented lines", 'guestPlayerNames: [\n  "Jane Citizen",\n  "Bob Smith"\n]\nretrying', "guestPlayerNames: [Filtered]\n]\nretrying"],
  ["an object of indented lines", "address: {\n\tstreet: 12 Vine St\n\tcity: Sydney\n}", "address: [Filtered]\n}"],
  ["lines apart by a carriage return", "names=Jane Citizen,\r\n  Bob Smith\r\nretrying", "names=[Filtered]\r\nretrying"],
  ["a list's next line past a blank line", "guestPlayerNames=Jane Citizen,\n\nBob Smith", "guestPlayerNames=[Filtered]"],
  ["a list whose lines start with its comma", "names = ['Jane Citizen'\n, 'Bob Smith'\n, 'Carol White']\nretrying", "names = [Filtered]\nretrying"],
])("a value that runs on to the lines after it goes with them: %s", (_shape, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// After any value, the lines after it that start with a space, a tab or a "-" go with it, past any
// blank lines, as an address or a YAML block written over lines does
test.each([
  ["an address over lines", "address: 1 Main St\n  Sydney NSW 2000\nstatus: retrying", "address: [Filtered]\nstatus: retrying"],
  ["names over lines", "names: Jane Citizen\n  Bob Smith", "names: [Filtered]"],
  ["a line after a blank line", "address: 1 Main St\n\n  Sydney NSW 2000\nretrying", "address: [Filtered]\nretrying"],
  ["a stack after a value", "name=Jane Citizen\n    at lookup (/app/src/x.js:1:2)", "name=[Filtered]"],
  ["a stack after a number with no separator", "phone 2FA setup failed\n    at setup (/app/src/x.js:1:2)", "phone [Filtered]"],
  ...["|", ">", "|-", ">-"].map((block) => [`a YAML block ${block}`, `secret: ${block}\n  line1 s3cr3t\nnext: 1`, "secret: [Filtered]\nnext: 1"]),
])("the indented lines after a value go with it: %s", (_shape, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test.each([
  ["a line that isn't indented after blank lines", "names=Jane\n\nretrying", "names=[Filtered]\n\nretrying"],
])("the lines after %s stay", (_shape, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test.each([
  ["a newline", "name=Jane Doe\nretrying in 5s", "name=[Filtered]\nretrying in 5s"],
  ["a carriage return", "name=Jane Doe\r\nretrying in 5s", "name=[Filtered]\r\nretrying in 5s"],
])("a line after a sensitive key's line, after %s, stays", (_end, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A key with an index or a key in brackets after it, as a query string or a flattened object writes it
test.each([
  ["guestPlayerNames[]=Jane&guestPlayerNames[]=Bob", "guestPlayerNames[]=[Filtered]"],
  ["guestPlayerNames[1]=Bob Smith", "guestPlayerNames[1]=[Filtered]"],
  ['guestPlayerNames.1: "Bob Smith"', 'guestPlayerNames.1: "[Filtered]"'],
  ['{"guestPlayerNames.1": "Bob Smith"}', '{"guestPlayerNames.1": "[Filtered]'],
  ["name[first]=Jane&name[last]=Citizen", "name[first]=[Filtered]"],
  ["phone[0]=+61 412 345 678", "phone[0]=[Filtered]"],
  ["user[phone]=+61 412 345 678", "user[phone]=[Filtered]"],
  ["names[ 1 ]=Bob Smith", "names[ 1 ]=[Filtered]"],
  ["user['first name']=Jane", "user['first name']=[Filtered]"],
  ["guestPlayerNames%5B%5D=Jane%20Citizen", "guestPlayerNames%5B%5D=[Filtered]"],
  ["guestPlayerNames%5b0%5d=Jane%20Citizen", "guestPlayerNames%5b0%5d=[Filtered]"],
  ["user%5Bphone%5D=0412345678", "user%5Bphone%5D=[Filtered]"],
  ["name%3DJane%20Citizen", "name%3D[Filtered]"],
  ["password%3dhunter2", "password%3d[Filtered]"],
  ["displayName%3A%20Jane", "displayName%3A[Filtered]"],
  ["user%5Bcell%5D=abc", "user%5Bcell%5D=[Filtered]"],
])("scrubbing removes the value after an indexed key in %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A key can start straight after a URL-encoded character, as an encoded query string or message writes it
test.each([
  ["q=a%26password=hunter2", "q=a%26password=[Filtered]"],
  ["msg=Reset%20failed%2C%20password=hunter2", "msg=Reset%20failed%2C%20password=[Filtered]"],
  ["error=Invalid%20password: hunter2", "error=Invalid%20password: [Filtered]"],
  ["GET /cb?next=%2Flogin%3Fpassword%3Dhunter2", "GET /cb?next=%2Flogin%3Fpassword%3D[Filtered]"],
  ["a=1%26password%3Dhunter2", "a=1%26password%3D[Filtered]"],
])("scrubbing removes the value after a key straight after a URL-encoded character in %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A key in a dotted path is sensitive when any part of the path is ("card.number"), and a key can
// start with a digit after a dot ("user.2fa_secret")
test.each([
  ["user.2fa_secret=abc123", "user.2fa_secret=[Filtered]"],
  ["config.3ds_token: tok_abc", "config.3ds_token: [Filtered]"],
  ["x.12fa_secret=abc123", "x.12fa_secret=[Filtered]"],
  ["card.number: 4242 4242 4242 4242", "card.number: [Filtered]"],
  ["cards[0].number=4242424242424242", "cards[0].number=[Filtered]"],
  ["bank.account.number=12345678", "bank.account.number=[Filtered]"],
  ["phone.number: 0412 345 678", "phone.number: [Filtered]"],
  ["address.line1=12 Vine St", "address.line1=[Filtered]"],
  ["user.address.street=12 Vine St", "user.address.street=[Filtered]"],
  ["dob.year=1990", "dob.year=[Filtered]"],
  ["name.first=Jane&name.last=Citizen", "name.first=[Filtered]"],
  ["password.value=hunter2", "password.value=[Filtered]"],
  ['{"card.number": "4242 4242"}', '{"card.number": "[Filtered]'],
])("scrubbing removes the value under a key in a dotted path in %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// Command-line options and keys that start with a digit, as a failed command or a provider writes them
test.each([
  ["--password=hunter2", ["hunter2"]],
  ["-password=hunter2", ["hunter2"]],
  ["pg_dump --password=hunter2 failed", ["hunter2"]],
  ["--token=abc123", ["abc123"]],
  ["--api-key=abc123", ["abc123"]],
  ["--name=Jane Doe", ["Jane", "Doe"]],
  ["--card-number=4242 4242", ["4242"]],
  ["[--pin=1234]", ["1234"]],
  ["2fa_secret=abc123", ["abc123"]],
  ["3ds_token=tok_abc", ["tok_abc"]],
])("scrubbing removes the value in %s", (text, secrets) => {
  const { message } = scrubEvent({ message: text });

  for (const secret of secrets) expect(message).not.toContain(secret);
  expect(message).toContain("[Filtered]");
});

// Phone, account and PIN keys as they are spelled in the wild, in text and under object keys. A key
// written as two words apart is read as one ("Phone number" is phonenumber).
const SPELLINGS = [
  ["phoneNumber", "+61 412 345 678"],
  ["phone_number", "+61 412 345 678"],
  ["mobileNumber", "+61 412 345 678"],
  ["mobile_phone", "+61 412 345 678"],
  ["telephone", "+61 412 345 678"],
  ["cell", "+61 412 345 678"],
  ["contactNumber", "+61 412 345 678"],
  ["contactMobile", "+61 412 345 678"],
  ["Mobile Number", "+61 412 345 678"],
  ["Phone number", "+61 412 345 678"],
  ["accountNo", "12 3456 7890"],
  ["acct", "12 3456 7890"],
  ["account no", "12 3456 7890"],
  ["account  number", "12 3456 7890"],
  ["Bank account", "12 3456 7890"],
  ["Sort code", "12 34 56"],
  ["Routing number", "110 000 000"],
  ["pinNumber", "1234"],
  ["pin_no", "1234"],
  ["userPin", "1234"],
  ["PIN code", "1234"],
  ["mobile_no", "+61 412 345 678"],
  ["mobilenumber", "+61 412 345 678"],
  ["contactmobile", "+61 412 345 678"],
  ["homePhone", "+61 412 345 678"],
  ["workPhone", "+61 412 345 678"],
  ["guardianMobileNumber", "+61 412 345 678"],
  ["pinnumber", "1234"],
  ["pinno", "1234"],
  ["userpin", "1234"],
  ["loginPin", "1234"],
  ["pin", "12 34"],
  ["userPINCode", "1234"],
  ["userPINNumber", "1234"],
  ["account", "12 3456 7890"],
  ["acct_no", "12 3456 7890"],
  ["acctNumber", "12 3456 7890"],
  ["savingsAccountNo", "12 3456 7890"],
  ["playerName", "Jane Doe"],
  ["guestName", "Jane Doe"],
  ["guestPlayerNames", "Jane Doe"],
  ["hostName", "Jane Doe"],
  ["host_name", "Jane Doe"],
  ["accountName", "Jane Doe"],
  ["clubAccountName", "Jane Doe"],
  ["hostNames", "Jane Doe"],
  ["memberNames", "Jane Doe"],
  ["nicknames", "Jane Doe"],
  ["nickname", "Jane Doe"],
  ["guestplayernames", "Jane Doe"],
  ["adminName", "Jane Doe"],
  ["contactName", "Jane Doe"],
  ["club_owner_name", "Jane Doe"],
  ["passcode", "1234"],
  ["userPasscode", "two words"],
  ["otp", "123456"],
  ["smsOtp", "123456"],
  ["otp_code", "123456"],
  // Any key of names, and any key with phone or mobile in it, plural or numbered
  ...["names", "userNames", "firstNames", "lastNames", "displayNames", "fullNames", "participantNames", "customerNames",
    "teamNames", "winnerNames", "profileNames", "guestPlayerNames2"].map((key) => [key, "Jane Doe"]),
  ...["phoneNumbers", "phone_num", "phoneNum", "phone1", "phones", "phoneE164", "telephoneNo", "mobileNumbers", "mobile1",
    "mobile_num", "microphone_number", "user_cell no", "homeTel number", "Telephone no", "Phone num"].map((key) => [key, "+61 412 345 678"]),
  // Keys of a secret, plural or numbered
  ["tokens", "abc123"],
  ["token1", "abc123"],
  ["apiKeys", "abc123"],
  ["pins", "1234"],
  ["pin2", "1234"],
  ["PIN num", "1234"],
  ["emails", "jane"],
  ["passwords2", "hunter2"],
  ["secrets", "s3cr3t"],
  ["Secret key", "s3cr3t"],
  ["addresses2", "12 Vine St"],
  ["accountNumbers", "12 3456 7890"],
  // Codes and keys
  ...["Security code", "Verification code", "Auth code", "Reset code", "Recovery code", "Access code", "securityCode",
    "verificationCode", "inviteCodes", "code"].map((key) => [key, "481516"]),
  ...["Access key", "Private key", "accessKey", "private_key", "signingKeys"].map((key) => [key, "k3y-abc"]),
];
const lastPart = (value) => value.split(" ").at(-1);

test.each(SPELLINGS)("scrubbing removes a value written in text after %s", (key, value) => {
  for (const text of [`SMS failed: ${key}=${value}`, `SMS failed: ${key}: ${value}`]) {
    const { message } = scrubEvent({ message: text });
    expect(message).not.toContain(lastPart(value));
    expect(message).toContain("[Filtered]");
  }
});

test.each(SPELLINGS)("scrubbing removes a value under the object key %s", (key, value) => {
  expect(JSON.stringify(scrubEvent({ extra: { [key]: value } }).extra)).not.toContain(lastPart(value));
});

// Keys that only look like a sensitive one keep their values, in text and under an object key, as
// the app's own scrubber keeps them
const KEPT_KEYS = ["mobileApp", "mobile_os", "phoneModel", "cellular", "telemetry", "spin", "spinner", "pinot", "accountType",
  "fileName", "modelName", "eventName", "bottleName", "hotpot", "bottleNames", "fileNames", "modelNames", "eventNames", "namespace",
  "errorCode", "statusCode", "httpCode", "gameCode", "countryCode", "keyCode", "primaryKey", "foreignKey", "sortKey", "cacheKey",
  "statusCodes", "Status code", "Error code", "server_name", "serverName"];

test.each(KEPT_KEYS)("scrubbing keeps a value under %s, in text and under an object key", (key) => {
  expect(scrubEvent({ message: `Render (${key}=on, attempt 2)` }).message).toBe(`Render (${key}=on, attempt 2)`);
  expect(scrubEvent({ extra: { [key]: "on" } }).extra).toEqual({ [key]: "on" });
});

test("keys that only start with mobile keep their values, and each other's", () => {
  const text = "Startup (mobileApp=v2 mobile_os=iOS cellular=4g)";
  expect(scrubEvent({ message: text }).message).toBe(text);
});

// A quoted key can be any number of words, run together as one key
test.each([
  ['payout failed: {"Bank Account Number": "12 3456 7890"}', ["3456", "7890"]],
  ["SMS failed: { 'Mobile Phone Number': '+61 412 345 678' }", ["345 678"]],
  ['card declined: {"user pin code": "1234"}', ["1234"]],
  ['age check failed: {"date of birth": "12 April 1990"}', ["April", "1990"]],
  // Sensitive whatever words come after it
  ['SMS failed: {"Customer Phone Number Here": "0412 345 678"}', ["345 678"]],
  ['card declined: {"Your PIN Please": "1234"}', ["1234"]],
  ['payout failed: {"Account Of The Customer": "12 3456 7890"}', ["3456"]],
  ['lookup failed: {"name of guest": "Jane Citizen"}', ["Jane", "Citizen"]],
  // A quoted key ends at its closing quote, so a word that parts a bare key from its value is a word of it
  ['{"Error on password": "hunter2"}', ["hunter2"]],
  ['{"Details on card": "4242 4242 4242 4242"}', ["4242"]],
  ['{"Contact is name": "Jane Citizen"}', ["Jane", "Citizen"]],
])("scrubbing removes the value under a quoted key of many words in %s", (text, secrets) => {
  const { message } = scrubEvent({ message: text });

  for (const secret of secrets) expect(message).not.toContain(secret);
  expect(message).toContain("[Filtered]");
});

// A quoted key straight after another key's separator is read from its own quote, as Prisma's
// "Unknown arg" errors write it; a quote can be escaped (JSON inside a string) or a backtick, and a
// key can be in brackets
test.each([
  ['Unknown arg: "name": "Jane Citizen"', 'Unknown arg: "name": "[Filtered]"'],
  ["error: 'password': hunter2", "error: 'password': [Filtered]"],
  ['reason: "Bank Account Number": 12 3456', 'reason: "Bank Account Number": [Filtered]'],
  ['{\\"password\\":\\"hunter2\\"}', '{\\"password\\":\\"[Filtered]'],
  ['"body":"{\\"guestName\\":\\"Jane Citizen\\"}"', '"body":"{\\"guestName\\":\\"[Filtered]'],
  ["`password`: hunter2", "`password`: [Filtered]"],
  ["[password]=hunter2", "[password]=[Filtered]"],
])("scrubbing removes the value under the key quoted or in brackets in %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A key of up to five words before its separator, one of them in brackets, is sensitive when any
// word is, or any two words side by side run together
test.each([
  ["Your password is: hunter2", ["hunter2"]],
  ["password was: hunter2", ["hunter2"]],
  ["Card holder: Jane Citizen", ["Jane"]],
  ["Invalid phone format: 0412 345 678", ["345"]],
  ["Username taken: janecitizen", ["janecitizen"]],
  ["Password attempt: hunter2", ["hunter2"]],
  ["Token value: abc123", ["abc123"]],
  ["Password for jane@x.com: hunter2", ["hunter2", "jane"]],
  ["Password (old): hunter2", ["hunter2"]],
  ["Name of guest: Jane", ["Jane"]],
  ["Error in name field: Jane", ["Jane"]],
  ["Guest name already taken: Jane", ["Jane"]],
  ["The first user name given here: Jane", ["Jane"]],
  ["Password for the old user: hunter2", ["hunter2"]],
  ["The sort code we got: 12 34 56", ["34 56"]],
  ["x failed: payment method details=hunter2", ["hunter2"]],
  ['{"Billing Details": "12 Vine St"}', ["Vine"]],
])("scrubbing removes the value after a key of many words: %s", (text, secrets) => {
  const { message } = scrubEvent({ message: text });

  for (const secret of secrets) expect(message).not.toContain(secret);
  expect(message).toContain("[Filtered]");
});

// After a key, "is", "was", "on", "=>" or "->" parts it from its value as ":" or "=" do
test.each([
  ["pin was 1234", "pin was [Filtered]"],
  ["password was hunter2", "password was [Filtered]"],
  ["PIN code is 1234", "PIN code is [Filtered]"],
  ["the token is: abc123", "the token is: [Filtered]"],
  ["my phone is 0412 345 678", "my phone is [Filtered]"],
  ["phone number is 0412 345 678", "phone number is [Filtered]"],
  ["Call guest name on 0412 345 678", "Call guest name on [Filtered]"],
  ["password -> hunter2", "password -> [Filtered]"],
  ["password => hunter2", "password => [Filtered]"],
])("scrubbing removes the value after a key and a word or arrow that parts it: %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// Words before a ":" are a key when any of them, or all of them run together, is a key, so a
// label whose first word is one goes ("Password reset: ..."), as a "card holder: ..." would
test.each([
  "Session expired: please sign in again",
])("scrubbing keeps %s", (text) => {
  expect(scrubEvent({ message: text }).message).toBe(text);
});

test.each([
  ["Request failed with status code: 500", "Request failed with status code: 500"],
  ["Prisma: foreign key: games_hostId_fkey", "Prisma: foreign key: games_hostId_fkey"],
])("scrubbing keeps a code or key that only looks like a secret's after other words: %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test("a private key goes whole", () => {
  expect(scrubEvent({ message: "Private key: -----BEGIN PRIVATE KEY----- MIIEvQIBADAN" }).message).toBe("Private key: [Filtered]");
});

test.each([
  ["card holder: Jane Citizen", "card holder: [Filtered]"],
  ["Account holder: Jane Citizen", "Account holder: [Filtered]"],
  ["Address book: 12 Vine St", "Address book: [Filtered]"],
  ["mobile contacts: +61 412 345 678", "mobile contacts: [Filtered]"],
])("scrubbing removes the value after a key of words whose first is a key: %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A word that starts like a number or an IBAN ends a key's words, but when no number is the key's
// value, its separator after that word still parts it from the value
test.each([
  ["password DE89: SECRETZ", "password [Filtered]"],
  ["name DE89 x: Jane Citizen", "name DE89 x: [Filtered]"],
  ["password 2: hunter2", "password [Filtered]"],
])("scrubbing removes the value after a key with a word like a number in it: %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// The keys of two words the app's scrubber knows, each read as one key
test.each([
  "phone number", "cell number", "cell no", "tel number", "tel no", "card number", "account number", "sort code",
  "routing number", "birth date", "api key", "pin code", "pin no", "pin number", "mobile no", "mobile number",
  "account no", "acct no", "otp code", "player name", "guest name", "host name", "account name", "member name",
  "player names", "guest names",
])("scrubbing removes the value after the key of two words %s", (key) => {
  expect(scrubEvent({ message: `lookup failed: ${key}: X7Q9` }).message).toBe(`lookup failed: ${key}: [Filtered]`);
});

// Read as its second word, a key of two words is a name, so the name's value runs to its delimiter
test("a key of two words whose second word is a name filters the whole name", () => {
  expect(scrubEvent({ message: "session name: Jane Citizen, retrying" }).message).toBe("session name: [Filtered]");
});

// Written with no separator, a number straight after its key is still the number: from it to the end
// of the line goes. After a phone word any number does ("mobile 5G" goes too), after an "iPhone"
// only a phone number; an IBAN starts with letters
test.each([
  ["an account number", "payout failed: account number 12 3456 7890 with no separator", "payout failed: account number [Filtered]"],
  ["a phone number", "SMS failed: Mobile Number +61 412 345 678 unreachable", "SMS failed: Mobile Number [Filtered]"],
  ["a number after a key of one word", "payout failed: accountNumber 12 3456 7890 now", "payout failed: accountNumber [Filtered]"],
  ["a number after phone", "SMS failed: phone 0412 345 678 unreachable", "SMS failed: phone [Filtered]"],
  ["a number after tel", "SMS failed: tel +61 412 345 678 unreachable", "SMS failed: tel [Filtered]"],
  ["a number after mobile", "SMS failed: Mobile 0412 345 678 unreachable", "SMS failed: Mobile [Filtered]"],
  ["a number after mobile phone", "SMS failed: mobile phone 0412 345 678 unreachable", "SMS failed: mobile phone [Filtered]"],
  ["a number after mobile no.", "SMS failed: mobile no. 0412 345 678 unreachable", "SMS failed: mobile no. [Filtered]"],
  ["a number after account", "payout failed: account 12 3456 7890 now", "payout failed: account [Filtered]"],
  ["a number after bank account", "payout failed: bank account 12 3456 7890 now", "payout failed: bank account [Filtered]"],
  ["a number after pin", "declined, pin 1234 entered", "declined, pin [Filtered]"],
  ["a phone number of six digits alone", "SMS failed: phone 123456 unreachable", "SMS failed: phone [Filtered]"],
  ["a short number that starts with 0 after phone", "SMS failed: phone 0412 unreachable", "SMS failed: phone [Filtered]"],
  ["a number after phones", "SMS failed: phones 0412 345 678 unreachable", "SMS failed: phones [Filtered]"],
  ["a number after a document number", "check failed: document number 12345678 rejected", "check failed: document number [Filtered]"],
  ["any number after a phone number key", "SMS failed: phone number 1234 (attempt 2)", "SMS failed: phone number [Filtered]"],
  ["a short number after phone", "phone 12345", "phone [Filtered]"],
  ["a short number after mobile phone", "mobile phone 1234 (attempt 2)", "mobile phone [Filtered]"],
  ["a count after phone", "phone 12345 retries", "phone [Filtered]"],
  ["a second factor after phone", "phone 2FA setup failed", "phone [Filtered]"],
  ["a network after mobile", "slow on mobile 5G network", "slow on mobile [Filtered]"],
  ["a network after Mobile", "Mobile 4G lost", "Mobile [Filtered]"],
  ["a browser's version after mobile", "Safari mobile 17.2 crashed", "Safari mobile [Filtered]"],
  ["a count after phone and a full stop", "Called phone. 3 retries", "Called phone. [Filtered]"],
  ["a phone number with its area code in brackets", "phone (02) 9876 5432", "phone [Filtered]"],
  ["a number after cell", "cell 0412 345 678", "cell [Filtered]"],
  ["a number after phone nr", "phone nr 0412", "phone nr [Filtered]"],
  ["a number after acct", "acct 12 3456", "acct [Filtered]"],
  ["a number after card", "card 4242 4242 4242 4242", "card [Filtered]"],
  ["a number after cvv", "cvv 123", "cvv [Filtered]"],
  ["a number after cvc", "cvc 123", "cvc [Filtered]"],
  ["a number after bsb", "bsb 062 000", "bsb [Filtered]"],
  ["an IBAN after iban", "iban DE89370400440532013000", "iban [Filtered]"],
  ["an IBAN holding spaces after iban", "iban DE89 3704", "iban [Filtered]"],
  ["an IBAN after IBAN", "IBAN GB33BUKB20201555555555", "IBAN [Filtered]"],
  ["an IBAN after account", "account DE89370400440532013000", "account [Filtered]"],
  ["a one-time code after otp", "otp 482913", "otp [Filtered]"],
  ["a code after code", "code 482913", "code [Filtered]"],
  ["a code after verification code", "verification code 482913", "verification code [Filtered]"],
  ["a code after security code", "security code 123", "security code [Filtered]"],
  ["a code after auth code", "auth code 4821", "auth code [Filtered]"],
  ["a PIN after pin code", "pin code 1234", "pin code [Filtered]"],
  ["a phone number after iPhone", "iPhone +61 412 345 678 Jane Citizen", "iPhone [Filtered]"],
  ["a phone number after an iPhone in a sentence", "crash on iPhone 0412 345 678 for Jane Citizen", "crash on iPhone [Filtered]"],
])("scrubbing removes %s written straight after its key, and the rest of its line", (_kind, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// Words that only look like a sensitive key stay
test.each([
  ["spin", "spin=12"],
  ["pinot", "pinot=Noir"],
  ["a word before a key", "the room 12 is free"],
  ["a user agent's version after a word", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"],
  ["a phone's model number", "crash on iPhone 15 Pro"],
  ["a phone's model number, and the line after it", "crash on iPhone 15 Pro\nretrying in 5s"],
  ["a count after a word that only holds pin", "ping 3 times"],
  ["a status code", "Request failed with status code 500"],
  ["an error code", "Prisma error code 2002 raised"],
  ["a version after a full stop", "upgraded to v. 18 today"],
])("scrubbing keeps %s", (_kind, text) => {
  expect(scrubEvent({ message: text }).message).toBe(text);
});

// A bare personal value runs past any delimiter to the end of its line
test.each([
  ["an ampersand", "name=Jane Doe&club=club-77", "name=[Filtered]"],
  ["a comma", "name=Jane Doe, in club-77", "name=[Filtered]"],
  ["a semicolon", "name=Jane Doe; in club-77", "name=[Filtered]"],
  ["a closing brace", "{ name: Jane Doe } in club-77", "{ name: [Filtered]"],
  ["a closing parenthesis", "(name=Jane Doe) in club-77", "(name=[Filtered]"],
  ["the end of the line", "name=Jane Doe\nUnknown argument `nickname`.", "name=[Filtered]\nUnknown argument `nickname`."],
  ["a semicolon straight after its first word", "name=Jane;club=club-77", "name=[Filtered]"],
])("a bare name runs past %s to the end of its line", (_delimiter, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A bare password runs on as a name does
test("a bare password runs past an ampersand to the end of its line", () => {
  expect(scrubEvent({ message: "login failed: password=hun;ter2&next=/home" }).message)
    .toBe("login failed: password=[Filtered]");
});

// A bare password inside parentheses runs on past them, as a ")" can be part of it
test.each([
  ["a one-word password", "login(password=hunter2) failed for user-7f3a", "login(password=[Filtered]"],
  ["a password holding a space", "login(password=two words) failed for user-7f3a", "login(password=[Filtered]"],
  ["a secret", "auth(client_secret=s3cr3t) failed for user-7f3a", "auth(client_secret=[Filtered]"],
])("%s inside parentheses runs to the end of its line", (_kind, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test("a key with nothing after it filters the rest of its line, keys after it with it", () => {
  expect(scrubEvent({ message: "login failed: name=&password=hunter2" }).message).toBe("login failed: name=[Filtered]");
});

// A key with nothing after it on its line has its value on the next line that has text, whatever
// that line holds, as a key written over lines does ("password:\nhunter2"): a key there goes with it
test("a key with nothing after it on its line filters the next line, a key there with it", () => {
  expect(scrubEvent({ message: "login failed: name=\npassword=hunter2" }).message).toBe("login failed: name=[Filtered]");
});

test.each([
  ["password:\nhunter2", "password:[Filtered]"],
  ["password=\nhunter2", "password=[Filtered]"],
  ["password:\r\nhunter2", "password:[Filtered]"],
  ['"password":\n"hunter2"', '"password":[Filtered]'],
  ["phone:\n0412 345 678", "phone:[Filtered]"],
  ["phone:\r\n+61 412 345 678", "phone:[Filtered]"],
  ["name:\n\nJane Doe", "name:[Filtered]"],
  ["token:\n\nabc123", "token:[Filtered]"],
  ["address:\n12 Vine St", "address:[Filtered]"],
  ["password:\n\n\n  hunter2", "password:[Filtered]"],
])("a value on the line after its key goes: %j", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test("a name on the line after its key in an error goes", () => {
  const { message } = scrubEvent({ message: "Error: invalid displayName:\nJane Citizen\n    at check (/app/src/x.js:1:2)" });

  expect(message).toContain("[Filtered]");
  expect(message).not.toContain("Jane");
});

// The separator can come on the line after the key, and any space after it, a no-break space too
test.each([
  ["password\n= hunter2", "password\n= [Filtered]"],
  ["phone \n: 0412 345 678", "phone \n: [Filtered]"],
  ["password:\u00a0hunter2", "password:\u00a0[Filtered]"],
  ["password =\u00a0hunter2", "password =\u00a0[Filtered]"],
])("a separator after a line break, or before a no-break space, still parts a key from its value: %j", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// Card and bank values run on as a name does
test.each([
  ["card", "card=visa;club=club-77", "card=[Filtered]"],
  ["IBAN", "iban=DE89 3704;club=club-77", "iban=[Filtered]"],
  ["card number", "lookup(cardNumber=4242 4242) failed for user-7f3a", "lookup(cardNumber=[Filtered]"],
])("a bare %s runs past its delimiter to the end of its line", (_kind, text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

// A token or a one-time code runs to the end of its line, as any other value does: it can be
// written with spaces ("otp: 123 456")
test.each([
  ["refresh failed: refresh_token=abc123 for user-7f3a", "refresh failed: refresh_token=[Filtered]"],
  ["Sign-in failed (otp=123456 expired)", "Sign-in failed (otp=[Filtered]"],
  ["Sign-in failed: otp_code=123-456 for user-7f3a", "Sign-in failed: otp_code=[Filtered]"],
  ["token: abc def", "token: [Filtered]"],
  ["apiKey=abc def", "apiKey=[Filtered]"],
  ["otp: 123 456; then", "otp: [Filtered]"],
  ["otp code: 1234 5678;", "otp code: [Filtered]"],
  ["tokens=abc123, def456", "tokens=[Filtered]"],
  ["GET /games?token=abc123&next=/home failed", "GET /games?token=[Filtered]"],
])("a bare token runs to the end of its line: %s", (text, expected) => {
  expect(scrubEvent({ message: text }).message).toBe(expected);
});

test("scrubbing removes names and document numbers held under object keys", () => {
  const { extra } = scrubEvent({
    extra: {
      onfido: { document_numbers: [{ type: "passport", value: "PA1234567" }] },
      game: { guestPlayerNames: ["Bob Jones"], name: "Alice Smith", playerName: "Carol", guestName: "Dave" },
    },
  });

  const json = JSON.stringify(extra);
  for (const secret of ["PA1234567", "Bob Jones", "Alice Smith", "Carol", "Dave"]) expect(json).not.toContain(secret);
});

test.each([
  ["an address object in a provider's error body", 'Onfido 422: {"applicant":{"address":{"street":"12 Vine St","postcode":"2000"}}}', ["Vine St", "2000"]],
  ["a date filter Prisma echoes", 'where: { dateOfBirth: { lt: new Date("1990-01-01T00:00:00.000Z") } }', ["1990-01-01"]],
])("scrubbing removes the inner values of %s", (_shape, text, secrets) => {
  const { message } = scrubEvent({ message: text });

  for (const secret of secrets) expect(message).not.toContain(secret);
});

// Under an object key and inside text, the same keys are filtered
test.each([
  ["a cookie", 'request failed: cookie="s3ss10n-c00k1e"', "s3ss10n-c00k1e"],
  ["an API key", "Onfido 401: api_key=live_abc123def", "live_abc123def"],
  ["a signature", 'webhook rejected: {"signature":"a3f1c9e0d2b4"}', "a3f1c9e0d2b4"],
  ["a provider's raw error", "Stripe failed: raw={customer:cus_Jane}", "cus_Jane"],
  ["a password whose key ends in password", 'data: { newPassword: "hunter2-correct-horse" }', "hunter2-correct-horse"],
])("scrubbing removes %s written in text, as it does under an object key", (_kind, text, secret) => {
  const { message } = scrubEvent({ message: text });

  expect(message).not.toContain(secret);
});

test.each([
  ["a key that starts with password", { passwordResetCode: "481516" }, "481516"],
  ["a key that ends in names", { nicknames: ["JJ"] }, "JJ"],
  ["a card number", { cardNumber: "4242 4242 4242 4242" }, "4242"],
  ["an IBAN", { iban: "DE89 3704 0044 0532 0130 00" }, "3704"],
  ["an account number", { accountNumber: "12 3456 7890" }, "3456"],
  ["an account number under a key of two words", { "account number": "12 3456 7890" }, "3456"],
  ["a card number under a key of two capitalised words", { "Card Number": "4242 4242" }, "4242"],
])("scrubbing removes %s under an object key, as it does in text", (_kind, extra, secret) => {
  expect(JSON.stringify(scrubEvent({ extra }).extra)).not.toContain(secret);
});

// An event can be scrubbed again (an error that wraps a scrubbed message); scrubbed text stays as it is
test.each([
  ["a bearer token", "Authorization: Bearer abcdef123456"],
  ["a bearer token under a token key", "access_token: Bearer abcdef123456 for user-7f3a"],
  ["an email", "email: jane@ex.com"],
  ["an email in a sentence", "Sent to jane@ex.com, retrying"],
  ["a card number", "cardNumber=4242 4242"],
  ["a number straight after its key", "account number 12 3456 7890 with no separator"],
  ["a key of two words", "Phone number: 0412 345 678"],
  ["a command-line option", "pg_dump --password=hunter2 failed"],
  ["a key that starts with a digit", "2fa_secret=abc123"],
  ["a quoted key of many words", '{"Bank Account Number": "12 3456 7890"}'],
  ["a token in one word", "refresh failed: refresh_token=abc123 for user-7f3a"],
  ["a list under a token key", 'token: ["abc", "def"]'],
  ["a JWT", `refreshed with Bearer ${JWT}`],
  ["a key with nothing after it", "login failed: name=\npassword=hunter2"],
  ["an email after an index", "user[]jane@ex.com=x"],
  ["a JWT in a key", "account-eyJa.b.c: v"],
  ["a phone number in a sentence", "Call guest on 0412 345 678"],
  ["a JWT straight after a phone number", "0412345678eyJabc.def.ghi"],
  ["a phone number straight after another", "+61 412 345 678+61 498 765 432"],
  ["an IBAN straight after a phone number", "0412345678DE89370400440532013000"],
  ["a date straight after a phone number with its area code in brackets", "(02) 9876 54321990-05-141"],
  ["a Stripe key straight after a phone number", "0412345678sk_live_abc123"],
  ["a webhook secret straight after a phone number", "+61412345678whsec_abc"],
])("scrubbing %s again leaves it as scrubbing it once did", (_kind, text) => {
  const once = scrubEvent({ message: text }).message;
  expect(once).not.toBe(text);
  expect(scrubEvent({ message: once }).message).toBe(once);
});

test("scrubbing keeps the names Sentry itself records about the runtime and SDK", () => {
  const event = scrubEvent({
    contexts: { runtime: { name: "node" }, os: { name: "Linux" } },
    sdk: { name: "sentry.javascript.node", packages: [{ name: "npm:@sentry/node" }] },
  });

  expect(event.contexts).toEqual({ runtime: { name: "node" }, os: { name: "Linux" } });
  expect(event.sdk.name).toBe("sentry.javascript.node");
  expect(event.sdk.packages[0].name).toBe("npm:@sentry/node");
});

test("scrubbing drops console breadcrumbs, which can carry log lines about players", () => {
  const { breadcrumbs } = scrubEvent(sampleEvent());

  expect(breadcrumbs.map((crumb) => crumb.category)).toEqual(["http", "auth", "onfido"]);
});

// A console breadcrumb would be dropped from the event anyway: it is dropped as it is added, before
// its log line is read
test("a console breadcrumb is dropped as it is added", () => {
  const { beforeBreadcrumb } = sentryOptions({ SENTRY_DSN: "https://publickey@o0.ingest.de.sentry.io/0" });

  expect(beforeBreadcrumb({ category: "console", level: "log", message: "[Email] Sent to jane.doe@example.com" })).toBeNull();
  expect(beforeBreadcrumb({ category: "auth", message: "Sent to jane.doe@example.com" })).toEqual({ category: "auth", message: "Sent to [email]" });
});

test("scrubbing keeps what diagnosing the error needs", () => {
  const event = scrubEvent(sampleEvent());

  expect(event.user).toEqual({ id: "user-7f3a" });
  expect(event.exception.values[0].type).toBe("PrismaClientValidationError");
  expect(event.exception.values[0].value).toContain("Unknown argument `nickname`.");
  // A reader can see what was there: the key stays, its value is marked
  expect(event.exception.values[0].value).toContain('{ data: { email: "[Filtered]');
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

// Error text is as long as a player makes it (Prisma echoes a socket payload back), and scrubbing
// runs on the event loop, so its time must grow with the text's length, never with its square. A
// text is read only as far as the SDK keeps an error's message (65,536 characters), so one is timed
// just within that.
const LONG = 64_000;
test.each([
  ["a long run of word characters", (n) => "a".repeat(n)],
  ["many lists after a key that are never closed", (n) => "name: [a ".repeat(n / 9)],
  ["many Dates after a key that are never closed", (n) => "dob: new Date(".repeat(n / 14)],
  ["many dash-joined starts of a token", (n) => "eyJa-".repeat(n / 5)],
  ["a quoted name that is never closed", (n) => 'name: "' + "Jane ".repeat(n / 5)],
  ["a quoted value that is never closed, holding a run of backslashes", (n) => 'password: "' + "\\".repeat(n)],
  ["many quoted values, each never closed on its line", (n) => 'displayName: "a\\\n'.repeat(n / 18)],
  ["many escaped quotes in one quoted name", (n) => 'name: "' + '\\"'.repeat(n / 2) + '"'],
  ["many bare names, each running to the end of its line", (n) => "name=Jane Doe\n".repeat(n / 14)],
  ["many bare card numbers, each running to the end of its line", (n) => "cardNumber=4242 4242\n".repeat(n / 21)],
  ["many bare passwords, each a word and then more to the end of its line", (n) => "password=hun;ter2 x\n".repeat(n / 20)],
  ["many addresses joined with no space between them", (n) => "a@b.co+".repeat(n / 7)],
  ["many words that start a two-word key", (n) => "account ".repeat(n / 8)],
  ["many keys that aren't sensitive", (n) => "x: ".repeat(n / 3)],
  ["many words that could be the first of a two-word key", (n) => "Mobile ".repeat(n / 7)],
  ["many numbers that could follow a key with no separator", (n) => "phone 1 ".repeat(n / 8)],
  ["a long run of spaces after a word", (n) => "phone" + " ".repeat(n) + "x"],
  ["many hyphen-joined words before a separator", (n) => "a-".repeat(n / 2) + "key=1"],
  ["a long run of dashes", (n) => "-".repeat(n) + "x"],
  ["a long run of dashes before a key", (n) => "-".repeat(n) + "password=hunter2"],
  ["a long run of digits", (n) => "1".repeat(n) + " x"],
  ["a token of digits in many groups, ending in a letter", (n) => "otp=" + "1 ".repeat(n / 2) + "x"],
  ["many tokens of digits in groups", (n) => "otp=1 2 3 x ".repeat(n / 12)],
  ["many dashed options that aren't sensitive", (n) => "--x ".repeat(n / 4)],
  ["many keys that start with a digit", (n) => "2x: ".repeat(n / 4)],
  ["a long key that ends in a phone key's words", (n) => "a".repeat(n) + "_phone_number=1"],
  ["many keys of words, none of them a phone key", (n) => "phone_x: ".repeat(n / 9)],
  ["a quoted key of many words that is never closed", (n) => '"' + "Mobile ".repeat(n / 7)],
  ["many quoted keys of many words, none closed", (n) => '"a b c d '.repeat(n / 9)],
  ["a quoted key of very many words", (n) => '"' + "a ".repeat(n / 2) + 'b": 1'],
  ["a quoted key of very many parting words, never closed", (n) => '"' + "x is on was ".repeat(n / 12)],
  ["many keys with brackets and indexes after them, none of them sensitive", (n) => "x[a][b].1: ".repeat(n / 11)],
  ["a key with a long run of brackets after it", (n) => "phone" + "[]".repeat(n / 2) + "x"],
  ["a quoted key with a long run of indexes after it, never closed", (n) => '"phone' + ".1".repeat(n / 2)],
  ["a list running on over many lines", (n) => "names:\n" + "  - Jane\n".repeat(n / 9)],
  ["many keys, each with a list on the line after it", (n) => "names:\n  - Jane\n".repeat(n / 16)],
  ["many values ending in a comma, each line a key", (n) => "names=a,\n".repeat(n / 9)],
  ["a value ending in a comma, then a long line of spaces", (n) => "names=a," + " ".repeat(n) + "\nx"],
  ["a long run of zeros", (n) => "0".repeat(n)],
  ["many zeros apart by spaces", (n) => "0 ".repeat(n / 2)],
  ["many area codes never closed", (n) => "(0".repeat(n / 2)],
  ["many phone numbers", (n) => "+61 412 345 678, ".repeat(n / 17)],
  ["a long dotted path", (n) => "a.".repeat(n / 2) + "name=x"],
  ["many keys in dotted paths", (n) => "card.number=1 ".repeat(n / 14)],
  ["many keys after a dot, none sensitive", (n) => "a.b=1 ".repeat(n / 6)],
  ["many words, none of them a key", (n) => "ab cd ef gh ".repeat(n / 12)],
  ["many words in brackets", (n) => "(ab) ".repeat(n / 5)],
  ["many brackets never closed after a word", (n) => "ab (cd ".repeat(n / 7)],
  ["many parting words", (n) => "x is ".repeat(n / 5)],
  ["many keys and parting words", (n) => "phone is on ".repeat(n / 12)],
  ["many arrows", (n) => "a -> ".repeat(n / 5)],
  ["a key with a long run of encoded brackets after it", (n) => "phone" + "%5B%5D".repeat(n / 6) + "x"],
  ["a quoted key with a long run of encoded indexes, never closed", (n) => '"phone' + "%5B0%5D".repeat(n / 7)],
  ["many brackets never closed", (n) => "a[ b ".repeat(n / 5)],
  ["many encoded brackets never closed", (n) => "a%5Bb%20".repeat(n / 8)],
  ["many keys straight after encoded characters, none sensitive", (n) => "x%26a=1".repeat(n / 7)],
  ["many sensitive keys, each with a word like a number after it and no separator", (n) => "password DE89 x ".repeat(n / 16)],
  ["many groups of a card's digits", (n) => "4242 ".repeat(n / 5)],
  ["many starts of a date", (n) => "1990-05-".repeat(n / 8)],
  ["many starts of a date by its month's name", (n) => "12 April ".repeat(n / 9)],
  ["many starts of an IBAN in groups", (n) => "AB12 ABCD ".repeat(n / 10)],
  ["many country codes and trunk codes in brackets", (n) => "+61 (0) ".repeat(n / 8)],
  ["many starts of credentials in a URL", (n) => "x://" + "a:".repeat(n / 2)],
  ["many URLs' starts of credentials, none with an @", (n) => "x://u:".repeat(n / 6)],
  ["a link's long host with a \"#\" and an @ after it", (n) => `GET http://u:@${"a".repeat(n)}#@db`],
  ["a link's long host with a \"#\" and an address after it", (n) => `GET http://u:@${"a".repeat(n)}#jane@ex.com`],
  ["a link's long dashed host with a \".\" and an @ after it", (n) => `GET http://u:@${"a-".repeat(n / 2)}.@db`],
  ["many starts of a private key", (n) => "-----BEGIN X-----\n".repeat(n / 18)],
  ["a long run of spaces after Bearer", (n) => "Bearer " + " ".repeat(n) + "x"],
  ["many names' keys, each with one capitalised word after it", (n) => "name Jane ".repeat(n / 10)],
  ["many secrets' keys, each with a short word after it", (n) => "token x ".repeat(n / 8)],
  ["many secrets' keys, each with what happened to it and a word after", (n) => "token invalid x ".repeat(n / 16)],
  ["a secret's key and what happened to it, then a long word with no digit", (n) => "token invalid " + "a".repeat(n)],
  ["many secrets' keys, each with what happened to it and no digit on the line", (n) => "token expired again ".repeat(n / 20)],
  ["many secrets' keys, each with what happened to it on a line of its own", (n) => "token expired again\n".repeat(n / 20)],
  ["a secret's key and what happened to it, then a long run of signs", (n) => "token expired" + ",".repeat(n)],
  ["a secret's key and what happened to it, then a sign and a long word with no digit", (n) => "token expired," + "a".repeat(n)],
  ["a secret's key and what happened to it, then a long word of letters and signs", (n) => "token expired," + "a,".repeat(n / 2)],
  ["many keys, each with a marker in brackets before a parting word", (n) => "password <[email]> is ".repeat(n / 22)],
  ["many keys, each with a marker in brackets before a colon", (n) => "password for ([date]): ".repeat(n / 23)],
  ["many markers in brackets, each before a colon and no key", (n) => "([date]) : ".repeat(n / 11)],
  ["many quoted markers, each before a parting word", (n) => '"[email]" IS '.repeat(n / 13)],
  ["many URLs' passwords with a / and no @", (n) => "x://u:a/".repeat(n / 8)],
  ["many URLs' passwords with a ? or a # and no @", (n) => "x://u:a?b#".repeat(n / 10)],
  ["a URL's password with a long run of ? and #, and no @", (n) => "x://u:" + "?#".repeat(n / 2)],
  ["many keys, each with a shape before a parting word", (n) => "password for a@b.co is ".repeat(n / 23)],
  ["many keys, each with a quoted marker before a parting word", (n) => 'password "[email]" is '.repeat(n / 22)],
  ["many phone numbers' markers before a parting word", (n) => "2[phone] is ".repeat(n / 12)],
  ["many runs of six words with no separator", (n) => "a b c d e f ".repeat(n / 12)],
  ["many markers, each with a word after it", (n) => "[token] x ".repeat(n / 10)],
  ["a long run of digits and then two words", (n) => "1".repeat(n) + "x y"],
  ["many sensitive XML tags", (n) => "<password>x".repeat(n / 11)],
  ["many HTML-escaped quotes", (n) => "&quot;a".repeat(n / 7)],
  ["many quotes opened after a key and never closed", (n) => 'name="a\n'.repeat(n / 8)],
  ["an address over many lines", (n) => "address:\n" + "x\n".repeat(n / 2)],
  ["many starts of a token's path", (n) => "/verify" + "-a".repeat(n / 2)],
  ["a long run of blank lines after a value", (n) => "password: x" + "\n".repeat(n) + "y"],
  ["many values, each with a blank line and then a line after it", (n) => "name: a\n\nb\n".repeat(n / 12)],
  ["many empty values, each with blank lines after it", (n) => "name:\n \n\n".repeat(n / 10)],
])("scrubbing %s takes time in proportion to its length", (_shape, textOf) => {
  // The quickest of two scrubs, so a pause of the event loop elsewhere in the suite counts once
  const timeOf = (text) => Math.min(...[1, 2].map(() => {
    const started = performance.now();
    scrubEvent({ message: text });
    return performance.now() - started;
  }));
  const quarter = timeOf(textOf(LONG / 4));
  const whole = timeOf(textOf(LONG));

  // Four times the text takes about four times as long; sixteen times would be its square. A
  // quarter too quick to time well counts as 10 ms.
  expect(whole / Math.max(quarter, 10)).toBeLessThan(10);
});
