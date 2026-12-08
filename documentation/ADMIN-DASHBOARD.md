# Admin dashboard

A web app for CinCin staff: customer support (look players and clubs up, fix accounts, comp Pro) and
app settings that change without a deploy (limits, game rules, feature flags), plus a read-only view
of the API's configuration and in-app announcements. Every change made with it is recorded in an
audit log.

- **The app:** `admin/` in this repository, a small React app built to static files. It is its own
  site (e.g. `admin.playcincin.com`), apart from the player app.
- **Its API:** `/api/admin/*` on the CinCin API (`src/routes/admin.js`, `src/services/adminService.js`).
- **Settings:** `src/services/settingsService.js`, stored in the `app_settings` table.

## Who can use it

Staff sign in with their own CinCin account (email and password; the dashboard has no Google or
Apple sign-in). An account is staff when it has a **staff role**, which only the script below grants:

| Role | Can |
|---|---|
| `SUPPORT` | Look players and clubs up; restore a deleted account; sign a player out everywhere; resend verification or mark an email verified; require a player to prove their age; reset a Free player's monthly scans; hand a club over, archive or unarchive it; view settings, configuration and scheduled jobs. |
| `ADMIN` | All of that, and: delete a player's account; mark a player's age verified; grant extra scans; comp Pro and end a comp; change settings and flags; turn scheduled jobs off or on, change their schedules and run them now; send announcements; read the whole audit log; change another staff member's account. |

Nobody can make support changes to their own account, except an admin granting themselves extra
scans (the audit log marks it "Own account"). The role is checked on every request, so
taking it away works at once (and the script signs them out everywhere).

### Grant, change or remove a role

On Sevalla: the API application → **Web terminal**, then

```
node scripts/set-staff-role.js <email or user ID> <support|admin|none>
```

The account must already exist (they sign up in the app first) and have a password. A player who
signed up with Google or Apple sets one with **Forgot password** in the app. Every change of role is
in the audit log, as done by `scripts/set-staff-role.js`.

## Set it up

1. **Deploy the API** with this change. Its migration (`20261203105634_admin_dashboard`) adds the
   staff role, comped Pro, settings, audit log and announcement tables; `npm run db:migrate` runs it
   as usual.
2. **Deploy the dashboard** as a static site, from this repository (Sevalla's static sites, or any
   static host), with
   - root directory `admin`
   - build command `npm ci && npm run build`
   - publish directory `dist`
   - environment variable `VITE_API_URL=https://api.playcincin.com` (the API's URL, without `/api`)

   Give it its own domain, such as `admin.playcincin.com`. It uses hash URLs (`/#/users/…`), so it
   needs no rewrite rules.
3. **Let the dashboard call the API:** add its origin to the API's `CORS_ORIGIN` (comma-separated),
   e.g. `CORS_ORIGIN=https://app.playcincin.com,https://admin.playcincin.com`, and redeploy the API.
4. **Grant the first admin** with the script above.

Local development: run the API (`npm run dev`, with `http://localhost:5174` in `CORS_ORIGIN`), then
`cd admin && npm install && npm run dev`, and open http://localhost:5174.

Keeping it private: the dashboard's pages hold nothing without a staff sign-in (every request is
checked by the API), and they ask search engines not to index them. For more, put the site behind
Cloudflare Access or an IP allow-list as well.

## Support tasks

Each change asks for confirmation, and the ones a player didn't make themselves ask for a reason
(who asked, or the ticket), which goes in the audit log.

| Task | Where | Notes |
|---|---|---|
| Delete an account (admin) | Player → **Delete account** | When a player asks and can't do it in the app, or for an account breaking the rules. It is exactly what deleting it in the app does: a paid subscription is cancelled, comped Pro ends, they leave their clubs (a club they run is handed to its longest-standing member, or archived), and they're signed out everywhere. Type the player's email to confirm, and give a reason. **Restore account** undoes it within the grace period (30 days); after that the daily purge erases their personal data. Staff accounts are refused: take the role away first (below). |
| Restore a deleted account | Player → **Restore account** | Only on a request sent from the account's own email, within the grace period. What it brings back: documentation/SUPPORT-ACCOUNT-RESTORE.md. |
| Sign out everywhere | Player → **Sign out everywhere** | For a lost phone, or someone else signed in. |
| Verification email never came | Player → **Resend verification** | Goes to the account's email. |
| Mark email verified | Player → **Mark email verified** | Only once the player has replied from that address, so you know it's theirs. |
| Player reported as under age | Player → **Require proof of age** | Players declare their own date of birth (docs/adr/0001-self-declared-age-gate.md). This stops them playing, and they can't declare it again, until an admin marks their age verified. The player page shows **Proof required**, as it does for a player who declared a date under their region's age. |
| Player has to prove their age (admin) | Player → **Mark age verified** | Only once you've seen proof of age, such as an ID, not a date they tell you: enter its date of birth and the player's region. One under that region's drinking age (AU, NZ, GB 18; US 21) is refused. The date of birth is kept on the account, as a passed check keeps it; the audit log keeps the reason and region, not the date. |
| Scans used up by mistake | Player → **Reset this month's scans** | Free players only. |
| Extra scans, as a goodwill gesture or prize (admin) | Player → **Grant extra scans** | 1–1000 at a time, up to 1000 held. They are used once the month's free scans run out, and carry over from month to month until used; the player's Home screen counts them. Works on your own account too. |
| Comp Pro (admin) | Player → **Comp Pro** | See below. |
| Club admin wants to hand over, or left | Club → **Hand over** | To a current member; the old admin stays a member. The app has no way to do this itself. |
| Club breaking the rules | Club → **Archive club** | Read-only, its active season ends. **Unarchive** opens it again (its admin must still have an account). |
| A scan found the wrong bottle (admin) | Player → **Recent scans** | Each label scan's photo is shown next to the bottle it found; click it for the full photo. Support staff see only whether a scan has one. Photos are kept 90 days, then the daily `delete-old-scan-photos` job deletes them (backendREADME.md, "Scan photos"). |
| Refund, or a billing question | Player → **Stripe customer** link | Refunds and credits are made in Stripe's dashboard, not here. |

### Comped Pro

Gives a player Pro without payment for a number of days (a second comp adds to the first). It is
kept apart from their Stripe subscription:

- It is refused for a player with a paid subscription (active, trialing or cancelling): credit them
  in Stripe instead.
- If a paid subscription ends while a comp is running, the player stays Pro until the comp ends.
- When it runs out, the hourly `expire-comped-pro` job makes them Free again, and they leave clubs
  past the Free limit, as any downgrade does. **End comped Pro** does that at once.
- The app shows it as "Pro (complimentary)" until its end date, with nothing to manage or cancel.
  The player can't subscribe while it runs; they can once it ends.
- Deleting the account ends it, and a restore doesn't bring it back.

## Retailers

**Retailers** holds each bottle's retailer links, behind the **Buy** button in the app's Cellar
(cincin_backend#97). Search for a bottle by name, producer or ID; with no search, the page lists
the bottles that have links.

- Each link has the retailer's name, an `https://` link to the bottle, an optional price and
  currency, and a **bid**: what the retailer pays per click, entered in dollars and stored in cents.
- The bottle's **featured seller** is its link with the highest bid. A tie goes to the lower price,
  then the older link. The page marks it **Featured**. The Cellar's Buy button opens that link and
  records the click (`affiliate_clicks`, source `cellar`); a bottle with no link shows **Find a
  Stockist** instead, a web search for it.
- Support staff can look; admin staff add, change and remove links. Each change is in the audit
  log, with the bid before and after.
- Removing a link keeps its clicks, with their retailer and bottle, for the retailer's bill.
- Bids are agreed with each retailer outside the app and entered here. There is no self-serve
  portal for retailers yet.

## Settings and flags

**Settings & flags** lists what staff can change without a deploy. Admin staff change them; every
change and reset is in the audit log. A change applies at once on the API server that made it, and
on every other within 30 seconds. **reset** puts a setting back to its default from `src/config`
(some read from the environment, such as `CONSENT_REQUIRED`).

| Group | Settings |
|---|---|
| Free tier | Bottle scans per month; Cellar Clubs a Free player can be in; guess timer for Free hosts |
| Game rules | Most rounds; shortest and longest guess timer; lobby expiry; sponsored bottle bonus |
| Feature flags | Require Terms and Privacy acceptance; maintenance mode and its message |

The API always enforces the values set here. The player app reads the ones meant for players from
`GET /api/app-config` (no sign-in) when it starts and every 5 minutes (cincin_frontend#88), so a
change reaches its choices and wording within a few minutes. Until it has read them, or when it
can't, it uses the defaults.

**Maintenance mode** answers players' API requests with 503 `{ error: "maintenance", message }`.
Still open: this dashboard, signing in and out, `/api/app-config`, unsubscribe links and provider
webhooks. Games already running over the live connection carry on.

**Require Terms and Privacy acceptance** stops every player who hasn't accepted the current
documents (409 `consent_required`). Only turn it on once the app version with the acceptance step
is live (frontend#73), or every player is locked out.

## Scheduled jobs

**Scheduled jobs** lists the API's jobs (`src/jobs/cronScheduler.js`): what each does, its schedule,
when it next runs and how its last run went. Each job's page shows its runs of the last 30 days, on
its schedule or started by staff, how long each took and the error of one that failed.

Admin staff can:

- **Run now:** runs the job once, at once, on the API server that gets the request, whether or not
  the job is on. Refused while a run of it is going.
- **Turn off** and **Turn on:** an off job doesn't run on its schedule on any server until it's
  turned on again.
- **Change its schedule:** a cron expression of five fields (minute, hour, day of month, month,
  day of week) in the server's time zone (UTC on Sevalla). One that is invalid, or doesn't run within
  a year, is refused.
- **Reset to default:** on again, on the schedule in the code.

A change applies at once on the server that made it, and within 30 seconds on the others. Every
change and every **Run now** is in the audit log. A run still going after 6 hours shows as
**Cut off**: its server stopped mid-run.

The jobs run only on an API with `CRON_ENABLED` not `false`; the page says when they don't. Each API
server runs them, so with more than one web instance a job runs once on each: keep the web process
at one instance, or run the jobs on one process only (`CRON_ENABLED=false` on the others).

## Configuration

**Configuration** shows what the API runs with from its environment: URLs, CORS origins, which
integrations are set up (Stripe, SendGrid, push, age check, AI, Sentry, sign-in providers), the AI
models, consent versions, rate limits and prices. Secrets are never shown, only whether they are
set. These change only by changing the environment on Sevalla and redeploying.

## Announcements (admin)

An announcement goes into the notification list of every open account in its audience (all, Free
or Pro). It is in-app only: news sent by push or email needs the player's marketing consent, so
that goes through SendGrid's marketing tools instead. It can't be taken back once sent.

## The audit log

`staff_actions`: who (their account and a copy of their email), what, to which player, club,
setting, announcement or retailer link, the details (the reason given, the before and after), and when. Entries
name players by ID only, never by email, so the log keeps no copy of personal data the purge
erases. Admin staff read the whole log under **Audit log**; each player's and club's page shows the
entries about it.
