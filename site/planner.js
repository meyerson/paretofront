/*
 * ParetoFront planner dashboard.
 *
 * Exposes window.PFPlanner(snapshot, options). The host page calls it on the
 * initial render and on every change of the existing subscription controls.
 * The dashboard DOM is built exactly once; later calls only re-render the
 * result regions so in-progress inputs (counts, pasted usage, focus) survive.
 *
 * Capacity and allocation are delegated to window.PFCapacity /
 * window.PFAllocate; the interactive charts belong to window.PFCharts.
 * Both are cached on everything *except* the budget, so dragging the budget
 * slider (or a chart budget callback) only re-selects a plan from the
 * already-computed nondominated frontier.
 *
 * Privacy: pasted usage_state is parsed and kept in memory only. It is never
 * written to the URL and never sent over the network.
 */
(function () {
  'use strict';

  var DIFFICULTIES = [
    { key: 'easy', label: 'Easy', example: 'Known steps · rename, format, extract' },
    { key: 'medium', label: 'Medium', example: 'Some judgment · add tests, implement a feature' },
    { key: 'hard', label: 'Hard', example: 'Open-ended · diagnose a race, design a system' }
  ];
  var HOUR_PRESETS = [
    { hours: 4, label: '4h' },
    { hours: 8, label: '8h' },
    { hours: 24, label: '24h' },
    { hours: 168, label: '1 week' }
  ];
  var EPS = 1e-9;
  var SCENARIO_PREFIX = '#workload=';
  var SCENARIO_FIELDS = ['counts', 'units', 'floors', 'budget', 'hours', 'freeUnits'];

  function defaultSettings() {
    return {
      counts: [10, 0, 2],
      floors: [32, 38, 43],
      units: [1, 1, 1],
      budget: 1,
      hours: 8,
      usage: null,
      freeUnits: null
    };
  }

  var settings = defaultSettings();
  var preview = false;
  var previewPreference = true;
  var qualityStep = 0;
  var built = false;
  var refs = {};
  var snapshotToken = 0;
  var lastSnapshot = null;
  var lastOptions = {};
  var lastOptionsKey = '';
  var cached = {
    capacityKey: '',
    models: null,
    notes: [],
    plans: null,
    plansKey: ''
  };
  var lastRenderKey = '';
  var scenarioLinkError = '';
  var usageError = '';
  var currentNextCost = null;
  var pendingRender = false;

  // ---------- small helpers ----------
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }
  function byId(id) { return document.getElementById(id); }
  function finite(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
  }
  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }
  function fmtMoney(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var v = Number(value);
    if (v === 0) return '$0.00';
    var sign = v < 0 ? '-' : '';
    var abs = Math.abs(v);
    var body;
    if (abs < 1) {
      body = abs.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0');
      if (body.indexOf('.') < 0) body += '.00';
      else if (body.split('.')[1].length === 1) body += '0';
      // rounding $0.00004 up to $0.0001 etc. is fine; never collapse to $0
      if (Number(body) === 0 && abs > 0) body = abs.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.0');
    } else if (abs < 10) {
      body = abs.toFixed(2);
    } else {
      body = abs.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }
    return sign + '$' + body;
  }
  function fmtNum(value, digits) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var d = digits === undefined ? 1 : digits;
    var s = Number(value).toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function fmtCount(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var n = Number(value);
    if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
    return fmtNum(n, 2);
  }
  function stableStringify(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'number') return isFinite(value) ? String(value) : 'null';
    if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (Array.isArray(value)) {
      return '[' + value.map(stableStringify).join(',') + ']';
    }
    if (typeof value === 'object') {
      var keys = Object.keys(value).sort();
      var parts = [];
      for (var i = 0; i < keys.length; i++) {
        parts.push(JSON.stringify(keys[i]) + ':' + stableStringify(value[keys[i]]));
      }
      return '{' + parts.join(',') + '}';
    }
    return String(value);
  }
  function cloneSettings() {
    var usage = null;
    if (settings.usage) {
      try { usage = JSON.parse(JSON.stringify(settings.usage)); }
      catch (e) { usage = settings.usage; }
    }
    return {
      counts: settings.counts.slice(),
      floors: settings.floors.slice(),
      units: settings.units.slice(),
      budget: settings.budget,
      hours: settings.hours,
      usage: usage,
      freeUnits: settings.freeUnits
    };
  }
  function settingsKey(includeBudget) {
    var obj = {
      counts: settings.counts,
      floors: settings.floors,
      units: settings.units,
      hours: settings.hours,
      usage: settings.usage,
      freeUnits: settings.freeUnits
    };
    if (includeBudget) obj.budget = settings.budget;
    return stableStringify(obj);
  }

  // ---------- shareable workload scenarios (never usage) ----------
  function scenarioSettings() {
    return {
      counts: settings.counts.slice(),
      units: settings.units.slice(),
      floors: settings.floors.slice(),
      budget: settings.budget,
      hours: settings.hours,
      freeUnits: settings.freeUnits
    };
  }
  function scenarioNumberValid(value, min, max) {
    return typeof value === 'number' && isFinite(value) && value >= min && value <= max;
  }
  function scenarioTripletValid(value, min, max, integerOnly) {
    return Array.isArray(value) && value.length === 3 && value.every(function (item) {
      return scenarioNumberValid(item, min, max) && (!integerOnly || Math.floor(item) === item);
    });
  }
  function scenarioObjectValid(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    var keys = Object.keys(value);
    if (keys.length !== SCENARIO_FIELDS.length) return false;
    for (var i = 0; i < SCENARIO_FIELDS.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, SCENARIO_FIELDS[i])) return false;
    }
    return scenarioTripletValid(value.counts, 0, 20, true) &&
      scenarioTripletValid(value.units, 0.01, 10000, false) &&
      scenarioTripletValid(value.floors, 0, 100, false) &&
      scenarioNumberValid(value.budget, 0, Infinity) &&
      scenarioNumberValid(value.hours, 1, 728) &&
      (value.freeUnits === null || scenarioNumberValid(value.freeUnits, 0, Infinity));
  }
  function parseScenarioHash() {
    var hash = String(window.location.hash || '');
    if (hash.indexOf(SCENARIO_PREFIX) !== 0) return;
    try {
      var parsed = JSON.parse(decodeURIComponent(hash.slice(SCENARIO_PREFIX.length)));
      var step = parsed && parsed.previewQuality;
      var tokens = parsed && parsed.tokens;
      if (tokens && !Array.isArray(tokens) && (tokens.input || tokens.output || tokens.cached) &&
          Object.keys(tokens).every(function (key) {
            return ['input', 'cached', 'output', 'messages'].includes(key) &&
              Number.isSafeInteger(tokens[key]) && tokens[key] >= (key === 'messages' ? 1 : 0);
          })) delete parsed.tokens;
      if (step !== undefined && scenarioNumberValid(step, 0, 100)) delete parsed.previewQuality;
      if (!scenarioObjectValid(parsed)) {
        scenarioLinkError = 'Scenario link ignored: invalid settings or unsupported fields. Defaults are in use; no usage was imported.';
        return;
      }
      // Existing links from the allocator describe an amortized budget.
      previewPreference = step !== undefined;
      qualityStep = step || 0;
      settings.counts = parsed.counts.slice();
      settings.units = parsed.units.slice();
      settings.floors = parsed.floors.slice();
      settings.budget = parsed.budget;
      settings.hours = parsed.hours;
      if (tokens) {
        byId('tokenProfile').open = true;
        document.querySelectorAll('[data-token]').forEach(function (field) {
          field.value = tokens[field.dataset.token] ?? '';
        });
      }
      settings.freeUnits = parsed.freeUnits;
      settings.usage = null;
    } catch (e) {
      scenarioLinkError = 'Scenario link ignored: invalid settings or unsupported fields. Defaults are in use; no usage was imported.';
    }
  }

  // ---------- plan derivations ----------
  function planRows(plan) {
    return plan && Array.isArray(plan.rows) ? plan.rows : [];
  }
  function planCost(plan) {
    if (!plan) return null;
    var direct = finite(plan.cost);
    if (direct !== null) return direct;
    var sum = 0;
    var any = false;
    planRows(plan).forEach(function (row) {
      var c = finite(row && row.cost);
      if (c !== null) { sum += c; any = true; }
    });
    return any ? sum : null;
  }
  function assignedFromPlan(plan) {
    var perDifficulty = [0, 0, 0];
    var rows = planRows(plan);
    if (rows.length) {
      rows.forEach(function (row) {
        var counts = row && Array.isArray(row.counts) ? row.counts : [];
        for (var i = 0; i < 3; i++) {
          var n = finite(counts[i]);
          if (n !== null && n > 0) perDifficulty[i] += n;
        }
      });
      return { perDifficulty: perDifficulty, total: perDifficulty[0] + perDifficulty[1] + perDifficulty[2], known: true };
    }
    var covered = plan ? finite(plan.covered) : null;
    var requested = settings.counts[0] + settings.counts[1] + settings.counts[2];
    if (covered === null) return { perDifficulty: perDifficulty, total: 0, known: false };
    var total = covered <= 1 && covered >= 0 && requested > 0 ? covered * requested : covered;
    return { perDifficulty: perDifficulty, total: total, known: true };
  }
  function quotaPct(row) {
    if (!row) return null;
    var burn = finite(row.burn);
    var capacity = finite(row.capacity);
    if (burn === null || capacity === null || capacity <= 0) return null;
    return 100 * burn / capacity;
  }
  function fmtQuality(plan) {
    if (!plan) return '—';
    var q = finite(plan.quality);
    if (q === null) return '—';
    if (q >= 0 && q <= 1) return Math.round(q * 100) + '%';
    return fmtNum(q, 1);
  }
  function horizonLabel(options) {
    if (!options) return '';
    var h = options.horizon;
    if (h === undefined || h === null || h === '') return '';
    if (typeof h === 'string') return h;
    if (typeof h === 'object') {
      if (h.label) return String(h.label);
      if (h.days !== undefined && h.days !== null) return fmtNum(h.days, 1) + ' days';
      if (h.key) return String(h.key);
    }
    return String(h);
  }
  function bundleLabel(options) {
    if (!options || !Array.isArray(options.subscriptions) || !options.subscriptions.length) return '';
    var parts = [];
    options.subscriptions.forEach(function (sub) {
      if (!sub || typeof sub !== 'object') return;
      var provider = sub.provider === 'openai' ? 'OpenAI' : 'OpenCode';
      var plan = String(sub.plan_name || sub.plan).replace(/-/g, ' ');
      parts.push(provider + ' ' + plan.charAt(0).toUpperCase() + plan.slice(1));
    });
    return parts.join(' · ');
  }
  function pickPlan(plans, budget) {
    if (!plans || !plans.length) return { selected: null, next: null };
    var sorted = plans.slice().sort(function (a, b) {
      return (a.cost || 0) - (b.cost || 0);
    });
    var selected = null;
    var next = null;
    for (var i = 0; i < sorted.length; i++) {
      var cost = finite(sorted[i].cost);
      if (cost === null) continue;
      if (cost <= budget + EPS) selected = sorted[i];
      else if (!next) next = sorted[i];
    }
    if (!selected) selected = sorted[0];
    return { selected: selected, next: next };
  }
  function niceCeil(value) {
    if (!(value > 0)) return 50;
    var pow = Math.pow(10, Math.floor(Math.log(value) / Math.LN10));
    var scaled = value / pow;
    var steps = [1, 1.5, 2, 2.5, 5, 10];
    for (var i = 0; i < steps.length; i++) {
      if (scaled <= steps[i] * 1.000001) return steps[i] * pow;
    }
    return 10 * pow;
  }

  // ---------- build (once) ----------
  function numberInput(id, options) {
    var input = document.createElement('input');
    input.type = 'number';
    input.id = id;
    if (options.min !== undefined) input.min = String(options.min);
    if (options.max !== undefined) input.max = String(options.max);
    if (options.step !== undefined) input.step = String(options.step);
    if (options.inputMode) input.inputMode = options.inputMode;
    if (options.placeholder !== undefined) input.placeholder = options.placeholder;
    if (options.value !== undefined) input.value = String(options.value);
    if (options.label) input.setAttribute('aria-label', options.label);
    return input;
  }
  function build() {
    if (built) return true;
    var root = byId('planner');
    if (!root) return false;
    refs.root = root;
    var panel = byId('workloadPanel');
    if (panel) {
      panel.open = window.location.hash.indexOf(SCENARIO_PREFIX) === 0;
      panel.addEventListener('toggle', function () {
        if (panel.open) render();
        document.dispatchEvent(new CustomEvent('pf-quota'));
      });
    }
    root.classList.add('pf-planner');

    var titleId = 'pf-planner-title';

    // Header
    var heading = el('h2', 'pf-visually-hidden', 'Work distribution');
    heading.id = titleId;
    root.appendChild(heading);
    var assistantCue = el('a', 'pf-assistant-cue');
    assistantCue.href = '#api';
    assistantCue.appendChild(el('strong', null, 'Working with an assistant?'));
    assistantCue.appendChild(document.createTextNode('Describe the job. Your assistant can estimate the mix and plan it with ParetoFront.'));
    var cueArrow = el('span', 'pf-cue-arrow', '→');
    cueArrow.setAttribute('aria-hidden', 'true');
    assistantCue.appendChild(cueArrow);
    var meta = el('div', 'pf-meta');
    refs.scenarioChip = el('span', 'pf-chip pf-chip-scenario', 'Scenario • no usage imported');
    refs.bundleChip = el('span', 'pf-chip pf-chip-soft');
    refs.horizonChip = el('span', 'pf-chip pf-chip-soft', 'Horizon: week');
    meta.appendChild(refs.bundleChip);
    meta.appendChild(refs.horizonChip);
    refs.openaiLink = el('a', 'pf-hint', 'Set a weekly allowance to budget ChatGPT');
    refs.openaiLink.href = '#weekly-openai';
    refs.openaiLink.addEventListener('click', function () {
      document.getElementById('advanced-openai').open = true;
      document.getElementById('weekly-openai').focus();
    });

    refs.scenarioWarning = el('div', 'pf-scenario-warning', scenarioLinkError);
    refs.scenarioWarning.hidden = !scenarioLinkError;
    refs.scenarioWarning.setAttribute('role', 'alert');
    root.appendChild(refs.scenarioWarning);

    // Error banner (capacity / allocator failures)
    refs.errorBox = el('div', 'pf-error', null);
    refs.errorBox.hidden = true;
    refs.errorBox.setAttribute('role', 'alert');
    refs.errorBox.appendChild(el('strong', null, 'Planner could not build a plan. '));
    refs.errorText = el('span', null, '');
    refs.errorBox.appendChild(refs.errorText);
    root.appendChild(refs.errorBox);

    // Layout: controls + results
    var layout = el('div', 'pf-layout');

    // ---- Controls card ----
    var controls = el('section', 'pf-card pf-controls');
    controls.setAttribute('aria-labelledby', 'pf-controls-heading');
    var controlsHeading = el('h3', 'pf-card-title', 'Work mix');
    controlsHeading.id = 'pf-controls-heading';
    controls.appendChild(controlsHeading);
    refs.mix = [];
    ['Routine', 'Moderate', 'Complex'].forEach(function (label, i) {
      var field = el('label', 'pf-mix pf-task-' + DIFFICULTIES[i].key);
      field.appendChild(el('span', null, label));
      var slider = document.createElement('input');
      slider.id = 'pf-mix-' + i;
      slider.type = 'range';
      slider.min = '0';
      slider.setAttribute('aria-label', label + ' work');
      field.appendChild(slider);
      var value = el('strong');
      field.appendChild(value);
      controls.appendChild(field);
      refs.mix.push({ slider: slider, value: value });
    });

    var taskFieldset = el('fieldset', 'pf-fieldset');
    var taskLegend = el('legend', 'pf-legend', 'Tasks before the deadline');
    taskFieldset.appendChild(taskLegend);
    taskFieldset.appendChild(el('p', 'pf-hint', '0–20 tasks per difficulty.'));
    refs.countInputs = [];
    DIFFICULTIES.forEach(function (difficulty, i) {
      var row = el('div', 'pf-task-row pf-task-' + difficulty.key);
      var dot = el('span', 'pf-dot pf-dot-' + difficulty.key);
      dot.setAttribute('aria-hidden', 'true');
      row.appendChild(dot);
      var copy = el('div', 'pf-task-copy');
      var label = el('label', 'pf-field-label', difficulty.label + ' tasks');
      label.htmlFor = 'pf-count-' + i;
      copy.appendChild(label);
      copy.appendChild(el('span', 'pf-task-example', difficulty.example));
      row.appendChild(copy);
      var input = numberInput('pf-count-' + i, {
        min: 0, max: 20, step: 1, inputMode: 'numeric',
        value: settings.counts[i], label: difficulty.label + ' task count (0 to 20)'
      });
      input.className = 'pf-input pf-count-input';
      row.appendChild(input);
      taskFieldset.appendChild(row);
      refs.countInputs.push(input);
    });
    refs.totalTasks = el('p', 'pf-total', '');
    taskFieldset.appendChild(refs.totalTasks);

    refs.mode = el('label', 'pf-block pf-field-label', 'Planning mode');
    refs.basis = el('select');
    refs.basis.id = 'pf-basis';
    refs.basis.appendChild(new Option('Work split · no budget required', 'list'));
    refs.basis.appendChild(new Option('Subscription budget', 'budget'));
    refs.mode.appendChild(refs.basis);
    refs.preference = el('label', 'pf-block pf-field-label', 'Efficiency ↔ Higher quality');
    refs.qualityRange = el('input', 'pf-range');
    refs.qualityRange.type = 'range';
    refs.qualityRange.id = 'pf-preview-quality';
    refs.qualityRange.value = qualityStep;
    refs.preference.appendChild(refs.qualityRange);
    controls.appendChild(refs.preference);

    // Budget
    var budgetBlock = el('div', 'pf-block');
    refs.budgetBlock = budgetBlock;
    var budgetLabel = el('label', 'pf-field-label pf-block-label', 'Amortized budget (USD)');
    budgetLabel.htmlFor = 'pf-budget-number';
    budgetBlock.appendChild(budgetLabel);
    var budgetRow = el('div', 'pf-budget-row');
    refs.budgetRange = document.createElement('input');
    refs.budgetRange.type = 'range';
    refs.budgetRange.id = 'pf-budget-range';
    refs.budgetRange.min = '0';
    refs.budgetRange.max = '50';
    refs.budgetRange.step = '0.01';
    refs.budgetRange.value = String(settings.budget);
    refs.budgetRange.setAttribute('aria-label', 'Amortized budget slider (USD)');
    refs.budgetRange.className = 'pf-range';
    budgetRow.appendChild(refs.budgetRange);
    refs.budgetNumber = numberInput('pf-budget-number', {
      min: 0, step: 'any', inputMode: 'decimal',
      value: settings.budget, label: 'Amortized budget in US dollars'
    });
    refs.budgetNumber.className = 'pf-input pf-budget-input';
    budgetRow.appendChild(refs.budgetNumber);
    budgetBlock.appendChild(budgetRow);
    budgetBlock.appendChild(el('p', 'pf-hint', 'Part of your subscription, not an extra charge.'));
    controls.appendChild(budgetBlock);

    // Deadline
    var deadlineBlock = el('div', 'pf-block');
    var deadlineLabel = el('label', 'pf-field-label pf-block-label', 'Deadline (hours)');
    deadlineLabel.htmlFor = 'pf-hours';
    deadlineBlock.appendChild(deadlineLabel);
    refs.hoursInput = numberInput('pf-hours', {
      min: 1, max: 728, step: 'any', inputMode: 'decimal',
      value: settings.hours, label: 'Deadline in hours from now'
    });
    refs.hoursInput.className = 'pf-input pf-hours-input';
    deadlineBlock.appendChild(refs.hoursInput);
    deadlineBlock.appendChild(el('p', 'pf-hint', 'Hours from now to finish this workload.'));
    var presets = el('div', 'pf-presets');
    presets.setAttribute('aria-label', 'Deadline presets');
    refs.hourPresets = [];
    HOUR_PRESETS.forEach(function (preset) {
      var btn = el('button', 'pf-preset', preset.label);
      btn.type = 'button';
      btn.dataset.hours = String(preset.hours);
      btn.setAttribute('aria-pressed', String(preset.hours === settings.hours));
      presets.appendChild(btn);
      refs.hourPresets.push(btn);
    });
    deadlineBlock.appendChild(presets);

    // Advanced
    var advanced = el('details', 'pf-advanced');
    var summary = el('summary', null, 'Advanced: budget, sample & quota');
    advanced.appendChild(summary);
    var advBody = el('div', 'pf-advanced-body');
    advBody.appendChild(refs.mode);
    advBody.appendChild(el('p', 'pf-hint', 'Efficiency favors lower subscription cost at equal coverage. A budget limits the share of prepaid fees attributed to this sample.'));
    advBody.appendChild(taskFieldset);
    advBody.appendChild(deadlineBlock);

    var floorsFieldset = el('fieldset', 'pf-fieldset');
    floorsFieldset.appendChild(el('legend', 'pf-legend', 'Quality floors (AA Index)'));
    refs.floorInputs = [];
    DIFFICULTIES.forEach(function (difficulty, i) {
      var field = el('label', 'pf-mini-field', difficulty.label + ' floor');
      field.htmlFor = 'pf-floor-' + i;
      var input = numberInput('pf-floor-' + i, {
        min: 0, max: 100, step: 1, inputMode: 'decimal',
        value: settings.floors[i], label: difficulty.label + ' quality floor, AA Index'
      });
      input.className = 'pf-input pf-mini-input';
      field.appendChild(input);
      floorsFieldset.appendChild(field);
      refs.floorInputs.push(input);
    });
    advBody.appendChild(floorsFieldset);

    var unitsFieldset = el('fieldset', 'pf-fieldset');
    unitsFieldset.appendChild(el('legend', 'pf-legend', 'Work units per task'));
    unitsFieldset.appendChild(el('p', 'pf-hint', 'Each unit uses the token profile above. Without one, a unit represents a benchmark task on Go or a local message on Plus.'));
    refs.unitInputs = [];
    DIFFICULTIES.forEach(function (difficulty, i) {
      var field = el('label', 'pf-mini-field', difficulty.label + ' units');
      field.htmlFor = 'pf-unit-' + i;
      var input = numberInput('pf-unit-' + i, {
        min: '0.01', max: 10000, step: 'any', inputMode: 'decimal',
        value: settings.units[i], label: difficulty.label + ' work units per task'
      });
      input.className = 'pf-input pf-mini-input';
      field.appendChild(input);
      unitsFieldset.appendChild(field);
      refs.unitInputs.push(input);
    });
    advBody.appendChild(unitsFieldset);

    refs.freeUnitsInput = el('label', 'pf-field-label pf-block-label', 'Assumed free units');
    refs.freeUnitsInput.htmlFor = 'pf-free-units';
    advBody.appendChild(refs.freeUnitsInput);
    refs.freeUnitsField = numberInput('pf-free-units', {
      min: 0, step: 'any', inputMode: 'decimal',
      placeholder: 'Unknown', label: 'Assumed units per free subscription'
    });
    refs.freeUnitsField.className = 'pf-input';
    advBody.appendChild(refs.freeUnitsField);
    advBody.appendChild(el('p', 'pf-hint',
      'Estimated units left per free subscription by the deadline. Leave blank to exclude free plans.'));

    var usageLabel = el('label', 'pf-field-label pf-block-label', 'Paste usage_state v1 JSON (optional)');
    usageLabel.htmlFor = 'pf-usage';
    var quotaFields = byId('quotaFields') || advBody;
    quotaFields.appendChild(usageLabel);
    refs.usageInput = document.createElement('textarea');
    refs.usageInput.id = 'pf-usage';
    refs.usageInput.rows = 5;
    refs.usageInput.spellcheck = false;
    refs.usageInput.placeholder = '{ "version": 1, "used_allowance_usd": { "...": 0 } }  — or the { "usage_state": { ... } } wrapper from scripts/usage_state.py';
    refs.usageInput.className = 'pf-textarea';
    quotaFields.appendChild(refs.usageInput);
    var usageHint = el('p', 'pf-hint');
    usageHint.appendChild(document.createTextNode('Run '));
    usageHint.appendChild(el('code', null, 'python3 scripts/usage_state.py --windows --go-usage'));
    usageHint.appendChild(document.createTextNode(' in the ParetoFront repository and paste the JSON here. Readings stay in this tab and are omitted from shared links.'));
    quotaFields.appendChild(usageHint);
    refs.usageStatus = el('p', 'pf-usage-status', '');
    refs.usageStatus.setAttribute('role', 'status');
    quotaFields.appendChild(refs.usageStatus);
    refs.usageClear = el('button', 'pf-btn pf-btn-ghost', 'Clear pasted usage');
    refs.usageClear.type = 'button';
    quotaFields.appendChild(refs.usageClear);

    advanced.appendChild(advBody);
    controls.appendChild(advanced);
    layout.appendChild(controls);

    // ---- Summary column ----
    var summaryCol = el('div', 'pf-summary-col');

    var resultCard = el('section', 'pf-card pf-result-card');
    resultCard.setAttribute('aria-labelledby', 'pf-result-heading');
    var resultHead = el('div', 'pf-result-head');
    var resultHeading = el('h3', 'pf-card-title', 'Where your work goes');
    resultHeading.id = 'pf-result-heading';
    resultHead.appendChild(resultHeading);
    refs.planStatus = el('span', 'pf-status-pill', 'Waiting for subscriptions');
    resultHead.appendChild(refs.scenarioChip);
    resultCard.appendChild(resultHead);
    refs.split = el('div', 'pf-split');
    refs.split.setAttribute('aria-live', 'polite');
    resultCard.appendChild(refs.split);
    resultCard.appendChild(refs.openaiLink);
    refs.freeLink = el('a', 'pf-hint', 'Free quota unknown → Set a sample limit');
    refs.freeLink.href = '#pf-free-units';
    refs.freeLink.addEventListener('click', function () { advanced.open = true; });
    resultCard.appendChild(refs.freeLink);
    var frontierLink = el('a', 'pf-frontier-link', 'See this split on the model frontier ↑');
    frontierLink.href = '#chartSection';
    resultCard.appendChild(frontierLink);
    refs.frontierLink = frontierLink;
    summaryCol.appendChild(resultCard);
    layout.appendChild(summaryCol);
    root.appendChild(layout);
    root.appendChild(assistantCue);

    var details = el('details', 'pf-breakdown');
    details.appendChild(el('summary', null, 'Explore the allocation, costs & assumptions'));
    root.appendChild(details);
    resultCard = el('section', 'pf-card');
    resultCard.appendChild(refs.planStatus);
    resultCard.appendChild(meta);

    refs.verdict = el('p', 'pf-verdict', 'Tell the planner your workload — the best plan inside your amortized budget will appear here.');
    refs.verdict.setAttribute('aria-live', 'polite');
    resultCard.appendChild(refs.verdict);

    var kpis = el('div', 'pf-kpis');
    function kpi(labelText) {
      var tile = el('div', 'pf-kpi');
      tile.appendChild(el('p', 'pf-kpi-label', labelText));
      var value = el('p', 'pf-kpi-value', '—');
      tile.appendChild(value);
      kpis.appendChild(tile);
      return value;
    }
    refs.kpiCost = kpi('Amortized plan cost');
    refs.kpiCovered = kpi('Tasks covered');
    refs.kpiQuality = kpi('AA score sum');
    refs.kpiUnassigned = kpi('Unassigned');
    resultCard.appendChild(kpis);

    var budgetBarWrap = el('div', 'pf-budget-bar-wrap');
    var budgetBar = el('div', 'pf-bar-track');
    budgetBar.setAttribute('role', 'progressbar');
    budgetBar.setAttribute('aria-label', 'Share of amortized budget used by the selected plan');
    budgetBar.setAttribute('aria-valuemin', '0');
    budgetBar.setAttribute('aria-valuemax', '100');
    refs.budgetBarTrack = budgetBar;
    refs.budgetBarFill = el('div', 'pf-bar-fill pf-bar-teal');
    refs.budgetBarFill.style.width = '0%';
    budgetBar.appendChild(refs.budgetBarFill);
    budgetBarWrap.appendChild(budgetBar);
    refs.budgetBarText = el('p', 'pf-bar-text', '');
    budgetBarWrap.appendChild(refs.budgetBarText);
    resultCard.appendChild(budgetBarWrap);

    refs.coverageRows = [];
    var coverageHead = el('p', 'pf-coverage-head', 'Coverage by difficulty');
    resultCard.appendChild(coverageHead);
    DIFFICULTIES.forEach(function (difficulty, i) {
      var row = el('div', 'pf-coverage-row');
      row.appendChild(el('span', 'pf-coverage-label', difficulty.label));
      var track = el('div', 'pf-bar-track pf-coverage-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', difficulty.label + ' task coverage');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      var fill = el('div', 'pf-bar-fill pf-bar-' + difficulty.key);
      fill.style.width = '0%';
      track.appendChild(fill);
      row.appendChild(track);
      var text = el('span', 'pf-coverage-text', '—');
      row.appendChild(text);
      resultCard.appendChild(row);
      refs.coverageRows.push({ track: track, fill: fill, text: text });
    });
    refs.nextSummary = el('p', 'pf-next-summary', '');
    resultCard.appendChild(refs.nextSummary);
    details.appendChild(resultCard);

    // ---- Allocation table card ----
    var tableCard = el('section', 'pf-card pf-table-card');
    tableCard.setAttribute('aria-labelledby', 'pf-table-heading');
    var tableHeading = el('h3', 'pf-card-title', 'Allocation');
    tableHeading.id = 'pf-table-heading';
    tableCard.appendChild(tableHeading);
    tableCard.appendChild(el('p', 'pf-card-sub',
      'Quota is this plan’s share of the shared pool allowance; rows in the same pool add together.'));
    var tableScroll = el('div', 'pf-table-scroll');
    var table = el('table', 'pf-table');
    var caption = el('caption', 'pf-visually-hidden', 'Recommended model allocation at the selected amortized budget');
    table.appendChild(caption);
    var thead = document.createElement('thead');
    var headRow = document.createElement('tr');
    ['Model', 'Easy', 'Med', 'Hard', 'Cost', 'Quota'].forEach(function (label, idx) {
      var th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      if (idx > 0) th.className = 'pf-num';
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    refs.tableBody = document.createElement('tbody');
    var placeholderRow = document.createElement('tr');
    var placeholderCell = el('td', 'pf-empty-cell', 'Select a subscription to see the allocation.');
    placeholderCell.colSpan = 6;
    placeholderRow.appendChild(placeholderCell);
    refs.tableBody.appendChild(placeholderRow);
    table.appendChild(refs.tableBody);
    tableScroll.appendChild(table);
    tableCard.appendChild(tableScroll);
    refs.unassignedNote = el('p', 'pf-unassigned-note', '');
    tableCard.appendChild(refs.unassignedNote);
    details.appendChild(tableCard);

    // ---- Chart card (one full-width host for PFCharts) ----
    var chartCard = el('section', 'pf-card pf-chart-card');
    chartCard.setAttribute('aria-labelledby', 'pf-chart-heading');
    var chartHeading = el('h3', 'pf-card-title', 'Cost frontier & difficulty allocation');
    chartHeading.id = 'pf-chart-heading';
    chartCard.appendChild(chartHeading);
    chartCard.appendChild(el('p', 'pf-card-sub',
      'Every nondominated plan by amortized cost. Drag the budget here or use the slider above — the allocation table follows.'));
    refs.chartHost = el('div', 'pf-chart-host', 'Chart loading…');
    refs.chartHost.setAttribute('aria-label', 'Interactive planner frontier chart');
    chartCard.appendChild(refs.chartHost);
    details.appendChild(chartCard);
    refs.details = details;
    details.addEventListener('toggle', function () {
      if (details.open && cached.plans) callCharts(cached.plans, pickPlan(cached.plans, settings.budget).selected);
    });

    // ---- Insights row ----
    var insights = el('div', 'pf-insights');

    var budgetCard = el('section', 'pf-card pf-insight-card');
    budgetCard.setAttribute('aria-labelledby', 'pf-budget-insight-heading');
    var budgetInsightHeading = el('h3', 'pf-card-title', 'Amortized budget vs. extra cash');
    budgetInsightHeading.id = 'pf-budget-insight-heading';
    budgetCard.appendChild(budgetInsightHeading);
    refs.budgetExplainer = el('p', 'pf-insight-text',
      'The budget caps amortized cost: your horizon subscription fees spread over the planned tasks. It is not extra cash — ' +
      'inside a prepaid allowance the marginal cash cost of a task is $0, and this planner never buys anything.');
    budgetCard.appendChild(refs.budgetExplainer);
    insights.appendChild(budgetCard);

    var nextCard = el('section', 'pf-card pf-insight-card pf-next-card');
    nextCard.setAttribute('aria-labelledby', 'pf-next-heading');
    var nextHeading = el('h3', 'pf-card-title', 'Next budget upgrade');
    nextHeading.id = 'pf-next-heading';
    nextCard.appendChild(nextHeading);
    refs.nextDetail = el('p', 'pf-insight-text', 'Raise the amortized budget to unlock the next nondominated plan.');
    nextCard.appendChild(refs.nextDetail);
    refs.nextButtons = [];
    var nextBtn = el('button', 'pf-btn pf-btn-primary pf-next-btn', 'Raise budget');
    nextBtn.type = 'button';
    nextBtn.hidden = true;
    nextCard.appendChild(nextBtn);
    refs.nextButtons.push(nextBtn);
    insights.appendChild(nextCard);

    var assumptionsCard = el('section', 'pf-card pf-insight-card');
    assumptionsCard.setAttribute('aria-labelledby', 'pf-assumptions-heading');
    var assumptionsHeading = el('h3', 'pf-card-title', 'Assumptions & unknowns');
    assumptionsHeading.id = 'pf-assumptions-heading';
    assumptionsCard.appendChild(assumptionsHeading);
    refs.unknownSummary = el('p', 'pf-insight-text pf-unknown-summary', '');
    assumptionsCard.appendChild(refs.unknownSummary);
    refs.notesList = el('ul', 'pf-notes');
    assumptionsCard.appendChild(refs.notesList);
    insights.appendChild(assumptionsCard);

    details.appendChild(insights);
    root.setAttribute('aria-labelledby', titleId);

    bindEvents();
    built = true;
    updateChrome();
    return true;
  }

  // ---------- input syncing ----------
  function parseField(input) {
    var raw = String(input.value || '').trim();
    if (raw === '') return null;
    var n = Number(raw);
    return isFinite(n) ? n : null;
  }
  function syncCount(i, input, isChange) {
    var n = parseField(input);
    if (n !== null) {
      settings.counts[i] = clamp(Math.round(n), 0, 20);
    } else if (isChange) {
      settings.counts[i] = 0;
      input.value = '0';
    }
    if (isChange && n !== null) input.value = String(settings.counts[i]);
  }
  function syncFloor(i, input, isChange) {
    var n = parseField(input);
    if (n !== null) settings.floors[i] = clamp(n, 0, 100);
    else if (isChange) input.value = String(settings.floors[i]);
    if (isChange && n !== null) input.value = String(settings.floors[i]);
  }
  function syncUnit(i, input, isChange) {
    var n = parseField(input);
    if (n !== null && n > 0) settings.units[i] = clamp(n, 0.01, 10000);
    else if (isChange) input.value = String(settings.units[i]);
    if (isChange && n !== null && n > 0) input.value = String(settings.units[i]);
  }
  function syncBudgetInputs() {
    if (refs.budgetNumber && document.activeElement !== refs.budgetNumber) {
      refs.budgetNumber.value = String(settings.budget);
    }
    if (refs.budgetRange) {
      var max = finite(refs.budgetRange.max);
      refs.budgetRange.value = String(max !== null && settings.budget > max ? max : settings.budget);
    }
  }
  function syncBudgetFrom(input, isChange) {
    var n = parseField(input);
    if (n !== null && n >= 0) settings.budget = n;
    else if (isChange) { settings.budget = 0; if (input === refs.budgetNumber) input.value = '0'; }
    syncBudgetInputs();
    if (isChange && input === refs.budgetNumber && n !== null) input.value = String(settings.budget);
  }
  function syncHours(input, isChange) {
    var n = parseField(input);
    if (n !== null) settings.hours = clamp(n, 1, 728);
    else if (isChange) input.value = String(settings.hours);
    if (isChange && n !== null) input.value = String(settings.hours);
  }
  function syncFreeUnits(input, isChange) {
    var raw = String(input.value || '').trim();
    if (raw === '') { settings.freeUnits = null; return; }
    var n = Number(raw);
    if (isFinite(n) && n >= 0) settings.freeUnits = n;
    else if (isChange) { settings.freeUnits = null; input.value = ''; }
  }
  function parseUsage(text) {
    var raw = String(text || '').trim();
    if (!raw) {
      settings.usage = null;
      usageError = '';
      return;
    }
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      settings.usage = null;
      usageError = 'That is not valid JSON yet — paste a complete usage_state v1 object.';
      return;
    }
    var candidate = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.usage_state &&
      typeof parsed.usage_state === 'object' && !Array.isArray(parsed.usage_state)
      ? parsed.usage_state
      : parsed;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      settings.usage = null;
      usageError = 'Usage must be a JSON object (usage_state v1).';
      return;
    }
    if (candidate.version !== undefined && candidate.version !== 1) {
      settings.usage = null;
      usageError = 'Unsupported usage_state version ' + candidate.version + ' — expected version 1.';
      return;
    }
    settings.usage = candidate;
    usageError = '';
  }

  function onBudget(value) {
    var n = finite(value);
    if (n === null || n < 0) return;
    settings.budget = n;
    syncBudgetInputs();
    if (refs.budgetNumber) refs.budgetNumber.value = String(settings.budget);
    render();
  }
  function raiseToNext() {
    if (currentNextCost !== null && currentNextCost > settings.budget) {
      onBudget(currentNextCost);
    }
  }

  function bindEvents() {
    refs.basis.addEventListener('change', function () {
      previewPreference = refs.basis.value === 'list';
      render();
    });
    refs.qualityRange.addEventListener('input', function () {
      qualityStep = Number(refs.qualityRange.value);
      render();
    });
    refs.mix.forEach(function (field, i) {
      var start;
      field.slider.addEventListener('input', function () {
        if (!start) start = settings.counts.slice();
        var first = (i + 1) % 3, second = (i + 2) % 3;
        var other = start[first] + start[second];
        var total = start[i] + other || 12;
        var value = Number(field.slider.value);
        var rest = total - value;
        var ratio = other ? start[first] / other : 0.5;
        settings.counts[i] = value;
        settings.counts[first] = clamp(Math.round(rest * ratio), Math.max(0, rest - 20), 20);
        settings.counts[second] = rest - settings.counts[first];
        refs.countInputs.forEach(function (input, index) { input.value = settings.counts[index]; });
        render();
      });
      field.slider.addEventListener('change', function () { start = null; });
    });
    refs.countInputs.forEach(function (input, i) {
      input.addEventListener('input', function () { syncCount(i, input, false); render(); });
      input.addEventListener('change', function () { syncCount(i, input, true); render(); });
    });
    refs.floorInputs.forEach(function (input, i) {
      input.addEventListener('input', function () { syncFloor(i, input, false); render(); });
      input.addEventListener('change', function () { syncFloor(i, input, true); render(); });
    });
    refs.unitInputs.forEach(function (input, i) {
      input.addEventListener('input', function () { syncUnit(i, input, false); render(); });
      input.addEventListener('change', function () { syncUnit(i, input, true); render(); });
    });
    refs.budgetRange.addEventListener('input', function () { syncBudgetFrom(refs.budgetRange, false); render(); });
    refs.budgetRange.addEventListener('change', function () { syncBudgetFrom(refs.budgetRange, true); render(); });
    refs.budgetNumber.addEventListener('input', function () { syncBudgetFrom(refs.budgetNumber, false); render(); });
    refs.budgetNumber.addEventListener('change', function () { syncBudgetFrom(refs.budgetNumber, true); render(); });
    refs.hoursInput.addEventListener('input', function () { syncHours(refs.hoursInput, false); render(); });
    refs.hoursInput.addEventListener('change', function () { syncHours(refs.hoursInput, true); render(); });
    refs.hourPresets.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var hours = finite(btn.dataset.hours);
        if (hours !== null && hours > 0) {
          settings.hours = hours;
          refs.hoursInput.value = String(hours);
          document.dispatchEvent(new CustomEvent('pf-quota'));
        }
      });
    });
    refs.freeUnitsField.addEventListener('input', function () { syncFreeUnits(refs.freeUnitsField, false); render(); });
    refs.freeUnitsField.addEventListener('change', function () { syncFreeUnits(refs.freeUnitsField, true); render(); });
    function refreshQuota() {
      parseUsage(refs.usageInput.value);
      render();
      document.dispatchEvent(new CustomEvent('pf-quota'));
    }
    refs.usageInput.addEventListener('input', refreshQuota);
    refs.usageClear.addEventListener('click', function () {
      refs.usageInput.value = '';
      refreshQuota();
    });
    refs.nextButtons.forEach(function (btn) {
      btn.addEventListener('click', raiseToNext);
    });
  }

  // ---------- chrome that does not depend on plans ----------
  function updateChrome() {
    if (!refs.root) return;
    var total = settings.counts[0] + settings.counts[1] + settings.counts[2];
    refs.totalTasks.textContent = total + (total === 1 ? ' task' : ' tasks') + ' in total';
    var percentages = splitPercentages(settings.counts);
    refs.mix.forEach(function (field, i) {
      field.slider.min = Math.max(0, total - 40);
      field.slider.max = Math.min(20, total || 12);
      field.slider.value = settings.counts[i];
      field.value.textContent = percentages[i] + '%';
      field.slider.setAttribute('aria-valuetext', field.value.textContent);
    });
    refs.hourPresets.forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(finite(btn.dataset.hours) === settings.hours));
    });
    if (usageError) {
      refs.usageStatus.textContent = usageError;
      refs.usageStatus.classList.add('pf-status-error');
    } else if (settings.usage) {
      refs.usageStatus.textContent = 'Local usage snapshot applied — in memory only, never in scenario links or uploaded.';
      refs.usageStatus.classList.remove('pf-status-error');
    } else {
      refs.usageStatus.textContent = 'Scenario • no usage imported; planning starts from a fresh allowance for the selected subscriptions.';
      refs.usageStatus.classList.remove('pf-status-error');
    }
    refs.scenarioChip.textContent = settings.usage
      ? 'Imported quota'
      : 'Sample · fresh quota';
    refs.scenarioChip.classList.toggle('pf-chip-usage', !!settings.usage);
    var bundle = bundleLabel(lastOptions);
    var unpriced = (lastOptions.subscriptions || []).some(function (sub) {
      return sub.provider === 'openai' && sub.plan !== 'free' && !sub.weekly_allowance_usd &&
        (sub.plan !== 'plus' || (lastOptions.tokens && !lastOptions.tokens.messages));
    });
    preview = previewPreference;
    refs.basis.value = preview ? 'list' : 'budget';
    refs.preference.hidden = !preview;
    refs.budgetBlock.hidden = preview;
    refs.details.hidden = preview;
    if (preview) {
      refs.details.open = false;
      refs.scenarioChip.textContent = settings.usage ? 'Estimate · imported quota' : 'Sample split';
    }
    refs.openaiLink.hidden = preview || !unpriced;
    refs.freeLink.hidden = preview || settings.freeUnits !== null || !(lastOptions.subscriptions || []).some(function (sub) {
      return sub.plan === 'free';
    });
    refs.bundleChip.textContent = bundle ? 'Bundle: ' + bundle : 'No subscriptions';
    var horizon = horizonLabel(lastOptions);
    refs.horizonChip.textContent = horizon ? 'Horizon: ' + horizon : 'Horizon: week';
  }

  // ---------- dynamic rendering ----------
  function showError(message) {
    if (!refs.errorBox) return;
    refs.errorText.textContent = message ? ' ' + message : '';
    refs.errorBox.hidden = !message;
  }
  function describeNext(selected, next) {
    if (!next) {
      return {
        summary: 'Top plan reached — no pricier nondominated plan exists for these inputs.',
        detail: 'This is the highest nondominated plan for the current workload, floors, deadline and quotas. ' +
          'To go further, lengthen the deadline or change your subscriptions.',
        cost: null
      };
    }
    var nextCost = planCost(next);
    var delta = nextCost !== null ? nextCost - settings.budget : null;
    var selectedAssigned = assignedFromPlan(selected);
    var nextAssigned = assignedFromPlan(next);
    var coveredDelta = Math.round((nextAssigned.total - selectedAssigned.total) * 100) / 100;
    var added = [];
    var nextById = {};
    planRows(next).forEach(function (row) {
      if (row && row.id) nextById[String(row.id)] = row;
    });
    var selectedById = {};
    planRows(selected).forEach(function (row) {
      if (row && row.id) selectedById[String(row.id)] = row;
    });
    Object.keys(nextById).forEach(function (id) {
      var nextTotal = (nextById[id].counts || []).reduce(function (s, n) { return s + (finite(n) || 0); }, 0);
      var selRow = selectedById[id];
      var selTotal = selRow ? (selRow.counts || []).reduce(function (s, n) { return s + (finite(n) || 0); }, 0) : 0;
      if (nextTotal > selTotal) added.push(nextById[id].name || id);
    });
    var gain;
    if (coveredDelta > 0) {
      gain = 'covers +' + fmtCount(coveredDelta) + (coveredDelta === 1 ? ' more task' : ' more tasks');
    } else if (finite(selected && selected.quality) !== null && finite(next.quality) !== null &&
               finite(next.quality) > finite(selected.quality)) {
      gain = 'raises quality from ' + fmtQuality(selected) + ' to ' + fmtQuality(next);
    } else {
      gain = 'rebalances the same coverage toward higher quality';
    }
    var detail = 'Raise the amortized budget' +
      (delta !== null ? ' by +' + fmtMoney(delta) + ' (to ' + fmtMoney(nextCost) + ')' : ' to ' + fmtMoney(nextCost)) +
      ' to unlock the next plan: it ' + gain + '.';
    if (added.length) detail += ' It shifts work onto ' + added.slice(0, 3).join(', ') + (added.length > 3 ? ' and others' : '') + '.';
    detail += ' Remember: this raises the amortized cap, not extra cash.';
    return {
      summary: 'Next: ' + (delta !== null ? '+' + fmtMoney(delta) : fmtMoney(nextCost)) + ' amortized — ' + gain + '.',
      detail: detail,
      cost: nextCost
    };
  }

  function renderDynamic(selected, next) {
    var requestedTotal = settings.counts[0] + settings.counts[1] + settings.counts[2];
    var assigned = assignedFromPlan(selected);
    var coveredTotal = assigned.total;
    var unassignedTotal = Math.max(0, requestedTotal - coveredTotal);
    var cost = planCost(selected);
    var unknownRows = 0;

    // Verdict + KPIs
    if (!selected) {
      refs.verdict.textContent = 'No plan is available for this bundle and workload yet.';
      refs.planStatus.textContent = 'No plan';
      refs.planStatus.classList.remove('pf-status-ok');
      refs.kpiCost.textContent = '—';
      refs.kpiCovered.textContent = '—';
      refs.kpiQuality.textContent = '—';
      refs.kpiUnassigned.textContent = '—';
    } else {
      if (unassignedTotal <= 0 && requestedTotal > 0) {
        refs.verdict.textContent = 'Covers all ' + fmtCount(requestedTotal) + ' tasks for ' + fmtMoney(cost) +
          ' amortized (budget ' + fmtMoney(settings.budget) + ').';
        refs.planStatus.textContent = 'Fully covered · within budget';
        refs.planStatus.classList.add('pf-status-ok');
      } else if (requestedTotal === 0) {
        refs.verdict.textContent = 'Add tasks above and the planner will allocate them at the lowest amortized cost.';
        refs.planStatus.textContent = 'Idle';
        refs.planStatus.classList.remove('pf-status-ok');
      } else {
        refs.verdict.textContent = 'Covers ' + fmtCount(coveredTotal) + ' of ' + fmtCount(requestedTotal) + ' tasks for ' +
          fmtMoney(cost) + ' amortized (budget ' + fmtMoney(settings.budget) + ') — ' +
          fmtCount(unassignedTotal) + ' unassigned.';
        refs.planStatus.textContent = 'Partially covered';
        refs.planStatus.classList.remove('pf-status-ok');
      }
      refs.kpiCost.textContent = fmtMoney(cost);
      refs.kpiCovered.textContent = fmtCount(coveredTotal) + ' / ' + fmtCount(requestedTotal);
      refs.kpiQuality.textContent = fmtQuality(selected);
      refs.kpiUnassigned.textContent = fmtCount(unassignedTotal);
      refs.kpiUnassigned.classList.toggle('pf-warn-text', unassignedTotal > 0);
    }

    // Budget bar
    var budgetShare = 0;
    if (settings.budget > 0 && cost !== null) budgetShare = clamp((cost / settings.budget) * 100, 0, 100);
    refs.budgetBarFill.style.width = budgetShare.toFixed(1) + '%';
    refs.budgetBarTrack.setAttribute('aria-valuenow', String(Math.round(budgetShare)));
    refs.budgetBarText.textContent = cost !== null
      ? fmtMoney(cost) + ' of ' + fmtMoney(settings.budget) + ' amortized budget used' +
        (settings.budget - cost > EPS ? ' · ' + fmtMoney(Math.max(settings.budget - cost, 0)) + ' headroom' : '')
      : '';

    // Coverage rows
    refs.coverageRows.forEach(function (coverage, i) {
      var want = settings.counts[i];
      var got = assigned.known && planRows(selected).length ? assigned.perDifficulty[i] : (i === 0 && assigned.total && !planRows(selected).length ? assigned.total : 0);
      if (!planRows(selected).length && assigned.known && assigned.perDifficulty[i] === 0 && assigned.total > 0) {
        got = i === 0 ? assigned.total : 0;
      }
      var pct = want > 0 ? clamp((got / want) * 100, 0, 100) : 0;
      coverage.fill.style.width = pct.toFixed(1) + '%';
      coverage.track.setAttribute('aria-valuenow', String(Math.round(pct)));
      coverage.text.textContent = want > 0
        ? fmtCount(got) + '/' + fmtCount(want) + (want - got > EPS ? ' · ' + fmtCount(Math.max(want - got, 0)) + ' unassigned' : ' · complete')
        : 'none requested';
    });

    // Allocation table
    clear(refs.tableBody);
    var rows = planRows(selected);
    var poolTotals = {};
    var poolCounts = {};
    rows.forEach(function (row) {
      var poolKey = row && row.pool !== undefined && row.pool !== null && row.pool !== '' ? String(row.pool) : '—';
      poolCounts[poolKey] = (poolCounts[poolKey] || 0) + 1;
      var pct = quotaPct(row);
      if (pct !== null) poolTotals[poolKey] = (poolTotals[poolKey] || 0) + pct;
      if (row && (row.capacity === null || row.capacity === undefined || row.capacity === '')) unknownRows++;
    });
    if (!rows.length) {
      var emptyRow = document.createElement('tr');
      var emptyCell = el('td', 'pf-empty-cell',
        selected
          ? 'No tasks fit yet. Check available quota, increase the budget or extend the deadline.'
          : 'No allocation is available for the current bundle and workload.');
      emptyCell.colSpan = 6;
      emptyRow.appendChild(emptyCell);
      refs.tableBody.appendChild(emptyRow);
    } else {
      rows.forEach(function (row) {
        var tr = document.createElement('tr');
        var counts = row && Array.isArray(row.counts) ? row.counts : [];
        var countsNum = [finite(counts[0]) || 0, finite(counts[1]) || 0, finite(counts[2]) || 0];
        var poolKey = row.pool !== undefined && row.pool !== null && row.pool !== '' ? String(row.pool) : '—';

        var modelCell = document.createElement('td');
        modelCell.appendChild(el('span', 'pf-model-name', row.name || row.id || 'Model'));
        if (row.id) modelCell.appendChild(el('span', 'pf-model-sub', String(row.id)));
        modelCell.appendChild(el('span', 'pf-model-sub', 'Pool: ' + poolKey));
        tr.appendChild(modelCell);

        countsNum.forEach(function (n) {
          tr.appendChild(el('td', 'pf-num', fmtCount(n)));
        });
        tr.appendChild(el('td', 'pf-num', fmtMoney(finite(row.cost))));

        var quotaCell = document.createElement('td');
        quotaCell.className = 'pf-num';
        var pctValue = quotaPct(row);
        if (pctValue === null) {
          quotaCell.appendChild(el('span', 'pf-muted-text', '—'));
        } else {
          var quotaWrap = el('span', 'pf-quota');
          var track = el('span', 'pf-quota-track');
          var fill = el('span', 'pf-quota-fill');
          var severity = pctValue >= 85 ? 'pf-quota-high' : (pctValue >= 50 ? 'pf-quota-mid' : 'pf-quota-low');
          fill.className = 'pf-quota-fill ' + severity;
          fill.style.width = clamp(pctValue, 0, 100).toFixed(1) + '%';
          track.appendChild(fill);
          quotaWrap.appendChild(track);
          quotaWrap.appendChild(el('span', 'pf-quota-text', fmtNum(pctValue, 1) + '%'));
          quotaCell.appendChild(quotaWrap);
        }
        if (poolCounts[poolKey] > 1 && poolTotals[poolKey] !== undefined) {
          quotaCell.appendChild(el('span', 'pf-model-sub', 'shared total ' + fmtNum(poolTotals[poolKey], 1) + '%'));
        }
        tr.appendChild(quotaCell);

        refs.tableBody.appendChild(tr);
      });
    }

    // Unassigned explanation
    var unassignedParts = [];
    var missingQuality = [];
    if (assigned.known && planRows(selected).length) {
      DIFFICULTIES.forEach(function (difficulty, i) {
        var missing = settings.counts[i] - assigned.perDifficulty[i];
        if (missing > EPS) {
          var tier = DIFFICULTIES[i].label.toLowerCase();
          unassignedParts.push(tier + ' ' + fmtCount(missing));
          if (cached.models.length && !cached.models.some(function (model) {
            return model.score >= settings.floors[i];
          })) missingQuality.push(tier);
        }
      });
    } else if (unassignedTotal > EPS) {
      unassignedParts.push(fmtCount(unassignedTotal) + ' task(s)');
    }
    if (unassignedParts.length) {
      refs.unassignedNote.textContent = 'Unassigned: ' + unassignedParts.join(' · ') +
        (missingQuality.length
          ? '. No eligible model meets the ' + missingQuality.join(' or ') + ' threshold. Check subscriptions and quality settings.'
          : '. Try increasing the budget, extending the deadline or adjusting available quota.');
    } else if (selected && requestedTotal > 0) {
      refs.unassignedNote.textContent = 'Every requested task is assigned within its quality floor.';
    } else {
      refs.unassignedNote.textContent = '';
    }

    // Next upgrade
    var nextInfo = describeNext(selected, next);
    currentNextCost = nextInfo.cost;
    refs.nextSummary.textContent = next ? nextInfo.summary : '';
    refs.nextDetail.textContent = nextInfo.detail;
    refs.nextButtons.forEach(function (btn) {
      btn.hidden = !next || nextInfo.cost === null;
      btn.textContent = nextInfo.cost !== null ? 'Raise budget to ' + fmtMoney(nextInfo.cost) : 'Raise budget';
      btn.disabled = btn.hidden;
    });

    // Budget-vs-cash explainer
    refs.budgetExplainer.textContent =
      'This plan\u2019s ' + fmtMoney(cost) + ' is amortized — horizon subscription fees spread over the planned tasks — ' +
      'against your ' + fmtMoney(settings.budget) + ' budget. Extra cash to start is $0: the subscriptions are prepaid, ' +
      'marginal tasks inside their allowance cost $0 cash, and the planner buys nothing. Raise the budget only to let the ' +
      'accounting (amortized) cost of work climb toward pricier or scarcer quota.';

    // Assumptions & unknowns
    var notes = [];
    function addNote(text) {
      if (text && notes.indexOf(text) < 0) notes.push(text);
    }
    (cached.notes || []).forEach(function (note) {
      if (typeof note === 'string') addNote(note);
      else if (note !== null && note !== undefined) addNote(String(note));
    });
    if (unknownRows > 0) {
      addNote(unknownRows + ' allocated row(s) use a pool whose quota is unknown — treat those assignments as provisional, not guaranteed.');
    }
    if (settings.usage) {
      addNote('Pasted usage_state is applied locally for this page only; it is not stored in the URL and not sent anywhere.');
    }
    addNote('Optimizer: an approximate search over nondominated plans (meeting each difficulty\u2019s floor within the deadline) — a strong suggestion, not a proof of the global optimum.');
    addNote('Costs and quality are Artificial Analysis benchmark estimates spread over the selected horizon, not a provider bill.');
    addNote('Shared pools: models in one pool consume a single allowance; quota percentages sum across that pool\u2019s rows.');
    addNote('Deadline: ' + fmtNum(settings.hours, 2) + ' hours. Shorter windows can shrink 5-hour/weekly caps even when the monthly allowance looks ample.');

    clear(refs.notesList);
    notes.forEach(function (note) {
      refs.notesList.appendChild(el('li', null, note));
    });
    refs.unknownSummary.textContent = unknownRows > 0
      ? unknownRows + ' allocated row(s) rely on unknown quotas — verify headroom with the provider before committing work to them.'
      : 'No allocated row currently depends on an unknown quota.';

    updateChrome();
    if (byId('workloadPanel') && !byId('workloadPanel').open) return;
  }

  function renderEmpty(message) {
    showError(message);
    refs.verdict.textContent = 'The planner could not build a plan for the current inputs.';
    refs.planStatus.textContent = 'Unavailable';
    refs.planStatus.classList.remove('pf-status-ok');
    refs.kpiCost.textContent = '—';
    refs.kpiCovered.textContent = '—';
    refs.kpiQuality.textContent = '—';
    refs.kpiUnassigned.textContent = '—';
    refs.budgetBarFill.style.width = '0%';
    refs.budgetBarTrack.setAttribute('aria-valuenow', '0');
    refs.budgetBarText.textContent = '';
    refs.coverageRows.forEach(function (coverage) {
      coverage.fill.style.width = '0%';
      coverage.track.setAttribute('aria-valuenow', '0');
      coverage.text.textContent = '—';
    });
    clear(refs.tableBody);
    var row = document.createElement('tr');
    var cell = el('td', 'pf-empty-cell', message || 'No allocation is available right now.');
    cell.colSpan = 6;
    row.appendChild(cell);
    refs.tableBody.appendChild(row);
    refs.unassignedNote.textContent = '';
    refs.nextSummary.textContent = '';
    refs.nextDetail.textContent = 'Fix the issue above, then adjust the workload, floors, deadline or subscription bundle.';
    refs.nextButtons.forEach(function (btn) { btn.hidden = true; btn.disabled = true; });
    currentNextCost = null;
    clear(refs.notesList);
    ['Approximate optimizer: results are a heuristic search, not a proof of the global optimum.',
     'Unknown quotas are flagged, never invented — add assumed free units if you have a credible figure.',
     'Pasted usage_state stays in this page: never in the URL, never on the network.']
      .forEach(function (note) { refs.notesList.appendChild(el('li', null, note)); });
    refs.unknownSummary.textContent = 'Quota certainty is unavailable until a plan can be built.';
    updateChrome();
  }

  // Round cumulative shares so even thirds add up to exactly 100%.
  function splitPercentages(counts) {
    var total = counts.reduce(function (sum, count) { return sum + count; }, 0);
    var running = 0, previous = 0;
    return counts.map(function (count) {
      running += count;
      var end = total ? Math.round(100 * running / total) : 0;
      var share = end - previous;
      previous = end;
      return share;
    });
  }

  function renderSplit(selected) {
    clear(refs.split);
    var shares = {};
    var total = settings.counts.reduce(function (sum, n) { return sum + n; }, 0);
    var remaining = total;
    var rows = planRows(selected).map(function (row) {
      var count = row.counts.reduce(function (sum, n) { return sum + n; }, 0);
      remaining -= count;
      var model = cached.models.find(function (m) { return m.id === row.id; });
      return { id: row.id, name: row.name || row.id, count: count, counts: row.counts, score: model.score,
        unknown: model.capacity === null, estimated: model.estimated };
    }).sort(function (a, b) { return a.score - b.score; });
    if (remaining) rows.push({ name: 'Unassigned', count: remaining });
    var percents = splitPercentages(rows.map(function (row) { return row.count; }));
    rows.forEach(function (row, i) {
      var line = el('div', 'pf-share');
      if (row.id) shares[row.id] = percents[i];
      else line.classList.add('pf-unassigned');
      var name = el('span', null, row.name);
      if (row.id) {
        var provider = row.id.split('/')[0];
        var source = provider === 'openai' ? 'ChatGPT' : provider === 'opencode' ? 'OpenCode Free' : 'OpenCode Go';
        name.appendChild(el('small', 'pf-model-sub', source + (row.unknown ? ' · quota unknown' :
          row.estimated ? ' · 5h estimate, weekly limit unknown' : '')));
      }
      line.appendChild(name);
      var track = el('div', 'pf-bar-track');
      var fill = el('div', 'pf-bar-fill');
      fill.style.width = percents[i] + '%';
      if (row.id) {
        var breakdown = [];
        row.counts.forEach(function (count, index) {
          if (!count) return;
          var segment = el('span', 'pf-bar-' + DIFFICULTIES[index].key);
          segment.style.flexGrow = count;
          fill.appendChild(segment);
          breakdown.push(count + ' ' + refs.mix[index].slider.getAttribute('aria-label'));
        });
        track.title = breakdown.join(', ');
        track.appendChild(el('span', 'pf-visually-hidden', track.title));
      }
      track.appendChild(fill);
      line.appendChild(track);
      line.appendChild(el('strong', null, percents[i] + '%'));
      refs.split.appendChild(line);
    });
    var subscribed = (lastOptions.subscriptions || []).length > 0;
    var caption = !subscribed ? 'Select a subscription above.' :
      !total ? 'Move a slider to try a sample mix.' :
      preview && remaining === total ? 'No eligible models. Check the selected plans and remaining quota.' :
      preview ? (rows.some(function (row) { return row.unknown; }) ? 'This split assumes enough quota on plans with unknown limits.' : '') :
      remaining === total ? 'No work fits. Check your allowance or increase the budget.' :
      fmtMoney(planCost(selected)) + ' amortized · ' + total + ' sample tasks over ' + settings.hours + 'h';
    if (caption) refs.split.appendChild(el('p', 'pf-split-caption', caption));
    refs.frontierLink.hidden = !subscribed;
    document.dispatchEvent(new CustomEvent('pf-allocation', { detail: { shares: shares } }));
  }

  function callCharts(plans, selected) {
    if (!refs.details.open) return;
    if (typeof window.PFCharts === 'function') {
      try {
        window.PFCharts(refs.chartHost, plans, selected, cloneSettings(), onBudget);
        return;
      } catch (e) {
        clear(refs.chartHost);
        refs.chartHost.appendChild(el('p', 'pf-muted-text', 'Charts are unavailable right now — the allocation table above is unaffected.'));
        return;
      }
    }
    clear(refs.chartHost);
    refs.chartHost.appendChild(el('p', 'pf-muted-text', 'The interactive frontier chart is not available in this build.'));
  }

  function updateSliderRange(plans) {
    if (!refs.budgetRange || !plans || !plans.length) return;
    var maxCost = 0;
    plans.forEach(function (plan) {
      var c = finite(plan && plan.cost);
      if (c !== null && c > maxCost) maxCost = c;
    });
    var target = niceCeil(Math.max(1, maxCost, settings.budget));
    if (finite(refs.budgetRange.max) !== target) refs.budgetRange.max = String(target);
    if (refs.budgetRange.step !== '0.01') refs.budgetRange.step = '0.01';
    syncBudgetInputs();
  }

  function render() {
    if (!built) {
      if (!build()) { pendingRender = true; return; }
    }
    updateChrome();
    if (byId('workloadPanel') && !byId('workloadPanel').open) return;
    var capacityKey = snapshotToken + '|' + lastOptionsKey + '|' + settingsKey(false) + '|list=' + preview;
    var renderKey = capacityKey + '|budget=' + settings.budget + '|quality=' + qualityStep;
    if (renderKey === lastRenderKey && cached.plans) return;

    var selected = null;
    var next = null;
    try {
      if (capacityKey !== cached.capacityKey) {
        if (typeof window.PFCapacity !== 'function') {
          throw new Error('The capacity engine (PFCapacity) is not loaded yet.');
        }
        var capacitySettings = cloneSettings();
        if (settings.usage) capacitySettings.usage = window.ParetoCore.scopeUsage(settings.usage, lastOptions.subscriptions);
        capacitySettings.preview = preview;
        var capacity = window.PFCapacity(lastSnapshot, lastOptions, capacitySettings);
        if (!capacity || !Array.isArray(capacity.models)) {
          throw new Error('The capacity engine returned no models.');
        }
        cached.models = capacity.models;
        cached.notes = Array.isArray(capacity.notes) ? capacity.notes.slice() : [];
        cached.capacityKey = capacityKey;
        cached.plans = null;
        cached.plansKey = '';
      }
      if (capacityKey !== cached.plansKey) {
        if (typeof window.PFAllocate !== 'function') {
          throw new Error('The allocator (PFAllocate) is not loaded yet.');
        }
        // The frontier is budget-independent: never pass the current budget
        // as a hard allocator cap, or raising the slider could not unlock
        // plans that were pruned from the cache at the previous budget.
        var allocationSettings = cloneSettings();
        delete allocationSettings.budget;
        var plans = window.PFAllocate(cached.models, allocationSettings);
        if (!Array.isArray(plans)) {
          throw new Error('The allocator returned no plans.');
        }
        cached.plans = plans.filter(function (plan) {
          return plan && (finite(plan.cost) !== null || (preview && plan.cost === null));
        });
        cached.plansKey = capacityKey;
      }
    } catch (err) {
      lastRenderKey = renderKey;
      renderEmpty(err && err.message ? err.message : String(err));
      renderSplit(null);
      callCharts([], null);
      return;
    }

    showError('');
    if (preview) {
      // Compare plans with the same best coverage, so quality upgrades
      // never drop work just to afford a higher-scoring model.
      var maxCovered = cached.plans.reduce(function (n, p) { return Math.max(n, p.covered); }, 0);
      var choices = cached.plans.filter(function (p) { return p.covered === maxCovered; });
      choices.sort(function (a, b) { return (a.cost ?? Infinity) - (b.cost ?? Infinity); });
      refs.qualityRange.disabled = choices.length < 2;
      selected = choices[Math.round(qualityStep / 100 * (choices.length - 1))] || null;
      renderSplit(selected);
      if (selected && selected.covered) {
        refs.split.appendChild(el('p', 'pf-split-caption', 'Workload frontier · point ' +
          (cached.plans.indexOf(selected) + 1) + ' of ' + cached.plans.length +
          ' · ' + (selected.cost === null ? 'Cost unknown' : fmtMoney(selected.cost) + ' amortized') + ' · ' +
          (selected.quality / selected.covered).toFixed(1) + ' mean AA score'));
      }
      lastRenderKey = renderKey;
      return;
    }
    var picked = pickPlan(cached.plans, settings.budget);
    selected = picked.selected;
    next = picked.next;
    lastRenderKey = renderKey;
    updateSliderRange(cached.plans);
    renderDynamic(selected, next);
    renderSplit(selected);
    callCharts(cached.plans, selected);
  }

  function maybeBuild() {
    if (build() && pendingRender) {
      pendingRender = false;
      render();
    }
  }

  // ---------- public entry points ----------
  parseScenarioHash();
  window.PFSetHours = function (hours) {
    settings.hours = hours;
    if (refs.hoursInput) refs.hoursInput.value = String(hours);
  };
  window.PFQuotaSettings = function () {
    return {usage: settings.usage, freeUnits: settings.freeUnits, hours: settings.hours, error: usageError};
  };

  window.PFScenarioHash = function () {
    var scenario = scenarioSettings();
    if (lastOptions.tokens) scenario.tokens = lastOptions.tokens;
    if (preview) scenario.previewQuality = qualityStep;
    return SCENARIO_PREFIX + encodeURIComponent(JSON.stringify(scenario));
  };

  window.PFPlanner = function (snapshot, options) {
    if (lastSnapshot !== snapshot) snapshotToken += 1;
    lastSnapshot = snapshot || null;
    lastOptions = options || {};
    try {
      lastOptionsKey = stableStringify(lastOptions);
    } catch (e) {
      lastOptionsKey = String(lastOptions);
    }
    if (!built && !build()) {
      pendingRender = true;
      return;
    }
    render();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', maybeBuild, { once: true });
  } else {
    maybeBuild();
  }
})();
