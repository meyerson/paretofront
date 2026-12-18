/*
 * ParetoFront workload-plan charts.
 *
 * window.PFCharts(container, plans, selectedPlan, settings, onBudget)
 *
 * Replaces the contents of `container` (expected to be full width) with two
 * linked, responsive SVG charts plus a details panel:
 *
 *   1. Cost vs coverage frontier — amortized cost (x) against covered pieces
 *      (y). The dashed amber staircase is the nondominated frontier; points
 *      at unchanged coverage are drawn as violet diamonds and called out as
 *      quality upgrades — or rebalances when coverage and quality are both
 *      flat but the tier mix changes (spelled out in the details).
 *   2. Difficulty x budget map — one column per plan at its amortized cost,
 *      three difficulty lanes (easy / medium / hard). Inside each cell the
 *      bar height is the covered fraction of that tier and the stacked
 *      segments are the per-model allocation mix (coloured by pool);
 *      hatching marks the uncovered remainder.
 *
 * Interaction: clicking/tapping a frontier point or a map column/cell, or
 * focusing it and pressing Enter/Space, calls onBudget(plan.cost). Arrow
 * keys move between points/cells. Hover/focus previews the plan (and, for a
 * map cell, that tier's allocation) in the details panel without changing
 * the budget. Selection always prioritises coverage, then quality.
 *
 * plans:    [{ cost, covered, quality,
 *              rows: [{ id, name, pool, counts: [easy, medium, hard],
 *                       cost, burn, capacity }] }] ascending cost, incl. $0.
 * settings: { counts: [easy, medium, hard], floors, units, budget, hours }
 *           (`floors` = AA score floor per tier; `units` = AA units per
 *            piece per tier (array/number) or a unit label; `budget` = the
 *            current budget; `hours` = amortization horizon in hours or a
 *            label.)
 *
 * No dependencies; plain script, ES5 style like the rest of the site.
 */
(function () {
  'use strict';

  var SVGNS = 'http://www.w3.org/2000/svg';
  var TIERS = [
    { key: 'easy', label: 'Easy' },
    { key: 'medium', label: 'Medium' },
    { key: 'hard', label: 'Hard' }
  ];
  var TIER_KEYS = [
    ['easy', 'e'],
    ['medium', 'med', 'm'],
    ['hard', 'h']
  ];
  var TIER_COLORS = ['#0f766e', '#d97706', '#6d28d9']; // easy, medium, hard
  var POOL_PALETTE = ['#0f766e', '#6d28d9', '#15803d', '#d97706', '#475569', '#0e7490', '#b45309', '#334155'];
  var TEAL = '#0f766e';
  var VIOLET = '#6d28d9';
  var GREEN = '#15803d';
  var AMBER = '#d97706';
  var INK = '#0f172a';
  var SLATE = '#475569';
  var SLATE_LIGHT = '#94a3b8';
  var GRID = '#e2e8f0';
  var BORDER = '#cbd5e1';
  var MAX_DETAIL_ROWS = 12;

  var uidCounter = 0;

  // ---------- generic helpers ----------
  function isObject(v) { return !!v && typeof v === 'object'; }
  function finiteNumber(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return isFinite(n) ? n : null;
    }
    return null;
  }
  function numOr(v, fallback) {
    var n = finiteNumber(v);
    return n === null ? fallback : n;
  }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function round10(v) { return parseFloat(Number(v).toFixed(10)); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(SVGNS, tag);
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }
  function safeFocus(node, preventScroll) {
    if (!node || typeof node.focus !== 'function') return;
    try {
      if (preventScroll) node.focus({ preventScroll: true });
      else node.focus();
    } catch (e) {
      try { node.focus(); } catch (e2) { /* not focusable in this engine */ }
    }
  }

  // ---------- formatting ----------
  function groupThousands(intPart) {
    return String(intPart).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function trimFixed(v, dp) {
    var s = Math.abs(v).toFixed(dp);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function fmtCount(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (Math.abs(v - Math.round(v)) < 1e-9) return groupThousands(String(Math.round(v)));
    return trimFixed(v, 2);
  }
  function fmtQuality(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (Math.abs(v - Math.round(v)) < 1e-9) return groupThousands(String(Math.round(v)));
    return trimFixed(v, 2);
  }
  // Precise money for details, following site/app.js fmtCost style.
  function fmtMoney(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var a = Math.abs(v);
    var sign = v < 0 ? '-' : '';
    if (a === 0) return '$0.00';
    if (a < 10) return sign + '$' + a.toFixed(4);
    var parts = a.toFixed(2).split('.');
    return sign + '$' + groupThousands(parts[0]) + '.' + parts[1];
  }
  // Short money for axis ticks / in-chart labels.
  function fmtTickMoney(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (v === 0) return '$0';
    var a = Math.abs(v);
    var sign = v < 0 ? '-' : '';
    var s;
    if (a >= 1) {
      var parts = a.toFixed(2).split('.');
      s = groupThousands(parts[0]) + '.' + parts[1];
      s = s.replace(/0+$/, '').replace(/\.$/, '');
    } else if (a >= 0.01) {
      s = trimFixed(a, 4);
    } else {
      s = trimFixed(a, 5);
    }
    return sign + '$' + s;
  }
  function fmtPct(frac) {
    if (!isFinite(frac)) return '—';
    return Math.round(frac * 100) + '%';
  }
  function fmtSigned(v, formatter) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (v > 0) return '+' + formatter(v);
    if (v < 0) return formatter(v);
    return formatter(0);
  }
  function pieceWord(n) { return Math.abs(Number(n) - 1) < 1e-9 ? 'piece' : 'pieces'; }

  // ---------- settings / tier values ----------
  function tierRaw(input, tier) {
    if (input === null || input === undefined) return undefined;
    if (Array.isArray(input)) return input[tier];
    if (isObject(input)) {
      var keys = TIER_KEYS[tier];
      for (var i = 0; i < keys.length; i++) {
        if (input[keys[i]] !== undefined) return input[keys[i]];
      }
    }
    return undefined;
  }
  function normalizeCounts(input) {
    var out = [0, 0, 0];
    for (var t = 0; t < 3; t++) {
      var n = finiteNumber(tierRaw(input, t));
      out[t] = (n !== null && n > 0) ? n : 0;
    }
    return out;
  }
  function normalizeFloors(input) {
    var out = [null, null, null];
    var single = finiteNumber(input);
    if (single !== null) {
      var v = Math.max(0, single);
      return [v, v, v];
    }
    for (var t = 0; t < 3; t++) {
      var n = finiteNumber(tierRaw(input, t));
      out[t] = n !== null ? Math.max(0, n) : null;
    }
    return out;
  }
  function normalizeSettings(settings) {
    var s = isObject(settings) ? settings : {};
    var budget = finiteNumber(s.budget);
    if (budget !== null && budget < 0) budget = 0;
    var hoursLabel = '';
    var h = finiteNumber(s.hours);
    if (h !== null && h > 0) hoursLabel = trimFixed(h, 2) + ' h';
    else if (typeof s.hours === 'string' && s.hours.trim()) hoursLabel = s.hours.trim().slice(0, 32);
    var unitsWord = '';
    if (typeof s.units === 'string' && s.units.trim()) unitsWord = s.units.trim().slice(0, 40);
    else if (isObject(s.units) && !Array.isArray(s.units)) {
      var u = s.units.label || s.units.name || s.units.unit;
      if (typeof u === 'string' && u.trim()) unitsWord = u.trim().slice(0, 40);
    }
    // AA units per piece, per tier (allocator semantics): array, or a
    // single number applied to every tier. Null where unspecified.
    var unitsPerTier = [null, null, null];
    var singleUnit = finiteNumber(s.units);
    if (singleUnit !== null) {
      var uv = Math.max(0, singleUnit);
      unitsPerTier = [uv, uv, uv];
    } else if (Array.isArray(s.units) || isObject(s.units)) {
      for (var t = 0; t < 3; t++) {
        var un = finiteNumber(tierRaw(s.units, t));
        unitsPerTier[t] = un !== null ? Math.max(0, un) : null;
      }
    }
    return {
      counts: normalizeCounts(s.counts),
      floors: normalizeFloors(s.floors),
      budget: budget,
      hoursLabel: hoursLabel,
      unitsWord: unitsWord,
      unitsPerTier: unitsPerTier
    };
  }

  // ---------- pools ----------
  function poolTokens(pool) {
    return String(pool || '').toLowerCase().split(/[^a-z0-9]+/).filter(function (t) { return !!t; });
  }
  function poolColor(pool, index) {
    var tokens = poolTokens(pool);
    var joined = ' ' + String(pool || '').toLowerCase() + ' ';
    if (tokens.indexOf('codex') >= 0 || tokens.indexOf('openai') >= 0 ||
        tokens.indexOf('chatgpt') >= 0 || tokens.indexOf('pro') >= 0 || joined.indexOf('codex') >= 0) {
      return VIOLET;
    }
    if (tokens.indexOf('go') >= 0) return TEAL;
    if (tokens.indexOf('zen') >= 0 || tokens.indexOf('opencode') >= 0) return GREEN;
    return POOL_PALETTE[Math.abs(index || 0) % POOL_PALETTE.length];
  }

  // ---------- plan normalization ----------
  function normalizeRow(raw, idx) {
    if (!isObject(raw)) return null;
    var name = raw.name || raw.id || raw.model_id || raw.model || ('Model ' + (idx + 1));
    var pool = '';
    if (raw.pool !== undefined && raw.pool !== null && String(raw.pool) !== '') pool = String(raw.pool);
    else if (raw.provider) pool = String(raw.provider);
    var counts = normalizeCounts(raw.counts);
    var cost = finiteNumber(raw.cost);
    var burn = finiteNumber(raw.burn);
    var capacity = finiteNumber(raw.capacity);
    if (capacity === null && raw.capacity === Infinity) capacity = Infinity;
    return {
      id: String(raw.id || raw.model_id || name),
      name: String(name),
      pool: pool,
      counts: counts,
      total: counts[0] + counts[1] + counts[2],
      cost: cost !== null && cost > 0 ? cost : 0,
      burn: burn !== null && burn >= 0 ? burn : null,
      capacity: capacity !== null && capacity >= 0 ? capacity : null,
      color: SLATE
    };
  }
  function normalizePlans(rawPlans) {
    var out = [];
    if (!Array.isArray(rawPlans)) return out;
    for (var idx = 0; idx < rawPlans.length; idx++) {
      var raw = rawPlans[idx];
      if (!isObject(raw)) continue;
      var cost = finiteNumber(raw.cost);
      if (cost === null || cost < 0) continue;
      var rows = [];
      var tierCounts = [0, 0, 0];
      if (Array.isArray(raw.rows)) {
        for (var r = 0; r < raw.rows.length; r++) {
          var row = normalizeRow(raw.rows[r], r);
          if (!row) continue;
          rows.push(row);
          for (var t = 0; t < 3; t++) tierCounts[t] += row.counts[t];
        }
      }
      var coveredRaw = finiteNumber(raw.covered);
      var covered = coveredRaw !== null && coveredRaw >= 0
        ? coveredRaw
        : tierCounts[0] + tierCounts[1] + tierCounts[2];
      var quality = numOr(raw.quality, 0);
      out.push({
        raw: raw,
        order: idx,
        cost: cost,
        covered: covered,
        quality: quality,
        rows: rows,
        tierCounts: tierCounts,
        tierRows: [[], [], []],
        type: 'base',
        flatStep: false,
        tierDelta: [0, 0, 0],
        deltaCovered: 0,
        deltaQuality: 0
      });
    }
    out.sort(function (a, b) {
      if (a.cost !== b.cost) return a.cost - b.cost;
      if (a.covered !== b.covered) return a.covered - b.covered;
      if (a.quality !== b.quality) return a.quality - b.quality;
      return a.order - b.order;
    });
    for (var i = 1; i < out.length; i++) {
      var dC = out[i].covered - out[i - 1].covered;
      var dQ = out[i].quality - out[i - 1].quality;
      out[i].deltaCovered = dC;
      out[i].deltaQuality = dQ;
      out[i].tierDelta = [
        out[i].tierCounts[0] - out[i - 1].tierCounts[0],
        out[i].tierCounts[1] - out[i - 1].tierCounts[1],
        out[i].tierCounts[2] - out[i - 1].tierCounts[2]
      ];
      if (dC > 1e-9) {
        out[i].type = 'coverage';
      } else {
        // Same coverage as the previous plan: either a pure quality
        // upgrade, or a rebalance (same quality, different tier mix).
        out[i].flatStep = true;
        out[i].type = dQ > 1e-9 ? 'upgrade' : 'rebalance';
      }
    }
    // Per-tier row lists (largest allocation first) for the map stacks.
    for (var p = 0; p < out.length; p++) {
      for (var tt = 0; tt < 3; tt++) {
        var list = out[p].rows.filter(function (row) { return row.counts[tt] > 0; });
        list.sort(function (a, b) {
          if (b.counts[tt] !== a.counts[tt]) return b.counts[tt] - a.counts[tt];
          if (a.name < b.name) return -1;
          if (a.name > b.name) return 1;
          return 0;
        });
        out[p].tierRows[tt] = list;
      }
    }
    return out;
  }
  function selectByBudget(plans, budget) {
    if (!plans.length) return -1;
    var eps = 1e-9 * Math.max(1, Math.abs(budget));
    var best = -1;
    for (var i = 0; i < plans.length; i++) {
      if (plans[i].cost > budget + eps) continue;
      if (best < 0 ||
          plans[i].covered > plans[best].covered + 1e-9 ||
          (Math.abs(plans[i].covered - plans[best].covered) <= 1e-9 &&
           plans[i].quality > plans[best].quality + 1e-9)) {
        best = i;
      }
    }
    return best < 0 ? 0 : best;
  }
  function resolveSelected(plans, selectedPlan, budget) {
    if (!plans.length) return -1;
    var n = finiteNumber(selectedPlan);
    if (n !== null && typeof selectedPlan === 'number') {
      if (Math.floor(n) === n && n >= 0 && n < plans.length) return n;
      return selectByBudget(plans, Math.max(0, n));
    }
    if (isObject(selectedPlan)) {
      var i;
      for (i = 0; i < plans.length; i++) {
        if (plans[i].raw === selectedPlan) return i;
      }
      var c = finiteNumber(selectedPlan.cost);
      if (c !== null) {
        var tol = 1e-9 * Math.max(1, Math.abs(c));
        var exact = [];
        for (i = 0; i < plans.length; i++) {
          if (Math.abs(plans[i].cost - c) <= tol) exact.push(i);
        }
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) {
          var cov = finiteNumber(selectedPlan.covered);
          var qual = finiteNumber(selectedPlan.quality);
          for (i = 0; i < exact.length; i++) {
            var p = plans[exact[i]];
            if ((cov === null || Math.abs(p.covered - cov) <= 1e-9) &&
                (qual === null || Math.abs(p.quality - qual) <= 1e-9)) return exact[i];
          }
          return exact[0];
        }
      }
    }
    if (budget !== null) return selectByBudget(plans, budget);
    return selectByBudget(plans, 0);
  }

  // ---------- axis ticks ----------
  function niceStep(range, targetTicks) {
    if (!(range > 0) || !isFinite(range)) return 1;
    var raw = range / Math.max(1, targetTicks);
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    if (!(mag > 0) || !isFinite(mag)) return 1;
    var norm = raw / mag;
    var stepNorm = norm < 1.5 ? 1 : (norm < 3.5 ? 2 : (norm < 7.5 ? 5 : 10));
    return stepNorm * mag;
  }
  function moneyAxis(domainValue, compact) {
    if (!(domainValue > 0) || !isFinite(domainValue)) return { max: 1, ticks: [0], step: 1 };
    var step = niceStep(domainValue, compact ? 4 : 6);
    var max = round10(Math.ceil((domainValue * 1.03) / step) * step);
    if (!(max > 0)) max = step;
    var ticks = [];
    for (var v = 0; v <= max + step * 0.5; v += step) ticks.push(round10(v));
    if (ticks.length > 9) {
      var thinned = [];
      for (var i = 0; i < ticks.length; i += 2) thinned.push(ticks[i]);
      if (thinned[thinned.length - 1] !== ticks[ticks.length - 1]) thinned.push(ticks[ticks.length - 1]);
      ticks = thinned;
    }
    return { max: max, ticks: ticks, step: step };
  }
  function countAxis(domainValue, compact) {
    if (!(domainValue > 0) || !isFinite(domainValue)) return { max: 1, ticks: [0], step: 1 };
    var step = niceStep(domainValue, compact ? 4 : 5);
    if (step < 1) step = 1;
    step = Math.ceil(step);
    // Pad half a step past the domain so a point at full coverage does
    // not sit exactly on the top plot border.
    var max = Math.ceil((domainValue + step * 0.5) / step) * step;
    var ticks = [];
    for (var v = 0; v <= max + 1e-9; v += step) ticks.push(round10(v));
    return { max: max, ticks: ticks, step: step };
  }
  function diamondPoints(cx, cy, r) {
    return cx + ',' + (cy - r) + ' ' + (cx + r) + ',' + cy + ' ' +
      cx + ',' + (cy + r) + ' ' + (cx - r) + ',' + cy;
  }
  function rectsOverlap(a, b) {
    return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }
  function overlapArea(a, b) {
    var ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    var oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return ox * oy;
  }

  // ---------- main entry ----------
  function PFCharts(container, plansInput, selectedPlan, settingsInput, onBudget) {
    if (typeof container === 'string' && document.querySelector) {
      container = document.querySelector(container);
    }
    if (!container || typeof container.appendChild !== 'function') return;

    var pendingFocus = container.__pfChartsFocus || null;
    container.__pfChartsFocus = null;
    if (typeof container.__pfChartsCleanup === 'function') {
      var prevCleanup = container.__pfChartsCleanup;
      container.__pfChartsCleanup = null;
      try { prevCleanup(); } catch (e) { /* replaced below anyway */ }
    }
    clearNode(container);

    var uid = 'pfc' + (++uidCounter);
    var settings = normalizeSettings(settingsInput);
    var plans = normalizePlans(plansInput);
    var selectedIndex = resolveSelected(plans, selectedPlan, settings.budget);

    // Pools (colour per distinct pool label, known providers first).
    var pools = [];
    var poolByKey = {};
    plans.forEach(function (plan) {
      plan.rows.forEach(function (row) {
        var key = row.pool || '';
        if (!Object.prototype.hasOwnProperty.call(poolByKey, key)) {
          var entry = {
            key: key,
            label: key || 'Unspecified pool',
            color: poolColor(key, pools.length)
          };
          poolByKey[key] = entry;
          pools.push(entry);
        }
        row.color = poolByKey[key].color;
      });
    });

    // Totals / denominators.
    var requestedTotal = settings.counts[0] + settings.counts[1] + settings.counts[2];
    var maxCost = 0;
    var maxCovered = 0;
    plans.forEach(function (p) {
      if (p.cost > maxCost) maxCost = p.cost;
      if (p.covered > maxCovered) maxCovered = p.covered;
    });
    var tierTotals = [0, 0, 0];
    for (var tt = 0; tt < 3; tt++) {
      if (settings.counts[tt] > 0) {
        tierTotals[tt] = settings.counts[tt];
      } else {
        var m = 0;
        plans.forEach(function (p) { if (p.tierCounts[tt] > m) m = p.tierCounts[tt]; });
        tierTotals[tt] = m;
      }
    }
    var totalPieces = requestedTotal > 0 ? requestedTotal : maxCovered;
    var domainCovered = Math.max(totalPieces, maxCovered);
    var domainCost = maxCost;
    if (settings.budget !== null && settings.budget > domainCost && domainCost > 0 &&
        settings.budget <= domainCost * 2) {
      domainCost = settings.budget;
    } else if (domainCost === 0 && settings.budget !== null && settings.budget > 0) {
      domainCost = settings.budget;
    }

    // Layout state (re-measured on container resize).
    var lastWidth = 0;
    var compact = false;
    var stacked = false;
    var viewW = 980;
    function measureLayout() {
      var w = 0;
      try {
        var rect = container.getBoundingClientRect ? container.getBoundingClientRect() : null;
        if (rect && rect.width) w = rect.width;
      } catch (e) { /* fall through */ }
      if (!w) w = container.clientWidth || 0;
      lastWidth = w;
      compact = w > 0 && w < 640;
      stacked = w > 0 && w < 940;
      viewW = w > 0 ? clamp(Math.round(w), 360, 980) : 980;
    }
    measureLayout();

    var refs = {
      detail: null,
      selectedChip: null,
      selectedSummary: null,
      pointNodes: [],
      cellNodes: [],
      colBgNodes: [],
      slider: null,
      sliderOut: null,
      prevBtn: null,
      nextBtn: null,
      frontierLabelUpdate: null,
      root: null
    };
    var hoverIndex = -1;
    var hoverTier = null;
    var rovingCell = null; // {plan, tier}

    // ----- derived display values -----
    function planIndexOf(plan) { return plans.indexOf(plan); }
    function tierCoveredCount(plan, tier) {
      var sum = plan.tierCounts[tier];
      if (tierTotals[tier] > 0) sum = Math.min(sum, tierTotals[tier]);
      return sum;
    }
    function coverageFrac(plan) {
      if (!(totalPieces > 0)) return 0;
      return clamp(plan.covered / totalPieces, 0, 1);
    }
    function tierDeltaText(plan) {
      var parts = [];
      for (var t = 0; t < 3; t++) {
        var d = plan.tierDelta[t];
        if (Math.abs(d) > 1e-9) {
          parts.push(TIERS[t].label + ' ' + (d > 0 ? '+' : '') + fmtCount(d));
        }
      }
      return parts.length ? parts.join(' · ') : 'no tier change';
    }
    function planTooltip(plan, i) {
      var lines = [];
      lines.push('Plan ' + (i + 1) + ' — ' + fmtMoney(plan.cost) + ' amortized');
      lines.push('Covered ' + fmtCount(plan.covered) + ' of ' + fmtCount(totalPieces) +
        (totalPieces > 0 ? ' (' + fmtPct(coverageFrac(plan)) + ')' : '') +
        ' · Quality ΣAA ' + fmtQuality(plan.quality));
      if (i > 0) {
        if (plan.type === 'upgrade') {
          lines.push('Quality upgrade: same coverage, quality ' +
            fmtSigned(plan.deltaQuality, fmtQuality) + ' vs previous plan.');
        } else if (plan.type === 'rebalance') {
          lines.push('Rebalance: same coverage and quality; allocation shifts ' +
            tierDeltaText(plan) + ' vs previous plan.');
        } else {
          lines.push('Vs previous: +' + fmtCount(plan.deltaCovered) + ' covered, quality ' +
            fmtSigned(plan.deltaQuality, fmtQuality) + '.');
        }
      }
      lines.push('Click to set the budget to ' + fmtMoney(plan.cost) + '.');
      return lines.join('\n');
    }
    function cellTooltip(plan, i, tier) {
      var coveredT = tierCoveredCount(plan, tier);
      var lines = [];
      lines.push(TIERS[tier].label + ' at ' + fmtMoney(plan.cost) + ' amortized: ' +
        fmtCount(coveredT) + ' of ' + fmtCount(tierTotals[tier]) + ' covered.');
      if (settings.unitsPerTier[tier] !== null && settings.unitsPerTier[tier] !== 1) {
        lines.push('Each covered piece is ' + fmtQuality(settings.unitsPerTier[tier]) +
          ' AA units; size scales cost and quota use, not the score.');
      }
      var rows = plan.tierRows[tier];
      if (rows.length) {
        rows.slice(0, 6).forEach(function (row) {
          lines.push('• ' + row.name + ' (' + (row.pool || 'pool n/a') + '): ×' +
            fmtCount(row.counts[tier]) + ' · ' + fmtMoney(row.cost));
        });
        if (rows.length > 6) lines.push('• … +' + (rows.length - 6) + ' more models');
      } else if (tierTotals[tier] > 0) {
        lines.push('No model allocated — all ' + fmtCount(tierTotals[tier]) + ' uncovered.');
      }
      lines.push('Click to set the budget to ' + fmtMoney(plan.cost) + '.');
      return lines.join('\n');
    }

    // ----- details panel -----
    function statBlock(label, value) {
      var d = el('div', 'pfc-stat');
      d.appendChild(el('span', 'pfc-stat-label', label));
      d.appendChild(el('span', 'pfc-stat-value', value));
      return d;
    }
    function rowMeta(row) {
      var parts = [fmtMoney(row.cost) + ' cost'];
      if (row.burn !== null) {
        parts.push('burn ' + trimFixed(row.burn, row.burn < 1 ? 6 : 4) + ' pool units');
      }
      if (row.capacity === Infinity) parts.push('pool capacity unbounded');
      else if (row.capacity !== null) parts.push('pool capacity ' + fmtCount(row.capacity));
      return parts.join(' · ');
    }
    function modelListItem(row, tierIdx) {
      var li = el('li', 'pfc-model-row');
      var dot = el('span', 'pfc-pool-dot');
      dot.style.background = row.color;
      dot.setAttribute('aria-hidden', 'true');
      li.appendChild(dot);
      var main = el('div', 'pfc-model-main');
      main.appendChild(el('span', 'pfc-model-name', row.name));
      main.appendChild(el('span', 'pfc-model-pool', row.pool || 'Unspecified pool'));
      li.appendChild(main);
      var chips = el('span', 'pfc-count-chips');
      var tiersToShow = tierIdx === null ? [0, 1, 2] : [tierIdx];
      tiersToShow.forEach(function (t) {
        if (row.counts[t] > 0) {
          var chip = el('span', 'pfc-count-chip', TIERS[t].label + ' ×' + fmtCount(row.counts[t]));
          chip.style.borderLeftColor = TIER_COLORS[t];
          chips.appendChild(chip);
        }
      });
      li.appendChild(chips);
      li.appendChild(el('span', 'pfc-model-meta', rowMeta(row)));
      return li;
    }
    function renderDetails(planIdx, tierIdx) {
      var detail = refs.detail;
      if (!detail) return;
      clearNode(detail);
      if (planIdx < 0 || !plans[planIdx]) {
        var emptyTitle = el('p', 'pfc-details-title', 'No plan selected');
        detail.appendChild(emptyTitle);
        detail.appendChild(el('p', 'pfc-details-sub',
          plans.length
            ? 'Select a point or a budget column to see its allocation.'
            : 'No plans are available to chart yet. Adjust the workload or subscriptions and the plans will appear here.'));
        return;
      }
      var plan = plans[planIdx];
      var isSelected = planIdx === selectedIndex;
      var eyebrow = isSelected ? 'Selected plan' : 'Plan preview — click to select';
      detail.appendChild(el('p', 'pfc-eyebrow', eyebrow));

      var title = el('p', 'pfc-details-title');
      title.appendChild(document.createTextNode(fmtMoney(plan.cost)));
      var titleSuffix = el('span', 'pfc-details-title-suffix', ' amortized');
      title.appendChild(titleSuffix);
      detail.appendChild(title);

      var badges = el('div', 'pfc-badges');
      if (isSelected) badges.appendChild(el('span', 'pfc-badge pfc-badge-selected', 'Selected'));
      if (planIdx === 0 && plan.cost === 0) {
        badges.appendChild(el('span', 'pfc-badge pfc-badge-base', '$0 baseline'));
      } else if (plan.type === 'upgrade') {
        badges.appendChild(el('span', 'pfc-badge pfc-badge-upgrade', 'Quality upgrade'));
      } else if (plan.type === 'rebalance') {
        badges.appendChild(el('span', 'pfc-badge pfc-badge-rebalance', 'Rebalanced mix'));
      } else if (plan.type === 'coverage') {
        badges.appendChild(el('span', 'pfc-badge pfc-badge-gain', 'Coverage gain'));
      }
      if (tierIdx !== null && tierIdx !== undefined) {
        badges.appendChild(el('span', 'pfc-badge pfc-badge-tier', TIERS[tierIdx].label + ' allocation'));
      }
      if (badges.hasChildNodes()) detail.appendChild(badges);

      var stats = el('div', 'pfc-stats');
      var avgQ = plan.covered > 0 ? fmtQuality(plan.quality / plan.covered) : '—';
      stats.appendChild(statBlock('Amortized cost', fmtMoney(plan.cost)));
      stats.appendChild(statBlock('Covered pieces',
        fmtCount(plan.covered) + (totalPieces > 0
          ? ' of ' + fmtCount(totalPieces) + ' (' + fmtPct(coverageFrac(plan)) + ')'
          : '')));
      stats.appendChild(statBlock('Quality · Σ AA scores', fmtQuality(plan.quality)));
      stats.appendChild(statBlock('Avg quality / covered piece', avgQ));
      detail.appendChild(stats);

      if (planIdx > 0) {
        var prev = plans[planIdx - 1];
        var callout;
        if (plan.type === 'upgrade') {
          callout = el('p', 'pfc-callout pfc-callout-upgrade');
          var txt = 'Quality upgrade at unchanged coverage: vs the previous plan at ' +
            fmtMoney(prev.cost) + ', coverage stays at ' + fmtCount(plan.covered) +
            ' ' + pieceWord(plan.covered) + ' while quality changes by ' +
            fmtSigned(plan.deltaQuality, fmtQuality) + ' (ΣAA ' + fmtQuality(prev.quality) +
            ' → ' + fmtQuality(plan.quality) + '). Cost rises by ' +
            fmtMoney(plan.cost - prev.cost) + '.';
          callout.textContent = txt;
        } else if (plan.type === 'rebalance') {
          callout = el('p', 'pfc-callout pfc-callout-upgrade');
          callout.textContent = 'Rebalance at unchanged coverage and quality: vs the previous plan at ' +
            fmtMoney(prev.cost) + ', coverage stays at ' + fmtCount(plan.covered) +
            ' ' + pieceWord(plan.covered) + ' and ΣAA stays at ' + fmtQuality(plan.quality) +
            ', but the allocation shifts (' + tierDeltaText(plan) + '). Cost rises by ' +
            fmtMoney(plan.cost - prev.cost) + '.';
        } else {
          callout = el('p', 'pfc-callout pfc-callout-gain');
          callout.textContent = 'Vs previous plan at ' + fmtMoney(prev.cost) + ': +' +
            fmtCount(plan.deltaCovered) + ' ' + pieceWord(plan.deltaCovered) + ' covered, quality ' +
            fmtSigned(plan.deltaQuality, fmtQuality) + ', cost +' +
            fmtMoney(plan.cost - prev.cost) + '.';
        }
        detail.appendChild(callout);
      }

      // Allocation by difficulty.
      detail.appendChild(el('p', 'pfc-section-label', 'Allocation by difficulty'));
      var tierList = el('div', 'pfc-tier-list');
      for (var t = 0; t < 3; t++) {
        var coveredT = tierCoveredCount(plan, t);
        var rowEl = el('div', 'pfc-tier-row' + (tierIdx === t ? ' is-focus' : ''));
        var labelWrap = el('span', 'pfc-tier-name');
        labelWrap.appendChild(document.createTextNode(TIERS[t].label));
        if (settings.unitsPerTier[t] !== null && settings.unitsPerTier[t] !== 1) {
          labelWrap.appendChild(el('span', 'pfc-floor-chip',
            fmtQuality(settings.unitsPerTier[t]) + ' AA units/piece'));
        }
        rowEl.appendChild(labelWrap);
        var track = el('span', 'pfc-tier-track');
        track.setAttribute('role', 'img');
        track.setAttribute('aria-label', TIERS[t].label + ': ' + fmtCount(coveredT) +
          ' of ' + fmtCount(tierTotals[t]) + ' covered');
        var fill = el('span', 'pfc-tier-fill');
        fill.style.width = (tierTotals[t] > 0 ? (coveredT / tierTotals[t]) * 100 : 0) + '%';
        fill.style.background = TIER_COLORS[t];
        track.appendChild(fill);
        rowEl.appendChild(track);
        rowEl.appendChild(el('span', 'pfc-tier-counts',
          tierTotals[t] > 0 ? fmtCount(coveredT) + ' / ' + fmtCount(tierTotals[t]) : 'none requested'));
        tierList.appendChild(rowEl);
      }
      detail.appendChild(tierList);

      // Model allocation (tier-filtered on map hover/focus).
      var listTitle = tierIdx === null || tierIdx === undefined
        ? 'Model allocation'
        : TIERS[tierIdx].label + ' models in this plan';
      detail.appendChild(el('p', 'pfc-section-label', listTitle));
      var rowsToShow;
      if (tierIdx === null || tierIdx === undefined) {
        rowsToShow = plan.rows.slice().sort(function (a, b) {
          if (b.total !== a.total) return b.total - a.total;
          if (b.cost !== a.cost) return b.cost - a.cost;
          return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
        });
      } else {
        rowsToShow = plan.tierRows[tierIdx].slice();
      }
      if (!rowsToShow.length) {
        detail.appendChild(el('p', 'pfc-details-empty',
          tierIdx === null || tierIdx === undefined
            ? 'No per-model allocation recorded for this plan.'
            : 'No model is allocated to ' + TIERS[tierIdx].label.toLowerCase() +
              ' pieces in this plan' + (tierTotals[tierIdx] > 0
                ? ' — all ' + fmtCount(tierTotals[tierIdx]) + ' remain uncovered.'
                : ' (none requested).')));
      } else {
        var ul = el('ul', 'pfc-model-list');
        var shown = rowsToShow.slice(0, MAX_DETAIL_ROWS);
        shown.forEach(function (row) {
          ul.appendChild(modelListItem(row, (tierIdx === null || tierIdx === undefined) ? null : tierIdx));
        });
        detail.appendChild(ul);
        if (rowsToShow.length > MAX_DETAIL_ROWS) {
          detail.appendChild(el('p', 'pfc-details-empty',
            '+' + (rowsToShow.length - MAX_DETAIL_ROWS) +
            ' more models — hover a difficulty cell to see its mix.'));
        }
        if (tierIdx !== null && tierIdx !== undefined && tierTotals[tierIdx] > 0) {
          var uncovered = Math.max(0, tierTotals[tierIdx] - tierCoveredCount(plan, tierIdx));
          if (uncovered > 0) {
            detail.appendChild(el('p', 'pfc-details-empty',
              'Uncovered: ' + fmtCount(uncovered) + ' of ' + fmtCount(tierTotals[tierIdx]) +
              ' ' + TIERS[tierIdx].label.toLowerCase() + ' pieces.'));
          }
        }
      }
    }

    // ----- selection / hover state -----
    function refreshCellTabIndexes() {
      if (!rovingCell) return;
      for (var i = 0; i < refs.cellNodes.length; i++) {
        if (!refs.cellNodes[i]) continue;
        for (var t = 0; t < 3; t++) {
          var node = refs.cellNodes[i][t];
          if (node) node.setAttribute('tabindex', (i === rovingCell.plan && t === rovingCell.tier) ? '0' : '-1');
        }
      }
    }
    function applySelectionVisual() {
      var i, t;
      for (i = 0; i < refs.pointNodes.length; i++) {
        var pn = refs.pointNodes[i];
        if (!pn) continue;
        var isSel = i === selectedIndex;
        if (isSel) pn.classList.add('is-selected'); else pn.classList.remove('is-selected');
        pn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
      }
      for (i = 0; i < refs.cellNodes.length; i++) {
        var colSel = i === selectedIndex;
        if (refs.colBgNodes[i]) {
          if (colSel) refs.colBgNodes[i].classList.add('is-selected');
          else refs.colBgNodes[i].classList.remove('is-selected');
        }
        if (!refs.cellNodes[i]) continue;
        for (t = 0; t < 3; t++) {
          var cn = refs.cellNodes[i][t];
          if (!cn) continue;
          if (colSel) cn.classList.add('is-selected-col'); else cn.classList.remove('is-selected-col');
          cn.setAttribute('aria-pressed', colSel ? 'true' : 'false');
        }
      }
      refreshCellTabIndexes();
      if (refs.slider && plans.length) {
        refs.slider.value = String(selectedIndex);
        var selPlan = plans[selectedIndex];
        if (selPlan) {
          refs.slider.setAttribute('aria-valuetext',
            fmtMoney(selPlan.cost) + ', covered ' + fmtCount(selPlan.covered) +
            ' of ' + fmtCount(totalPieces) + ', quality ' + fmtQuality(selPlan.quality));
        }
      }
      if (refs.sliderOut && plans[selectedIndex]) {
        refs.sliderOut.textContent = fmtMoney(plans[selectedIndex].cost);
      }
      if (refs.prevBtn) refs.prevBtn.disabled = selectedIndex <= 0;
      if (refs.nextBtn) refs.nextBtn.disabled = selectedIndex < 0 || selectedIndex >= plans.length - 1;
      if (refs.selectedChip) {
        if (plans[selectedIndex]) {
          refs.selectedChip.textContent = 'Selected: ' + fmtMoney(plans[selectedIndex].cost) +
            ' · ' + fmtCount(plans[selectedIndex].covered) + '/' + fmtCount(totalPieces) +
            ' covered · ΣAA ' + fmtQuality(plans[selectedIndex].quality);
          refs.selectedChip.hidden = false;
        } else {
          refs.selectedChip.hidden = true;
        }
      }
      if (refs.frontierLabelUpdate) refs.frontierLabelUpdate();
    }
    function selectPlan(index, callParent, opts) {
      if (index < 0 || index >= plans.length) return;
      opts = opts || {};
      selectedIndex = index;
      if (opts.tier !== null && opts.tier !== undefined) {
        rovingCell = { plan: index, tier: opts.tier };
      } else if (!rovingCell || rovingCell.plan !== index) {
        rovingCell = { plan: index, tier: 1 };
      }
      applySelectionVisual();
      if (hoverIndex < 0) renderDetails(selectedIndex, null);
      if (callParent) {
        container.__pfChartsFocus = {
          key: opts.focusKey || ('frontier:' + index),
          at: Date.now()
        };
        if (typeof onBudget === 'function') onBudget(plans[index].cost);
      }
    }
    function setHover(index, tierIdx) {
      clearHoverClasses();
      hoverIndex = index;
      hoverTier = (tierIdx === undefined ? null : tierIdx);
      if (refs.pointNodes[index]) refs.pointNodes[index].classList.add('is-hover');
      for (var t = 0; t < 3; t++) {
        if (refs.cellNodes[index] && refs.cellNodes[index][t]) {
          refs.cellNodes[index][t].classList.add('is-hover');
        }
      }
      if (refs.colBgNodes[index]) refs.colBgNodes[index].classList.add('is-hover');
      renderDetails(index, hoverTier);
    }
    function clearHoverClasses() {
      var i, t;
      for (i = 0; i < refs.pointNodes.length; i++) {
        if (refs.pointNodes[i]) refs.pointNodes[i].classList.remove('is-hover');
      }
      for (i = 0; i < refs.cellNodes.length; i++) {
        if (refs.colBgNodes[i]) refs.colBgNodes[i].classList.remove('is-hover');
        if (!refs.cellNodes[i]) continue;
        for (t = 0; t < 3; t++) {
          if (refs.cellNodes[i][t]) refs.cellNodes[i][t].classList.remove('is-hover');
        }
      }
    }
    function clearHover(index) {
      if (hoverIndex !== index) return;
      hoverIndex = -1;
      hoverTier = null;
      clearHoverClasses();
      renderDetails(selectedIndex, null);
    }
    function focusNode(node) { safeFocus(node, false); }
    function handleInteractiveKey(ev, planIdx, tierIdx) {
      var key = ev.key || '';
      if (key === 'Enter' || key === ' ' || key === 'Spacebar' || key === 'Space') {
        ev.preventDefault();
        selectPlan(planIdx, true, {
          focusKey: tierIdx === null ? ('frontier:' + planIdx) : ('map:' + planIdx + ':' + tierIdx),
          tier: tierIdx
        });
        return;
      }
      var n = plans.length;
      if (!n) return;
      var target = null;
      var handled = true;
      if (tierIdx === null) {
        if (key === 'ArrowRight' || key === 'ArrowDown') target = refs.pointNodes[Math.min(n - 1, planIdx + 1)];
        else if (key === 'ArrowLeft' || key === 'ArrowUp') target = refs.pointNodes[Math.max(0, planIdx - 1)];
        else if (key === 'Home') target = refs.pointNodes[0];
        else if (key === 'End') target = refs.pointNodes[n - 1];
        else handled = false;
      } else {
        if (key === 'ArrowRight') {
          var rp = Math.min(n - 1, planIdx + 1);
          target = refs.cellNodes[rp] && refs.cellNodes[rp][tierIdx];
        } else if (key === 'ArrowLeft') {
          var lp = Math.max(0, planIdx - 1);
          target = refs.cellNodes[lp] && refs.cellNodes[lp][tierIdx];
        } else if (key === 'ArrowUp' && tierIdx < 2) {
          target = refs.cellNodes[planIdx] && refs.cellNodes[planIdx][tierIdx + 1];
        } else if (key === 'ArrowDown' && tierIdx > 0) {
          target = refs.cellNodes[planIdx] && refs.cellNodes[planIdx][tierIdx - 1];
        } else if (key === 'Home') {
          target = refs.cellNodes[0] && refs.cellNodes[0][tierIdx];
        } else if (key === 'End') {
          target = refs.cellNodes[n - 1] && refs.cellNodes[n - 1][tierIdx];
        } else handled = false;
      }
      if (handled) {
        ev.preventDefault();
        if (target) focusNode(target);
      }
    }
    function attachInteractive(node, planIdx, tierIdx, focusKey) {
      node.addEventListener('click', function () {
        selectPlan(planIdx, true, { focusKey: focusKey, tier: tierIdx });
      });
      node.addEventListener('mouseenter', function () { setHover(planIdx, tierIdx); });
      node.addEventListener('mouseleave', function () { clearHover(planIdx); });
      node.addEventListener('focus', function () {
        if (tierIdx !== null) {
          rovingCell = { plan: planIdx, tier: tierIdx };
          refreshCellTabIndexes();
        }
        setHover(planIdx, tierIdx);
      });
      node.addEventListener('blur', function () { clearHover(planIdx); });
      node.addEventListener('keydown', function (ev) { handleInteractiveKey(ev, planIdx, tierIdx); });
    }

    // ----- shared axis helpers -----
    function xAxisTitle(forBudget) {
      return forBudget ? 'Budget — amortized cost (USD)' : 'Amortized cost (USD)';
    }
    function drawBudgetLine(svg, xFor, plotTop, plotBottom, plotLeft, plotRight, labelMode) {
      if (settings.budget === null || !plans.length) return;
      var bx = clamp(xFor(settings.budget), plotLeft, plotRight);
      svg.appendChild(svgEl('line', {
        x1: bx, y1: plotTop, x2: bx, y2: plotBottom,
        stroke: INK, 'stroke-width': 1.6, 'stroke-dasharray': '5 4', opacity: 0.55,
        'pointer-events': 'none'
      }));
      if (labelMode === 'none') return;
      // When the budget is exactly the selected plan's cost, the dashed
      // line runs through the selected point and its chip already shows
      // the amount — a second label there would collide with both.
      var sel = plans[selectedIndex];
      if (sel && Math.abs(sel.cost - settings.budget) <= 1e-9 * Math.max(1, Math.abs(settings.budget))) return;
      var label = 'budget ' + fmtTickMoney(settings.budget);
      var anchor = 'middle';
      var tx = bx;
      if (bx > plotRight - 64) { anchor = 'end'; tx = plotRight - 2; }
      else if (bx < plotLeft + 64) { anchor = 'start'; tx = plotLeft + 2; }
      var t = svgEl('text', {
        x: tx,
        y: labelMode === 'bottom' ? plotBottom - 9 : plotTop + 14,
        'text-anchor': anchor, 'class': 'pfc-budget-label',
        'font-size': 11, 'font-weight': 700, fill: INK, 'pointer-events': 'none'
      }, label);
      svg.appendChild(t);
    }
    function drawXAxis(svg, xInfo, xFor, plotTop, plotBottom, plotLeft, plotRight, title) {
      xInfo.ticks.forEach(function (tick) {
        var x = xFor(tick);
        svg.appendChild(svgEl('line', {
          x1: x, y1: plotTop, x2: x, y2: plotBottom,
          stroke: GRID, 'stroke-width': 1, 'stroke-dasharray': '3 4', 'pointer-events': 'none'
        }));
        var anchor = 'middle';
        var tx = x;
        if (x > plotRight - 26) { anchor = 'end'; tx = plotRight; }
        else if (x < plotLeft + 26) { anchor = 'start'; tx = plotLeft; }
        svg.appendChild(svgEl('text', {
          x: tx, y: plotBottom + 20, 'text-anchor': anchor,
          'font-size': 12, fill: SLATE, 'pointer-events': 'none'
        }, fmtTickMoney(tick)));
      });
      var w = parseFloat(svg.getAttribute('viewBox').split(' ')[2]);
      svg.appendChild(svgEl('text', {
        x: plotLeft + (plotRight - plotLeft) / 2, y: w ? (parseFloat(svg.getAttribute('viewBox').split(' ')[3]) - 12) : 0,
        'text-anchor': 'middle', 'font-size': 13, 'font-weight': 600, fill: '#334155',
        'pointer-events': 'none'
      }, title));
    }

    // ----- Chart A: cost vs coverage frontier -----
    function buildFrontierChart(wrap) {
      var W = viewW;
      var H = compact ? 430 : 470;
      var margin = { top: compact ? 24 : 30, right: compact ? 16 : 26, bottom: compact ? 64 : 68, left: compact ? 62 : 78 };
      var plotW = W - margin.left - margin.right;
      var plotH = H - margin.top - margin.bottom;
      var plotRight = margin.left + plotW;
      var plotBottom = margin.top + plotH;

      var xInfo = moneyAxis(domainCost, compact);
      var yInfo = countAxis(domainCovered, compact);
      var xMin = xInfo.max > 0 ? -xInfo.max * 0.018 : 0;
      function xFor(v) { return margin.left + ((v - xMin) / (xInfo.max - xMin)) * plotW; }
      function yFor(v) { return margin.top + (1 - clamp(v, 0, yInfo.max) / yInfo.max) * plotH; }

      var selected = plans[selectedIndex];
      var ariaLabel = 'Cost versus coverage frontier. Amortized cost ' +
        'on the horizontal axis, covered pieces out of ' + fmtCount(totalPieces) + ' on the vertical axis. ' +
        plans.length + ' nondominated plans' +
        (selected ? '. Selected plan costs ' + fmtMoney(selected.cost) + ', covers ' +
          fmtCount(selected.covered) + ' pieces, quality ΣAA ' + fmtQuality(selected.quality) + '.' : '.') +
        ' Activate a point to set the budget to that plan.';
      var svg = svgEl('svg', {
        'viewBox': '0 0 ' + W + ' ' + H,
        'class': 'pfc-svg pfc-frontier-svg',
        'role': 'group',
        'aria-label': ariaLabel,
        'preserveAspectRatio': 'xMidYMid meet'
      });
      svg.appendChild(svgEl('title', null, 'Cost vs coverage frontier'));
      svg.appendChild(svgEl('desc', null, ariaLabel));

      var defs = svgEl('defs', {});
      var grad = svgEl('linearGradient', { id: uid + '-fgrad', x1: '0', y1: '0', x2: '0', y2: '1' });
      grad.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#ffffff' }));
      grad.appendChild(svgEl('stop', { offset: '1', 'stop-color': '#f8fafc' }));
      defs.appendChild(grad);
      var clip = svgEl('clipPath', { id: uid + '-fclip' });
      clip.appendChild(svgEl('rect', { x: margin.left, y: margin.top, width: plotW, height: plotH }));
      defs.appendChild(clip);
      svg.appendChild(defs);

      svg.appendChild(svgEl('rect', {
        x: margin.left, y: margin.top, width: plotW, height: plotH,
        fill: 'url(#' + uid + '-fgrad)', stroke: BORDER, 'stroke-width': 1
      }));

      // Y grid + labels.
      yInfo.ticks.forEach(function (tick) {
        var y = yFor(tick);
        svg.appendChild(svgEl('line', {
          x1: margin.left, y1: y, x2: plotRight, y2: y,
          stroke: tick === 0 ? '#cbd5e1' : GRID, 'stroke-width': tick === 0 ? 1.4 : 1,
          'pointer-events': 'none'
        }));
        svg.appendChild(svgEl('text', {
          x: margin.left - 10, y: y + 4, 'text-anchor': 'end',
          'font-size': 12, fill: SLATE, 'pointer-events': 'none'
        }, fmtCount(tick)));
      });
      drawXAxis(svg, xInfo, xFor, margin.top, plotBottom, margin.left, plotRight, xAxisTitle(false));
      // Zero-cost axis emphasis.
      var zeroX = xFor(0);
      svg.appendChild(svgEl('line', {
        x1: zeroX, y1: margin.top, x2: zeroX, y2: plotBottom,
        stroke: '#99f6e4', 'stroke-width': 1.6, opacity: 0.9, 'pointer-events': 'none'
      }));

      drawBudgetLine(svg, xFor, margin.top, plotBottom, margin.left, plotRight, 'bottom');

      var pts = plans.map(function (p) { return { x: xFor(p.cost), y: yFor(p.covered) }; });
      var clipped = svgEl('g', { 'clip-path': 'url(#' + uid + '-fclip)' });
      if (pts.length) {
        // Area under the staircase.
        var areaD = 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1);
        for (var ai = 1; ai < pts.length; ai++) {
          areaD += ' L ' + pts[ai].x.toFixed(1) + ' ' + pts[ai - 1].y.toFixed(1);
          areaD += ' L ' + pts[ai].x.toFixed(1) + ' ' + pts[ai].y.toFixed(1);
        }
        areaD += ' L ' + pts[pts.length - 1].x.toFixed(1) + ' ' + plotBottom +
          ' L ' + pts[0].x.toFixed(1) + ' ' + plotBottom + ' Z';
        clipped.appendChild(svgEl('path', {
          d: areaD, fill: TEAL, 'fill-opacity': 0.07, stroke: 'none', 'pointer-events': 'none'
        }));
        // Staircase.
        if (pts.length > 1) {
          var d = 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1);
          for (var si = 1; si < pts.length; si++) {
            d += ' L ' + pts[si].x.toFixed(1) + ' ' + pts[si - 1].y.toFixed(1);
            d += ' L ' + pts[si].x.toFixed(1) + ' ' + pts[si].y.toFixed(1);
          }
          clipped.appendChild(svgEl('path', {
            d: d, fill: 'none', stroke: AMBER, 'stroke-width': 4,
            'stroke-opacity': 0.18, 'stroke-linejoin': 'round', 'pointer-events': 'none'
          }));
          clipped.appendChild(svgEl('path', {
            d: d, fill: 'none', stroke: AMBER, 'stroke-width': 2.6,
            'stroke-dasharray': '7 4', 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
            'pointer-events': 'none'
          }));
          // Quality-upgrade segments (same coverage) in violet.
          for (var ui = 1; ui < pts.length; ui++) {
            if (plans[ui].flatStep) {
              clipped.appendChild(svgEl('line', {
                x1: pts[ui - 1].x, y1: pts[ui - 1].y, x2: pts[ui].x, y2: pts[ui].y,
                stroke: VIOLET, 'stroke-width': 5, 'stroke-linecap': 'round', opacity: 0.45,
                'pointer-events': 'none'
              }));
            }
          }
        }
      }
      svg.appendChild(clipped);

      if (!plans.length) {
        svg.appendChild(svgEl('text', {
          x: margin.left + plotW / 2, y: margin.top + plotH / 2,
          'text-anchor': 'middle', 'font-size': 14, 'font-weight': 600, fill: SLATE_LIGHT,
          'pointer-events': 'none'
        }, 'No plans to plot yet'));
      }

      // Axis titles.
      svg.appendChild(svgEl('text', {
        x: 18, y: margin.top + plotH / 2, 'text-anchor': 'middle',
        'font-size': 13, 'font-weight': 600, fill: '#334155',
        transform: 'rotate(-90 18 ' + (margin.top + plotH / 2) + ')',
        'pointer-events': 'none'
      }, 'Covered pieces' + (domainCovered > 0 ? ' of ' + fmtCount(domainCovered) : '') + ' (higher is better)'));

      // Points.
      refs.pointNodes = [];
      var hitR = plans.length > 18 ? 11 : (compact ? 19 : 16);
      plans.forEach(function (plan, i) {
        var pt = pts[i];
        var g = svgEl('g', {
          'class': 'pfc-point' + (plan.flatStep ? ' is-upgrade' : ''),
          'tabindex': '0',
          'role': 'button',
          'aria-pressed': i === selectedIndex ? 'true' : 'false',
          'aria-label': planTooltip(plan, i).replace(/\n/g, ' '),
          'data-plan-index': String(i),
          'data-cost': String(plan.cost),
          'data-pf-focus-key': 'frontier:' + i
        });
        g.appendChild(svgEl('title', null, planTooltip(plan, i)));
        g.appendChild(svgEl('circle', {
          cx: pt.x, cy: pt.y, r: hitR, 'class': 'pfc-hit'
        }));
        g.appendChild(svgEl('circle', {
          cx: pt.x, cy: pt.y, r: 12.5, fill: 'none', stroke: AMBER,
          'stroke-width': 2.5, 'class': 'pfc-halo', 'pointer-events': 'none'
        }));
        g.appendChild(svgEl('circle', {
          cx: pt.x, cy: pt.y, r: 10.5, fill: 'none', stroke: TEAL,
          'stroke-width': 1.6, 'stroke-dasharray': '3 3', 'class': 'pfc-hover-ring',
          'pointer-events': 'none'
        }));
        if (plan.flatStep) {
          g.appendChild(svgEl('polygon', {
            points: diamondPoints(pt.x, pt.y, 8.5),
            fill: VIOLET, stroke: '#ffffff', 'stroke-width': 2,
            'class': 'pfc-core', 'pointer-events': 'none'
          }));
          g.appendChild(svgEl('circle', {
            cx: pt.x, cy: pt.y, r: 2.4, fill: '#ffffff', 'pointer-events': 'none'
          }));
        } else {
          g.appendChild(svgEl('circle', {
            cx: pt.x, cy: pt.y, r: 6.5, fill: TEAL, stroke: '#ffffff',
            'stroke-width': 2, 'class': 'pfc-core', 'pointer-events': 'none'
          }));
        }
        attachInteractive(g, i, null, 'frontier:' + i);
        svg.appendChild(g);
        refs.pointNodes[i] = g;
      });

      // Selected-plan label (only one at a time, so it can never collide).
      var labelG = svgEl('g', { 'class': 'pfc-selected-label', 'pointer-events': 'none' });
      svg.appendChild(labelG);
      refs.frontierLabelUpdate = function () {
        clearNode(labelG);
        if (selectedIndex < 0 || !pts[selectedIndex]) return;
        var plan = plans[selectedIndex];
        var pt = pts[selectedIndex];
        var text = fmtCount(plan.covered) + '/' + fmtCount(domainCovered) + ' · ' + fmtTickMoney(plan.cost);
        if (plan.flatStep) text += ' · ΣAA ' + fmtQuality(plan.quality);
        var fontSize = 12.5;
        var bw = text.length * (fontSize * 0.58) + 20;
        var bh = 25;
        var candidates = [
          { dx: 14, dy: -30, anchor: 'start' }, { dx: -14, dy: -30, anchor: 'end' },
          { dx: 14, dy: 16, anchor: 'start' }, { dx: -14, dy: 16, anchor: 'end' },
          { dx: 0, dy: -34, anchor: 'middle' }, { dx: 0, dy: 22, anchor: 'middle' },
          { dx: 20, dy: -14, anchor: 'start' }, { dx: -20, dy: -14, anchor: 'end' },
          { dx: 20, dy: 8, anchor: 'start' }, { dx: -20, dy: 8, anchor: 'end' }
        ];
        var best = null;
        candidates.forEach(function (cand) {
          var tx = pt.x + cand.dx;
          var ty = pt.y + cand.dy;
          var bx = cand.anchor === 'end' ? tx - bw : (cand.anchor === 'middle' ? tx - bw / 2 : tx);
          var by = ty;
          var cx = clamp(bx, margin.left + 3, Math.max(margin.left + 3, plotRight - bw - 3));
          var cy = clamp(by, margin.top + 3, Math.max(margin.top + 3, plotBottom - bh - 3));
          var box = { x: cx, y: cy, w: bw, h: bh };
          var score = 0;
          pts.forEach(function (other, oi) {
            if (oi === selectedIndex) return;
            score += overlapArea(box, { x: other.x - 9, y: other.y - 9, w: 18, h: 18 }) * 4;
          });
          var textX = cand.anchor === 'end' ? cx + bw : (cand.anchor === 'middle' ? cx + bw / 2 : cx);
          var textY = cy + bh - 8;
          score += (Math.abs(textX - pt.x) + Math.abs(textY - pt.y)) * 0.25;
          if (!best || score < best.score) {
            best = { score: score, box: box, textX: textX, textY: textY, anchor: cand.anchor };
          }
        });
        if (!best) return;
        var dist = Math.abs(best.textX - pt.x) + Math.abs(best.textY - pt.y);
        if (dist > 46) {
          var ex = clamp(pt.x, best.box.x, best.box.x + best.box.w);
          var ey = clamp(pt.y, best.box.y, best.box.y + best.box.h);
          labelG.appendChild(svgEl('line', {
            x1: pt.x, y1: pt.y, x2: ex, y2: ey, stroke: AMBER, 'stroke-width': 1.4, opacity: 0.85
          }));
        } else {
          labelG.appendChild(svgEl('circle', {
            cx: ex0(best, pt), cy: ey0(best, pt), r: 2.2, fill: AMBER, opacity: 0.9
          }));
        }
        labelG.appendChild(svgEl('rect', {
          x: best.box.x, y: best.box.y, width: bw, height: bh, rx: 8,
          fill: INK, stroke: AMBER, 'stroke-width': 1.4, opacity: 0.96
        }));
        labelG.appendChild(svgEl('text', {
          x: best.textX, y: best.textY, 'text-anchor': best.anchor,
          'font-size': fontSize, 'font-weight': 700, fill: '#ffffff'
        }, text));
        function ex0(b, p) { return clamp(p.x, b.box.x, b.box.x + b.box.w); }
        function ey0(b, p) { return clamp(p.y, b.box.y, b.box.y + b.box.h); }
      };

      wrap.appendChild(svg);
    }

    // ----- Chart B: difficulty x budget map -----
    function buildMapChart(wrap) {
      var W = viewW;
      var H = compact ? 400 : 384;
      var margin = { top: 24, right: compact ? 16 : 26, bottom: 66, left: compact ? 88 : 78 };
      var plotW = W - margin.left - margin.right;
      var plotH = H - margin.top - margin.bottom;
      var plotRight = margin.left + plotW;
      var plotBottom = margin.top + plotH;
      var laneOrder = [2, 1, 0]; // hard on top
      var laneH = plotH / 3;

      var xInfo = moneyAxis(domainCost, compact);
      var xMin = xInfo.max > 0 ? -xInfo.max * 0.018 : 0;
      function xFor(v) { return margin.left + ((v - xMin) / (xInfo.max - xMin)) * plotW; }

      var ariaLabel = 'Difficulty by budget map. Columns are plans at their amortized cost' +
        '; rows are hard, medium and easy pieces. Bars show the model mix covering each tier; hatching is uncovered.';
      var svg = svgEl('svg', {
        'viewBox': '0 0 ' + W + ' ' + H,
        'class': 'pfc-svg pfc-map-svg',
        'role': 'group',
        'aria-label': ariaLabel,
        'preserveAspectRatio': 'xMidYMid meet'
      });
      svg.appendChild(svgEl('title', null, 'Difficulty × budget map'));
      svg.appendChild(svgEl('desc', null, ariaLabel));

      var defs = svgEl('defs', {});
      var pattern = svgEl('pattern', {
        id: uid + '-hatch', width: 7, height: 7,
        patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)'
      });
      pattern.appendChild(svgEl('rect', { width: 7, height: 7, fill: '#eef2f7' }));
      pattern.appendChild(svgEl('line', {
        x1: 0, y1: 0, x2: 0, y2: 7, stroke: '#cbd5e1', 'stroke-width': 2
      }));
      defs.appendChild(pattern);
      var clip = svgEl('clipPath', { id: uid + '-mclip' });
      clip.appendChild(svgEl('rect', { x: margin.left, y: margin.top, width: plotW, height: plotH }));
      defs.appendChild(clip);
      svg.appendChild(defs);

      svg.appendChild(svgEl('rect', {
        x: margin.left, y: margin.top, width: plotW, height: plotH,
        fill: '#ffffff', stroke: BORDER, 'stroke-width': 1
      }));

      // Lane bands + separators + tier labels.
      laneOrder.forEach(function (tier, laneIdx) {
        var y = margin.top + laneIdx * laneH;
        if (laneIdx % 2 === 1) {
          svg.appendChild(svgEl('rect', {
            x: margin.left, y: y, width: plotW, height: laneH,
            fill: '#f8fafc', 'pointer-events': 'none'
          }));
        }
        if (laneIdx > 0) {
          svg.appendChild(svgEl('line', {
            x1: margin.left, y1: y, x2: plotRight, y2: y,
            stroke: GRID, 'stroke-width': 1, 'pointer-events': 'none'
          }));
        }
        var cy = y + laneH / 2;
        var labelText = TIERS[tier].label + (tierTotals[tier] > 0 ? ' · ' + fmtCount(tierTotals[tier]) : '');
        svg.appendChild(svgEl('text', {
          x: margin.left - 10, y: cy + 4,
          'text-anchor': 'end', 'font-size': 13, 'font-weight': 700, fill: '#1e293b',
          'pointer-events': 'none'
        }, labelText));
      });

      drawXAxis(svg, xInfo, xFor, margin.top, plotBottom, margin.left, plotRight, xAxisTitle(true));
      // Dashed budget line only — the frontier chart carries its label, and
      // this map's top row would collide with the per-cell counts.
      drawBudgetLine(svg, xFor, margin.top, plotBottom, margin.left, plotRight, 'none');

      // Column geometry: boundaries midway between successive plan costs.
      var n = plans.length;
      var xs = plans.map(function (p) { return xFor(p.cost); });
      var bounds = [];
      if (n) {
        bounds.push(margin.left);
        for (var bi = 1; bi < n; bi++) bounds.push((xs[bi - 1] + xs[bi]) / 2);
        bounds.push(plotRight);
        for (var bj = 1; bj < n; bj++) {
          svg.appendChild(svgEl('line', {
            x1: bounds[bj], y1: margin.top, x2: bounds[bj], y2: plotBottom,
            stroke: GRID, 'stroke-width': 1, 'pointer-events': 'none'
          }));
        }
      }

      var clipped = svgEl('g', { 'clip-path': 'url(#' + uid + '-mclip)' });
      svg.appendChild(clipped);

      // Selected / hover column backgrounds (behind cells).
      refs.colBgNodes = [];
      plans.forEach(function (plan, i) {
        var rect = svgEl('rect', {
          x: bounds[i] + 0.75, y: margin.top + 0.75,
          width: Math.max(0, bounds[i + 1] - bounds[i] - 1.5), height: plotH - 1.5,
          rx: 4, 'class': 'pfc-col-bg' + (i === selectedIndex ? ' is-selected' : ''),
          'pointer-events': 'none'
        });
        clipped.appendChild(rect);
        refs.colBgNodes[i] = rect;
      });

      if (!n) {
        svg.appendChild(svgEl('text', {
          x: margin.left + plotW / 2, y: margin.top + plotH / 2,
          'text-anchor': 'middle', 'font-size': 14, 'font-weight': 600, fill: SLATE_LIGHT,
          'pointer-events': 'none'
        }, 'No plans to map yet'));
      }

      // Cells, lane-major so tab order follows the visual lanes.
      refs.cellNodes = [];
      for (var li2 = 0; li2 < laneOrder.length; li2++) {
        var tier = laneOrder[li2];
        var laneY = margin.top + li2 * laneH;
        var barBottom = laneY + laneH - 9;
        var barTopMax = laneY + 8;
        var maxBarH = Math.max(4, barBottom - barTopMax);
        plans.forEach(function (plan, i) {
          var focusKey = 'map:' + i + ':' + tier;
          var colX = bounds[i];
          var colW = bounds[i + 1] - bounds[i];
          var hitX = colX;
          var hitW = colW;
          if (hitW < 12) {
            hitW = Math.min(14, plotW);
            hitX = clamp(xs[i] - hitW / 2, margin.left, Math.max(margin.left, plotRight - hitW));
          }
          var g = svgEl('g', {
            'class': 'pfc-cell' + (i === selectedIndex ? ' is-selected-col' : ''),
            'tabindex': '-1',
            'role': 'button',
            'aria-pressed': i === selectedIndex ? 'true' : 'false',
            'aria-label': cellTooltip(plan, i, tier).replace(/\n/g, ' '),
            'data-plan-index': String(i),
            'data-tier': String(tier),
            'data-cost': String(plan.cost),
            'data-pf-focus-key': focusKey
          });
          g.appendChild(svgEl('title', null, cellTooltip(plan, i, tier)));
          g.appendChild(svgEl('rect', {
            x: hitX, y: laneY, width: hitW, height: laneH, 'class': 'pfc-hit'
          }));

          var pad = colW >= 30 ? 6 : (colW >= 12 ? 2 : 0.5);
          var barX = colX + pad;
          var barW = Math.max(2, colW - pad * 2);
          if (colW <= 0) { barX = clamp(xs[i] - 1.5, margin.left, plotRight - 3); barW = 3; }

          var coveredT = tierCoveredCount(plan, tier);
          var totalT = tierTotals[tier];
          var frac = totalT > 0 ? clamp(coveredT / totalT, 0, 1) : 0;
          var barH = frac * maxBarH;

          if (totalT > 0) {
            // Uncovered remainder (hatched), anchored at the top.
            var uncTop = barTopMax;
            var uncBottom = barBottom - barH;
            if (uncBottom > uncTop + 0.5) {
              g.appendChild(svgEl('rect', {
                x: barX, y: uncTop, width: barW, height: uncBottom - uncTop,
                fill: 'url(#' + uid + '-hatch)', stroke: '#dbe3ee', 'stroke-width': 0.75,
                'pointer-events': 'none'
              }));
            }
            // Allocation stack, largest segment at the bottom.
            var yCursor = barBottom;
            plan.tierRows[tier].forEach(function (row) {
              var segH = totalT > 0 ? (row.counts[tier] / totalT) * maxBarH : 0;
              if (segH <= 0) return;
              if (segH < 1.4) segH = 1.4;
              var segY = yCursor - segH;
              if (segY < barTopMax) { segY = barTopMax; segH = Math.max(0, yCursor - segY); }
              if (segH <= 0) return;
              g.appendChild(svgEl('rect', {
                x: barX, y: segY, width: barW, height: segH,
                fill: row.color, stroke: '#ffffff', 'stroke-width': 0.75,
                'pointer-events': 'none'
              }));
              yCursor = segY;
            });
            // Count label when the column is wide enough to hold it.
            if (colW >= (compact ? 56 : 40)) {
              // White-on-dark when the bar nearly fills the lane (the label
              // then sits on the top allocation segment), slate otherwise.
              var onBar = frac >= 0.8;
              g.appendChild(svgEl('text', {
                x: colX + colW / 2, y: laneY + 15, 'text-anchor': 'middle',
                'font-size': 11, 'font-weight': 700,
                fill: onBar ? '#ffffff' : SLATE,
                stroke: onBar ? 'rgba(15,23,42,0.45)' : '#ffffff',
                'stroke-width': 3, 'paint-order': 'stroke',
                'class': 'pfc-cell-count', 'pointer-events': 'none'
              }, fmtCount(coveredT) + '/' + fmtCount(totalT)));
            }
          } else if (colW >= 72) {
            g.appendChild(svgEl('text', {
              x: colX + colW / 2, y: cyText(laneY, laneH), 'text-anchor': 'middle',
              'font-size': 11, fill: SLATE_LIGHT, 'pointer-events': 'none'
            }, 'none requested'));
          }
          // Cell outline (shown on hover/focus/selected via CSS classes).
          g.appendChild(svgEl('rect', {
            x: colX + 0.75, y: laneY + 0.75,
            width: Math.max(0, colW - 1.5), height: laneH - 1.5, rx: 3,
            fill: 'none', stroke: TEAL, 'stroke-width': 1.6,
            'class': 'pfc-cell-outline', 'pointer-events': 'none'
          }));
          function cyText(y0, h0) { return y0 + h0 / 2 + 4; }
          attachInteractive(g, i, tier, focusKey);
          clipped.appendChild(g);
          if (!refs.cellNodes[i]) refs.cellNodes[i] = [];
          refs.cellNodes[i][tier] = g;
        });
      }

      // Exact-cost ticks along the budget axis.
      if (n && n <= 24) {
        plans.forEach(function (plan, i) {
          var isSel = i === selectedIndex;
          svg.appendChild(svgEl('line', {
            x1: xs[i], y1: plotBottom, x2: xs[i], y2: plotBottom + (isSel ? 9 : 5),
            stroke: isSel ? AMBER : SLATE_LIGHT, 'stroke-width': isSel ? 3 : 1.5,
            'pointer-events': 'none'
          }));
        });
      }

      wrap.appendChild(svg);
    }

    // ----- legends -----
    function legendItem(className, label, swatchStyle) {
      var item = el('span', 'pfc-legend-item');
      var sw = el('span', className);
      sw.setAttribute('aria-hidden', 'true');
      if (swatchStyle) sw.setAttribute('style', swatchStyle);
      item.appendChild(sw);
      item.appendChild(el('span', null, label));
      return item;
    }
    function buildFrontierLegend(parent) {
      var legend = el('div', 'pfc-legend', null);
      legend.setAttribute('aria-label', 'Frontier chart legend');
      legend.appendChild(legendItem('pfc-sw pfc-sw-dot', 'Coverage gain'));
      legend.appendChild(legendItem('pfc-sw pfc-sw-diamond', 'Same coverage: quality upgrade / rebalance'));
      legend.appendChild(legendItem('pfc-sw pfc-sw-stair', 'Nondominated frontier'));
      legend.appendChild(legendItem('pfc-sw pfc-sw-halo', 'Selected plan'));
      parent.appendChild(legend);
    }
    function buildMapLegend(parent) {
      var legend = el('div', 'pfc-legend', null);
      legend.setAttribute('aria-label', 'Model pool legend');
      if (pools.length) {
        pools.forEach(function (pool) {
          var item = legendItem('pfc-sw pfc-sw-pool', pool.label, 'background:' + pool.color);
          item.title = pool.label;
          legend.appendChild(item);
        });
      } else {
        legend.appendChild(el('span', 'pfc-legend-item', 'No per-model pool data'));
      }
      legend.appendChild(legendItem('pfc-sw pfc-sw-hatch', 'Uncovered'));
      legend.appendChild(legendItem('pfc-sw pfc-sw-selected-col', 'Selected budget'));
      parent.appendChild(legend);
    }

    // ----- assemble -----
    function contextText() {
      var parts = [];
      if (requestedTotal > 0) parts.push(fmtCount(requestedTotal) + ' pieces requested');
      else if (totalPieces > 0) parts.push(fmtCount(totalPieces) + ' pieces in plan');
      if (settings.hoursLabel) parts.push('Deadline: ' + settings.hoursLabel);
      if (settings.unitsWord) parts.push('Units: ' + settings.unitsWord);
      parts.push('Selection prefers coverage, then quality');
      return parts.join(' · ');
    }

    function renderAll() {
      clearNode(container);
      refs.pointNodes = [];
      refs.cellNodes = [];
      refs.colBgNodes = [];
      refs.frontierLabelUpdate = null;
      refs.slider = null;
      refs.sliderOut = null;
      refs.prevBtn = null;
      refs.nextBtn = null;
      hoverIndex = -1;
      hoverTier = null;
      if (selectedIndex >= plans.length) selectedIndex = plans.length - 1;
      rovingCell = plans.length
        ? { plan: Math.max(0, selectedIndex), tier: 1 }
        : null;

      var root = el('div', 'pfc-root' + (compact ? ' pfc-compact' : '') + (stacked ? ' pfc-stack' : ''));
      refs.root = root;

      // Header strip.
      var head = el('div', 'pfc-head');
      head.appendChild(el('p', 'pfc-context', contextText()));
      var chip = el('span', 'pfc-selected-chip');
      chip.hidden = true;
      head.appendChild(chip);
      refs.selectedChip = chip;
      refs.selectedSummary = chip;
      root.appendChild(head);

      // Top row: frontier + details.
      var top = el('div', 'pfc-top');

      var frontierPanel = el('section', 'pfc-panel pfc-frontier-panel');
      frontierPanel.setAttribute('aria-labelledby', uid + '-frontier-title');
      var fHead = el('div', 'pfc-panel-head');
      var fTitles = el('div', 'pfc-panel-titles');
      fTitles.appendChild(el('h4', 'pfc-panel-title', 'Cost vs coverage frontier'));
      fTitles.setAttribute('id', uid + '-frontier-title');
      fTitles.appendChild(el('p', 'pfc-panel-sub',
        'Amortized cost (→) against covered pieces (↑). Diamonds spend more for quality at the same coverage — see details.'));
      fHead.appendChild(fTitles);
      frontierPanel.appendChild(fHead);
      buildFrontierLegend(frontierPanel);
      var fWrap = el('div', 'pfc-chart-wrap');
      frontierPanel.appendChild(fWrap);
      frontierPanel.appendChild(el('p', 'pfc-hint',
        'Click or tap a point — or focus it and press Enter — to set the budget. Arrow keys move between plans.'));
      top.appendChild(frontierPanel);

      var detailsPanel = el('section', 'pfc-panel pfc-details-panel');
      detailsPanel.setAttribute('aria-labelledby', uid + '-details-title');
      var dHead = el('div', 'pfc-panel-head');
      var dTitles = el('div', 'pfc-panel-titles');
      dTitles.appendChild(el('h4', 'pfc-panel-title', 'Plan details'));
      dTitles.setAttribute('id', uid + '-details-title');
      dTitles.appendChild(el('p', 'pfc-panel-sub', 'Coverage, quality and allocation for the selected or previewed plan.'));
      dHead.appendChild(dTitles);
      detailsPanel.appendChild(dHead);
      var detailDiv = el('div', 'pfc-details');
      detailDiv.setAttribute('aria-live', 'polite');
      detailsPanel.appendChild(detailDiv);
      refs.detail = detailDiv;
      top.appendChild(detailsPanel);
      root.appendChild(top);

      // Bottom: difficulty x budget map.
      var mapPanel = el('section', 'pfc-panel pfc-map-panel');
      mapPanel.setAttribute('aria-labelledby', uid + '-map-title');
      var mHead = el('div', 'pfc-panel-head');
      var mTitles = el('div', 'pfc-panel-titles');
      mTitles.appendChild(el('h4', 'pfc-panel-title', 'Difficulty × budget map'));
      mTitles.setAttribute('id', uid + '-map-title');
      mTitles.appendChild(el('p', 'pfc-panel-sub',
        'Columns are plans at their amortized cost; rows are difficulty. Stacked bars are the model mix covering each tier — hatching is uncovered.'));
      mHead.appendChild(mTitles);
      mapPanel.appendChild(mHead);
      buildMapLegend(mapPanel);
      var mWrap = el('div', 'pfc-chart-wrap');
      mapPanel.appendChild(mWrap);

      // Budget slider + steppers.
      var sliderRow = el('div', 'pfc-slider-row');
      var prevBtn = el('button', 'pfc-step-btn', '← Cheaper');
      prevBtn.type = 'button';
      prevBtn.setAttribute('aria-label', 'Select previous cheaper plan');
      prevBtn.setAttribute('data-pf-focus-key', 'prev');
      var slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'pfc-slider';
      slider.min = '0';
      slider.max = String(Math.max(0, plans.length - 1));
      slider.step = '1';
      slider.value = String(Math.max(0, selectedIndex));
      slider.disabled = plans.length <= 1;
      slider.setAttribute('aria-label', 'Budget plan');
      slider.setAttribute('data-pf-focus-key', 'slider');
      var sliderLabel = el('label', 'pfc-slider-label', 'Budget');
      sliderLabel.htmlFor = slider.id || (slider.id = uid + '-budget');
      var nextBtn = el('button', 'pfc-step-btn', 'Pricier →');
      nextBtn.type = 'button';
      nextBtn.setAttribute('aria-label', 'Select next pricier plan');
      nextBtn.setAttribute('data-pf-focus-key', 'next');
      var out = el('output', 'pfc-budget-out', plans[selectedIndex] ? fmtMoney(plans[selectedIndex].cost) : '—');
      out.htmlFor = slider.id;
      sliderRow.appendChild(sliderLabel);
      sliderRow.appendChild(prevBtn);
      sliderRow.appendChild(slider);
      sliderRow.appendChild(nextBtn);
      sliderRow.appendChild(out);
      mapPanel.appendChild(sliderRow);
      mapPanel.appendChild(el('p', 'pfc-hint',
        'Click a column or cell — or focus it and press Enter — to set the budget. Arrow keys move across budgets and between Easy, Medium and Hard.'));
      root.appendChild(mapPanel);

      refs.slider = slider;
      refs.sliderOut = out;
      refs.prevBtn = prevBtn;
      refs.nextBtn = nextBtn;

      prevBtn.addEventListener('click', function () {
        selectPlan(selectedIndex - 1, true, { focusKey: 'prev' });
      });
      nextBtn.addEventListener('click', function () {
        selectPlan(selectedIndex + 1, true, { focusKey: 'next' });
      });
      slider.addEventListener('input', function () {
        var idx = Math.round(Number(slider.value));
        if (plans[idx]) {
          out.textContent = fmtMoney(plans[idx].cost);
          renderDetails(idx, null);
        }
      });
      slider.addEventListener('change', function () {
        var idx = Math.round(Number(slider.value));
        if (idx >= 0 && idx < plans.length) {
          selectPlan(idx, true, { focusKey: 'slider' });
        }
      });

      container.appendChild(root);

      buildFrontierChart(fWrap);
      buildMapChart(mWrap);
      applySelectionVisual();
      renderDetails(selectedIndex, null);

      // Restore focus lost when a parent re-render replaced our DOM
      // mid-keyboard-interaction (see selectPlan).
      if (pendingFocus && pendingFocus.key && root.querySelector) {
        var fresh = (Date.now() - (pendingFocus.at || 0)) < 2500;
        var ae = document.activeElement;
        var lost = !ae || ae === document.body || ae === document.documentElement ||
          !(document.contains && document.contains(ae));
        if (fresh && lost) {
          var target = root.querySelector('[data-pf-focus-key="' + pendingFocus.key + '"]');
          if (target) safeFocus(target, true);
        }
        pendingFocus = null;
      }
    }

    renderAll();

    // Responsive re-render when the container crosses layout buckets.
    var resizeObs = null;
    var resizeHandler = null;
    function onPossibleResize() {
      var prevCompact = compact;
      var prevStacked = stacked;
      var prevW = lastWidth;
      measureLayout();
      var widthJump = prevW > 0 && Math.abs(lastWidth - prevW) > 72;
      if (compact !== prevCompact || stacked !== prevStacked || widthJump) renderAll();
    }
    if (typeof ResizeObserver !== 'undefined') {
      try {
        resizeObs = new ResizeObserver(onPossibleResize);
        resizeObs.observe(container);
      } catch (e) { resizeObs = null; }
    }
    if (!resizeObs && typeof window.addEventListener === 'function') {
      resizeHandler = onPossibleResize;
      window.addEventListener('resize', resizeHandler);
    }
    container.__pfChartsCleanup = function () {
      if (resizeObs && typeof resizeObs.disconnect === 'function') resizeObs.disconnect();
      resizeObs = null;
      if (resizeHandler && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', resizeHandler);
      }
      resizeHandler = null;
    };
  }

  window.PFCharts = PFCharts;
})();
