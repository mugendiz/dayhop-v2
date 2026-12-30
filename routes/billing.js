// routes/billing.js — DayHop V2 (Phase 4)
// DayHop Pro is free for everyone since 2026-11-17, so there is nothing
// to buy: POST /checkout and POST /fulfill answer 410 GONE, and GET /status
// reports the free state (pro for everyone, no price, nothing configured).
// POST /cancel and /resume are left as-is: with no subscriptions on file
// they answer 404 NO_SUBSCRIPTION, which is the truthful answer.
// The webhook is NOT here — it needs the raw body, so server.js mounts
// billingWebhook before express.json().

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const billing = require('../services/billing');
const analytics = require('../services/analytics');
const { entitlementsFor } = require('../services/entitlements');
const { requireUser } = require('../middleware/auth');

const checkoutLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

function notConfigured(res) {
  return res.status(503).json({
    error: 'BILLING_NOT_CONFIGURED',
    message: 'DayHop Pro is not available yet. Check back soon!'
  });
}

// DayHop Pro is free since 2026-11-17: there is no checkout anymore.
// Loud 410 so a stale client fails visibly instead of opening a checkout
// that can never complete.
router.post('/checkout', (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop Pro is free for everyone now. There is nothing to check out.' });
});

// The thank-you-page fulfill endpoint died with paid checkout: there is no
// Pro signup to activate anymore. Loud 410, same as /checkout above.
router.post('/fulfill', checkoutLimiter, (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop Pro is free for everyone now. There is nothing to activate.' });
});

// Hassle-free cancellation: one call, cancels at period end (no immediate
// loss, no proration surprises), fully reversible until the period lapses.
router.post('/cancel', requireUser, async (req, res) => {
  if (!billing.isConfigured()) return notConfigured(res);
  try {
    const sub = await billing.setCancelAtPeriodEnd(req.ownerId, true);
    analytics.recordEvent({ type: 'membership_cancelled', ownerKey: req.ownerId });
    res.json({ status: sub.status, cancel_at_period_end: true, current_period_end: sub.current_period_end });
  } catch (err) {
    if (err.code === 'NO_SUBSCRIPTION') {
      return res.status(404).json({ error: 'NO_SUBSCRIPTION', message: 'No membership on file for this account.' });
    }
    console.error('[billing] cancel failed:', err.message);
    res.status(502).json({ error: 'CANCEL_FAILED', message: 'Could not update your membership. Please try again.' });
  }
});

// The change of heart, equally hassle-free: renewal switches back on.
router.post('/resume', requireUser, async (req, res) => {
  if (!billing.isConfigured()) return notConfigured(res);
  try {
    const sub = await billing.setCancelAtPeriodEnd(req.ownerId, false);
    analytics.recordEvent({ type: 'membership_resumed', ownerKey: req.ownerId });
    res.json({ status: sub.status, cancel_at_period_end: false, current_period_end: sub.current_period_end });
  } catch (err) {
    if (err.code === 'NO_SUBSCRIPTION') {
      return res.status(404).json({ error: 'NO_SUBSCRIPTION', message: 'No membership on file for this account.' });
    }
    console.error('[billing] resume failed:', err.message);
    res.status(502).json({ error: 'RESUME_FAILED', message: 'Could not update your membership. Please try again.' });
  }
});

// Today's spend against the free daily limits, so the client can show a
// truthful "2 of 3 plans left" without keeping its own tally. Guests are
// counted by IP — the SAME key the generate route enforces against (the
// client-chosen owner_id is not trusted there, so it can't be the key
// here either, or the meter and the gate would disagree).
async function usageFor(req, entitlements) {
  if (!entitlements || entitlements.daily_generates == null) return undefined; // unlimited tier
  const ownerKey = (req.user && req.user.id) || `ip-${req.ip}`;
  try {
    const [generates, replans] = await Promise.all([
      analytics.countToday('prompt_generated', ownerKey),
      analytics.countToday('plan_replanned', ownerKey)
    ]);
    return { generates_today: generates, replans_today: replans };
  } catch (err) {
    return undefined;
  }
}

router.get('/status', async (req, res) => {
  // Since 2026-11-17 DayHop Pro is free for everyone: no subscription, no
  // price, no billing to configure. configured:false is the honest signal
  // for the client — it hides every upgrade prompt, Go Pro button and
  // plans-left meter, because there is nothing left to sell. No Stripe
  // lookup happens here anymore, so this stays fast on every page load.
  // The admin branch still reports admin so admin chrome keeps working.
  const entitlements = await entitlementsFor(req.user).catch(() => null);
  const usage = await usageFor(req, entitlements);
  if (entitlements && entitlements.tier === 'admin') {
    return res.json({ configured: false, livemode: false, pro: true, admin: true, status: 'free', entitlements, price: null, usage });
  }
  res.json({
    configured: false,
    livemode: false,
    pro: true,
    status: 'free',
    cancel_at_period_end: false,
    current_period_end: null,
    entitlements,
    price: null,
    usage
  });
});

module.exports = router;
