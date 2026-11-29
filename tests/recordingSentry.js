/**
 * Start the real Sentry SDK with the API's own options, but send envelopes to memory
 * instead of the network, so a test can read the events and check-ins the API would send.
 */
const Sentry = require("@sentry/node");
const { sentryOptions } = require("../src/monitoring");
const { envelopeItems, waitForItems } = require("./envelopes");

const TEST_DSN = "https://publickey@o0.ingest.de.sentry.io/0";

function startRecordingSentry(env = {}) {
  const envelopes = [];
  const transport = (options) => Sentry.createTransport(options, async (request) => {
    envelopes.push(typeof request.body === "string" ? request.body : Buffer.from(request.body).toString("utf8"));
    return { statusCode: 200 };
  });
  Sentry.init({ ...sentryOptions({ SENTRY_DSN: TEST_DSN, NODE_ENV: "test", ...env }), transport });

  async function items(type) {
    await Sentry.flush(2000);
    return envelopeItems(envelopes, type);
  }

  return {
    events: () => items("event"),
    checkIns: () => items("check_in"),
    // For a capture that happens after the action the test awaits (a disconnect handler)
    waitForEvents: (count, timeoutMs) => waitForItems(() => items("event"), count, timeoutMs),
    // Flush first, so an envelope still on its way from an earlier test doesn't land after the clear
    clear: async () => { await Sentry.flush(2000); envelopes.length = 0; },
    stop: () => Sentry.close(2000),
  };
}

module.exports = { startRecordingSentry };
