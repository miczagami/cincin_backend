# Restoring a deleted account (support)

A player who deleted their account can ask support to undo it **within the grace period**: `ACCOUNT_DELETION_GRACE_DAYS` days after they deleted it (30 unless the API's environment sets otherwise). After that the daily purge erases the account's personal data, and nothing can bring it back.

## Before you restore

1. **Check the request comes from the account's owner.** Answer only a request sent from the account's email address (the deletion doesn't change it, so it is still on the account). Don't restore on a request from any other address.
2. **Check the grace period hasn't passed.** The script checks this too, and refuses if it has.

## Restore it

On Sevalla: the API application → **Web terminal**, then run

```
node scripts/restore-account.js <email or user ID>
```

The email can be in any letter case. If two accounts share it but for letter case, the script asks for the user ID instead.

The script says either `Restored account <user ID> (<email>).`, or why it restored nothing, and then fails (exit code 1):

| It says | Meaning |
|---|---|
| `No account has the email or user ID …` | Check the spelling, or ask the player for the email they signed up with. |
| `… isn't deleted; there is nothing to restore.` | The account is open. If the player can't sign in, it's a sign-in problem, not a deletion. |
| `… is past its grace period and due to be erased` | Too late: the purge erases it on its next daily run. |
| `… was already erased by the purge` | Too late: the personal data is gone. The player can sign up again as a new player. |

## What a restore brings back, and what it doesn't

It undoes the deletion only. The player signs in again with the same email and password (or Apple / Google sign-in), and finds their profile, game history, palate, age check and settings as they left them.

It does **not** bring back what deleting the account ended. Tell the player:

- **Their Pro subscription.** Deleting the account canceled it in Stripe at once. They subscribe again in the app. The paid time left on the old subscription isn't restored; a refund, if any, is handled in Stripe as usual.
- **Their Cellar Clubs.** Deleting the account took them out of every club they were a member of (the club feeds say they left). They join each again with its invite code (as a Free player, one club at a time). A club they ran as admin they never left, and still run.
- **Their sessions.** They are signed out everywhere, and sign in again on each device.
