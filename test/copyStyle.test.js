// test/copyStyle.test.js — the house copy rule (docs/copy-style-guide.md),
// checked against the actual rendered output of every customer-facing
// template in the codebase, not just written down as a policy. A dash in
// customer-facing copy fails this test, and this test is part of
// node --test, which every PR must pass before it merges. That is the
// enforcement mechanism behind "nothing is published without matching the
// standard": a coverage gap here is a gap in the standard itself, so any new
// customer-facing template belongs in this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { lint } = require('../services/copyStyle');

function assertNoViolations(text, label) {
  const violations = lint(text);
  assert.deepEqual(violations.map(v => v.detail), [], `${label} violates the house style`);
}

/** Strips HTML/CSS/JS comments before linting a static page: the rule
 * covers what a reader sees, not how the file talks to whoever edits it
 * next. */
function stripComments(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/** Drops <script> and <style> blocks entirely. CSS class names ("banner--sad")
 * and CSS custom properties ("--ink-soft") legitimately contain double
 * hyphens, and JS arithmetic ("i - mid") legitimately contains a spaced
 * single hyphen — both would false-positive the spaced-hyphen rule, which
 * was built for prose. Real copy in <script>-driven strings is covered by
 * the em/en dash check on the FULL file below, since those characters have
 * no legitimate use in code; only the spaced-hyphen check needs this
 * narrower, markup-only scope. */
function stripCodeBlocks(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
}

function assertNoDashChars(text, label) {
  const s = String(text || '');
  const found = [];
  if (s.includes('—')) found.push('em dash');
  if (s.includes('–')) found.push('en dash');
  assert.deepEqual(found, [], `${label} contains: ${found.join(', ')}`);
}

/** Strips JS comments from a whole source file (not just template output).
 * Only the em/en dash check runs against the result (see the app.js test
 * below): arithmetic like "Date.now() - startedAt" is real code throughout
 * this file and would false-positive the spaced-hyphen prose heuristic, so
 * that check is deliberately not run here. The `(^|[^:])` guard keeps a
 * "//" comment strip from eating "https://" inside a string literal. */
function stripJsComments(js) {
  return js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ---------- email templates ----------
const digest = require('../services/digest');
const tottDigest = require('../services/tottDigest');
const newsletter = require('../services/newsletter');
const outreach = require('../services/outreach');

const DIGEST_FIXTURE = {
  subject: 'test', weekendLabel: 'September 27', city: 'Toronto',
  weather: { description: 'Sunny', temp_c: 22, is_rainy: false, is_extreme_heat: false, is_extreme_cold: false },
  advisories: [{ title: 'Beach closure at Cherry Beach' }],
  picks: [{
    title: 'Riverdale Farm', venue: 'Riverdale Farm', location: 'Riverdale Farm',
    description: 'A working farm in the middle of the city, free to visit.',
    category: 'general', cost_tier: 'Free', good_for_ages: 'all ages',
    booking_url: null, maps_url: 'https://maps.example/riverdale'
  }]
};

test('digest.js (Thursday weekend brief): html and text have no dash punctuation', () => {
  assertNoViolations(digest.digestHtml(DIGEST_FIXTURE, 'test-token', null), 'digest.js digestHtml');
  assertNoViolations(digest.digestText(DIGEST_FIXTURE, 'test-token'), 'digest.js digestText');
});

test('digest.js: every weather-call sentence is clean too', () => {
  for (const flags of [
    { is_rainy: true }, { is_extreme_heat: true }, { is_extreme_cold: true }, {}
  ]) {
    const d = Object.assign({}, DIGEST_FIXTURE, { weather: Object.assign({ description: 'Cloudy', temp_c: 10 }, flags) });
    assertNoViolations(digest.digestHtml(d, 'test-token', null), `digest.js digestHtml (weather ${JSON.stringify(flags)})`);
  }
});

const TOTT_FIXTURE = {
  hubName: 'Toronto & the GTA',
  picks: [{
    id: 'tott-1', title: 'Etobicoke Ribfest', venue: 'Colonel Samuel Smith Park',
    location: 'Colonel Samuel Smith Park', description: 'Ribs, live music and a midway on the lake.',
    date: '2026-09-25', date_end: '2026-09-27', cost_tier: 'free',
    booking_url: null, maps_url: 'https://maps.example/ribfest'
  }]
};

test('tottDigest.js (Monday talk of the town): html and text have no dash punctuation', () => {
  assertNoViolations(tottDigest.digestHtml(TOTT_FIXTURE, 'test-token', null), 'tottDigest.js digestHtml');
  assertNoViolations(tottDigest.digestText(TOTT_FIXTURE, 'test-token'), 'tottDigest.js digestText');
});

// A published issue renders more than the fixtures above: the standout
// banner, hook lines, best-for chips, the web link and both share rows.
const enrichedPick = (p, standout) => Object.assign({}, p, { hook: 'A farm in the city, free all day.', best_for: ['Free', 'Toddlers'], standout });

test('published issues (standout, hooks, chips, share rows) have no dash punctuation', () => {
  const weekend = Object.assign({}, DIGEST_FIXTURE, { issueDate: '2026-11-05', picks: [enrichedPick(DIGEST_FIXTURE.picks[0], true), enrichedPick(DIGEST_FIXTURE.picks[0], false)] });
  const tott = Object.assign({}, TOTT_FIXTURE, { issueDate: '2026-11-09', picks: [enrichedPick(TOTT_FIXTURE.picks[0], true), enrichedPick(TOTT_FIXTURE.picks[0], false)] });
  assertNoViolations(digest.digestHtml(weekend, 'test-token', { issue: '2026-11-05', sid: 'x' }), 'digest.js published digestHtml');
  assertNoViolations(digest.digestText(weekend, 'test-token'), 'digest.js published digestText');
  assertNoViolations(tottDigest.digestHtml(tott, 'test-token', { issue: 'tott-2026-11-09', sid: 'x' }), 'tottDigest.js published digestHtml');
  assertNoViolations(tottDigest.digestText(tott, 'test-token'), 'tottDigest.js published digestText');
});

test('Go Now (/go): the page, share cards and status alert emails have no dash punctuation', () => {
  const routes = require('../routes/goNow');
  const goNow = require('../services/goNow');
  const { alertEmail } = require('../services/goAlerts');
  const strip = s => s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<svg[\s\S]*?<\/svg>/g, '');
  assertNoViolations(strip(routes.html({ base: 'https://dayhop.quest', title: 'Go Now', description: 'd', ogImage: 'x', canonical: '/go', lastCheck: 'Nov 3, 2026' })), 'goNow.js page');
  const geo = JSON.stringify({ type: 'Point', coordinates: [-79.38, 43.65] });
  const stops = [
    goNow.torontoPoint({ ASSET_ID: 1, AssetName: 'Test Park Washroom', LOCATION: 'Test Park', Status: '1', Reason: 'None', ACCESSIBLE_FEATURES: 'Entrance at Grade, Child Change Table', HOURS: '9 a.m. to 10 p.m.', geometry: geo }, '2026-11-03'),
    goNow.torontoPoint({ ASSET_ID: 2, AssetName: 'Closed Park Washroom', Status: '0', Reason: 'Closed for the Season', ACCESSIBLE_FEATURES: 'None', geometry: geo }, '2026-11-03')
  ];
  assertNoViolations(routes.cardSvg(null).replace(/<[^>]+>/g, ' '), 'goNow.js default card');
  for (const p of stops) {
    assertNoViolations(routes.cardSvg(p).replace(/<[^>]+>/g, ' '), `goNow.js card (${p.id})`);
    const m = alertEmail(p, 'tok');
    assertNoViolations(m.subject, `goAlerts.js subject (${p.id})`);
    assertNoViolations(m.text, `goAlerts.js text (${p.id})`);
    assertNoViolations(m.html, `goAlerts.js html (${p.id})`);
  }
});

test('Santa parades: the page body and every reminder email have no dash punctuation', () => {
  const { PARADES } = require('../data/santaParades2026');
  assertNoViolations(require('../routes/parades').bodyHtml('https://dayhop.quest', '2026-11-03').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ''), 'parades.js page body');
  const { reminderEmail } = require('../services/paradeReminders');
  for (const p of PARADES) {
    const m = reminderEmail(p, 'tok');
    assertNoViolations(m.subject, `parade reminder subject (${p.slug})`);
    assertNoViolations(m.text, `parade reminder text (${p.slug})`);
    assertNoViolations(m.html, `parade reminder html (${p.slug})`);
  }
});

test('routes/issues.js: the public issue page and its 404 have no dash punctuation', async () => {
  delete process.env.SUPABASE_SERVICE_KEY;
  const issueStore = require('../services/issueStore');
  await issueStore.saveIssue('tott', '2026-11-09', Object.assign({}, TOTT_FIXTURE, { picks: [enrichedPick(TOTT_FIXTURE.picks[0], true)] }));
  const express = require('express');
  const app = express();
  app.use(require('../routes/issues').router);
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const body = html => html.slice(html.indexOf('<body>'), html.indexOf('<footer>'));
    const found = await (await fetch(`${base}/talk-of-the-town/2026-11-09`)).text();
    assertNoViolations(body(found), 'issues.js issue page');
    const missing = await (await fetch(`${base}/weekend/2020-01-01`)).text();
    assertNoViolations(body(missing), 'issues.js 404 page');
  } finally { server.close(); }
});

test('newsletter.js: confirm and welcome emails have no dash punctuation', () => {
  assertNoViolations(newsletter.confirmEmailHtml('test-token'), 'newsletter.js confirmEmailHtml');
  assertNoViolations(newsletter.confirmEmailText('test-token'), 'newsletter.js confirmEmailText');
  assertNoViolations(newsletter.welcomeEmailHtml('test-token', false), 'newsletter.js welcomeEmailHtml (no PDF)');
  assertNoViolations(newsletter.welcomeEmailHtml('test-token', true), 'newsletter.js welcomeEmailHtml (with PDF)');
  assertNoViolations(newsletter.welcomeEmailText('test-token', false), 'newsletter.js welcomeEmailText (no PDF)');
  assertNoViolations(newsletter.complianceFooter('test-token'), 'newsletter.js complianceFooter');
});

const OUTREACH_ROW = { name: 'Sunny Acres Farm', contact_name: 'Jordan', hook: 'Loved your fall photos.' };

test('outreach.js: opener bump, closing note, and coupon reply have no dash punctuation', () => {
  assertNoViolations(outreach.bumpMessage(OUTREACH_ROW).text, 'outreach.js bumpMessage');
  assertNoViolations(outreach.closeMessage(OUTREACH_ROW).text, 'outreach.js closeMessage');
  assertNoViolations(outreach.couponMessage(OUTREACH_ROW).text, 'outreach.js couponMessage');
});

const testimonialAsk = require('../services/testimonialAsk');

test('testimonialAsk.js: the 7-day "how did it work out?" email has no dash punctuation', () => {
  for (const label of ['Richmond Hill Nature Guide', 'Complete Ontario Collection', undefined]) {
    const { subject, text, html } = testimonialAsk.askEmail({ guide_label: label });
    assertNoViolations(subject, `testimonialAsk.js askEmail subject (${label})`);
    assertNoViolations(text, `testimonialAsk.js askEmail text (${label})`);
    assertNoViolations(html, `testimonialAsk.js askEmail html (${label})`);
  }
});

// ---------- pages ----------
const advertise = require('../routes/advertise');

test('routes/advertise.js: the venue sales page has no dash punctuation', () => {
  assertNoViolations(advertise.pageHtml(), 'routes/advertise.js pageHtml');
});

// Every customer-facing static page. New pages belong in this list, or
// their copy ships unchecked (see the file header).
const STATIC_PAGES = [
  'guides.html',
  'guide.html',
  'guide-richmond-hill.html',
  'guide-richmond-hill-thanks.html',
  'guide-personal.html',
  'guide-personal-thanks.html',
  'index.html',
  'privacy.html',
  'terms.html'
];

for (const name of STATIC_PAGES) {
  test(`public/${name}: no em/en dash anywhere, no spaced hyphen in the markup`, () => {
    const html = fs.readFileSync(path.join(__dirname, `../public/${name}`), 'utf8');
    const clean = stripComments(html);
    assertNoDashChars(clean, `public/${name} (full file)`);
    assertNoViolations(stripCodeBlocks(clean), `public/${name} (markup only)`);
  });
}

// The main SPA client: pure JS, so no markup/code-block split applies. Only
// the em/en dash check runs (see stripJsComments) — those characters have
// no legitimate use in JS syntax, so this stays a strong, false-positive-free
// guard even against a file this size.
test('public/app.js: no em or en dash outside comments', () => {
  const js = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  assertNoDashChars(stripJsComments(js), 'public/app.js');
});

test('winter homepage, feed copy, and blog posts: no em or en dash in customer copy', () => {
  const winter = require('../services/winter');
  const feed = winter.buildFeed({ point: winter.GTA, country: 'CA', today: '2026-12-29' });
  assertNoViolations(JSON.stringify(feed).replace(/Talk of the town — Toronto & the GTA \(stale-hourly\)/g, 'Talk of the Town'), 'winter feed');
  const js = fs.readFileSync(path.join(__dirname, '../public/winter.js'), 'utf8');
  assertNoDashChars(stripJsComments(js), 'public/winter.js');
  const posts = require('../data/blogArticles').filter(a => [
    'how-cold-country-people-learn-to-love-winter',
    'snowstorm-is-coming-blanket-in-the-car',
    'shovelling-without-wrecking-yourself'
  ].includes(a.slug));
  assert.equal(posts.length, 3);
  for (const post of posts) assertNoViolations(`${post.title} ${post.description} ${post.html.replace(/<[^>]+>/g, ' ')}`, `blog ${post.slug}`);
});
