/**
 * Support runs scripts/ in the API's container (documentation/SUPPORT-ACCOUNT-RESTORE.md), so the
 * production image has to hold them.
 */
const fs = require("node:fs");
const path = require("node:path");

test("the production image includes the support scripts", () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, "../Dockerfile"), "utf8");

  expect(dockerfile).toMatch(/^COPY scripts \.\/scripts$/m);
});
