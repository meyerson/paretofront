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

  var HORIZON_PRESETS = {
    '5h': { key: '5h', label: '5 hours', days: 5 / 24 },
    week: { key: 'week', label: 'Week', days: 7 },
    month: { key: 'month', label: 'Month', days: DAYS_PER_MONTH },
    quarter: { key: 'quarter', label: 'Quarter', days: DAYS_PER_MONTH * 3 },
    year: { key: 'year', label: 'Year', days: DAYS_PER_MONTH * 12 }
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
    if (Math.abs(days - DAYS_PER_MONTH * 3) < 1e-6) return 'quarter';
    if (Math.abs(days - DAYS_PER_MONTH * 12) < 1e-6) return 'year';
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
      fail("Unknown horizon '" + input + "'. Use 5h, week, month, quarter, year, or {\"days\": N}.");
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
        if (weeklyOverride <= 0) fail('weekly_allowance_usd must be greater than 0 when provided');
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
      var models = snapshot.models.filter(function (model) { return model.provider === subscription.provider; });
      models.forEach(function (model) {
        var fee = horizonFee(subscription.monthly_usd, horizon.days);
        var allowanceUsd;
        var bindingCap;
        var allowanceSource;
        var extra = {};
        if (subscription.provider === 'opencode-go') {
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
            allowanceUsd = fee;
            bindingCap = 'assumed_1:1';
            allowanceSource = 'assumed: weekly allowance = weekly fee (OpenAI does not publish Pro dollar allowance)';
          }
        } else {
          fail('No pricing logic for provider ' + subscription.provider);
        }
        if (!(allowanceUsd > 0)) fail('computed allowance must be > 0 for ' + model.model_id);
        var costRaw = fee * model.aa_cost_per_task / allowanceUsd;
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
      cost: round(row._publicCost !== undefined ? row._publicCost : row.cost_raw, 4),
      intelligence: round(row.intelligence, 2)
    };
  }

  function rankModels(snapshot, options) {
    options = options || {};
    var built = buildRawRows(snapshot, options);
    var frontierRaw = paretoMark(built.rows, function (row) { return row.cost_raw; });
    var sorted = built.rows.slice().sort(function (a, b) {
      return a.cost_raw - b.cost_raw || b.intelligence - a.intelligence || a.name.localeCompare(b.name);
    });
    var models = sorted.map(function (row) {
      var pub = publicRow(row);
      row._publicCost = pub.cost;
      return pub;
    });
    var frontier = frontierRaw.map(function (row) {
      return publicRow(row);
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
      assumptions: snapshot.assumptions,
      skipped: built.skipped
    };
  }

  function planUsage(snapshot, options) {
    options = options || {};
    var built = buildRawRows(snapshot, options);
    var usageState = options.usage_state || {};
    if (typeof usageState !== 'object' || Array.isArray(usageState)) fail('usage_state must be an object');
    var usedMap = usageState.used_allowance_usd || {};
    if (typeof usedMap !== 'object' || Array.isArray(usedMap)) fail('usage_state.used_allowance_usd must be an object keyed by model_id');

    var knownIds = {};
    built.rows.forEach(function (row) { knownIds[row.model_id] = row; });
    Object.keys(usedMap).forEach(function (modelId) {
      if (!knownIds[modelId]) fail("usage_state.used_allowance_usd has unknown model_id '" + modelId + "'");
      var amount = finiteNumber(usedMap[modelId], 'usage_state.used_allowance_usd.' + modelId);
      if (amount < 0) fail('usage_state amount must be >= 0 for ' + modelId);
    });

    built.rows.forEach(function (row) {
      var spent = Number(usedMap[row.model_id] || 0);
      row.spent_allowance_usd = spent;
      row.remaining_allowance_usd = Math.max(0, row.allowance_usd - spent);
      row.exhausted = row.remaining_allowance_usd <= 1e-9;
      row.remaining_cost_raw = row.exhausted
        ? null
        : row.subscription_fee_usd * row.aa_list_cost_per_task / row.remaining_allowance_usd;
    });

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
      if (row.remaining_allowance_usd + 1e-9 >= needed) {
        consumed = needed;
        row.remaining_allowance_usd -= needed;
      } else {
        ok = false;
        shortfall = needed - row.remaining_allowance_usd;
      }
      row.exhausted = row.remaining_allowance_usd <= 1e-9;
      row.remaining_cost_raw = row.exhausted
        ? null
        : row.subscription_fee_usd * row.aa_list_cost_per_task / row.remaining_allowance_usd;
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
      pub.remaining_equivalent_tasks = Math.floor((row.remaining_allowance_usd + 1e-9) / row.aa_list_cost_per_task);
      pub.remaining_cost_per_task = row.remaining_cost_raw === null ? null : round(row.remaining_cost_raw, 4);
      pub.exhausted = row.exhausted;
      return pub;
    });
    var frontier = remainingFrontier.map(function (row) {
      var pub = publicRow(row);
      pub.used_allowance_usd = round(row.spent_allowance_usd, 4);
      pub.remaining_allowance_usd = round(row.remaining_allowance_usd, 4);
      pub.remaining_equivalent_tasks = Math.floor((row.remaining_allowance_usd + 1e-9) / row.aa_list_cost_per_task);
      pub.remaining_cost_per_task = row.remaining_cost_raw === null ? null : round(row.remaining_cost_raw, 4);
      pub.exhausted = row.exhausted;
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
      usage_state: { used_allowance_usd: usedMap },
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
      assumptions: snapshot.assumptions
    };
  }

  root.ParetoCore = {
    WEEKS_PER_MONTH: WEEKS_PER_MONTH,
    DAYS_PER_MONTH: DAYS_PER_MONTH,
    HORIZON_PRESETS: HORIZON_PRESETS,
    parseHorizon: parseHorizon,
    normalizeSubscriptions: normalizeSubscriptions,
    rankModels: rankModels,
    planUsage: planUsage,
    subscriptionCatalog: subscriptionCatalog
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
