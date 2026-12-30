// test/billingFulfillRoute.test.js — the Pro billing routes after the
// all-free change (2026-11-17): there is no checkout and no subscription to
// activate anymore. POST /checkout and POST /fulfill answer 410 GONE, and
// GET /status reports the free state (Pro for everyone, no price, nothing
// configured). The old fulfill behavior (400/402/200) is gone with paid Pro;
// services/billing.js keeps fulfillCheckoutSessionOnce only for legacy
// Stripe webhook events, which is covered by checkoutFulfillOnce.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_offline_dummy';
process.env.STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID || 'price_test_dummy';

const billingRoute = require('../routes/billing');

function listen(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, () => resolve(srv));
  });
}

async function mount() {
  const app = express();
  app.use(express.json());
  app.use('/api/billing', billingRoute);
  const srv = await listen(app);
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('billing checkout: gone now that Pro is free', async () => {
  const { srv, base } = await mount();
  try {
    const res = await fetch(`${base}/api/billing/checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ })
    });
    assert.equal(res.status, 410);
    const data = await res.json();
    assert.equal(data.error, 'GONE');
  } finally {
    srv.close();
  }
});

test('billing fulfill: gone now that there is no subscription to activate', async () => {
  const { srv, base } = await mount();
  try {
    const res = await fetch(`${base}/api/billing/fulfill`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_trial' })
    });
    assert.equal(res.status, 410);
    const data = await res.json();
    assert.equal(data.error, 'GONE');
  } finally {
    srv.close();
  }
});

test('billing status: free state, Pro for everyone, no price', async () => {
  const { srv, base } = await mount();
  try {
    const res = await fetch(`${base}/api/billing/status`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'free');
    assert.equal(data.pro, true);
    assert.equal(data.configured, false);
    assert.equal(data.price, null);
  } finally {
    srv.close();
  }
});
