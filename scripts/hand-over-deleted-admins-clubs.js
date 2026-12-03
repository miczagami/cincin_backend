/**
 * Support, once: clubs whose admin deleted their account before deleting one handed the club over
 * (2026-12-03) still name that player as admin, so nobody can run them. Each passes to its
 * longest-standing member whose account isn't deleted, or is archived with nobody left, as a
 * deletion now does. The procedure: documentation/SUPPORT-DELETED-ADMINS-CLUBS.md.
 *
 *   node scripts/hand-over-deleted-admins-clubs.js [--dry-run]
 *
 * --dry-run lists the clubs and changes nothing. Running it again finds nothing left to do.
 */
const prisma = require("../src/config/database");
const { handOverClubsOfDeletedAdmins } = require("../src/services/cellarClubService");

async function main(args) {
  try {
    if (args.includes("--dry-run")) {
      const { pending } = await handOverClubsOfDeletedAdmins({ dryRun: true });
      console.log(`Dry run: ${pending.length} club(s) run by a deleted account would be handed over or archived. Nothing changed.`);
      for (const { clubId, name, from } of pending) console.log(`  club ${clubId} "${name}" (deleted admin ${from})`);
      return 0;
    }
    const { handedOver, archived } = await handOverClubsOfDeletedAdmins();
    for (const { clubId, from, to } of handedOver) console.log(`Handed over club ${clubId} from deleted admin ${from} to ${to}.`);
    for (const { clubId, from } of archived) console.log(`Archived club ${clubId} of deleted admin ${from}: nobody left to run it.`);
    console.log(`Done: ${handedOver.length} handed over, ${archived.length} archived.`);
    return 0;
  } catch (err) {
    console.error(`Hand-over failed: ${err.message}. Clubs done so far stay done; run it again to finish.`);
    return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => { process.exitCode = code; })
  .finally(() => prisma.$disconnect());
