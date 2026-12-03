# Handing over the clubs of admins deleted before 3 December 2026 (support, once)

Before 3 December 2026, deleting an account didn't hand over the Cellar Clubs its player ran. Those clubs still name the deleted player as admin, so nobody can archive them, remove members or change their settings. Deleting an account now hands each club over (owner decision, 2026-12-03); this one-off run does the same for the clubs deleted before that.

## Run it

On Sevalla: the API application → **Web terminal**.

1. **See what it would do:**

   ```
   node scripts/hand-over-deleted-admins-clubs.js --dry-run
   ```

   It lists each club run by a deleted account (`club <club ID> "<name>" (deleted admin <user ID>)`) and changes nothing.

2. **Hand them over:**

   ```
   node scripts/hand-over-deleted-admins-clubs.js
   ```

   Each club passes to its longest-standing member whose account isn't deleted (the earliest to join; a tie goes to the same member every time), and the deleted player leaves it. A club with nobody else left is archived. It prints one line per club, then `Done: <n> handed over, <n> archived.`

If it fails part-way, the clubs it already did stay done: run it again to finish. Running it again later finds nothing left to do.

## What players see

- The new admin runs the club from then on. They aren't told yet, apart from the club's activity feed saying the old admin left (miczagami/cincin_backend#50).
- A club archived this way can't be joined again.
- A deleted player restored afterwards (documentation/SUPPORT-ACCOUNT-RESTORE.md) doesn't get their club back. They rejoin it as a member.
