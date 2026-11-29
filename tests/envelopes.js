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

module.exports = { envelopeItems };
