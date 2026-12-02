/**
 * Starts error monitoring before anything else loads. The start command preloads it:
 *   node --import ./src/instrument.js src/server.js
 * With SENTRY_DSN unset it does nothing, and the API runs as it would without Sentry.
 */
require("dotenv").config();
const Sentry = require("@sentry/node");
const { sentryOptions } = require("./monitoring");

const options = sentryOptions();
if (options) Sentry.init(options);
