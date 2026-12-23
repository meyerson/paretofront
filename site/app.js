/*
 * ParetoFront single-page app.
 * Loads ./snapshot.json, builds controls from ParetoCore.subscriptionCatalog,
 * renders ranking from ParetoCore.rankModels. No modules, no dependencies.
 */
(function () {
  'use strict';

  var GO_COLOR = '#0f766e';
  var OPENCODE_COLOR = '#15803d';
  var CODEX_COLOR = '#6d28d9';
  var AMBER = '#d97706';
  var ALLOCATION_COLOR = '#2dd4bf';
  var HORIZONS = ['5h', 'day', 'week', 'month'];
  var PARAM_KEY = { 'opencode-go': 'go', 'opencode': 'opencode', 'openai': 'codex' };
  var UNCERTAINTY_PARAMS = {
    sigma_intelligence: 'unc_i',
    sigma_log_cost: 'unc_c'
  };
  var UNCERTAINTY_FIELDS = {
    sigma_intelligence: 'unc-sigma-intelligence',
    sigma_log_cost: 'unc-sigma-log-cost'
  };

  var snapshot = null;
  var catalog = null; // {providers, defaults, ...}
  var providers = []; // catalog providers
  var weeklyTimer = null;
  var copyTimer = null;

  // Workload allocation shared by the planner through the 'pf-allocation' event.
  var allocationShares = {}; // model_id -> integer percent
  var chartPoints = {}; // model_id -> {x, y, row, g, title} for plotted models
  var chartOverlay = null; // <g> that holds allocation rings
  var chartSvg = null;
  var chartDesc = null;
  var chartAriaBase = '';
  var chartTooltip = null;

  // ---------- DOM helpers (textContent only for dynamic data) ----------
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function svgEl(tag, attrs, text) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }
  function byId(id) { return document.getElementById(id); }

  // ---------- Formatting ----------
  function fmtMoney(value, digits) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var d = digits === undefined ? 2 : digits;
    var parts = Number(value).toFixed(d).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return '$' + parts.join('.');
  }
  // $0.0026 under $1 … 4dp below $10, 2dp at/above $10 (keeps $1.0144-style precision).
  function fmtCost(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var v = Number(value);
    if (v === 0) return '$0.00';
    if (v < 0.001) return '$' + v.toPrecision(3);
    if (Math.abs(v) < 10) return '$' + v.toFixed(4);
    return fmtMoney(v, 2);
  }
  function fmtTick(value) {
    if (value > 0 && value < 0.001) return '$' + value.toPrecision(2);
    if (value >= 1) return '$' + String(Math.round(value * 100) / 100);
    var s = String(parseFloat(value.toFixed(4)));
    return '$' + s;
  }
  function fmtIndex(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    return String(Math.round(Number(value) * 100) / 100);
  }
  function fmtProb(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var pct = Number(value) * 100;
    if (pct >= 99.95) return '100%';
    if (pct > 0 && pct < 0.05) return '<0.1%';
    return pct.toFixed(1) + '%';
  }
  function fmtPct(value) {
    return Math.round(Number(value) * 100) + '%';
  }
  function humanCap(cap) {
    switch (cap) {
      case 'monthly': return 'Monthly';
      case 'weekly': return 'Weekly';
      case '5h': return '5-hour';
      case 'unknown_allowance': return 'Unknown';
      case 'weekly_allowance_override': return 'Weekly override';
      case 'free_plan': return 'Free (limit unknown)';
      default: return cap ? String(cap) : '—';
    }
  }
  function assumptionNote(row) {
    if (row.provider === 'opencode-go') return 'Published per-model allowance';
    if (row.binding_cap === 'weekly_allowance_override') return 'Your weekly allowance override';
    if (row.binding_cap === 'free_plan') return 'Free tier · unpublished limits';
    return row.allowance_source || '—';
  }
  function providerBadgeText(row) {
    if (row.provider === 'opencode-go') return 'Go';
    if (row.provider === 'opencode') return 'OpenCode Free';
    if (row.provider === 'openai') {
      if (row.plan && row.plan.indexOf('pro-') === 0) return 'Codex Pro';
      return 'Codex ' + (row.plan_name || row.plan || 'Free');
    }
    return row.provider_name || row.provider;
  }
  function badgeClass(providerId) {
    if (providerId === 'opencode-go') return 'badge badge-go';
    if (providerId === 'opencode') return 'badge badge-opencode';
    if (providerId === 'openai') return 'badge badge-codex';
    return 'badge';
  }
  function providerColor(providerId, fallback) {
    if (providerId === 'opencode-go') return GO_COLOR;
    if (providerId === 'opencode') return OPENCODE_COLOR;
    if (providerId === 'openai') return CODEX_COLOR;
    return fallback || '#475569';
  }

  // ---------- Error / status ----------
  function showError(message) {
    var box = byId('errorBox');
    var text = byId('errorText');
    if (text) text.textContent = message ? ' ' + message : '';
    if (box) box.hidden = !message;
  }
  function hideResultsSections() {
    var rec = byId('recommendation');
    var chartSec = byId('chartSection');
    var frontierSec = byId('frontierSection');
    if (rec) rec.hidden = true;
    if (chartSec) chartSec.hidden = true;
    if (frontierSec) frontierSec.hidden = true;
  }

  // ---------- URL state ----------
  function paramKeyFor(providerId) {
    return PARAM_KEY[providerId] || providerId;
  }
  function parseParams() {
    var params = {};
    try {
      var search = window.location.search || '';
      search.replace(/^\?/, '').split('&').forEach(function (pair) {
        if (!pair) return;
        var idx = pair.indexOf('=');
        var k = idx >= 0 ? pair.slice(0, idx) : pair;
        var v = idx >= 0 ? pair.slice(idx + 1) : '';
        try { params[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); }
        catch (e) { params[k] = v; }
      });
    } catch (e) { /* fall back to defaults */ }
    return params;
  }
  function horizonFromParams(params) {
    var h = String(params.horizon || 'day').toLowerCase();
    return HORIZONS.indexOf(h) >= 0 ? h : 'week';
  }
  function weeklyFromParams(params) {
    if (!params.codex_weekly) return '';
    var n = Number(params.codex_weekly);
    return (isFinite(n) && n > 0) ? String(params.codex_weekly) : '';
  }
  function defaultSubFor(providerId) {
    if (catalog && catalog.defaults && catalog.defaults.subscriptions) {
      for (var i = 0; i < catalog.defaults.subscriptions.length; i++) {
        if (catalog.defaults.subscriptions[i].provider === providerId) return catalog.defaults.subscriptions[i];
      }
    }
    return null;
  }
  function initialStateFor(provider, params) {
    var def = defaultSubFor(provider.id);
    var planIds = provider.plans.map(function (p) { return p.id; });
    var defaultPlan = (def && planIds.indexOf(def.plan) >= 0) ? def.plan : planIds[0];
    // Plus has published message ranges; Pro has no comparable weekly estimate.
    if (provider.id === 'openai' && planIds.includes('plus')) defaultPlan = 'plus';
    var key = paramKeyFor(provider.id);
    var raw = params[key];
    if (raw === undefined) return { checked: true, plan: defaultPlan };
    if (raw === 'off') return { checked: false, plan: defaultPlan };
    if (planIds.indexOf(raw) >= 0) return { checked: true, plan: raw };
    return { checked: true, plan: defaultPlan }; // unknown value -> default
  }

  function syncUrl() {
    if (!catalog) return;
    var parts = [];
    var defaults = uncertaintyDefaults();
    Object.keys(UNCERTAINTY_PARAMS).forEach(function (key) {
      var input = byId(UNCERTAINTY_FIELDS[key]);
      if (!input || !defaults) return;
      var raw = String(input.value || '').trim();
      if (raw === '') return;
      var n = Number(raw);
      if (!isFinite(n) || Math.abs(n - Number(defaults[key])) < 1e-12) return;
      parts.push(UNCERTAINTY_PARAMS[key] + '=' + encodeURIComponent(String(n)));
    });
    var drawsEl = byId('unc-draws');
    if (drawsEl && defaults && Number(drawsEl.value) !== Number(defaults.draws)) {
      parts.push('unc_draws=' + encodeURIComponent(String(Number(drawsEl.value))));
    }
    var bandEl = byId('unc-band');
    if (bandEl && defaults && Math.abs(Number(bandEl.value) - Number(defaults.band)) > 1e-12) {
      parts.push('unc_band=' + encodeURIComponent(String(Number(bandEl.value))));
    }
    providers.forEach(function (provider) {
      var card = byId('card-' + provider.id);
      if (!card) return;
      var check = card.querySelector('input[type="checkbox"]');
      var select = card.querySelector('select');
      var value = (check && check.checked && select) ? select.value : 'off';
      parts.push(encodeURIComponent(paramKeyFor(provider.id)) + '=' + encodeURIComponent(value));
    });
    var horizon = selectedHorizon();
    parts.push('horizon=' + encodeURIComponent(horizon));
    if (sizePreset) parts.push('size=' + sizePreset);
    else parts.push('size=custom');
    if (minScore) parts.push('difficulty=' + minScore);
    if (pinnedId) parts.push('pin=' + encodeURIComponent(pinnedId));
    if (byId('workUnits').valueAsNumber > 1) parts.push('workUnits=' + byId('workUnits').valueAsNumber);
    var weekly = readWeeklyRaw();
    if (weekly !== null && weekly !== '') {
      var n = Number(weekly);
      if (isFinite(n) && n > 0) parts.push('codex_weekly=' + encodeURIComponent(String(n)));
    }
    var url = window.location.pathname + '?' + parts.join('&') + window.location.hash;
    try { window.history.replaceState(null, '', url); } catch (e) { /* non-fatal */ }
  }
  function selectedHorizon() {
    var checked = document.querySelector('input[name="horizon"]:checked');
    return checked ? checked.value : 'week';
  }
  function readWeeklyRaw() {
    var input = byId('weekly-openai');
    if (!input) return null;
    var v = String(input.value || '').trim();
    return v === '' ? null : v;
  }

  // ---------- Uncertainty controls ----------
  function uncertaintyDefaults() {
    if (catalog && catalog.uncertainty) return catalog.uncertainty;
    if (window.ParetoCore && window.ParetoCore.DEFAULT_UNCERTAINTY) return window.ParetoCore.DEFAULT_UNCERTAINTY;
    return null;
  }
  function ensureSelectOption(select, value) {
    if (!select) return;
    var exists = false;
    Array.prototype.forEach.call(select.options, function (opt) {
      if (Number(opt.value) === Number(value)) exists = true;
    });
    if (!exists) {
      var opt = document.createElement('option');
      opt.value = String(value);
      opt.textContent = String(value);
      select.appendChild(opt);
    }
    select.value = String(value);
  }
  function setupUncertaintyControls(params) {
    var defaults = uncertaintyDefaults();
    if (!defaults) return;
    params = params || {};
    Object.keys(UNCERTAINTY_FIELDS).forEach(function (key) {
      var input = byId(UNCERTAINTY_FIELDS[key]);
      if (!input) return;
      var value = defaults[key];
      var rawParam = params[UNCERTAINTY_PARAMS[key]];
      if (rawParam !== undefined && rawParam !== '') {
        var candidate = Number(rawParam);
        if (isFinite(candidate) && candidate >= 0) value = candidate;
      }
      input.value = String(value);
      input.addEventListener('change', render);
    });
    var drawsEl = byId('unc-draws');
    if (drawsEl) {
      var draws = defaults.draws;
      if (params.unc_draws !== undefined && params.unc_draws !== '') {
        var candidateDraws = Number(params.unc_draws);
        if (isFinite(candidateDraws) && candidateDraws >= 200 && candidateDraws <= 5000 && Math.floor(candidateDraws) === candidateDraws) draws = candidateDraws;
      }
      ensureSelectOption(drawsEl, draws);
      drawsEl.addEventListener('change', render);
    }
    var bandEl = byId('unc-band');
    if (bandEl) {
      var band = defaults.band;
      if (params.unc_band !== undefined && params.unc_band !== '') {
        var candidateBand = Number(params.unc_band);
        if (isFinite(candidateBand) && candidateBand > 0 && candidateBand < 1) band = candidateBand;
      }
      ensureSelectOption(bandEl, band);
      bandEl.addEventListener('change', render);
    }
    var hint = byId('uncertaintyHint');
    if (hint) {
      hint.textContent = 'Defaults: sigma_I = ' + defaults.sigma_intelligence +
        ' index points; sigma_lnC = ' + defaults.sigma_log_cost +
        '; ' + defaults.draws +
        ' draws; ' + fmtPct(defaults.band) + ' band; fixed seed ' + defaults.seed +
        '. Larger sigma widens the band; zero sigma collapses the modeled uncertainty.';
    }
  }
  function selectedUncertainty() {
    var defaults = uncertaintyDefaults() || {};
    var cfg = { seed: defaults.seed };
    Object.keys(UNCERTAINTY_FIELDS).forEach(function (key) {
      var input = byId(UNCERTAINTY_FIELDS[key]);
      if (!input) return;
      var raw = String(input.value || '').trim();
      if (raw === '') throw new Error('Uncertainty: enter a value for ' + key + ' (reload the page to restore defaults).');
      var n = Number(raw);
      if (!isFinite(n)) throw new Error('Uncertainty: "' + raw + '" is not a finite number for ' + key + '.');
      cfg[key] = n;
    });
    var drawsEl = byId('unc-draws');
    if (drawsEl) {
      var draws = Number(drawsEl.value);
      if (!isFinite(draws)) throw new Error('Uncertainty: choose a number of Monte Carlo draws.');
      cfg.draws = draws;
    }
    var bandEl = byId('unc-band');
    if (bandEl) {
      var band = Number(bandEl.value);
      if (!isFinite(band)) throw new Error('Uncertainty: choose a band width.');
      cfg.band = band;
    }
    return cfg;
  }

  // ---------- Controls ----------
  function planOptionLabel(plan) {
    var label = plan.name || plan.id;
    var price = '$' + String(Math.round(Number(plan.monthly_usd) * 100) / 100) + '/mo';
    if (label.indexOf('$') < 0) label = label + ' — ' + price;
    if (plan.note) label = label + ' (' + plan.note + ')';
    return label;
  }
  function buildControls(params) {
    var container = byId('providerCards');
    clear(container);
    var horizon = horizonFromParams(params);
    var horizonRadios = document.querySelectorAll('input[name="horizon"]');
    Array.prototype.forEach.call(horizonRadios, function (radio) {
      radio.checked = radio.value === horizon;
    });

    providers.forEach(function (provider) {
      var state = initialStateFor(provider, params);
      var card = el('div', 'provider-card');
      card.id = 'card-' + provider.id;
      var color = providerColor(provider.id, provider.color);
      card.style.borderTopColor = color;

      var head = el('div', 'provider-head');
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.id = 'check-' + provider.id;
      check.checked = state.checked;
      check.setAttribute('aria-label', 'Include ' + provider.name);
      var nameLabel = document.createElement('label');
      nameLabel.htmlFor = check.id;
      var nameSpan = el('span', 'provider-name', provider.name);
      nameLabel.appendChild(nameSpan);
      head.appendChild(check);
      head.appendChild(nameLabel);
      card.appendChild(head);

      var body = el('div', 'provider-body');
      var planLabel = el('label', 'visually-hidden', provider.name + ' plan');
      planLabel.htmlFor = 'plan-' + provider.id;
      planLabel.id = 'plan-label-' + provider.id;
      var planRow = el('div', 'plan-row');
      var select = document.createElement('select');
      select.id = 'plan-' + provider.id;
      select.setAttribute('aria-labelledby', planLabel.id);
      provider.plans.forEach(function (plan) {
        var opt = document.createElement('option');
        opt.value = plan.id;
        opt.textContent = planOptionLabel(plan);
        select.appendChild(opt);
      });
      select.value = state.plan;
      planRow.appendChild(select);
      body.appendChild(planLabel);
      body.appendChild(planRow);

      if (provider.id === 'openai') {
        var details = el('details', 'advanced');
        var summary = el('summary', null, 'Weekly allowance for budgeting');
        details.appendChild(summary);
        var advBody = el('div', 'advanced-body');
        var wLabel = el('label', null, 'Known weekly allowance (USD) — optional');
        wLabel.htmlFor = 'weekly-openai';
        var wInput = document.createElement('input');
        wInput.type = 'number';
        wInput.id = 'weekly-openai';
        wInput.min = '0';
        wInput.step = 'any';
        wInput.inputMode = 'decimal';
        wInput.value = weeklyFromParams(params);
        wInput.placeholder = 'Unknown';
        var hintId = 'weekly-openai-hint';
        wInput.setAttribute('aria-describedby', hintId);
        var hint = el('p', 'muted small', 'Plus uses published message ranges by default. Override only if you know your weekly allowance. The plan price is not a quota.');
        hint.id = hintId;
        advBody.appendChild(wLabel);
        advBody.appendChild(wInput);
        advBody.appendChild(hint);
        details.appendChild(advBody);
        details.id = 'advanced-openai';
        body.appendChild(details);
      } else if (provider.allowance && provider.allowance.note) {
        var allowance = el('details', 'advanced');
        allowance.appendChild(el('summary', null, provider.id === 'opencode' ? 'Unknown free limit' : 'Usage limits'));
        allowance.appendChild(el('p', 'muted small provider-allowance-note', provider.allowance.note));
        body.appendChild(allowance);
      }

      card.appendChild(body);
      container.appendChild(card);

      check.addEventListener('change', function () {
        updateCardState(provider);
        render();
      });
      select.addEventListener('change', function () {
        render();
      });
      if (provider.id === 'openai') {
        var weeklyInput = byId('weekly-openai');
        weeklyInput.addEventListener('input', function () {
          if (weeklyTimer) clearTimeout(weeklyTimer);
          weeklyTimer = setTimeout(render, 300);
        });
        weeklyInput.addEventListener('change', render);
      }
      updateCardState(provider);
    });
  }
  function updateCardState(provider) {
    var card = byId('card-' + provider.id);
    if (!card) return;
    var check = card.querySelector('input[type="checkbox"]');
    var on = !!(check && check.checked);
    card.classList.toggle('is-off', !on);
    var select = card.querySelector('select');
    if (select) select.disabled = !on;
    card.querySelectorAll('input[type="number"]').forEach(function (n) { n.disabled = !on; });
    var details = card.querySelector('details.advanced');
    if (details) details.hidden = !on;
  }
  function collectSubscriptions() {
    var subs = [];
    var weeklyError = null;
    providers.forEach(function (provider) {
      var card = byId('card-' + provider.id);
      if (!card) return;
      var check = card.querySelector('input[type="checkbox"]');
      if (!check || !check.checked) return;
      var select = card.querySelector('select');
      var plan = null;
      provider.plans.forEach(function (p) { if (p.id === select.value) plan = p; });
      if (!plan) return;
      var sub = {
        provider: provider.id,
        plan: plan.id,
        monthly_usd: plan.monthly_usd
      };
      if (provider.id === 'openai') {
        sub.weekly_allowance_usd = null;
        var raw = readWeeklyRaw();
        if (raw !== null) {
          var n = Number(raw);
          if (!isFinite(n) || n <= 0) weeklyError = 'Enter a positive weekly allowance (USD), or leave it blank if unknown.';
          else sub.weekly_allowance_usd = n;
        }
      }
      subs.push(sub);
    });
    return { subscriptions: subs, weeklyError: weeklyError };
  }

  // ---------- Copy link ----------
  function setCopyStatus(text) {
    var status = byId('copyStatus');
    if (status) status.textContent = text;
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'absolute';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  function onCopyClick() {
    syncUrl();
    var url = window.location.origin + window.location.pathname + window.location.search +
      (sizePreset && !byId('workloadPanel').open && window.PFQuotaSettings().freeUnits === null ? '' : window.PFScenarioHash());
    function done(ok) {
      setCopyStatus(ok ? 'Scenario copied without usage data.' : 'Could not copy the scenario link.');
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(function () { setCopyStatus(''); }, 2500);
    }
    if (window.navigator && window.navigator.clipboard && window.navigator.clipboard.writeText) {
      window.navigator.clipboard.writeText(url).then(function () { done(true); }, function () {
        done(fallbackCopy(url));
      });
    } else {
      done(fallbackCopy(url));
    }
  }

  // ---------- Recommendation ----------
  function pickCard(pick, label, cls) {
    var card = el('div', 'pick-card ' + cls);
    card.appendChild(el('p', 'pick-label', label));
    card.appendChild(el('p', 'pick-name', pick.name));
    card.appendChild(el('p', 'pick-cost', fmtCost(pick.cost) + (sizePreset ? ' per message' : ' per unit')));
    var meta = el('p', 'muted pick-meta');
    meta.appendChild(document.createTextNode('AA index ' + fmtIndex(pick.intelligence) + ' · '));
    var badge = el('span', badgeClass(pick.provider), providerBadgeText(pick));
    meta.appendChild(badge);
    if (pick.plan_name && !badge.textContent.endsWith(pick.plan_name)) meta.appendChild(document.createTextNode(' · ' + pick.plan_name));
    card.appendChild(meta);
    return card;
  }
  function samePick(a, b) { return !!(a && b && a.model_id === b.model_id); }
  function buildSentence(result) {
    var s = result.summary;
    var fee = fmtMoney(s.total_horizon_fee_usd, 2);
    var horizonLabel = (result.horizon && result.horizon.label ? String(result.horizon.label) : 'week').toLowerCase();
    var prefix = 'Over a ' + horizonLabel + ' you\u2019re allocating ' + fee + ' of subscriptions. ';
    var cheapest = s.cheapest, sweet = s.sweet_spot, quality = s.quality_pick;
    if (!cheapest) return 'No single model has enough estimated capacity. See partial coverage below or try a mixed workload.';
    if (cheapest.cost === 0) return prefix + at(cheapest) +
      ' has the lowest nominal cost. Check the workload planner for capacity constraints.';
    function at(pick) { return pick.name + ' at ' + fmtCost(pick.cost) + ' per unit (AA index ' + fmtIndex(pick.intelligence) + ')'; }
    if (samePick(cheapest, sweet) && samePick(cheapest, quality)) {
      return prefix + 'Start with ' + at(cheapest) + ' \u2014 it is both the cheapest and the highest-quality option in this bundle.';
    }
    if (samePick(cheapest, sweet) && !samePick(cheapest, quality)) {
      return prefix + 'Start with ' + at(cheapest) + ' \u2014 it is both the cheapest and the sweet spot; top quality is ' + at(quality) + '.';
    }
    if (samePick(sweet, quality) && !samePick(cheapest, sweet)) {
      return prefix + 'Start with ' + at(cheapest) + '; the sweet spot and top quality is ' + at(sweet) + '.';
    }
    if (samePick(cheapest, quality)) {
      return prefix + 'Start with ' + at(cheapest) + ' \u2014 it is both the cheapest and top quality.';
    }
    return prefix + 'Start with ' + at(cheapest) + '; the sweet spot is ' + at(sweet) + '; top quality is ' + at(quality) + '.';
  }
  function renderRecommendation(result) {
    var wrap = byId('recommendation');
    var sentence = byId('recommendationSentence');
    var cards = byId('pickCards');
    sentence.textContent = buildSentence(result);
    clear(cards);
    var s = result.summary;
    if (s.cheapest) cards.appendChild(pickCard(s.cheapest, samePick(s.cheapest, s.quality_pick) ? 'Only frontier model' : 'Cheapest', 'pick-cheapest'));
    if (s.sweet_spot && !samePick(s.sweet_spot, s.cheapest) && !samePick(s.sweet_spot, s.quality_pick)) {
      cards.appendChild(pickCard(s.sweet_spot, 'Sweet spot', 'pick-sweet'));
    }
    if (s.quality_pick && !samePick(s.quality_pick, s.cheapest)) cards.appendChild(pickCard(s.quality_pick, 'Top quality', 'pick-quality'));
    wrap.hidden = false;
  }

  // ---------- Chart ----------
  function rectsOverlap(a, b) {
    return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }
  function overlapArea(a, b) {
    var ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    var oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return ox * oy;
  }
  function diamondPoints(cx, cy, r) {
    return cx + ',' + (cy - r) + ' ' + (cx + r) + ',' + cy + ' ' + cx + ',' + (cy + r) + ' ' + (cx - r) + ',' + cy;
  }

  // ---------- Workload allocation overlay ----------
  function allocationEntries() {
    var out = [];
    Object.keys(chartPoints).forEach(function (modelId) {
      var share = allocationShares[modelId];
      if (!(share > 0)) return;
      out.push({ modelId: modelId, share: share, point: chartPoints[modelId] });
    });
    out.sort(function (a, b) {
      return (b.share - a.share) || String(a.point.row.name).localeCompare(String(b.point.row.name));
    });
    return out;
  }
  function allocationSummary(entries) {
    return entries.map(function (entry) {
      return entry.point.row.name + ' ' + entry.share + '%';
    }).join(' \u00b7 ');
  }
  function ensureAllocationLegend() {
    var existing = byId('allocationLegend');
    if (existing) return existing;
    var caption = byId('chartCaption');
    if (!caption || !caption.parentNode) return null;
    var legend = el('p', 'muted small allocation-legend', '');
    legend.id = 'allocationLegend';
    legend.hidden = true;
    legend.style.overflowWrap = 'anywhere';
    caption.parentNode.insertBefore(legend, caption);
    return legend;
  }
  function updateAllocationLegend(entries) {
    var legend = ensureAllocationLegend();
    if (!legend) return;
    if (!entries.length) {
      legend.hidden = true;
      legend.textContent = '';
      return;
    }
    legend.textContent = 'Work split: ' + allocationSummary(entries) + '.';
    legend.hidden = false;
  }
  // Repaint rings, tooltips, aria text and the legend from stored shares. Never
  // calls render(), so planner state and Monte Carlo draws are left untouched.
  function applyAllocation() {
    var entries = allocationEntries();
    if (chartOverlay) {
      clear(chartOverlay);
      entries.forEach(function (entry) {
        var radius = 15 + (entry.share / 100) * 12;
        chartOverlay.appendChild(svgEl('circle', {
          cx: entry.point.x,
          cy: entry.point.y,
          r: radius.toFixed(2),
          fill: 'none',
          stroke: ALLOCATION_COLOR,
          'stroke-width': 3,
          opacity: 0.95,
          'pointer-events': 'none',
          'aria-hidden': 'true',
          'data-role': 'allocation-ring',
          'data-model-id': entry.modelId
        }));
      });
    }
    Object.keys(chartPoints).forEach(function (modelId) {
      var point = chartPoints[modelId];
      var label = chartTooltip ? chartTooltip(point.row) : point.row.name;
      if (point.title) point.title.textContent = label;
      if (point.g) point.g.setAttribute('aria-label', label);
    });
    if (chartSvg) {
      var aria = chartAriaBase + (entries.length ? ' Workload split: ' + allocationSummary(entries) + '.' : '');
      chartSvg.setAttribute('aria-label', aria);
      if (chartDesc) chartDesc.textContent = aria;
    }
    updateAllocationLegend(entries);
  }
  function onAllocationEvent(event) {
    var detail = event && event.detail;
    var shares = detail && detail.shares;
    var next = {};
    if (shares && typeof shares === 'object') {
      Object.keys(shares).forEach(function (modelId) {
        var raw = Number(shares[modelId]);
        if (!isFinite(raw)) return;
        var pct = Math.round(raw);
        if (pct <= 0) return;
        next[modelId] = Math.min(100, pct);
      });
    }
    allocationShares = byId('workloadPanel').open ? next : {};
    applyAllocation();
  }
  document.addEventListener('pf-allocation', onAllocationEvent);
  function renderChart(result) {
    var wrap = byId('chart');
    clear(wrap);
    chartPoints = {};
    chartOverlay = null;
    chartSvg = null;
    chartDesc = null;
    chartAriaBase = '';
    chartTooltip = null;
    var models = result.models.concat(result.unavailable || []);
    var frontier = (result.frontier || []).filter(function (m) {
      return m && isFinite(m.cost) && m.cost >= 0 && isFinite(m.intelligence);
    });
    var basis = 'Effective cost';
    byId('chart-heading').textContent = 'Accessible frontier';
    var readout = byId('frontierReadout');
    var overview = frontier.length ? 'Least cost: ' + frontier[0].name +
      ' · Highest score: ' + frontier[frontier.length - 1].name :
      'No single model is estimated to fit. Try more time, a smaller task or another plan.';
    readout.textContent = overview;
    byId('chartCaption').textContent = '';
    if (!models.length) {
      byId('chartCaption').textContent = 'No cost estimate is available. See model scores and unknown limits in the table below.';
      updateAllocationLegend([]);
      return;
    }

    var W = Math.min(920, Math.max(440, window.innerWidth - 50)), H = 540;
    var margin = { top: 26, right: 30, bottom: 74, left: 70 };
    var plotW = W - margin.left - margin.right;
    var plotH = H - margin.top - margin.bottom;
    var plotRight = margin.left + plotW;
    var plotBottom = margin.top + plotH;

    var uncertainty = result.uncertainty || null;
    var band = uncertainty && uncertainty.band ? uncertainty.band : null;
    var bandPts = [];
    var bandMedianPts = [];
    if (band && band.cost && band.low && band.high) {
      for (var bi = 0; bi < band.cost.length; bi++) {
        if (band.low[bi] == null || band.high[bi] == null) continue;
        var bCost = Number(band.cost[bi]);
        var bLow = Number(band.low[bi]);
        var bHigh = Number(band.high[bi]);
        if (!(isFinite(bCost) && bCost > 0 && isFinite(bLow) && isFinite(bHigh))) continue;
        bandPts.push({ cost: bCost, low: bLow, high: bHigh });
        if (band.median && band.median[bi] !== null && band.median[bi] !== undefined) {
          var bMed = Number(band.median[bi]);
          if (isFinite(bMed)) bandMedianPts.push({ cost: bCost, median: bMed });
        }
      }
    }
    var bandLegend = byId('bandLegendLabel');
    if (bandLegend && uncertainty && uncertainty.assumptions) {
      bandLegend.textContent = fmtPct(uncertainty.assumptions.band) + ' modeled uncertainty band';
    }

    // $0 free-plan models live on a dedicated left rail so the positive-cost
    // log axis stays finite.
    var hasFree = models.some(function (m) { return m.cost === 0; });
    var hasUnknown = models.some(function (m) { return m.cost === null; });
    var minCost = Infinity, maxCost = -Infinity, minInt = Infinity, maxInt = -Infinity;
    models.forEach(function (m) {
      if (m.cost > 0) {
        if (m.cost < minCost) minCost = m.cost;
        if (m.cost > maxCost) maxCost = m.cost;
      }
      if (m.intelligence < minInt) minInt = m.intelligence;
      if (m.intelligence > maxInt) maxInt = m.intelligence;
    });
    var minYVal = minInt, maxYVal = maxInt;
    bandPts.forEach(function (p) {
      if (p.cost > 0) {
        if (p.cost < minCost) minCost = p.cost;
        if (p.cost > maxCost) maxCost = p.cost;
      }
      if (p.low < minYVal) minYVal = p.low;
      if (p.high > maxYVal) maxYVal = p.high;
    });
    if (!(minCost > 0) || !(maxCost > 0) || !isFinite(minCost) || !isFinite(maxCost)) {
      minCost = bandPts.length ? bandPts[0].cost : 0.001;
      maxCost = bandPts.length ? bandPts[bandPts.length - 1].cost : 1;
    }
    if (!(maxCost > minCost)) maxCost = minCost * 1.000001;
    var logMinAll = Math.log(minCost), logMaxAll = Math.log(maxCost);
    var logRange = logMaxAll - logMinAll;
    if (!(logRange > 0)) logRange = 1;
    var xPad = bandPts.length >= 2 ? 0.05 : 0.12;
    var domLogMin = logMinAll - logRange * xPad;
    var domLogMax = logMaxAll + logRange * xPad;
    var domMin = Math.exp(domLogMin), domMax = Math.exp(domLogMax);
    var unknownX = margin.left + (hasFree ? 68 : 26);
    var dataLeft = margin.left + (hasFree ? 46 : 0) + (hasUnknown ? 96 : 0);
    var dataW = plotRight - dataLeft;

    function xFor(cost) {
      if (cost === null) return unknownX;
      if (hasFree && cost <= 0) return margin.left + 10;
      return dataLeft + ((Math.log(cost) - domLogMin) / (domLogMax - domLogMin)) * dataW;
    }
    var yMin = Math.max(0, Math.floor((minYVal - 4) / 5) * 5);
    var yMax = Math.ceil((maxYVal + 3) / 5) * 5;
    var rawStep = (yMax - yMin) / 5;
    var steps = [1, 2, 5, 10, 20, 50, 100];
    var step = steps[steps.length - 1];
    for (var si = 0; si < steps.length; si++) { if (steps[si] >= rawStep) { step = steps[si]; break; } }
    yMin = Math.floor(yMin / step) * step;
    yMax = Math.ceil(yMax / step) * step;
    if (yMax <= yMin) yMax = yMin + step;
    function yFor(v) {
      return margin.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
    }

    var xticks = [];
    for (var power = Math.floor(Math.log10(domMin)); power <= Math.ceil(Math.log10(domMax)); power++) {
      [1, 2, 5].forEach(function (factor) {
        var tick = factor * Math.pow(10, power);
        if (tick >= domMin && tick <= domMax &&
            (!xticks.length || xFor(tick) - xFor(xticks[xticks.length - 1]) >= 80)) xticks.push(tick);
      });
    }
    if (!models.some(function (row) { return row.cost > 0; })) xticks = [];
    else if (!xticks.length) xticks = [minCost];

    var cheapest = result.summary && result.summary.cheapest;
    var quality = result.summary && result.summary.quality_pick;
    var ariaLabel = 'Pareto chart: ' + basis + ' per unit (log scale) versus AA Intelligence Index for ' +
      models.length + ' models. Frontier has ' + frontier.length + ' models.' +
      (cheapest ? ' Cheapest is ' + cheapest.name + ' at ' + fmtCost(cheapest.cost) + ' per task.' : '') +
      (quality ? ' Highest intelligence is ' + quality.name + ' at AA index ' + fmtIndex(quality.intelligence) + '.' : '') +
      (hasFree ? ' Free-plan models are shown on the $0 rail.' : '') +
      (bandPts.length >= 2 && uncertainty ? ' Shaded ' + fmtPct(uncertainty.assumptions.band) + ' modeled uncertainty band from ' + uncertainty.assumptions.draws + ' Monte Carlo draws.' : '');

    var svg = svgEl('svg', {
      'viewBox': '0 0 ' + W + ' ' + H,
      'role': 'group',
      'aria-label': ariaLabel,
      'preserveAspectRatio': 'xMidYMid meet'
    });
    var desc = svgEl('desc', null, ariaLabel);
    svg.appendChild(desc);
    chartSvg = svg;
    chartDesc = desc;
    chartAriaBase = ariaLabel;
    chartTooltip = tooltip;

    // Plot background + grid
    svg.appendChild(svgEl('rect', { x: margin.left, y: margin.top, width: plotW, height: plotH, fill: '#ffffff', stroke: '#cbd5e1', 'stroke-width': 1 }));
    if (hasFree) {
      var freeX = xFor(0);
      svg.appendChild(svgEl('line', { x1: freeX, y1: margin.top, x2: freeX, y2: plotBottom, stroke: '#86efac', 'stroke-width': 1.5, 'stroke-dasharray': '4 4' }));
      svg.appendChild(svgEl('text', { x: freeX, y: plotBottom + 20, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 600, fill: '#15803d' }, '$0'));
    }
    if (hasUnknown) {
      svg.appendChild(svgEl('text', {x:unknownX, y:plotBottom + 20, 'text-anchor':'middle', 'font-size':12, fill:'#64748b'}, 'Unknown'));
    }
    xticks.forEach(function (t) {
      var x = xFor(t);
      svg.appendChild(svgEl('line', { x1: x, y1: margin.top, x2: x, y2: plotBottom, stroke: '#e2e8f0', 'stroke-width': 1, 'stroke-dasharray': '3 4' }));
      var lbl = svgEl('text', { x: x, y: plotBottom + 20, 'text-anchor': 'middle', 'font-size': 12, fill: '#475569' }, fmtTick(t));
      svg.appendChild(lbl);
    });
    for (var yv = yMin; yv <= yMax + 1e-9; yv += step) {
      var y = yFor(yv);
      svg.appendChild(svgEl('line', { x1: margin.left, y1: y, x2: plotRight, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }));
      svg.appendChild(svgEl('text', { x: margin.left - 10, y: y + 4, 'text-anchor': 'end', 'font-size': 12, fill: '#475569' }, String(Math.round(yv))));
    }

    // Axis titles
    svg.appendChild(svgEl('text', {
      x: margin.left + plotW / 2, y: H - 14, 'text-anchor': 'middle', 'font-size': 14, 'font-weight': 600, fill: '#334155'
    }, basis + (sizePreset ? ' per message' : ' per unit') + ' (USD, log scale)'));
    svg.appendChild(svgEl('text', {
      x: 18, y: margin.top + plotH / 2, 'text-anchor': 'middle', 'font-size': 14, 'font-weight': 600, fill: '#334155',
      transform: 'rotate(-90 18 ' + (margin.top + plotH / 2) + ')'
    }, 'AA Intelligence Index (higher is better)'));

    function reason(row) {
      if (row.unavailable) return 'No usable quota before the deadline. Check plan limits and resets.';
      var reasons = [];
      if (row.intelligence < minScore) reasons.push('Below the selected difficulty (AA ' + minScore + ' required).');
      if (row.feasible === null) reasons.push('Quota unknown — completion cannot be confirmed.');
      if (row.feasible === false) reasons.push('Insufficient estimated quota: ' +
        Math.floor(row.coverage * 100) + '% of the task fits in ' + result.hours + 'h.');
      if (reasons.length) return reasons.join(' ');
      var better = frontier.find(function (other) {
        return other.cost <= row.cost && other.intelligence >= row.intelligence;
      });
      if (!row.on_frontier && better) {
        return 'Fits, but ' + better.name + ' scores ' + fmtIndex(better.intelligence) +
          ' at ' + fmtCost(better.cost) + (better.cost < row.cost ? ' (lower cost).' : ' (same cost).');
      }
      return 'Fits the selected task and deadline. No better score at this cost.';
    }
    function showModel(row) {
      readout.textContent = row.name + ' · AA ' + fmtIndex(row.intelligence) + ' · ' +
        (row.cost === null ? 'Cost unknown' : (row.unavailable ? 'Fresh quota: ' : '') + fmtCost(row.cost) +
          (sizePreset ? '/message' : '/unit')) + '\n' + reason(row);
    }
    function restoreReadout() {
      if (pinnedId && chartPoints[pinnedId]) showModel(chartPoints[pinnedId].row);
      else readout.textContent = overview;
    }
    byId('unpin').onclick = function () {
      pinnedId = null;
      paintMatrix();
      syncUrl();
      restoreReadout();
    };
    function inspect(node, row) {
      function show() { showModel(row); }
      node.style.cursor = 'help';
      node.addEventListener('pointerenter', show);
      node.addEventListener('focus', show);
      node.addEventListener('pointerleave', restoreReadout);
      node.addEventListener('blur', restoreReadout);
      node.addEventListener('click', function () {
        pinnedId = pinnedId === row.model_id ? null : row.model_id;
        paintMatrix();
        syncUrl();
        show();
      });
      node.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          node.dispatchEvent(new Event('click'));
        }
      });
    }
    function tooltip(row) {
      var text = row.name + ' \u2014 ' + (row.provider_name || row.provider) + ' ' + (row.plan_name || '') +
        '\n' + basis + ' ' + fmtCost(row.cost) + (sizePreset ? '/message' : '/unit') + ' · AA index ' + fmtIndex(row.intelligence);
      text += '\n' + reason(row);
      var share = allocationShares[row.model_id];
      if (share > 0) text += '\nWorkload share ' + share + '%';
      if (row.frontier_probability !== undefined && row.frontier_probability !== null && isFinite(row.frontier_probability)) {
        text += '\nP(frontier) ' + fmtProb(row.frontier_probability) +
          (uncertainty && uncertainty.assumptions
            ? ' over ' + uncertainty.assumptions.draws + ' draws (' + fmtPct(uncertainty.assumptions.band) + ' band)'
            : '');
      }
      text += '\nCapacity: ' + coverageLabel(row) + ' (' + humanCap(row.binding_cap) + ')' +
        '\n' + (row.allowance_source || '');
      return text;
    }
    function drawPoint(row, isFrontier) {
      var cx = xFor(row.cost), cy = yFor(row.intelligence);
      var color = isFrontier ? providerColor(row.provider) : '#64748b';
      var g = svgEl('g', {class:'model-point', tabindex:0, role:'button', 'data-id':row.model_id});
      inspect(g, row);
      g.appendChild(svgEl('circle', {cx:cx, cy:cy, r:11, fill:'transparent'}));
      var title = svgEl('title', null, tooltip(row));
      chartPoints[row.model_id] = { x: cx, y: cy, row: row, g: g, title: title };
      g.appendChild(title);
      if (isFrontier) {
        g.appendChild(svgEl('circle', { cx: cx, cy: cy, r: 12, fill: 'none', stroke: AMBER, 'stroke-width': 2.5, opacity: 0.95 }));
      }
      var attrs = {
        fill: color,
        stroke: isFrontier ? '#ffffff' : 'none',
        'stroke-width': isFrontier ? 1.8 : 0,
        opacity: isFrontier ? 1 : 0.65
      };
      if (row.provider === 'openai') {
        var r = isFrontier ? 7.5 : 5;
        var p = svgEl('polygon', { points: diamondPoints(cx, cy, r) });
        for (var k in attrs) p.setAttribute(k, attrs[k]);
        g.appendChild(p);
      } else if (row.provider === 'opencode') {
        var side = isFrontier ? 12 : 9;
        var sq = svgEl('rect', { x: cx - side / 2, y: cy - side / 2, width: side, height: side, rx: 2 });
        for (var k3 in attrs) sq.setAttribute(k3, attrs[k3]);
        g.appendChild(sq);
      } else {
        var c = svgEl('circle', { cx: cx, cy: cy, r: isFrontier ? 6.5 : 4.5 });
        for (var k2 in attrs) c.setAttribute(k2, attrs[k2]);
        g.appendChild(c);
      }
      svg.appendChild(g);
      return { x: cx, y: cy };
    }

    // Uncertainty band: pointwise Monte Carlo quantile envelope over the budget axis.
    if (bandPts.length >= 2 && uncertainty && uncertainty.assumptions) {
      var clipId = 'pf-plot-clip';
      var defs = svgEl('defs', {});
      var clip = svgEl('clipPath', { id: clipId });
      clip.appendChild(svgEl('rect', { x: margin.left, y: margin.top, width: plotW, height: plotH }));
      defs.appendChild(clip);
      svg.appendChild(defs);
      var bandGroup = svgEl('g', { 'clip-path': 'url(#' + clipId + ')' });
      var bandD = '';
      bandPts.forEach(function (p, i) {
        bandD += (i === 0 ? 'M ' : ' L ') + xFor(p.cost).toFixed(1) + ' ' + yFor(p.high).toFixed(1);
      });
      for (var bj = bandPts.length - 1; bj >= 0; bj--) {
        bandD += ' L ' + xFor(bandPts[bj].cost).toFixed(1) + ' ' + yFor(bandPts[bj].low).toFixed(1);
      }
      bandD += ' Z';
      bandGroup.appendChild(svgEl('path', {
        d: bandD, fill: '#64748b', 'fill-opacity': 0.18, stroke: 'none',
        'data-role': 'uncertainty-band'
      }));
      if (bandMedianPts.length >= 2) {
        var medianD = '';
        bandMedianPts.forEach(function (p, i) {
          medianD += (i === 0 ? 'M ' : ' L ') + xFor(p.cost).toFixed(1) + ' ' + yFor(p.median).toFixed(1);
        });
        bandGroup.appendChild(svgEl('path', {
          d: medianD, fill: 'none', stroke: '#64748b', 'stroke-width': 1.5,
          'stroke-dasharray': '2 4', opacity: 0.7, 'data-role': 'uncertainty-median'
        }));
      }
      svg.appendChild(bandGroup);
    }

    // Keep the frontier halos above the other points.
    var frontierIds = {};
    frontier.forEach(function (row) { frontierIds[row.model_id] = true; });
    models.forEach(function (row) {
      if (!frontierIds[row.model_id]) drawPoint(row, false);
    });

    // Keep each plan's own efficient choices visible even if another plan wins.
    var frontierPts = models.filter(function (row) {
      if (frontierIds[row.model_id]) return true;
      return !models.some(function (other) {
        if (other.provider !== row.provider || other.intelligence < row.intelligence) return false;
        var cost = row.cost ?? row.aa_list_cost_per_task;
        var alternative = other.cost ?? other.aa_list_cost_per_task;
        return alternative <= cost && (alternative < cost || other.intelligence > row.intelligence);
      });
    }).map(function (row) { return { row: row, x: xFor(row.cost), y: yFor(row.intelligence) }; });
    frontier.forEach(function (row) { drawPoint(row, true); });

    // Frontier labels: place rightmost points first with more candidate slots and
    // generous width estimates so the crowded high-cost/quality corner stays legible.
    var placed = [];
    var offsets = [];
    [14, 28, 44, 62].forEach(function (dx) {
      [-14, -34, -54, 18, 38, 58].forEach(function (dy) {
        offsets.push({ dx: dx, dy: dy, anchor: 'start' });
        offsets.push({ dx: -dx, dy: dy, anchor: 'end' });
      });
    });
    [-22, -44, -66, 26, 48, 70].forEach(function (dy) {
      offsets.push({ dx: 0, dy: dy, anchor: 'middle' });
    });
    var layoutPts = frontierPts.slice().sort(function (a, b) { return b.x - a.x; });
    layoutPts.forEach(function (pt) {
      var active = !!frontierIds[pt.row.model_id];
      var label = pt.row.name;
      if (W < 600) label = label.replace(/ 1214/g, '').replace(/^DeepSeek /, 'DS ');
      var w = label.length * 7.4 + 16;
      var h = 20;
      var best = null;
      offsets.forEach(function (off) {
        var tx = pt.x + off.dx;
        var ty = pt.y + off.dy;
        var bx = off.anchor === 'end' ? tx - w : (off.anchor === 'middle' ? tx - w / 2 : tx);
        var by = ty - h + 4;
        // Clamp inside plot
        var cx = Math.max(margin.left + 3, Math.min(bx, plotRight - w - 3));
        var cyBox = Math.max(margin.top + 3, Math.min(by, plotBottom - h - 3));
        // Re-derive text x from clamped box + anchor
        var textX = off.anchor === 'end' ? cx + w : (off.anchor === 'middle' ? cx + w / 2 : cx);
        var textY = cyBox + h - 5;
        var box = { x: cx, y: cyBox, w: w, h: h };
        // Overlap dominates; distance from the point breaks ties. Also lightly
        // discourage covering frontier markers so leaders/labels stay clear.
        var score = 0;
        placed.forEach(function (p) { score += overlapArea(box, p) * 1000; });
        frontierPts.forEach(function (other) {
          var mb = { x: other.x - 10, y: other.y - 10, w: 20, h: 20 };
          score += overlapArea(box, mb) * 4;
        });
        var dist = Math.abs(textX - pt.x) + Math.abs(textY - pt.y);
        score += dist * 0.25;
        if (!best || score < best.score) best = { score: score, box: box, textX: textX, textY: textY, anchor: off.anchor };
      });
      if (best) {
        placed.push(best.box);
        var needLeader = Math.abs(best.textX - pt.x) > 18 || Math.abs(best.textY - pt.y) > 20;
        if (needLeader) {
          var ex = Math.max(best.box.x, Math.min(pt.x, best.box.x + best.box.w));
          var ey = Math.max(best.box.y, Math.min(pt.y, best.box.y + best.box.h));
          svg.appendChild(svgEl('line', {
            x1: pt.x, y1: pt.y, x2: ex, y2: ey, stroke: active ? AMBER : '#94a3b8', 'stroke-width': 1.2, opacity: 0.8
          }));
        }
        svg.appendChild(svgEl('rect', {
          x: best.box.x, y: best.box.y, width: best.box.w, height: best.box.h,
          rx: 4, ry: 4, fill: '#ffffff', opacity: 0.9, stroke: '#e2e8f0', 'stroke-width': 1
        }));
        var name = svgEl('text', {
          x: best.textX, y: best.textY, 'text-anchor': best.anchor,
          'class':'model-label', 'font-size': 13, 'font-weight': 600, fill: active ? '#1e293b' : '#64748b'
        }, label);
        inspect(name, pt.row);
        svg.appendChild(name);
      }
    });

    chartOverlay = svgEl('g', { 'pointer-events': 'none' });
    svg.appendChild(chartOverlay);
    applyAllocation();
    wrap.appendChild(svg);
    var caption = byId('chartCaption');
    if (caption) {
      var captionText = models.length + ' models \u00b7 ' + frontier.length +
        ' on the accessible frontier. Hover for details. Select a model to track its coverage in the matrix.';
      caption.textContent = captionText;
    }
  }

  // ---------- Tables ----------
  function badgeSpan(row) {
    var b = el('span', badgeClass(row.provider), providerBadgeText(row));
    return b;
  }
  function renderFrontierTable(result) {
    var body = byId('frontierTableBody');
    clear(body);
    (result.frontier || []).forEach(function (row, idx) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', 'num', String(idx + 1)));
      var modelCell = el('td', null);
      modelCell.appendChild(el('span', 'model-name', row.name));
      modelCell.appendChild(el('span', 'model-sub', row.model_id + (row.plan_name ? ' \u00b7 ' + row.plan_name : '')));
      tr.appendChild(modelCell);
      var provCell = el('td', null);
      provCell.appendChild(badgeSpan(row));
      tr.appendChild(provCell);
      tr.appendChild(el('td', 'num', fmtIndex(row.intelligence)));
      tr.appendChild(el('td', 'num', fmtProb(row.frontier_probability)));
      tr.appendChild(el('td', 'num', fmtCost(row.cost)));
      tr.appendChild(el('td', 'num', fmtCost(row.aa_list_cost_per_task)));
      tr.appendChild(el('td', 'num', coverageLabel(row)));
      tr.appendChild(el('td', null, humanCap(row.binding_cap)));
      tr.appendChild(el('td', null, assumptionNote(row)));
      body.appendChild(tr);
    });
    byId('frontierSection').hidden = false;
  }
  function renderAllTable(result) {
    var body = byId('allTableBody');
    clear(body);
    var sorted = (result.models || []).slice().sort(function (a, b) {
      return ((a.cost ?? Infinity) - (b.cost ?? Infinity)) || (b.intelligence - a.intelligence);
    });
    sorted.forEach(function (row) {
      var tr = document.createElement('tr');
      var markerCell = el('td', null);
      if (row.on_frontier) {
        var star = el('span', 'frontier-marker', '\u2605');
        star.setAttribute('aria-label', 'On frontier'); star.setAttribute('role', 'img'); star.title = 'On frontier';
        markerCell.appendChild(star);
      } else {
        markerCell.textContent = '';
      }
      tr.appendChild(markerCell);
      var modelCell = el('td', null);
      modelCell.appendChild(el('span', 'model-name', row.name));
      modelCell.appendChild(el('span', 'model-sub', row.model_id));
      tr.appendChild(modelCell);
      var provCell = el('td', null);
      provCell.appendChild(badgeSpan(row));
      tr.appendChild(provCell);
      tr.appendChild(el('td', 'num', fmtCost(row.cost)));
      tr.appendChild(el('td', 'num', fmtIndex(row.intelligence)));
      tr.appendChild(el('td', 'num', fmtProb(row.frontier_probability)));
      tr.appendChild(el('td', 'num', fmtCost(row.aa_list_cost_per_task)));
      tr.appendChild(el('td', 'num', coverageLabel(row)));
      tr.appendChild(el('td', null, humanCap(row.binding_cap)));
      tr.appendChild(el('td', null, row.allowance_source || '—'));
      body.appendChild(tr);
    });
    var summary = byId('allModelsSummary');
    if (summary) summary.textContent = 'All ' + sorted.length + ' models';
  }

  // ---------- Render orchestration ----------
  function coverageLabel(row) {
    if (row.coverage === null) return 'Unknown';
    function count(n) { return n.toLocaleString(undefined, {maximumFractionDigits: 1}); }
    return count(row.available_units) + (row.capacity_range ? ' (' + row.capacity_range.map(count).join('–') + ')' : '') +
      ' units · ' + Math.floor(row.coverage * 100) + '%';
  }
  function tokenProfile() {
    var values = {};
    document.querySelectorAll('[data-token]').forEach(function (field) {
      if (field.value) values[field.dataset.token] = field.valueAsNumber;
    });
    return Object.keys(values).length ? values : undefined;
  }

  var sizes = {Small: 5, Medium: 50, Large: 500};
  var deadlines = {'5h': '5 hours', day: '1 day', week: '1 week', month: '1 month'};
  var messageProfile = {input: 4000, output: 1000, messages: 1};
  var sizePreset = null;
  var minScore = 0;
  var matrixCells = [];
  var pinnedId = null;

  function selectSize(size) {
    sizePreset = size;
    byId('workUnits').value = sizes[size];
    document.querySelectorAll('[data-token]').forEach(function (field) {
      field.value = messageProfile[field.dataset.token] ?? '';
    });
  }

  function setupMatrix(params) {
    pinnedId = params.pin || null;
    var matrix = byId('sizeMatrix');
    ['Finish in'].concat(Object.keys(sizes)).forEach(function (text) {
      matrix.appendChild(el('span', null, text));
    });
    Object.keys(deadlines).forEach(function (key) {
      matrix.appendChild(el('span', null, deadlines[key]));
      var hours = window.ParetoCore.parseHorizon(key).days * 24;
      Object.keys(sizes).forEach(function (size) {
        var button = el('button');
        button.type = 'button';
        button.appendChild(el('strong', null, '–'));
        button.addEventListener('click', function () {
          selectSize(size);
          window.PFSetHours(hours);
          render();
        });
        matrix.appendChild(button);
        matrixCells.push({button:button, size:size, hours:hours, deadline:deadlines[key]});
      });
    });
    byId('difficulty').querySelectorAll('[data-floor]').forEach(function (button) {
      if (params.difficulty === button.dataset.floor) minScore = Number(params.difficulty);
      button.addEventListener('click', function () {
        minScore = Number(button.dataset.floor);
        render();
      });
    });
    if (Object.prototype.hasOwnProperty.call(sizes, params.size)) selectSize(params.size);
    else if (!params.size && !params.workUnits && !location.hash.startsWith('#workload=')) selectSize('Medium');
  }

  function paintMatrix() {
    var pinned = chartPoints[pinnedId];
    if (!pinned || !pinned.row) pinnedId = null;
    Object.keys(chartPoints).forEach(function (id) {
      chartPoints[id].g.setAttribute('aria-pressed', id === pinnedId);
    });
    byId('unpin').hidden = !pinnedId;
    byId('sizeMatrixCaption').textContent = !pinnedId ? 'Models with enough quota and quality' :
      pinned.row.name + ' · coverage for preset sizes. Gold marks the accessible frontier.';
    byId('trackHint').textContent = pinnedId ? 'Tracking ' + pinned.row.name + ' in the matrix. Select it again to clear.' :
      'Select a point or label to track that model across all sizes and deadlines.';
    matrixCells.forEach(function (cell) {
      var button = cell.button;
      var heat = 0, text = '–', detail = 'Select a subscription', onFrontier = false;
      if (cell.models && !pinnedId) {
        heat = cell.fits.length / Math.max(1, cell.models.length);
        text = cell.fits.length;
        detail = text + ' models fit';
        if (text) detail += ': ' + cell.fits.map(function (model) { return model.name; }).join(', ');
      } else if (cell.models) {
        var model = cell.models.find(function (row) { return row.id === pinnedId; });
        if (!model) {
          text = '0%';
          detail = 'Unavailable before deadline';
        } else if (model.score < minScore) {
          text = 'Low';
          detail = 'Below the selected difficulty';
        } else if (model.capacity === null) {
          text = '?';
          detail = 'Quota unknown';
        } else {
          heat = Math.min(1, (model.capacity / model.burn + 1e-8) / sizes[cell.size]);
          text = Math.floor(heat * 100) + '%';
          onFrontier = heat === 1 && !cell.fits.some(function (other) {
            return other.cost <= model.cost && other.score >= model.score &&
              (other.cost < model.cost || other.score > model.score);
          });
          detail = text + ' coverage' + (onFrontier ? ' · on frontier' : '');
        }
      }
      button.firstChild.textContent = text;
      button.style.setProperty('--heat', heat);
      button.classList.toggle('on-frontier', onFrontier);
      button.title = cell.size + ' · ' + cell.deadline + ' · ' + detail;
      button.setAttribute('aria-label', button.title);
    });
  }

  function updateMatrix(options) {
    var hours = window.PFQuotaSettings().hours;
    var capacities = {};
    byId('difficulty').querySelectorAll('[data-floor]').forEach(function (button) {
      button.setAttribute('aria-pressed', Number(button.dataset.floor) === minScore);
    });
    matrixCells.forEach(function (cell) {
      var button = cell.button;
      button.setAttribute('aria-pressed', cell.hours === hours && cell.size === sizePreset);
      button.disabled = !options;
      if (!options) {
        cell.models = null;
        return;
      }
      // One shared capacity calculation per deadline, not a simulation per cell.
      if (!capacities[cell.hours]) {
        var settings = window.PFQuotaSettings();
        settings.preview = true;
        settings.hours = cell.hours;
        if (settings.usage) settings.usage = window.ParetoCore.scopeUsage(settings.usage, options.subscriptions);
        var preset = Object.assign({}, options, {
          hours:cell.hours, horizon:{days:cell.hours / 24}, tokens:messageProfile
        });
        capacities[cell.hours] = window.PFCapacity(snapshot, preset, settings).models;
      }
      var models = capacities[cell.hours];
      cell.models = models;
      cell.fits = models.filter(function (model) {
        return model.score >= minScore && model.capacity !== null &&
          model.capacity / model.burn + 1e-8 >= sizes[cell.size];
      });
    });
  }

  function availableModels(options) {
    var settings = window.PFQuotaSettings();
    var panelOpen = byId('workloadPanel').open;
    if (!panelOpen) allocationShares = {};
    if (settings.error) throw new Error(settings.error);
    settings.preview = true;
    options.hours = settings.hours;
    options.workUnits = byId('workUnits').valueAsNumber || 1;
    if (settings.usage) settings.usage = window.ParetoCore.scopeUsage(settings.usage, options.subscriptions);
    var capacity = window.PFCapacity(snapshot, options, settings);
    var eligible = capacity.models;
    var usage = settings.usage;
    var lines = ['Within ' + settings.hours + 'h'];
    lines[0] += ' · ' + eligible.length + ' models · ' +
      (usage ? 'local snapshot' : 'estimated without usage data');
    options.subscriptions.forEach(function (sub) {
      var key = sub.provider + '/' + sub.plan;
      var entry = usage && usage.subscriptions && (usage.subscriptions[key] ||
        usage.subscriptions[sub.provider + ':' + sub.plan]);
      var windows = entry && entry.windows || {};
      var readings = [];
      ['5h', 'week', 'month'].forEach(function (period) {
        var item = windows[period];
        if (!item || item.used_pct == null) return;
        var reset = Date.parse(item.resets_at || item.resetsAt);
        if (reset <= Date.now()) return;
        readings.push(period + ': ' + Number((100 - item.used_pct).toFixed(1)) + '% left' +
          (isFinite(reset) ? ' (resets ' + new Date(reset).toLocaleString() + ')' : ''));
      });
      var rows = eligible.filter(function (row) { return row.pool === sub.provider + ':' + sub.plan; });
      var status = !rows.length ? 'no eligible models' :
        rows[0].capacity === null ? 'task capacity unknown' :
        readings.length && entry.source === 'provider' && entry.coverage === 'complete' ? 'provider reading' : 'estimated capacity';
      lines.push(key + ' · ' + readings.concat(status).join(' · '));
    });
    byId('quotaSummary').textContent = lines.join('\n');
    return capacity;
  }

  function render() {
    if (!snapshot || !catalog) return;
    var loading = byId('loadingText');
    if (loading) loading.hidden = true;
    var hours = window.PFQuotaSettings().hours;
    document.querySelectorAll('input[name="horizon"]').forEach(function (radio) {
      radio.checked = window.ParetoCore.parseHorizon(radio.value).days * 24 === hours;
    });
    var collected = collectSubscriptions();
    byId('quotaSummary').textContent = '';
    byId('horizonHint').textContent = '';
    var options = {
      subscriptions: collected.weeklyError ? [] : collected.subscriptions,
      minScore: minScore,
      horizon: {days: hours / 24},
      tokens: tokenProfile(),
      as_of: new Date().toISOString()
    };
    if (!options.subscriptions.length) {
      pinnedId = null;
      updateMatrix(null);
      paintMatrix();
      syncUrl();
    }
    window.PFPlanner(snapshot, options);
    var empty = byId('emptyState');
    if (collected.weeklyError) {
      hideResultsSections();
      showError(collected.weeklyError);
      return;
    }
    showError('');

    if (!collected.subscriptions.length) {
      hideResultsSections();
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;

    var result;
    try {
      var eligible = availableModels(options);
      updateMatrix(options);
      result = window.ParetoCore.accessibleRank(snapshot, Object.assign({}, options, {
        uncertainty: selectedUncertainty()
      }), eligible);
      result.hours = hours;
      var quota = window.PFQuotaSettings();
      if (quota.usage || quota.freeUnits === 0) {
        var baseline = window.PFCapacity(snapshot, options, {preview:true, hours:hours});
        result.unavailable = baseline.models.filter(function (model) {
          return !result.models.some(function (row) { return row.model_id === model.id; });
        }).map(function (model) {
          return {name:model.name, model_id:model.id, provider:model.id.split('/')[0],
            intelligence:model.score, unavailable:true, cost:model.unpriced ? null : model.cost,
            feasible:false, coverage:0, available_units:0, allowance_source:'Reference cost with fresh quota'};
        });
      }
    } catch (err) {
      hideResultsSections();
      showError(err && err.message ? err.message : String(err));
      return;
    }
    try {
      byId('plusNote').hidden = !options.subscriptions.some(function (sub) {
        return sub.plan === 'plus' && !sub.weekly_allowance_usd;
      });
      var note = byId('openaiNote');
      note.hidden = !result.models.some(function (row) { return row.provider === 'openai' && row.cost === null; });
      note.firstElementChild.textContent = 'Some ChatGPT models have unknown capacity.';
      byId('frontier-heading').textContent = 'Accessible frontier';
      renderRecommendation(result);
      renderChart(result);
      paintMatrix();
      syncUrl();
      if (pinnedId) chartPoints[pinnedId].g.dispatchEvent(new Event('pointerenter'));
      byId('chartSection').hidden = false;
      renderFrontierTable(result);
      renderAllTable(result);
    } catch (err2) {
      showError(err2 && err2.message ? err2.message : String(err2));
      return;
    }
    // Horizon hint reflects core label
    var hint = byId('horizonHint');
    if (hint && result.horizon) {
      var tokens = options.tokens;
      hint.textContent = (sizePreset || 'Custom') + ' · ' + options.hours + 'h · ' + (tokens ?
        (((tokens.input || 0) + (tokens.cached || 0) + (tokens.output || 0)) * options.workUnits).toLocaleString() + ' tokens' :
        options.workUnits + ' benchmark tasks / Plus messages') +
        ' · ' + result.models.filter(function (row) { return row.feasible && row.intelligence >= minScore; }).length + ' fit';
    }
    var fetched = byId('snapshotFetched');
    var fetchedAt = (result.snapshot && result.snapshot.fetched_at) || snapshot.fetched_at;
    if (fetched && fetchedAt) fetched.textContent = String(fetchedAt);
  }

  // ---------- Init ----------
  function init() {
    document.addEventListener('pf-quota', render);
    byId('workloadPanel').addEventListener('change', function (event) {
      if (event.target.matches('input,select')) render();
    });
    document.querySelectorAll('#workUnits,[data-token]').forEach(function (field) {
      field.addEventListener('input', function () { sizePreset = null; render(); });
    });
    byId('openaiNote').querySelector('a').addEventListener('click', function () {
      byId('advanced-openai').open = true;
      byId('weekly-openai').focus();
    });
    var horizonRadios = document.querySelectorAll('input[name="horizon"]');
    Array.prototype.forEach.call(horizonRadios, function (radio) {
      radio.addEventListener('change', function () {
        window.PFSetHours(window.ParetoCore.parseHorizon(selectedHorizon()).days * 24);
        render();
      });
    });
    var copyBtn = byId('copyLinkBtn');
    if (copyBtn) copyBtn.addEventListener('click', onCopyClick);

    if (!window.ParetoCore) {
      showError('ParetoCore failed to load (core.js).');
      var lt = byId('loadingText');
      if (lt) lt.textContent = 'Could not load the ranking core.';
      return;
    }
    if (!window.fetch) {
      showError('Fetch is not available in this browser.');
      return;
    }
    fetch('./snapshot.json').then(function (resp) {
      if (!resp.ok) throw new Error('Snapshot request failed (HTTP ' + resp.status + ').');
      return resp.json();
    }).then(function (data) {
      snapshot = data;
      catalog = window.ParetoCore.subscriptionCatalog(snapshot);
      providers = catalog.providers || [];
      var params = parseParams();
      buildControls(params);
      if (Number(params.workUnits) >= 1) byId('workUnits').value = Number(params.workUnits);
      setupMatrix(params);
      if (!byId('workloadPanel').open) window.PFSetHours(window.ParetoCore.parseHorizon(selectedHorizon()).days * 24);
      setupUncertaintyControls(params);
      var fetched = byId('snapshotFetched');
      if (fetched && snapshot.fetched_at) fetched.textContent = String(snapshot.fetched_at);
      render();
    }).catch(function (err) {
      var lt2 = byId('loadingText');
      if (lt2) lt2.textContent = 'Could not load the model snapshot.';
      showError(err && err.message ? err.message : 'Failed to load snapshot.json.');
      hideResultsSections();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
