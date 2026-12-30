// routes/img.js — feed-image resize proxy.
// Card images arrive as raw hotlinks from partner sites and Google place
// photos (worst seen live: a 2.6 MB PNG rendered ~400px wide). This route
// fetches the original once, resizes to WebP, and lets HTTP caching (7d,
// so Cloudflare's edge holds it) do the rest.
//
// SSRF posture: https only, hostname must not be an IP literal or resolve
// to a private/loopback/link-local range, response must be an image, size
// capped, timeout enforced. The URL is client-supplied but the route can
// only ever return image bytes — it never relays headers or non-image
// bodies.
const express = require('express');
const dns = require('dns').promises;
const net = require('net');
const router = express.Router();
const { BoundedCache } = require('../services/boundedCache');

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
// Fixed menu → cacheable URLs. 240/360/720 are the mobile tile + modal
// sizes (Sept 2026); before, they silently normalized to 640.
const WIDTHS = new Set([240, 320, 360, 480, 640, 720, 960]);

// In-process LRU on top of HTTP caching — repeat cards within one instance
// lifetime skip the refetch entirely.
// Byte-bounded: 150 passthrough originals at the 8 MB source cap could
// retain 1.2 GB. Resized WebP entries are small; large originals are served
// but never cached.
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const CACHE_MAX_ENTRY_BYTES = 1024 * 1024;
const cache = new BoundedCache({
  maxEntries: 150, maxBytes: CACHE_MAX_BYTES, ttlMs: 7 * 24 * 3600 * 1000,
  sizeOf: v => v.bytes.length + 64
});
const cacheGet = k => cache.get(k) || null;
function cachePut(k, v) {
  if (v.bytes.length <= CACHE_MAX_ENTRY_BYTES) cache.set(k, v);
}
// One fetch+decode per key, and at most 4 decodes at once. Sharp's default
// pixel limit (~268 MP) can expand a small compressed file to ~800 MB;
// 25 MP is already far beyond any card photo.
const MAX_INPUT_PIXELS = 25 * 1000 * 1000;
const MAX_CONCURRENT = 4;
const MAX_QUEUED = 24;
const inflight = new Map();
let active = 0;
const waiters = [];
async function withDecodeSlot(fn) {
  if (active >= MAX_CONCURRENT) {
    if (waiters.length >= MAX_QUEUED) {
      const err = new Error('image queue full'); err.code = 'IMG_BUSY'; throw err;
    }
    await new Promise(resolve => waiters.push(resolve));
  }
  active++;
  try { return await fn(); } finally {
    active--;
    const next = waiters.shift();
    if (next) next();
  }
}
async function readCapped(upstream) {
  if (!upstream.body || typeof upstream.body.getReader !== 'function') {
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > MAX_SOURCE_BYTES) throw Object.assign(new Error('too large'), { code: 'SOURCE_TOO_LARGE' });
    return buf;
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_SOURCE_BYTES) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('too large'), { code: 'SOURCE_TOO_LARGE' });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function privateIp(ip) {
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd')
      || low.startsWith('::ffff:'); // v4-mapped — re-checked below anyway, refuse outright
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
}

async function hostAllowed(hostname) {
  if (net.isIP(hostname)) return false; // no IP-literal fetches, ever
  try {
    const addrs = await dns.lookup(hostname, { all: true, verbatim: true });
    return addrs.length > 0 && addrs.every(a => !privateIp(a.address));
  } catch {
    return false;
  }
}

router.get('/', async (req, res) => {
  let url;
  try {
    url = new URL(String(req.query.u || ''));
  } catch {
    return res.status(400).json({ error: 'BAD_URL' });
  }
  if (url.protocol !== 'https:') return res.status(400).json({ error: 'HTTPS_ONLY' });
  const w = WIDTHS.has(Number(req.query.w)) ? Number(req.query.w) : 640;

  const key = w + '|' + url.href;
  const hit = cacheGet(key);
  if (hit) {
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Img-Cache', 'hit');
    return res.end(hit.bytes);
  }

  if (!(await hostAllowed(url.hostname))) {
    return res.status(400).json({ error: 'HOST_NOT_ALLOWED' });
  }

  try {
    let job = inflight.get(key);
    if (!job) {
      job = withDecodeSlot(async () => {
        const upstream = await fetch(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          redirect: 'follow',
          headers: { 'User-Agent': 'DayHopImageProxy/1.0 (+https://dayhop.quest)' }
        });
        if (!upstream.ok) throw Object.assign(new Error('upstream'), { status: 502, code: 'UPSTREAM_' + upstream.status });
        const type = upstream.headers.get('content-type') || '';
        if (!type.startsWith('image/')) throw Object.assign(new Error('not image'), { status: 415, code: 'NOT_AN_IMAGE' });
        const len = Number(upstream.headers.get('content-length') || 0);
        if (len > MAX_SOURCE_BYTES) throw Object.assign(new Error('too large'), { status: 413, code: 'SOURCE_TOO_LARGE' });
        const buf = await readCapped(upstream);
        let out, outType;
        try {
          const sharp = require('sharp');
          out = await sharp(buf, { animated: false, limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' })
            .resize({ width: w, withoutEnlargement: true })
            .webp({ quality: 72 })
            .toBuffer();
          outType = 'image/webp';
        } catch (err) {
          out = buf;
          outType = type;
        }
        const entry = { bytes: out, type: outType, at: Date.now() };
        cachePut(key, entry);
        return entry;
      }).finally(() => inflight.delete(key));
      inflight.set(key, job);
    }
    const entry = await job;
    res.setHeader('Content-Type', entry.type);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.end(entry.bytes);
  } catch (err) {
    if (err.code === 'IMG_BUSY') return res.status(503).json({ error: 'IMG_BUSY' });
    if (err.status) return res.status(err.status).json({ error: err.code });
    if (err.code === 'SOURCE_TOO_LARGE') return res.status(413).json({ error: err.code });
    res.status(504).json({ error: 'FETCH_FAILED' });
  }
});

module.exports = router;
module.exports._cacheStats = () => cache.stats();
module.exports._limits = { CACHE_MAX_BYTES, CACHE_MAX_ENTRY_BYTES, MAX_INPUT_PIXELS, MAX_CONCURRENT };
