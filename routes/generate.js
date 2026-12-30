// routes/generate.js — DayHop V2
// Orchestrates: candidate gathering (services/candidates.js: geocode →
// weather → real venue/activity/event sources, deduped and relevance-
// ranked) → Grok selects & explains. Degrades gracefully: if NO grounding
// sources are available at all, falls back to ungrounded Grok generation
// so the app still works in pure-dev mode with just a Grok key.

const express = require('express');
const router = express.Router();

const grok = require('../services/grok');
const analytics = require('../services/analytics');
const { entitlementsFor } = require('../services/entitlements');
const {
  gatherCandidates, sanitizeCoords, shortAddress, fallbackIdea, parseDateWindow, normalizeCostTier, DEFAULT_CITY
} = require('../services/candidates');
const { formatRange } = require('../services/spotlight');
const { enrichIdeaImages } = require('../services/ideaPhotos');
const { describeConstraints } = require('../services/constraints');
const { BoundedCache } = require('../services/boundedCache');

// One "near me" radius for every source when the user shares a location.
const NEAR_ME_KM = 60;

// Who is asking, for usage limits + analytics: authenticated user id, else
// the caller's IP. The client's self-issued guest id must never be the
// limit key — rotating it per request would reset the free-tier counter —
// so it rides along only as analytics metadata (guestIdFor).
function ownerKeyFor(req) {
  if (req.user && req.user.id) return req.user.id;
  return `ip-${req.ip}`;
}

function guestIdFor(req) {
  const guest = req.body && req.body.owner_id;
  return (typeof guest === 'string' && guest.trim()) ? guest.trim().slice(0, 80) : undefined;
}

// Result cache — same idea as /api/browse's. The whole payload is a pure
// function of (prompt, place, mode, filter, dates), so identical requests
// within the window skip the entire pipeline INCLUDING the Grok call. Only
// healthy grounded results are cached (a degraded/fallback payload must not
// get pinned for 15 minutes). Cache hits are served before the free-tier
// gate and don't record prompt_generated: no Grok spend, no quota burn.
const GEN_CACHE_TTL_MS = 15 * 60 * 1000;
const GEN_CACHE_MAX = 60;
const genCache = new BoundedCache({ maxEntries: GEN_CACHE_MAX, maxBytes: 8 * 1024 * 1024, ttlMs: GEN_CACHE_TTL_MS });

// ---------- Two-phase generate ----------
// The ranked candidate pool is fully card-shaped BEFORE Grok runs — so a
// client sending { fast: true } gets real cards as soon as the gather
// finishes (~3-8s), plus a job token. Grok curation + full photo
// enrichment continue in the background; GET /api/generate/result/:job
// serves the curated payload when it lands and the client swaps it in.
// The old single-response flow (no `fast` flag) is untouched.
const crypto = require('crypto');
const JOB_TTL_MS = 5 * 60 * 1000;
const JOB_MAX = 200;
const jobs = new Map(); // job -> { at, payload|null, failed? }

function pruneJobs() {
  const now = Date.now();
  for (const [k, v] of jobs) {
    if (now - v.at > JOB_TTL_MS) jobs.delete(k);
  }
  while (jobs.size >= JOB_MAX) jobs.delete(jobs.keys().next().value);
}

function genCacheKey(prompt, location, coords, mode, filter, dateWindow, eventKeyword) {
  const normPrompt = String(prompt).toLowerCase().replace(/\s+/g, ' ').trim();
  const grid = coords
    ? `${Math.round(coords.lat * 50) / 50},${Math.round(coords.lng * 50) / 50}`
    : '';
  const dateKey = dateWindow ? `${dateWindow.start}..${dateWindow.end}` : '';
  return `${normPrompt}|${String(location).toLowerCase()}|${grid}|${mode}|${filter || ''}|${dateKey}|${eventKeyword || ''}`;
}

router.post('/', async (req, res) => {
  // Frontend's GTA picker sends `city`; older clients may send `location`.
  // `event_keyword` (optional) narrows the event connectors, e.g. "world cup".
  // `mode` is the R&R/Adventure toggle; anything unrecognized falls back to R&R.
  const { prompt, filter, location, city, event_keyword, date, date_end } = req.body || {};
  const mode = grok.normalizeMode(req.body && req.body.mode);
  // "Date aware" picker (optional): a single day or a range, Toronto-local
  // YYYY-MM-DD. Left unset, DayHop plans for "any day" as before.
  const dateWindow = parseDateWindow(date, date_end);

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({
      error: 'MISSING_PROMPT',
      message: 'Tell us what kind of day you want — a sentence is enough.'
    });
  }
  if (prompt.length > 600) {
    return res.status(400).json({
      error: 'PROMPT_TOO_LONG',
      message: 'Keep your request under 600 characters.'
    });
  }

  // Capped: this string flows into geocoding calls and the cache key — an
  // unbounded value is a cheap cache-poisoning / log-noise vector.
  const targetLocation = ((location && location.trim()) || (city && city.trim()) || DEFAULT_CITY).slice(0, 120);
  const eventKeyword = typeof event_keyword === 'string' ? event_keyword.trim().slice(0, 80) : '';
  const userCoords = sanitizeCoords(req.body && req.body.coords);
  const ownerKey = ownerKeyFor(req);

  // Identical request inside the cache window: the whole pipeline is skipped.
  const cacheKey = genCacheKey(prompt, targetLocation, userCoords, mode, filter, dateWindow, eventKeyword);
  const cacheHit = genCache.get(cacheKey);
  if (cacheHit && Date.now() - cacheHit.at < GEN_CACHE_TTL_MS) {
    return res.json(cacheHit.payload);
  }

  // The candidate fan-out starts immediately; the free-tier gate resolves in
  // parallel and is enforced before any Grok spend. A gated request wastes
  // one gather (rare), an allowed one saves the gate's full serial latency.
  // A typed request: a source's guaranteed pool slots go only to candidates
  // that answer it. With the user's location shared, "near me" is held to one
  // cap for every source (60 km, the wildcard radius), and anything that still
  // cannot be placed after geocoding is left out instead of shelved as
  // "Distance unknown".
  const gatherOpts = Object.assign({ diversityFloor: 'gated' },
    userCoords ? { nearMeKm: NEAR_ME_KM, requireDistance: true } : {});
  const gatherPromise = gatherCandidates(prompt, targetLocation, eventKeyword, filter, userCoords, mode, dateWindow, gatherOpts);
  gatherPromise.catch(() => {}); // handled below; a gated early-return must not leave an unhandled rejection

  // Free-tier daily limit (entitlements resolve to unlimited for Pro and for
  // pre-Stripe preview mode). Any gate error fails open — the paywall must
  // never break the product. The two lookups are independent — run together.
  try {
    const [ent, usedToday] = await Promise.all([
      entitlementsFor(req.user),
      analytics.countToday('prompt_generated', ownerKey)
    ]);
    if (ent.daily_generates != null && usedToday >= ent.daily_generates) {
      return res.status(402).json({
        error: 'UPGRADE_REQUIRED',
        feature: 'generate',
        message: `That's all ${ent.daily_generates} free plans for today — tomorrow brings ${ent.daily_generates} more, or Pro plans as much as you dream.`,
        limit: ent.daily_generates
      });
    }
  } catch (err) {
    console.warn('[generate] pro-gate check failed (allowing):', err.message);
  }

  try {
    const { candidates, weather, usedGrounding, resolvedCity, advisories, advisoriesStatus, constraints } =
      await gatherPromise;
    const hardConstraints = describeConstraints(constraints);
    const cityForGrok = resolvedCity || targetLocation;
    const dateHint = dateHintFor(dateWindow);

    const basePayload = {
      grounded: usedGrounding,
      weather: weather || null,
      advisories: advisories || [],
      advisories_status: advisoriesStatus || 'unavailable',
      near: userCoords ? resolvedCity || null : null,
      date_window: dateWindow || null,
      // Optional: what the feed was filtered by, for the results header.
      constraints: hardConstraints ? { summary: hardConstraints, age: constraints.age, activity: constraints.activity } : undefined
    };
    // Campaign attribution rides along (sanitized) so the acquisition rollup
    // can answer "did that ad click ever reach the product loop".
    const utm = analytics.sanitizeAttrib(req.body && req.body.attrib);
    const recordGenerate = (degraded, count, phase) => analytics.recordEvent({
      type: 'prompt_generated',
      ownerKey,
      meta: { grounded: usedGrounding, degraded, mode, city: cityForGrok, ideas: count, phase, guest_id: guestIdFor(req), utm: utm || undefined }
    });
    const cachePayload = (payload, degraded) => {
      if (usedGrounding && !degraded && payload.ideas.length) {
        genCache.set(cacheKey, { at: Date.now(), payload });
      }
    };
    const curatedArgs = {
      prompt, filter, mode, city: cityForGrok, candidates, weather, advisories, dateHint, userCoords, hardConstraints
    };

    // Two-phase: answer NOW with the ranked pool, curate in the background.
    if (usedGrounding && req.body && req.body.fast === true) {
      const poolIdeas = mergeWithCandidates(candidates.slice(0, 20).map(fallbackIdea), candidates);
      // Quick photo pass for the above-the-fold cards only — the background
      // phase finishes the rest.
      await enrichIdeaImages(poolIdeas.slice(0, 10), { city: cityForGrok, coords: userCoords });
      const job = crypto.randomUUID();
      pruneJobs();
      jobs.set(job, { at: Date.now(), payload: null });
      res.json(Object.assign({}, basePayload, {
        ideas: poolIdeas, phase: 'fast', job, generated_at: new Date().toISOString()
      }));

      buildCuratedIdeas(curatedArgs)
        .then(({ ideas, degraded }) => {
          const payload = Object.assign({}, basePayload, {
            ideas, degraded: degraded || undefined, generated_at: new Date().toISOString()
          });
          jobs.set(job, { at: Date.now(), payload });
          cachePayload(payload, degraded);
          recordGenerate(degraded, ideas.length, 'two_phase');
        })
        .catch(err => {
          console.warn('[generate] curated phase failed (pool feed stands):', err.message);
          jobs.set(job, { at: Date.now(), payload: null, failed: true });
          recordGenerate(true, poolIdeas.length, 'two_phase_failed');
        });
      return;
    }

    let ideas;
    let degraded = false;
    if (usedGrounding) {
      ({ ideas, degraded } = await buildCuratedIdeas(curatedArgs));
    } else {
      ideas = await grok.generateIdeas({ prompt, filter, mode, city: cityForGrok });
      await enrichIdeaImages(ideas, { city: cityForGrok, coords: userCoords });
    }

    recordGenerate(degraded, ideas.length, 'single');

    const payload = Object.assign({}, basePayload, {
      ideas,
      degraded: degraded || undefined,
      generated_at: new Date().toISOString()
    });
    cachePayload(payload, degraded);
    res.json(payload);
  } catch (err) {
    handleGrokError(err, res);
  }
});

// Curated phase, shared by the single-response flow and the two-phase
// background job: Grok selection (photo warmup concurrent — every idea Grok
// can pick comes from `candidates`, so by merge time the photos are already
// attached), merge, "more finds", residual photo enrichment.
async function buildCuratedIdeas({ prompt, filter, mode, city, candidates, weather, advisories, dateHint, userCoords, hardConstraints }) {
  const photoWarmup = enrichIdeaImages(candidates.slice(0, 16), { city, coords: userCoords })
    .catch(() => {});
  let selected = null;
  let degraded = false;
  try {
    selected = await grok.generateGroundedIdeas({
      prompt, filter, mode, city,
      candidates: candidates.map(toGrokCandidate),
      weather, advisories, dateHint, hardConstraints
    });
  } catch (err) {
    // We already hold a relevance-ranked pool of real places — serve the
    // top of it directly rather than failing the whole feed because the
    // AI selection step timed out or misbehaved.
    if (err.code === 'GROK_NOT_CONFIGURED' || err.code === 'INVALID_INPUT') throw err;
    console.warn('[generate] Grok selection failed, serving ranked candidates directly:', err.message);
    degraded = true;
  }
  await photoWarmup;
  let ideas;
  if (selected) {
    ideas = mergeWithCandidates(selected, candidates);
    // Grok curates the headliners; the rest of the quality-gated,
    // relevance-ranked pool is real material we already paid to fetch —
    // surface it below the picks instead of throwing it away.
    ideas = appendMoreFinds(ideas, candidates);
  } else {
    ideas = mergeWithCandidates(candidates.slice(0, 20).map(fallbackIdea), candidates);
  }
  // Residual pass: anything the warmup didn't reach (more-finds tail,
  // beyond-top-16 picks) — small after the warmup, not the main photo bill.
  await enrichIdeaImages(ideas, { city, coords: userCoords });
  return { ideas, degraded };
}

// Two-phase pickup: 202 while the curated build runs, the payload when it
// lands, a soft failed flag when it errored (the client keeps the pool).
router.get('/result/:job', (req, res) => {
  const entry = jobs.get(String(req.params.job || ''));
  if (!entry || Date.now() - entry.at > JOB_TTL_MS) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown or expired job.' });
  }
  if (entry.failed) return res.json({ failed: true });
  if (!entry.payload) return res.status(202).json({ pending: true });
  res.json(entry.payload);
});

// Plain-language nudge for Grok — so a future-dated plan doesn't read like
// "today", and so it can weigh whether a dated event actually falls in the
// requested window.
function dateHintFor(dateWindow) {
  if (!dateWindow) return '';
  const range = formatRange(dateWindow);
  return dateWindow.start === dateWindow.end
    ? `The user is planning this for ${range} — write "why" copy accordingly (not "today" unless that date is today), and only treat dated events as a fit if they fall on that day.`
    : `The user is planning this for ${range} — write "why" copy accordingly, and only treat dated events as a fit if they fall within that range.`;
}

// The best of the ranked pool that Grok did NOT pick, appended after the
// curated selection as "more finds". Capped at MAX_MORE_FINDS, and only
// candidates that matched the prompt (relevance.js stamps prompt_match) or
// were proven to meet its stated constraints (services/constraints.js: a
// playground found by its Places type need not repeat the prompt's words).
// Unknown-suitability candidates never ride in here. This used to pad every
// feed to 32 from the top of the pool whatever it was, so when Grok kept 12
// honest picks the other 20 slots filled with cafes, climbing gyms and
// library programs. Fewer good picks beats a padded feed. `more_find` lets
// the client keep them under their own labeled section in every sort.
const MAX_MORE_FINDS = 6;
function appendMoreFinds(ideas, candidates) {
  const used = new Set(ideas.map(i => String(i.id)));
  const extra = [];
  for (const c of candidates) {
    if (extra.length >= MAX_MORE_FINDS) break;
    if (used.has(String(c.id))) continue;
    if (!(c.prompt_match || c.constraint_fit === 'proven') || c.wildcard) continue;
    used.add(String(c.id));
    extra.push(Object.assign(fallbackIdea(c), { more_find: true }));
  }
  return extra.length ? ideas.concat(mergeWithCandidates(extra, candidates)) : ideas;
}

/**
 * Grok returns ideas referencing candidate ids — re-attach the real
 * booking_url / maps_url / rating data from the original candidate so
 * the frontend can link out to an actual bookable page or map listing.
 */
function mergeWithCandidates(selectedIdeas, candidates) {
  const byId = new Map(candidates.map(c => [String(c.id), c]));
  return selectedIdeas
    // A grounded idea whose id isn't in the pool is a hallucination —
    // drop it rather than showing an unverifiable card with no links.
    .filter(idea => byId.has(String(idea.id)))
    .map(idea => {
      const original = byId.get(String(idea.id));
      return Object.assign({}, idea, {
        booking_url: original.booking_url || null,
        maps_url: original.maps_url || null,
        website: original.website || null,
        rating: original.rating != null ? original.rating : null,
        open_now: original.open_now != null ? original.open_now : null,
        price_from: original.price_from != null ? original.price_from : null,
        currency: original.currency || null,
        // The source's tier or price first (real data), then Grok's reading
        // of the listing; null means unknown and the tile says "price varies".
        cost_tier: normalizeCostTier(original.cost_tier, original.price_from) || normalizeCostTier(idea.cost_tier, null),
        image_url: original.image_url || null,
        image_credit: original.image_credit || undefined,
        date: original.date || null,
        venue: original.venue || null,
        civic: original.civic === true || undefined,
        also_from: original.also_from || undefined,
        wow: original.wow === true || undefined,
        distance_km: original.distance_km != null ? original.distance_km : undefined
      });
    });
}

// Slim projection sent to Grok: enough signal to select and explain, but
// without URLs/coordinates/opening hours — keeps 60 candidates around the
// same token budget the old 40 full-fat ones used.
function toGrokCandidate(c) {
  return {
    id: c.id,
    source: c.source,
    title: c.title,
    category: c.category || null,
    description: c.description ? String(c.description).slice(0, 160) : null,
    venue: c.venue || null,
    area: shortAddress(c.address || c.location),
    date: c.date || null,
    cost_tier: c.cost_tier || null,
    price_from: c.price_from != null ? c.price_from : null,
    rating: c.rating != null ? c.rating : null,
    good_for_ages: c.good_for_ages || null,
    wow: c.wow === true || undefined,
    km_away: c.distance_km != null ? c.distance_km : undefined
  };
}


router.post('/plan', async (req, res) => {
  const { items, city } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      error: 'EMPTY_SHORTLIST',
      message: 'Add at least one idea to your shortlist before building a day plan.'
    });
  }

  // Multi-day trips (2-3 days) are a Pro feature; the tier's max_trip_days
  // is the gate. Unlike the daily limits this does NOT fail open on a gate
  // error — a Grok multi-day call costs real money, so unknown tier = free.
  const days = Math.min(Math.max(Number(req.body.days) || 1, 1), 3);
  if (days > 1) {
    const ent = await entitlementsFor(req.user).catch(() => null);
    if (!ent || days > ent.max_trip_days) {
      return res.status(402).json({
        error: 'UPGRADE_REQUIRED',
        feature: 'multi_day',
        message: 'Weekend and multi-day trips are a Pro feature. Go Pro to plan 2-3 day itineraries.'
      });
    }
  }

  const mode = grok.normalizeMode(req.body && req.body.mode);
  try {
    const plan = await grok.buildDayPlan({ items, city, days, mode });
    analytics.recordEvent({ type: 'plan_built', ownerKey: ownerKeyFor(req), meta: { stops: items.length, days, mode, guest_id: guestIdFor(req) } });
    // Ad-optimization signal: a finished plan is the product working. CAPI
    // is fail-soft and inert until META_* env vars exist.
    require('../services/metaPixel').sendEvent('PlanGenerated', {
      ip: req.ip,
      userAgent: req.get('user-agent'),
      sourceUrl: 'https://dayhop.quest/',
      customData: { city: city || undefined, mode }
    });
    res.json(plan);
  } catch (err) {
    handleGrokError(err, res);
  }
});

// ---------- Smart re-planning ----------
// POST /api/generate/replan { guide, instruction, city }
// Takes the CURRENT itinerary (self-contained guide shape: stops carry their
// full idea payloads) plus a natural-language adjustment ("it's raining",
// "make it kid-friendly"), gathers fresh real-venue candidates scoped to the
// instruction as swap material, and asks Grok to revise. Free tier gets
// FREE_DAILY_REPLANS per day; Pro is unlimited.

// Only these idea fields survive into swap-in stops (mirrors guides.js).
const REPLAN_IDEA_FIELDS = [
  'id', 'title', 'why', 'category', 'location', 'venue', 'date',
  'good_for_ages', 'duration_minutes', 'cost_tier', 'price_from', 'currency',
  'rating', 'image_url', 'booking_url', 'maps_url', 'website', 'source', 'distance_km'
];

router.post('/replan', async (req, res) => {
  const { guide, instruction, city } = req.body || {};
  const ownerKey = ownerKeyFor(req);

  if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
    return res.status(400).json({
      error: 'MISSING_INSTRUCTION',
      message: 'Tell DayHop what to change — "it\'s raining" is enough.'
    });
  }
  const stops = collectGuideStops(guide);
  if (!stops.length) {
    return res.status(400).json({
      error: 'MISSING_PLAN',
      message: 'Build a day plan first, then ask DayHop to tune it.'
    });
  }

  // Replan gate: free tier gets a daily taste, Pro is unlimited. Fails open
  // like the generate gate. The two lookups are independent — run together.
  try {
    const [ent, usedToday] = await Promise.all([
      entitlementsFor(req.user),
      analytics.countToday('plan_replanned', ownerKey)
    ]);
    if (ent.daily_replans != null && usedToday >= ent.daily_replans) {
      return res.status(402).json({
        error: 'UPGRADE_REQUIRED',
        feature: 'replan',
        message: `You've used today's free re-plan. Go Pro for unlimited smart re-planning.`,
        limit: ent.daily_replans
      });
    }
  } catch (err) {
    console.warn('[replan] pro-gate check failed (allowing):', err.message);
  }

  const targetLocation = (city && String(city).trim()) || guide.city || DEFAULT_CITY;
  const trimmedInstruction = instruction.trim().slice(0, 300);
  // Carries the plan's original "date aware" window forward so swap-ins stay
  // scoped to the same day/range being re-planned.
  const dateWindow = parseDateWindow(req.body.date, req.body.date_end);
  const dateHint = dateHintFor(dateWindow);

  try {
    // Fresh swap material scoped to the instruction (plus the plan's own
    // titles for context). Candidate gathering failing is fine — Grok can
    // still reorder/retime/remove with an empty pool.
    let candidates = [];
    let weather = null;
    let advisories = [];
    let advisoriesStatus = 'unavailable';
    try {
      const gathered = await gatherCandidates(
        trimmedInstruction, targetLocation, '', null, sanitizeCoords(req.body.coords),
        grok.normalizeMode(req.body.mode), dateWindow
      );
      candidates = gathered.candidates;
      weather = gathered.weather;
      advisories = gathered.advisories || [];
      advisoriesStatus = gathered.advisoriesStatus || 'unavailable';
    } catch (err) {
      console.warn('[replan] candidate gathering failed (re-planning without swaps):', err.message);
    }

    const revised = await grok.replanPlan({
      current: slimGuideForReplan(guide),
      instruction: trimmedInstruction,
      city: targetLocation,
      mode: grok.normalizeMode(req.body.mode),
      weather,
      advisories,
      dateHint,
      candidates: candidates.map(toGrokCandidate)
    });

    const merged = mergeReplan(revised, guide, candidates);
    if (!collectGuideStops(merged).length) {
      const err = new Error('Re-plan produced no usable stops');
      err.code = 'GROK_BAD_SHAPE';
      throw err;
    }

    analytics.recordEvent({
      type: 'plan_replanned',
      ownerKey,
      meta: { instruction: trimmedInstruction.slice(0, 80), city: targetLocation, stops: collectGuideStops(merged).length, guest_id: guestIdFor(req) }
    });

    res.json({
      guide: merged,
      change_summary: Array.isArray(revised.change_summary) ? revised.change_summary.slice(0, 6).map(s => String(s).slice(0, 200)) : [],
      weather: weather || null,
      advisories,
      advisories_status: advisoriesStatus
    });
  } catch (err) {
    handleGrokError(err, res);
  }
});

// All stops of a guide regardless of single-day (stops) or multi-day (days[].stops) shape.
function collectGuideStops(guide) {
  if (!guide || typeof guide !== 'object') return [];
  if (Array.isArray(guide.days)) return guide.days.flatMap(d => Array.isArray(d && d.stops) ? d.stops : []);
  return Array.isArray(guide.stops) ? guide.stops : [];
}

// What Grok needs to reason about the current plan — ids + human context,
// no URLs/images (token budget, and the model must not echo links anyway).
function slimGuideForReplan(guide) {
  const slimStop = (stop) => {
    const idea = (stop && stop.idea) || {};
    return {
      id: idea.id != null ? String(idea.id) : null,
      title: stop.title || idea.title || '',
      suggested_time: stop.suggested_time || '',
      note: stop.note || undefined,
      category: idea.category || null,
      location: idea.location || null,
      cost_tier: idea.cost_tier || null,
      duration_minutes: idea.duration_minutes || null,
      good_for_ages: idea.good_for_ages || null
    };
  };
  const out = {
    title: guide.title || '',
    city: guide.city || null,
    start_time: guide.start_time || '',
    notes: guide.notes || ''
  };
  if (Array.isArray(guide.days)) {
    out.days = guide.days.map((d, i) => ({
      day: i + 1,
      label: (d && d.label) || `Day ${i + 1}`,
      start_time: (d && d.start_time) || '',
      stops: (Array.isArray(d && d.stops) ? d.stops : []).map(slimStop)
    }));
  } else {
    out.stops = (guide.stops || []).map(slimStop);
  }
  return out;
}

// Rebuild a self-contained guide from Grok's revision: kept stops get their
// original idea payload back (by keep_id), swap-ins are built from the real
// candidate (by candidate_id). Stops referencing neither are hallucinations
// and get dropped.
function mergeReplan(revised, originalGuide, candidates) {
  const ideaById = new Map();
  for (const stop of collectGuideStops(originalGuide)) {
    const idea = stop && stop.idea;
    if (idea && idea.id != null) ideaById.set(String(idea.id), stop);
  }
  const candidateById = new Map(candidates.map(c => [String(c.id), c]));

  const rebuildStop = (stop) => {
    if (!stop || typeof stop !== 'object') return null;
    const keepId = stop.keep_id != null ? String(stop.keep_id) : null;
    const candId = stop.candidate_id != null ? String(stop.candidate_id) : null;
    let idea = null;
    let note = '';
    if (keepId && ideaById.has(keepId)) {
      const original = ideaById.get(keepId);
      idea = original.idea;
      note = original.note || '';
    } else if (candId && candidateById.has(candId)) {
      idea = ideaFromCandidate(candidateById.get(candId));
    } else {
      return null; // unverifiable stop — drop it
    }
    return {
      title: String(stop.title || idea.title || '').slice(0, 200),
      suggested_time: String(stop.suggested_time || '').slice(0, 60),
      transition_note: String(stop.transition_note || '').slice(0, 300),
      note,
      changed: stop.changed === true || undefined,
      idea
    };
  };

  const out = {
    title: String(revised.plan_title || originalGuide.title || 'Your day, mapped out').slice(0, 140),
    city: originalGuide.city || null,
    notes: String(revised.notes || '').slice(0, 1000)
  };
  if (Array.isArray(revised.days)) {
    out.days = revised.days.slice(0, 3).map((d, i) => ({
      label: String((d && d.label) || `Day ${i + 1}`).slice(0, 80),
      start_time: String((d && d.start_time) || '').slice(0, 40),
      notes: String((d && d.notes) || '').slice(0, 500),
      stops: (Array.isArray(d && d.stops) ? d.stops : []).map(rebuildStop).filter(Boolean)
    }));
  } else {
    out.start_time = String(revised.start_time || originalGuide.start_time || '').slice(0, 40);
    out.stops = (Array.isArray(revised.stops) ? revised.stops : []).map(rebuildStop).filter(Boolean);
  }
  return out;
}

// A gathered candidate rendered as a guide-stop idea (the swap-in path).
function ideaFromCandidate(c) {
  const idea = {};
  for (const key of REPLAN_IDEA_FIELDS) {
    if (c[key] != null && c[key] !== '') idea[key] = typeof c[key] === 'string' ? c[key].slice(0, 2000) : c[key];
  }
  if (!idea.why && c.description) idea.why = String(c.description).slice(0, 300);
  if (!idea.location) idea.location = c.venue || shortAddress(c.address || c.location) || '';
  return idea;
}

function handleGrokError(err, res) {
  if (err.code === 'GROK_NOT_CONFIGURED') {
    console.error('[generate] Grok API key missing');
    return res.status(503).json({
      error: 'AI_NOT_CONFIGURED',
      message: 'AI planning is temporarily unavailable. Please try again shortly.'
    });
  }
  if (err.code === 'INVALID_INPUT') {
    return res.status(400).json({ error: 'INVALID_INPUT', message: err.message });
  }
  if (err.code === 'ECONNABORTED' || /timeout/i.test(err.message || '')) {
    console.error('[generate] Grok timed out:', err.message);
    return res.status(504).json({
      error: 'AI_TIMEOUT',
      message: 'That took longer than usual — please try again.'
    });
  }
  if (err.code === 'GROK_BAD_SHAPE' || err.code === 'NO_CANDIDATES') {
    console.error('[generate] Unexpected Grok response/shape:', err.message);
    return res.status(502).json({
      error: 'AI_BAD_RESPONSE',
      message: 'We had trouble putting together ideas for that. Try rephrasing your request.'
    });
  }
  console.error('[generate] Unexpected error:', err.message);
  res.status(500).json({
    error: 'INTERNAL_ERROR',
    message: 'Something went wrong on our end. Please try again.'
  });
}

module.exports = router;
// Exported for the card-badge invariant test (test/ideaOpenNow.test.js) —
// pure function over candidate objects, no network.
module.exports.mergeWithCandidates = mergeWithCandidates;
// Exported for the planner-feed regression test (test/plannerFeed.test.js).
module.exports.appendMoreFinds = appendMoreFinds;
module.exports.MAX_MORE_FINDS = MAX_MORE_FINDS;
