(function () {
  var root = document.getElementById('winter-home');
  if (!root) return;
  var state = { duration: 10, point: null, query: '', country: '' };
  var status = document.getElementById('winter-status');
  var banner = document.getElementById('winter-banner');
  var talkGrid = document.getElementById('winter-talk-grid');
  var missionGrid = document.getElementById('winter-mission-grid');
  var blogGrid = document.getElementById('winter-blog-grid');
  var post30 = document.getElementById('winter-post30');

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function cardHtml(card) {
    var meta = [card.source, card.date_end ? 'through ' + card.date_end : card.date, card.distance_label, card.cost_label, card.dose_minutes ? card.dose_minutes + ' min' : '']
      .filter(Boolean).join(' · ');
    return '<article class="winter-card">' +
      '<span class="winter-meta">' + esc(meta) + '</span>' +
      '<h3>' + esc(card.title) + '</h3>' +
      (card.venue ? '<p><strong>' + esc(card.venue) + '</strong>' + (card.city ? ', ' + esc(card.city) : '') + '</p>' : '') +
      '<p>' + esc(card.why || '') + '</p>' +
      (card.safety ? '<p><strong>Safety:</strong> ' + esc(card.safety) + '</p>' : '') +
      '<p><strong>Warm finish:</strong> ' + esc(card.warm_finish || '') + '</p>' +
      (card.recheck_stamp ? '<p class="winter-meta">' + esc(card.recheck_stamp) + '</p>' : '') +
      '<button type="button" data-winter-plan="' + esc(card.add_to_plan_prompt || card.title) + '">Add to my day</button>' +
      '</article>';
  }

  function render(feed) {
    status.textContent = feed.location.label + (feed.weather && feed.weather.temp_label ? ' · ' + feed.weather.temp_label + ' · ' + feed.weather.description : '') + '. ' + feed.coverage_note;
    banner.dataset.state = feed.snowstorm.state;
    banner.innerHTML = '<h3>' + esc(feed.snowstorm.title) + '</h3><p>' + esc(feed.snowstorm.body) + '</p><ul>' +
      feed.snowstorm.actions.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul>';
    talkGrid.innerHTML = feed.talk_of_town.length
      ? feed.talk_of_town.map(cardHtml).join('')
      : '<article class="winter-card"><h3>No local Talk picks claimed here</h3><p>' + esc(feed.coverage_note) + '</p><p><strong>Warm finish:</strong> pick the mission below and end warm.</p></article>';
    missionGrid.innerHTML = feed.missions.map(cardHtml).join('');
    blogGrid.innerHTML = feed.blogs.map(function (b) {
      return '<article class="winter-card"><span class="winter-meta">Winter story</span><h3>' + esc(b.title) + '</h3><a href="' + esc(b.href) + '">Read it</a></article>';
    }).join('');
    post30.innerHTML = feed.challenge.post_30.map(function (w) {
      return '<article class="winter-card"><span class="winter-meta">' + esc(w.start) + ' to ' + esc(w.end) + ' · tentative</span><h3>' + esc(w.theme) + '</h3><p>' + esc(w.anchor) + '</p><p class="winter-meta">Recheck dates, hours, ice, and prices that week.</p></article>';
    }).join('');
  }

  function load() {
    var params = new URLSearchParams({ duration: String(state.duration) });
    if (state.point) {
      params.set('lat', state.point.lat);
      params.set('lng', state.point.lng);
      if (state.country) params.set('country', state.country);
      try { params.set('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone || ''); } catch (e) {}
    } else if (state.query) {
      params.set('q', state.query);
    }
    status.textContent = 'Loading winter picks.';
    fetch('/api/winter/feed?' + params.toString())
      .then(function (r) { if (!r.ok) throw new Error('winter feed failed'); return r.json(); })
      .then(render)
      .catch(function () { status.textContent = 'Winter picks could not load. The rule still works: one jacket, once a day.'; });
  }

  root.addEventListener('click', function (event) {
    var durationBtn = event.target.closest('[data-winter-duration]');
    if (durationBtn) {
      state.duration = Number(durationBtn.dataset.winterDuration);
      root.querySelectorAll('[data-winter-duration]').forEach(function (b) {
        b.setAttribute('aria-pressed', String(Number(b.dataset.winterDuration) === state.duration));
      });
      load();
      return;
    }
    var planBtn = event.target.closest('[data-winter-plan]');
    if (planBtn) {
      var prompt = document.getElementById('grok-prompt');
      if (prompt) {
        prompt.value = planBtn.dataset.winterPlan;
        prompt.focus();
        prompt.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });

  document.getElementById('winter-location-btn').addEventListener('click', function () {
    if (!navigator.geolocation) {
      status.textContent = 'Location is not available in this browser. Type a city, ZIP, or postal code instead.';
      return;
    }
    status.textContent = 'Asking your browser for coarse location. DayHop does not store precise coordinates.';
    navigator.geolocation.getCurrentPosition(function (pos) {
      state.point = {
        lat: Math.round(pos.coords.latitude * 100) / 100,
        lng: Math.round(pos.coords.longitude * 100) / 100
      };
      state.query = '';
      load();
    }, function () {
      status.textContent = 'Location not shared. Type a city, ZIP, or postal code instead.';
    }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 600000 });
  });

  document.getElementById('winter-place-form').addEventListener('submit', function (event) {
    event.preventDefault();
    state.query = document.getElementById('winter-place-input').value.trim();
    state.point = null;
    load();
  });

  load();
})();
