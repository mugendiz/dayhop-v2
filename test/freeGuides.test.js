// test/freeGuides.test.js — the all-free guide flows (2026-11-17).
// City guides: POST /api/cityguides/free mints a signed download token with
// no Stripe step (bundle: one token per live guide); the old paid endpoints
// answer 410. Personal Trip Guide: POST /api/personal-guides/order requires
// an email, mints a free_ order id and starts the build (stubbed here so no
// Grok/Maps call happens); the old checkout answers 410.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

process.env.GUIDE_DOWNLOAD_SECRET = process.env.GUIDE_DOWNLOAD_SECRET || 'test-secret-do-not-use-in-prod';

const cityGuides = require('../services/cityGuides');
const cityGuidesRoute = require('../routes/cityGuides');
const personalGuidesRoute = require('../routes/personalGuides');
const fulfillment = require('../services/personalGuideFulfill');
const store = require('../services/personalGuideStore');

function listen(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, () => resolve(srv));
  });
}

async function mount(route, prefix) {
  const app = express();
  app.use(express.json());
  app.use(prefix, route);
  const srv = await listen(app);
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

function torontoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

test('cityguides free: single live guide returns a token that verifies', async () => {
  const { srv, base } = await mount(cityGuidesRoute, '/api/cityguides');
  try {
    const res = await fetch(`${base}/api/cityguides/free`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'markham' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.free, true);
    assert.equal(data.slug, 'markham');
    assert.equal(cityGuides.verifyToken(data.token), 'markham');
  } finally {
    srv.close();
  }
});

test('cityguides free: bundle returns one token per live guide', async () => {
  const { srv, base } = await mount(cityGuidesRoute, '/api/cityguides');
  try {
    const res = await fetch(`${base}/api/cityguides/free`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'ontario-collection' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.bundle, true);
    const live = cityGuides.GUIDES.filter(g => g.status === 'live');
    assert.equal(data.tokens.length, live.length);
    for (const t of data.tokens) {
      assert.equal(cityGuides.verifyToken(t.token), t.slug);
    }
  } finally {
    srv.close();
  }
});

test('cityguides free: unknown guide 404s, bad email 400s', async () => {
  const { srv, base } = await mount(cityGuidesRoute, '/api/cityguides');
  try {
    let res = await fetch(`${base}/api/cityguides/free`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'not-a-guide' })
    });
    assert.equal(res.status, 404);
    res = await fetch(`${base}/api/cityguides/free`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'markham', email: 'not-an-email' })
    });
    assert.equal(res.status, 400);
  } finally {
    srv.close();
  }
});

test('cityguides paid endpoints are gone: checkout, claim, fulfill all 410', async () => {
  const { srv, base } = await mount(cityGuidesRoute, '/api/cityguides');
  try {
    let res = await fetch(`${base}/api/cityguides/checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'markham' })
    });
    assert.equal(res.status, 410);
    res = await fetch(`${base}/api/cityguides/claim?session_id=cs_test_123`);
    assert.equal(res.status, 410);
    res = await fetch(`${base}/api/cityguides/fulfill`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_123' })
    });
    assert.equal(res.status, 410);
  } finally {
    srv.close();
  }
});

test('personal guide order: missing email is refused, valid order mints a free_ id', async () => {
  const orig = fulfillment.ensureBuild;
  fulfillment.ensureBuild = async () => ({ state: 'building' });
  const { srv, base } = await mount(personalGuidesRoute, '/api/personal-guides');
  const start = torontoToday();
  const body = { city: 'Toronto', start, end: addDays(start, 2) };
  try {
    let res = await fetch(`${base}/api/personal-guides/order`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 400);
    const err = await res.json();
    assert.equal(err.error, 'NEED_EMAIL');

    res = await fetch(`${base}/api/personal-guides/order`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, body, { email: 'reader@example.com' }))
    });
    assert.equal(res.status, 202);
    const data = await res.json();
    assert.match(data.order_id, /^free_/);
    assert.equal(data.state, 'building');
    assert.equal(data.city, 'Toronto');
  } finally {
    srv.close();
    fulfillment.ensureBuild = orig;
  }
});

test('personal guide status: bad order id 400s, unknown free_ order 404s', async () => {
  const origGet = store.getStatus;
  store.getStatus = async () => null;
  const { srv, base } = await mount(personalGuidesRoute, '/api/personal-guides');
  try {
    let res = await fetch(`${base}/api/personal-guides/status?order_id=nope`);
    assert.equal(res.status, 400);
    res = await fetch(`${base}/api/personal-guides/status?order_id=free_doesnotexist123`);
    assert.equal(res.status, 404);
  } finally {
    srv.close();
    store.getStatus = origGet;
  }
});

test('personal guide checkout is gone: 410', async () => {
  const { srv, base } = await mount(personalGuidesRoute, '/api/personal-guides');
  try {
    const res = await fetch(`${base}/api/personal-guides/checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ city: 'Toronto' })
    });
    assert.equal(res.status, 410);
  } finally {
    srv.close();
  }
});
