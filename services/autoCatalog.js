// services/autoCatalog.js — DayHop V2 (discovery autopilot)
// The auto-add half of the discovery engine: verified new openings flow
// straight into the live catalog, Canada-wide, without waiting for a human
// paste. The trust contract survives because "verified" is earned, not
// assumed — a find auto-publishes ONLY when every configured verifier
// agrees it is a real, open, visitable place:
//
//   1. Google Places — closed-tag veto: a find is blocked ONLY when Google
//      explicitly lists the matched place as CLOSED_PERMANENTLY /
//      CLOSED_TEMPORARILY. No match (common for brand-new places) passes
//      through — with no enrichment data — and Grok decides.
//   2. Grok — editorial gate: a visitable attraction someone would put on
//      a day plan, not a store/salon/one-off/rumour. Hard gate.
//
// Published entries live beside data/curatedCatalog.js in every search
// (candidates.js merges entries() into catalogCandidates). Persistence:
// public.auto_catalog via the Supabase service key; without one, entries
// live in process memory until restart (fail-soft, same layering as the
// moderation ban list).

const maps = require('./googleMaps');
const { callGrok } = require('./grok');
const { regionVerdict } = require('./regionGate');
const { venueGateVerdict, looksLikeBarOrRestaurant } = require('./venueGates');
const dbClient = require('./db/client');
const curatedCatalog = require('../data/curatedCatalog');

// ---------- store ----------
const entriesById = new Map(); // id -> catalog-shaped entry
const ENTRIES_MAX = 2000; // same bound as DB hydration; long-lived process must not grow past it
function rememberEntry(entry) {
  entriesById.delete(entry.id);
  rememberEntry(entry);
  while (entriesById.size > ENTRIES_MAX) entriesById.delete(entriesById.keys().next().value);
}

function hasServiceKey() {
  return dbClient.status().service_key === true;
}

// Hydration from the DB. entries() consumes it fire-and-forget (the
// candidates pipeline is synchronous and tolerates eventual consistency,
// like the ban list); processFinds AWAITS it so the dedupe pass in a fresh
// process can't race the load and re-verify already-published finds.
let loadPromise = null;
function loadFromDb() {
  if (loadPromise) return loadPromise;
  if (!hasServiceKey()) { loadPromise = Promise.resolve(); return loadPromise; }
  loadPromise = dbClient.getClient().from('auto_catalog').select('*').eq('status', 'active').limit(2000)
    .then(({ data, error }) => {
      if (error) throw error;
      for (const row of data || []) {
        if (row.entry && row.entry.id) rememberEntry(row.entry);
      }
      if (data && data.length) console.log(`[auto-catalog] loaded ${data.length} published entr${data.length === 1 ? 'y' : 'ies'}`);
    })
    .catch(err => console.warn('[auto-catalog] load failed (memory-only until restart):', err.message));
  return loadPromise;
}

function entries() {
  loadFromDb();
  return [...entriesById.values()];
}

async function persist(entry, verification) {
  rememberEntry(entry);
  if (!hasServiceKey()) {
    console.warn(`[auto-catalog] "${entry.title}" added in memory only (no service key — lost on restart)`);
    return;
  }
  try {
    const { error } = await dbClient.getClient()
      .from('auto_catalog')
      .upsert({ id: entry.id, entry, verification, status: 'active' }, { onConflict: 'id' });
    if (error) throw error;
  } catch (err) {
    console.warn('[auto-catalog] persist failed (kept in memory):', err.message);
  }
}

// ---------- dedupe ----------
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function alreadyKnown(name) {
  const key = normName(name);
  if (!key) return true;
  for (const e of curatedCatalog) {
    if (normName(e.title) === key || normName(e.venue) === key) return true;
  }
  for (const e of entriesById.values()) {
    if (normName(e.title) === key || normName(e.venue) === key) return true;
  }
  return false;
}

// ---------- verifier 1: Google Places (closed-tag veto) ----------
// Blocks ONLY when Google explicitly tags the matched place as closed.
// No match, no key, or a failed lookup all pass through (place: null) —
// the editorial gate still stands between the find and the catalog, and a
// brand-new opening often isn't on Google yet.
async function googleVerdict(item) {
  if (!process.env.GOOGLE_MAPS_API_KEY) {
    return { pass: true, place: null, note: 'Maps not configured — no closed-tag check possible' };
  }
  try {
    // Identity + open/closed is all the veto needs — the Pro-tier lite
    // search costs a fifth of the Enterprise mask and has 5× the free tier.
    // (rating/rating_count on the stored place are null as a result; the
    // catalog display already tolerates that.)
    const places = await maps.searchPlacesLite({
      query: `${item.name}, ${item.area || 'Canada'}`, maxResults: 3
    });
    const want = normName(item.name).split(' ').filter(w => w.length > 2);
    const match = places.find(p => {
      const got = new Set(normName(p.title).split(' '));
      const hits = want.filter(w => got.has(w)).length;
      return want.length > 0 && (hits >= Math.min(2, want.length) || hits / want.length >= 0.5);
    });
    if (!match) {
      return { pass: true, place: null, note: 'no Places match — allowed through, Grok decides' };
    }
    if (match.business_status && match.business_status !== 'OPERATIONAL') {
      return { pass: false, reason: `Google lists it as ${match.business_status}` };
    }
    return {
      pass: true,
      place: {
        place_id: match.place_id,
        title: match.title, address: match.address, maps_url: match.maps_url,
        rating: match.rating, rating_count: match.rating_count,
        lat: match.lat, lng: match.lng,
        image_url: match.image_url, business_status: match.business_status
      }
    };
  } catch (err) {
    return { pass: true, place: null, note: `Places lookup failed (${err.message}) — allowed through` };
  }
}

// ---------- verifier 1b: venue gates (founder rule, 2026-09-07) ----------
// A restaurant or bar find needs a patio and a food identity to publish —
// the same two rules the live feed applies (services/venueGates.js). The
// lite Places search above carries no types/patio flag, so a bar/restaurant-
// looking find buys ONE full Places record (Enterprise + Atmosphere SKU,
// ~US$0.04) to learn them; anything else skips the call. Unknown = no patio.
async function venueVerdict(item, place) {
  const draft = item.draft || {};
  const c = {
    title: item.name, description: [item.summary, draft.description].filter(Boolean).join(' '),
    kind: item.kind, category: draft.category,
    tags: Array.isArray(draft.tags) ? draft.tags : [],
    types: [], outdoor_seating: null
  };
  if (!looksLikeBarOrRestaurant(c)) return { pass: true, note: 'not a bar/restaurant' };
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      const found = await maps.searchPlaces({
        query: `${item.name}, ${item.area || 'Ontario'}`,
        lat: place && place.lat, lng: place && place.lng, radiusMeters: 30000, maxResults: 1
      });
      const full = (found || [])[0];
      if (full) { c.types = full.types || []; c.outdoor_seating = full.outdoor_seating; }
    } catch (err) { /* fall through — unknown counts as no patio */ }
  }
  const verdict = venueGateVerdict(c);
  return verdict.pass
    ? { pass: true, note: c.outdoor_seating === true ? 'patio confirmed by Google' : 'outdoor space in the copy' }
    : { pass: false, reason: verdict.reason };
}

// ---------- editorial prompt ----------
function verdictPrompt(item, place) {
  return `You are verifying a candidate entry for DayHop, a Canadian day-planning app. Only real, open (or imminently opening), physical, visitable attractions, venues, parks, or experiences belong — something a person would genuinely put on a day out. REJECT: ordinary retail or services (hair salons, phone shops, clinics), one-off or single-night events, closures, rumours or vague plans, real-estate/transit news, and anything outside Canada. Be conservative: when unsure, reject.

CANDIDATE (extracted from a local news article):
${JSON.stringify({
    name: item.name, area: item.area, kind: item.kind,
    summary: item.summary, opened_hint: item.opened_hint,
    article: item.article && { title: item.article.title, source: item.article.source }
  })}

GOOGLE PLACES MATCH: ${place ? JSON.stringify(place) : 'none'}

Respond with JSON only, no markdown fences: {"legit": true or false, "reason": "one short sentence, max 120 chars"}`;
}

// ---------- verifier 2: Grok ----------
async function grokVerdict(item, place) {
  try {
    const parsed = await callGrok([
      { role: 'system', content: 'You are a strict verification judge. Respond with JSON only.' },
      { role: 'user', content: verdictPrompt(item, place) }
    ], { temperature: 0 });
    if (parsed && typeof parsed.legit === 'boolean') {
      return { pass: parsed.legit, reason: String(parsed.reason || '').slice(0, 160) };
    }
    return { pass: false, reason: 'Grok returned an unusable verdict' };
  } catch (err) {
    return { pass: false, reason: `Grok verification failed: ${err.message}` };
  }
}

// ---------- entry assembly ----------
function buildEntry(item, place) {
  const entry = Object.assign({}, item.draft);
  entry.id = String(entry.id || 'cur-new-opening').replace(/^cur-/, 'auto-');
  if (place && place.place_id) entry.place_id = place.place_id; // dedupe key across scans
  if (place) {
    if (place.maps_url) entry.maps_url = place.maps_url;
    if (place.rating != null) { entry.rating = place.rating; entry.rating_count = place.rating_count; }
    if (place.lat != null && place.lng != null) { entry.lat = place.lat; entry.lng = place.lng; }
    if (place.image_url) entry.image_url = place.image_url;
  }
  // The scan already paid for the social-buzz score (news/Reddit/YouTube) —
  // keep it. The surprise feed's buzz shelf that used to rank by it is gone
  // (replaced by Talk of the town), but the admin Discovery inbox still shows
  // the score, and it costs nothing to carry on an entry already being written.
  if (item.buzz && Number.isFinite(Number(item.buzz.score))) {
    entry.buzz_score = Math.round(Number(item.buzz.score));
  }
  // Auto-adds come from opening-flavored headlines ≤45 days old — today is a
  // fair opened_at, and it powers the "Just opened" shelf + freshness decay.
  entry.opened_at = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
  entry.auto = true;
  entry.source_url = (item.article && item.article.url) || null;
  return entry;
}

/**
 * Verify one drafted find; publish it if the chain agrees. Returns the
 * annotation stored on the inbox item so the admin sees what happened.
 */
async function verifyAndAdd(item) {
  if (!item || !item.draft) return { added: false, status: 'no_draft' };
  if (alreadyKnown(item.name)) return { added: false, status: 'already_in_catalog' };

  const google = await googleVerdict(item);
  if (!google.pass) {
    // Only path here: Google explicitly tags the place as closed.
    return { added: false, status: 'rejected', checks: { google: google.reason } };
  }
  // Place-level dedupe: Grok extracts slightly different names for the same
  // attraction across scans ("DareDeviler" vs "DareDevil Coaster"), which
  // name matching can't catch — the Google place_id both matched can.
  if (google.place && google.place.place_id) {
    for (const e of entriesById.values()) {
      if (e.place_id && e.place_id === google.place.place_id) {
        return { added: false, status: 'already_in_catalog' };
      }
    }
  }
  // Geography gate (services/regionGate.js): DayHop serves day trips from
  // the GTA — a verified-open, verified-legit find in Golden B.C. still
  // doesn't belong in the catalog. Runs before the Grok verdict so
  // out-of-region finds never cost a verification call.
  const region = regionVerdict({
    lat: google.place && google.place.lat,
    lng: google.place && google.place.lng,
    text: [item.area, item.draft && item.draft.location, google.place && google.place.address]
      .filter(Boolean).join(' | ')
  });
  if (!region.pass) {
    return { added: false, status: 'rejected', checks: { google: 'ok', region: region.reason } };
  }

  // Venue gates: no restaurant without a patio, nothing drinking-only.
  // Before the Grok verdict so a rejected bar never costs an LLM call.
  const venue = await venueVerdict(item, google.place);
  if (!venue.pass) {
    return { added: false, status: 'rejected', checks: { google: 'ok', region: 'ok', venue: venue.reason } };
  }

  const grok = await grokVerdict(item, google.place);
  if (!grok.pass) {
    return { added: false, status: 'rejected', checks: { google: 'ok', grok: grok.reason } };
  }

  const entry = buildEntry(item, google.place);
  const verification = {
    google: google.place || google.note || 'ok',
    venue: venue.note || 'ok',
    grok: grok.reason || 'ok',
    verified_at: new Date().toISOString()
  };
  await persist(entry, verification);
  console.log(`[auto-catalog] published: ${entry.title} (${entry.location})`);
  return { added: true, status: 'published', entry_id: entry.id, checks: verification };
}

/**
 * Run the autopilot over a scan's drafted finds (mutates each item with an
 * `auto` annotation for the admin inbox). Concurrency-limited; one find
 * failing never stops the rest.
 */
// Publish cap: the verification chain consumes third-party text (local
// media, Reddit) that an outsider can author — a crafted campaign that
// slips past both gates must not be able to flood the live catalog in one
// run. Everything over the cap stays in the inbox as capped_for_review;
// the operator email below is the human eye the pipeline otherwise lacks.
const MAX_AUTO_PUBLISH_PER_RUN = Number(process.env.AUTO_PUBLISH_CAP || 5);

function reportRun(published, capped) {
  if (!published.length && !capped.length) return;
  const lines = [];
  if (published.length) {
    lines.push('Auto-published into the live catalog:');
    for (const it of published) lines.push('  - ' + it.name + (it.area ? ' (' + it.area + ')' : ''));
  }
  if (capped.length) {
    lines.push('', 'Held back (over the per-run cap of ' + MAX_AUTO_PUBLISH_PER_RUN + ') — review in the admin inbox:');
    for (const it of capped) lines.push('  - ' + it.name + (it.area ? ' (' + it.area + ')' : ''));
  }
  lines.push('', 'Every entry above passed Google + Grok verification. Pull anything that looks wrong from the admin catalog panel.');
  require('./email').sendEmail({
    to: process.env.OPERATOR_REPORT_TO || 'dayhopadmin@gmail.com',
    subject: 'DayHop autopilot: ' + published.length + ' published' + (capped.length ? ', ' + capped.length + ' held for review' : ''),
    text: lines.join('\n')
  }).catch(() => {});
}

async function processFinds(items) {
  await loadFromDb(); // dedupe must see everything already published
  const CONCURRENCY = 2;
  let next = 0;
  let publishedCount = 0;
  const published = [];
  const capped = [];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        if (publishedCount >= MAX_AUTO_PUBLISH_PER_RUN) {
          item.auto = { added: false, status: 'capped_for_review' };
          capped.push(item);
          continue;
        }
        item.auto = await verifyAndAdd(item);
        if (item.auto && item.auto.added) {
          publishedCount++;
          published.push(item);
        }
      } catch (err) {
        item.auto = { added: false, status: 'error', checks: { error: err.message } };
      }
    }
  }));
  reportRun(published, capped);
  return items;
}

module.exports = { entries, processFinds, verifyAndAdd, alreadyKnown };
