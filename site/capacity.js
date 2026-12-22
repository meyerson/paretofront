/*
 * PFCapacity(snapshot, options, settings) -> {models, notes}
 *
 * Pool-capacity table for a downstream solver, built on ParetoCore rows
 * (load site/core.js first). `options` is the ParetoCore.rankModels shape
 * (subscriptions, horizon, reserve_fraction, ...). `settings` may carry
 * {counts, floors, units, budget, hours, usage, freeUnits}; usage is a
 * usage_state v1 object. hours is the deadline duration used for window/reset
 * accounting; fee amortization follows options.horizon (core costing).
 *
 * Each model row is exactly {id, name, pool, score, cost, burn, capacity}:
 *   score    AA Intelligence Index
 *   cost     amortized dollars per AA unit (fee * AA cost / allowance)
 *   burn     pool units per AA unit (AA cost / allowance)
 *   capacity shared pool units available by the deadline (same per pool)
 * Pool units are horizon-allowance fractions for metered plans (Go monthly
 * allowances normalized per model, OpenAI weekly-override dollars), and AA
 * units for actual $0 free subscriptions when settings.freeUnits is
 * supplied (burn is 1 there and cost is $0). In listPreview mode all
 * models use AA prices and unpriced plans have unknown capacity.
 *
 * Unknown allowances are excluded by default (never inferred from fees).
 * Provider window percentages/resets win over local maps; with no reset
 * readings the per-pool note labels the scenario (core pro-rata refresh).
 * floors may be a number, per-tier number array (min applies), per-model/
 * pool map, or entry array; below-floor models are excluded.
 */
(function (root) {
  'use strict';

  var DAY_MS = 86400000;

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

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function parseTimeMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
      if (!isFinite(value)) return null;
      return Math.abs(value) < 1e11 ? value * 1000 : value;
    }
    if (typeof value !== 'string') return null;
    var parsed = Date.parse(value);
    if (isFinite(parsed)) return parsed;
    if (/^-?[0-9]+(\.[0-9]+)?$/.test(value.trim())) {
      var number = Number(value);
      return Math.abs(number) < 1e11 ? number * 1000 : number;
    }
    return null;
  }

  function firstTimeMs() {
    for (var i = 0; i < arguments.length; i++) {
      var moment = parseTimeMs(arguments[i]);
      if (moment !== null) return moment;
    }
    return null;
  }

  function positiveFraction(value, fallback) {
    if (value === null || value === undefined) return fallback;
    var number = Number(value);
    return isFinite(number) && number > 0 ? number : fallback;
  }

  function PFCapacity(snapshot, options, settings) {
    if (!isObject(snapshot)) fail('snapshot must be an object');
    options = options === undefined || options === null ? {} : options;
    settings = settings === undefined || settings === null ? {} : settings;
    if (!isObject(options)) fail('options must be an object');
    if (!isObject(settings)) fail('settings must be an object');

    var Core = root.ParetoCore;
    if (!Core || typeof Core.planUsage !== 'function') {
      fail('PFCapacity requires ParetoCore: load site/core.js before site/capacity.js');
    }

    // ---- settings ------------------------------------------------------
    var hours = null;
    if (settings.hours !== undefined && settings.hours !== null) {
      hours = finiteNumber(settings.hours, 'settings.hours');
      if (!(hours > 0)) fail('settings.hours must be > 0');
    }
    var freeUnits = null;
    if (settings.freeUnits !== undefined && settings.freeUnits !== null) {
      freeUnits = finiteNumber(settings.freeUnits, 'settings.freeUnits');
      if (freeUnits < 0) fail('settings.freeUnits must be >= 0');
    }
    if (typeof settings.counts === 'number') {
      var countsNumber = finiteNumber(settings.counts, 'settings.counts');
      if (countsNumber < 0) fail('settings.counts must be >= 0');
    }
    if (typeof settings.units === 'number') {
      var unitsNumber = finiteNumber(settings.units, 'settings.units');
      if (!(unitsNumber > 0)) fail('settings.units must be > 0');
    }
    if (settings.budget !== undefined && settings.budget !== null) {
      var budgetValue = settings.budget;
      if (isObject(budgetValue)) {
        var budgetKeys = ['usd', 'amount', 'dollars'];
        budgetValue = null;
        for (var bi = 0; bi < budgetKeys.length; bi++) {
          if (settings.budget[budgetKeys[bi]] !== undefined) {
            budgetValue = settings.budget[budgetKeys[bi]];
            break;
          }
        }
        if (budgetValue === null) fail('settings.budget must be a finite number >= 0');
      }
      var budgetNumber = finiteNumber(budgetValue, 'settings.budget');
      if (budgetNumber < 0) fail('settings.budget must be >= 0');
    }
    var usage = {};
    if (settings.usage !== undefined && settings.usage !== null) usage = settings.usage;
    else if (settings.usage_state !== undefined && settings.usage_state !== null) usage = settings.usage_state;
    else if (options.usage_state !== undefined && options.usage_state !== null) usage = options.usage_state;
    if (!isObject(usage)) fail('settings.usage must be a usage_state v1 object');

    var reserve = 0;
    if (options.reserve_fraction !== undefined && options.reserve_fraction !== null) {
      reserve = finiteNumber(options.reserve_fraction, 'reserve_fraction');
      if (reserve < 0 || reserve >= 1) fail('reserve_fraction must be >= 0 and < 1');
    }

    // ---- core rows (exact measured models; deterministic planUsage) ----
    var coreOptions = {};
    Object.keys(options).forEach(function (key) { coreOptions[key] = options[key]; });
    coreOptions.usage_state = usage;
    coreOptions.planned_tasks = [];
    var planned = Core.planUsage(snapshot, coreOptions);
    var subscriptions = Core.normalizeSubscriptions(snapshot, options.subscriptions);
    var horizon = Core.parseHorizon(options.horizon);
    var horizonDays = horizon.days;
    var deadlineDays = settings.currentOnly ? 0 : (hours !== null ? hours / 24 : horizonDays);
    var legacyWindowKey = (horizon.key === '5h' || horizon.key === 'week' || horizon.key === 'month')
      ? horizon.key
      : 'week';

    var assumptions = snapshot.assumptions || {};
    var goFractions = {
      '5h': positiveFraction(assumptions.go_five_hour_cap_fraction, 0.2),
      week: positiveFraction(assumptions.go_weekly_cap_fraction, 0.5),
      month: positiveFraction(assumptions.go_monthly_cap_fraction, 1.0)
    };
    var windowDefs = [
      { key: '5h', days: 5 / 24 },
      { key: 'week', days: 7 },
      { key: 'month', days: Core.DAYS_PER_MONTH }
    ];
    var goBindFactor = Infinity;
    windowDefs.forEach(function (win) {
      var scaled = goFractions[win.key] * Math.max(1, horizonDays / win.days);
      if (scaled < goBindFactor) goBindFactor = scaled;
    });

    var snapshotById = {};
    (snapshot.models || []).forEach(function (model) {
      if (model && model.model_id) snapshotById[model.model_id] = model;
    });

    var pools = subscriptions.map(function (sub) {
      return { sub: sub, key: sub.key, rows: [] };
    });
    var poolByKey = {};
    pools.forEach(function (pool) { poolByKey[pool.key] = pool; });
    (planned.models || []).forEach(function (row) {
      var pool = poolByKey[row.subscription_key];
      if (!pool) fail('PFCapacity: core row has unknown pool ' + row.subscription_key);
      pool.rows.push(row);
    });

    // ---- marked exhausted (usage_state v1) -----------------------------
    var marked = {};
    function markIds(list) {
      if (!Array.isArray(list)) return;
      list.forEach(function (modelId) { marked[String(modelId)] = true; });
    }
    markIds(usage.exhausted_model_ids);
    if (isObject(usage.subscriptions)) {
      Object.keys(usage.subscriptions).forEach(function (key) {
        var entry = usage.subscriptions[key];
        if (entry && Array.isArray(entry.exhausted_models)) markIds(entry.exhausted_models);
      });
    }

    // ---- floors ---------------------------------------------------------
    var modelIds = {};
    var poolKeys = {};
    var providerIds = {};
    pools.forEach(function (pool) {
      poolKeys[pool.key] = true;
      poolKeys[pool.sub.provider + '/' + pool.sub.plan] = true;
      providerIds[pool.sub.provider] = true;
      pool.rows.forEach(function (row) { modelIds[row.model_id] = true; });
    });
    var globalFloor = 0;
    var floorMap = {};
    function floorValue(value, name) {
      var number = finiteNumber(value, name);
      if (number < 0) fail(name + ' must be >= 0');
      return number;
    }
    function storeFloor(key, value, name) {
      floorMap[String(key)] = floorValue(value, name);
    }
    if (settings.floors !== undefined && settings.floors !== null) {
      if (typeof settings.floors === 'number') {
        globalFloor = floorValue(settings.floors, 'settings.floors');
      } else if (Array.isArray(settings.floors)) {
        var numericFloors = [];
        settings.floors.forEach(function (item, index) {
          if (typeof item === 'number') {
            numericFloors.push(floorValue(item, 'settings.floors[' + index + ']'));
            return;
          }
          if (!isObject(item)) fail('settings.floors[' + index + '] must be a number or an object');
          var floorKey = item.model_id !== undefined ? item.model_id
            : item.id !== undefined ? item.id
            : item.pool !== undefined ? item.pool
            : item.provider !== undefined ? item.provider
            : item.key;
          if (floorKey === undefined || floorKey === null || floorKey === '') {
            fail('settings.floors[' + index + '] needs model_id, id, pool, or provider');
          }
          var floorAmount;
          ['score', 'floor', 'intelligence', 'min_score', 'min', 'value'].forEach(function (field) {
            if (floorAmount === undefined && item[field] !== undefined && item[field] !== null) {
              floorAmount = item[field];
            }
          });
          if (floorAmount === undefined) fail('settings.floors[' + index + '] needs a numeric floor');
          storeFloor(floorKey, floorAmount, 'settings.floors[' + index + ']');
        });
        if (numericFloors.length && settings.floors.length === numericFloors.length) {
          globalFloor = Math.min.apply(null, numericFloors);
        }
      } else if (isObject(settings.floors)) {
        var floorEntries = Object.keys(settings.floors).map(function (key) {
          return {
            key: key,
            value: floorValue(settings.floors[key], 'settings.floors.' + key)
          };
        });
        var anyMatched = floorEntries.some(function (entry) {
          return modelIds[entry.key] || poolKeys[entry.key] || providerIds[entry.key];
        });
        if (anyMatched) {
          floorEntries.forEach(function (entry) {
            if (modelIds[entry.key] || poolKeys[entry.key] || providerIds[entry.key]) {
              floorMap[entry.key] = entry.value;
            }
          });
        } else if (floorEntries.length) {
          globalFloor = Math.min.apply(null, floorEntries.map(function (entry) { return entry.value; }));
        }
      } else {
        fail('settings.floors must be a number, an object, or an array');
      }
    }
    function floorFor(row) {
      if (floorMap[row.model_id] !== undefined) return floorMap[row.model_id];
      var slashKey = row.provider + '/' + row.plan;
      if (floorMap[row.subscription_key] !== undefined) return floorMap[row.subscription_key];
      if (floorMap[slashKey] !== undefined) return floorMap[slashKey];
      if (floorMap[row.provider] !== undefined) return floorMap[row.provider];
      return globalFloor;
    }

    // ---- shared helpers -------------------------------------------------
    var notes = [];
    var seenNotes = {};
    function note(text) {
      if (!seenNotes[text]) {
        seenNotes[text] = true;
        notes.push(text);
      }
    }
    var floorExcludedCount = 0;

    if (reserve > 0) note('A reserve is held back from available quota.');

    function poolLabel(pool) {
      return pool.sub.plan_name || pool.sub.provider_name || pool.key;
    }

    function subEntryFor(sub) {
      if (!isObject(usage.subscriptions)) return null;
      var slashKey = sub.provider + '/' + sub.plan;
      if (usage.subscriptions[slashKey] !== undefined) return usage.subscriptions[slashKey];
      if (usage.subscriptions[sub.key] !== undefined) return usage.subscriptions[sub.key];
      return null;
    }
    function providerWindow(subEntry, windowKey) {
      if (!subEntry || !isObject(subEntry.windows)) return null;
      var entry = subEntry.windows[windowKey];
      return isObject(entry) ? entry : null;
    }
    function windowPct(entry) {
      if (!entry || entry.used_pct === undefined || entry.used_pct === null) return null;
      var pct = finiteNumber(entry.used_pct, 'usage_state used_pct');
      if (pct < 0 || pct > 100) fail('usage_state used_pct must be between 0 and 100');
      return pct;
    }
    function windowResetMs(entry) {
      if (!entry) return null;
      if (entry.resets_at !== undefined) return parseTimeMs(entry.resets_at);
      return parseTimeMs(entry.resetsAt);
    }
    function resetCount(resetMs, deadlineMs, windowDays) {
      if (resetMs === null || deadlineMs === null) return null;
      if (resetMs > deadlineMs) return 0;
      return 1 + Math.floor((deadlineMs - resetMs) / (windowDays * DAY_MS));
    }
    function poolStartMs(subEntry) {
      var until = null;
      if (isObject(usage.windows)) {
        until = firstTimeMs(
          usage.windows.week && usage.windows.week.until,
          usage.windows.month && usage.windows.month.until,
          usage.windows['5h'] && usage.windows['5h'].until
        );
      }
      return firstTimeMs(
        options.as_of,
        settings.as_of,
        subEntry && subEntry.observed_at,
        until
      );
    }
    function localWindowMap(windowKey) {
      if (!isObject(usage.windows)) return null;
      var entry = usage.windows[windowKey];
      if (!isObject(entry) || !isObject(entry.used_allowance_usd)) return null;
      return entry.used_allowance_usd;
    }
    function sumUsed(map, pool, monthlyById) {
      var found = false;
      var fraction = 0;
      var dollars = 0;
      if (!isObject(map)) return { found: false, fraction: 0, dollars: 0 };
      pool.rows.forEach(function (row) {
        if (Object.prototype.hasOwnProperty.call(map, row.model_id)) {
          found = true;
          var amount = finiteNumber(map[row.model_id], 'usage amount for ' + row.model_id);
          dollars += amount;
          if (monthlyById && monthlyById[row.model_id] > 0) fraction += amount / monthlyById[row.model_id];
        }
      });
      return { found: found, fraction: fraction, dollars: dollars };
    }

    var models = [];

    function emitRows(pool, capacity, burnFor, costFor) {
      var markedIds = [];
      pool.rows.forEach(function (row) {
        if (marked[row.model_id]) {
          markedIds.push(row.model_id);
          return;
        }
        if (row.intelligence < floorFor(row)) {
          floorExcludedCount += 1;
          return;
        }
        models.push({
          id: row.model_id,
          name: row.name,
          pool: pool.key,
          score: round(row.intelligence, 2),
          cost: round(settings.listPreview === true ? row.aa_list_cost_per_task : costFor(row), 8),
          burn: round(burnFor(row), 10),
          capacity: round(capacity, 8)
        });
      });
      if (markedIds.length) {
        note(poolLabel(pool) + ': exhausted models were left out.');
      }
    }

    // ---- pools ----------------------------------------------------------
    pools.forEach(function (pool) {
      var sub = pool.sub;
      var feeHorizon = sub.monthly_usd * horizonDays / Core.DAYS_PER_MONTH;
      var subEntry = subEntryFor(sub);
      var startMs = poolStartMs(subEntry);
      var deadlineMs = startMs !== null ? startMs + deadlineDays * DAY_MS : null;

      if (sub.provider === 'opencode-go') {
        var monthlyById = {};
        pool.rows.forEach(function (row) {
          var snap = snapshotById[row.model_id];
          var monthly = snap && isObject(snap.monthly_allowances)
            ? snap.monthly_allowances[sub.allowance_key]
            : row.monthly_allowance_usd;
          monthly = Number(monthly);
          if (!isFinite(monthly) || !(monthly > 0)) {
            fail('PFCapacity: missing monthly allowance for ' + row.model_id + ' on plan ' + sub.plan);
          }
          monthlyById[row.model_id] = monthly;
        });

        var staleAny = false;
        var legacyUsed = false;
        var allProvider = true;
        var allResetsKnown = true;
        var minTotal = Infinity;
        windowDefs.forEach(function (win) {
          var frac = goFractions[win.key];
          var entry = providerWindow(subEntry, win.key);
          var pct = windowPct(entry);
          var resetMs = windowResetMs(entry);
          var stale = resetMs !== null && startMs !== null && resetMs <= startMs;
          if (stale && pct !== null) staleAny = true;
          var usedFrac;
          var source;
          if (!stale && pct !== null) {
            usedFrac = frac * pct / 100;
            source = 'provider';
          } else {
            var local = sumUsed(localWindowMap(win.key), pool, monthlyById);
            if (local.found) {
              usedFrac = local.fraction;
              source = 'local';
            } else if (win.key === legacyWindowKey) {
              var legacy = sumUsed(usage.used_allowance_usd, pool, monthlyById);
              if (legacy.found) {
                usedFrac = legacy.fraction;
                source = 'legacy';
                legacyUsed = true;
              } else {
                usedFrac = 0;
                source = 'none';
              }
            } else {
              usedFrac = 0;
              source = 'none';
            }
          }
          if (source !== 'provider') allProvider = false;
          var knownResetMs = (!stale && resetMs !== null && startMs !== null && deadlineMs !== null)
            ? resetMs
            : null;
          var count = resetCount(knownResetMs, deadlineMs, win.days);
          var total;
          if (source === 'provider' && pct === 100 && count === null) {
            total = 0;
          } else if (count !== null) {
            total = Math.max(0, frac - usedFrac) + count * frac;
          } else {
            allResetsKnown = false;
            total = Math.max(0, frac * Math.max(1, deadlineDays / win.days) - usedFrac);
          }
          if (total < minTotal) minTotal = total;
        });

        var capacity = Math.max(0, minTotal / goBindFactor - reserve);
        if (capacity <= 1e-12) {
          note(poolLabel(pool) + ': no quota remains before the deadline.');
          return;
        }
        if (allProvider && allResetsKnown) {
          note(poolLabel(pool) + ': provider quota and reset times are included.');
        } else {
          note(poolLabel(pool) + ': quota is estimated because reset information is incomplete.');
        }
        if (legacyUsed) note(poolLabel(pool) + ': using your recorded usage for this window.');
        if (staleAny) note(poolLabel(pool) + ': an outdated provider reading was ignored.');
        emitRows(
          pool,
          capacity,
          function (row) { return row.aa_list_cost_per_task / row.allowance_usd; },
          function (row) { return feeHorizon * row.aa_list_cost_per_task / row.allowance_usd; }
        );
        return;
      }

      if (sub.provider === 'openai' && sub.weekly_allowance_usd !== null && sub.weekly_allowance_usd !== undefined) {
        var weeklyCap = sub.weekly_allowance_usd;
        var allowanceHorizon = weeklyCap * horizonDays / 7;
        if (!(allowanceHorizon > 0)) fail('PFCapacity: weekly allowance must be > 0 for ' + pool.key);
        var weekEntry = providerWindow(subEntry, 'week');
        var weekPct = windowPct(weekEntry);
        var weekResetMs = windowResetMs(weekEntry);
        var weekStale = weekResetMs !== null && startMs !== null && weekResetMs <= startMs;
        var usedDollars;
        var weekSource;
        if (!weekStale && weekPct !== null) {
          usedDollars = weeklyCap * weekPct / 100;
          weekSource = 'provider';
        } else {
          var weekLocal = sumUsed(localWindowMap('week'), pool, null);
          var weekLegacy = legacyWindowKey === 'week'
            ? sumUsed(usage.used_allowance_usd, pool, null)
            : { found: false, dollars: 0 };
          if (weekLocal.found) {
            usedDollars = weekLocal.dollars;
            weekSource = 'local';
          } else if (weekLegacy.found) {
            usedDollars = weekLegacy.dollars;
            weekSource = 'legacy';
          } else {
            usedDollars = 0;
            weekSource = 'none';
          }
        }
        var knownWeekReset = (!weekStale && weekResetMs !== null && startMs !== null && deadlineMs !== null)
          ? weekResetMs
          : null;
        var weekCount = resetCount(knownWeekReset, deadlineMs, 7);
        var totalDollars;
        if (weekSource === 'provider' && weekPct === 100 && weekCount === null) {
          totalDollars = 0;
        } else if (weekCount !== null) {
          totalDollars = Math.max(0, weeklyCap - usedDollars) + weekCount * weeklyCap;
        } else {
          totalDollars = Math.max(0, weeklyCap * Math.max(1, deadlineDays / 7) - usedDollars);
        }
        var fiveEntry = providerWindow(subEntry, '5h');
        var fivePct = windowPct(fiveEntry);
        var fiveResetMs = windowResetMs(fiveEntry);
        var fiveStale = fiveResetMs !== null && startMs !== null && fiveResetMs <= startMs;
        if (!fiveStale && fivePct !== null && fivePct >= 100) {
          var fiveKnownReset = (fiveResetMs !== null && startMs !== null && deadlineMs !== null)
            ? fiveResetMs
            : null;
          var fiveCount = resetCount(fiveKnownReset, deadlineMs, 5 / 24);
          if (fiveCount === null || fiveCount === 0) totalDollars = 0;
        }
        var openaiCapacity = Math.max(0, totalDollars / allowanceHorizon - reserve);
        if (openaiCapacity <= 1e-12) {
          note(poolLabel(pool) + ': no quota remains before the deadline.');
          return;
        }
        note(poolLabel(pool) + ': using your weekly allowance override.');
        if (weekSource === 'provider' && weekCount !== null) {
          note(poolLabel(pool) + ': provider quota and reset times are included.');
        } else {
          note(poolLabel(pool) + ': quota is estimated because reset information is incomplete.');
        }
        if (weekSource === 'legacy') note(poolLabel(pool) + ': using your recorded usage for this window.');
        if (weekStale && weekPct !== null) note(poolLabel(pool) + ': an outdated provider reading was ignored.');
        emitRows(
          pool,
          openaiCapacity,
          function (row) { return row.aa_list_cost_per_task / allowanceHorizon; },
          function (row) { return feeHorizon * row.aa_list_cost_per_task / allowanceHorizon; }
        );
        return;
      }

      if (pool.rows.length && pool.rows.every(function (row) {
        return row.allowance_usd === null || row.allowance_usd === undefined;
      })) {
        var isActualFree = sub.monthly_usd === 0;
        if (!isActualFree && settings.listPreview !== true) {
          note(poolLabel(pool) + ': left out because its dollar allowance is unknown. ' +
            'Add a weekly allowance under Subscriptions.');
          return;
        }
        if (isActualFree && freeUnits === null && settings.listPreview !== true) {
          note(poolLabel(pool) + ': left out because its free quota is unknown. ' +
            'Add assumed free units if you have a credible figure.');
          return;
        }
        if (isActualFree && freeUnits === 0) {
          note(poolLabel(pool) + ': left out because no free units were assumed.');
          return;
        }
        // Even a conditional preview must respect reported exhaustion.
        var providerBlocked = ['5h', 'week', 'month'].some(function (winKey) {
          var entry = providerWindow(subEntry, winKey);
          var pct = windowPct(entry);
          if (pct === null || pct < 100 * (1 - reserve)) return false;
          var resetMs = windowResetMs(entry);
          if (resetMs !== null && startMs !== null && resetMs <= startMs) return false;
          return resetMs === null || deadlineMs === null || resetMs > deadlineMs;
        });
        if (providerBlocked) {
          note(poolLabel(pool) + ': provider quota is exhausted with no reset before the deadline.');
          return;
        }
        if (!isActualFree || freeUnits === null) {
          note(poolLabel(pool) + ': AA list-price preview only; available capacity is unknown.');
          emitRows(pool, null, function () { return 0; });
          return;
        }
        note(poolLabel(pool) + ': using your assumed free-unit quota; actual limits are unknown.');
        emitRows(
          pool,
          freeUnits,
          function () { return 1; },
          function (row) { return feeHorizon * row.aa_list_cost_per_task / freeUnits; }
        );
        return;
      }

      fail('PFCapacity: no pricing logic for provider ' + sub.provider);
    });

    if (Array.isArray(planned.usage_warnings) && planned.usage_warnings.length) {
      note('Some usage is unknown; remaining quota is estimated.');
    }
    if (floorExcludedCount > 0) {
      note('Models below your quality floors were left out.');
    }
    if (planned.skipped && planned.skipped.length) {
      note('Models without measured allowance data were left out.');
    }

    models.sort(function (a, b) {
      var byPool = a.pool.localeCompare(b.pool);
      if (byPool !== 0) return byPool;
      if (a.cost !== b.cost) return a.cost - b.cost;
      if (a.score !== b.score) return b.score - a.score;
      return a.id.localeCompare(b.id);
    });

    return { models: models, notes: notes };
  }

  root.PFCapacity = PFCapacity;
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = PFCapacity;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
