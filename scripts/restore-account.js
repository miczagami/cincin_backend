/**
 * Support: restore an account its player deleted, within the grace period (ACCOUNT_DELETION_GRACE_DAYS,
 * 30 by default) and before the purge erases it. The procedure, and what a restore doesn't bring
 * back: documentation/SUPPORT-ACCOUNT-RESTORE.md.
 *
 *   node scripts/restore-account.js <email or user ID>
 *
 * Exits 1, saying why, when it restores nothing.
 */
const prisma = require("../src/config/database");
const { restoreDeletedAccount } = require("../src/services/userService");

async function main(who) {
  if (!who) {
    console.error("Usage: node scripts/restore-account.js <email or user ID>");
    return 1;
  }
  try {
    const { id, email } = await restoreDeletedAccount(who.trim());
    console.log(`Restored account ${id} (${email}).`);
    console.log("The player can sign in again, as before they deleted it.");
    console.log("Not brought back: their subscription, canceled when they deleted the account (they subscribe again in the app);");
    console.log("the clubs they left then (they join again with an invite code, as a member: a club they ran went to another member,");
    console.log("or was archived if nobody else was left); and their sessions (they sign in again on each device).");
    return 0;
  } catch (err) {
    console.error(err.statusCode ? err.message : `Restore failed: ${err.message}`);
    return 1;
  }
}

main(process.argv[2])
  .then((code) => { process.exitCode = code; })
  .finally(() => prisma.$disconnect());
