/**
 * A Jest test environment that runs its test file with the process clock in another time zone.
 * Jest gives each test file a copy of process.env, so setting TZ inside a test file changes
 * nothing; this sets it on the worker process itself, for the file's run only.
 * Use it with a docblock at the top of the test file:
 *   @jest-environment ./tests/timeZoneEnvironment.js
 *   @jest-environment-options {"timeZone": "Australia/Sydney"}
 */
const { TestEnvironment } = require("jest-environment-node");

class TimeZoneEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this.timeZone = config.projectConfig.testEnvironmentOptions.timeZone;
  }

  async setup() {
    await super.setup();
    this.previousTimeZone = process.env.TZ;
    process.env.TZ = this.timeZone;
  }

  async teardown() {
    if (this.previousTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = this.previousTimeZone;
    await super.teardown();
  }
}

module.exports = TimeZoneEnvironment;
