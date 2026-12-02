/**
 * Read Sentry envelopes as the SDK sends them: a header line, then (item header, item payload)
 * line pairs. Returns the payloads of the items of `type` ("event", "check_in"), in order.
 */
function envelopeItems(envelopes, type) {
  return envelopes.flatMap((envelope) => {
    const lines = envelope.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const found = [];
    for (let i = 1; i < lines.length; i += 2) if (lines[i].type === type) found.push(lines[i + 1]);
    return found;
  });
}

/**
 * Poll `read` (sync or async, resolving to a list) until it holds `count` items, and resolve to
 * them; after `timeoutMs`, resolve to what it holds then, for the test's assertion to report.
 */
async function waitForItems(read, count, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = await read();
    if (found.length >= count || Date.now() > until) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

module.exports = { envelopeItems, waitForItems };
