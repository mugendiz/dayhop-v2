// data/winter.js - winter directive seed data.
// Talk shelf supplied by Andrew 2026-12-29. The source label is internal
// admin context; user-facing copy uses Talk of the Town plus a recheck stamp.
const TALK_SOURCE_LABEL = 'Talk of the town — Toronto & the GTA (stale-hourly)';

const TALK_SHELF = [
  {
    id: 'winter-talk-fairway-of-lights',
    title: 'Fairway of Lights',
    venue: 'Angus Glen Golf Club',
    address: '10080 Kennedy Rd',
    city: 'Markham',
    lat: 43.862,
    lng: -79.337,
    date: '2026-12-12',
    date_end: '2026-12-31',
    cost_label: 'Check ticket status',
    dose_minutes: 30,
    warm_finish: 'Hot drink in the car before the drive home.',
    why: 'Last call. A lit winter walk with a hard end date.',
    rank_seed: 1
  },
  {
    id: 'winter-talk-toronto-nye-fireworks',
    title: "Toronto New Year's Eve Waterfront Fireworks",
    venue: 'HTO Park, Harbour Square Park, Sugar Beach, Sherbourne Common',
    address: 'Toronto waterfront',
    city: 'Toronto',
    lat: 43.638,
    lng: -79.384,
    date: '2026-12-31',
    date_end: '2027-01-01',
    cost_label: 'Free to watch',
    dose_minutes: 30,
    warm_finish: 'Plan the warm indoor stop before midnight, not after.',
    why: 'The city gathers at the water. Dress for standing still in lake wind.',
    rank_seed: 2
  },
  {
    id: 'winter-talk-record-breaker-cold-plunge',
    title: 'Record Breaker Cold Plunge',
    venue: 'Woodbine Beach',
    address: 'Woodbine Beach',
    city: 'Toronto',
    lat: 43.663,
    lng: -79.307,
    date: '2027-01-01',
    date_end: '2027-01-01',
    cost_label: 'Check entry rules',
    dose_minutes: 10,
    warm_finish: 'Dry layers, hat, warm drink, and a fast exit plan.',
    why: 'Spectator first. Organized and supervised only. Never plunge alone or unsupervised.',
    safety: 'Medical caution. Cold water can shock the heart and breathing. Watch from shore unless the organized event, supervision, entry rules, and your own health all line up.',
    rank_seed: 3
  },
  {
    id: 'winter-talk-winterfest-wonderland',
    title: "WinterFest at Canada's Wonderland",
    venue: "Canada's Wonderland",
    address: "1 Canada's Wonderland Dr",
    city: 'Vaughan',
    lat: 43.843,
    lng: -79.539,
    date: '2026-11-21',
    date_end: '2027-01-03',
    cost_label: 'Paid, ticketed',
    dose_minutes: 90,
    warm_finish: 'End with a warm drink and a short walk to the car, not one more cold queue.',
    why: 'Big lights, skating, and a full winter evening. Recheck hours and price before you go.',
    rank_seed: 4
  },
  {
    id: 'winter-talk-burlington-festival-lights',
    title: 'Burlington Festival of Lights',
    venue: 'Spencer Smith Park',
    address: 'Spencer Smith Park',
    city: 'Burlington',
    lat: 43.325,
    lng: -79.804,
    date: '2026-11-27',
    date_end: '2027-01-03',
    cost_label: 'Free to walk',
    dose_minutes: 30,
    warm_finish: 'Lake wind earns a hot drink on Brant Street after.',
    why: 'Waterfront lights with room to stroll. The lake makes it feel colder than the forecast.',
    rank_seed: 5
  },
  {
    id: 'winter-talk-cavalcade-of-lights',
    title: 'Cavalcade of Lights',
    venue: 'Nathan Phillips Square',
    address: '100 Queen St W',
    city: 'Toronto',
    lat: 43.652,
    lng: -79.384,
    date: '2026-11-28',
    date_end: '2027-01-07',
    cost_label: 'Free to visit',
    dose_minutes: 30,
    warm_finish: 'Skate, look up, then warm hands indoors nearby.',
    why: 'The reliable downtown winter square. Lights, skating, and people out after dark.',
    rank_seed: 6
  }
];

const ANYWHERE_MISSIONS = [
  { minutes: 2, title: 'Doorstep daylight', body: 'Step outside, face the brightest sky, breathe slow, and notice one winter sound. Two minutes counts.', warm_finish: 'Back inside counts as the warm finish.' },
  { minutes: 10, title: 'Block loop with a job', body: 'Walk one loop and find tracks, ice patterns, winter birds, or the best lit window on the street.', warm_finish: 'Hot drink when the loop closes.' },
  { minutes: 30, title: 'Soft snow or bright path', body: 'Pick the safest nearby park, waterfront, main street, or trail. Go while daylight is still working for you.', warm_finish: 'End somewhere warm on purpose.' },
  { minutes: 90, title: 'Weekend hop', body: 'Choose one named outdoor place, one warm stop, and one reason to be home before you are chilled through.', warm_finish: 'Warm stop is part of the plan, not a rescue.' }
];

const POST_30_WEEKS = [
  { start: '2027-01-31', end: '2027-02-06', theme: 'Deep winter, short wins', anchor: 'Neighbourhood rink, ravine windbreak, sunrise appointment', recheck: true },
  { start: '2027-02-07', end: '2027-02-13', theme: 'Light is coming back', anchor: 'Waterfront walk, winter ducks, evening lights while they last', recheck: true },
  { start: '2027-02-14', end: '2027-02-20', theme: 'Family Day outside', anchor: 'Toboggan hill, skate trail, warm finish with family or friends', recheck: true },
  { start: '2027-02-21', end: '2027-02-27', theme: 'Snow skills week', anchor: 'Shovel well, build something, track reading after fresh snow', recheck: true },
  { start: '2027-02-28', end: '2027-03-06', theme: 'Late winter light', anchor: 'Guild Park, Rouge trails, longer weekend hop', recheck: true },
  { start: '2027-03-07', end: '2027-03-13', theme: 'Maple and mud rules', anchor: 'Maple season where operating, paved trails when thaw turns soft', recheck: true },
  { start: '2027-03-14', end: '2027-03-20', theme: 'March break, ice-out caution', anchor: 'Birding, beach walk from shore, no lake or river ice', recheck: true },
  { start: '2027-03-21', end: '2027-04-18', theme: 'Early spring bridge', anchor: 'First patio, spring birds, cherry blossom watch with no bloom-date promise', recheck: true }
];

const KNOWN_PLACES = [
  { match: ['toronto', 'gta', 'm4b', 'm5v'], label: 'Toronto, ON', city: 'Toronto', country: 'CA', lat: 43.6532, lng: -79.3832, timezone: 'America/Toronto' },
  { match: ['richmond hill', 'l4c'], label: 'Richmond Hill, ON', city: 'Richmond Hill', country: 'CA', lat: 43.8828, lng: -79.4403, timezone: 'America/Toronto' },
  { match: ['buffalo', '14203', '14201', '14202'], label: 'Buffalo, NY', city: 'Buffalo', country: 'US', lat: 42.8864, lng: -78.8784, timezone: 'America/New_York' },
  { match: ['rochester', '14604'], label: 'Rochester, NY', city: 'Rochester', country: 'US', lat: 43.1566, lng: -77.6088, timezone: 'America/New_York' },
  { match: ['detroit', '48226'], label: 'Detroit, MI', city: 'Detroit', country: 'US', lat: 42.3314, lng: -83.0458, timezone: 'America/Detroit' },
  { match: ['chicago', '60601', '60614'], label: 'Chicago, IL', city: 'Chicago', country: 'US', lat: 41.8781, lng: -87.6298, timezone: 'America/Chicago' },
  { match: ['minneapolis', '55401'], label: 'Minneapolis, MN', city: 'Minneapolis', country: 'US', lat: 44.9778, lng: -93.265, timezone: 'America/Chicago' }
];

module.exports = { TALK_SOURCE_LABEL, TALK_SHELF, ANYWHERE_MISSIONS, POST_30_WEEKS, KNOWN_PLACES };
