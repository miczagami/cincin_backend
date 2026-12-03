/**
 * ACCOUNT_DELETION_GRACE_DAYS: how many days after a player deletes their account its personal
 * data is erased (#39). A value the API can't read stops it starting, rather than erasing
 * accounts earlier than the operator meant.
 */
jest.mock("dotenv", () => ({ config: jest.fn() })); // a local .env must not leak in

/** Config, built with ACCOUNT_DELETION_GRACE_DAYS set to `value` (unset for undefined). */
function configWith(value) {
  const saved = process.env.ACCOUNT_DELETION_GRACE_DAYS;
  if (value === undefined) delete process.env.ACCOUNT_DELETION_GRACE_DAYS;
  else process.env.ACCOUNT_DELETION_GRACE_DAYS = value;
  try {
    let config;
    jest.isolateModules(() => { config = require("../src/config"); });
    return config;
  } finally {
    if (saved === undefined) delete process.env.ACCOUNT_DELETION_GRACE_DAYS;
    else process.env.ACCOUNT_DELETION_GRACE_DAYS = saved;
  }
}

test.each([["7", 7], ["0", 0]])("ACCOUNT_DELETION_GRACE_DAYS=%s gives a grace period of %i days", (value, days) => {
  expect(configWith(value).accountDeletion.graceDays).toBe(days);
});

test.each([["thirty"], ["-1"], ["1.5"], [""]])("ACCOUNT_DELETION_GRACE_DAYS=%j stops the API starting", (value) => {
  expect(() => configWith(value)).toThrow("ACCOUNT_DELETION_GRACE_DAYS");
});
