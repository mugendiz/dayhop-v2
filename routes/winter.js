// routes/winter.js - GET /api/winter/feed
// Consent-first location comes from the browser button or manual city/ZIP/
// postal text. Coordinates are rounded coarse, used per request, not stored.
const express = require('express');
const router = express.Router();
const winter = require('../services/winter');

let deps = {
  weather: require('../services/weather'),
  eccc: require('../services/ecccAlerts'),
  nws: require('../services/nwsAlerts'),
  talkOfTown: require('../services/talkOfTown'),
  maps: require('../services/googleMaps')
};
router._setDeps = (next) => { deps = Object.assign({}, deps, next); };

function cleanText(v, max = 120) {
  return String(v || '').trim().slice(0, max);
}

function validToday(v) {
  const s = cleanText(v, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

async function resolveLocation(req) {
  const point = winter.validPoint(req.query.lat, req.query.lng);
  const query = cleanText(req.query.q || req.query.city || req.query.zip || req.query.postal);
  const known = winter.knownPlace(query);
  if (point) {
    return {
      point,
      country: winter.countryForPoint(point, req.query.country),
      city: cleanText(req.query.city) || (known && known.city) || null,
      label: cleanText(req.query.label) || (known && known.label) || null,
      timezone: cleanText(req.query.timezone, 64) || (known && known.timezone) || null
    };
  }
  if (known) {
    return { point: { lat: known.lat, lng: known.lng }, country: known.country, city: known.city, label: known.label, timezone: known.timezone };
  }
  if (query) {
    try {
      const geo = await deps.maps.geocode(query);
      const p = geo && winter.validPoint(geo.lat, geo.lng);
      if (p) {
        return {
          point: p,
          country: winter.countryForPoint(p, req.query.country),
          city: cleanText(req.query.city) || query,
          label: geo.formatted_address || query,
          timezone: cleanText(req.query.timezone, 64) || null
        };
      }
    } catch (e) { /* honest fallback below */ }
    return { point: null, country: winter.countryForPoint(null, req.query.country), city: query, label: query, timezone: cleanText(req.query.timezone, 64) || null, unresolved: true };
  }
  return { point: winter.GTA, country: 'CA', city: 'Toronto', label: 'Toronto and the GTA', timezone: 'America/Toronto', defaulted: true };
}

router.get('/feed', async (req, res) => {
  const duration = Number(req.query.duration || 10);
  if (!winter.DURATIONS.includes(duration)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'duration must be 2, 10, 30, or 90.' });
  }
  const loc = await resolveLocation(req);
  let weather = null;
  let alerts = [];
  if (loc.point) {
    try { weather = await deps.weather.getConditions(loc.point); } catch (e) { weather = null; }
    try {
      const found = loc.country === 'US'
        ? await deps.nws.fetchAlerts(loc.point)
        : await deps.eccc.fetchAlerts(loc.point);
      alerts = Array.isArray(found) ? found : [];
    } catch (e) { alerts = []; }
  }
  let existingTalk = [];
  if (loc.point && loc.country !== 'US') {
    try { existingTalk = deps.talkOfTown.active({ point: loc.point, limit: 6, maxKm: deps.talkOfTown.FEED_MAX_KM || 80 }); } catch (e) { existingTalk = []; }
  }
  const feed = winter.buildFeed({
    point: loc.point,
    country: loc.country,
    city: loc.city,
    label: loc.label,
    timezone: loc.timezone,
    duration,
    today: validToday(req.query.today) || undefined,
    weather,
    alerts,
    existingTalk,
    recentSnow: String(req.query.recent_snow || '') === '1'
  });
  feed.location.defaulted = Boolean(loc.defaulted);
  feed.location.unresolved = Boolean(loc.unresolved);
  feed.alerts = alerts;
  res.set('Cache-Control', 'private, max-age=300');
  res.json(feed);
});

module.exports = router;
