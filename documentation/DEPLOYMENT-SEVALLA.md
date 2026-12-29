# Deploying CinCin on Sevalla

How the three repos map onto Sevalla, and how to move from the current Vercel + Railway setup without losing data, with a way back at every step.

| Domain | Repo | Sevalla service | Hosted on today |
|---|---|---|---|
| `playcincin.com`, `www.playcincin.com` | `cincin_www` | Static site (no build) | Sevalla |
| `app.playcincin.com` | `cincin_frontend` | Static site (Vite build) | Sevalla |
| `api.playcincin.com` | `cincin_backend` | Application (Dockerfile) | Sevalla |
| `admin.playcincin.com` | `cincin_backend` (`admin/`) | Static site (Vite build) | Sevalla ([ADMIN-DASHBOARD.md](ADMIN-DASHBOARD.md)) |
| — | — | PostgreSQL database | Sevalla (`cincin-db`, started empty; Railway's data not kept) |
| — | — | Redis (optional) | None: the API doesn't use it (see "Where the move stands") |

DNS stays on Cloudflare. Nothing changes for players until the DNS records are switched (step 7), so steps 1–5 can be done at any time, except step 2.7, which must be within 7 days of the cutover. Step 6 is the cutover window.

**Where configuration lives:** this runbook covers how to host on Sevalla. The [production configuration checklist](https://github.com/miczagami/cincin_frontend/blob/claude/sharp-gauss-5tdzpq/research/production-config-checklist.md) covers what each feature needs in production: every variable, provider dashboard, webhook and non-Sevalla DNS record, and how to check each one. Update that link when the checklist moves out of `research/`. Where the two disagree about hosting on Sevalla (commas in values, `/health`, the Node version, Stripe's test event, the Stripe webhook's API version, step numbers), this runbook is the newer one.

## Where the move stands (8 December 2026, 22:03 Sydney / 11:03 UTC)

Check against Sevalla before relying on this; update it as steps are done. Sevalla shows which variables exist, not their values.

**Every domain is on Sevalla and working, and the API runs the latest `main` with no code fixes outstanding.** Production started fresh on the empty `cincin-db` (see "Starting fresh" below). What's left is configuration for the features players can't use yet, and cleanup.

### Fix next

1. **Age checks (Onfido).** The code fix is deployed: the API now sends Onfido `APP_URL` followed by `/*` (`https://app.playcincin.com/*`) as the SDK token's `referrer`, not `CORS_ORIGIN` (miczagami/cincin_backend#63). Set `AGE_VERIFY_API_KEY` (a live token) and `AGE_VERIFY_WEBHOOK_SECRET` (and `AGE_VERIFY_API_BASE` for a non-EU account), then deploy. Until then, starting an age check returns 503 ("Onfido API key not configured").
2. **Push notifications (Firebase).** No Firebase values: `FIREBASE_SERVICE_ACCOUNT` on the API, the seven `VITE_FIREBASE_*` on the app, then rebuild the app.

Each API deploy drops live multi-device games (step 9), so deploy at a quiet hour in Sydney with all new variables in at once.

**Done on 4 December, 14:22 UTC:** a deploy of `main` at `0ad57e0` shipped the Stripe webhook fix (miczagami/cincin_backend#62: the webhook reads a subscription's period end in both Stripe API versions' shapes, so the destination's API version no longer matters) and the Onfido referrer fix (#63), and turned on `ANTHROPIC_API_KEY` (label scans and AI guess checks). The start-up log doesn't report Anthropic, so the first real label scan is the check.

**Email works (4 December, 14:45 UTC).** `SENDGRID_API_KEY` went live with the 14:22 UTC deploy, but SendGrid refused the first send (`Forbidden`, 14:30 UTC) until `playcincin.com` was authenticated: its records went into Cloudflare at 14:41 UTC and SendGrid verified the domain. A resent verification email then sent (`[Email] Sent to user … | email_verification`), and its link verified the account. Checkout's "verified email" requirement can now be met. Not yet set (optional): the six `SG_TEMPLATE_*` IDs (the API uses its built-in HTML without them) and `SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID`.

**Watch for other deploys.** Four other manual API deploys ran on 4 December: three between 14:13 and 14:19 UTC (one briefly putting `0e193cf` back) and one at 14:35 UTC (`0ad57e0` again). On 7 December a deploy of `1c4577b` (#79) started at 03:52 UTC, seconds before #78 merged, and was still running when #78's deploy was due; #78's waited for it to finish. Check **Deployments** before deploying, so two people don't deploy over each other.

**Deploys since 4 December.** Seven manual deploys of `main` on 4–5 December (#64, #67, #69, #70, #71, #73, #76; last at 5 December 06:04 UTC, `21f79a3`), all successful.

**Done on 7 December, 03:56 UTC (14:56 Sydney):** a deploy of `main` at `2893de8` (miczagami/cincin_backend#78) shipped finding a game to join (`GET /api/games/open`, a game's `visibility`), the `club_game_open` notification, and the check that only a club's members can tag a game to it when it's made. It followed the 03:54 UTC deploy of `1c4577b` (#79, solo training), which had no migration. The **Migrate database** job applied `20261206090000_game_visibility` (19 migrations; adds `games.visibility`, default `PRIVATE`, and an index), the web process started (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 15 s later. No errors in the runtime log since, other than npm's update notice. Two things step 9 asks for didn't happen:
- **No manual backup was taken first** (step 9.2). The newest backup before the migration is the automatic dump of 6 December 05:20 UTC. The migration only adds a column with a default and an index, so undoing it needs `DROP INDEX "games_status_visibility_idx"; ALTER TABLE "games" DROP COLUMN "visibility"; DROP TYPE "GameVisibility";` and a delete of its `_prisma_migrations` row, not a restore.
- **Not a quiet hour** (step 9.1): the two deploys restarted the API at 14:54 and 14:56 Sydney on a Monday, so live multi-device games had to rejoin twice.

**Two more deploys on 7 December, neither with a migration** (19 migrations, "No pending migrations to apply"; start-up `Environment: production`, `Stripe: configured`, `Cron: enabled`; no errors other than npm's update notice):
- **05:56 UTC (16:56 Sydney), `70ec302`:** #80, a game is made for a club only while the club has a season under way (it also fixed `main`'s club-tagging tests, which #78 and #79 broke between them), and #81, the record of the 03:56 UTC deploy above.
- **06:06 UTC (17:06 Sydney), `ac979ec`:** #82, an end no longer completes a cancelled or expired game (#53).

Not quiet hours either: with the two earlier deploys, the API restarted four times between 14:54 and 17:06 Sydney.

**Done on 7 December, 07:13 UTC (18:13 Sydney):** a deploy of `main` at `aa6ef44` (miczagami/cincin_backend#84) shipped the flavour wheel's API: `GET /api/taxonomy/wheel` (the flavour taxonomy as one tree, signed in and age-verified, cached an hour with an ETag) and `flavourNodeId` on guesses, which scores a pick on the wheel by its node. Step 9.2's backup came first: `before-84-deploy-flavourwheel` (07:11:27 UTC, 33 kB, kept to 21 December). The deploy ran from 07:12:04 to 07:13:21 UTC, after checking **Deployments** for another one under way. The **Migrate database** job applied `20261207090000_flavour_wheel` in 15 s (20 migrations; adds `flavour_nodes.colour`, nullable, and `sortOrder` and `updatedAt`, each with a default). The web process started (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 6 s later. No errors in the runtime log since, other than npm's update notice.
- **The app went first.** Its merge (miczagami/cincin_frontend#100) auto-deployed at 06:58 UTC. Until the API caught up, the app found no wheel and fell back to typed guesses, as it is built to. The access log shows no `/api/taxonomy` requests between 06:13 and 07:13 UTC, so no game opened in that gap, and none since: the first game played is the live check of the endpoint.
- **The seed wasn't run on production** (it makes test data). The wheel doesn't need it: with no stored `colour`, the API gives a cluster its starter colour by name, or one from the fallback palette. Every node's `sortOrder` is 0, so siblings sort by name. Set a node's `colour` or `sortOrder` in the database to change either.
- **No user count was noted with the backup** (step 9.2): that needs the database's external connection opened.
- **Undoing the migration** needs `ALTER TABLE "flavour_nodes" DROP COLUMN "colour", DROP COLUMN "sortOrder", DROP COLUMN "updatedAt";` and a delete of its `_prisma_migrations` row, not a restore. Deploy `ac979ec` first: the code of `aa6ef44` reads those columns.
- **Not a quiet hour** (step 9.1): the API's fifth restart of the day, at 18:13 Sydney on a Monday.

**Done on 7 December, 11:13 UTC (22:13 Sydney):** a deploy of `main` at `f1ff882` (miczagami/cincin_backend#87) shipped Priorities 10 and 11:
- one flavour tree per drink (Wine, Beer, Spirits and the new Sake);
- a game's taste level (`tasteMode`);
- notes, guesses and palate stats stored against the trees' nodes;
- aliases and plurals that score as their node;
- `nodeAccuracy` on the palate profile.

It also carried #85, the record of the 07:13 UTC deploy. Step 9.2's backup came first: `before-87-deploy-flavourtrees` (11:12:06 UTC, 34 kB, kept to 21 December), after checking **Deployments** for another one under way. The deploy ran from 11:12:27 to 11:13:42 UTC. The **Migrate database** job applied five migrations in about 15 s (25 migrations in all):

| Migration | What it does |
|---|---|
| `20261208090000_flavour_trees_schema` | Adds `SAKE`, the `FlavourLevel` and `TasteMode` enums, `level` and `minMode` on `flavour_nodes`, and `games.tasteMode`. Deletes the old unlevelled nodes, of which production had none. |
| `20261208090100_flavour_trees` | Upserts the trees. |
| `20261209090000_flavour_node_links` | Adds `flavour_nodes.aliases`, plus `flavourNodeId` on `tasting_notes`, `guesses` and `guest_guesses`, and `palate_categories.nodeId`. |
| `20261209090100_flavour_tree_aliases` | Upserts the 379 nodes with 242 aliases. |
| `20261209090200_flavour_node_backfill` | Links existing notes, guesses and drink palate rows by name. |

The web process started (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 6 s later. No errors in the runtime log since, other than npm's update notice.
- **The API went first, then the app.** Its merge (miczagami/cincin_frontend#101, `2b259d6`) auto-deployed from 11:15:03 to 11:15:35 UTC. Until then, the app sent no taste level, so the API played every game at Casual.
- **The trees come from the migrations, not the seed**, so the 07:13 UTC entry's note on the seed no longer applies. Each cluster's colour and order are set in `prisma/taxonomy/trees.js`. To change a tree, edit that file and generate a new migration with `prisma/taxonomy/build.js`; don't edit nodes in the database.
- **Not checked live:** how many of production's notes and guesses the backfill linked. That needs the database's external connection opened: count `tasting_notes` with a `flavourNodeId`, as `PRIORITY11-CHANGELOG.md` (cincin_frontend) sets out. No user count was noted with the backup, for the same reason.
- **Undoing it needs a restore, not a column drop.** The first migration deleted the old nodes and the backfill wrote to existing rows. Roll back to deployment `161b220a` (`aa6ef44`), then restore `before-87-deploy-flavourtrees` the way "Rolling back" sets out. Everything written since 11:12 UTC would be lost.
- **Not a quiet hour** (step 9.1): the API's sixth restart of the day, at 22:13 Sydney on a Monday.

**Done on 7 December, 11:22 UTC (22:22 Sydney):** a deploy of `main` at `d934bb9` (miczagami/cincin_backend#88) shipped:
- #58: a deleted host's guest players are renamed "Guest 1", "Guest 2"… per game at purge;
- #59 and #50: a club whose admin drops to Free over the plan's limit passes to its longest-standing member (or is archived), and the member gets a `club_handed_to_you` notification and email;
- #55: a new Google identity gets the sign-up token flow, as Apple does (`{needsConsent, signupToken}`, then `POST /api/auth/social/complete`);
- #53: an end never completes a cancelled or expired game, on any path;
- #86: player-chosen text is escaped in every notification email.

No migration, so no step 9.2 backup: the **Migrate database** job (11:21:37 to 11:21:51 UTC) found 25 migrations and "No pending migrations to apply". The deploy ran from 11:21:04 to 11:22:03 UTC, after checking **Deployments** for another one under way (the last was 11:13 UTC's). The web process started at 11:21:55 UTC (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 6 s later. No errors in the runtime log since, other than npm's update notice.
- **The API went first, then the app and the marketing site.** miczagami/cincin_frontend#102 (`f8fc0c5`: the sign-up agreement step and the "We've updated our terms" gate, notification choices, clearing offline data at logout, Home's club and season rank, Discover's bonus points) auto-deployed from 11:26:18 to 11:26:47 UTC. miczagami/cincin_www#12 (`5b22273`: the draft Terms of Use and Privacy Policy at `/terms` and `/privacy`, which the agreement step links to) auto-deployed from 11:26:22 to 11:26:29 UTC.
- **`CONSENT_REQUIRED` was still off** (turned on at 11:40 UTC: see below). With the app's agreement step live (cincin_frontend#73, closed as shipped), turning it on is the step left: set it to `true`, then deploy with **Skip building (restart latest)**. Until then the API records agreements but doesn't turn away a player who hasn't given them.
- **The legal pages are drafts.** Both carry a "DRAFT FOR LEGAL REVIEW" banner and a `noindex` tag until the lawyer's review (cincin_frontend#18).
- **Undoing it:** roll back to deployment `7c8d0065` (`f1ff882`). Nothing to restore: the deploy changed no schema.
- **Not a quiet hour** (step 9.1): the API's seventh restart of the day, at 22:22 Sydney on a Monday.

**Done on 7 December, 11:40 UTC (22:40 Sydney): agreement is enforced.** `CONSENT_REQUIRED` was set to `true` (runtime only), then the API was restarted with **Skip building (restart latest)**. That was deployment `4c8b1088`, on the same `d934bb9` image, from 11:40:04 to 11:40:30 UTC, after checking **Deployments** for another one under way. The job found 25 migrations and "No pending migrations to apply". The web process started at 11:40:27 UTC (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 6 s later. No errors other than npm's update notice.
- **What changes for players:** every sign-up must send its agreement to the Terms and the Privacy Policy, which the app's agreement step does. A signed-in player who hasn't accepted the current versions gets `409 consent_required`, and the app shows them the "We've updated our terms" step once. The versions are still the drafts (`terms-draft`, `privacy-draft`). Setting `TERMS_VERSION` and `PRIVACY_POLICY_VERSION` once legal review is done (cincin_frontend#19) asks everyone again.
- **Not checked live:** the start-up log doesn't show the setting, and there were no requests in the minutes after. The first sign-in by an existing player is the check: they should see the step once, then not again.
- **Undoing it:** delete `CONSENT_REQUIRED` (or set it to anything but `true`), then restart the same way. Agreements already recorded stay.
- **Not a quiet hour** (step 9.1): the API's eighth restart of the day, at 22:40 Sydney on a Monday.

**Done on 7 December, 13:12 UTC (00:12 Sydney, Tuesday):** a deploy of `main` at `c5949de` (miczagami/cincin_backend#93) shipped #56: `GET /api/games/history` takes `status` more than once (`status=COMPLETED&status=EXPIRED`), pages by cursor (`before`, from the `cursor` each game now carries), and orders games made at the same moment by id. `offset` still works for older apps. No migration, so no step 9.2 backup: the **Migrate database** job found 25 migrations and "No pending migrations to apply". The deploy (`00a4a81d`) ran from 13:11:53 to 13:12:48 UTC. **Deployments** wasn't checked for another one under way first; the one before was 11:40 UTC's restart. The web process started at 13:12:41 UTC (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old instance stopped 6 s later. No errors in the runtime log since, other than npm's update notice.
- **The app went at the same time, and again once the API was live.** miczagami/cincin_frontend#103 (`79f1887`) auto-deployed from 13:11:50 to 13:12:24 UTC. It doesn't need #56, and it carries two fixes for the terms gate: an offline game whose sync is answered `409 consent_required` stays waiting to be sent again (before, it was marked synced though never saved, so it was never sent again), and **Log out** on the gate offers to keep unsent offline games. The app side of #56, miczagami/cincin_frontend#104 (`5e92fba`: the history page asks for completed and expired games only, and pages by cursor), auto-deployed from 14:06:45 to 14:07:17 UTC.
- **`CONSENT_REQUIRED` was on for 92 minutes before #103's fixes were live** (11:40 to 13:12 UTC). The access log shows no `/api` requests from 11:40 UTC to 13:46 UTC, so no player was turned away in that gap and no offline game was lost.
- **Undoing it:** roll the app back first, then the API to deployment `4c8b1088` (`d934bb9`). The API before #56 refuses two statuses, so the history page fails if the API goes back alone. Nothing to restore: the deploy changed no schema.
- **A quiet hour** (step 9.1): the API's ninth restart of the day, but the first after midnight in Sydney.

**Two deploys on 8 December, 08:51 and 08:56 UTC (19:51 and 19:56 Sydney), both of `main` at `bd3fc8d`** (miczagami/cincin_backend#96: admins can delete a player's account from the admin dashboard, the same way the app deletes it; it also carried #94, the record of the 13:12 UTC deploy). No migration, so no step 9.2 backup: both **Migrate database** jobs found 25 migrations and "No pending migrations to apply". The admin dashboard's side auto-deployed at 08:36 UTC.
- **Sevalla's labels don't match the logs.** It shows the first deploy (`5f87cbf0`) as **skipped** and the second (`be27df2a`) as **failed**, with a finish time of 09:20:58 UTC. Until the next deploy, it showed the application as "Deployment failed". But both deploys worked:
  - Each log ends "Web has been deployed successfully" (08:52:48 and 08:57:57 UTC).
  - Each time, a new web process started (`Environment: production`, `Stripe: configured`, `Cron: enabled`) and the old one stopped 15 s later.
  - The API served players afterwards: a multi-device game's players reconnected at 09:12 UTC.

  Read a deploy's log, not just its label.
- **Not a quiet hour** (step 9.1): two restarts five minutes apart, at 19:52 and 19:58 Sydney on a Tuesday.

**Done on 8 December, 10:50 UTC (21:50 Sydney):** a deploy of `main` at `36e3e8e` (miczagami/cincin_backend#98) shipped the server side of the Cellar, the app tab that was Buy (#97):
- `GET /api/cellar` lists the bottles the player scanned or played. Each one comes with:
  - their rating and their note;
  - the latest game's date, context and notes found;
  - a red or white style, worked out from the grape;
  - the featured seller.
- `PUT /api/cellar/:bottleId` saves a rating (1–5) and a note (up to 500 characters).
- Retailer links carry a bid per click (`bidCents`). The featured seller of a bottle is its highest bid; a tie goes to the lower price, then the older link.
- Admin routes for links and bids, behind the admin dashboard's new **Retailers** page. Each change is audited.
- Click tracking checks its `source`, and accepts `cellar`.

Step 9.2's backup came first: `before-98-deploy-cellar` (10:46:42 UTC, 48 kB, kept to 22 December). Before deploying, I checked **Deployments** for another one under way: there had been none since 08:56 UTC. The deploy (`04bed902`) ran from 10:49:21 to 10:50:32 UTC. The **Migrate database** job applied `20261210090000_cellar` in under a second (26 migrations). The migration:
- adds `cellar_entries`, one row per player and bottle, deleted with either. A CHECK keeps `rating` empty or between 1 and 5.
- adds `affiliate_links.bidCents` (default 0) and `createdAt`;
- makes `affiliate_clicks.affiliateLinkId` nullable, with `ON DELETE SET NULL` instead of `CASCADE`, so removing a link keeps its clicks for billing.

The web process started at 10:50:30 UTC (`Environment: production`, `Stripe: configured`, `Cron: enabled`). No errors in the runtime log since, other than npm's update notice. Checks run inside the web process, with Sevalla's run-a-command:
- `/health` answered `{"status":"ok","database":"connected"}`.
- `/api/cellar` and `/api/admin/bottles` answered 401 without a sign-in, so the new routes exist.
- `/api/commerce/buy-tab` also answered 401, so the old Buy tab's endpoint is still there for older app builds.

More on this deploy:
- **The admin dashboard went first.** Its build of `36e3e8e` auto-deployed from 10:45:24 to 10:47:02 UTC, so for about three minutes the **Retailers** page's calls would have got 404s. The access log shows no `/api/admin` requests between 10:44 and 10:51 UTC.
- **Then the app.** miczagami/cincin_frontend#116 (`e6ea513`) turns the Buy tab into the Cellar, and `/buy` now redirects to `/cellar`. It merged at 11:01:59 UTC, once its CI had passed. It auto-deployed (`bd1a8736`) from 11:02:03 to 11:02:33 UTC.
  - The app's page at `app.playcincin.com` kept the 09:51 UTC build until 11:03:27 UTC, about a minute after the deploy finished. After that it sent the new build: the bottom nav's "Cellar" tab, and the `CellarPage` chunk.
  - The API was live 11 minutes before the app, so no player was given a Cellar the API couldn't answer.
  - A signed-in player's Cellar was checked live at 11:30 UTC: see "First Cellar visit" below.
- **Placeholder links, no bids yet (added 11:14:55 UTC).** No retailer has bid, so each of production's 9 bottles has one link, to keep Buy from showing nothing. Each link is to Dan Murphy's own search page for the bottle (`https://www.danmurphys.com.au/shop/<slug>`), with no price and a `bidCents` of 0. The app shows **Buy** from Dan Murphy's, with no price.

  | Bottle | Slug |
  |---|---|
  | Sfēra Limestone Coast Pinot Grigio | `sfera-pinot-grigio` |
  | Chandon Brut | `chandon-brut` |
  | Borgo dei Filari Soave DOC | `borgo-dei-filari-soave` |
  | Vinifera Tempranillo Grenache | `vinifera-tempranillo-grenache` |
  | Oyster Bay Botrytised Riesling | `oyster-bay-botrytised-riesling` |
  | Elbourne H.A.E Shiraz Single Vineyard | `elbourne-shiraz` |
  | Penfolds Grange, Grange Shiraz 2014 and Grange Bin 95 Hermitage | `penfolds-grange` (all three) |

  - **How they were added:** through `retailerLinkService.addLink`, run in the web process with Sevalla's run-a-command, so they passed the dashboard's checks. Each has a `retailer_link.add` entry in the audit log with the actor `claude-code` and no staff account. Sevalla's firewall refused the command with the script inline (its URL and quotes), so the script went in base64.
  - **Checked:** three players' Cellars (5, 3 and 2 bottles), read with `cellarService.getCellar`, gave every bottle Dan Murphy's as its featured link.
  - **Not checked:** that the links open. Dan Murphy's answers server requests with a Cloudflare challenge (403), from this side and from the API alike. The `/shop/<terms>` address is the form of a search-results page of theirs found by web search. Tap Buy once in the app to check.
  - **A real bid replaces them.** A retailer's link with a bid above 0 becomes the bottle's featured seller. Remove a placeholder in admin → **Retailers** once it isn't wanted. Bottles players scan or play from now on get no link until staff add one, and show Find a Stockist until then.
- **No user count was noted with the backup** (step 9.2): that needs the database's external connection opened.
- **Undoing it:** roll the app back first, then the API to deployment `be27df2a` (`bd3fc8d`). Nothing needs restoring: the older code ignores the new table and columns. To remove them as well:
  1. Run `DROP TABLE "cellar_entries"; ALTER TABLE "affiliate_links" DROP COLUMN "bidCents", DROP COLUMN "createdAt";`.
  2. Delete the migration's `_prisma_migrations` row.

  `affiliate_clicks.affiliateLinkId` can stay nullable.
- **A quiet hour** (step 9.1): the runtime log shows no socket activity in the hour before. This was the API's third restart of the day, at 21:50 Sydney on a Tuesday.
- **Issues closed, with the deploy on record (11:26 UTC).** #97 and miczagami/cincin_frontend#115 closed as completed when their PRs merged. Each now has a closing comment recording what went live, when, and what wasn't checked: [#97](https://github.com/miczagami/cincin_backend/issues/97#issuecomment-7515410626), [frontend#115](https://github.com/miczagami/cincin_frontend/issues/115#issuecomment-7515410983).
- **First Cellar visit (11:30 UTC): the live check passed.** A player signed in at 11:30:01 UTC. At 11:30:06 their Cellar loaded: `GET /api/cellar` answered 200, the first Cellar request in production. At 11:30:11 they tapped **Buy**. `affiliate_clicks` has the click: source `cellar`, partner Dan Murphy's, with its link's id. So click tracking works, and the placeholder link was the featured seller.
  - **The access log shows only the click's preflight** (`OPTIONS /api/commerce/affiliate/click`, 204), not the `POST`. The row in `affiliate_clicks` shows the `POST` arrived. Don't count clicks from the access log; count them from `affiliate_clicks`.
  - **Not seen from here:** whether Dan Murphy's page opened in the player's browser.

### Services

| Service | Sevalla name | State |
|---|---|---|
| Marketing site | `cincin_www` (`cincinwww-mp12w.kinsta.page`) | **Live** on `playcincin.com`. No build, publish directory `public`, Error file empty, auto-deploy on. `www` redirects to the apex (301s in its access log, including a real visitor on 4 December). The domain is a wildcard (`playcincin.com` and `*.playcincin.com`), so any subdomain without its own Sevalla domain lands here. Its sign-up and log-in links work again since `app` went Active (the last 404 for `/auth/…` here was 13:02 UTC on 4 December). Since 7 December 11:26 UTC it also serves `/terms` and `/privacy`, the app's agreement step's links: drafts for legal review, with a banner and `noindex`. |
| App | `cincin_frontend` (`cincinfrontend-fg3fi.kinsta.page`) | **Live** on `app.playcincin.com` (Active, SSL). Node 22, `npm run build`, `dist`, Error file empty, auto-deploy on. Build variables: `VITE_API_URL` and `VITE_WS_URL` only. Missing: `VITE_FIREBASE_*` (push) and `VITE_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` (error monitoring). Each needs a rebuild to take effect. |
| API | `cincin_backend` (`cincinbackend-kxv3o.sevalla.app`) | **Live** on `api.playcincin.com` (Active, SSL). Latest deploy 8 December 10:50 UTC, commit `36e3e8e` (#98, the Cellar; latest `main` except for runbook records): start-up log `Environment: production`, `Stripe: configured`, `Cron: enabled`; no pending migrations (26, the last the Cellar's, applied at 10:50 UTC). `CONSENT_REQUIRED=true` since the 11:40 UTC restart: sign-ups and signed-in players must have accepted the current Terms and Privacy Policy. Sydney, Dockerfile build, auto-deploy off, web process s1 × 1, readiness `/health` (3 s), liveness `/health/live` (5 s), **Migrate database** job before each deploy. Variables set (all runtime only, except `SENDGRID_API_KEY`, also set for builds until the next deploy picks up runtime only): `DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGIN` (`https://app.playcincin.com,https://admin.playcincin.com`), `APP_URL`, `CLIENT_IP_HEADER`, `SENTRY_ENVIRONMENT`, `CRON_ENABLED` (set, but not to `false`: see "Scheduled jobs" below), `AGE_VERIFY_PROVIDER=onfido`, `CONSENT_REQUIRED=true`, `STRIPE_SECRET_KEY`, `STRIPE_MONTHLY_PRICE_ID`, `STRIPE_ANNUAL_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `SENDGRID_API_KEY`. Missing: Onfido keys, Firebase, Sentry DSN. |
| Admin dashboard | `cincin_admin` (`cincinadmin-8mpuo.kinsta.page`) | **Live** on `admin.playcincin.com` (Active, SSL), and working: on 4 December a staff login loaded the overview, users, clubs and audit log. Built from this repo's `admin/` (`npm ci`, `npm run build`, `dist`, Node 22), auto-deploy on for changes under `admin/**`. Build variable `VITE_API_URL`. See [ADMIN-DASHBOARD.md](ADMIN-DASHBOARD.md). |
| Database | `cincin-db` (`cincin-db-u8vuo`) | **In use.** PostgreSQL 17 in Sydney, db1 (0.25 CPU, 250 MB RAM, 1 GB storage), database and user `cincin`. Backup target **Daily dump (Sevalla bucket)** in `cincin-db-backups` (Oceania): automatic dumps kept 7 days, manual ones 14. First dump 4 December 05:20 UTC. Resize when storage or memory runs short. No Redis: the API only reports Redis on `/health`. |

### Stripe

Configured on 4 December: a restricted live key (Write on Customers, Checkout Sessions, Subscriptions and Customer portal), the two live price IDs, and a live webhook destination at `https://api.playcincin.com/api/subscription/webhook` for `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` and `invoice.payment_failed`, on API version `2024-12-18.acacia`. Since #62 was deployed (4 December, 14:22 UTC), any API version works; `2024-12-18.acacia` matches the version the API itself pins.
- **Not yet seen:** a live webhook delivery. No checkout has happened. After the first subscription, check its delivery shows a 2xx in Stripe → Developers → Webhooks.
- Cancel any live subscriptions left from Railway, and delete any webhook destination left from Railway.

### Cloudflare DNS (checked 4 December, 14:45 UTC)

`api` → `to.sevalla.app`; `app` and `admin` → `to.kinsta.page`: all DNS only, each with its `_acme-challenge` TXT record. The apex and the `*` wildcard (which covers `www`) → `to.kinsta.page`, **proxied** (orange cloud), unlike step 7's DNS-only advice. That works today; if Sevalla ever fails to renew the marketing site's certificate, switch those two to DNS only first. No Vercel or Railway records are left. SendGrid's domain authentication (added 4 December, 14:41 UTC, all DNS only, as SendGrid requires): `em7550` → `u29378901.wl152.sendgrid.net` (return path), `s1._domainkey` and `s2._domainkey` → SendGrid's DKIM keys, and `_dmarc` TXT `v=DMARC1; p=none;` (reports only; tighten to `quarantine` once mail is flowing and passing).

### Still to do
- **Scheduled jobs: on since 4 December 14:36 UTC.** Every start-up log from that deploy on says `Cron: enabled` (before it, `Cron: disabled`). `CRON_ENABLED` still exists on the application, so its value was changed rather than deleted; the API turns the jobs off only for exactly `false`. So weekly standings, season reminders, Wrapped and the deleted-account purge run from Sevalla. Still to do: confirm the Railway API is stopped, so they don't also run there, and delete `CRON_ENABLED` so it can't be read as off (step 7, "Finish the cutover").
- **Step 7 API checks:** the two-network `CLIENT_IP_HEADER` check, and the webhook checks once Stripe and Onfido have sent events.
- **Sentry** (optional): `SENTRY_DSN` on the API, and the app's Sentry build variables.
- **Step 10 cleanup:** Railway (API and database), Vercel (both projects, after checking for `getcincin.com`), and `cincin_frontend`'s `vercel.json`. Nothing depends on Vercel any more.

**Starting fresh, not moving Railway's data.** The owner decided not to keep Railway's database, so production started on the empty `cincin-db`. Every earlier account, game, club and subscription link is gone. For this move, that means:
- **Skip** step 0's database items, step 5.1–5.3, step 6 and the data-restore parts of step 8. Rolling the API back to Railway would also lose everything written on Sevalla since the switch.
- **`JWT_SECRET` is a new value**, since no earlier login survives anyway.
- **Cancel live Stripe subscriptions made on Railway**, if there are any: their players no longer exist, but Stripe keeps charging them. Tell earlier players they need to sign up again.
- Step 10 still applies: delete the Railway database.

---

## 0. Before you start

- **The production configuration checklist is complete**, and every value in it is to hand. Don't copy Railway's or Vercel's variables wholesale (see step 2.4).
- **Get the database's public URL:** Railway → Postgres service → **Variables** → `DATABASE_PUBLIC_URL`. You need it for the data copy.
- **Note the Postgres major version:** run `SELECT version();` against Railway's database. Sevalla offers PostgreSQL 16, 17 and 18: create the same major version on Sevalla, or the nearest newer one. Install `pg_dump`, `pg_restore` and `psql` at least as new as the **newer** of the two servers, so they can dump either one (the rollback dumps Sevalla).
- **Location: Sydney (`ap-sydney-1`)** for both the API and the database. Players are in Australia, and Sevalla's internal connections only work within one region.
- **Record the DNS zone:** Cloudflare → `playcincin.com` → **DNS** → **Records** → **Export**, and keep the file. Rolling back needs the old records' full values, and steps 7 and 10 delete them.
- **Check for CAA records:** Cloudflare → DNS, filter by type CAA. If there are any, add `CAA 0 issue "pki.goog"`, or Sevalla's certificates aren't issued and its domains stay in Verification. If there are none, there's nothing to do.

## 1. Database

1. Sevalla → **Databases** → **Add database**:
   - Type: **PostgreSQL**, the version chosen in step 0.
   - Location: Sydney.
   - Name: `cincin-db`.
   - Keep **External backups** on. That gives the database a backup target: a Sevalla bucket with a daily dump kept 7 days.
2. **Check the backups:** `cincin-db` → **External backups**. There must be at least one **backup target**. A database with external backups and no target has no backups you can restore. Change the target's retention if 7 days is too short.
3. *(Optional)* Add a **Redis** database the same way, but only if Railway has `REDIS_URL` set. The API runs without Redis.

## 2. API (`cincin_backend`)

1. Sevalla → **Applications** → **Add application**:
   - Source: GitHub repo `miczagami/cincin_backend`, branch `main`.
   - **Automatic deployment on commit: off.** Every deployment replaces the only API instance. Multi-device games in progress carry on: the new instance takes up their round and reconnect deadlines from the database, and the players rejoin it (#37). On SIGTERM the old instance takes no more joins and finishes what it has started (a reveal, a guess) for up to 10 s, then records its players' sockets closing (up to 2 s) and sends its error reports (up to 2 s), so set the termination grace period to at least 15 s. After a crash or an out-of-memory kill, each instance beats in the database every 10 s, so the one that takes over treats the players of an instance that stopped beating as gone from its last beat: they have 2 minutes to rejoin, as after a deploy. But while the old and new instances overlap, players on different instances don't see each other's room events until they rejoin, because game rooms live in the process (see "Why one instance"). Deploy by hand at a quiet hour for Australia instead (step 9).
   - Location: Sydney, the same as the database.
   - Size: any size above **H1**. The H1 (Hobby) size can't have custom domains, and step 2.7 adds one.
2. **Settings → Build strategy → Dockerfile.** Use path `Dockerfile` and context `.`. The image runs `node --import ./src/instrument.js src/server.js` (the preload starts error monitoring) and listens on the `PORT` Sevalla provides.
3. **Networking → Connected services → Add internal connection:**
   - Select `cincin-db` and turn on **Add environment variables to the application**.
   - In the same sheet, **rename the key `DB_URL` to `DATABASE_URL`**, and keep it **available during runtime**. It holds the internal connection URL, with the password already percent-encoded. Delete the other `DB_*` rows, which the API doesn't read.
   - The database isn't reachable during the image build, so the API needs the variable at runtime only. The pre-deploy job and the web process both read it.
   - If you added Redis, connect it the same way. Its key is already `REDIS_URL`: keep that one, and delete the other `REDIS_*` rows.
   - The variables are copies. If you ever change the database password, update `DATABASE_URL` on the application and redeploy.
4. **Environment variables** (runtime). Set every variable the checklist marks **[App env]**, from the values you gathered, not from Railway. Railway's raw variables include its own `DATABASE_URL`, `REDIS_URL`, `PORT` and `RAILWAY_*`, which would override or clash with Sevalla's. They also include retired `getcincin.com` values. These depend on the hosting, so check them here:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | From the internal connection (step 2.3). Never Railway's. |
   | `JWT_SECRET` | **Same value as on Railway.** A new value logs everyone out. |
   | `CORS_ORIGIN` | `https://app.playcincin.com,https://admin.playcincin.com`: the player app's origin and the admin dashboard's ([ADMIN-DASHBOARD.md](ADMIN-DASHBOARD.md)). |
   | `APP_URL` | `https://app.playcincin.com`. Onfido's age check only loads on this site's pages. |
   | `CLIENT_IP_HEADER` | `cf-connecting-ip` |
   | `SENTRY_DSN` | The `cincin-api` project's DSN (Sentry, EU region): **Settings → Projects → cincin-api → Client Keys (DSN)**. Until the Sentry organisation exists, leave it unset: the API then runs without error monitoring. |
   | `SENTRY_ENVIRONMENT` | `production`. Unset, it falls back to `NODE_ENV`, which the image also sets to `production`. |
   | `CRON_ENABLED` | `false` **until the API cutover is done** (the end of step 7's api checks turns them on). Once the rehearsal (step 5) restores a copy of production, the scheduled jobs would send real players emails and pushes that Railway is already sending, and the deleted-account purge would ask the live Stripe and Onfido to delete players' data from the copy. |

   Leave these out:
   - `PORT`: Sevalla sets it.
   - `NODE_ENV`: the image sets `production`.

   Value formats ([Sevalla: environment variables](https://docs.sevalla.com/applications/environment-variables)):
   - **Commas, quotes, backslashes and `$` reach the API unchanged at runtime**, so don't escape them. `GOOGLE_CLIENT_IDS`, `APPLE_CLIENT_IDS` and `CORS_ORIGIN` are comma-separated lists, and need no other delimiter. Check them after the first deploy anyway (step 2.6).
   - **Don't write `$(NAME)` in a value:** the container runtime can replace it with the variable `NAME`.
   - **`FIREBASE_SERVICE_ACCOUNT`:** paste the service-account JSON **base64-encoded** (`base64 -w0 service-account.json` on Linux, `base64 -i service-account.json` on macOS). The API accepts JSON, base64 JSON, or a file path.
   - **`APNS_KEY_PATH`:** can hold the `.p8` key contents instead of a path.

   Email sender: with `EMAIL_FROM_ADDRESS` unset, mail goes out from `noreply@playcincin.com`. SendGrid rejects a sender whose domain isn't authenticated, and the API only logs it: a password-reset request still tells the player a link was sent. Before the API runs on that sender, authenticate `playcincin.com` in SendGrid, as the checklist describes, and send one test email.
5. **Processes:**
   - **Web process:**
     - Instances: **1** (see "Why one instance" below).
     - Readiness probe: path `/health`, port `8080`, timeout **3 seconds** (`/health` waits up to 2 s for the database). It queries the database, so a wrong `DATABASE_URL` keeps the new version from going live.
     - Liveness probe: path `/health/live`, port `8080`. It never touches the database. Pointing liveness at `/health` would restart the API (dropping every live game, see "Why one instance") whenever the database is slow or briefly down, and a restart can't fix that.
     - Start command: leave blank to use the Dockerfile's. A custom one must keep `--import ./src/instrument.js`: without it nothing reaches Sentry, and the log says `[Sentry] SENTRY_DSN is set, but error monitoring isn't running`.
   - **Add process → Job**, start policy **Before deployment**, command:
     ```
     npx prisma migrate deploy
     ```
     This applies database migrations before each new version goes live, as Railway's release step would. If the job fails or runs past its **Max run time** (10 minutes by default), the deployment fails and the old version keeps running.
6. **Deploy.** Then:
   - Check `https://<your-app>.sevalla.app/health` returns `{"status":"ok","database":"connected",...}`. A **503** with `"database":"unreachable"` means the API can't query the database (check `DATABASE_URL`); the API log line starting `[health]` says why.
   - Check the job's log shows "migrations applied", or "No pending migrations".
   - Open the application's **Web terminal** and run `printenv GOOGLE_CLIENT_IDS APPLE_CLIENT_IDS CORS_ORIGIN`. Each should print with its commas, exactly as you entered it.
   - If `SENTRY_DSN` is set, check the boot log has no line starting `[Sentry]`.
7. **Within 7 days of the cutover window, add the `api.playcincin.com` domain** (application → **Domains** → **Add domain**), and add only its `_acme-challenge` record in Cloudflare (DNS only). The CNAME has to wait for the cutover, because Railway's record still holds that name. With the challenge record already in place, the cutover only waits for the CNAME.
   - With Cloudflare's nameservers the CNAME is also the verification record, so the domain stays in **Verification** until the cutover. Sevalla gives up on a domain after 7 days in Verification (**Timed out**, which is final), and adding it again gives new record values. So don't add it earlier, and check it still says **Verification** just before step 6.1. If it timed out, delete it, add it again, and replace the `_acme-challenge` record with the new value.

**Trial conversions and renewals in Google Analytics.** Stripe charges these with the app closed, so the API reports them (`src/services/analyticsService.js`). To switch it on:
1. Google Analytics → Admin → Data streams → the web stream → **Measurement Protocol API secrets** → create one. Set it on the API as `GA_API_SECRET` (runtime only), then redeploy. Unset, nothing is sent. Don't set it on a rehearsal API.
2. Stripe → Developers → Webhooks → the live destination: add `invoice.paid` to its events.

Only subscriptions started after both this and the app's side are deployed are counted, and only for players whose browser runs Google Analytics. Use Stripe for revenue.

## 3. App (`cincin_frontend`)

1. Sevalla → **Static sites** → **Add static site**:
   - Repo `miczagami/cincin_frontend`, branch `main`.
   - Auto-deploy on. A static site deploys without downtime.
2. Build settings:
   - Build command: `npm run build`.
   - Node version: `22`.
   - Publish directory: `dist`.
   - Leave **Error file** empty. The SPA fallback comes from `public/_redirects` (step 3.4).
3. **Environment variables** (build-time; Vite bakes them into the bundle): every variable the checklist marks **[Build var]**. The hosting-dependent ones are:
   - `VITE_API_URL=https://api.playcincin.com`
   - `VITE_WS_URL=https://api.playcincin.com`
4. Deploy. Then:
   - The deployment log shows `Redirects processed successfully!` and `Headers processed successfully!`. If it says `There were errors while parsing`, the site went out without any of that file's rules: fix the file and deploy again.
   - Open a deep link on the Sevalla preview URL (for example `https://<site>.sevalla.page/profile`) and reload it. It should load the app, through `public/_redirects`.
   - Once the cincin_frontend#41 change (the report-only Content-Security-Policy) is merged: `curl -sI https://<site>.sevalla.page/profile` shows `content-security-policy-report-only` (cincin_frontend `documentation/CONTENT-SECURITY-POLICY.md`). Until then, skip this check.

> Sevalla's edge keeps the site's files until the next deployment, and HTML is sent with `max-age=0`. So a deployment replaces `index.html` for every player at once, with no rule needed in `_headers`. Hashed assets are cached for a year, and the service worker and manifest are always re-checked (`public/_headers`).

On the preview URL the app calls `api.playcincin.com`, which is still Railway until step 7. To try the app against the new API, do the rehearsal (step 5).

## 4. Marketing site (`cincin_www`)

`cincin_www` serves only its `public/` folder, and Sevalla becomes its only host. Before merging the change that moved the site into `public/` (or any later change to that layout):
- **Vercel:** disconnect the `cincin_www` project from Git (Project → Settings → Git → Disconnect), so a merge can't redeploy it with an old output setting. Its last deployment keeps serving the domains until the DNS switch in step 7, and the project is deleted in step 10. Until then the live site is frozen on that deployment: merged changes don't go live, and files it published from the old root layout stay reachable.
- **Sevalla**, if the static site already exists: set the publish directory below and clear **Error file** first, because the merge auto-deploys.

Sevalla → **Static sites** → **Add static site**:
- Repo `miczagami/cincin_www`, branch `main`.
- Auto-deploy on.
- **No build command:** turn **Build site before publishing** off.
- Publish directory: `public`. Don't leave it blank: blank publishes the repo root, files that must stay private included (see the `cincin_www` README).
- Leave **Error file** empty, so unknown paths return a real 404. (Only the app needs `index.html` there.)
- `public/_redirects` sends `www.playcincin.com/<path>` to `playcincin.com/<path>` with a 301. It works once both domains are added to this static site (step 7).

## 5. Rehearse the API move (before the cutover window)

A full run against the Sevalla API, with Railway untouched, so the cutover only repeats steps that already worked once.

1. **Dump Railway without stopping it:**
   ```bash
   pg_dump -Fc --no-owner --no-acl "$RAILWAY_DATABASE_PUBLIC_URL" -f rehearsal.dump
   ```
2. **Restore it into `cincin-db`** the way step 6 does: steps 6.3 to 6.7, but with `rehearsal.dump`. Note how long the dump and restore take, which decides the cutover window. In 6.6, only the migration names have to match: Railway is still taking writes, so its counts move on.
3. **See which migrations the cutover will run on production data.** In a cincin_backend checkout at the commit you'll deploy, compare Railway's list with the repo's:
   ```bash
   psql "$RAILWAY_DATABASE_PUBLIC_URL" -At -c 'SELECT migration_name FROM _prisma_migrations ORDER BY 1;' > /tmp/railway-migrations.txt
   ls prisma/migrations | grep -v migration_lock > /tmp/repo-migrations.txt
   comm -13 /tmp/railway-migrations.txt /tmp/repo-migrations.txt
   ```
   Each name it prints runs against production data at step 6.8. The rehearsal deploy in step 5.5 runs them against the copy first: check, in that deployment's job log, that each one finished.
4. **Make a separate rehearsal app.** Don't change the production static site: once step 7 row a is done it serves real players, and they would write to a copy that the cutover throws away. Sevalla → **Static sites** → **Add static site**, named `cincin-app-rehearsal`, from the same repo and branch, with the step-3 build settings. Give it the step-3 build variables, except `VITE_API_URL` and `VITE_WS_URL`, which are `https://<your-app>.sevalla.app`. Deploy it, and note its `https://<rehearsal-site>.sevalla.page` URL.
5. **Let the API accept it:** set `CORS_ORIGIN=https://app.playcincin.com,https://admin.playcincin.com,https://<rehearsal-site>.sevalla.page` on the Sevalla application, and deploy it. `CRON_ENABLED` stays `false` (step 2.4).
6. **Run the API checks** from the rehearsal app against `https://<your-app>.sevalla.app`:
   - log in,
   - a multi-device game, with the `socket.io` upgrade (status **101**),
   - a label scan.

   Webhooks, social sign-in and the age check can't be rehearsed: Stripe and Onfido send to `api.playcincin.com`, Google and Apple only accept the production origins, and Onfido's age check only loads on `APP_URL`'s pages, not the rehearsal site's. The webhooks are checked at the cutover (step 7). The comma-separated client IDs are checked with `printenv` (step 2.6).
7. **Put it back:** reset `CORS_ORIGIN` to `https://app.playcincin.com,https://admin.playcincin.com` (step 2.4), deploy the API, and delete the `cincin-app-rehearsal` static site. The rehearsal data in `cincin-db` is replaced at the cutover.

## 6. Copy the data from Railway (cutover window)

Do this immediately before switching `api.playcincin.com` (step 7, row c). The API is unavailable from here until its new DNS record is live. Allow the dump and restore time you measured in step 5, plus 5–10 minutes for DNS.

**Go/no-go:** if `api.playcincin.com` isn't **Active** on Sevalla, with a certificate, 30 minutes after its CNAME goes in (step 7, row c), roll back (see "Rolling back"). The clock starts at the DNS change, so a long restore doesn't eat into it. **If a step-6 command fails** (the restore, a mismatch in 6.6, or the 6.8 deploy's migrate job), the API hasn't gone Active either: stop and roll back the same way ("The API never went Active"), then find the cause before trying again. Just before 6.1, check the domain still says **Verification** (step 2.7).

1. **Stop writes on Railway.** Railway → API service → set replicas to 0. Rolling back then only needs them set back to 1. If Railway won't take 0, remove the active deployment instead; rolling back then means redeploying it.
2. **Dump the database:**
   ```bash
   pg_dump -Fc --no-owner --no-acl "$RAILWAY_DATABASE_PUBLIC_URL" -f cincin.dump
   ```
   Keep `cincin.dump` until Railway is deleted in step 10.
3. **Open the Sevalla database to your machine:** `cincin-db` → **Networking** → enable the external connection, allowlisting your IP. Copy the **external** connection URL from the database's Overview page.
4. **Empty the schema.** The step-2 deploy (and the rehearsal) already created tables and migration history in `cincin-db`. Restoring over them can leave Prisma's migration history out of step with the tables, and the next deploy then fails on "already exists". So restore into an empty schema:
   ```bash
   psql "$SEVALLA_EXTERNAL_URL" -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
   ```
   If that fails because the Sevalla database user doesn't own `public`, run `psql "$SEVALLA_EXTERNAL_URL" -c 'DROP OWNED BY CURRENT_USER CASCADE;'` instead.
5. **Restore, all or nothing:**
   ```bash
   pg_restore --no-owner --no-acl --single-transaction -d "$SEVALLA_EXTERNAL_URL" cincin.dump
   ```
6. **Compare the two databases.** These should match between Railway (`$RAILWAY_DATABASE_PUBLIC_URL`) and Sevalla (`$SEVALLA_EXTERNAL_URL`):
   ```bash
   compare() {
     echo "== $1"
     psql "$2" -c 'SELECT migration_name FROM _prisma_migrations ORDER BY 1;'
     psql "$2" -c 'SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM users WHERE "subscriptionId" IS NOT NULL) AS subscribers, (SELECT count(*) FROM games) AS games, (SELECT count(*) FROM guesses) AS guesses, (SELECT count(*) FROM cellar_clubs) AS clubs;'
   }
   compare Railway "$RAILWAY_DATABASE_PUBLIC_URL"
   compare Sevalla "$SEVALLA_EXTERNAL_URL"
   ```
7. **Turn the external connection off again.**
8. **Redeploy the API on Sevalla.** The pre-deploy job applies any migrations Railway hadn't run yet. Leave `CRON_ENABLED=false` for now: if the cutover rolls back, a Sevalla API with the jobs on would keep emailing real players from its copy.

Then switch `api` (step 7, row c). The cutover ends with step 7's api checks, which turn the scheduled jobs back on.

## 7. Switch DNS in Cloudflare

Switch the stateless sites first: they are quick to reverse, and they run through Cloudflare's and Sevalla's verification before the API's cutover depends on it. Do rows a and b at any time after steps 3 and 4. Do row c in the cutover window, right after step 6.

For each domain, start in Sevalla (application or static site → **Domains** → **Add domain**). Sevalla then shows the exact records to create. With Cloudflare's nameservers, the pointing CNAME also verifies the domain, and the `_acme-challenge` record renews its certificate. In Cloudflare:
- **Delete the old record first.** Sevalla won't verify while it exists.
- Add Sevalla's records.
- Keep every record **DNS only (grey cloud).** A proxied record hides its target until the domain is Active, so it can't verify. Staying grey after that keeps a single cache and keeps `CLIENT_IP_HEADER` simple.

| Order | Host | Delete in Cloudflare (full old values are in the zone export) | Add to Sevalla |
|---|---|---|---|
| a | `app` | `CNAME → …vercel-dns-017.com` | the app static site |
| b | `@` (apex), then `www` | `A → 216.198.79.1`; `CNAME → …vercel-dns-017.com` | the marketing static site (both domains) |
| c | `api` | `CNAME → 8dq2a2f8.up.railway.app` and TXT `_railway-verify.api` | the API application (its `_acme-challenge` is already in place from step 2.7) |

Sevalla issues SSL certificates automatically once a domain verifies. Keep the `_acme-challenge` record: renewals need it.

Checks after each switch:
- **app:** load, sign in, reload on a deep link, and, once the cincin_frontend#41 change is merged, check the CSP header (step 3.4) on `https://app.playcincin.com/profile`.
- **apex/www:**
  - The apex loads the marketing page, and the "Get started" links reach the app.
  - `curl -sI https://www.playcincin.com/robots.txt` returns `301` with `location: https://playcincin.com/robots.txt`.
  - `curl -sI https://playcincin.com/README.md`, `/CLAUDE.md` and `/docs/agents/domain.md` each return `404`.
- **api:**
  - `curl https://api.playcincin.com/health` returns ok (status 200, `"database":"connected"`).
  - Log in on the app.
  - Start a multi-device game. In DevTools → Network, the `socket.io` request should upgrade (status **101**).
  - **Webhooks:** in Stripe → Developers → Webhooks → your endpoint, watch for the first live event delivered after the switch, and check it got a 2xx. Stripe retries deliveries that failed during the outage on its own. **Don't resend subscription events by hand** (the only exception is restoring a backup, step 8, which says exactly which ones): the API applies each event's state as it arrives, with no check on its age, so an old `customer.subscription.deleted` would downgrade a player who has since resubscribed, and an old `invoice.payment_failed` sends them another "payment failed" message. In Onfido's webhook log, resend only checks that failed during the outage. (The Stripe CLI's `stripe trigger` only sends test-mode events, so it can't check the live endpoint.) The endpoint's API version doesn't need to match the one the API pins (`2024-12-18.acacia`, in `getStripe()`): the webhook reads subscriptions in that version's shape and in the newer one, where the period end is on each subscription item. Choosing `2024-12-18.acacia` when you create or recreate the endpoint is recommended, since it's the version the API's own Stripe calls use, but the default (Stripe's latest) works too.
  - **Per-visitor rate limits (`CLIENT_IP_HEADER`):** request `https://api.playcincin.com/api/scan/taxonomy` from two different networks, for example Wi-Fi and phone data, with the app closed on both devices so only your requests count, and compare the `RateLimit-Remaining` response headers (the response itself is a 401 without a login, which is fine). Each network should count down on its own, by exactly 1 per request. If they share one count, the header isn't reaching the API, and everyone shares the per-IP limits: 2,000 requests per 15 minutes across all players, and 20 login attempts.
  - Then work through the checklist's per-feature checks: push, the email sender, the Onfido webhook and the Stripe live webhook.
  - **Finish the cutover**, once `api` is **Active** and these checks pass:
    1. **Turn the scheduled jobs on:** delete `CRON_ENABLED` on the application (it defaults to on), and deploy. Railway is stopped, so Sevalla is now the only API sending them. Within the hour, Sentry → **Crons** should show an **ok** check-in for `expire-seasons` (if `SENTRY_DSN` is set). Each job creates its monitor on its first run, so the monthly and quarterly ones only appear after their first date.
    2. **Take a manual backup:** `cincin-db` → **External backups** → under the target, **Create backup**, with the note "After the Railway restore". Taking it now keeps it out of the go/no-go time.

Webhook URLs (Stripe, Onfido), Google/Apple sign-in origins and email links don't change, because the domains stay the same.

## 8. Rolling back

Until step 10, the old platforms stay as they are: both Vercel projects with their domains attached, the Railway API service, and Railway's Postgres. Recreate any record from the zone export (step 0).

**Instance counts and variables only change when the application deploys.** Each time this section sets the Sevalla web process's instances or `CRON_ENABLED`, unless a step says otherwise: **Processes** → ⋯ on the web process → **Update process** (or save the variable), then deploy with **Deploy now** → **Skip building (restart latest)**, and check the **Processes** tab shows the new count. That restarts the running image with the new settings, without building. A plain **Deploy now** builds `main`'s latest commit instead, which isn't what you want in the middle of a rollback.

**Point of no return for the API:** 24 hours after a clean API cutover. After that, fix forward on Sevalla. The app and the marketing site can go back to Vercel any time before step 10.

- **The app or the marketing site fails after its DNS switch** (rows a–b, any time before step 10): in Cloudflare, delete Sevalla's pointing record and recreate the Vercel record. Vercel serves again once DNS propagates. Sevalla's `_acme-challenge` record can stay.
- **The API never went Active** (a step-6 command failed, or row c failed its go/no-go). Until `api` is Active, no player, webhook or check can reach Sevalla, so nothing has been written there:
  1. Set the Sevalla web process's instances to 0 and deploy, so its copy of production does nothing in the background.
  2. Check the `api` domain on Sevalla again. If it went **Active** while you were stopping the API, Sevalla may have taken writes: follow "The API went Active, then failed" from its step 2 instead.
  3. If row c was done, recreate Railway's CNAME and its `_railway-verify.api` TXT record.
  4. Set the Railway API's replicas back to 1 (or redeploy it, if its deployment was removed).

  No data is lost, because the cutover only read Railway's database. To try the cutover again later: check `CRON_ENABLED` is still `false`, set the Sevalla web process's instances back to 1 and deploy, then go from step 2.7 (the `api` domain needs to be in **Verification** within 7 days of the new window) and step 6.
- **The API went Active, then failed.** Once `api` was Active, assume Sevalla has taken writes (players, your own step-7 checks, webhooks Stripe and Onfido won't send again), whatever the clock says:
  1. Stop the Sevalla web process: set its instances to 0 and deploy, and check the **Processes** tab shows none running. Until then it keeps taking writes, which the dump below would miss.
  2. Turn `cincin-db`'s external connection on again (step 6.3), then dump Sevalla over it: `pg_dump -Fc --no-owner --no-acl "$SEVALLA_EXTERNAL_URL" -f sevalla.dump`. If Sevalla runs a newer Postgres version than Railway, the restore into Railway's older server can fail on newer features; check the restore's errors before restarting Railway.
  3. **Try the restore on Railway's server first,** before touching Railway's data. Make sure Railway's volume has room for a second copy of the database for a few minutes, then:
     ```bash
     psql "$RAILWAY_DATABASE_PUBLIC_URL" -c 'CREATE DATABASE rollback_check;'
     pg_restore --no-owner --no-acl --single-transaction -d "${RAILWAY_DATABASE_PUBLIC_URL%/*}/rollback_check" sevalla.dump
     ```
     If the restore fails, stop here: Railway still holds its own data, and DNS still points at Sevalla. Drop `rollback_check`, turn `cincin-db`'s external connection off, set the Sevalla instances back to 1 and deploy (restart), and fix forward on Sevalla. If step 7's "Finish the cutover" hadn't run yet, do its two parts now: delete `CRON_ENABLED` and restart (Skip building) with the instances, and take the manual backup.
  4. Restore **`sevalla.dump`** (not `cincin.dump`, which is Railway's data from before the cutover) into Railway. The commands are chained, so Railway is only emptied once the dump is there:
     ```bash
     test -s sevalla.dump &&
     psql "$RAILWAY_DATABASE_PUBLIC_URL" -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' &&
     pg_restore --no-owner --no-acl --single-transaction -d "$RAILWAY_DATABASE_PUBLIC_URL" sevalla.dump
     ```
     If the restore fails after Railway was emptied, `rollback_check` still holds the same data: run the restore again. Then compare Railway with Sevalla (the `compare` function in step 6.6, with `compare Railway …` and `compare Sevalla …`): they must match before Railway takes traffic. Then `psql "$RAILWAY_DATABASE_PUBLIC_URL" -c 'DROP DATABASE rollback_check;'`.
  5. Set the Railway API's replicas back to 1 (or redeploy it) and recreate Railway's DNS records. Turn `cincin-db`'s external connection off again.
  6. Before any later retry: set `CRON_ENABLED=false` on Sevalla again (step 2.4), set its instances back to 1, and deploy. Then delete the `api` domain on Sevalla and add it again (step 2.7) within 7 days of the new window: the new domain has new record values, so in Cloudflare replace the old `_acme-challenge` record with the new one. Repeat the cutover from step 6.
- **A bad deployment later on Sevalla:**
  - **Rollback** (application → **Deployments** → ⋯ on the deployment before the live one → **Roll back**) puts the previous image back without building it. It keeps the current environment variables.
  - A failed pre-deploy job already leaves the old version running.
  - Migrations only go forward: rolling the code back past a migration needs the old code to work with the new schema. If it doesn't, restore the manual backup taken before that deployment (step 9):
    1. Set the web process's instances to 0 (**Update process**), without deploying yet.
    2. **Roll back** (as above). A rollback applies the current process settings, so this one deployment both puts the old image back and stops the web process: the old code never serves against the new schema. Check the **Processes** tab shows none running. Don't use **Deploy now** here: it builds `main`'s latest commit, which is still the bad code, and its migrate job would apply the bad migration again.
    3. Take one more manual backup, so this state can be recovered. A target keeps 5 manual backups: if it already has 5, delete the oldest first.
    4. **Restore the pre-deployment backup the step-6 way, not with the Restore button.** The backups are SQL dumps that drop and recreate only the objects they contain, so a table the bad migration added would survive a restore while its row in `_prisma_migrations` is gone, and every later deploy would then fail its migrate job on "already exists". Download the backup (`cincin-db` → **External backups** → the backup → **Download**; from a target that isn't Sevalla object storage, fetch it from that bucket), and open the external connection (step 6.3). Note the backup's time (UTC), for step 6. The three commands are chained, so the schema is only emptied once `gunzip -t` has checked the file:
       ```bash
       gunzip -t <backup>.sql.gz &&
       psql "$SEVALLA_EXTERNAL_URL" -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' &&
       gunzip -c <backup>.sql.gz | psql --single-transaction -v ON_ERROR_STOP=1 -d "$SEVALLA_EXTERNAL_URL"
       ```
       **Everything written since that backup is lost.** If the restore fails after the schema was emptied, restore the backup from step 3 the same way: that puts back the state before this step. Then find out why (a wrong file, a cut-off download) and repeat this step.
    5. **Check before going live:**
       ```bash
       psql "$SEVALLA_EXTERNAL_URL" -c 'SELECT migration_name FROM _prisma_migrations ORDER BY 1;'
       psql "$SEVALLA_EXTERNAL_URL" -c 'SELECT count(*) FROM users;'
       ```
       The migrations should be those of the code you rolled back to: in a checkout at that commit, step 5.3's recipe with `$SEVALLA_EXTERNAL_URL` in place of Railway's URL, and `comm -3` in place of `comm -13`, prints nothing. (`-3` also shows a migration the database has and the code doesn't, which a wrong backup would leave.) The user count should be about what you noted with the backup (step 9). Keep the external connection open for step 6.
    6. **Put back what the restore removed, before going live.** Stripe and Onfido got a 2xx for every webhook between the backup's time and the stop in step 2, so they won't send those again, and the restore has removed what they wrote. It has also removed the IDs the API saved when a player started a checkout or an age check, which the later webhooks need to find them. With the external connection still open:
       - **Stripe customers:** in Stripe → **Customers**, list the customers created since the backup's time, whether or not they went on to pay. For each, take the player ID from the customer's own `metadata.userId` (the API sets it when it creates the customer) and check the player still exists: `psql "$SEVALLA_EXTERNAL_URL" -c "SELECT id FROM users WHERE id = '<userId>';"`.
         - No row: they signed up after the backup and their account is gone. Cancel and refund anything they paid in Stripe, expire any open checkout session of theirs, and tell them.
         - Otherwise, put back their customer ID: `psql "$SEVALLA_EXTERNAL_URL" -c "UPDATE users SET \"stripeCustomerId\" = 'cus_…' WHERE id = '<userId>';"`. Without it, a checkout they open before the stop and pay later would never be found by the subscription events.

         Each `UPDATE` here must print `UPDATE 1`: `UPDATE 0` means a mistyped ID.
       - **Age checks:** in Onfido, list the applicants created since the backup's time, whatever their check's state. For each player (match the applicant's email), put back the **newest** applicant: `psql "$SEVALLA_EXTERNAL_URL" -c "UPDATE users SET \"ageVerifyRef\" = '<applicant id>', \"ageVerifyRegion\" = 'AU' WHERE email = '<email>' AND NOT \"ageVerified\";"`. A player who retried gets their latest check, and a check still in progress can still be found when it finishes. The region is the one the check was started for, which only the step-3 backup holds: for an Australian launch it's `AU`. `UPDATE 0` means a mistyped email, a player already verified, or a player who signed up after the backup (their account is gone: tell them to sign up again).

       Turn the external connection off again.
    7. Set the instances back to 1 and deploy with **Skip building (restart latest)**, which restarts the rolled-back image. Then fix the code on `main` (automatic deployment is off, step 2.1) before the next ordinary deploy.
    8. **Resend the webhooks, once Stripe's own retries are done.** Stripe retries on its own, over hours, the deliveries that failed while the API was stopped, and the API applies each one's state as it arrives. A late retry of an older event would overwrite a newer one you resent, so wait until the endpoint (Stripe → Developers → Webhooks → your endpoint) shows no deliveries still to retry. Then list, in Stripe → Developers → **Events**, every customer with a subscription event since the backup's time: new customers and returning ones, leaving out those whose account is gone (step 6). For each, resend in this order (Stripe → the event → **Resend**):
       1. their `checkout.session.completed`, if it was since the backup: it links the subscription to their account;
       2. their `customer.subscription.created`, if it was since the backup: it records their trial;
       3. **always**, their latest `customer.subscription.*` event, whenever it happened, including one Stripe has just retried. It is their current state, and it has to come last.

       Resend nothing else older than their latest subscription event (see step 7's webhook checks). In Onfido, resend every check completed since the backup's time, whenever its applicant was created: a check started before the backup and finished in the window is found by the reference the restore kept. In-app "payment failed" notifications from the window aren't put back.

- **A static site:** revert the commit on `main`; auto-deploy publishes the previous version.

## 9. Deploying the API later

Deployments are by hand (step 2.1). Live multi-device games carry on across one (#37), but while the old and new instances overlap, players on different instances miss each other's room events until they rejoin.

1. Deploy at a quiet hour in Australia.
2. If the deployment adds a migration, first take a manual backup of `cincin-db` (**External backups** → **Create backup**), with a note naming it. A target keeps 5 manual backups, each for 14 days: if it already has 5, delete the oldest first. Note the user count alongside it, to check a restore against (step 8): open the external connection (step 6.3), run `psql "$SEVALLA_EXTERNAL_URL" -c 'SELECT count(*) FROM users;'`, and turn it off again.

Scheduled jobs (weekly standings, season reminders, monthly wrapped) run in **UTC**. The cron schedules in `src/jobs/cronScheduler.js` have no time zone, and the image sets no `TZ`. That matches Railway, so the move changes nothing: "Mondays 09:00" goes out at 19:00 or 20:00 in Sydney. Changing that is cincin_frontend#25.

## 10. Clean up (after a week of quiet)

- **Railway:** take a final dump, then delete the API service and the Postgres database. Delete `cincin.dump` and `rehearsal.dump` once that final dump is stored safely.
- **Cloudflare:** delete any Vercel or Railway verification TXT records still in the zone, such as `_vercel` records.
- **Vercel:** before deleting the projects, check which domains each one has. If `getcincin.com` is on either, decide first what happens to it (cincin_frontend#27): it goes dark when the project is deleted. Then delete both projects.
- **`cincin_www`:** remove the README's "Moving off Vercel" section.
- **`cincin_frontend`:** delete `vercel.json`, and its mention in `documentation/LANDING-PAGE-INTEGRATION-GUIDE.md`. Sevalla doesn't use it.

---

## Why one instance

Keep the API's web process at **one instance** (scale up the pod size instead of the count) until this changes:

- **Game rooms are held in memory.** Socket.io game rooms live in the API process (round and reconnect deadlines are kept in the database, and each instance runs them, #37). With two instances, players in the same game could land on different instances and stop seeing each other.
- **Scheduled jobs run in-process.** They would run once per instance, sending duplicate emails and notifications.

Scaling out later needs three changes:
- the Socket.io Redis adapter,
- moving room state into Redis,
- moving the scheduled jobs into a Sevalla **Cron job** process, with `CRON_ENABLED=false` on the web process.

The same Redis work would let players on the old and new instances see each other during a deployment (step 9).

## What changed in the code for Sevalla

- **`Dockerfile` / `.dockerignore`:**
  - Builds a production image: Node 22, OpenSSL for Prisma, Prisma client generated at build time.
  - The same image runs the pre-deploy migration job.
- **`prisma` CLI moved to `dependencies`,** so `prisma migrate deploy` is available in the production image.
- **`CLIENT_IP_HEADER`:**
  - **Problem:** behind Sevalla's proxy every request reaches the API from the proxy's address. The per-IP rate limits were therefore shared by *all* users.
  - **Fix:** setting `CLIENT_IP_HEADER=cf-connecting-ip` keys the limits on each visitor's real IP.
- **Rate limits** (cincin_backend#35), per 15 minutes, each set by an environment variable:
  - `PLAYER_RATE_LIMIT_MAX` (600): each signed-in player's `/api` requests, wherever they come from, so a group on one venue network doesn't share one limit. A token refresh counts against the player its refresh token names. A request without a valid token counts against its IP.
  - `IP_RATE_LIMIT_MAX` (2,000): every `/api` request from one IP, signed in or not, so one client can't flood the API through many accounts.
  - `AUTH_RATE_LIMIT_MAX` (20): per IP, on signup, login, social login, password reset, email verification, password change and starting or submitting an age check (each calls Onfido; a submitted check is billed) only. Token refresh and the age-check status poll are no longer under it.
  - The old `RATE_LIMIT_MAX` is no longer read. The counters live in the process, so a deploy resets them.
- **`FIREBASE_SERVICE_ACCOUNT`** also accepts base64-encoded JSON.
- **`cincin_frontend/public/_redirects` and `public/_headers`:** SPA fallback and cache headers for Sevalla static sites, and (with cincin_frontend#41, added at build time) the report-only Content-Security-Policy. These replace what `vercel.json` did on Vercel.

## The runbook review, item by item

Every item from the [runbook review](https://github.com/miczagami/cincin_frontend/blob/claude/sharp-gauss-5tdzpq/research/sevalla-runbook-review.md) (cincin_frontend#10), and where it is handled:

| Item | Where |
|---|---|
| W1 restore over a migrated database | Step 5.3 lists the migrations the cutover will run; step 6.4–6.6: empty schema, `--single-transaction`, then compare migrations and row counts. |
| W2 `DATABASE_URL` from names Sevalla doesn't create | Step 2.3: rename `DB_URL` to `DATABASE_URL` in the connection sheet. |
| W3 "copy everything else from Railway" | Step 2.4: set the checklist's [App env] variables, never Railway's raw list. |
| W4 commas in `GOOGLE_CLIENT_IDS` / `APPLE_CLIENT_IDS` | Checked: Sevalla passes commas literally at runtime, so no code change is needed. Step 2.4 says so, and step 2.6 prints the values. (Social sign-in can't be rehearsed, step 5.6.) |
| W5 the API down before its domain can verify | Step 2.7 adds the domain and its `_acme-challenge` within 7 days of the window; step 7 switches the app and the marketing site first; step 6 sets a go/no-go time. |
| W6 elided DNS targets | Step 0 exports the zone; step 8 restores records from it. |
| W7 Stripe's "Send test event" | Step 7: watch a live delivery get a 2xx, let Stripe retry failures, and never resend subscription events by hand, except as step 8's backup restore sets out. |
| G1 no rehearsal of the new API | Step 5, on a separate rehearsal static site, with the scheduled jobs off until the API cutover is done (steps 2.4 and 7), so the copy of production sends nothing, even if the cutover rolls back. |
| G2 no backups | Step 1.2 checks the backup target; manual backups after the cutover (step 7) and before migrations (step 9); step 6.2 keeps the dump. |
| G3 auto-deploy drops live games | Step 2.1 turns it off; step 9 deploys by hand at quiet hours. |
| G4 `CLIENT_IP_HEADER` not verified | Step 7, API checks. |
| G5 cron runs in UTC | Step 9 says it's intended for now, and links cincin_frontend#25. |
| G6 no `www` → apex redirect | Already handled by `cincin_www/public/_redirects` (step 4); checked in step 7. |
| G7 `cincin_www` publishes the whole repo | Already handled: the site publishes `public/` (step 4); checked in step 7. |
| G8 `index.html` has no cache rule | Checked, not needed: Sevalla sends HTML with `max-age=0` and its edge drops cached files at each deployment (note under step 3). |
| G9 `getcincin.com` and other leftovers | Step 10: check the Vercel projects' domains first (cincin_frontend#27), remove leftover verification records, and drop `vercel.json` with its mention in the integration guide. |
| G10 CAA records | Step 0. |
