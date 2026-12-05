# CinCin Backend API

AI-powered tasting game — Phase 1 Foundation complete.

## Stack

- **Runtime:** Node.js + Express
- **Database:** PostgreSQL + Prisma ORM
- **Cache:** Redis (optional, graceful fallback)
- **Auth:** JWT (access + refresh tokens), bcrypt, Onfido/Jumio age verification
- **AI:** Anthropic Claude for label vision, tasting note synthesis and guess evaluation
- **Validation:** express-validator
- **Security:** helmet, cors, express-rate-limit
- **CI/CD:** GitHub Actions (lint → test → migrate → deploy)

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Set up environment
cp .env.example .env
# Edit .env — at minimum set DATABASE_URL, JWT_SECRET, and ANTHROPIC_API_KEY

# 3. Set up database
npx prisma generate
npx prisma migrate dev --name init

# 4. Seed sample data (5 AU bottles + full flavour taxonomy)
npm run db:seed

# 5. Start development server
npm run dev
```

The API will be running at `http://localhost:3000`.

For age verification in development, set `AGE_VERIFY_PROVIDER=mock` in `.env`.

## API Endpoints

### Auth
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/auth/signup` | Register (email + password) |
| POST | `/api/auth/login` | Login |
| POST | `/api/auth/social` | Social login (Google/Apple); a new Apple identity without `consents` gets `{ needsConsent, signupToken }` |
| POST | `/api/auth/social/complete` | Finish an Apple sign-up: `{ signupToken, consents[] }` (token single-use, 10 minutes) |
| POST | `/api/auth/refresh` | Refresh access token |
| POST | `/api/auth/password-reset/request` | Request password reset |
| POST | `/api/auth/password-reset` | Reset password |
| POST | `/api/auth/logout` | Logout |

### Age Verification
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/auth/age-verify/declare` | The player declares their date of birth (docs/adr/0001-self-declared-age-gate.md) |
| POST | `/api/auth/age-verify/initiate` | Start an ID check: only for a player who must prove their age |
| POST | `/api/auth/age-verify/webhook` | Provider callback (Onfido/Jumio) |
| GET | `/api/auth/age-verify/status` | Check verification status |
| POST | `/api/auth/age-verify/manual` | Dev-only manual verify |

### Bottle Scanning & AI Pipeline
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/scan/label` | Camera label scan (vision AI); keeps the photo when storage is set up, and returns `photoUrl` |
| POST | `/api/scan/barcode` | Barcode scan |
| GET | `/api/scan/search?q=` | Manual text search + autocomplete |
| POST | `/api/scan/lookup` | Search the web for bottles the catalogue lacks, and save them (counts as a scan) |
| POST | `/api/scan/confirm/:bottleId` | Confirm bottle selection |
| POST | `/api/scan/source-notes/:bottleId` | Trigger tasting note sourcing |
| GET | `/api/scan/taxonomy` | Get flavour taxonomy tree |
| GET | `/api/scan/taxonomy/search?q=` | Search flavours (autocomplete) |

### Users
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/users/me` | Get profile |
| PATCH | `/api/users/me` | Update profile |
| PATCH | `/api/users/me/notifications` | Update notification prefs |
| GET | `/api/users/me/export` | Export all data (GDPR) |
| POST | `/api/users/me/anonymise` | Anonymise data |
| DELETE | `/api/users/me` | Delete account |

### Games
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/games` | Create game |
| POST | `/api/games/join` | Join via game code |
| POST | `/api/games/:id/start` | Start game (host) |
| POST | `/api/games/:id/guess` | Submit guess |
| POST | `/api/games/:id/opt-out` | Opt out |
| POST | `/api/games/:id/advance` | Next round (host) |
| POST | `/api/games/:id/end` | End game (host) |
| GET | `/api/games/:id/results` | Get results |

### Health
| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Readiness check: runs a database query (503 when it fails); includes Redis status |
| GET | `/health/live` | Liveness check: no database call |

## Project Structure

```
cincin-backend/
├── .github/workflows/
│   └── ci.yml                # CI/CD pipeline
├── prisma/
│   ├── schema.prisma         # Database schema (15 models)
│   └── seed.js               # Sample data seeder
├── src/
│   ├── config/
│   │   ├── index.js          # App configuration
│   │   ├── database.js       # Prisma client singleton
│   │   └── redis.js          # Redis client + cache helpers
│   ├── middleware/
│   │   ├── auth.js           # JWT auth, role & tier checks
│   │   └── errorHandler.js
│   ├── routes/
│   │   ├── auth.js           # Auth endpoints
│   │   ├── ageVerify.js      # Age verification endpoints
│   │   ├── scan.js           # Scanning & AI pipeline endpoints
│   │   ├── users.js          # User profile endpoints
│   │   └── games.js          # Game lifecycle endpoints
│   ├── services/
│   │   ├── authService.js    # Sign up, login, tokens
│   │   ├── ageVerifyService.js # Onfido/Jumio integration
│   │   ├── scanService.js    # Vision AI, note sourcing, taxonomy
│   │   ├── userService.js    # Profile, privacy controls
│   │   └── gameService.js    # Game creation, gameplay, scoring
│   ├── validators/
│   │   ├── auth.js
│   │   └── game.js
│   ├── utils/
│   │   └── helpers.js        # Scoring calc, game codes, etc.
│   ├── app.js                # Express app setup
│   └── server.js             # Entry point
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

## Phase 1 Foundation — Coverage

### Architecture & Infra (Weeks 1–2) ✅
- Database schema: 15 models across all 9 domains
- API scaffolding: Express routes, services, validators, middleware
- Environment config: `.env.example` with all required variables
- Redis config: session caching, cache helpers, graceful fallback
- CI/CD: GitHub Actions pipeline (lint → test → migrate → deploy)

### Auth & Age Verification (Weeks 2–3) ✅
- Email/password signup + login with bcrypt
- Google/Apple social login flow
- JWT access + refresh tokens with session management
- Password reset flow
- Age verification SDK integration (Onfido + Jumio providers)
- Modular provider pattern — swap providers without touching routes
- Mock provider for development/testing
- Webhook callback processing (pass/fail + DOB only, no ID images stored)
- Region-dependent age requirements (AU/NZ 18+, US 21+)

### AI Pipeline v1 (Weeks 1–4) ✅
- Label vision with Anthropic Claude
- Label recognition → bottle identification with confidence scoring
- Confidence states: HIGH (≥80%), MEDIUM (50–79%), LOW (<50%), NONE
- Bottle matching engine (exact match, fuzzy match, scoring, alternatives)
- Barcode scan with database lookup
- Manual text search with autocomplete
- Tasting note sourcing engine (producer > critic > AI-synthesised priority)
- LLM-powered note synthesis for bottles with thin coverage
- Note deduplication with highest-tier retention
- Flavour taxonomy data model (curated tree, 8 top-level categories)
- Taxonomy search for guess autocomplete
- Scan confirmation screen data (reveal-proof — notes never exposed)
- Free-tier scan limit enforcement (5/month) with monthly reset
- Seed data: 5 AU bottles, 35+ tasting notes, full taxonomy tree

## Scan photos

A label scan's photo is kept, so the player and CinCin admin staff can check what a scan found
against what was photographed (`src/services/storageService.js`):

- **Where:** a private Cloudflare R2 bucket (`STORAGE_SCANS_BUCKET`, e.g. `cincin-scans`), at
  `scans/<userId>/<scanId>.jpg`. The scan's `rawImageUrl` column holds that key (not a URL).
- **Who sees them:** the player, on their Buy tab (`labelPhotoUrl`, from their latest scan of each
  bottle); admin staff, on the player's page in the admin dashboard (`recentScans[].photoUrl`;
  support staff see only whether a scan has one). Always through a signed link that works for 15
  minutes; the bucket itself is never public.
- **How long:** the bucket's lifecycle rule deletes each photo 90 days after it was taken
  (`config.storage.photoKeepDays` must match it: no links are made to older photos). Deleting an
  account deletes its photos when the account is purged.
- **Off** until all of `STORAGE_ENDPOINT`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` and
  `STORAGE_SCANS_BUCKET` are set. A photo that can't be kept never fails the scan.

Set it up once, in Cloudflare:

1. **R2 → Overview:** enable R2 on the account (once).
2. **Create bucket** `cincin-scans`: location automatic, Standard storage, no public access, no
   custom domain.
3. **cincin-scans → Settings → Object lifecycle rules → Add rule:** all objects, delete 90 days
   after upload. (Or `npx wrangler r2 bucket lifecycle add cincin-scans scan-photos --expire-days 90`.)
4. **R2 → Manage API tokens → Create API token:** permission *Object Read & Write*, applied to
   `cincin-scans` only. Copy the Access Key ID and Secret Access Key.
5. On Sevalla, set the `STORAGE_*` variables on the API application (endpoint
   `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`) and redeploy.

### Bottle pictures

Bottles found by a web lookup get a public picture of the bottle as `imageUrl`
(`src/services/bottleImageService.js`): the photo the lookup saw, if it really is an image, or else
the picture the product's page declares (`og:image`). CinCin links to it where it's published and
doesn't copy it. The URLs come from the web, so they are fetched only over https to public
addresses (`src/utils/publicFetch.js`).

## Next Phases

- [ ] **Phase 2 (Weeks 5–9):** Pass-the-phone gameplay UI, results screen, offline game support
- [ ] **Phase 3 (Weeks 10–13):** WebSocket multiplayer, Cellar Club routes, seasons, game approval
- [ ] **Phase 4 (Weeks 14–17):** Palate Profile, Stripe subscriptions, Buy tab, notifications
- [ ] **Phase 5 (Weeks 18–20):** PWA optimisation, offline hardening, QA, beta, launch
