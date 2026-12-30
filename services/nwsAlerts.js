// services/nwsAlerts.js - National Weather Service active alerts for US points.
// Keyless public API. Never throws: null means could not check.
const axios = require('axios');

const URL = 'https://api.weather.gov/alerts/active';
const TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const cache = new Map();
let warned = false;

const client = axios.create({
  timeout: 8000,
  headers: {
    'User-Agent': 'DayHop winter feed (admin@dayhop.quest)',
    Accept: 'application/geo+json'
  }
});

function severityFor(event, severity) {
  const text = `${event || ''} ${severity || ''}`.toLowerCase();
  if (/blizzard warning|winter storm warning|ice storm warning/.test(text)) return 'warning';
  if (/watch|advisory/.test(text)) return 'caution';
  if (/severe|extreme/.test(text)) return 'warning';
  return 'info';
}

async function fetchAlerts({ lat, lng } = {}, deps = {}) {
  if (lat == null || lng == null) return null;
  const key = `${Math.round(lat * 10) / 10},${Math.round(lng * 10) / 10}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  try {
    const get = deps.get || ((url, opts) => client.get(url, opts));
    const res = await get(URL, { params: { point: `${lat},${lng}` } });
    const features = (res.data && res.data.features) || [];
    const value = features.map(f => {
      const p = (f && f.properties) || {};
      return {
        id: p.id || f.id || null,
        type: 'weather',
        event: p.event || '',
        title: p.event || p.headline || 'Weather alert',
        message: String(p.headline || p.description || '').replace(/\s+/g, ' ').trim().slice(0, 240),
        severity: severityFor(p.event, p.severity),
        source: 'nws',
        source_name: 'National Weather Service',
        starts_at: p.effective || p.onset || null,
        expires_at: p.expires || p.ends || null
      };
    });
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (err) {
    if (!warned) { console.warn('[nws] alerts unavailable:', err.message); warned = true; }
    return null;
  }
}

module.exports = { fetchAlerts, severityFor, _cache: cache };
