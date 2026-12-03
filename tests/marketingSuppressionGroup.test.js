/**
 * SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID: the SendGrid suppression group marketing email goes out
 * in (#41). Optional; a value that isn't a group ID stops the API starting, rather than sending
 * marketing outside the group without anyone noticing.
 */
jest.mock("dotenv", () => ({ config: jest.fn() })); // a local .env must not leak in

const NAME = "SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID";

/** Config, built with the group ID set to `value` (unset for undefined). */
function configWith(value) {
  const saved = process.env[NAME];
  if (value === undefined) delete process.env[NAME];
  else process.env[NAME] = value;
  try {
    let config;
    jest.isolateModules(() => { config = require("../src/config"); });
    return config;
  } finally {
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
  }
}

test("a group ID puts marketing email in that group", () => {
  expect(configWith("24680").email.marketingUnsubscribeGroupId).toBe(24680);
});

test.each([[undefined], [""]])("left %j, marketing email goes out in no group", (value) => {
  expect(configWith(value).email.marketingUnsubscribeGroupId).toBeNull();
});

test.each([["marketing"], ["-1"], ["12.5"]])("%j stops the API starting", (value) => {
  expect(() => configWith(value)).toThrow(NAME);
});
