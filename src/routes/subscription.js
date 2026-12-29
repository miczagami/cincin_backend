const express = require("express");
const router = express.Router();
const subscriptionService = require("../services/subscriptionService");
const { requireAuth, requireAuthBeforeConsent, requireEmailVerified } = require("../middleware/auth");
const { validate } = require("../validators/auth");
const { checkoutRules } = require("../validators/phase4");
const config = require("../config");

// ═══════════════════════════════════════════════════════════════
//  SUBSCRIPTION ROUTES — Phase 4
//  Timeline ref: Weeks 14–16
//  Spec ref: Sections 8.1, 8.2
//
//  GET    /api/subscription/status      — Current subscription status
//  POST   /api/subscription/checkout    — Create Stripe checkout session
//  POST   /api/subscription/portal      — Create billing portal session
//  POST   /api/subscription/cancel      — Cancel subscription (at period end)
//  POST   /api/subscription/reactivate  — Reactivate canceling subscription
//  GET    /api/subscription/trial       — Check trial eligibility
//  POST   /api/subscription/webhook     — Stripe webhook handler (no auth)
//
//  Seeing, managing and cancelling a subscription stay open to a player behind on the documents
//  (requireAuthBeforeConsent): a player who won't accept new Terms must still be able to stop paying.
// ═══════════════════════════════════════════════════════════════

// GET /api/subscription/status
router.get("/status", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const status = await subscriptionService.getSubscriptionStatus(req.user.id);
    res.json(status);
  } catch (err) {
    next(err);
  }
});

// POST /api/subscription/checkout
// Requires email verification (Section 7.2)
router.post("/checkout", requireAuth, requireEmailVerified, checkoutRules, validate, async (req, res, next) => {
  try {
    // Return links come from APP_URL on the server; any the request sends are ignored
    const session = await subscriptionService.createCheckoutSession(req.user.id, { plan: req.body.plan, gaClientId: req.body.gaClientId });
    res.json(session);
  } catch (err) {
    next(err);
  }
});

// POST /api/subscription/portal
router.post("/portal", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const session = await subscriptionService.createBillingPortalSession(req.user.id);
    res.json(session);
  } catch (err) {
    next(err);
  }
});

// POST /api/subscription/cancel
router.post("/cancel", requireAuthBeforeConsent, async (req, res, next) => {
  try {
    const result = await subscriptionService.cancelSubscription(req.user.id);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/subscription/reactivate
router.post("/reactivate", requireAuth, async (req, res, next) => {
  try {
    const result = await subscriptionService.reactivateSubscription(req.user.id);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/subscription/trial
router.get("/trial", requireAuth, async (req, res, next) => {
  try {
    const eligibility = await subscriptionService.checkTrialEligibility(req.user.id);
    res.json(eligibility);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/subscription/webhook
 * Stripe webhook handler.
 * No auth middleware — Stripe signs the payload.
 * Uses raw body for signature verification.
 */
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];

    // Never act on an unsigned event — anyone could forge a subscription upgrade.
    // (Mock mode activates subscriptions directly and doesn't use this webhook.)
    if (!config.stripe.webhookSecret || !config.stripe.secretKey) {
      console.error("[Subscription] Webhook received but STRIPE_WEBHOOK_SECRET / STRIPE_SECRET_KEY not configured — rejected");
      return res.status(503).json({ error: "Webhook not configured" });
    }

    try {
      const Stripe = require("stripe");
      const stripe = new Stripe(config.stripe.secretKey);
      const event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        config.stripe.webhookSecret
      );

      await subscriptionService.handleWebhookEvent(event);
      res.json({ received: true });
    } catch (err) {
      console.error("[Subscription] Webhook signature verification failed:", err.message);
      res.status(400).json({ error: `Webhook Error: ${err.message}` });
    }
  }
);

module.exports = router;
