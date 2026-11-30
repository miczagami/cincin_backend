/**
 * What the scrubber tests share: a message scrubbed as an event's, and a check that a text scrubbed
 * once keeps none of its parts and scrubs to itself again.
 */
const { scrubEvent } = require("../src/monitoring");

const scrub = (message) => scrubEvent({ message }).message;

function expectGone(text, parts) {
  const once = scrub(text);
  for (const part of parts) expect(once).not.toContain(part);
  expect(scrub(once)).toBe(once);
}

// As expectGone, and what went is marked as a value filtered
function expectFiltered(text, parts) {
  const once = scrub(text);
  for (const part of parts) expect(once).not.toContain(part);
  expect(once).toContain("[Filtered]");
  expect(scrub(once)).toBe(once);
}

module.exports = { scrub, expectGone, expectFiltered };
