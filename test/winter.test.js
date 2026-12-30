const test = require('node:test');
const assert = require('node:assert/strict');
const winter = require('../services/winter');
const articles = require('../data/blogArticles');

test('winter Talk shelf ranks Dec 29 urgency and expires old picks', () => {
  const cards = winter.talkCards({ point: winter.GTA, country: 'CA', today: '2026-12-29' });
  assert.deepEqual(cards.map(c => c.title), [
    'Fairway of Lights',
    "Toronto New Year's Eve Waterfront Fireworks",
    'Record Breaker Cold Plunge',
    "WinterFest at Canada's Wonderland",
    'Burlington Festival of Lights',
    'Cavalcade of Lights'
  ]);
  assert.equal(cards[0].recheck_required, true);
  assert.equal(cards[0].publishable, false);
  assert.match(cards[2].safety, /Never plunge alone|organized/i);
  const jan4 = winter.talkCards({ point: winter.GTA, country: 'CA', today: '2027-01-04' });
  assert.deepEqual(jan4.map(c => c.title), ['Cavalcade of Lights']);
});

test('winter US feed uses Fahrenheit miles and never shows GTA Talk as local', () => {
  const feed = winter.buildFeed({
    point: { lat: 41.88, lng: -87.63 },
    country: 'US',
    city: 'Chicago',
    label: 'Chicago, IL',
    timezone: 'America/Chicago',
    duration: 30,
    today: '2026-12-29',
    weather: { condition: 'Snow', description: 'light snow', temp_c: -5, feels_like_c: -11, wind_kph: 32 }
  });
  assert.equal(feed.units.temperature, 'F');
  assert.equal(feed.units.distance, 'mi');
  assert.equal(feed.weather.temp_label, '23°F');
  assert.equal(feed.talk_of_town.length, 0);
  assert.match(feed.coverage_note, /not GTA places dressed as local/);
  assert.equal(feed.missions.find(m => m.selected).dose_minutes, 30);
});

test('winter Canada feed uses Celsius km and known place lookup', () => {
  const known = winter.knownPlace('60601');
  assert.equal(known.city, 'Chicago');
  assert.equal(known.country, 'US');
  assert.equal(winter.knownPlace('L4C').city, 'Richmond Hill');
  const feed = winter.buildFeed({ point: winter.GTA, country: 'CA', today: '2026-12-29', weather: { temp_c: -2, feels_like_c: -8, wind_kph: 20, description: 'cloudy' } });
  assert.equal(feed.units.temperature, 'C');
  assert.equal(feed.weather.temp_label, '-2°C');
  assert.ok(feed.talk_of_town[0].distance_label.endsWith('km'));
});

test('snowstorm classification covers normal watch warning after', () => {
  assert.equal(winter.classifySnowstorm({}).state, 'normal');
  assert.equal(winter.classifySnowstorm({ alerts: [{ title: 'Winter Storm Watch' }] }).state, 'watch');
  assert.equal(winter.classifySnowstorm({ alerts: [{ title: 'Winter Storm Warning' }] }).state, 'warning');
  assert.equal(winter.classifySnowstorm({ recentSnow: true }).state, 'after');
  assert.match(winter.snowstormState('watch').actions.join(' '), /Blanket in the car/);
  assert.match(winter.snowstormState('warning').actions.join(' '), /tailpipe/);
  assert.match(winter.snowstormState('after').body, /soft|first safe daylight/);
});

test('winter blog posts exist with honest copy and no em dashes', () => {
  const slugs = [
    'how-cold-country-people-learn-to-love-winter',
    'snowstorm-is-coming-blanket-in-the-car',
    'shovelling-without-wrecking-yourself'
  ];
  for (const slug of slugs) {
    const post = articles.find(a => a.slug === slug);
    assert.ok(post, slug);
    assert.ok(post.description.length > 40);
    assert.ok(post.html.length > 1200);
    assert.equal(post.html.includes('—'), false);
    assert.equal(post.html.includes('–'), false);
  }
  assert.match(articles.find(a => a.slug === slugs[0]).html, /not.*favourite season|do not all call winter/i);
  assert.match(articles.find(a => a.slug === slugs[0]).html, /vitamin D from food or a supplement/i);
  assert.match(articles.find(a => a.slug === slugs[2]).html, /Chest pain/);
});

test('winter route serves Toronto and US examples with injected deps', async () => {
  const express = require('express');
  const route = require('../routes/winter');
  route._setDeps({
    weather: { getConditions: async () => ({ condition: 'Clouds', description: 'cloudy', temp_c: -3, feels_like_c: -9, wind_kph: 18 }) },
    eccc: { fetchAlerts: async () => [] },
    nws: { fetchAlerts: async () => [{ title: 'Winter Storm Watch', severity: 'caution' }] },
    talkOfTown: { active: () => [], FEED_MAX_KM: 80 },
    maps: { geocode: async () => { throw new Error('no geocode in test'); } }
  });
  const app = express();
  app.use('/api/winter', route);
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const toronto = await (await fetch(`${base}/api/winter/feed?today=2026-12-29&duration=10`)).json();
    assert.equal(toronto.talk_of_town[0].title, 'Fairway of Lights');
    assert.equal(toronto.units.temperature, 'C');
    const chicago = await (await fetch(`${base}/api/winter/feed?q=60601&today=2026-12-29&duration=30`)).json();
    assert.equal(chicago.location.country, 'US');
    assert.equal(chicago.units.temperature, 'F');
    assert.equal(chicago.talk_of_town.length, 0);
    assert.equal(chicago.snowstorm.state, 'watch');
    const bad = await fetch(`${base}/api/winter/feed?duration=7`);
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});
