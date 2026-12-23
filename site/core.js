/*
 * ParetoFront shared core logic (browser + Cloudflare Worker).
 *
 * Pure functions over a static model snapshot. No network access here.
 * Exposes globalThis.ParetoCore when loaded as a classic script.
 */
(function (root) {
  'use strict';

  var WEEKS_PER_MONTH = 52 / 12;
  var DAYS_PER_MONTH = 7 * WEEKS_PER_MONTH;
  var GO_FIVE_HOUR_FRACTION = 0.2;
  var GO_WEEKLY_FRACTION = 0.5;
  var GO_MONTHLY_FRACTION = 1.0;
  var UNCERTAINTY_GRID_POINTS = 121;
  var UNCERTAINTY_DOMAIN_SIGMAS = 2.0;
  var DEFAULT_UNCERTAINTY = {
    sigma_intelligence: 1.5,
    sigma_log_cost: 0.30,
    sigma_log_assumed_allowance: 0.50,
    draws: 2000,
    band: 0.90,
    seed: 20261217
  };

  var HORIZON_PRESETS = {
    '5h': { key: '5h', label: '5 hours', days: 5 / 24 },
    day: { key: 'day', label: 'Day', days: 1 },
    week: { key: 'week', label: 'Week', days: 7 },
    month: { key: 'month', label: 'Month', days: DAYS_PER_MONTH }
  };

  function fail(message) {
    throw new Error(message);
  }

  function round(value, digits) {
    if (value === null || value === undefined || !isFinite(value)) return null;
    var factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
  }

  function finiteNumber(value, name) {
    var number = Number(value);
    if (!isFinite(number)) fail(name + ' must be a finite number');
    return number;
  }

  function formatDays(days) {
    if (Math.abs(days - 7) < 1e-9) return 'week';
    if (Math.abs(days - DAYS_PER_MONTH) < 1e-6) return 'month';
    return round(days, 2) + ' days';
  }

  function parseHorizon(input) {
    if (input === undefined || input === null || input === '') {
      return extend({}, HORIZON_PRESETS.week);
    }
    if (typeof input === 'string') {
      var key = input.trim().toLowerCase();
      if (HORIZON_PRESETS[key]) return extend({}, HORIZON_PRESETS[key]);
      var dayMatch = key.match(/^([0-9]+(?:\.[0-9]+)?)\s*d(?:ays?)?$/);
      if (dayMatch) {
        var parsedDays = Number(dayMatch[1]);
        if (parsedDays > 0) {
          return { key: 'custom', label: formatDays(parsedDays), days: parsedDays };
        }
      }
      fail("Unknown horizon '" + input + "'. Use 5h, day, week, month, or {\"days\": N}.");
    }
    if (typeof input === 'number') {
      if (input > 0 && isFinite(input)) {
        return { key: 'custom', label: formatDays(input), days: input };
      }
      fail('horizon days must be a positive number');
    }
    if (typeof input === 'object') {
      if (input.key === undefined && input.days === undefined) fail('horizon object needs a days field');
      if (input.days !== undefined) {
        var days = finiteNumber(input.days, 'horizon.days');
        if (days <= 0) fail('horizon.days must be positive');
        var presetKey = null;
        Object.keys(HORIZON_PRESETS).forEach(function (presetName) {
          if (Math.abs(HORIZON_PRESETS[presetName].days - days) < 1e-6) presetKey = presetName;
        });
        return {
          key: presetKey || 'custom',
          label: presetKey ? HORIZON_PRESETS[presetKey].label : formatDays(days),
          days: days
        };
      }
      return parseHorizon(input.key);
    }
    fail('horizon must be a preset name or {"days": N}');
  }

  function extend(target) {
    var sources = Array.prototype.slice.call(arguments, 1);
    sources.forEach(function (source) {
      if (!source) return;
      Object.keys(source).forEach(function (key) {
        if (source[key] !== undefined) target[key] = source[key];
      });
    });
    return target;
  }

  function getProviderCatalog(snapshot, providerId) {
    var providers = (snapshot.catalog && snapshot.catalog.providers) || [];
    return providers.find(function (provider) { return provider.id === providerId; }) || null;
  }

  function getPlan(providerCatalog, planId) {
    if (!providerCatalog) return null;
    return providerCatalog.plans.find(function (plan) { return plan.id === planId; }) || null;
  }

  function normalizeSubscriptions(snapshot, subscriptionsInput) {
    var raw = subscriptionsInput;
    if (raw === undefined || raw === null) {
      if (!snapshot.defaults || !snapshot.defaults.subscriptions) fail('snapshot has no default subscriptions');
      raw = snapshot.defaults.subscriptions;
    }
    if (!Array.isArray(raw) || raw.length === 0) fail('subscriptions must be a non-empty array');
    var seenProviders = {};
    return raw.map(function (item, index) {
      if (!item || typeof item !== 'object') fail('subscriptions[' + index + '] must be an object');
      var providerId = String(item.provider || '').trim();
      var provider = getProviderCatalog(snapshot, providerId);
      if (!provider) {
        var providerNames = ((snapshot.catalog && snapshot.catalog.providers) || []).map(function (p) { return p.id; });
        fail("Unknown subscription provider '" + providerId + "'. Known providers: " + providerNames.join(', '));
      }
      if (seenProviders[providerId]) fail("Only one subscription per provider is supported; duplicate '" + providerId + "'");
      seenProviders[providerId] = true;
      var planId = item.plan ? String(item.plan).trim() : provider.plans[0].id;
      var plan = getPlan(provider, planId);
      if (!plan) {
        fail(
          "Unknown plan '" + planId + "' for provider '" + providerId + "'. Known plans: " +
          provider.plans.map(function (p) { return p.id; }).join(', ')
        );
      }
      var monthlyUsd = item.monthly_usd === undefined || item.monthly_usd === null
        ? plan.monthly_usd
        : finiteNumber(item.monthly_usd, 'subscriptions[' + index + '].monthly_usd');
      if (monthlyUsd < 0) fail('subscriptions[' + index + '].monthly_usd must be >= 0');
      var weeklyOverride = null;
      if (item.weekly_allowance_usd !== undefined && item.weekly_allowance_usd !== null && item.weekly_allowance_usd !== '') {
        weeklyOverride = finiteNumber(
          item.weekly_allowance_usd,
          'subscriptions[' + index + '].weekly_allowance_usd'
        );
        if (weeklyOverride < 0) fail('weekly_allowance_usd must be greater than 0 when provided');
        if (weeklyOverride === 0) weeklyOverride = null; // zero carries no quota information; treat as missing
      }
      return {
        provider: providerId,
        provider_name: provider.name,
        plan: plan.id,
        plan_name: plan.name,
        monthly_usd: monthlyUsd,
        weekly_allowance_usd: weeklyOverride,
        allowance_key: plan.allowance_key || null,
        key: providerId + ':' + plan.id
      };
    });
  }

  function horizonFee(monthlyUsd, days) {
    return monthlyUsd * days / DAYS_PER_MONTH;
  }

  function goAllowance(monthlyLimitUsd, days) {
    var fiveHour = GO_FIVE_HOUR_FRACTION * monthlyLimitUsd * Math.max(1, days / (5 / 24));
    var weekly = GO_WEEKLY_FRACTION * monthlyLimitUsd * Math.max(1, days / 7);
    var monthly = GO_MONTHLY_FRACTION * monthlyLimitUsd * Math.max(1, days / DAYS_PER_MONTH);
    var binding = 'monthly';
    var allowance = monthly;
    if (fiveHour < allowance) {
      allowance = fiveHour;
      binding = '5h';
    }
    if (weekly < allowance) {
      allowance = weekly;
      binding = 'weekly';
    }
    return {
      allowance_usd: allowance,
      binding_cap: binding,
      caps: {
        five_hour_usd: fiveHour,
        weekly_usd: weekly,
        monthly_usd: monthly
      }
    };
  }

  function buildRawRows(snapshot, options) {
    options = options || {};
    var horizon = parseHorizon(options.horizon);
    var subscriptions = normalizeSubscriptions(snapshot, options.subscriptions);
    var rows = [];
    var skipped = [];

    subscriptions.forEach(function (subscription) {
      var providerCatalog = getProviderCatalog(snapshot, subscription.provider);
      var planCatalog = getPlan(providerCatalog, subscription.plan);
      var models = snapshot.models.filter(function (model) { return model.provider === subscription.provider; });
      models.forEach(function (model) {
        if (planCatalog && Array.isArray(planCatalog.model_ids) &&
            planCatalog.model_ids.indexOf(model.model_id) < 0) {
          return;
        }
        var fee = horizonFee(subscription.monthly_usd, horizon.days);
        var allowanceUsd = null;
        var bindingCap;
        var allowanceSource;
        var extra = {};
        if (subscription.monthly_usd === 0 && subscription.provider === 'opencode') {
          allowanceUsd = null;
          bindingCap = 'free_plan';
          allowanceSource = providerCatalog.name + ' ' + subscription.plan_name +
            ': $0 subscription fee; unmetered (unpublished limits not modeled)';
          extra.unmetered = true;
        } else if (subscription.provider === 'opencode-go') {
          var monthlyLimit = model.monthly_allowances && model.monthly_allowances[subscription.allowance_key];
          if (!monthlyLimit) {
            skipped.push({ model_id: model.model_id, reason: 'no monthly allowance for plan ' + subscription.plan });
            return;
          }
          var capInfo = goAllowance(monthlyLimit, horizon.days);
          allowanceUsd = capInfo.allowance_usd;
          bindingCap = capInfo.binding_cap;
          allowanceSource = 'published: ' + providerCatalog.name + ' ' + subscription.plan_name + ' monthly allowance $' + monthlyLimit;
          extra.monthly_allowance_usd = monthlyLimit;
          extra.caps = {
            five_hour_usd: round(capInfo.caps.five_hour_usd, 2),
            weekly_usd: round(capInfo.caps.weekly_usd, 2),
            monthly_usd: round(capInfo.caps.monthly_usd, 2)
          };
        } else if (subscription.provider === 'openai') {
          if (subscription.weekly_allowance_usd !== null) {
            allowanceUsd = subscription.weekly_allowance_usd * (horizon.days / 7);
            bindingCap = 'weekly_allowance_override';
            allowanceSource = 'user_override: $' + subscription.weekly_allowance_usd + '/week';
          } else {
            // The subscription fee is not a dollar quota: never infer a balance from it.
            allowanceUsd = null;
            bindingCap = 'unknown_allowance';
            allowanceSource = 'OpenAI publishes usage percentages, not a dollar allowance.';
            extra.unknown_allowance = true;
          }
        } else {
          fail('No pricing logic for provider ' + subscription.provider);
        }
        if (allowanceUsd !== null && !(allowanceUsd > 0)) {
          fail('computed allowance must be > 0 for ' + model.model_id);
        }
        var costRaw = allowanceUsd === null
          ? (extra.unknown_allowance ? null : 0)
          : fee * model.aa_cost_per_task / allowanceUsd;
        rows.push({
          provider: subscription.provider,
          provider_name: providerCatalog.name,
          plan: subscription.plan,
          plan_name: subscription.plan_name,
          subscription_key: subscription.key,
          model_id: model.model_id,
          name: model.name,
          intelligence: model.intelligence,
          aa_list_cost_per_task: model.aa_cost_per_task,
          subscription_monthly_usd: subscription.monthly_usd,
          subscription_fee_usd: fee,
          allowance_usd: allowanceUsd,
          binding_cap: bindingCap,
          allowance_source: allowanceSource,
          cost_raw: costRaw,
          extra: extra,
          on_frontier: false
        });
      });
    });

    if (rows.length === 0) {
      var reasons = skipped.map(function (s) { return s.model_id + ': ' + s.reason; }).join('; ');
      fail('No models available for this subscription bundle' + (reasons ? ' (' + reasons + ')' : ''));
    }
    return {
      snapshot: snapshot,
      horizon: horizon,
      subscriptions: subscriptions,
      rows: rows,
      skipped: skipped
    };
  }

  function paretoMark(rows, costGetter) {
    var sorted = rows.slice().sort(function (a, b) {
      var diff = costGetter(a) - costGetter(b);
      if (diff !== 0) return diff;
      return b.intelligence - a.intelligence || a.name.localeCompare(b.name);
    });
    var bestIntelligence = -Infinity;
    var frontier = [];
    sorted.forEach(function (row) {
      var cost = costGetter(row);
      if (cost === null || cost === undefined || !isFinite(cost)) {
        row.on_frontier = false;
        return;
      }
      if (row.intelligence > bestIntelligence + 1e-9) {
        row.on_frontier = true;
        bestIntelligence = row.intelligence;
        frontier.push(row);
      } else {
        row.on_frontier = false;
      }
    });
    return frontier;
  }

  function chooseSweetSpot(frontier, costGetter) {
    if (frontier.length === 0) return null;
    if (frontier.length === 1) return frontier[0];
    var first = frontier[0];
    var last = frontier[frontier.length - 1];
    var minCost = costGetter(first);
    var maxCost = costGetter(last);
    var minIntel = first.intelligence;
    var maxIntel = last.intelligence;
    if (!(maxCost > minCost)) return last;
    if (!(maxIntel > minIntel)) return first;
    var logMin = Math.log(Math.max(minCost, 1e-12));
    var logMax = Math.log(Math.max(maxCost, 1e-12));
    var best = last;
    var bestScore = -Infinity;
    frontier.forEach(function (row) {
      var cost = Math.max(costGetter(row), 1e-12);
      var x = (Math.log(cost) - logMin) / (logMax - logMin);
      var y = (row.intelligence - minIntel) / (maxIntel - minIntel);
      var score = y - x;
      if (score >= bestScore - 1e-12) {
        bestScore = score;
        best = row;
      }
    });
    return best;
  }

  // ---------- Pareto uncertainty (Monte Carlo sensitivity) ----------
  function normalizeUncertainty(input) {
    if (input === undefined || input === null) input = {};
    if (typeof input !== 'object' || Array.isArray(input)) fail('uncertainty must be an object');
    function numeric(name) {
      var key = 'uncertainty.' + name;
      if (input[name] === undefined || input[name] === null || input[name] === '') {
        return DEFAULT_UNCERTAINTY[name];
      }
      return finiteNumber(input[name], key);
    }
    var cfg = {
      sigma_intelligence: numeric('sigma_intelligence'),
      sigma_log_cost: numeric('sigma_log_cost'),
      sigma_log_assumed_allowance: numeric('sigma_log_assumed_allowance'),
      draws: numeric('draws'),
      band: numeric('band'),
      seed: numeric('seed')
    };
    if (cfg.sigma_intelligence < 0) fail('uncertainty.sigma_intelligence must be >= 0');
    if (cfg.sigma_log_cost < 0) fail('uncertainty.sigma_log_cost must be >= 0');
    if (cfg.sigma_log_assumed_allowance < 0) fail('uncertainty.sigma_log_assumed_allowance must be >= 0');
    if (Math.floor(cfg.draws) !== cfg.draws || cfg.draws < 200 || cfg.draws > 5000) {
      fail('uncertainty.draws must be an integer between 200 and 5000');
    }
    if (!(cfg.band > 0 && cfg.band < 1)) fail('uncertainty.band must be between 0 and 1 (e.g. 0.9 for a 90% band)');
    if (Math.floor(cfg.seed) !== cfg.seed || cfg.seed < 0 || cfg.seed > 4294967295) {
      fail('uncertainty.seed must be an integer between 0 and 4294967295');
    }
    return cfg;
  }

  // Mulberry32: small deterministic 32-bit PRNG so bands are reproducible.
  function makeRng(seed) {
    var state = seed >>> 0;
    return function () {
      state = (state + 0x6D2B79F5) >>> 0;
      var t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function quantileSorted(sorted, p) {
    if (!sorted.length) return null;
    var pos = (sorted.length - 1) * p;
    var lo = Math.floor(pos);
    var hi = Math.ceil(pos);
    var loVal = sorted[lo];
    if (!isFinite(loVal)) return null; // -Infinity marks a draw where no model fits the budget
    var hiVal = sorted[hi];
    if (!isFinite(hiVal)) return null;
    if (lo === hi || loVal === hiVal) return loVal;
    return loVal + (hiVal - loVal) * (pos - lo);
  }

  function analyzeUncertainty(rows, uncertaintyInput) {
    var cfg = normalizeUncertainty(uncertaintyInput);
    var count = rows.length;
    var draws = cfg.draws;
    var rng = makeRng(cfg.seed);
    var probs = new Float64Array(count);
    var sigmas = new Float64Array(count);

    var xMin = Infinity;
    var xMax = -Infinity;
    rows.forEach(function (row, index) {
      var unknownAllowance = !!(row.extra && row.extra.unknown_allowance) || row.binding_cap === 'unknown_allowance';
      var unmetered = !row.range && !unknownAllowance && (row.allowance_usd === null || row.binding_cap === 'free_plan');
      var assumed = row.binding_cap === 'assumed_1:1';
      var sigma = unmetered ? 0 : Math.sqrt(
        cfg.sigma_log_cost * cfg.sigma_log_cost +
        (assumed ? cfg.sigma_log_assumed_allowance * cfg.sigma_log_assumed_allowance : 0)
      );
      sigmas[index] = sigma;
      if (unmetered || !(row.cost_raw > 0)) return;
      var pointCost = row.cost_raw;
      var spread = row.range ? Math.sqrt(row.range[1] / row.range[0]) : 1;
      xMin = Math.min(xMin, pointCost * Math.exp(-UNCERTAINTY_DOMAIN_SIGMAS * sigma) / spread);
      xMax = Math.max(xMax, pointCost * Math.exp(UNCERTAINTY_DOMAIN_SIGMAS * sigma) * spread);
    });
    if (!(isFinite(xMin) && isFinite(xMax) && xMin > 0)) {
      xMin = 1e-4;
      xMax = 1;
    }
    if (!(xMax > xMin)) {
      xMin *= 0.9;
      xMax = xMin / 0.9 * 1.2;
      if (!(xMax > xMin)) xMax = xMin * 2;
    }

    var grid = new Float64Array(UNCERTAINTY_GRID_POINTS);
    var logMin = Math.log(xMin);
    var logMax = Math.log(xMax);
    for (var g = 0; g < UNCERTAINTY_GRID_POINTS; g++) {
      grid[g] = Math.exp(logMin + (logMax - logMin) * (g / (UNCERTAINTY_GRID_POINTS - 1)));
    }
    var bandSamples = [];
    for (var gi = 0; gi < UNCERTAINTY_GRID_POINTS; gi++) {
      bandSamples.push(new Float64Array(draws));
    }

    var sampledCost = new Float64Array(count);
    var sampledIntel = new Float64Array(count);
    var order = new Array(count);
    for (var oi = 0; oi < count; oi++) order[oi] = oi;
    function compareSampled(a, b) {
      var diff = sampledCost[a] - sampledCost[b];
      if (diff !== 0) return diff;
      return sampledIntel[b] - sampledIntel[a];
    }

    for (var d = 0; d < draws; d++) {
      // The same task complexity affects all models in the Plus pool.
      var complexity = null;
      for (var m = 0; m < count; m++) {
        var u1 = 1 - rng(); // (0, 1] avoids log(0)
        var u2 = rng();
        var radius = Math.sqrt(-2 * Math.log(u1));
        var theta = 2 * Math.PI * u2;
        var zIntel = radius * Math.cos(theta);
        var zCost = radius * Math.sin(theta);
        sampledIntel[m] = rows[m].intelligence + cfg.sigma_intelligence * zIntel;
        if (rows[m].binding_cap === 'unknown_allowance') {
          sampledCost[m] = Infinity;
          continue;
        }
        var unmeteredDraw = rows[m].binding_cap === 'free_plan';
        var point = Math.max(rows[m].cost_raw, 1e-12);
        var range = rows[m].range;
        if (range) {
          if (complexity === null) complexity = rng();
          var units = range[0] * Math.pow(range[1] / range[0], complexity);
          if (units < rows[m].workUnits) {
            sampledCost[m] = Infinity;
            continue;
          }
          point = rows[m].subscription_fee_usd / units;
        }
        sampledCost[m] = unmeteredDraw ? 0 : point * Math.exp(sigmas[m] * zCost);
      }
      order.sort(compareSampled);
      var bestIntel = -Infinity;
      for (var k = 0; k < count; k++) {
        var idx = order[k];
        if (!isFinite(sampledCost[idx])) continue;
        if (sampledIntel[idx] > bestIntel + 1e-12) {
          probs[idx] += 1;
          bestIntel = sampledIntel[idx];
        }
      }
      var ptr = 0;
      var maxIntel = -Infinity;
      for (var s = 0; s < UNCERTAINTY_GRID_POINTS; s++) {
        var budget = grid[s];
        while (ptr < count && sampledCost[order[ptr]] <= budget) {
          var fitIdx = order[ptr];
          if (sampledIntel[fitIdx] > maxIntel) maxIntel = sampledIntel[fitIdx];
          ptr++;
        }
        bandSamples[s][d] = maxIntel; // -Infinity when no sampled model fits the budget
      }
    }

    var probabilities = {};
    rows.forEach(function (row, index) {
      probabilities[row.model_id] = round(probs[index] / draws, 4);
    });

    var qLo = (1 - cfg.band) / 2;
    var qHi = 1 - qLo;
    var bandCost = [];
    var bandLow = [];
    var bandMedian = [];
    var bandHigh = [];
    for (var j = 0; j < UNCERTAINTY_GRID_POINTS; j++) {
      var sorted = Array.prototype.slice.call(bandSamples[j]);
      sorted.sort(function (a, b) { return a - b; });
      var low = quantileSorted(sorted, qLo);
      if (low === null) continue; // trim budgets where fewer than qLo of draws can afford any model
      var median = quantileSorted(sorted, 0.5);
      var high = quantileSorted(sorted, qHi);
      bandCost.push(round(grid[j], 8));
      bandLow.push(round(low, 2));
      bandMedian.push(median === null ? null : round(median, 2));
      bandHigh.push(high === null ? null : round(high, 2));
    }

    return {
      method: 'Monte Carlo parametric sensitivity: Normal AA Index, log-normal effective cost',
      assumptions: {
        sigma_intelligence: cfg.sigma_intelligence,
        sigma_log_cost: cfg.sigma_log_cost,
        sigma_log_assumed_allowance: cfg.sigma_log_assumed_allowance,
        draws: cfg.draws,
        band: cfg.band,
        seed: cfg.seed,
        grid_points: UNCERTAINTY_GRID_POINTS
      },
      probabilities: probabilities,
      band: {
        cost: bandCost,
        low: bandLow,
        median: bandMedian,
        high: bandHigh
      }
    };
  }

  function publicSubscription(subscription) {
    return {
      provider: subscription.provider,
      provider_name: subscription.provider_name,
      plan: subscription.plan,
      plan_name: subscription.plan_name,
      monthly_usd: round(subscription.monthly_usd, 2),
      weekly_allowance_usd: subscription.weekly_allowance_usd,
      key: subscription.key
    };
  }

  function publicRow(row) {
    var result = {
      provider: row.provider,
      provider_name: row.provider_name,
      plan: row.plan,
      plan_name: row.plan_name,
      subscription_key: row.subscription_key,
      model_id: row.model_id,
      name: row.name,
      cost: round(row.cost_raw, 4),
      intelligence: round(row.intelligence, 2),
      aa_list_cost_per_task: round(row.aa_list_cost_per_task, 4),
      subscription_fee_usd: round(row.subscription_fee_usd, 4),
      allowance_usd: round(row.allowance_usd, 2),
      binding_cap: row.binding_cap,
      allowance_source: row.allowance_source,
      on_frontier: !!row.on_frontier
    };
    if (row.frontier_probability !== undefined) {
      result.frontier_probability = round(row.frontier_probability, 4);
    }
    return extend(result, row.extra);
  }

  function pickIds(row) {
    if (!row) return null;
    return {
      model_id: row.model_id,
      name: row.name,
      provider: row.provider,
      provider_name: row.provider_name,
      plan: row.plan,
      plan_name: row.plan_name,
      cost: row._publicCost !== undefined ? row._publicCost : round(row.cost_raw, 4),
      intelligence: round(row.intelligence, 2)
    };
  }

  function accessibleRank(snapshot, options, capacity) {
    options = options || {};
    var hours = options.hours === undefined ? parseHorizon(options.horizon).days * 24 : options.hours;
    var workUnits = options.workUnits === undefined ? 1 : options.workUnits;
    if (!Number.isFinite(hours) || hours <= 0) fail('hours must be positive');
    if (!Number.isFinite(workUnits) || workUnits <= 0) fail('workUnits must be positive');
    options = Object.assign({}, options, {horizon: {days: hours / 24}});
    capacity = capacity || root.PFCapacity(snapshot, options, {
      preview: true, hours: hours, usage: options.usage_state, freeUnits: options.freeUnits
    });
    var byId = new Map(capacity.models.map(function (model) { return [model.id, model]; }));
    var result = rankModels(snapshot, options, byId, workUnits);
    result.workUnits = workUnits;
    result.notes = capacity.notes;
    result.basis = 'subscription';
    return result;
  }

  function rankModels(snapshot, options, eligibleIds, workUnits) {
    options = options || {};
    var built = buildRawRows(snapshot, options);
    if (eligibleIds) {
      built.rows = built.rows.filter(function (row) { return eligibleIds.has(row.model_id); });
    }
    if (workUnits) built.rows.forEach(function (row) {
      var model = eligibleIds.get(row.model_id);
      var available = model.capacity === null ? null : model.capacity / model.burn;
      row.cost_raw = available === null && row.subscription_monthly_usd > 0 ? null : model.cost;
      row.extra.available_units = round(available, 6);
      row.extra.coverage = available === null ? null : Math.min(1, available / workUnits);
      row.extra.feasible = available === null ? null : available + 1e-8 >= workUnits;
      row.extra.capacity_range = model.range || null;
      row.extra.conditional = available === null || !!model.estimated;
      if (model.binding) row.binding_cap = model.binding;
      if (model.usable_usd !== undefined) row.allowance_usd = model.usable_usd;
      if (model.range) {
        row.range = model.range;
        row.workUnits = workUnits;
        row.binding_cap = '5h';
        row.allowance_source = 'Plus local message estimate; weekly limit unknown';
        delete row.extra.unknown_allowance;
      }
    });
    function meetsFloor(row) {
      return !workUnits || row.intelligence >= (options.minScore || 0);
    }
    var feasible = built.rows.filter(function (row) { return !workUnits || (row.extra.feasible && meetsFloor(row)); });
    var frontierRaw = paretoMark(feasible, function (row) { return row.cost_raw; });
    var uncertainty = analyzeUncertainty(built.rows.filter(function (row) {
      return meetsFloor(row) && (!workUnits || row.extra.feasible || (row.range && row.range[1] >= workUnits));
    }), options.uncertainty);
    built.rows.forEach(function (row) {
      if (workUnits && uncertainty.probabilities[row.model_id] === undefined) {
        uncertainty.probabilities[row.model_id] = 0;
      }
      row.frontier_probability = uncertainty.probabilities[row.model_id];
    });
    var sorted = built.rows.slice().sort(function (a, b) {
      return a.cost_raw - b.cost_raw || b.intelligence - a.intelligence || a.name.localeCompare(b.name);
    });
    var models = sorted.map(function (row) {
      var pub = publicRow(row);
      if (workUnits) pub.cost = row.cost_raw;
      row._publicCost = pub.cost;
      return pub;
    });
    var frontier = frontierRaw.map(function (row) {
      return models.find(function (model) { return model.model_id === row.model_id; });
    });
    var cheapest = frontierRaw[0] || null;
    var quality = frontierRaw[frontierRaw.length - 1] || null;
    var sweet = chooseSweetSpot(frontierRaw, function (row) { return row.cost_raw; });
    return {
      snapshot: {
        schema_version: snapshot.schema_version,
        fetched_at: snapshot.fetched_at,
        sources: snapshot.sources
      },
      horizon: {
        key: built.horizon.key,
        label: built.horizon.label,
        days: round(built.horizon.days, 4)
      },
      subscriptions: built.subscriptions.map(publicSubscription),
      models: models,
      frontier: frontier,
      summary: {
        total_monthly_usd: round(built.subscriptions.reduce(function (sum, item) { return sum + item.monthly_usd; }, 0), 2),
        total_horizon_fee_usd: round(built.subscriptions.reduce(function (sum, item) {
          return sum + horizonFee(item.monthly_usd, built.horizon.days);
        }, 0), 2),
        model_count: models.length,
        frontier_count: frontier.length,
        cheapest: pickIds(cheapest),
        sweet_spot: pickIds(sweet),
        quality_pick: pickIds(quality)
      },
      uncertainty: uncertainty,
      assumptions: snapshot.assumptions,
      skipped: built.skipped
    };
  }

  function normalizeReserveFraction(options) {
    if (!options || options.reserve_fraction === undefined || options.reserve_fraction === null) return 0;
    var reserve = finiteNumber(options.reserve_fraction, 'reserve_fraction');
    if (reserve < 0 || reserve >= 1) fail('reserve_fraction must be >= 0 and < 1');
    return reserve;
  }

  function horizonWindowKey(horizon) {
    var key = horizon && horizon.key;
    if (key === '5h' || key === 'week' || key === 'month') return key;
    return null;
  }

  function validateUsedMap(usedMap, name, knownIds) {
    if (typeof usedMap !== 'object' || Array.isArray(usedMap)) {
      fail(name + ' must be an object keyed by model_id');
    }
    Object.keys(usedMap).forEach(function (modelId) {
      if (!knownIds[modelId]) fail(name + " has unknown model_id '" + modelId + "'");
      var amount = finiteNumber(usedMap[modelId], name + '.' + modelId);
      if (amount < 0) fail('usage_state amount must be >= 0 for ' + modelId);
    });
  }

  // A collector snapshot spans accounts. Scope it before strict request
  // validation, so changing the selection cannot borrow another plan's usage.
  function scopeUsage(state, subscriptions) {
    var keys = new Set(subscriptions.map(function (sub) { return sub.provider + '/' + sub.plan; }));
    var entries = Object.keys(state.subscriptions || {});
    var providers = new Set(subscriptions.filter(function (sub) {
      return keys.has(sub.provider + '/' + sub.plan) && (state.subscriptions && state.subscriptions[sub.provider + '/' + sub.plan] ||
        !entries.some(function (key) { return key.split('/')[0] === sub.provider; }));
    }).map(function (sub) { return sub.provider; }));
    function included(id) { return providers.has(id.split('/')[0]); }
    function filterMap(map, keep) {
      return Object.fromEntries(Object.entries(map).filter(function (pair) { return keep(pair[0]); }));
    }
    function trimWindow(win) {
      if (!win || !win.used_allowance_usd) return win;
      return Object.assign({}, win, {used_allowance_usd: filterMap(win.used_allowance_usd, included)});
    }
    var scoped = Object.assign({}, trimWindow(state));
    if (state.subscriptions) scoped.subscriptions = filterMap(state.subscriptions, function (key) { return keys.has(key); });
    if (state.windows) {
      scoped.windows = {};
      Object.keys(state.windows).forEach(function (key) { scoped.windows[key] = trimWindow(state.windows[key]); });
    }
    if (state.exhausted_model_ids) scoped.exhausted_model_ids = state.exhausted_model_ids.filter(included);
    return scoped;
  }

  // Portable usage_state v1: group rows by subscription so usage is shared
  // across models (consumed fraction = sum of used_i / allowance_i), with
  // provider pct > per-window map > legacy map precedence per subscription.
  function prepareUsage(built, usageState, reserveFraction) {
    if (typeof usageState !== 'object' || Array.isArray(usageState)) fail('usage_state must be an object');

    var knownIds = {};
    built.rows.forEach(function (row) { knownIds[row.model_id] = row; });

    var usedMap = usageState.used_allowance_usd || {};
    validateUsedMap(usedMap, 'usage_state.used_allowance_usd', knownIds);

    if (usageState.version !== undefined && usageState.version !== 1) {
      fail('usage_state.version must be 1 when provided');
    }

    var windowsInput = usageState.windows;
    if (windowsInput !== undefined && windowsInput !== null) {
      if (typeof windowsInput !== 'object' || Array.isArray(windowsInput)) fail('usage_state.windows must be an object');
      Object.keys(windowsInput).forEach(function (windowKey) {
        if (windowKey !== '5h' && windowKey !== 'week' && windowKey !== 'month') {
          fail("usage_state.windows has unknown window '" + windowKey + "'");
        }
        var windowEntry = windowsInput[windowKey];
        if (!windowEntry || typeof windowEntry !== 'object' || Array.isArray(windowEntry)) {
          fail('usage_state.windows.' + windowKey + ' must be an object');
        }
        if (windowEntry.used_allowance_usd !== undefined && windowEntry.used_allowance_usd !== null) {
          validateUsedMap(
            windowEntry.used_allowance_usd,
            'usage_state.windows.' + windowKey + '.used_allowance_usd',
            knownIds
          );
        }
      });
    }

    var subscriptionsInput = usageState.subscriptions;
    var knownSubscriptionKeys = {};
    built.subscriptions.forEach(function (subscription) {
      knownSubscriptionKeys[subscription.provider + '/' + subscription.plan] = true;
    });
    if (subscriptionsInput !== undefined && subscriptionsInput !== null) {
      if (typeof subscriptionsInput !== 'object' || Array.isArray(subscriptionsInput)) {
        fail('usage_state.subscriptions must be an object keyed by provider/plan');
      }
      Object.keys(subscriptionsInput).forEach(function (subscriptionKey) {
        var prefix = 'usage_state.subscriptions.' + subscriptionKey;
        if (!knownSubscriptionKeys[subscriptionKey]) {
          fail("usage_state.subscriptions has unknown subscription key '" + subscriptionKey + "'");
        }
        var subEntry = subscriptionsInput[subscriptionKey];
        if (!subEntry || typeof subEntry !== 'object' || Array.isArray(subEntry)) {
          fail(prefix + ' must be an object');
        }
        if (subEntry.source !== undefined && subEntry.source !== null && typeof subEntry.source !== 'string') {
          fail(prefix + '.source must be a string');
        }
        if (subEntry.coverage !== undefined && subEntry.coverage !== null && typeof subEntry.coverage !== 'string') {
          fail(prefix + '.coverage must be a string');
        }
        if (subEntry.observed_usd !== undefined && subEntry.observed_usd !== null) {
          var observed = finiteNumber(subEntry.observed_usd, prefix + '.observed_usd');
          if (observed < 0) fail(prefix + '.observed_usd must be >= 0');
        }
        if (subEntry.exhausted_models !== undefined && subEntry.exhausted_models !== null) {
          if (!Array.isArray(subEntry.exhausted_models)) fail(prefix + '.exhausted_models must be an array');
          subEntry.exhausted_models.forEach(function (modelId) {
            if (!knownIds[String(modelId)]) {
              fail(prefix + ".exhausted_models has unknown model_id '" + modelId + "'");
            }
          });
        }
        if (subEntry.windows !== undefined && subEntry.windows !== null) {
          if (typeof subEntry.windows !== 'object' || Array.isArray(subEntry.windows)) {
            fail(prefix + '.windows must be an object');
          }
          Object.keys(subEntry.windows).forEach(function (windowKey) {
            if (windowKey !== '5h' && windowKey !== 'week' && windowKey !== 'month') {
              fail(prefix + ".windows has unknown window '" + windowKey + "'");
            }
            var windowEntry = subEntry.windows[windowKey];
            if (!windowEntry || typeof windowEntry !== 'object' || Array.isArray(windowEntry)) {
              fail(prefix + '.windows.' + windowKey + ' must be an object');
            }
            if (windowEntry.used_pct !== undefined && windowEntry.used_pct !== null) {
              var pct = finiteNumber(windowEntry.used_pct, prefix + '.windows.' + windowKey + '.used_pct');
              if (pct < 0 || pct > 100) fail(prefix + '.windows.' + windowKey + '.used_pct must be between 0 and 100');
            }
          });
        }
      });
    }

    var exhaustedIds = usageState.exhausted_model_ids;
    if (exhaustedIds !== undefined && exhaustedIds !== null) {
      if (!Array.isArray(exhaustedIds)) fail('usage_state.exhausted_model_ids must be an array');
      exhaustedIds.forEach(function (modelId) {
        if (!knownIds[String(modelId)]) {
          fail("usage_state.exhausted_model_ids has unknown model_id '" + modelId + "'");
        }
      });
    }

    var marked = {};
    (exhaustedIds || []).forEach(function (modelId) { marked[String(modelId)] = true; });
    if (subscriptionsInput) {
      Object.keys(subscriptionsInput).forEach(function (subscriptionKey) {
        var subEntry = subscriptionsInput[subscriptionKey];
        if (subEntry && Array.isArray(subEntry.exhausted_models)) {
          subEntry.exhausted_models.forEach(function (modelId) { marked[String(modelId)] = true; });
        }
      });
    }

    function applyGroup(group) {
      group.rows.forEach(function (row) {
        var isMarked = !!row._marked_exhausted;
        if (row.allowance_usd === null || row.allowance_usd === undefined) {
          row.remaining_allowance_usd = isMarked ? 0 : null;
          row._usable_remaining_allowance_usd = isMarked ? 0 : null;
          row.exhausted = isMarked;
          row.remaining_cost_raw = isMarked || row.binding_cap === 'unknown_allowance' ? null : 0;
        } else {
          var remaining = isMarked ? 0 : row.allowance_usd * Math.max(0, 1 - group.fraction);
          row.remaining_allowance_usd = remaining;
          var usable = isMarked ? 0 : Math.max(0, remaining - reserveFraction * row.allowance_usd);
          row._usable_remaining_allowance_usd = usable;
          row.exhausted = isMarked || remaining <= 1e-9;
          row.remaining_cost_raw = usable <= 1e-9
            ? null
            : row.subscription_fee_usd * row.aa_list_cost_per_task / usable;
        }
      });
    }

    var groups = {};
    var warnings = [];
    built.rows.forEach(function (row) {
      row._marked_exhausted = !!marked[row.model_id];
      var key = row.subscription_key;
      if (!groups[key]) {
        groups[key] = {
          key: key,
          provider: row.provider,
          plan: row.plan,
          rows: [],
          fraction: 0,
          coverage: 'assumed_zero',
          source: null
        };
      }
      groups[key].rows.push(row);
    });

    var mappedWindow = horizonWindowKey(built.horizon);
    Object.keys(groups).forEach(function (key) {
      var group = groups[key];
      var slashKey = group.provider + '/' + group.plan;
      var subEntry = subscriptionsInput && subscriptionsInput[slashKey]
        ? subscriptionsInput[slashKey]
        : null;
      group.source = subEntry && typeof subEntry.source === 'string' ? subEntry.source : null;

      var providerPct = null;
      if (mappedWindow && subEntry && subEntry.windows && subEntry.windows[mappedWindow] &&
          subEntry.windows[mappedWindow].used_pct !== undefined &&
          subEntry.windows[mappedWindow].used_pct !== null) {
        providerPct = finiteNumber(
          subEntry.windows[mappedWindow].used_pct,
          'usage_state.subscriptions.' + slashKey + '.windows.' + mappedWindow + '.used_pct'
        );
      }

      var windowMap = null;
      if (mappedWindow && windowsInput && windowsInput[mappedWindow] &&
          windowsInput[mappedWindow].used_allowance_usd) {
        var candidate = windowsInput[mappedWindow].used_allowance_usd;
        var hasWindow = false;
        group.rows.forEach(function (row) {
          if (Object.prototype.hasOwnProperty.call(candidate, row.model_id)) hasWindow = true;
        });
        if (hasWindow) windowMap = candidate;
      }

      var hasLegacy = false;
      group.rows.forEach(function (row) {
        if (Object.prototype.hasOwnProperty.call(usedMap, row.model_id)) hasLegacy = true;
      });

      if (providerPct !== null) {
        group.fraction = Math.min(1, Math.max(0, providerPct / 100));
        group.coverage = 'provider';
        group.rows.forEach(function (row) {
          row.spent_allowance_usd = row.allowance_usd === null || row.allowance_usd === undefined
            ? 0
            : group.fraction * row.allowance_usd;
        });
      } else if (windowMap || hasLegacy) {
        var chosen = windowMap || usedMap;
        group.coverage = 'local_estimate';
        var fraction = 0;
        group.rows.forEach(function (row) {
          var metered = !(row.allowance_usd === null || row.allowance_usd === undefined);
          var spent = metered ? Number(chosen[row.model_id] || 0) : 0;
          row.spent_allowance_usd = spent;
          if (metered && row.allowance_usd > 0) fraction += spent / row.allowance_usd;
        });
        group.fraction = fraction;
      } else {
        group.coverage = usageState.version === 1 && subEntry && subEntry.coverage === 'unknown'
          ? 'unknown'
          : 'assumed_zero';
        group.fraction = 0;
        group.rows.forEach(function (row) { row.spent_allowance_usd = 0; });
      }

      group.rows.forEach(function (row) {
        if (row.provider === 'openai') {
          var readings = [];
          if (subEntry && subEntry.source === 'provider') {
            ['5h', 'week'].forEach(function (name) {
              var window = (subEntry.windows || {})[name];
              if (window && window.used_pct != null &&
                  !(Date.parse(window.resets_at) <= Date.parse(subEntry.observed_at))) {
                readings.push(Number(window.used_pct));
              }
            });
          }
          row._quotaUnknown = row.binding_cap === 'unknown_allowance' && readings.length === 0;
          row._quotaReserved = readings.some(function (pct) { return pct >= 100 * (1 - reserveFraction); });
          if (readings.indexOf(100) >= 0) row._marked_exhausted = true;
          if (readings.length) row._providerRemainingPct = 100 - Math.max.apply(null, readings);
        }
        row.usage_coverage = group.coverage;
        row.usage_source = group.source;
      });
      applyGroup(group);
      if (group.coverage === 'unknown') {
        warnings.push(slashKey + ': usage unknown, treated as zero consumed');
      }
    });

    var echoUsageState = { used_allowance_usd: usedMap };
    if (usageState.version !== undefined) echoUsageState.version = usageState.version;
    if (subscriptionsInput !== undefined && subscriptionsInput !== null) {
      echoUsageState.subscriptions = subscriptionsInput;
    }
    if (windowsInput !== undefined && windowsInput !== null) echoUsageState.windows = windowsInput;
    if (exhaustedIds !== undefined && exhaustedIds !== null) {
      echoUsageState.exhausted_model_ids = exhaustedIds;
    }

    return {
      reserve_fraction: reserveFraction,
      warnings: warnings,
      echo: echoUsageState,
      groups: groups,
      applyGroup: applyGroup,
      groupForRow: function (row) { return groups[row.subscription_key]; }
    };
  }

  function planUsage(snapshot, options) {
    options = options || {};
    var built = buildRawRows(snapshot, options);
    var usageState = options.usage_state || {};
    var reserveFraction = normalizeReserveFraction(options);
    var usageInfo = prepareUsage(built, usageState, reserveFraction);

    var knownIds = {};
    built.rows.forEach(function (row) { knownIds[row.model_id] = row; });

    var plannedTasks = options.planned_tasks || [];
    if (!Array.isArray(plannedTasks)) fail('planned_tasks must be an array');
    var taskResults = plannedTasks.map(function (task, index) {
      if (!task || typeof task !== 'object') fail('planned_tasks[' + index + '] must be an object');
      var modelId = String(task.model_id || '').trim();
      var row = knownIds[modelId];
      if (!row) fail("planned_tasks[" + index + '] has unknown model_id \'' + modelId + "'");
      var count = task.count === undefined || task.count === null ? 1 : finiteNumber(task.count, 'planned_tasks[' + index + '].count');
      if (count < 1) fail('planned_tasks[' + index + '].count must be >= 1');
      var needed = count * row.aa_list_cost_per_task;
      var consumed = 0;
      var ok = true;
      var shortfall = 0;
      var unmeteredPlan = row.allowance_usd === null;
      if (unmeteredPlan) {
        needed = 0;
        if (row._marked_exhausted || row._quotaUnknown || row._quotaReserved) ok = false;
      } else if (!row._marked_exhausted && row._usable_remaining_allowance_usd + 1e-9 >= needed) {
        consumed = needed;
        var group = usageInfo.groupForRow(row);
        group.fraction += needed / row.allowance_usd;
        usageInfo.applyGroup(group);
      } else {
        ok = false;
        shortfall = needed - row._usable_remaining_allowance_usd;
      }
      return {
        label: task.label ? String(task.label) : null,
        model_id: modelId,
        count: count,
        required_allowance_usd: round(needed, 4),
        ok: ok,
        consumed_allowance_usd: round(consumed, 4),
        shortfall_allowance_usd: round(shortfall, 4),
        remaining_allowance_after_usd: round(row.remaining_allowance_usd, 4)
      };
    });

    var remainingFrontier = paretoMark(built.rows, function (row) { return row.remaining_cost_raw; });
    var sorted = built.rows.slice().sort(function (a, b) {
      var aCost = a.remaining_cost_raw === null ? Infinity : a.remaining_cost_raw;
      var bCost = b.remaining_cost_raw === null ? Infinity : b.remaining_cost_raw;
      if (aCost !== bCost) return aCost - bCost;
      return b.intelligence - a.intelligence || a.name.localeCompare(b.name);
    });
    var models = sorted.map(function (row) {
      var pub = publicRow(row);
      pub.used_allowance_usd = round(row.spent_allowance_usd, 2);
      pub.remaining_allowance_usd = round(row.remaining_allowance_usd, 2);
      pub.remaining_equivalent_tasks = row.allowance_usd === null
        ? null
        : Math.floor((row.remaining_allowance_usd + 1e-9) / row.aa_list_cost_per_task);
      pub.remaining_cost_per_task = row.remaining_cost_raw === null ? null : round(row.remaining_cost_raw, 4);
      pub.exhausted = row.exhausted;
      pub.usage_coverage = row.usage_coverage;
      pub.usage_source = row.usage_source || null;
      pub.usable_remaining_allowance_usd = round(row._usable_remaining_allowance_usd, 2);
      return pub;
    });
    var frontier = remainingFrontier.map(function (row) {
      var pub = publicRow(row);
      pub.used_allowance_usd = round(row.spent_allowance_usd, 4);
      pub.remaining_allowance_usd = round(row.remaining_allowance_usd, 4);
      pub.remaining_equivalent_tasks = row.allowance_usd === null
        ? null
        : Math.floor((row.remaining_allowance_usd + 1e-9) / row.aa_list_cost_per_task);
      pub.remaining_cost_per_task = row.remaining_cost_raw === null ? null : round(row.remaining_cost_raw, 4);
      pub.exhausted = row.exhausted;
      pub.usage_coverage = row.usage_coverage;
      pub.usage_source = row.usage_source || null;
      pub.usable_remaining_allowance_usd = round(row._usable_remaining_allowance_usd, 4);
      return pub;
    });
    var okCount = taskResults.filter(function (task) { return task.ok; }).length;
    return {
      snapshot: {
        schema_version: snapshot.schema_version,
        fetched_at: snapshot.fetched_at,
        sources: snapshot.sources
      },
      as_of: options.as_of || null,
      horizon: {
        key: built.horizon.key,
        label: built.horizon.label,
        days: round(built.horizon.days, 4)
      },
      subscriptions: built.subscriptions.map(publicSubscription),
      usage_state: usageInfo.echo,
      usage_warnings: usageInfo.warnings,
      reserve_fraction: reserveFraction,
      planned_tasks: taskResults,
      planned_tasks_ok: okCount === taskResults.length,
      models: models,
      frontier: frontier,
      summary: {
        total_monthly_usd: round(built.subscriptions.reduce(function (sum, item) { return sum + item.monthly_usd; }, 0), 2),
        total_horizon_fee_usd: round(built.subscriptions.reduce(function (sum, item) {
          return sum + horizonFee(item.monthly_usd, built.horizon.days);
        }, 0), 2),
        remaining_frontier_count: frontier.length,
        planned_tasks_total: taskResults.length,
        planned_tasks_ok: okCount,
        sweet_spot: remainingFrontier.length ? (function () {
          var sweet = chooseSweetSpot(remainingFrontier, function (row) { return row.remaining_cost_raw; });
          return {
            model_id: sweet.model_id,
            name: sweet.name,
            provider: sweet.provider,
            plan: sweet.plan,
            remaining_cost_per_task: round(sweet.remaining_cost_raw, 4),
            intelligence: round(sweet.intelligence, 2)
          };
        })() : null
      },
      assumptions: snapshot.assumptions,
      skipped: built.skipped
    };
  }

  function numericPrice(value) {
    if (value === null || value === undefined || value === '') return null;
    var number = Number(value);
    return isFinite(number) ? number : null;
  }

  function firstPrice(values) {
    for (var i = 0; i < values.length; i++) {
      var price = numericPrice(values[i]);
      if (price !== null) return price;
    }
    return null;
  }

  function routeTask(snapshot, options) {
    options = options || {};
    if (typeof options !== 'object' || Array.isArray(options)) fail('route options must be an object');

    var qualityFloor = 0;
    if (options.quality_floor !== undefined && options.quality_floor !== null) {
      qualityFloor = finiteNumber(options.quality_floor, 'quality_floor');
      if (qualityFloor < 0) fail('quality_floor must be >= 0');
    }
    var taskLabel = null;
    if (options.task !== undefined && options.task !== null) {
      if (typeof options.task !== 'string') fail('task must be a string');
      taskLabel = options.task;
    }
    var taskUnits = 1;
    if (options.task_units !== undefined && options.task_units !== null) {
      taskUnits = finiteNumber(options.task_units, 'task_units');
      if (!(taskUnits > 0)) fail('task_units must be > 0');
    }
    var hasTaskTokens = options.task_tokens !== undefined && options.task_tokens !== null;
    var taskTokens = null;
    if (hasTaskTokens) {
      if (typeof options.task_tokens !== 'object' || Array.isArray(options.task_tokens)) {
        fail('task_tokens must be an object');
      }
      taskTokens = {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0
      };
      ['input_tokens', 'output_tokens', 'cache_read_tokens'].forEach(function (key) {
        if (options.task_tokens[key] !== undefined && options.task_tokens[key] !== null) {
          var value = finiteNumber(options.task_tokens[key], 'task_tokens.' + key);
          if (value < 0) fail('task_tokens.' + key + ' must be >= 0');
          taskTokens[key] = value;
        }
      });
    }

    var built = buildRawRows(snapshot, options);

    var usageState = options.usage_state || {};
    var reserveFraction = normalizeReserveFraction(options);
    var usageInfo = prepareUsage(built, usageState, reserveFraction);

    var snapshotById = {};
    (snapshot.models || []).forEach(function (model) {
      if (model && model.model_id) snapshotById[model.model_id] = model;
    });

    var eligible = [];
    var rejected = [];

    built.rows.forEach(function (row) {
      var snap = snapshotById[row.model_id] || {};
      var allowanceUsd = row.allowance_usd;
      var remainingAllowanceUsd = row.remaining_allowance_usd;
      var usableRemainingUsd = row._usable_remaining_allowance_usd;
      var markedExhausted = !!row._marked_exhausted;
      var exhausted = markedExhausted ||
        (allowanceUsd !== null && allowanceUsd !== undefined && remainingAllowanceUsd <= 1e-9);

      var estimatedUsageUsd;
      if (hasTaskTokens) {
        var inputPrice = firstPrice([
          row.input_price_per_m, snap.input_price_per_m,
          row.aa_input_price_per_m, snap.aa_input_price_per_m
        ]);
        var outputPrice = firstPrice([
          row.output_price_per_m, snap.output_price_per_m,
          row.aa_output_price_per_m, snap.aa_output_price_per_m
        ]);
        var cachePrice = firstPrice([
          row.cache_read_price_per_m, snap.cache_read_price_per_m,
          row.input_cache_read_price_per_m, snap.input_cache_read_price_per_m,
          row.aa_cache_hit_price, snap.aa_cache_hit_price
        ]);
        if (cachePrice === null) cachePrice = inputPrice;
        var where = row.provider + '/' + row.model_id;
        if (taskTokens.input_tokens > 0 && inputPrice === null) {
          fail('task_tokens requires an input price for model ' + row.name + ' (' + where + '); snapshot has no input_price_per_m or aa_input_price_per_m');
        }
        if (taskTokens.output_tokens > 0 && outputPrice === null) {
          fail('task_tokens requires an output price for model ' + row.name + ' (' + where + '); snapshot has no output_price_per_m or aa_output_price_per_m');
        }
        if (taskTokens.cache_read_tokens > 0 && cachePrice === null) {
          fail('task_tokens requires a cache-read price for model ' + row.name + ' (' + where + '); snapshot has no cache price and no input price to fall back to');
        }
        estimatedUsageUsd =
          taskTokens.input_tokens / 1e6 * (inputPrice || 0) +
          taskTokens.output_tokens / 1e6 * (outputPrice || 0) +
          taskTokens.cache_read_tokens / 1e6 * (cachePrice || 0);
      } else {
        var aaCost = numericPrice(row.aa_list_cost_per_task);
        if (aaCost === null) {
          fail('missing aa_list_cost_per_task for model ' + row.name + ' (' + row.provider + '/' + row.model_id + ')');
        }
        estimatedUsageUsd = aaCost * taskUnits;
      }

      var unmetered = allowanceUsd === null || allowanceUsd === undefined;
      var effectiveTaskCost = null;
      var baselineEffectiveTaskCost = null;
      var requiredAllowanceUsd;
      var feasible;
      if (unmetered) {
        effectiveTaskCost = markedExhausted || row.binding_cap === 'unknown_allowance' ? null : 0;
        baselineEffectiveTaskCost = effectiveTaskCost;
        requiredAllowanceUsd = 0;
        feasible = !markedExhausted && !row._quotaUnknown;
      } else {
        effectiveTaskCost = usableRemainingUsd > 0
          ? row.subscription_fee_usd * estimatedUsageUsd / usableRemainingUsd
          : null;
        baselineEffectiveTaskCost = allowanceUsd > 0
          ? row.subscription_fee_usd * estimatedUsageUsd / allowanceUsd
          : null;
        requiredAllowanceUsd = estimatedUsageUsd;
        feasible = !exhausted && usableRemainingUsd + 1e-9 >= estimatedUsageUsd;
      }
      var belowFloor = row.intelligence < qualityFloor;
      if (row._quotaReserved) feasible = false;
      var remainingAfterUsd = unmetered
        ? (markedExhausted ? 0 : null)
        : Math.max(0, usableRemainingUsd - requiredAllowanceUsd);

      function whySentence() {
        var parts = [];
        parts.push(row.name + ' (' + row.provider_name + ' ' + row.plan_name + ') intelligence ' + round(row.intelligence, 2));
        if (qualityFloor > 0) parts.push('meets quality floor ' + round(qualityFloor, 2));
        if (row.binding_cap === 'unknown_allowance') {
          parts.push(row._providerRemainingPct == null ? 'quota unknown' : row._providerRemainingPct + '% remaining in binding provider window');
        } else if (unmetered) {
          parts.push('is unmetered, so the task needs no allowance');
        } else {
          parts.push(
            'needs $' + round(requiredAllowanceUsd, 4) + ' of $' + round(usableRemainingUsd, 4) +
            ' remaining allowance (of $' + round(allowanceUsd, 4) + ')'
          );
        }
        if (effectiveTaskCost !== null) parts.push('effective task cost $' + round(effectiveTaskCost, 6));
        return parts.join(' ');
      }

      var entry = {
        model_id: row.model_id,
        name: row.name,
        provider: row.provider,
        provider_name: row.provider_name,
        plan: row.plan,
        plan_name: row.plan_name,
        intelligence: round(row.intelligence, 2),
        quality_floor: qualityFloor,
        effective_task_cost_usd: effectiveTaskCost === null ? null : round(effectiveTaskCost, 6),
        baseline_effective_task_cost_usd: baselineEffectiveTaskCost === null ? null : round(baselineEffectiveTaskCost, 6),
        estimated_usage_usd: round(estimatedUsageUsd, 4),
        required_allowance_usd: unmetered && hasTaskTokens ? 0 : (unmetered ? 0 : round(requiredAllowanceUsd, 4)),
        remaining_allowance_usd: remainingAllowanceUsd === null ? null : round(remainingAllowanceUsd, 4),
        remaining_after_usd: remainingAfterUsd === null ? null : round(remainingAfterUsd, 4),
        allowance_usd: allowanceUsd === null || allowanceUsd === undefined ? null : round(allowanceUsd, 4),
        binding_cap: row.binding_cap,
        allowance_source: row.allowance_source,
        exhausted: exhausted,
        why: whySentence()
      };
      if (row.frontier_probability !== undefined) {
        entry.frontier_probability = round(row.frontier_probability, 4);
      }
      // Keep raw values for sorting without leaking them into output.
      entry._effectiveRaw = effectiveTaskCost;
      entry._intelligenceRaw = row.intelligence;

      if (!belowFloor && feasible) {
        eligible.push(entry);
      } else {
        var reason;
        if (belowFloor) reason = 'below_quality_floor';
        else if (exhausted) reason = 'exhausted';
        else if (row._quotaUnknown) reason = 'unknown_quota';
        else reason = 'insufficient_allowance';
        var shortfall = unmetered ? 0 : Math.max(0, requiredAllowanceUsd - remainingAllowanceUsd);
        rejected.push({
          model_id: row.model_id,
          name: row.name,
          provider: row.provider,
          plan: row.plan,
          reason: reason,
          intelligence: round(row.intelligence, 2),
          effective_task_cost_usd: effectiveTaskCost === null ? null : round(effectiveTaskCost, 6),
          estimated_usage_usd: round(estimatedUsageUsd, 4),
          required_allowance_usd: unmetered ? 0 : round(requiredAllowanceUsd, 4),
          remaining_allowance_usd: remainingAllowanceUsd === null ? null : round(remainingAllowanceUsd, 4),
          shortfall_allowance_usd: round(shortfall, 4),
          allowance_source: row.allowance_source
        });
      }
    });

    eligible.sort(function (a, b) {
      var aCost = a._effectiveRaw === null ? Infinity : a._effectiveRaw;
      var bCost = b._effectiveRaw === null ? Infinity : b._effectiveRaw;
      if (aCost !== bCost) return aCost - bCost;
      if (b._intelligenceRaw !== a._intelligenceRaw) return b._intelligenceRaw - a._intelligenceRaw;
      var byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      var byProvider = a.provider.localeCompare(b.provider);
      if (byProvider !== 0) return byProvider;
      return a.model_id.localeCompare(b.model_id);
    });
    eligible.forEach(function (entry) {
      delete entry._effectiveRaw;
      delete entry._intelligenceRaw;
    });

    var recommendation = eligible.length ? eligible[0] : null;
    var taskOut = {
      label: taskLabel,
      task_units: taskUnits
    };
    if (hasTaskTokens) taskOut.task_tokens = taskTokens;

    return {
      snapshot: {
        schema_version: snapshot.schema_version,
        fetched_at: snapshot.fetched_at,
        sources: snapshot.sources
      },
      horizon: {
        key: built.horizon.key,
        label: built.horizon.label,
        days: round(built.horizon.days, 4)
      },
      task: taskOut,
      quality_floor: qualityFloor,
      subscriptions: built.subscriptions.map(publicSubscription),
      usage_state: usageInfo.echo,
      usage_warnings: usageInfo.warnings,
      recommendation: recommendation,
      feasible: eligible,
      rejected: rejected,
      summary: {
        eligible_count: eligible.length,
        rejected_count: rejected.length,
        total_monthly_usd: round(built.subscriptions.reduce(function (sum, item) { return sum + item.monthly_usd; }, 0), 2),
        total_horizon_fee_usd: round(built.subscriptions.reduce(function (sum, item) {
          return sum + horizonFee(item.monthly_usd, built.horizon.days);
        }, 0), 2),
        selected_model_id: recommendation ? recommendation.model_id : null
      },
      assumptions: snapshot.assumptions,
      skipped: built.skipped
    };
  }

  function subscriptionCatalog(snapshot) {
    return {
      snapshot: {
        schema_version: snapshot.schema_version,
        fetched_at: snapshot.fetched_at,
        sources: snapshot.sources
      },
      providers: snapshot.catalog.providers,
      defaults: snapshot.defaults,
      horizons: Object.keys(HORIZON_PRESETS).map(function (key) {
        return {
          key: key,
          label: HORIZON_PRESETS[key].label,
          days: round(HORIZON_PRESETS[key].days, 4)
        };
      }),
      uncertainty: normalizeUncertainty({}),
      assumptions: snapshot.assumptions
    };
  }

  function listPriceView(result) {
    var models = result.models.map(function (row) {
      return Object.assign({}, row, {
        effectiveCost: row.cost, cost: row.aa_list_cost_per_task, frontier_probability: null
      });
    });
    function price(row) { return row.cost; }
    var frontier = paretoMark(models, price);
    // List prices are independent of free tiers and unpublished allowances.
    var uncertainty = analyzeUncertainty(models.map(function (row) {
      return { model_id: row.model_id, intelligence: row.intelligence, cost_raw: row.cost };
    }), result.uncertainty.assumptions);
    uncertainty.method = 'Monte Carlo parametric sensitivity: Normal AA Index, log-normal AA list price';
    models.forEach(function (row) {
      row.frontier_probability = uncertainty.probabilities[row.model_id];
    });
    return {
      listPrice: true, models: models, frontier: frontier, uncertainty: uncertainty,
      summary: {
        cheapest: frontier[0], sweet_spot: chooseSweetSpot(frontier, price),
        quality_pick: frontier[frontier.length - 1]
      }
    };
  }

  root.ParetoCore = {
    scopeUsage: scopeUsage,
    listPriceView: listPriceView,
    accessibleRank: accessibleRank,
    WEEKS_PER_MONTH: WEEKS_PER_MONTH,
    DAYS_PER_MONTH: DAYS_PER_MONTH,
    HORIZON_PRESETS: HORIZON_PRESETS,
    DEFAULT_UNCERTAINTY: DEFAULT_UNCERTAINTY,
    parseHorizon: parseHorizon,
    normalizeSubscriptions: normalizeSubscriptions,
    rankModels: rankModels,
    planUsage: planUsage,
    routeTask: routeTask,
    subscriptionCatalog: subscriptionCatalog
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
