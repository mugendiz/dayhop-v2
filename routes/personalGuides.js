// routes/personalGuides.js — DayHop V2
// The personalized trip guide, free since 2026-11-17 (Ontario places only).
//
//   GET  /api/personal-guides/places            → Ontario place names for the picker
//   POST /api/personal-guides/order             → { city, start, end, email, name? } → { order_id }
//   GET  /api/personal-guides/status?order_id   → { state, token? } (starts the build if needed)
//   GET  /api/personal-guides/download?t=       → the PDF (signed, one year)
//
// The build runs after the free order lands (services/personalGuideFulfill.js);
// the thank-you page polls /status, which also restarts a build a restart killed.
// POST /checkout is dormant (410): the guide is free now.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { ONTARIO_PLACES } = require('../data/ontarioPlaces');
const { validateOrder } = require('../services/personalGuide');
const fulfillment = require('../services/personalGuideFulfill');
const store = require('../services/personalGuideStore');
const analytics = require('../services/analytics');

let _stripe = null;
function getStripe() {
  if (!_stripe && process.env.STRIPE_SECRET_KEY) _stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  return _stripe;
}

const checkoutLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });
const statusLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false });

router.get('/places', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ places: ONTARIO_PLACES.map(p => p.name) });
});

// ---------- free order ----------
// Since 2026-11-17 the Personal Trip Guide is free: this mints a local
// order id (free_ + 24 random chars) and starts the same background build
// the paid checkout used to start. An email is still required: the guide
// is delivered by email, and it is the only throttle left now that payment
// is gone. Rate-limited like the old checkout — a free guide costs real
// money per build (Grok + Maps), so drive-by scripts must not mint them.
router.post('/order', checkoutLimiter, async (req, res) => {
  const v = validateOrder(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error, message: v.message });
  const { order } = v;
  const email = typeof (req.body && req.body.email) === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(req.body.email.trim())
    ? req.body.email.trim() : null;
  if (!email) return res.status(400).json({ error: 'NEED_EMAIL', message: 'Add your email so the guide can be sent to you.' });
  const orderId = 'free_' + crypto.randomBytes(18).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const session = { id: orderId, metadata: fulfillment.metadataFor(order), customer_email: email };
  const ownerId = (req.user && req.user.id) ||
    (typeof (req.body && req.body.owner_id) === 'string' ? req.body.owner_id.trim().slice(0, 80) : null);
  analytics.recordEvent({ type: 'guide_downloaded', ownerKey: ownerId || 'anon', meta: { guide: 'personal', city: order.city, free: true } });
  const status = await fulfillment.ensureBuild(session);
  res.status(202).json({ order_id: orderId, state: status.state, city: order.city, email });
});

// The paid checkout is gone: the Personal Trip Guide is free since
// 2026-11-17. This stays as a loud 410 so a stale client or an old link
// fails visibly instead of opening a checkout that can never complete.
router.post('/checkout', checkoutLimiter, (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop guides are free now. Use POST /api/personal-guides/order instead.' });
});

router.get('/status', statusLimiter, async (req, res) => {
  // Free orders (POST /order): the order id is the key. The status row
  // carries the order and email, so a build a restart killed can be
  // started again from the poll, same as the old paid flow.
  const orderId = typeof req.query.order_id === 'string' ? req.query.order_id.trim() : '';
  if (orderId) {
    if (!/^free_[A-Za-z0-9_-]+$/.test(orderId)) return res.status(400).json({ error: 'BAD_ORDER' });
    const prior = await store.getStatus(orderId).catch(() => null);
    if (!prior || !prior.order) return res.status(404).json({ error: 'UNKNOWN_ORDER' });
    const session = { id: orderId, metadata: fulfillment.metadataFor(prior.order), customer_email: prior.email || null };
    const status = await fulfillment.ensureBuild(session);
    return res.json({
      state: status.state,
      city: prior.order.city,
      email: prior.email || null,
      ...(status.state === 'ready' ? { token: fulfillment.signToken(orderId) } : {})
    });
  }
  // Legacy paid sessions (checkouts from before 2026-11-17): unchanged.
  const stripe = getStripe();
  if (!stripe) return res.status(503).json({ error: 'NOT_CONFIGURED' });
  const sid = typeof req.query.session_id === 'string' ? req.query.session_id.trim() : '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) return res.status(400).json({ error: 'BAD_SESSION' });
  try {
    const session = await stripe.checkout.sessions.retrieve(sid);
    if (!session || session.payment_status !== 'paid' || !session.metadata || session.metadata.guide !== 'personal') {
      return res.status(402).json({ error: 'NOT_PAID', message: 'This checkout is not paid yet.' });
    }
    // Same dedupe as the webhook: whichever arrives first fulfils.
    await require('../services/billing').fulfillCheckoutSessionOnce(session, 'thanks').catch(() => {});
    const status = await fulfillment.ensureBuild(session);
    res.json({
      state: status.state,
      city: session.metadata.city,
      email: (session.customer_details && session.customer_details.email) || null,
      ...(status.state === 'ready' ? { token: fulfillment.signToken(sid) } : {})
    });
  } catch (err) {
    console.error('[personal-guides] status failed:', err.message);
    res.status(502).json({ error: 'STATUS_FAILED' });
  }
});

// Admin: rebuild a buyer's guide with today's listings (the order page
// promises this free the week before a trip). x-admin-key only; emails the
// fresh PDF again.
router.post('/rebuild', async (req, res) => {
  const expected = process.env.ADMIN_KEY;
  const given = req.headers['x-admin-key'];
  if (!expected || !given || String(given) !== expected) return res.status(403).json({ error: 'FORBIDDEN' });
  const stripe = getStripe();
  const sid = typeof (req.body && req.body.session_id) === 'string' ? req.body.session_id.trim() : '';
  if (!stripe || !/^cs_[A-Za-z0-9_]+$/.test(sid)) return res.status(400).json({ error: 'BAD_SESSION' });
  try {
    const session = await stripe.checkout.sessions.retrieve(sid);
    if (!session || session.payment_status !== 'paid' || (session.metadata || {}).guide !== 'personal') return res.status(404).json({ error: 'NOT_A_PAID_PERSONAL_GUIDE' });
    await store.setStatus(sid, { state: 'rebuild' });
    const result = await fulfillment.runBuild(session, { resend: true });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(502).json({ error: 'REBUILD_FAILED', message: err.message });
  }
});

router.get('/download', async (req, res) => {
  const sid = fulfillment.verifyToken(req.query.t);
  if (!sid) return res.status(403).json({ error: 'BAD_TOKEN', message: 'This download link has expired. Write to admin@dayhop.quest for a fresh one.' });
  try {
    const guide = await store.getGuide(sid);
    const pdf = guide && await fulfillment.renderPdf(sid);
    if (!pdf) return res.status(404).json({ error: 'NOT_READY', message: 'Your guide is still being built. Try again in a few minutes.' });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${fulfillment.fileName(guide)}"`);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(pdf);
  } catch (err) {
    console.error('[personal-guides] download failed:', err.message);
    res.status(500).json({ error: 'DOWNLOAD_FAILED' });
  }
});

module.exports = router;
