// services/boundedCache.js — count AND byte bounded LRU for Render free tier.
// Count-only caps are not memory caps: 150 image buffers or 5,000 API
// payloads can be a few MB or several hundred MB depending on entry size.
function estimateBytes(value) {
  if (value == null) return 8;
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === 'string') return Buffer.byteLength(value);
  try { return Buffer.byteLength(JSON.stringify(value)); } catch { return 1024; }
}

class BoundedCache {
  constructor({ maxEntries = 100, maxBytes = 16 * 1024 * 1024, ttlMs = null, sizeOf = estimateBytes } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.sizeOf = sizeOf;
    this.map = new Map();
    this.bytes = 0;
  }
  get size() { return this.map.size; }
  prune(now = Date.now()) {
    for (const [key, entry] of this.map) {
      if (entry.expires != null && entry.expires <= now) {
        this.map.delete(key);
        this.bytes -= entry.bytes;
      }
    }
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires != null && entry.expires <= Date.now()) {
      this.map.delete(key);
      this.bytes -= entry.bytes;
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry); // LRU bump
    return entry.value;
  }
  // Raw entry for callers that need stale-on-error / timestamps.
  peekEntry(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }
  set(key, value, { ttlMs = this.ttlMs, expires = null, at = Date.now() } = {}) {
    const bytes = Math.max(1, Number(this.sizeOf(value)) || 1);
    if (bytes > this.maxBytes) return false;
    const old = this.map.get(key);
    if (old) { this.map.delete(key); this.bytes -= old.bytes; }
    this.prune(at);
    while (this.map.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const first = this.map.keys().next().value;
      if (first === undefined) break;
      this.bytes -= this.map.get(first).bytes;
      this.map.delete(first);
    }
    this.map.set(key, {
      value,
      bytes,
      at,
      expires: expires != null ? expires : (ttlMs != null ? at + ttlMs : null)
    });
    this.bytes += bytes;
    return true;
  }
  delete(key) {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.bytes -= entry.bytes;
    return this.map.delete(key);
  }
  clear() { this.map.clear(); this.bytes = 0; }
  stats() {
    return { entries: this.map.size, bytes: this.bytes, max_entries: this.maxEntries, max_bytes: this.maxBytes };
  }
}

module.exports = { BoundedCache, estimateBytes };
