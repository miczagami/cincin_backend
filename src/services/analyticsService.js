const crypto = require("crypto");
const config = require("../config");

// ═══════════════════════════════════════════════════════════════
//  ANALYTICS SERVICE
//  Sends Google Analytics what only the server sees: Stripe charging a Pro player with the app
//  closed. What the app sees (the trial starting, a first payment at checkout) it sends itself
//  (cincin_frontend src/services/checkoutTracking.js).
//
//  Google's Measurement Protocol ties an event to a browser by its client ID, the random number in
//  Google's _ga cookie. The app sends it at checkout, and Stripe keeps it in the subscription's
//  metadata: a browser that blocks analytics has none, and its player is then never counted.
// ═══════════════════════════════════════════════════════════════

const ENDPOINT = "https://www.google-analytics.com/mp/collect";
const TIMEOUT_MS = 5000;

/** Send `events` ([{ name, params }]) for the browser `clientId`. Resolves to whether they were sent; never rejects. */
async function sendEvents(clientId, events) {
  const { measurementId, apiSecret } = config.analytics;
  if (!apiSecret || !clientId || events.length === 0) return false;
  try {
    const res = await fetch(`${ENDPOINT}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        // Measurement only: never used for advertising
        consent: { ad_user_data: "DENIED", ad_personalization: "DENIED" },
        events,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return true;
  } catch (err) {
    // The error's name or status only: the URL holds the API secret
    console.warn(`[Analytics] Events not sent: ${err.name === "Error" ? err.message : err.name}`);
    return false;
  }
}

/** The subscription a paid invoice is for: on the invoice up to Stripe's 2024-12-18.acacia, under `parent` from 2025-03-31.basil. */
function subscriptionIdOf(invoice) {
  const subscription = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
  return subscription?.id ?? subscription ?? null;
}

/**
 * The events for a paid `invoice` of `subscription`: [] unless Stripe charged it at the start of a
 * new period. The first period after the trial is a new paying player: trial_converted, and the
 * purchase Google counts sales by. Any other is a renewal, kept out of purchases so that each paying
 * player is one sale.
 */
function paidInvoiceEvents(invoice, subscription) {
  if (invoice.billing_reason !== "subscription_cycle" || !(invoice.amount_paid > 0)) return [];
  const plan = subscription.items?.data?.[0]?.price?.recurring?.interval === "year" ? "annual" : "monthly";
  const value = invoice.amount_paid / 100;
  const payment = {
    currency: invoice.currency.toUpperCase(),
    value,
    // Lets Google drop a repeat, without giving it Stripe's own ID
    transaction_id: crypto.createHash("sha256").update(invoice.id).digest("hex").slice(0, 24),
  };
  const periodStarts = (invoice.lines?.data ?? []).map((line) => line.period?.start);
  if (!subscription.trial_end || !periodStarts.includes(subscription.trial_end)) {
    return [{ name: "subscription_renewed", params: { ...payment, plan } }];
  }
  return [
    { name: "trial_converted", params: { plan } },
    {
      name: "purchase",
      params: {
        ...payment,
        items: [{ item_id: `pro_${plan}`, item_name: "CinCin Pro", item_variant: plan, price: value, quantity: 1 }],
      },
    },
  ];
}

module.exports = { sendEvents, subscriptionIdOf, paidInvoiceEvents };
