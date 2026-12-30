// services/winter.js - pure winter feed logic.
// Location is coarse by design: callers round coordinates before this layer
// and nothing here stores a point.
const { TALK_SOURCE_LABEL, TALK_SHELF, ANYWHERE_MISSIONS, POST_30_WEEKS, KNOWN_PLACES } = require('../data/winter');
const { haversineKm } = require('../data/tottHubs');

const GTA = { lat: 43.6532, lng: -79.3832 };
const GTA_TALK_RADIUS_KM = 120;
const DURATIONS = [2, 10, 30, 90];

function roundCoord(n) {
  return Math.round(Number(n) * 100) / 100;
}

function validPoint(lat, lng) {
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  return { lat: roundCoord(a), lng: roundCoord(b) };
}

function countryForPoint(point, explicit) {
  const c = String(explicit || '').trim().toUpperCase();
  if (c === 'US' || c === 'USA' || c === 'UNITED STATES') return 'US';
  if (c === 'CA' || c === 'CAN' || c === 'CANADA') return 'CA';
  if (!point) return 'CA';
  // Coarse border guard for the Great Lakes launch area. Manual country or
  // known-place lookup wins above; this only separates obvious US points
  // from GTA defaults so GTA cards never pose as local in the US.
  if (point.lat < 42.0) return 'US';
  if (point.lng < -83.5 && point.lat < 43.5) return 'US';
  if (point.lat < 43.3 && point.lng > -79.1) return 'US'; // Buffalo side of the lake
  return 'CA';
}

function unitsForCountry(country) {
  return country === 'US'
    ? { temperature: 'F', distance: 'mi', wind: 'mph' }
    : { temperature: 'C', distance: 'km', wind: 'km/h' };
}

function formatTemp(tempC, country) {
  if (!Number.isFinite(Number(tempC))) return null;
  return country === 'US' ? `${Math.round(Number(tempC) * 9 / 5 + 32)}°F` : `${Math.round(Number(tempC))}°C`;
}

function formatDistance(km, country) {
  if (!Number.isFinite(Number(km))) return null;
  if (country === 'US') return `${Math.max(1, Math.round(Number(km) * 0.621371))} mi`;
  return `${Math.max(1, Math.round(Number(km)))} km`;
}

function knownPlace(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  return KNOWN_PLACES.find(p => p.match.some(m => q === m || q.includes(m))) || null;
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function daysUntil(today, ymd) {
  return Math.round((Date.parse(`${ymd}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000);
}

function talkCards({ point, country, today, weather, existing = [] } = {}) {
  const day = today || new Date().toISOString().slice(0, 10);
  if (country === 'US') return [];
  const origin = point || GTA;
  if (haversineKm(origin, GTA) > GTA_TALK_RADIUS_KM) return [];

  const seen = new Set();
  const merged = [];
  for (const item of [...existing, ...TALK_SHELF]) {
    const key = normTitle(item.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return merged
    .filter(item => item.date_end >= day)
    .map(item => {
      const km = item.lat != null && item.lng != null ? haversineKm(origin, item) : null;
      const endsIn = daysUntil(day, item.date_end);
      const startsIn = daysUntil(day, item.date);
      const urgency = endsIn <= 2 ? 0 : startsIn <= 3 ? 1 : endsIn <= 5 ? 2 : 3;
      return {
        id: item.id || `talk-${normTitle(item.title).replace(/\s+/g, '-')}`,
        kind: 'talk_of_town',
        title: item.title,
        venue: item.venue || item.location || '',
        address: item.address || '',
        city: item.city || item.area || '',
        date: item.date,
        date_end: item.date_end,
        expires: item.date_end,
        cost_label: item.cost_label || item.cost_tier || 'Check before you go',
        dose_minutes: item.dose_minutes || 30,
        warm_finish: item.warm_finish || 'End somewhere warm on purpose.',
        why: item.description || item.why || '',
        safety: item.safety || null,
        distance_km: km == null ? null : Math.round(km * 10) / 10,
        distance_label: formatDistance(km, country),
        weather_fit: weatherFit(weather),
        source: 'Talk of the Town',
        source_label_internal: TALK_SOURCE_LABEL,
        freshness: 'stale-hourly',
        recheck_required: true,
        publishable: false,
        recheck_stamp: 'Recheck date, hours, ticket status, and weather before you go.',
        confidence: 'Seeded shelf. Recheck before posting or going.',
        add_to_plan_prompt: `Plan a winter outing to ${item.title} at ${item.venue || item.city || 'the venue'}, with a warm finish.`,
        _urgency: urgency,
        _rank: item.rank_seed || item.rank || 99,
        _endsIn: endsIn
      };
    })
    .filter(card => card.distance_km == null || card.distance_km <= GTA_TALK_RADIUS_KM)
    .sort((a, b) => a._urgency - b._urgency || a._rank - b._rank || a._endsIn - b._endsIn)
    .map(({ _urgency, _rank, _endsIn, ...card }) => card);
}

function weatherFit(weather) {
  if (!weather) return 'Check the forecast before you dress.';
  if (weather.is_rainy) return 'Wet snow or rain. Shorten the dose and protect feet.';
  if (Number(weather.feels_like_c) <= -15) return 'Bitter wind chill. Short dose, full layers, warm finish close by.';
  if (Number(weather.feels_like_c) <= -5) return 'Proper winter. Layers win.';
  return 'Mild for winter. Watch for slush and refreeze after dark.';
}

function classifySnowstorm({ alerts = [], weather = null, recentSnow = false } = {}) {
  const text = alerts.map(a => `${a.title || ''} ${a.event || ''} ${a.message || ''}`).join(' ').toLowerCase();
  const hasWarning = /winter storm warning|blizzard warning|snow squall warning|winter weather warning/.test(text) ||
    alerts.some(a => a.severity === 'warning' || a.severity === 'danger');
  const hasWatch = /winter storm watch|blizzard watch|snow squall watch|winter weather advisory|snowfall warning|special weather statement/.test(text) ||
    alerts.some(a => a.severity === 'caution');
  if (hasWarning) return snowstormState('warning');
  if (hasWatch) return snowstormState('watch');
  if (recentSnow) return snowstormState('after');
  if (weather && /snow/i.test(`${weather.condition || ''} ${weather.description || ''}`)) return snowstormState('watch');
  return snowstormState('normal');
}

function snowstormState(state) {
  const states = {
    normal: {
      state: 'normal',
      title: 'No snowstorm mode right now',
      body: 'Keep the blanket in the car anyway. Winter rewards the prepared and bores the lucky.',
      actions: ['Check wind chill, not just temperature.', 'Stage jacket, hat, gloves, and boots by the door.', 'Pick the warm finish before you leave.']
    },
    watch: {
      state: 'watch',
      title: 'Snowstorm is coming',
      body: 'Prepare before the first flakes make decisions for you.',
      actions: [
        'Blanket in the car, plus shovel, traction aid, scraper, extra hat, gloves, socks, snacks, water, flashlight, power bank, and meds.',
        'Fuel or charge up. Tell someone your route if travel cannot wait.',
        'Delay non-essential travel. Move the outing earlier, shorter, or closer to home.'
      ]
    },
    warning: {
      state: 'warning',
      title: 'Snowstorm warning. Stay put if you can.',
      body: 'The brave move is not driving into it. Make home the base and let the storm spend itself.',
      actions: [
        'Stay home if you can. If stranded, stay with the vehicle unless shelter is visible and close.',
        'Clear the tailpipe before running the engine. Run heat in short intervals and crack a window for fresh air.',
        'Be visible, keep moving arms and legs, and avoid heavy shovelling or pushing in bitter cold.'
      ]
    },
    after: {
      state: 'after',
      title: 'After the storm: catch the soft snow',
      body: 'The best window is first safe daylight after snowfall ends, before sun crust, refreeze, and foot traffic pack it down.',
      actions: [
        'Shaded and north-facing snow stays softer longer. Plow berms are not play snow.',
        'Avoid roof snow, ice dams, hidden ice, and all lake or river ice.',
        'Shovel in small loads, push more than lift, switch sides, take breaks, and stop for chest pain, breathlessness, or dizziness.'
      ]
    }
  };
  return states[state] || states.normal;
}

function missionCards(duration) {
  const chosen = DURATIONS.includes(Number(duration)) ? Number(duration) : 10;
  return ANYWHERE_MISSIONS.map(m => ({
    kind: 'anywhere_mission',
    title: m.title,
    dose_minutes: m.minutes,
    why: m.body,
    warm_finish: m.warm_finish,
    selected: m.minutes === chosen,
    confidence: 'Anywhere mission. No venue hours claimed.',
    add_to_plan_prompt: `Plan a ${m.minutes} minute winter outing near me: ${m.title}. Include a warm finish.`
  }));
}

function buildFeed({ point, country, city, label, timezone, duration, today, weather, alerts, existingTalk, recentSnow } = {}) {
  const c = countryForPoint(point, country);
  const units = unitsForCountry(c);
  const talk = talkCards({ point, country: c, today, weather, existing: existingTalk });
  return {
    lockup: {
      headline: "Let's Get Outside This Winter",
      subhead: 'How cold-country people learn to love the season.',
      support: 'What the coldest countries can teach us about loving winter.',
      rule: 'One jacket. Once a day.',
      signoff: 'We outside. All winter.'
    },
    location: {
      label: label || city || (c === 'US' ? 'United States' : 'Toronto and the GTA'),
      city: city || null,
      country: c,
      timezone: timezone || (c === 'US' ? 'America/New_York' : 'America/Toronto'),
      coarse: true,
      stored_precise: false
    },
    units,
    weather: weather ? {
      condition: weather.condition || null,
      description: weather.description || '',
      temp_label: formatTemp(weather.temp_c, c),
      feels_like_label: formatTemp(weather.feels_like_c, c),
      wind_label: Number.isFinite(Number(weather.wind_kph))
        ? (c === 'US' ? `${Math.round(Number(weather.wind_kph) * 0.621371)} mph` : `${Math.round(Number(weather.wind_kph))} km/h`)
        : null
    } : null,
    snowstorm: classifySnowstorm({ alerts, weather, recentSnow }),
    talk_of_town: talk,
    missions: missionCards(duration),
    blogs: [
      { slug: 'how-cold-country-people-learn-to-love-winter', title: 'How Cold-Country People Learn to Love Winter', href: '/blog/how-cold-country-people-learn-to-love-winter' },
      { slug: 'snowstorm-is-coming-blanket-in-the-car', title: 'Snowstorm Is Coming: The Blanket-in-the-Car Checklist and the Soft-Snow Window After', href: '/blog/snowstorm-is-coming-blanket-in-the-car' },
      { slug: 'shovelling-without-wrecking-yourself', title: 'Shovelling Without Wrecking Yourself', href: '/blog/shovelling-without-wrecking-yourself' }
    ],
    challenge: {
      title: '30 days of leaving once',
      body: 'Two minutes counts. Ten minutes is standard. Five outing days out of seven wins the week.',
      post_30: POST_30_WEEKS
    },
    coverage_note: c === 'US'
      ? 'US local picks appear only when verified local data exists. Until then, DayHop gives anywhere winter missions and weather safety, not GTA places dressed as local.'
      : 'GTA Talk picks are seeded from the live shelf and stamped for recheck before posting or going.'
  };
}

module.exports = {
  GTA,
  GTA_TALK_RADIUS_KM,
  DURATIONS,
  validPoint,
  countryForPoint,
  unitsForCountry,
  formatTemp,
  formatDistance,
  knownPlace,
  talkCards,
  classifySnowstorm,
  snowstormState,
  missionCards,
  buildFeed
};
