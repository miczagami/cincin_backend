const prisma = require("../config/database");
const config = require("../config");
const { AppError } = require("../utils/helpers");
const { appLink } = require("./appLinks");
const analytics = require("./analyticsService");

// ═══════════════════════════════════════════════════════════════
//  SUBSCRIPTION SERVICE — Phase 4 (Stripe Integration)
//  Timeline ref: Weeks 14–16
//  Spec ref: Sections 8.1, 8.2
//
//  Handles:
//    - Stripe checkout session creation (monthly + annual plans)
//    - Webhook processing for subscription lifecycle events
//    - 7-day trial trigger (after first game, once per account)
//    - Upgrade, downgrade, cancel flows
//    - Free tier enforcement + Pro feature gating
//    - Email verification gate for paid features (Section 7.2)
// ═══════════════════════════════════════════════════════════════

/**
 * Get Stripe SDK instance (lazy-loaded).
 * Returns null if STRIPE_SECRET_KEY is not configured.
 */
function getStripe() {
  if (!config.stripe.secretKey) {
    // Mock mode grants Pro without payment, so it must never run in production
    if (config.env === "production") {
      throw new AppError("Payments are not configured", 503);
    }
    console.warn("[Subscription] STRIPE_SECRET_KEY not set — running in mock mode");
    return null;
  }
  const Stripe = require("stripe");
  return new Stripe(config.stripe.secretKey, { apiVersion: "2024-12-18.acacia" });
}

/**
 * Get subscription status for a user.
 */
async function getSubscriptionStatus(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionTier: true,
      subscriptionId: true,
      subscriptionStatus: true,
      subscriptionPlan: true,
      subscriptionCurrentPeriodEnd: true,
      trialUsed: true,
      trialStartedAt: true,
      trialEndsAt: true,
      trialEligible: true,
      emailVerified: true,
      compProUntil: true,
    },
  });

  if (!user) throw new AppError("User not found", 404);

  // Pro staff gave without payment, with no paid subscription beside it: "comped", until it runs out
  const comped = hasLiveComp(user) && !hasLiveStripeSubscription(user);

  return {
    tier: user.subscriptionTier,
    status: comped ? "comped" : user.subscriptionStatus || "none",
    plan: comped ? null : user.subscriptionPlan,
    currentPeriodEnd: comped ? user.compProUntil : user.subscriptionCurrentPeriodEnd,
    trialUsed: user.trialUsed,
    trialEligible: user.trialEligible,
    trialEndsAt: user.trialEndsAt,
    isActive: user.subscriptionTier === "PRO",
    emailVerified: user.emailVerified,
  };
}

/**
 * Create a Stripe Checkout session for subscribing.
 * Requires email verification (Section 7.2).
 *
 * @param {string} userId
 * @param {object} options - { plan: 'monthly' | 'annual', gaClientId: the browser's Google Analytics client ID, if any }
 */
// Stripe's return links are built here from APP_URL, never taken from the request, so nobody can
// have Stripe send a paying player to another site.
async function createCheckoutSession(userId, { plan = "monthly", gaClientId }) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      emailVerified: true,
      stripeCustomerId: true,
      subscriptionTier: true,
      trialEligible: true,
    },
  });

  if (!user) throw new AppError("User not found", 404);

  // Email verification gate (Section 7.2)
  if (!user.emailVerified) {
    throw new AppError(
      "Email verification required before subscribing. Please verify your email first.",
      403
    );
  }

  if (user.subscriptionTier === "PRO") {
    throw new AppError("Already subscribed to Pro.", 409);
  }

  const stripe = getStripe();

  // Mock mode for development
  if (!stripe) {
    return createMockCheckoutSession(userId, plan);
  }

  // Get or create Stripe customer
  let customerId = user.stripeCustomerId;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email,
      metadata: { userId: user.id },
    });
    customerId = customer.id;
    await prisma.user.update({
      where: { id: userId },
      data: { stripeCustomerId: customerId },
    });
  }

  // Select price ID based on plan
  const priceId =
    plan === "annual"
      ? config.stripe.annualPriceId
      : config.stripe.monthlyPriceId;

  if (!priceId) {
    throw new AppError("Stripe price not configured for this plan.", 500);
  }

  // Build checkout session params
  const sessionParams = {
    customer: customerId,
    mode: "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: appLink("subscriptionSuccess"),
    cancel_url: appLink("subscriptionCancel"),
    metadata: { userId: user.id, plan },
    // gaClientId: whose later payments to tell Google Analytics about (handleInvoicePaid)
    subscription_data: { metadata: { userId: user.id, ...(gaClientId && { gaClientId }) } },
  };

  // Apply trial if eligible (Section 8.2: 7-day trial after first game)
  if (user.trialEligible) {
    sessionParams.subscription_data.trial_period_days = 7;
  }

  const session = await stripe.checkout.sessions.create(sessionParams);

  return {
    sessionId: session.id,
    url: session.url,
    plan,
    trialApplied: user.trialEligible,
  };
}

/**
 * Create Stripe billing portal session for managing subscription.
 */
async function createBillingPortalSession(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { stripeCustomerId: true },
  });

  // Mock checkout records no Stripe customer, so mock mode answers before the customer check
  const stripe = getStripe();
  if (!stripe) {
    return { url: appLink("settings") }; // where the real portal returns the player
  }

  if (!user?.stripeCustomerId) {
    throw new AppError("No active subscription to manage.", 400);
  }

  const session = await stripe.billingPortal.sessions.create({
    customer: user.stripeCustomerId,
    return_url: appLink("settings"),
  });

  return { url: session.url };
}

/**
 * Cancel subscription (takes effect at period end, Section 8.2).
 */
async function cancelSubscription(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { subscriptionId: true, stripeCustomerId: true },
  });

  if (!user?.subscriptionId) {
    throw new AppError("No active subscription to cancel.", 400);
  }

  const stripe = getStripe();
  if (!stripe) {
    return cancelMockSubscription(userId);
  }

  // Cancel at period end (not immediately)
  await stripe.subscriptions.update(user.subscriptionId, {
    cancel_at_period_end: true,
  });

  await prisma.user.update({
    where: { id: userId },
    data: { subscriptionStatus: "canceling" },
  });

  return { message: "Subscription will cancel at the end of the current billing period." };
}

/**
 * End a player's subscription at once, for an account being deleted (#38). Unlike
 * cancelSubscription it doesn't wait for the period end: the account is gone, so there is nothing
 * left to use, and a deleted player must never be billed again.
 */
async function cancelSubscriptionNow(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { subscriptionId: true, subscriptionStatus: true },
  });
  if (!user?.subscriptionId || user.subscriptionStatus === "canceled") return;

  // Mock mode's stand-in subscription lives only here: it ends as cancelling one does, but without
  // the downgrade, as with Stripe (handleSubscriptionDeleted): a deleted account is no Free player
  const stripe = getStripe();
  if (!stripe) {
    await endMockSubscription(userId);
    return;
  }
  await cancelInStripe(stripe, user.subscriptionId);

  // Recorded at once, apart from the deletion: if the deletion then fails, the player's retry
  // finds it canceled and doesn't ask Stripe to cancel it a second time
  await prisma.user.update({
    where: { id: userId },
    data: { subscriptionStatus: "canceled" },
  });
}

/**
 * Cancel a subscription in Stripe at once. One Stripe has already ended counts as canceled: our
 * record of its status can lag behind Stripe's, and a player must never be stuck unable to delete
 * their account because the subscription it would cancel is already gone.
 */
async function cancelInStripe(stripe, subscriptionId) {
  try {
    await stripe.subscriptions.cancel(subscriptionId);
  } catch (err) {
    if (err.code === "resource_missing") return;
    // Stripe refuses to cancel one that has already ended. Its wording isn't an API, so ask
    // Stripe for the subscription's status rather than read the message.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.status !== "canceled") throw err;
  }
}

/**
 * Delete a deleted account's Stripe customer (#39), so Stripe holds no more of the player than the
 * invoices and payments it keeps for tax. Stripe also cancels any subscription the customer still has.
 */
async function deleteStripeCustomer(customerId) {
  const stripe = getStripe();
  try {
    await stripe.customers.del(customerId);
  } catch (err) {
    // Already gone (deleted by hand in Stripe's dashboard): what was asked for is done
    if (err.code !== "resource_missing") throw err;
  }
}

/**
 * Reactivate a subscription that was set to cancel at period end.
 */
async function reactivateSubscription(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { subscriptionId: true },
  });

  if (!user?.subscriptionId) {
    throw new AppError("No subscription to reactivate.", 400);
  }

  const stripe = getStripe();
  if (!stripe) {
    await prisma.user.update({
      where: { id: userId },
      data: { subscriptionStatus: "active" },
    });
    return { message: "Subscription reactivated." };
  }

  await stripe.subscriptions.update(user.subscriptionId, {
    cancel_at_period_end: false,
  });

  await prisma.user.update({
    where: { id: userId },
    data: { subscriptionStatus: "active" },
  });

  return { message: "Subscription reactivated." };
}

// ═══════════════════════════════════════════
//  STRIPE WEBHOOK HANDLERS
// ═══════════════════════════════════════════

/**
 * Process a Stripe webhook event.
 * Called from the webhook route after signature verification.
 */
async function handleWebhookEvent(event) {
  switch (event.type) {
    case "checkout.session.completed":
      return handleCheckoutCompleted(event.data.object);
    case "customer.subscription.created":
      return handleSubscriptionCreated(event.data.object, event.id);
    case "customer.subscription.updated":
      return handleSubscriptionUpdated(event.data.object, event.id);
    case "customer.subscription.deleted":
      return handleSubscriptionDeleted(event.data.object);
    case "invoice.paid":
      return handleInvoicePaid(event.data.object);
    case "invoice.payment_failed":
      return handlePaymentFailed(event.data.object);
    default:
      console.log(`[Subscription] Unhandled webhook event: ${event.type}`);
  }
}

async function handleCheckoutCompleted(session) {
  const userId = session.metadata?.userId;
  if (!userId) return;
  if (await endedForDeletedAccount(userId, session.subscription)) return;

  await prisma.user.update({
    where: { id: userId },
    data: {
      subscriptionId: session.subscription,
      subscriptionPlan: session.metadata.plan || "monthly",
    },
  });
}

/**
 * A Checkout session stays open for a day, so a player can pay after deleting their account. A
 * deleted player must never be billed (#38): the subscription that payment started is canceled at
 * once, and not taken up. Resolves to whether it was.
 */
async function endedForDeletedAccount(userId, subscriptionId) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
  if (!user?.deletedAt) return false;
  await cancelInStripe(getStripe(), subscriptionId);
  console.log(`[Subscription] Canceled subscription ${subscriptionId} started after user ${userId} deleted their account`);
  return true;
}

/**
 * When the subscription's current period ends, as the field to write: `{}` when the event doesn't
 * say, so the stored end is left as it was rather than overwritten with an Invalid Date.
 *
 * A webhook endpoint sends events in the API version it was created with in the Stripe Dashboard,
 * whatever version getStripe() pins. Up to 2024-12-18.acacia the period end is on the
 * subscription; from 2025-03-31.basil it is on each subscription item instead. With several items,
 * the subscription runs until the latest of them ends.
 */
function currentPeriodEndUpdate(subscription, eventId) {
  const ends = subscription.current_period_end != null
    ? [subscription.current_period_end]
    : (subscription.items?.data ?? []).map((item) => item.current_period_end);
  const latest = Math.max(...ends.filter(Number.isFinite));
  if (Number.isFinite(latest)) return { subscriptionCurrentPeriodEnd: new Date(latest * 1000) };
  console.warn(`[Subscription] Webhook event ${eventId} has no current_period_end on subscription ${subscription.id} or its items; period end left unchanged`);
  return {};
}

async function handleSubscriptionCreated(subscription, eventId) {
  const userId = subscription.metadata?.userId;
  if (!userId) {
    // Look up by Stripe customer ID
    const user = await prisma.user.findFirst({
      where: { stripeCustomerId: subscription.customer },
    });
    if (!user) return;
    return activateSubscription(user.id, subscription, eventId);
  }
  return activateSubscription(userId, subscription, eventId);
}

async function handleSubscriptionUpdated(subscription, eventId) {
  const user = await prisma.user.findFirst({
    where: { stripeCustomerId: subscription.customer },
  });
  if (!user) return;

  const status = subscription.status; // active, trialing, past_due, canceled

  await prisma.user.update({
    where: { id: user.id },
    data: {
      // Comped Pro (from staff) outlasts a paid subscription that lapses
      subscriptionTier: ["active", "trialing"].includes(status) || hasLiveComp(user) ? "PRO" : "FREE",
      subscriptionStatus: status,
      ...currentPeriodEndUpdate(subscription, eventId),
    },
  });
}

async function handleSubscriptionDeleted(subscription) {
  const user = await prisma.user.findFirst({
    where: { stripeCustomerId: subscription.customer },
  });
  if (!user) return;

  // Comped Pro (from staff) outlasts the paid subscription: the player stays Pro, and in their
  // clubs, until the comp runs out (expireCompedPro)
  const comped = hasLiveComp(user);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      subscriptionTier: comped ? "PRO" : "FREE",
      subscriptionStatus: "canceled",
      subscriptionId: null,
    },
  });
  if (comped) return;

  // A deleted account's subscription ends because the player deleted it (#38), not as a downgrade:
  // the player left their clubs on deleting it, and is owed no notice
  if (user.deletedAt) return;

  // Handle club membership reduction (Section 8.2: downgrade to 1 club)
  await handleDowngradeClubMemberships(user.id);
}

/**
 * Stripe charged a subscription: tell Google Analytics of a trial that became a paid subscription, or
 * a renewal. Analytics only, so nothing here may fail the webhook, which Stripe would then resend.
 */
async function handleInvoicePaid(invoice) {
  const subscriptionId = analytics.subscriptionIdOf(invoice);
  if (!config.analytics.apiSecret || !subscriptionId || invoice.billing_reason !== "subscription_cycle") return;
  try {
    // Read from Stripe, which answers in the version getStripe() pins, whatever the webhook's is
    const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
    await analytics.sendEvents(subscription.metadata?.gaClientId, analytics.paidInvoiceEvents(invoice, subscription));
  } catch (err) {
    console.warn(`[Subscription] Paid invoice not counted in analytics: ${err.message}`);
  }
}

async function handlePaymentFailed(invoice) {
  const user = await prisma.user.findFirst({
    where: { stripeCustomerId: invoice.customer },
  });
  if (!user) return;

  await prisma.user.update({
    where: { id: user.id },
    data: { subscriptionStatus: "past_due" },
  });

  // Notify user about payment failure
  const notificationService = require("./notificationService");
  await notificationService.createNotification(user.id, {
    type: "payment_failed",
    title: "Payment failed",
    body: "Your Pro subscription payment failed. Please update your payment method to keep your Pro features.",
    data: { action: "update_payment" },
  });
}

/**
 * Activate a subscription for a user.
 */
async function activateSubscription(userId, subscription, eventId) {
  if (await endedForDeletedAccount(userId, subscription.id)) return;
  const isTrial = subscription.status === "trialing";

  await prisma.user.update({
    where: { id: userId },
    data: {
      subscriptionTier: "PRO",
      subscriptionId: subscription.id,
      subscriptionStatus: subscription.status,
      ...currentPeriodEndUpdate(subscription, eventId),
      ...(isTrial
        ? {
            trialUsed: true,
            trialEligible: false,
            trialStartedAt: new Date(subscription.trial_start * 1000),
            trialEndsAt: new Date(subscription.trial_end * 1000),
          }
        : {}),
    },
  });
}

/**
 * When downgrading from Pro to Free, reduce club memberships to the Free limit (1 unless staff
 * change it). User is notified and must choose which club to keep (handled client-side).
 * For now, we keep the oldest memberships and leave the rest. A club they run among the rest passes
 * to its longest-standing member, or is archived with nobody left to run it, as when its admin
 * deletes their account (#59).
 */
async function handleDowngradeClubMemberships(userId) {
  const { getSetting } = require("./settingsService");
  const maxClubs = getSetting("freeMaxCellarClubs");
  const memberships = await prisma.cellarMember.findMany({
    where: { userId, leftAt: null },
    orderBy: { joinedAt: "asc" },
  });

  if (memberships.length <= maxClubs) return;

  // Keep the oldest memberships, leave the others
  const { leaveOverPlanLimit } = require("./cellarClubService");
  const toLeave = memberships.slice(maxClubs);
  let ran = 0;
  for (const m of toLeave) {
    if (await leaveOverPlanLimit(m.clubId, userId)) ran += 1;
  }
  const passedOn = ran === 0 ? ""
    : ran === 1 ? " The club you ran has passed to its longest-standing member, or been archived if no one else was in it."
    : " The clubs you ran have passed to their longest-standing members, or been archived where no one else was in them.";

  // Notify user
  const notificationService = require("./notificationService");
  await notificationService.createNotification(userId, {
    type: "club_membership_reduced",
    title: "Club memberships updated",
    body: `Your free account is limited to ${maxClubs} Cellar Club${maxClubs === 1 ? "" : "s"}. You've been removed from ${toLeave.length} club(s).${passedOn} Upgrade to Pro for unlimited clubs.`,
    data: { clubsRemoved: toLeave.length },
  });
}

// ═══════════════════════════════════════════
//  COMPED PRO (admin dashboard)
// ═══════════════════════════════════════════

const LIVE_STRIPE_STATUSES = ["active", "trialing", "canceling"];

/** Whether staff's comped Pro is still running for `user` (its compProUntil). */
function hasLiveComp(user, now = new Date()) {
  return Boolean(user.compProUntil && user.compProUntil > now);
}

/** Whether `user` has a paid subscription that keeps them Pro (subscriptionId, subscriptionStatus). */
function hasLiveStripeSubscription(user) {
  return Boolean(user.subscriptionId && LIVE_STRIPE_STATUSES.includes(user.subscriptionStatus));
}

/**
 * Give `userId` Pro without payment for `days` more days: from when their comp runs out, if one is
 * running, else from now. Refused (409) for a player with a paid subscription, whom Stripe credits
 * instead, and for a deleted account. Resolves to the new end, { compProUntil }.
 */
async function compPro(userId, days) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { compProUntil: true, subscriptionId: true, subscriptionStatus: true, deletedAt: true },
  });
  if (!user) throw new AppError("User not found", 404);
  if (user.deletedAt) throw new AppError("This account is deleted. Restore it first.", 409);
  if (hasLiveStripeSubscription(user)) {
    throw new AppError("This player has a paid subscription. Give them credit in Stripe instead.", 409);
  }

  const now = new Date();
  const from = hasLiveComp(user, now) ? user.compProUntil : now;
  const compProUntil = new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
  // Only if the comp is still as read, so two staff comping at once can't lose one's days
  const { count } = await prisma.user.updateMany({
    where: { id: userId, compProUntil: user.compProUntil },
    data: { compProUntil, subscriptionTier: "PRO" },
  });
  if (count === 0) throw new AppError("This player's Pro changed meanwhile. Look again and retry.", 409);
  return { compProUntil };
}

/**
 * End `userId`'s comped Pro now. Without a paid subscription they go back to Free, leaving clubs
 * past the Free limit as any downgrade does. Resolves to { tier }.
 */
async function endCompedPro(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { compProUntil: true, subscriptionId: true, subscriptionStatus: true, deletedAt: true },
  });
  if (!user) throw new AppError("User not found", 404);
  if (!hasLiveComp(user)) throw new AppError("This player has no comped Pro running.", 409);
  return { tier: await endComp(userId, user) };
}

/** End the comp `user` holds (as read: its compProUntil, subscription and deletedAt). Resolves to the tier left. */
async function endComp(userId, user) {
  const tier = hasLiveStripeSubscription(user) ? "PRO" : "FREE";
  const { count } = await prisma.user.updateMany({
    where: { id: userId, compProUntil: user.compProUntil },
    data: { compProUntil: null, subscriptionTier: tier },
  });
  // Changed meanwhile (comped again, or ended by someone else): that change stands
  if (count === 0) return null;
  if (tier === "FREE" && !user.deletedAt) await handleDowngradeClubMemberships(userId);
  return tier;
}

/**
 * Hourly: end every comped Pro that has run out. Resolves to how many it ended.
 */
async function expireCompedPro(now = new Date()) {
  const users = await prisma.user.findMany({
    where: { compProUntil: { lte: now } },
    select: { id: true, compProUntil: true, subscriptionId: true, subscriptionStatus: true, deletedAt: true },
  });
  let ended = 0;
  for (const user of users) {
    if (await endComp(user.id, user)) ended++;
  }
  return ended;
}

// ═══════════════════════════════════════════
//  TRIAL TRIGGER (Section 8.2)
// ═══════════════════════════════════════════

/**
 * Check if user is eligible for trial and trigger the offer.
 * Called after first game completion.
 * Returns trial eligibility info for the frontend to show the offer.
 */
async function checkTrialEligibility(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionTier: true,
      trialUsed: true,
      trialEligible: true,
    },
  });

  if (!user) return { eligible: false };

  if (user.subscriptionTier === "PRO") return { eligible: false, reason: "already_pro" };
  if (user.trialUsed) return { eligible: false, reason: "trial_used" };
  if (!user.trialEligible) return { eligible: false, reason: "not_eligible" };

  // Check if this is their first completed game
  const gamesPlayed = await prisma.gamePlayer.count({
    where: { userId, game: { status: "COMPLETED" } },
  });

  if (gamesPlayed === 1) {
    return {
      eligible: true,
      trialDays: 7,
      message: "Start your 7-day Pro trial — unlock Palate Profile, unlimited scans, and more!",
    };
  }

  // Still eligible but not first game — show if they haven't subscribed yet
  return {
    eligible: user.trialEligible,
    trialDays: 7,
  };
}

// ═══════════════════════════════════════════
//  MOCK MODE (for development without Stripe)
// ═══════════════════════════════════════════

async function createMockCheckoutSession(userId, plan) {
  // Simulate immediate subscription activation
  await prisma.user.update({
    where: { id: userId },
    data: {
      subscriptionTier: "PRO",
      subscriptionId: `mock_sub_${Date.now()}`,
      subscriptionStatus: "active",
      subscriptionPlan: plan,
      subscriptionCurrentPeriodEnd: new Date(
        Date.now() + (plan === "annual" ? 365 : 30) * 24 * 60 * 60 * 1000
      ),
    },
  });

  return {
    sessionId: `mock_session_${Date.now()}`,
    url: appLink("subscriptionMockSuccess"),
    plan,
    trialApplied: false,
    mock: true,
  };
}

async function cancelMockSubscription(userId) {
  await endMockSubscription(userId);
  await handleDowngradeClubMemberships(userId);
  return { message: "Mock subscription canceled." };
}

/** End a mock-mode stand-in subscription: the player is Free, with nothing left to cancel. */
async function endMockSubscription(userId) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      subscriptionTier: "FREE",
      subscriptionStatus: "canceled",
      subscriptionId: null,
    },
  });
}

module.exports = {
  compPro,
  endCompedPro,
  expireCompedPro,
  hasLiveComp,
  hasLiveStripeSubscription,
  getSubscriptionStatus,
  createCheckoutSession,
  createBillingPortalSession,
  cancelSubscription,
  cancelSubscriptionNow,
  deleteStripeCustomer,
  reactivateSubscription,
  handleWebhookEvent,
  checkTrialEligibility,
};
