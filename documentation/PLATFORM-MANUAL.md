# CinCin Platform Manual

What CinCin does and how it is built, derived from the code and documentation of all three repositories:

| Repo | What it is | Live at |
|---|---|---|
| `cincin_frontend` | The player app: a React progressive web app (PWA) | `app.playcincin.com` |
| `cincin_backend` | The API (Express + Socket.IO + Prisma/PostgreSQL), plus the staff dashboard in `admin/` | `api.playcincin.com`, `admin.playcincin.com` |
| `cincin_www` | The static marketing site, with draft Terms and Privacy pages | `playcincin.com` |

**State described:** the `main` branches as of 8 December 2026 (backend migration `20261210090000_cellar`). The code is the authority. Where a document, the marketing site or a code comment disagrees with the code, the code wins; [§23](#23-known-gaps-and-discrepancies) lists the disagreements.

**Conventions:** **Free** and **Pro** mark features that depend on the subscription tier. Numbers in *italics* are defaults that staff can change at runtime from the admin dashboard ([§19](#19-runtime-settings-and-feature-flags)). Scheduled times are **UTC**, the server time zone on Sevalla.

---

## Contents

**Part 1: The platform at a glance**
1. [What CinCin is](#1-what-cincin-is)
2. [Architecture](#2-architecture)
3. [Data model](#3-data-model)

**Part 2: Player features**

4. [Accounts and onboarding](#4-accounts-and-onboarding)
5. [Navigating the app](#5-navigating-the-app)
6. [Finding a bottle (scanning)](#6-finding-a-bottle-scanning)
7. [The game](#7-the-game)
8. [Scoring and guess matching](#8-scoring-and-guess-matching)
9. [The flavour wheel and taste levels](#9-the-flavour-wheel-and-taste-levels)
10. [Offline play](#10-offline-play)
11. [Cellar Clubs and seasons](#11-cellar-clubs-and-seasons)
12. [Palate Profile and Palate Wrapped](#12-palate-profile-and-palate-wrapped)
13. [The Cellar, Discover and buying](#13-the-cellar-discover-and-buying)
14. [Notifications](#14-notifications)
15. [Free vs Pro and billing](#15-free-vs-pro-and-billing)
16. [Settings, privacy and account deletion](#16-settings-privacy-and-account-deletion)
17. [Sharing, installing and the PWA](#17-sharing-installing-and-the-pwa)

**Part 3: Operating the platform**

18. [The admin dashboard](#18-the-admin-dashboard)
19. [Runtime settings and feature flags](#19-runtime-settings-and-feature-flags)
20. [Scheduled jobs](#20-scheduled-jobs)
21. [Infrastructure and deployment](#21-infrastructure-and-deployment)
22. [API reference](#22-api-reference)

**Part 4: Reference**

23. [Known gaps and discrepancies](#23-known-gaps-and-discrepancies)
24. [Feature history](#24-feature-history)
25. [Glossary](#25-glossary)

---

# Part 1: The platform at a glance

## 1. What CinCin is

> **"Play your palate."** CinCin is a tasting game for the table. One bottle is shared around, everyone names the flavours they taste, and points come from what you can name, not how much you drink.

The core loop:

```mermaid
flowchart LR
    A["Scan or search<br/>a bottle"] --> B["Set up a game<br/>(one phone, everyone's<br/>phones, or solo)"]
    B --> C["Each round, every player<br/>names one flavour:<br/>typed or tapped on the wheel"]
    C --> D["Reveal: notes found<br/>and missed, leaderboard,<br/>flavour wheel"]
    D --> E["Palate Profile,<br/>club standings,<br/>Cellar update"]
    E -.-> A
```

- **Drinks:** wine, beer, spirits and sake. An "other" category exists without a flavour tree.
- **What players guess:** the bottle's hidden **tasting notes** (for example "Rainier cherry", whose flavour group is "cherry"). Players see the bottle's name, producer, vintage and region. They do **not** guess the grape, region, price or age.
- **Audience:** adults only (18+, or 21 in the US). The app is in beta in Australia, with prices in AUD. CinCin sells no alcohol.
- **Responsible-tasting rules run through the product:** every share card and site footer carries "Taste responsibly · Sip or spit · 18+". There are no point multipliers and no drinking counts. Sponsored copy is reviewed against the ABAC code (the Australian alcohol advertising code).

## 2. Architecture

### 2.1 System context

```mermaid
flowchart TB
    subgraph Players
        P["Player's phone / browser<br/>(installable PWA)"]
    end
    subgraph Staff
        S["Staff browser"]
    end

    subgraph Cloudflare["Cloudflare DNS + edge"]
        WWW["playcincin.com<br/>marketing site<br/>(static)"]
        APP["app.playcincin.com<br/>React PWA<br/>(static)"]
        ADM["admin.playcincin.com<br/>admin dashboard<br/>(static)"]
    end

    subgraph Sevalla["Sevalla, Sydney"]
        API["api.playcincin.com<br/>Node 22 · Express 5 · Socket.IO<br/>1 instance · in-process cron"]
        DB[("PostgreSQL 17<br/>cincin-db")]
    end

    subgraph External["External services"]
        AN["Anthropic Claude<br/>label vision, guess judging,<br/>note writing, web lookup"]
        ST["Stripe<br/>Checkout, billing portal,<br/>webhooks"]
        SG["SendGrid<br/>email"]
        FB["Firebase Cloud Messaging<br/>web/Android push"]
        ON["Onfido<br/>ID check (escalation only)"]
        R2["Cloudflare R2<br/>label photos, 90 days<br/>(optional)"]
        SE["Sentry (EU)<br/>errors + cron monitors"]
        GA["Google / Apple<br/>sign-in"]
    end

    P --> WWW
    P --> APP
    S --> ADM
    APP -- "REST /api + Socket.IO (wss)" --> API
    ADM -- "REST /api/admin" --> API
    API --> DB
    API --> AN & ST & SG & FB & ON & R2 & SE
    ST -- webhooks --> API
    ON -- webhooks --> API
    APP --> GA
    APP --> FB
```

**Why one API instance:** Socket.IO rooms and live-game timers live in process memory, and the cron jobs run inside the web process. A second instance would split rooms and run every job twice. Scaling out would need the Socket.IO Redis adapter and cron moved to its own process. Redis support exists in the code but is optional, and production runs without it.

### 2.2 Inside the API

```mermaid
flowchart LR
    REQ["HTTPS request"] --> H["helmet + CORS"]
    H --> RL["Rate limits<br/>per IP · per credential route ·<br/>per signed-in player"]
    RL --> BODY["Body parsing<br/>(raw for webhooks,<br/>JSON ≤10 MB)"]
    BODY --> MM{"Maintenance<br/>mode?"}
    MM -- "on (most routes)" --> R503["503 maintenance"]
    MM -- off --> AUTH["requireAuth · consent check ·<br/>requireAgeVerified ·<br/>requireEmailVerified · requirePro"]
    AUTH --> ROUTES["Routes<br/>auth · users · games · scan ·<br/>bottles · taxonomy · clubs · palate ·<br/>subscription · commerce · cellar ·<br/>notifications · consents · admin"]
    ROUTES --> SVC["Services<br/>(business rules)"]
    SVC --> PRISMA["Prisma ORM"] --> PG[("PostgreSQL")]

    WS["Socket.IO connection<br/>(JWT + age + consent)"] --> SOCK["socketServer<br/>rooms, round timers,<br/>reconnect windows"]
    SOCK --> SVC

    CRON["node-cron jobs<br/>(in process)"] --> SVC
```

The main service modules in `cincin_backend/src/services/`:

| Service | Responsibility |
|---|---|
| `gameService` | Game creation, joining, rounds, guesses, scoring, ending, results, history, offline replay |
| `taxonomyService` | Flavour trees, wheel payloads, aliases, wheel-pick and typed-guess node matching |
| `scanService`, `bottleImageService`, `aiClient`, `storageService` | Label vision, catalogue matching, web lookup, AI tasting notes, bottle pictures, label photos in R2 |
| `cellarClubService` | Clubs, membership, game approval, seasons, standings, awards, hand-over |
| `palateProfileService` | Palate stats, profile dashboard, Palate Wrapped |
| `cellarService`, `commerceService`, `retailerLinkService` | The Cellar tab, discovery feed, sponsored tastings and bonus, retailer links and clicks |
| `subscriptionService` | Stripe Checkout, portal, webhooks, trials, comped Pro, downgrades |
| `notificationService` | In-app, push (FCM/APNs) and email (SendGrid) delivery, preferences, unsubscribe |
| `authService`, `socialAuthService`, `ageVerifyService`, `consentService`, `userService`, `accountPurgeService` | Accounts, sessions, social sign-in, age gate, consents, profile, export, deletion and purge |
| `settingsService`, `scheduledJobService`, `adminService` | Runtime settings, job overrides, staff tools and audit log |

### 2.3 Inside the app

```mermaid
flowchart TB
    MAIN["main.jsx"] --> EB["AppErrorBoundary"]
    EB --> MG["MaintenanceGate<br/>(full-screen 'We'll be right back')"]
    MG --> CG["ConsentGate<br/>('We've updated our terms')"]
    CG --> RT["AppRouter<br/>(lazy-loaded pages)"]
    MAIN --> TC["ToastContainer"]
    MAIN --> OGS["OfflineGameSync"]

    RT --> GUARD["RequireAuth / RedirectIfAuth"]
    GUARD --> SHELL["AppShell + BottomNav<br/>Home · Clubs · Scan · Cellar · Profile"]
    GUARD --> FULL["Full-screen pages<br/>scan, game, settings…"]

    subgraph State["Zustand stores (src/context)"]
        AS["auth"] & GS["game"] & CS["club"] & PS["palate"] & SS["subscription"] & NS["notification"] & ACS["appConfig"] & CON["consent"] & SC["scan"] & CM["commerce"] & TS["toast"]
    end

    subgraph Storage["On-device storage"]
        SESS["sessionStorage<br/>tokens, return path"]
        IDB["IndexedDB 'cincin-offline'<br/>bottles · pending games ·<br/>games in progress · cached data"]
        CACHE["Service-worker caches<br/>taxonomy · bottles · profile · API · images"]
    end

    FULL & SHELL --> State
    State -- "axios REST" --> API["API /api"]
    State -- "socket.io-client" --> WS["API Socket.IO"]
    State --> Storage
```

### 2.4 Technology stack

| Layer | Technology |
|---|---|
| App | React 18, React Router 6 (data router, lazy routes), Zustand 4, Tailwind 3, i18next (English only), axios, socket.io-client 4.8, d3-hierarchy and d3-shape (flavour wheel), Recharts (palate trend), Firebase 12 (web push), Sentry, Vite 5 with vite-plugin-pwa (injectManifest, custom Workbox `src/sw.js`) |
| API | Node 22, Express 5, Socket.IO 4.8, Prisma 5.22 on PostgreSQL, node-cron, express-rate-limit, express-validator, jsonwebtoken and jose, bcryptjs, stripe 17, @sendgrid/mail, firebase-admin, @parse/node-apn, @anthropic-ai/sdk, AWS S3 SDK (for R2), Sentry |
| Admin dashboard | React 18, React Router 6 (hash routes), Vite 5 |
| Marketing site | One `index.html` with no dependencies, Poppins |
| Tests | API: Jest unit and integration tests (real Postgres). App: `node --test` unit tests, Vitest component tests, Playwright e2e, PWA and viewport suites |
| Hosting | Sevalla (Kinsta) static sites and Docker app in Sydney; Cloudflare DNS |

### 2.5 Key request flows

**A live (multi-device) round:**

```mermaid
sequenceDiagram
    autonumber
    participant H as Host app
    participant P as Player app
    participant S as API (Socket.IO)
    participant DB as Postgres

    H->>S: game:start
    S->>DB: status IN_PROGRESS, round 1
    S-->>H: game:round-start {deadline}
    S-->>P: game:round-start {deadline}
    P->>S: game:guess {guessText, flavourNodeId?}
    S->>DB: judge + score guess
    S-->>P: game:guess-result (private)
    S-->>H: game:player-submitted {2 of 3}
    Note over S: all submitted OR timer expires<br/>(missing players auto-skipped, 0 pts)
    S-->>H: game:round-reveal {notes found this round, scoreboard}
    S-->>P: game:my-round-result (private)
    Note over S: 3 s pause, then next round<br/>or end at max rounds
    S-->>H: game:ended {results}
    S-->>P: game:ended {results}
```

**A label scan:**

```mermaid
sequenceDiagram
    autonumber
    participant A as App
    participant API as API
    participant C as Claude (vision / lookup)
    participant DB as Catalogue

    A->>A: Capture, shrink to 1568 px JPEG, strip EXIF
    A->>API: POST /api/scan/label {imageBase64}
    API->>API: Check scan allowance (Free: 5/month + bonus)
    API->>C: Read the label (vision)
    C-->>API: brand, product, vintage, region, category, confidence
    API->>DB: Match catalogue (name, producer, vintage, category)
    alt Not in catalogue and label read ≥ 0.3 confidence
        API->>C: Web search for the exact product (lookup)
        C-->>API: Product details + picture
        API->>DB: Save new bottle
    end
    API-->>A: bottle, alternatives, confidence, note range (never the notes)
    A->>API: POST /api/scan/confirm/:bottleId
    A->>API: POST /api/scan/source-notes/:bottleId
    API->>C: Write 5–8 notes if the bottle has fewer than 3
    API-->>A: note counts only
```

## 3. Data model

PostgreSQL through Prisma: **37 models and 25 enums** (`prisma/schema.prisma`). The diagram groups the core relationships. Staff-only and housekeeping tables (`AppSetting`, `StaffAction`, `Announcement`, `ScheduledJob`, `ScheduledJobRun`, `ApiInstance`, `UsedSignUpToken`, `OfflineSyncQueue`) are listed below it.

```mermaid
erDiagram
    USER ||--o{ GAME : hosts
    USER ||--o{ GAME_PLAYER : "plays as"
    GAME ||--o{ GAME_PLAYER : has
    GAME ||--o{ GUEST_PLAYER : has
    GAME ||--o{ ROUND : has
    ROUND ||--o{ GUESS : has
    ROUND ||--o{ GUEST_GUESS : has
    GAME_PLAYER ||--o{ GUESS : makes
    GUEST_PLAYER ||--o{ GUEST_GUESS : makes
    BOTTLE ||--o{ GAME : "played in"
    BOTTLE ||--o{ TASTING_NOTE : "hidden notes"
    TASTING_NOTE |o--o{ GUESS : "matched by"
    FLAVOUR_NODE ||--o{ FLAVOUR_NODE : "parent of"
    FLAVOUR_NODE |o--o{ TASTING_NOTE : classifies
    FLAVOUR_NODE |o--o{ GUESS : "picked as"
    USER ||--o{ BOTTLE_SCAN : scans
    BOTTLE |o--o{ BOTTLE_SCAN : "identified as"
    USER ||--o{ CELLAR_ENTRY : "rates / notes"
    BOTTLE ||--o{ CELLAR_ENTRY : in
    BOTTLE ||--o{ AFFILIATE_LINK : "sold by"
    AFFILIATE_LINK |o--o{ AFFILIATE_CLICK : records
    USER ||--o{ CELLAR_MEMBER : "member of"
    CELLAR_CLUB ||--o{ CELLAR_MEMBER : has
    CELLAR_CLUB ||--o{ SEASON : runs
    CELLAR_CLUB ||--o{ CLUB_ACTIVITY : logs
    CELLAR_CLUB |o--o{ GAME : "tagged games"
    USER ||--o{ PALATE_CATEGORY : "accuracy by flavour"
    USER ||--o{ PALATE_SNAPSHOT : "accuracy per game"
    USER ||--o{ NOTIFICATION : receives
    USER ||--o{ PUSH_TOKEN : devices
    USER ||--o{ SESSION : "signed in"
    USER ||--o{ CONSENT_RECORD : "agreed to"
    BOTTLE ||--o{ SPONSORED_TASTING : featured
    SPONSORED_TASTING |o--o{ SPONSORED_BONUS : awards
    USER ||--o{ SPONSORED_BONUS : earns
    USER ||--o{ ENGAGEMENT_SUMMARY : "Wrapped etc."
```

| Domain | Models | Notes |
|---|---|---|
| Accounts | `User`, `Session`, `PasswordReset`, `UsedSignUpToken`, `ConsentRecord`, `PushToken` | `User` carries the tier, Stripe IDs, scan counters, notification preferences, age-check fields and `staffRole`. Deletion is soft (`deletedAt`), then `purgedAt` |
| Catalogue | `Bottle`, `TastingNote`, `BottleScan`, `AffiliateLink`, `AffiliateClick`, `CellarEntry` | `TastingNote.sourceTier` is PRODUCER, CRITIC or AI_SYNTHESISED, the default |
| Taxonomy | `FlavourNode` | One tree per drink with levels DRINK → ORIGIN → CLUSTER → DESCRIPTOR; `minMode` sets the taste level, plus `aliases` |
| Games | `Game`, `GamePlayer`, `GuestPlayer`, `Round`, `Guess`, `GuestGuess`, `OfflineSyncQueue`, `ApiInstance` | `ApiInstance` heartbeats let live games survive a restart |
| Clubs | `CellarClub`, `CellarMember`, `Season`, `ClubActivity` | `Season.awards` and `finalStandings` are JSON snapshots |
| Palate | `PalateCategory`, `PalateSnapshot`, `EngagementSummary` | |
| Discovery | `SponsoredTasting`, `SponsoredBonus`, `DiscoveryFeedItem` | |
| Notifications | `Notification` | |
| Staff | `AppSetting`, `StaffAction`, `Announcement`, `ScheduledJob`, `ScheduledJobRun` | |

---

# Part 2: Player features

## 4. Accounts and onboarding

### 4.1 Sign-up flow

```mermaid
flowchart TD
    SPL["Splash<br/>'Play your palate'"] --> SU["Sign up<br/>name · email · password<br/>or Google / Apple"]
    SPL --> LI["Log in"]
    SU --> AG["Agreement step<br/>tick Terms + Privacy<br/>(marketing email box unticked)"]
    AG -- "account created" --> AV["Your Age<br/>enter date of birth → confirm"]
    LI --> HOME
    AV -- "of age" --> NO["Stay in the Loop<br/>notification choices"]
    AV -- "under age" --> PR["'We need proof of your age'<br/>(locked out until proven)"]
    NO --> HOME["Home<br/>(or the link they opened,<br/>e.g. a game invite)"]
    EM["Verification email link<br/>(any time, 24 h)"] -.-> VE["Email verified:<br/>clubs + Pro unlocked"]
```

- **Email and password:** the password needs at least 8 characters with a letter and a number. The account is created only at the agreement step, and the form is held in memory until then (a reload starts over).
- **Google / Apple:** identity comes from the provider's verified ID token. A new identity gets a 10-minute, single-use sign-up token and goes through the agreement step. Social accounts count as email-verified. An Apple or Google sign-in can attach to an existing email account with the same verified address. Social-only accounts can't log in or change a password with email.
- **Return path:** a signed-out player who opens a deep link (a game invite or club invite) is brought back to it after signing in or up.

### 4.2 Email verification

A link valid for **24 hours** is emailed at sign-up and can be resent from Settings. A verified email is needed **only** to create or join a Cellar Club and to subscribe to Pro. Nothing else waits on it.

### 4.3 Age gate (self-declared)

Per ADR 0001 (`docs/adr/0001-self-declared-age-gate.md`):

- The player enters a full date of birth. The region is inferred from the device time zone (AU, NZ, GB or US; AU by default) and shown, but can't be edited.
- The age needed is **18** in AU, NZ and GB, and **21** in the US. The screen never shows the required age.
- If the date is of age: verified (method `SELF_DECLARED`).
- If the date is under age: **nothing entered is kept**, the account is flagged *proof required*, and the player cannot re-declare. They must prove their age by contacting support (`hello@playcincin.com`), who can mark them verified, or through an Onfido ID document check. Onfido is used only for this escalation.
- Until age-verified, a player cannot play, scan, look at bottles or use clubs.
- Staff can also *require proof of age* on a reported account.

### 4.4 Sessions

- The access token lasts 1 hour and the refresh token 7 days. Refresh tokens rotate: each works once, and reusing an old one ends the session.
- Tokens live in `sessionStorage`, so closing the browser tab signs the player out of that tab.
- Changing the password signs out every other device. A password reset (link valid 1 hour) signs out every device.

### 4.5 Consent to Terms and Privacy

While the **"Require Terms and Privacy acceptance"** flag is on (on in production since 7 December 2026), a player behind on the current document versions is stopped by a full-screen "We've updated our terms" dialog. They can agree or log out. Routes a player must always be able to reach stay open: billing cancel and portal, data export, account deletion, notification opt-outs. Every consent is stored as an append-only record.

## 5. Navigating the app

**Bottom navigation:** **Home** · **Clubs** · **Scan** (raised gold button) · **Cellar** · **Profile**. Palate Profile, Settings, Subscription and Notifications are reached from Profile or Home.

**Home** shows:

- A **Scan a Bottle** card. Free players also see "*n* of 5 free scans remaining" (+ any extra scans).
- **Find a Game** and **Join with Code** tiles.
- An **Offline game in progress** card (Resume / Discard) when one exists.
- **Recent Games**: the last 3 finished games, Pro only, because history is Pro.
- A **Not synced** list of offline games the server refused.
- **My Cellar Club**: the club whose season ends soonest, with days left and your rank.
- A two-item **Discover** preview, with at most one sponsored item and no points offers shown.

Full route table (`cincin_frontend/src/AppRouter.jsx`):

| Path | Screen | Notes |
|---|---|---|
| `/auth`, `/auth/signup`, `/auth/login` | Splash, sign up, log in | Signed-in players are sent Home |
| `/auth/agree`, `/auth/age-verify`, `/auth/notifications` | Onboarding steps | |
| `/auth/forgot-password`, `/auth/verify-email` | Emailed-link landings | `?token=` |
| `/` | Home | Bottom nav |
| `/scan`, `/scan/confirm`, `/scan/search` | Camera, confirm, search | |
| `/game/setup`, `/game/lobby/:id`, `/game/play/:id`, `/game/results/:id` | Host, lobby, play, results | |
| `/game/join` | Join by code | `?code=` deep link |
| `/game/open` | Find a Game | `?q=&category=&club=` |
| `/game/history` | Game history | Pro |
| `/clubs`, `/clubs/join`, `/clubs/create`, `/clubs/:id`, `/clubs/:id/season-end[/:seasonId]` | Cellar Clubs | `/clubs/join?code=` is the invite link |
| `/palate`, `/palate/profile`, `/palate/wrapped` | Palate gate, profile, Wrapped | Pro |
| `/cellar` (and legacy `/buy`) | The Cellar | Bottom nav |
| `/discover` | Discovery feed | |
| `/profile`, `/settings`, `/subscription[/success\|/cancel]`, `/notifications` | Account screens | |
| `/settings/cached-bottles` | Offline bottle cache | Routed but not linked from anywhere |

## 6. Finding a bottle (scanning)

| Method | How | Counts as a scan? |
|---|---|---|
| **Camera label scan** | Photo → Claude reads the label → catalogue match. If the catalogue doesn't have the exact product, Claude searches the web and the bottle is added to the catalogue | **Yes** |
| **Search by name** | Catalogue search (2+ characters) | No |
| **Search online** | When search finds nothing: Claude searches the web for up to 5 products and saves them | **Yes** |
| **Barcode** | The API supports it, but **the app's Barcode mode does nothing**; see §23 | Yes (API) |
| **Confirm** | Choosing a bottle | No |

**Scan allowance:**

| | Free | Pro |
|---|---|---|
| Scans per calendar month | *5*, resetting on the first scan of a new month | Unlimited |
| Staff-granted **extra scans** | Used after the monthly scans run out; never expire (at most 1,000 held) | n/a |
| When exhausted | "Monthly scan limit reached (5 scans). Upgrade to Pro for unlimited scans." | n/a |

**Confidence** is shown as a pill: HIGH ≥ 80%, MEDIUM ≥ 50%, LOW > 0. The confirm screen shows the player's own photo or the catalogue picture, the bottle's details, and "✓ Tasting notes ready".

**Tasting notes** stay hidden ("reveal-proof") until the game ends. Players only ever see a **range**: the real count ±2, never below 3, for example "4–8 tasting notes to find". When a bottle with fewer than 3 notes is confirmed, Claude writes 5–8 characteristic notes, each mapped to a flavour-wheel node where possible. A bottle gets at most one such attempt per 24 hours. In production every note is AI-written; producer and critic notes are supported by the data model but not fetched from anywhere.

**Label photos** are kept in a private R2 bucket for 90 days and shown through 15-minute signed links, but only when storage is configured. Production does not configure it yet. The app shrinks photos to 1568 px and strips EXIF, including GPS, before upload.

## 7. The game

### 7.1 Game types

| Type | Who plays | How turns work | Hosting |
|---|---|---|---|
| **Pass the Phone** | The host's account plus **guest names** (no accounts, up to 20) | One device; players take turns in order with a "Pass the phone to *Name*" screen. The app runs the timer | **Free** |
| **Solo** ("training") | The host alone | As pass the phone, with no hand-over screen and no lobby | **Free** |
| **Multi-Device** | Every player on their own phone and account (same room) | Rounds are **simultaneous**; the server runs the timer over Socket.IO | **Pro** in the app |
| **Remote** | As multi-device, different locations | Identical to multi-device on the server; only the label differs | **Pro** in the app |

**Anyone can join** a multi-device or remote game, Free included. Only hosting them is Pro.

### 7.2 Game settings

| Setting | Options | Default | Free host |
|---|---|---|---|
| Round timer | 45 / 60 / 90 / 120 s (server allows *45–300*) | 60 s | Locked to *60 s* |
| Rounds | 5 / 10 / 15 / 20 (server allows 1–*20*) | 20 | Free choice |
| Taste level | Casual · Enthusiast · Expert ([§9](#9-the-flavour-wheel-and-taste-levels)) | Casual | Free choice |
| Scoreboard during play | Visible / Hidden until the end | Visible | Locked to visible |
| When players may opt out | Any time · Start of round · After results | Start of round | Locked to start of round |
| Tag to a Cellar Club | None or one of your clubs with a running season | None | Free choice |
| Who can find it (multi-device and remote only) | **Private** (code only) · **My club** (club members) · **Public** (any player) | Private | Free choice |
| Scoring mode | **Parallel**: everyone can find every note · **Competitive**: a found note leaves play | Parallel | Forced Parallel. Solo is always Competitive. *The app offers no mode picker.* |

### 7.3 Game lifecycle

```mermaid
stateDiagram-v2
    [*] --> LOBBY: host creates game
    LOBBY --> IN_PROGRESS: host starts (2+ players, solo needs 1)
    LOBBY --> CANCELLED: host ends lobby
    LOBBY --> CANCELLED: lobby expires (multi-device after 10 min, pass the phone after 24 h)
    IN_PROGRESS --> COMPLETED: host ends (HOST_ENDED)
    IN_PROGRESS --> COMPLETED: last round played (MAX_ROUNDS_REACHED)
    IN_PROGRESS --> COMPLETED: everyone opted out (ALL_OPTED_OUT)
    IN_PROGRESS --> COMPLETED: competitive and every note found (ALL_NOTES_CLAIMED)
    IN_PROGRESS --> COMPLETED: host gone 2 min (HOST_DISCONNECTED)
    IN_PROGRESS --> EXPIRED: multi-device idle 30 min
    COMPLETED --> [*]
    CANCELLED --> [*]
    EXPIRED --> [*]
```

- **Only COMPLETED games count.** They are the only games with results, share links, palate stats, club standings and sponsored bonuses. EXPIRED and CANCELLED games show in history but "count as no game played".
- A lobby can only be joined or changed (guests added or removed) while in LOBBY.
- Ending is safe to repeat and is serialised: simultaneous end requests end the game once. If the server can't end it after 3 tries, the game stays in progress and the host is offered **End Game** again.

### 7.4 Joining a game

```mermaid
flowchart LR
    A["Game code<br/>6 characters, A–Z and 2–9,<br/>no 0/O/1/I/L"] --> J["POST /api/games/join"]
    B["Invite link<br/>/game/join?code=…"] --> J
    C["Find a Game<br/>public + your clubs' lobbies"] --> J
    D["'New game in your club'<br/>notification"] --> J
    J --> L["Lobby"]
```

- Codes are case-insensitive. The lobby screen shows the code large; tapping it shares or copies "Join my tasting game! Game code: XXXXXX".
- **Find a Game** lists multi-device and remote lobbies that are **Public**, or **Club** lobbies for clubs you belong to, that haven't expired. You can search by bottle, producer, region, host or club, and filter by drink and club. Each card shows the host, player count and "Closes in N min".
- Opening a **Club** game notifies every other member: "New game in *club*: *host* opened a game of *bottle*. Join before the lobby closes."
- Refusals: "Game not found. Check the code and try again." · "This game has already started." · "This game lobby has expired."

### 7.5 Playing a round

- **Every player names one flavour per round**, either by tapping the **flavour wheel** or by **typing** with autocomplete. The app remembers the Wheel / Type choice. The bottle and its notes are the same in every round; rounds are repeated chances to find more notes.
- The timer turns red in the last **10 s**. When it runs out without a guess, the turn is **auto-skipped (0 points)**.
- **Claimed notes** (notes already found) are shown without saying who found them. In multi-device games they appear at each round's reveal.
- **Opt out ("lock in your score")**: you stop guessing and keep your score, and can't rejoin. When the last player opts out, the game ends.
- **End Game** (host): "All players will see results based on current scores."

| | Pass the phone / Solo | Multi-device / Remote |
|---|---|---|
| Order | Sequential turns; the host taps Next Turn / Next Round | Everyone at once; one guess each per round |
| Timer | Run by the app | Run by the server; the round ends when all have submitted or time is up |
| After each guess | Instant Correct / Wrong + points | "Guess Submitted! Waiting for other players…", then a reveal to everyone and your private result |
| Next round | Host advances | Automatically after **3 s** |
| Works offline | **Yes** ([§10](#10-offline-play)) | No |

### 7.6 Disconnects and timeouts (multi-device)

| Event | What happens |
|---|---|
| A player's connection drops | Others see them as disconnected; they have **2 minutes** to rejoin. A page reload isn't counted |
| They don't return | Their score is **frozen** as it stands; they can't guess, opt out or rejoin |
| The **host** drops | Others see "Game Paused: the host has disconnected… Game will end if the host doesn't return within 2 minutes." (Round timers keep running on the server.) |
| The host doesn't return | The game **ends** (COMPLETED, HOST_DISCONNECTED) and results go to everyone |
| No activity for **30 minutes** | The game is marked **EXPIRED** by the hourly sweep, with no results or stats |
| The server restarts | Players get 2 minutes to rejoin; round deadlines are recovered from the database. Pass-the-phone games are unaffected |

### 7.7 Results, sharing and history

- **Results tabs:**
  - **Leaderboard** (not for solo)
  - **Tasting Notes:** every note, found ✓ or missed ✗, with its flavour group
  - **Wheel:** the reveal drawn on the flavour wheel, with **Save wheel poster**
  - **Breakdown:** correct, wrong and *precision* (specific notes) per player
- **Solo results:** "You found X of Y notes" plus the notes you missed.
- **Expired games:** "This game expired: nobody played for 30 minutes, so it ended without results."
- **Share:** a public, no-login link to the results of a completed game, sent through the device share sheet or copied.
- **Tag this game to a club** after the fact (not for solo or expired games); the tag goes to the club admin for approval.
- **Ties:** players are ranked by total score with no tie-break rule, so tied players get consecutive ranks.
- **Game history (Pro):** every game you played as a registered player, newest first, 20 per page, with your score, rank, the top score and the status. Free players see "Game history is a Pro feature".

## 8. Scoring and guess matching

### 8.1 Points

| Guess | Note written by the producer | Note from a critic or AI (all notes in production) |
|---|---|---|
| **Specific**: the exact note, e.g. "Rainier cherry" or the wheel's outer ring | **+3** | **+2** |
| **Generic**: its flavour group, e.g. "cherry" / "Red fruit" or the wheel's inner ring | **+2** | **+1** |
| Wrong | **−1** | **−1** |
| Timed out (auto-skip) | 0 | 0 |

- **Scores can go negative.** There are no streak, speed or time bonuses, and taste level never changes scoring.
- **Competitive mode** (solo, offline solo, or a Pro host using the API): a note already found by anyone counts as **wrong** if guessed again.
- **Parallel mode:** every player can find every note. *The server doesn't stop one player scoring the same note in several rounds*; see §23.
- **Sponsored bonus:** a **flat +*10*** for a registered player's first completed game with a bottle whose sponsored tasting is live. It is awarded once per player per bottle, ever, never to guests, and never as a multiplier. The old "double points" sponsorship was retired.

### 8.2 How a guess is judged

```mermaid
flowchart TD
    G["Guess"] --> W{"Picked on<br/>the wheel?"}
    W -- "yes, valid node of<br/>this drink's tree" --> WN{"Node type"}
    WN -- descriptor --> D1{"Is it one of the<br/>bottle's notes?"}
    D1 -- yes --> SP["Specific ✓"]
    D1 -- "no, but it's a note's<br/>generic name" --> GE["Generic ✓"]
    D1 -- no --> WR["Wrong −1<br/>(no AI for wheel picks)"]
    WN -- "cluster (group)" --> C1{"Any available note<br/>in this group?"}
    C1 -- yes --> GE
    C1 -- no --> WR
    W -- "no (typed), or node<br/>not in this tree" --> T1{"Exactly a note's text?"}
    T1 -- yes --> SP
    T1 -- no --> T2{"A note's generic name?"}
    T2 -- yes --> GE
    T2 -- no --> T3{"Names a node or alias<br/>of the drink's tree<br/>(plurals too)?"}
    T3 -- "yes, and it matches" --> WN
    T3 -- no --> AI{"Short, flavour-shaped,<br/>≤48 chars / 6 words?"}
    AI -- yes --> CL["Claude judges synonyms<br/>(≥70% confidence, 4 s limit)"]
    CL -- match --> SP2["Specific or generic ✓"]
    CL -- "no match / timeout" --> WR
    AI -- no --> WR
```

- Matching ignores case and extra spaces. Plurals are folded ("cherries" → cherry, "peaches" → peach, but "grass" stays grass).
- There are **242 aliases** across the trees, for example "oaky" → Oak, "capsicum" → green pepper, "red berries" → Red fruit.
- Claude is only asked about short, flavour-like text, which guards against prompt injection. It must name a real available note, and it decides whether the match is specific or generic.

## 9. The flavour wheel and taste levels

Each drink has its own flavour tree (`prisma/taxonomy/trees.js`), drawn as a sunburst wheel:

```mermaid
flowchart LR
    D(("Wine")) --> O1["Fruit<br/>(origin)"] & O2["Vineyard"] & O3["Winemaking"] & O4["Age"] & O5["Faults*"]
    O1 --> C1["Red fruit<br/>(cluster · 1 pt)"]
    C1 --> E1["cherry<br/>(descriptor · 2 pts)"] & E2["strawberry"] & E3["raspberry"] & E4["redcurrant*"]
```

| Ring | Level | Guessable? | Credit |
|---|---|---|---|
| Hub | Drink | No | n/a |
| 1st | **Origin** group (where the flavour comes from) | No | n/a |
| 2nd | **Cluster** (flavour group) | Yes | Generic |
| 3rd | **Descriptor** (specific note) | Yes | Specific |

**Clusters by drink** (\* = Enthusiast and above):

| Drink | Origins → clusters | Size |
|---|---|---|
| **Wine** | Fruit: red, black, tree/stone/green, citrus, tropical, dried · Vineyard: floral, spice/herbal, vegetable/herbaceous, earth/mineral, noble rot\* · Winemaking: microbial/yeast/lees, oak · Age: ageing/bottle age · Faults\*: cork taint, oxidised, volatile acidity, reduction, Brettanomyces | 19 clusters, 91 descriptors |
| **Beer** | Malt: bready & cereal, caramel & toffee, roasted · Hops: citrus, tropical, pine & resin, floral & herbal, earthy & spicy\* · Yeast: fruity esters, spicy phenols\*, funky & sour\* · Additions & barrel: added fruit\*, vanilla & spice, barrel\* · Faults\*: diacetyl, light-struck, stale, cooked vegetable, acetaldehyde | 19 clusters, 68 descriptors |
| **Spirits** | Fruit: fresh, citrus, red & dark, tropical\*, dried · Botanical: floral, herbal, spice · Base spirit: grain & cereal, agave & green, sugar & honey · Cask & smoke: oak, caramel & toffee, nutty & chocolate, smoke & peat, aged & rancio\* · Faults\*: sulphur, feinty, solvent | 19 clusters, 79 descriptors |
| **Sake** | Fruit & flower: orchard fruit, melon & tropical, citrus\*, floral\* · Rice & koji: rice, nutty, koji & umami\* · Brewing: lactic & creamy, sweet, mineral & clean\* · Age: aged & savoury\*, cedar wood (Expert) · Faults\*: stale, light-struck | 14 clusters, 50 descriptors |

**Taste levels** decide **which** nodes the wheel and autocomplete offer, never the scoring. A guess naming a node from any level still counts.

| Level | In-app description | Shows |
|---|---|---|
| **Casual** (default) | "Everyday flavours" | Core clusters and descriptors, no faults |
| **Enthusiast** | "More notes, and faults" | + more descriptors and the Faults groups |
| **Expert** | "Every note we know" | Every node |

The wheel is reveal-proof: it never reads a bottle or its notes. It is cached for an hour (ETag) and stored on the device for offline play. Cluster colours come from a fixed palette, with descriptors as lighter tints. Labels are checked for 4.5:1 contrast, and the wheel can be used from the keyboard.

## 10. Offline play

Pass-the-phone and solo games work with **no connection**, for bottles already on the device.

```mermaid
sequenceDiagram
    autonumber
    participant App
    participant IDB as IndexedDB (device)
    participant API

    Note over App,API: While online
    App->>API: Game setup: GET /api/bottles/:id/cache (bottle + notes)
    App->>IDB: Store bottle (up to 50, least recently used dropped) + its flavour wheel
    Note over App,API: Offline
    App->>App: Create Game fails with no connection → play on device
    App->>IDB: Save progress after every turn (resumable after a reload)
    App->>IDB: Finished game → pending-games
    Note over App,API: Back online (app opens, or the 'online' event + 1.5 s)
    App->>API: POST /api/games/offline-sync {localId, rounds, guesses}
    API->>API: Replay every turn with the server's rules (server score wins)
    alt 202 synced / 409 already synced
        API-->>App: "Your offline game is now in your history."
    else 400 / 422 refused
        API-->>App: Listed on Home as "Not synced" (never resent, can be dismissed)
    else other failure
        API-->>App: Retried next time
    end
```

- There is **no round timer offline**. Free-tier rules are still applied when the game is replayed.
- Only the host who started an offline game sees its "Offline game in progress" card, with **Resume** or **Discard**.
- **Logging out** first tries for 15 s to sync waiting games. Anything left triggers "Discard N unsynced games?", and logging out then deletes all offline data from the device.
- Resending a game is harmless: the `localId` prevents duplicates.

## 11. Cellar Clubs and seasons

A **Cellar Club** is a private league with an admin, members, an invite code and **seasons**.

### 11.1 Membership

| Action | Who | Rules |
|---|---|---|
| Create a club | Any verified-email player | **Free: 1 club in total** (create is fixed at 1). **Pro: unlimited**. Name 2–50 characters; optional member cap 2–1000 |
| Join | Any verified-email player with the 6-character **invite code** or link `/clubs/join?code=` | Free: *1* club. Refused if the club is archived ("This club has been archived"), full ("Club is full") or you're already in it. The admin is notified |
| Leave | Members (not the admin) | Historical scores stay |
| Remove a member | Admin (API only; *the app has no button*) | A removed player can rejoin with the code; there is no ban list |
| Archive | Admin | Becomes read-only; the running season is archived without awards |
| Hand over admin | **Staff only**, or **automatically** | When the admin deletes their account or drops to Free, the club passes to the **longest-standing member**, who is told "You now run *club*". With nobody left, the club is archived |

### 11.2 Getting games into the standings

```mermaid
flowchart LR
    A["Game tagged to club<br/>(at setup, or on Results)"] --> P["PENDING<br/>admin notified"]
    P -- "admin approves" --> AP["APPROVED<br/>counts in standings;<br/>players notified"]
    P -- "admin rejects" --> RJ["REJECTED<br/>doesn't count<br/>(no notification)"]
```

A game can be tagged only if it is **completed**, had **2 or more players** (not solo), isn't already tagged, and the club has a **running season**.

### 11.3 Seasons

```mermaid
stateDiagram-v2
    [*] --> ACTIVE: club created / admin starts new season
    ACTIVE --> ENDED: end date passes (hourly check)<br/>or admin ends it
    ACTIVE --> ARCHIVED: club archived
    ENDED --> [*]: final standings + awards stored,<br/>members notified
    note right of ENDED
        No new season starts automatically.
        The admin starts the next one
        ("Same Settings" or "Modified").
    end note
```

| Season type | Ends |
|---|---|
| **Fixed End Date** | On the chosen date |
| **Fixed Length** | 30 / 60 / 90 / 180 days after the start (the API allows 1–365) |
| **Rolling** | Never by itself; the admin ends it ("End Season & See Results") |

- **Standings:** the **sum** of each player's scores in approved, completed games that ended within the season. Ties are broken by average score. Guests never rank. Only one season runs at a time.
- **Reminders:** "season wraps up in a week" and "…tomorrow" (daily job at 10:00 UTC, for seasons with an end date). Every Monday at 09:00 UTC, members get "*Leader* leads with N pts. You're #R with M pts."
- **Activity feed:** game submitted, approved or rejected; member joined, left or removed; season started or ended; leaderboard moves of 2 or more places.

### 11.4 Season awards

| Award | Criterion |
|---|---|
| 🏆 **Champion** | Highest season total |
| 🎯 **Sharpest Palate** | Highest average score per game |
| ⚖️ **Steady Palate** | Most consistent scores (lowest standard deviation); needs 3+ games. Formerly "Iron Stomach" |
| 📈 **Most Improved** | Biggest gain from the first half of the season's games to the second; needs 4+ games in the season |
| 👑 **Precision King** | Most specific-note hits |

The season-end screen shows the awards and final standings, and can **share the results as an image** ([§17](#17-sharing-installing-and-the-pwa)).

## 12. Palate Profile and Palate Wrapped

Every completed game records each registered player's guesses against flavour categories and wheel nodes, overall and per drink. Timed-out turns and guests are excluded. **Data is recorded for Free players too**, so upgrading reveals the full history.

| | Free | Pro |
|---|---|---|
| Progress toward unlocking ("X of 3 games") | ✓ | ✓ |
| **Palate Profile** (unlocks after **3** completed games) | Locked: "Unlock Your Analytics" | ✓ |
| **Palate Wrapped** (monthly card) | ✗ | ✓ (also built automatically on the 1st of each month) |

**The Palate Profile shows:**

- **Overall:** accuracy %, games played, average score
- **Strengths and weaknesses:** the top and bottom 5 categories seen in at least 3 games
- **By drink type:** accuracy bars
- **Accuracy trend:** per game, with a 3-game moving average
- **Your Flavour Wheel:** a heat map of hit rate by node, per drink
- **All categories:** shown with a "Low data" pill when a category was seen in fewer than 5 games
- **View toggle:** All Time or Recent (last 10 games)

**Palate Wrapped** covers a month:

- **Highlights:** notes found, accuracy, top flavour hit, biggest miss, most-played drink type, and the accuracy trend across the month
- **Share card:** a 1080×1920 image that shows *notes found*, never games, so play doesn't read as a drinking-session count

## 13. The Cellar, Discover and buying

### 13.1 The Cellar (bottom-nav tab, all tiers)

The Cellar is the player's own bottle log; it is different from Cellar *Clubs*.

- **How bottles get in:** a bottle arrives automatically when you **scan** it or **finish a game** with it. There is no manual add or remove.
- **What each card shows:**
  - a photo
  - the last play ("Played 3 Dec · Friday Club · 12 pts") or last scan
  - a **rating of 1–5 glasses** (tap the current glass to clear it)
  - **"Your table's notes"**: the notes your table found in the latest game, plus your own private note of up to 500 characters
- **Sort, filter and search:**
  - Sort by Recent, Top rated or A–Z.
  - Filter chips: 4+ Rated, Reds, Whites, Rosé, Fizz, Fortified, Beer, Spirits, Sake. The wine styles are inferred from grape and name.
  - Search covers bottles, grapes and notes.
- **Buying:**
  - When the bottle has a retailer link, **Buy · $price** opens the **featured seller**: the retailer with the highest bid per click, then the lower price. The click is recorded.
  - Without a link, **Find a Stockist** runs a web search instead.
  - Links and bids are managed by staff. There is no retailer self-service.

### 13.2 Discover

- **Feed contents:** trending, seasonal, editorial and new-arrival items, plus **sponsored tastings** labelled "Featured · +10 bonus points" with **Play Now**.
- **Free players** see about 1 sponsored item in every 4. **Pro is ad-free**: no sponsored items.
- **Sponsored tastings:**
  - Targeted by the player's drink preferences and location.
  - Live only when a person has approved the copy (with an ABAC reference), staff have switched it on, and the date is inside its window.
  - The bonus pill disappears once you've earned it.

## 14. Notifications

### 14.1 Channels and kinds

```mermaid
flowchart TB
    EV["Event"] --> KIND{"Kind"}
    KIND -- "Always-on<br/>(billing / account)" --> ALL["In-app + push + email<br/>regardless of settings"]
    KIND -- "Service<br/>(games, clubs, palate)" --> CAT{"Category switch on?"}
    CAT -- no --> INAPP["In-app only"]
    CAT -- yes --> MS["In-app<br/>+ push if 'Push notifications' on<br/>+ email (some types) if 'Email notifications' on"]
    KIND -- "Marketing" --> MK["Only with explicit marketing<br/>push / email opt-in"]
```

- **In-app:** everything is stored in the inbox (Home → bell). Tapping an item opens the right screen.
- **Push:** Firebase Cloud Messaging for the web app and Android. APNs is wired up for a future native iOS app. Push permission is asked only at the onboarding "Stay in the Loop" step, and only if a push switch is on.
- **Email:** SendGrid, from `noreply@playcincin.com`, with no open or click tracking. Service and marketing emails carry a **one-click unsubscribe** link valid for 90 days. Account and billing emails can't be unsubscribed from.

### 14.2 Notification types

| Type | When | Category switch | Email? |
|---|---|---|---|
| `payment_failed` | Stripe couldn't charge the card | Always on | ✓ |
| `club_membership_reduced` | Dropped to Free; extra clubs left | Always on | ✓ |
| `club_game_open` | A club member opened a club game | Club activity | |
| `club_game_submitted` | (to the admin) a member tagged a game | none | |
| `club_game_approved` | Your game counted for the season | Club activity | |
| `club_member_joined` | (to the admin) someone joined | Club activity | |
| `club_removed` | The admin removed you | none | |
| `club_handed_to_you` | You now run a club | Club activity | ✓ |
| `season_ending` | 7 days and 1 day before the end | Season reminders | |
| `season_ended` | Final standings and winner | Season reminders | ✓ |
| `weekly_standings` | Mondays | Weekly digests | |
| `monthly_palate_wrapped` | 1st of the month (Pro) | Weekly digests | ✓ |
| `quarterly_summary` | 1st of Jan/Apr/Jul/Oct (Pro; games played only) | Weekly digests | ✓ |
| `announcement` | Staff broadcast | n/a (in-app only) | |

Defined but **never sent**: `game_invite`, `club_approval`, `club_game_rejected`, `palate_updated`, `season_end_report`, `activity_feed_update`, `marketing`, `new_sponsored_tasting`.

**Defaults for new accounts:** game invites, club activity and season reminders are on; palate updates and **weekly digests are off**; email and push are on; marketing is off. Because weekly digests are off by default, Pro players get Wrapped and quarterly notices in-app only unless they turn that switch on.

## 15. Free vs Pro and billing

### 15.1 What each tier gets

| Feature | Free | Pro |
|---|---|---|
| Bottle scans | *5* per calendar month (+ staff-granted extras) | Unlimited |
| Cellar Clubs | *1* | Unlimited |
| Host pass-the-phone and solo games | ✓ | ✓ |
| Host multi-device and remote games | ✗ (locked in the app) | ✓ |
| Join anyone's game | ✓ | ✓ |
| Choose the timer, opt-out timing, hidden scoreboard | ✗ (60 s, start of round, visible) | ✓ |
| Rounds and taste level | ✓ | ✓ |
| Game history | ✗ | ✓ |
| Palate Profile and Palate Wrapped | ✗ (data still recorded) | ✓ |
| Sponsored items in Discover | Shown | Hidden (ad-free) |
| Anonymised B2B data-sharing opt-in | ✗ | ✓ (nothing is shared today) |
| Cellar, ratings and notes | ✓ | ✓ |

### 15.2 Prices and lifecycle

- **A$12.99 a month**, or **A$119.88 a year** (A$9.99 a month), GST included.
- **7-day free trial** on the account's first subscription, offered after the first game.
- Subscribing requires a **verified email**.

```mermaid
stateDiagram-v2
    [*] --> Free
    Free --> Trialing: Checkout (first time, 7 days)
    Free --> Active: Checkout (trial used)
    Trialing --> Active: trial converts
    Active --> Canceling: "Cancel subscription"
    Canceling --> Active: "Reactivate"
    Canceling --> Free: period ends
    Active --> Free: payment fails (past_due), immediately
    Free --> Comped: staff "Comp Pro" (1–366 days)
    Comped --> Free: comp ends (hourly check)
```

- **Payments run entirely through Stripe** (Checkout, plus the Billing Portal for card changes). Refunds are made in the Stripe dashboard. Webhooks keep the tier in sync.
- **Cancelling** takes effect at the end of the billing period: "You will retain Pro access until the end of your billing period."
- **Comped Pro:** staff-granted Pro, shown as "Pro (complimentary)". It isn't offered on top of a live paid subscription, and it outlasts a paid subscription that lapses.
- **Downgrading to Free:**
  - The player keeps their oldest *1* club membership and leaves the rest. Any club they ran among those is handed over or archived.
  - The palate data is kept but locked.

## 16. Settings, privacy and account deletion

**Settings sections:**

- **Account:** verify email; edit profile (name, bio up to 160, location); change password (email accounts only).
- **Notifications:** five category switches, email and push master switches, and separate marketing push and email opt-ins. Changes save instantly, and each marketing change is recorded as a consent.
- **Subscription:** the current plan, Manage subscription (Stripe portal) or Upgrade.
- **Data & Privacy:**
  - **Export my data** as JSON or CSV: profile, games and guesses, scans, Cellar, palate stats, clubs and recent notifications.
  - **Anonymise game history:** replaces your name and email.
  - **B2B data sharing** (Pro).
  - **Delete account.**
- **App:** cached-bottle count, **Clear cache**, Language (English only).
- **Switch account** and **Log Out** (on Profile too).

### 16.1 Account deletion timeline

```mermaid
flowchart LR
    D["Delete account"] --> I["Immediately:<br/>Stripe subscription cancelled<br/>clubs left / handed over<br/>signed out everywhere<br/>no more notifications"]
    I --> G["30-day grace period<br/>support can restore on request<br/>from the account's own email"]
    G --> P["Daily purge (03:00 UTC):<br/>personal data erased,<br/>name → 'Deleted player',<br/>hosted guests → 'Guest 1…',<br/>Stripe customer + Onfido applicant deleted"]
```

- A **restore** brings back the profile, history, palate stats, age check and settings. It does **not** bring back the Pro subscription, the club memberships, clubs the player ran, or comped Pro.
- **What survives the purge:** game records and scores stay so other players' histories and standings remain correct, under "Deleted player". Consent facts (what was agreed and when) stay as proof, without IP, user agent or wording.

## 17. Sharing, installing and the PWA

### 17.1 Share cards

All share cards are drawn on the device (canvas, Poppins, espresso and gold) and shared as an image where the browser allows, otherwise as a link or copied text. Every card carries the footer **"playcincin.com · Taste responsibly · Sip or spit · 18+"**.

| Card | Size | Content |
|---|---|---|
| Palate Wrapped | 1080×1920 | Period, notes found, accuracy, best flavour, highlights |
| Season results | 1080×1920 | Club and season, top 3 palates by **average** (3+ games), Champion / Sharpest / Steady Palate. No game counts or totals |
| Flavour wheel poster | 2160×2920 | The full labelled wheel for a drink, with the scoring line |
| Game results | (link) | A public results link, plus share text "*Winner* won with N points! 🏆" |

### 17.2 Progressive web app

- **Installable:** "CinCin — play your palate", standalone, portrait, espresso theme. New versions take over immediately.
- **Service-worker caching:**

| What | Strategy | Kept |
|---|---|---|
| App shell | Precached | Until the next version |
| Flavour wheel and taxonomy | Stale-while-revalidate | 7 days |
| Offline bottle data | Cache-first | 30 days |
| Palate and profile | Network-first (5 s), then cache | 1 day; cleared at log-out |
| Other API reads | Network-first (5 s), then cache | 1 hour; cleared at log-out |
| Images | Cache-first | 30 days |

- **Player isolation:** at log-out the player's API caches are deleted, and responses still in flight are discarded, so the next player on the same device sees nothing of the last one.
- **Maintenance:** a full-screen "We'll be right back" screen appears with the staff message. A live game keeps running underneath it.
- **Errors:** a recovery screen offers Try again / Go home / Sign out. Sentry reporting is heavily scrubbed of personal data.
- **Content-Security-Policy:** shipped in **report-only** mode for now.

---

# Part 3: Operating the platform

## 18. The admin dashboard

`admin.playcincin.com` is a separate static app. Staff sign in with their normal CinCin email and password. Roles are granted **only** by running `node scripts/set-staff-role.js <email|id> <support|admin|none>` in the Sevalla web terminal.

| Area | SUPPORT can | ADMIN can also |
|---|---|---|
| **Overview** | See players, Pro, comped, deleted-in-grace, sign-ups (7 days), games (24 h), live games, active clubs, flag status | n/a |
| **Players** | Search by ID, email, name or Stripe ID. See detail (sessions, devices, clubs, last games, notifications, consents, scans). Restore account, sign out everywhere, resend or mark email verified, require proof of age, reset this month's scans | Delete account, mark age verified (DOB + region), grant extra scans (1–1000), comp Pro (1–366 days) or end a comp, see label photos |
| **Cellar Clubs** | Search; hand over, archive or unarchive | n/a |
| **Retailers** | View | Add, edit and remove retailer links and bids |
| **Settings & flags** | View | Change or reset ([§19](#19-runtime-settings-and-feature-flags)) |
| **Scheduled jobs** | View runs | Turn on or off, change the schedule, reset, run now |
| **Configuration** | Read-only: which integrations are set (never secrets), AI models, consent versions, rate limits, prices | n/a |
| **Announcements** | n/a | Send an in-app broadcast to all, Free or Pro players (cannot be recalled) |
| **Audit log** | n/a | Every staff change: who, what, target and reason |

Changes a player didn't ask for require a **reason** (3–500 characters). Staff can't make support changes to their own account, except an admin granting themselves scans. The support runbooks are `SUPPORT-ACCOUNT-RESTORE.md`, `SUPPORT-DELETED-ADMINS-CLUBS.md` and `ADMIN-DASHBOARD.md`.

## 19. Runtime settings and feature flags

These are changed in the dashboard without a deploy. They apply instantly on that server, within 30 s on others, and the app re-reads `/api/app-config` every 5 minutes.

| Setting | Default | Range |
|---|---|---|
| Bottle scans per month (Free) | 5 | 0–100 |
| Cellar Clubs a Free player can be in | 1 | 1–20 (joining only; creating stays at 1) |
| Guess timer for Free hosts | 60 s | 10–600 |
| Most rounds a game can have | 20 | 1–100 |
| Shortest / longest guess timer | 45 s / 300 s | 10–600 |
| Lobby expires after | 10 min | 1–120 |
| Sponsored bottle bonus | 10 points | 0–100 |
| Require Terms and Privacy acceptance | env `CONSENT_REQUIRED` | on / off |
| Maintenance mode + message | off / "CinCin is down for maintenance. Please try again shortly." | message up to 280 characters |

**Maintenance mode** answers 503 to player API calls (`Retry-After: 300`). The dashboard, app config, login, refresh, logout, unsubscribe and webhooks stay open. Games already running over Socket.IO carry on.

**Rate limits** (15-minute windows): **600** requests per signed-in player, **2,000** per IP, and **20** per IP on credential routes.

## 20. Scheduled jobs

The jobs run in the API process (node-cron, UTC). Every run is recorded for 30 days and checks in to Sentry Crons.

| Job | Default schedule (UTC) | Effect |
|---|---|---|
| `expire-seasons` | Hourly at :00 | Ends fixed-date and fixed-length seasons that are due: standings, awards, notifications. *Does not start the next season* |
| `expire-idle-games` | Hourly at :30 | Multi-device games idle 30 min → EXPIRED. Expired lobbies (10 min, or 24 h for pass the phone) → CANCELLED |
| `expire-comped-pro` | Hourly at :15 | Ends comps that have run out; trims clubs |
| `season-reminders` | Daily 10:00 | 7-day and 1-day season-ending reminders |
| `purge-deleted-accounts` | Daily 03:00 | Erases accounts past the 30-day grace period |
| `weekly-standings` | Mondays 09:00 | Weekly club standings notice |
| `monthly-wrapped` | 1st of month 06:00 | Builds Palate Wrapped for Pro players who played last month |
| `quarterly-summary` | 1st Jan/Apr/Jul/Oct 07:00 | Quarterly summary for Pro players (a stub: games played only) |

## 21. Infrastructure and deployment

```mermaid
flowchart LR
    subgraph GitHub
        R1["cincin_www main"]
        R2["cincin_frontend main"]
        R3["cincin_backend main"]
        R4["cincin_backend admin/**"]
    end
    subgraph Sevalla
        S1["Static site<br/>playcincin.com"]
        S2["Static site (Vite build)<br/>app.playcincin.com"]
        S3["App (Dockerfile)<br/>api.playcincin.com<br/>pre-deploy job:<br/>prisma migrate deploy"]
        S4["Static site (Vite build)<br/>admin.playcincin.com"]
        DB[("PostgreSQL 17<br/>daily backups")]
    end
    R1 -- "auto-deploy" --> S1
    R2 -- "auto-deploy" --> S2
    R3 -- "manual deploy,<br/>quiet hours (Sydney)" --> S3
    R4 -- "auto-deploy" --> S4
    S3 --> DB
```

- **CI** (GitHub Actions) runs on push and PR. **Neither repo's CI deploys.**
  - **Backend:** unit and integration tests on Postgres 16, lint, admin build, Docker build, and an app-links e2e check against the frontend.
  - **Frontend:** unit tests and build, then the full Playwright suite against a seeded API from the matching backend branch.
- **Deploy practice for the API:**
  - Check Sevalla **Deployments** first so two people don't deploy at once.
  - Take a manual database backup before any migration.
  - Deploy at a quiet Sydney hour, because each deploy makes live multi-device games rejoin.
  - Migrations are forward-only; to roll back, use Sevalla **Rollback**.
- **Health:** `/health/live` (no database) and `/health` (database ping within 2 s).
- **Environment variables**, by group (full list in `.env.example` in each repo):
  - **API:**
    - core and JWT
    - rate limits and client IP
    - URLs (`CORS_ORIGIN`, `APP_URL`, `API_URL`)
    - Google and Apple client IDs
    - Anthropic (key, models, timeouts)
    - R2 storage
    - age verification (Onfido)
    - consent versions
    - Stripe (key, webhook secret, price IDs)
    - SendGrid (key, templates, marketing group)
    - Firebase and APNs
    - cron and grace days
    - Sentry
  - **App:** `VITE_API_URL`, `VITE_WS_URL`, `VITE_SHARE_URL`, `VITE_FIREBASE_*`, `VITE_GOOGLE_CLIENT_ID`, `VITE_APPLE_SERVICES_ID`, `VITE_SENTRY_*`.
- **Production state and pending configuration:** see "Where the move stands" in [DEPLOYMENT-SEVALLA.md](DEPLOYMENT-SEVALLA.md). As of 8 December 2026, Onfido, Firebase push, Sentry DSNs and R2 photo storage are not yet configured in production.

## 22. API reference

All REST routes are under `/api`. Unless noted, routes need a signed-in player with current consents, and game, scan, bottle and club routes also need age verification.

<details>
<summary><b>Games and taxonomy</b></summary>

| Method | Path | Purpose |
|---|---|---|
| POST | `/games` | Create a game (lobby) |
| GET | `/games/open` | Find joinable public and club lobbies |
| POST | `/games/join` | Join by code |
| GET | `/games/history` | Your games (Pro), cursor-paged |
| GET | `/games/:id/state` | Current state (never the notes) |
| POST | `/games/:id/start` · `/advance` · `/auto-skip` · `/end` | Host controls |
| POST / DELETE | `/games/:id/guests[/:guestId]` | Add or remove a guest (lobby) |
| POST | `/games/:id/guess` · `/opt-out` | Player actions |
| GET | `/games/:id/results` | Results and note reveal |
| GET | `/games/shared/:token` | Public results (no sign-in) |
| GET | `/games/:id/cache` | Bottle and notes for offline play |
| POST | `/games/offline-sync` | Upload an offline game for replay |
| GET | `/taxonomy/wheel?drink=&mode=` | The flavour wheel tree (ETag, 1 h) |
| GET | `/scan/taxonomy` · `/scan/taxonomy/search` | Tree per drink; guess autocomplete |

</details>

<details>
<summary><b>Socket.IO events</b></summary>

| Direction | Events |
|---|---|
| Client → server | `game:join`, `game:leave`, `game:start`, `game:guess`, `game:opt-out`, `game:end`, `game:ping` |
| Server → client | `game:player-joined`, `game:player-left`, `game:started`, `game:round-start`, `game:guess-result` (private), `game:player-submitted`, `game:player-opted-out`, `game:round-reveal`, `game:my-round-result` (private), `game:ended`, `game:end-failed`, `game:host-disconnected`, `game:player-disconnected`, `game:player-reconnected`, `game:player-frozen` |

A connection needs a JWT, a verified age and current consents.

</details>

<details>
<summary><b>Accounts, consents, users</b></summary>

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/signup` · `/auth/login` · `/auth/social` · `/auth/social/complete` | Sign up / in |
| POST | `/auth/refresh` · `/auth/logout` | Sessions |
| POST | `/auth/password-reset/request` · `/auth/password-reset` · `/auth/change-password` | Passwords |
| POST | `/auth/verify-email` · `/auth/verify-email/resend` | Email verification |
| POST | `/auth/age-verify/declare` · `/initiate` · `/submit` | Age gate |
| GET | `/auth/age-verify/status` | Age status |
| POST | `/auth/age-verify/webhook` | Onfido callback (signed) |
| GET / POST | `/consents/current` · `/consents` | Document versions; give or withdraw consent |
| GET / PATCH | `/users/me` | Profile |
| PATCH | `/users/me/notifications` · `/users/me/b2b-consent` | Preferences |
| GET | `/users/me/export` · `/users/me/export/csv` | Data export |
| POST | `/users/me/anonymise` | Anonymise |
| DELETE | `/users/me` | Delete account |
| GET / POST | `/unsubscribe?token=` | Email unsubscribe (no sign-in) |
| GET | `/app-config` | Public limits and flags (no sign-in) |

</details>

<details>
<summary><b>Scanning, bottles, Cellar, commerce</b></summary>

| Method | Path | Purpose |
|---|---|---|
| POST | `/scan/label` · `/scan/barcode` · `/scan/lookup` | Find a bottle (each counts as a scan) |
| GET | `/scan/search?q=` | Catalogue search (free) |
| POST | `/scan/confirm/:bottleId` · `/scan/source-notes/:bottleId` | Confirm; make sure notes exist |
| GET | `/bottles/:id` · `/bottles/:id/cache` | Bottle details; offline cache |
| GET / PUT | `/cellar` · `/cellar/:bottleId` | The Cellar; rating and notes |
| GET | `/commerce/feed` | Discovery feed |
| GET | `/commerce/bottles/:id/links` | Retailer links |
| POST | `/commerce/affiliate/click` · `/commerce/sponsored/:id/start` | Click and sponsored-start tracking |
| GET | `/commerce/buy-tab` | Legacy Buy tab (old app builds) |

</details>

<details>
<summary><b>Clubs, palate, subscription, notifications</b></summary>

| Method | Path | Purpose |
|---|---|---|
| POST / GET | `/clubs` | Create; my clubs |
| GET / PATCH | `/clubs/:id` | Detail; settings (admin) |
| POST | `/clubs/join` · `/clubs/:id/leave` · `/clubs/:id/archive` | Membership |
| DELETE | `/clubs/:id/members/:userId` | Remove a member (admin) |
| POST | `/clubs/:id/games/:gameId/tag` · `/approve` · `/reject` | Approval flow |
| GET | `/clubs/:id/games/pending` · `/leaderboard` · `/seasons` · `/activity` | Club views |
| POST | `/clubs/:id/seasons` · `/clubs/:id/seasons/:sid/end` | Seasons (admin) |
| GET | `/palate/profile?view=` · `/palate/progress` | Palate |
| POST | `/palate/wrapped` | Build Wrapped |
| GET | `/subscription/status` · `/subscription/trial` | Status |
| POST | `/subscription/checkout` · `/portal` · `/cancel` · `/reactivate` | Billing |
| POST | `/subscription/webhook` | Stripe callback (signed) |
| GET | `/notifications` | Inbox |
| PATCH / POST | `/notifications/:id/read` · `/notifications/read-all` | Mark read |
| POST / DELETE | `/notifications/push-token` | Devices |

</details>

<details>
<summary><b>Admin (staff only)</b></summary>

`/admin/me`, `/admin/overview`, `/admin/users[/:id]` with the actions `restore`, `delete`, `sign-out`, `resend-verification`, `verify-email`, `age-verify`, `require-age-proof`, `reset-scans`, `grant-scans`, `comp-pro` and `end-comp-pro`. Also `/admin/bottles`, `/admin/bottles/:id/links`, `/admin/links/:id`, `/admin/clubs[/:id]` (with `hand-over`, `archive` and `unarchive`), `/admin/settings[/:key]`, `/admin/config`, `/admin/jobs[/:name][/run]`, `/admin/announcements[/audience]` and `/admin/audit-log`.

</details>

---

# Part 4: Reference

## 23. Known gaps and discrepancies

These were found while reading the code. They describe the platform as it behaves today, which in places differs from the marketing site, the docs or the code's own intent. Each is worth an issue or a decision.

**Game engine**

1. **Competitive multi-device games don't end when every note is found.** `socketServer.js` checks `gameState.allNotesClaimed`, which `getGameState` never sets, so the game runs to its last round and further guesses score −1. Pass-the-phone and offline games end correctly.
2. **Multi-device and remote hosting is Pro only in the app.** The server accepts it from Free hosts.
3. **Opt-out timing** (Any time / Start of round / After results) is stored but not enforced by the server.
4. **Parallel mode** lets one player score the same note in several rounds.
5. **Scoring mode (Parallel / Competitive) has no picker in the app.** Competitive is used only for solo.
6. `GET /games/:id/results` doesn't check that the game has finished. `GET /games/:id/cache` and `GET /bottles/:id/cache` return notes to any age-verified player. `GET /bottles/:id` returns the exact note count beside the range.
7. The guest cap of 20 is checked only at creation, not when guests are added in the lobby.
8. The host-disconnect message says the game is "paused", but server round timers keep running.
9. A multi-device game started over REST instead of the socket has no server round timer.
10. The app doesn't handle `game:player-frozen`.

**Clubs and notifications**

11. **There is no in-app way to hand over a club** or remove a member, though leaving as admin says "Transfer admin role or archive the club."
12. **No next season starts automatically.** The `expire-seasons` description says it does. Until the admin starts one, games can't be tagged.
13. **Fixed-length seasons get no "season ending" reminders.** Other reminders fire only if the season ends within an hour of 10:00 UTC.
14. Rejecting a club game sends no notification. Tagging doesn't check that the tagger played in the game.
15. **Season ranking:** the API ranks by **total** points. The draft Terms and the season share card use **average** per game.
16. Several notification types are defined but never sent (§14.2), and "weekly digests" defaults off.

**Billing and accounts**

17. A failed payment (`past_due`) drops a player to Free at once, with no grace period.
18. On downgrade the server keeps the oldest club, though a comment says the player chooses.
19. The prices in the app are hard-coded ($12.99 / $9.99). The Pro list in the app mentions "Global leaderboards", "Game replay" and "Priority AI scanning", none of which exist.
20. "Anonymise" leaves an account with no usable sign-in but not deleted. There is no endpoint to change email, remove a Cellar bottle or delete notifications.

**App**

21. **Barcode mode** in the scanner has no implementation, though the API supports barcodes. The marketing site correctly says barcode scanning isn't built.
22. The **install banner** and **global offline banner** are built but never shown. The Home bell's red dot is static, not an unread count.
23. `/settings/cached-bottles` isn't linked from anywhere, and its messages use missing translation keys. "Clear cache" leaves the image cache and offline wheel data.
24. Tapping a Discover item likely bounces back to `/scan`, because the confirm screen ignores the bottle passed to it.
25. `src/i18n/en.json` and `en-priority5.json` aren't loaded. Live copy is inline in `i18n/index.js` or in the pages. `CreateClubPage.jsx` and `SeasonHistoryPage.jsx` are not routed.

**Docs vs code**

26. Old docs say "6-digit" game codes; codes are 6 **characters**. The backend README says port 3000 and a CI deploy step; it is port 4000 and CI doesn't deploy.
27. Old docs say Jumio is integrated and describe two service workers, "double points" and an "Iron Stomach" award. All are gone or renamed.
28. The draft privacy page says label photos aren't kept, while the code can keep them for 90 days in R2 (not enabled in production).
29. Critic and producer note sourcing is described but not implemented; every note is AI-written. The quarterly summary is a stub.
30. `/health` still reports `phase: "4"`, and `redis.js` claims Redis backs rate limits and game state. It doesn't.
31. No `CONTEXT.md` exists, though each repo's CLAUDE.md points to one.

## 24. Feature history

```mermaid
timeline
    title CinCin build history
    Phase 1 (wks 1-4) : Auth, JWT, social sign-in : AI label scan v1 : PWA shell
    Phase 2 (wks 5-9) : Game engine, pass the phone, guests : 3-pass guess judging, scoring : Offline play + sync, history
    Phase 3 (wks 10-13) : Socket.IO multi-device and remote : Cellar Clubs, seasons, awards
    Phase 4 (wks 14-17) : Palate Profile and Wrapped : Stripe Pro, Buy tab, Discovery : Notifications, cron jobs
    Priorities 1-6 (Mar 2026) : Forgot password, toasts : Palate charts, share cards : FCM/APNs/SendGrid : Offline hardening, Lighthouse work
    Dec 2026 : Sevalla move : Admin dashboard, self-declared age gate, consent gate : Account deletion grace + purge : Find a Game, solo training : Flavour wheel (P14), per-drink trees (P10), node-linked notes (P11) : Cellar tab replaces Buy tab
```

Retired: "double points" sponsorship (now a flat bonus), "Iron Stomach" (now Steady Palate), mandatory Onfido/Jumio checks at sign-up (now self-declared), the single shared taxonomy, the cyan brand (now espresso/merlot/gold/cream), the `getcincin.com` React landing page, and Vercel and Railway hosting. The Mystery Box subscription and global leaderboards were never built. Changelogs live in `cincin_frontend/documentation/` and `cincin_backend/documentation/`. There are none for Priorities 7–9, 12 or 13.

## 25. Glossary

| Term | Meaning |
|---|---|
| **Bottle** | A catalogue drink (wine, beer, spirits, sake, other) |
| **Tasting note** | One of a bottle's hidden flavours to find: a specific `note` plus a `genericNote` (its flavour group) |
| **Note range** | The only hint about how many notes there are: the real count ±2, never below 3 |
| **Reveal-proof** | Never exposes the notes before results (scan, wheel, game state) |
| **Host / player / guest** | Creator and controller / registered participant / name-only pass-the-phone participant |
| **Pass the Phone · Multi-Device · Remote · Solo** | Game types ([§7.1](#71-game-types)) |
| **Parallel / Competitive** | Everyone can find every note / a found note leaves play |
| **Claimed note** | A note already found, shown without who found it |
| **Specific / generic** | Exact note (descriptor) / its flavour group (cluster) |
| **Auto-skip** | A turn whose timer ran out: 0 points |
| **Opt out / lock in** | Stop guessing and keep your score |
| **Frozen** | A multi-device player who didn't reconnect within 2 minutes |
| **Flavour wheel / tree / node** | Per-drink taxonomy: Drink → Origin → Cluster → Descriptor |
| **Taste level** | Casual / Enthusiast / Expert: how many wheel nodes are offered |
| **Faults** | Off-flavours (cork taint, oxidised…), Enthusiast and above |
| **Cellar Club** | A private league with an admin, invite code and seasons |
| **Season** | A club competition period: fixed date, fixed length or rolling |
| **Tagging / approval** | Submitting a game to a club; the admin approves it before it counts |
| **Hand-over** | Admin passes to the longest-standing member |
| **Palate Profile / Wrapped** | Pro analytics after 3 games / the monthly share card |
| **The Cellar** | A player's personal bottle log (not Cellar Clubs) |
| **Featured seller** | The retailer link with the highest per-click bid |
| **Sponsored tasting / bonus** | A featured bottle in Discover / a flat +10 once per player per bottle |
| **Comped Pro** | Staff-granted free Pro |
| **Extra (bonus) scans** | Staff-granted scans that carry over |
| **Grace period / purge** | 30 days after deletion / the erasure of personal data |
| **Maintenance mode** | Staff flag that pauses the API for players |
| **ABAC** | Alcohol Beverages Advertising Code (Australia), which governs marketing copy |
