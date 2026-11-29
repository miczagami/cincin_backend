/**
 * Start the real Sentry SDK with the API's own options, but send envelopes to memory
 * instead of the network, so a test can read the events and check-ins the API would send.
 */
const Sentry = require("@sentry/node");
const { sentryOptions } = require("../src/monitoring");

const TEST_DSN = "https://publickey@o0.ingest.de.sentry.io/0";

function startRecordingSentry(env = {}) {
  const envelopes = [];
  const transport = (options) => Sentry.createTransport(options, async (request) => {
    envelopes.push(typeof request.body === "string" ? request.body : Buffer.from(request.body).toString("utf8"));
    return { statusCode: 200 };
  });
  Sentry.init({ ...sentryOptions({ SENTRY_DSN: TEST_DSN, NODE_ENV: "test", ...env }), transport });

  // Each envelope is a header line, then (item header, item payload) line pairs
  async function items(type) {
    await Sentry.flush(2000);
    return envelopes.flatMap((envelope) => {
      const lines = envelope.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const found = [];
      for (let i = 1; i < lines.length; i += 2) if (lines[i].type === type) found.push(lines[i + 1]);
      return found;
    });
  }

  return {
    events: () => items("event"),
    checkIns: () => items("check_in"),
    // Flush first, so an envelope still on its way from an earlier test doesn't land after the clear
    clear: async () => { await Sentry.flush(2000); envelopes.length = 0; },
    stop: () => Sentry.close(2000),
  };
}

module.exports = { startRecordingSentry };
