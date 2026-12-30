// routes/cityGuides.js — DayHop V2
// City nature guides (PDF), free since 2026-11-17.
//
//   GET  /api/cityguides                 → registry for the /guides page + feed card
//   POST /api/cityguides/free            → { slug, email? } → signed download
//                                          token (bundle: one token per live
//                                          guide); an email sends a copy
//   GET  /api/cityguides/download?t=     → signed token → the PDF itself
//
// The paid flow is dormant, not deleted: POST /checkout, GET /claim and
// POST /fulfill answer 410 GONE, so an old link or a stale client fails
// loudly instead of silently selling nothing. The webhook path that used
// to fulfill purchases still exists in services/billing.js for legacy
// Stripe events; no new checkout session can be created.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const cityGuides = require('../services/cityGuides');
const analytics = require('../services/analytics');
const { isAdmin } = require('../services/entitlements');

// Admins get every guide unlocked: the signed-in admin account (attachUser
// runs globally, so req.user is here when the page sends its bearer token)
// or the x-admin-key header both count.
function adminKeyOk(req) {
  const expected = process.env.ADMIN_KEY;
  const provided = req.headers['x-admin-key'];
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function isAdminReq(req) {
  return isAdmin(req.user) || adminKeyOk(req);
}

let _stripe = null;
function getStripe() {
  if (!_stripe && process.env.STRIPE_SECRET_KEY) {
    _stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

// Reader quotes for the buy buttons. Only consented entries leave the
// server, and only the fields the page shows.
function publishableTestimonials() {
  return require('../data/testimonials')
    .filter(t => t && t.consent === true && t.quote && t.name)
    .map(t => ({ quote: t.quote, name: t.name, city: t.city || null, guide: t.guide || null }));
}
router.publishableTestimonials = publishableTestimonials;

router.get('/', (req, res) => {
  const admin = isAdminReq(req);
  const guides = cityGuides.list().map(g =>
    admin && g.status === 'live'
      ? Object.assign({}, g, { admin_token: cityGuides.signToken(g.slug) })
      : g);
  res.json({ guides, testimonials: publishableTestimonials(), currency: cityGuides.CURRENCY.toUpperCase(), admin });
});

// Checkout sessions cost a Stripe API call each — keep drive-by scripts from
// minting them in bulk.
const checkoutLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });



// ---------- free download ----------
// Since 2026-11-17 the guides are free: this endpoint mints the same signed
// download token the paid flow used to, with no Stripe step. An optional
// email in the body sends a copy via Resend (emailGuide); a failed email
// never blocks the download — the token is the deliverable. Rate-limited
// like the old checkout: a free PDF still costs a render.
router.post('/free', checkoutLimiter, async (req, res) => {
  const slug = typeof (req.body && req.body.slug) === 'string' ? req.body.slug.trim() : '';
  const isBundle = slug === cityGuides.BUNDLE.slug;
  const guide = isBundle ? cityGuides.BUNDLE : cityGuides.bySlug(slug);
  if (!guide || (!isBundle && guide.status !== 'live')) {
    return res.status(404).json({ error: 'UNKNOWN_GUIDE', message: 'That guide is not available yet.' });
  }
  const email = (req.body && typeof req.body.email === 'string' && req.body.email.trim()) || null;
  const emailValid = email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
  if (email && !emailValid) {
    return res.status(400).json({ error: 'BAD_EMAIL', message: 'That email address does not look right.' });
  }
  const ownerId = (req.user && req.user.id) ||
    (typeof (req.body && req.body.owner_id) === 'string' ? req.body.owner_id.trim().slice(0, 80) : null);
  const src = /^[a-z0-9_-]{1,32}$/.test(String((req.body && req.body.src) || '')) ? req.body.src : undefined;
  analytics.recordEvent({ type: 'guide_downloaded', ownerKey: ownerId || 'anon', meta: Object.assign({ guide: slug, free: true }, src ? { src } : {}) });
  if (isBundle) {
    const tokens = cityGuides.GUIDES.filter(g => g.status === 'live')
      .map(g => ({ slug: g.slug, title: g.title, token: cityGuides.signToken(g.slug) }));
    let emailed = null;
    if (emailValid) {
      const result = await cityGuides.emailGuide(slug, email.trim()).catch(err => `email error: ${err.message}`);
      if (/email sent/.test(result)) emailed = email.trim();
    }
    return res.json(Object.assign({ slug, free: true, bundle: true, tokens }, emailed ? { emailed } : {}));
  }
  const token = cityGuides.signToken(slug);
  let emailed = null;
  if (emailValid) {
    const result = await cityGuides.emailGuide(slug, email.trim()).catch(err => `email error: ${err.message}`);
    if (/email sent/.test(result)) emailed = email.trim();
  }
  return res.json(Object.assign({ slug, free: true, token }, emailed ? { emailed } : {}));
});

// The paid checkout is gone: the guides are free since 2026-11-17. This
// stays as a loud 410 so a stale client or an old link fails visibly
// instead of opening a checkout that can never complete.
router.post('/checkout', checkoutLimiter, (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop guides are free now. Use POST /api/cityguides/free instead.' });
});

// The claim endpoint died with paid checkout: there is no purchase to
// confirm anymore. Loud 410, same as /checkout above.
router.get('/claim', (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop guides are free now. Use POST /api/cityguides/free instead.' });
});

// The thank-you-page fulfill endpoint died with paid checkout: there is
// no purchase to fulfill anymore. Loud 410, same as /checkout above.
router.post('/fulfill', checkoutLimiter, (req, res) => {
  return res.status(410).json({ error: 'GONE', message: 'DayHop guides are free now. Use POST /api/cityguides/free instead.' });
});

router.get('/download', async (req, res) => {
  const slug = cityGuides.verifyToken(req.query.t);
  if (!slug) {
    return res.status(403).send('This download link is invalid or has expired. Write to admin@dayhop.quest and we\'ll send a fresh one.');
  }
  try {
    const pdf = await cityGuides.getPdf(slug);
    if (!pdf) return res.status(404).send('Guide not found.');
    res.setHeader('Content-Type', 'application/pdf');
    // ?inline=1 renders the PDF in the browser tab (admin quick-look);
    // default stays a download for buyers.
    const disposition = req.query.inline === '1' ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disposition}; filename="DayHop-${slug}-nature-guide.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[city-guides] download failed:', err.message);
    res.status(500).send('Could not build your PDF just now — try again in a minute, or write admin@dayhop.quest.');
  }
});

// Admin: mint a promotion code for the guides (launch promos, partner codes).
// The server holds the live Stripe key, so the operator never has to handle
// it — POST with the x-admin-key header (or a signed-in admin session):
//   { code, percent_off, max_redemptions?, expires_at? (unix seconds), replace? }
// Idempotent on the code: if an active promotion code already exists under
// that code, it is returned instead of duplicated.
//
// Stripe makes expires_at immutable after creation (only active/metadata/
// restrictions are editable), so extending or shortening a live promo means
// retiring the old code and minting a fresh one. `replace: true` does exactly
// that, and reports how many times the retired code had already been redeemed
// so the operator knows whether anyone is mid-flight on it.
router.post('/promo', async (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ error: 'FORBIDDEN' });
  const stripe = getStripe();
  if (!stripe) return res.status(503).json({ error: 'NOT_CONFIGURED' });

  const body = req.body || {};
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  const percentOff = Number(body.percent_off);
  const maxRedemptions = Number.isInteger(body.max_redemptions) && body.max_redemptions > 0
    ? body.max_redemptions : undefined;
  const expiresAt = Number.isInteger(body.expires_at) && body.expires_at > Date.now() / 1000
    ? body.expires_at : undefined;
  if (!/^[A-Z0-9]{3,20}$/.test(code)) {
    return res.status(400).json({ error: 'BAD_CODE', message: 'Code must be 3-20 letters/digits.' });
  }
  if (!(percentOff > 0 && percentOff <= 100)) {
    return res.status(400).json({ error: 'BAD_PERCENT', message: 'percent_off must be 1-100.' });
  }
  try {
    const replace = body.replace === true;
    let retired = null;
    const existing = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    if (existing.data.length) {
      const p = existing.data[0];
      const couponId = (p.coupon && p.coupon.id) || (p.promotion && p.promotion.coupon) || null;
      if (!replace) {
        return res.json({ existed: true, promotion_code_id: p.id, code: p.code, coupon_id: couponId, max_redemptions: p.max_redemptions, expires_at: p.expires_at });
      }
      // Retire the old code so the same customer-facing string is free again
      // (codes must be unique across ACTIVE promotion codes).
      await stripe.promotionCodes.update(p.id, { active: false });
      retired = { promotion_code_id: p.id, coupon_id: couponId, times_redeemed: p.times_redeemed, expires_at: p.expires_at };
    }
    const coupon = await stripe.coupons.create({ percent_off: percentOff, duration: 'once', name: code });
    // Current API shape (promotion object); falls back to the legacy
    // `coupon` parameter for accounts pinned to an older version.
    let promo;
    try {
      promo = await stripe.promotionCodes.create({
        promotion: { type: 'coupon', coupon: coupon.id },
        code,
        max_redemptions: maxRedemptions,
        expires_at: expiresAt
      });
    } catch (err) {
      if (!/unknown parameter/i.test(err.message || '')) throw err;
      promo = await stripe.promotionCodes.create({
        coupon: coupon.id,
        code,
        max_redemptions: maxRedemptions,
        expires_at: expiresAt
      });
    }
    res.json({ existed: false, replaced: Boolean(retired), retired, promotion_code_id: promo.id, code: promo.code, coupon_id: coupon.id, percent_off: percentOff, max_redemptions: promo.max_redemptions, expires_at: promo.expires_at });
  } catch (err) {
    console.error('[city-guides] promo create failed:', err.message);
    res.status(502).json({ error: 'PROMO_FAILED', message: err.message });
  }
});

module.exports = router;
