// test/memoryBounds.test.js — Render free tier is 512 MB. These pin the
// byte bounds that count-only caches lacked (Dec 29 2026 memory restart).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { BoundedCache } = require('../services/boundedCache');

test('BoundedCache evicts by bytes, not just entry count', () => {
  const c = new BoundedCache({ maxEntries: 150, maxBytes: 1024, sizeOf: v => v.length });
  for (let i = 0; i < 150; i++) c.set('k' + i, Buffer.alloc(100));
  assert.ok(c.stats().bytes <= 1024, `bytes ${c.stats().bytes}`);
  assert.ok(c.size <= 10);
});

test('BoundedCache refuses a single entry larger than its budget', () => {
  const c = new BoundedCache({ maxEntries: 10, maxBytes: 100, sizeOf: v => v.length });
  assert.equal(c.set('big', Buffer.alloc(101)), false);
  assert.equal(c.size, 0);
});

test('BoundedCache expires entries and prunes on write', async () => {
  const c = new BoundedCache({ maxEntries: 10, maxBytes: 10000, ttlMs: 5 });
  c.set('a', { x: 1 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(c.get('a'), undefined);
  c.set('b', { x: 2 });
  assert.equal(c.size, 1);
});

test('apiCache L1 is byte-bounded and skips oversized values', async () => {
  delete process.env.SUPABASE_SERVICE_KEY;
  const apiCache = require('../services/apiCache');
  apiCache._reset();
  const big = { blob: 'x'.repeat(600 * 1024) };
  const v = await apiCache.cached({ key: 'big', ttlMs: 60000, fetch: async () => big });
  assert.equal(v, big);
  assert.equal(apiCache._l1Stats().entries, 0, 'oversized value served but not retained in L1');
  for (let i = 0; i < 200; i++) {
    await apiCache.cached({ key: 'k' + i, ttlMs: 60000, fetch: async () => ({ blob: 'y'.repeat(200 * 1024) }) });
  }
  assert.ok(apiCache._l1Stats().bytes <= apiCache._l1Stats().max_bytes);
  apiCache._reset();
});

test('image proxy limits decode pixels, concurrency and cache bytes', () => {
  const img = require('../routes/img');
  assert.ok(img._limits.MAX_INPUT_PIXELS <= 25 * 1000 * 1000);
  assert.ok(img._limits.MAX_CONCURRENT <= 4);
  assert.ok(img._limits.CACHE_MAX_ENTRY_BYTES <= 1024 * 1024);
  assert.ok(img._cacheStats().max_bytes <= 24 * 1024 * 1024);
});

test('start command caps old-space for the 512 MB free tier', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.start, /--max-old-space-size=384/);
  assert.match(fs.readFileSync(path.join(root, 'render.yaml'), 'utf8'), /--max-old-space-size=384/);
});

test('raw webhook bodies are size-limited', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const raw = server.match(/express\.raw\(\{[^}]+\}\)/g) || [];
  assert.ok(raw.length >= 2);
  for (const r of raw) assert.match(r, /limit:/);
});
