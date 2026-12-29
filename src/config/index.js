/**
 * CinCin — Application Configuration
 *
 * Phase 4 update: Added Stripe, email, push notification, and cron configuration.
 */

require("dotenv").config();

// Tokens signed with the dev fallback secret could be forged by anyone who has read this file
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}

// AI runs on Anthropic only. A leftover provider setting from an older environment fails
// here rather than silently changing which AI runs (or turning it off).
for (const name of ["AI_VISION_PROVIDER", "AI_LLM_PROVIDER"]) {
  const value = process.env[name];
  if (value && value !== "anthropic") {
    throw new Error(`${name}=${JSON.stringify(value)} is not supported: CinCin uses Anthropic only. Remove the variable or set it to "anthropic".`);
  }
}

// A typo here must never erase deleted accounts sooner than meant, so only whole days are read
const graceDaysSetting = process.env.ACCOUNT_DELETION_GRACE_DAYS;
if (graceDaysSetting !== undefined && !/^\d+$/.test(graceDaysSetting)) {
  throw new Error(`ACCOUNT_DELETION_GRACE_DAYS=${JSON.stringify(graceDaysSetting)} is not a whole number of days. Unset it for the default (30).`);
}

// Marketing email sent outside its suppression group would ignore the players who unsubscribed in
// SendGrid, so a group ID that can't be read stops the API rather than going unnoticed
const marketingGroupSetting = process.env.SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID || undefined;
if (marketingGroupSetting !== undefined && !/^\d+$/.test(marketingGroupSetting)) {
  throw new Error(`SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID=${JSON.stringify(marketingGroupSetting)} is not a SendGrid unsubscribe group ID. Unset it to send marketing email in no group.`);
}

module.exports = {
  env: process.env.NODE_ENV || "development",
  port: parseInt(process.env.PORT, 10) || 4000,
  // The app's public URL, used in emails, push links and Stripe returns. Local dev sets APP_URL (see .env.example).
  appUrl: process.env.APP_URL || "https://app.playcincin.com",
  // The API's own public URL, without /api: links that must reach the API itself, such as the
  // unsubscribe link in emails (#41). Local dev sets API_URL (see .env.example).
  apiUrl: process.env.API_URL || "https://api.playcincin.com",
  corsOrigin: process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
  : 'http://localhost:3000',

  // JWT
  jwt: {
    secret: process.env.JWT_SECRET || "dev-secret-change-me",
    expiresIn: process.env.JWT_EXPIRES_IN || "1h",
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || "7d",
  },
  // Legacy flat access (backward compat with Phase 1–3 code)
  jwtSecret: process.env.JWT_SECRET || "dev-secret-change-me",
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "1h",
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || "7d",

  // Request header holding the real client IP, set by the proxy in front of the API
  // (Sevalla/Cloudflare: cf-connecting-ip). Rate limits key on it. Only set it when every
  // request reaches the API through that proxy — otherwise clients can spoof it.
  clientIpHeader: process.env.CLIENT_IP_HEADER ? process.env.CLIENT_IP_HEADER.trim().toLowerCase() : null,

  // Request limits per 15 minutes (src/app.js)
  rateLimit: {
    // Each signed-in player's /api requests, wherever they come from; any other request per IP
    playerMax: parseInt(process.env.PLAYER_RATE_LIMIT_MAX, 10) || 600,
    // Every /api request from one IP, signed in or not: a loose backstop, so one client can't
    // flood the API by spreading its requests over many accounts
    ipMax: parseInt(process.env.IP_RATE_LIMIT_MAX, 10) || 2000,
    authMax: parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10) || 20,
  },

  // Social login — OAuth client IDs accepted as ID token audiences (comma-separated)
  social: {
    googleClientIds: (process.env.GOOGLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean),
    appleClientIds: (process.env.APPLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean),
  },

  // Database
  databaseUrl: process.env.DATABASE_URL,

  // Redis
  redisUrl: process.env.REDIS_URL || null,

  // AI (Anthropic only; see the provider check at the top). The key is read by
  // services/aiClient.js, which also accepts the AI_SERVICE_API_KEY alias.

  // Claude models per role (read by services/aiClient.js). Model IDs are config so a
  // retired model is an env change. `thinking: "off"` uses each model's own off switch.
  ai: {
    // "us" keeps inference in the US (1.1x price); unset = global routing
    inferenceGeo: process.env.AI_INFERENCE_GEO || null,
    roles: {
      vision: {
        model: process.env.AI_VISION_MODEL || "claude-sonnet-5-5",
        fallbackModel: process.env.AI_VISION_FALLBACK_MODEL || "claude-haiku-5-5",
        effort: "low",
        thinking: "off",
        maxTokens: 4096,
        timeoutMs: parseInt(process.env.AI_VISION_TIMEOUT_MS, 10) || 15000,
        maxRetries: 1,
      },
      guess: {
        model: process.env.AI_LLM_MODEL || "claude-haiku-5-5",
        fallbackModel: process.env.AI_LLM_FALLBACK_MODEL || "claude-sonnet-5-5",
        effort: "low",
        thinking: "off",
        maxTokens: 4096,
        // Players are waiting mid-round; the non-AI matcher is the last resort
        timeoutMs: parseInt(process.env.AI_GUESS_TIMEOUT_MS, 10) || 4000,
        maxRetries: 0,
      },
      synthesis: {
        model: process.env.AI_SYNTHESIS_MODEL || "claude-sonnet-5-5",
        fallbackModel: process.env.AI_SYNTHESIS_FALLBACK_MODEL || "claude-haiku-5-5",
        effort: "medium",
        thinking: "adaptive",
        maxTokens: 8192,
        timeoutMs: parseInt(process.env.AI_SYNTHESIS_TIMEOUT_MS, 10) || 60000,
        maxRetries: 2,
      },
      // Finding a bottle the catalogue doesn't have yet, by searching the web (scanService).
      // A player waits on it, so it's bounded, and it runs once per new bottle: the result is saved.
      lookup: {
        model: process.env.AI_LOOKUP_MODEL || "claude-sonnet-5-5",
        fallbackModel: process.env.AI_LOOKUP_FALLBACK_MODEL || "claude-haiku-5-5",
        effort: "low",
        thinking: "off",
        maxTokens: 4096,
        timeoutMs: parseInt(process.env.AI_LOOKUP_TIMEOUT_MS, 10) || 40000,
        maxRetries: 0,
      },
    },
  },

  // Age Verification (read directly by services/ageVerifyService.js)
  ageVerifyProvider: process.env.AGE_VERIFY_PROVIDER || "onfido",
  ageVerifyApiKey: process.env.AGE_VERIFY_API_KEY,
  ageVerifyWebhookSecret: process.env.AGE_VERIFY_WEBHOOK_SECRET,

  // Consent records (backend#40). The current version of each document or wording a player agrees
  // to; bumping the Terms or Privacy Policy version asks every player to accept it again. The
  // matching documents must stay published at these versions. The defaults are placeholders until
  // legal review settles the wording (frontend#19).
  consent: {
    versions: {
      terms: process.env.TERMS_VERSION || "terms-draft",
      privacy_policy: process.env.PRIVACY_POLICY_VERSION || "privacy-draft",
      marketing_email: process.env.MARKETING_EMAIL_CONSENT_VERSION || "marketing-email-draft",
      marketing_push: process.env.MARKETING_PUSH_CONSENT_VERSION || "marketing-push-draft",
      biometric_id_check: process.env.BIOMETRIC_CONSENT_VERSION || "biometric-draft",
    },
    // Off until the app can show the acceptance step (frontend#73): while off, a sign-up that sends
    // no consents is still let in, and a signed-in player behind on the documents is not stopped
    // with 409 consent_required. Turning it on before the app ships the step locks every player out.
    required: process.env.CONSENT_REQUIRED === "true",
  },

  // Free tier limits (Section 8.1)
  freeTier: {
    maxScansPerMonth: 5,
    monthlyScans: 5, // read by scanService / helpers
    maxCellarClubs: 1,
    roundTimerSecs: 60, // free users get the default guess timer
  },

  // Scan settings
  scan: {
    noteCountRange: 2,
    noteCountFloor: 3,
    highConfidence: 0.8,
    mediumConfidence: 0.5,
    // A label read at least this surely is looked up on the web when the catalogue lacks it
    lookupMinConfidence: 0.3,
    // With no web result, a label read at least this surely is saved as Claude read it
    saveFromLabelMinConfidence: 0.6,
    // Products one web lookup from the search screen offers
    lookupResults: 5,
  },

  // File storage: Sevalla object storage (Cloudflare R2 underneath), through its S3 API. Scan photos are kept in a private bucket and
  // shown with short-lived signed links. Off (photos not kept) until all of these are set.
  storage: {
    endpoint: process.env.STORAGE_ENDPOINT || null, // the bucket's endpoint, https://<account>.r2.cloudflarestorage.com
    region: process.env.STORAGE_REGION || "auto",
    accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || null,
    secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY || null,
    scansBucket: process.env.STORAGE_SCANS_BUCKET || null,
    // How long a link to a scan photo works
    photoLinkSecs: 15 * 60,
    // The delete-old-scan-photos job deletes a scan photo this many days after it was taken
    photoKeepDays: 90,
  },

  // Game settings
  game: {
    lobbyTimeoutMs: 10 * 60 * 1000, // 10 minutes
    lobbyTimeoutMinutes: 10,
    gameCodeLength: 6, // join validator requires exactly 6 chars
    maxGuestPlayers: 20,
    offlineSyncMaxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    defaultTimerSecs: 60,
    defaultMaxRounds: 20,
    // What a host may set up (frontend#34, J1): a game is a few tasting guesses, not a drinking game
    maxRounds: 20,
    minTimerSecs: 45,
    maxTimerSecs: 300,
    // A flat bonus, once per player per sponsored bottle, on their first completed game with it.
    // Never a multiplier or a time-limited offer (frontend#34, J2).
    sponsoredBonusPoints: 10,
  },

  // Phase 2: AI Guess Evaluation (model and timeout: ai.roles.guess)
  aiGuessEval: {
    minConfidence: 0.7,
  },

  // Phase 3: WebSocket configuration
  websocket: {
    reconnectWindowMs: 2 * 60 * 1000,
    pingInterval: 10000,
    pingTimeout: 5000,
    roundRevealDelayMs: 3000,
  },

  // Phase 3: Cellar Club settings
  cellarClub: {
    maxMemberCapDefault: 1000,
    seasonAutoEndCronInterval: "0 * * * *",
  },

  // ═══════════════════════════════════════════
  //  PHASE 4: Stripe Subscription (Section 8.2)
  // ═══════════════════════════════════════════
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || null,
    monthlyPriceId: process.env.STRIPE_MONTHLY_PRICE_ID || null,
    annualPriceId: process.env.STRIPE_ANNUAL_PRICE_ID || null,
    // AUD $12.99/month, annual option (discounted ~20%)
    monthlyPriceAud: 12.99,
    annualPriceAud: 9.99, // per month, billed annually ($119.88/year)
  },

  // Google Analytics, for the payments Stripe takes with the app closed (analyticsService).
  // Without the API secret nothing is sent. The measurement ID is public: the app and site send to it.
  analytics: {
    measurementId: process.env.GA_MEASUREMENT_ID || "G-1CKXF0V9GF",
    apiSecret: process.env.GA_API_SECRET || null,
  },

  // ═══════════════════════════════════════════
  //  PHASE 4: Email Service (Sections 10.1, 10.4)
  // ═══════════════════════════════════════════
  email: {
    sendgridApiKey: process.env.SENDGRID_API_KEY || null,
    fromAddress: process.env.EMAIL_FROM_ADDRESS || "noreply@playcincin.com",
    fromName: process.env.EMAIL_FROM_NAME || "CinCin",
    // Without SendGrid, an account email is logged in its place, and its link carries a token that
    // signs the player in or resets their password: printed only where NODE_ENV says development,
    // never because NODE_ENV is unset (env defaults to development)
    logsAccountLinks: process.env.NODE_ENV === "development",
    // The SendGrid unsubscribe group marketing email goes out in (#41), so a player who unsubscribes
    // through SendGrid gets no more. Created in SendGrid's dashboard; unset: no group.
    marketingUnsubscribeGroupId: marketingGroupSetting === undefined ? null : Number(marketingGroupSetting),
  },

  // ═══════════════════════════════════════════
  //  PHASE 4: Push Notifications (Section 10.1)
  // ═══════════════════════════════════════════
  push: {
    fcmServiceAccount: process.env.FIREBASE_SERVICE_ACCOUNT || null,
    apnsKeyPath: process.env.APNS_KEY_PATH || null,
    apnsKeyId: process.env.APNS_KEY_ID || null,
    apnsTeamId: process.env.APNS_TEAM_ID || null,
    apnsBundleId: process.env.APNS_BUNDLE_ID || "com.playcincin.app",
  },

  // ═══════════════════════════════════════════
  //  PHASE 4: Cron / Scheduled Jobs
  // ═══════════════════════════════════════════
  cron: {
    enabled: process.env.CRON_ENABLED !== "false", // default enabled
  },

  // A deleted account's personal data is erased by the daily purge job this many days after the
  // player deletes it (#39)
  accountDeletion: {
    graceDays: graceDaysSetting === undefined ? 30 : Number(graceDaysSetting),
  },
};
