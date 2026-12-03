/**
 * Support runs scripts/ in the API's container (documentation/SUPPORT-ACCOUNT-RESTORE.md), so the
 * production image has to hold them.
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SCRIPT = "scripts/restore-account.js";

/**
 * Whether .dockerignore leaves `file` (a path from the repository root) out of the build context:
 * the last pattern matching it, or a directory it's in, decides, a `!` pattern putting it back.
 */
function leftOutOfBuild(file) {
  const patterns = fs.readFileSync(path.join(ROOT, ".dockerignore"), "utf8").split("\n")
    .map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const parts = file.split("/");
  const pathsInIt = parts.map((_, i) => parts.slice(0, i + 1).join("/")); // "scripts", "scripts/restore-account.js"
  let excluded = false;
  for (const line of patterns) {
    const negated = line.startsWith("!");
    const pattern = path.posix.normalize(line.slice(negated ? 1 : 0)).replace(/^\/|\/$/g, "");
    if (pathsInIt.some((p) => path.matchesGlob(p, pattern))) excluded = !negated;
  }
  return excluded;
}

test("the production image includes the support scripts", () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");

  expect(dockerfile).toMatch(/^COPY scripts \.\/scripts$/m);
  expect(leftOutOfBuild(SCRIPT)).toBe(false);
});
