/*
 * ParetoFront allocator (browser global: window.PFAllocate).
 *
 * PFAllocate(models, settings) -> nondominated plans, sorted by cost.
 *
 * Inputs
 *   models: [{ id, name, pool, score, cost, burn, capacity }]
 *     - score:    AA intelligence score of the model.
 *     - cost:     amortized dollars per AA unit.
 *     - burn:     pool units consumed per AA unit.
 *     - capacity: pool units available, SHARED by every model in the same
 *                 pool. The effective pool capacity is the minimum capacity
 *                 stated for that pool (missing capacity means unbounded).
 *     Models with a non-finite score/cost or negative cost/burn are skipped.
 *   settings: { counts, floors, units, budget, hours }
 *     - counts[t]: wanted pieces in tier t (tiers are [easy, medium, hard]
 *                  for the usual 3-tier input; any tier count works).
 *     - floors[t]: minimum model score allowed to serve tier t.
 *     - units[t]:  AA units per piece in tier t (default 1). One assigned
 *                  piece costs units[t]*cost dollars, burns
 *                  units[t]*burn pool units, and contributes the model's
 *                  score once to quality.
 *     - budget:    optional hard cap on total plan cost (default: none).
 *     - hours:     accepted for caller compatibility and ignored here; the
 *                  caller folds any horizon into cost/burn/capacity first.
 *
 * Output: an array of plans sorted by ascending cost, starting with the
 * zero-cost plan (the empty { cost: 0, covered: 0, quality: 0, rows: [] }
 * plan when nothing can be covered for free, otherwise the best zero-cost
 * coverage):
 *   { cost, covered, quality,
 *     rows: [{ id, name, pool, counts: [per-tier], cost, burn, capacity }] }
 * covered = total assigned pieces; quality = sum of the assigned models'
 * scores (one score per piece); a row's cost/burn are its per-tier sums;
 * capacity is the shared pool capacity. A plan is kept only if,
 * at its cost, it is lexicographically best on (covered, quality, then
 * per-tier coverage hard-first) among plans seen so far at lower-or-equal
 * cost ("maximize covered, then quality, under each cost threshold") and it
 * strictly improves that best-so-far. Plans may be partial: any subset of
 * pieces may be left uncovered, subject to floors, shared pool capacities
 * and the budget.
 *
 * Method / approximation (bounded, deterministic, no dependencies):
 *   Grouped integer assignment is a multiple-knapsack problem (NP-hard in
 *   general), so this is a bounded heuristic, not an exact solver. Pieces
 *   are processed hard-tier first. A beam search (skip-or-assign per piece,
 *   width adapted to a fixed expansion budget, candidates per piece pruned
 *   to per-pool nondominated models plus cheapest/best-quality/lowest-burn
 *   representatives per pool) is combined with several greedy constructions
 *   (cheapest, best-quality, lowest-burn, quality-per-cost/burn and balanced
 *   trade-offs, in hard-first and most-constrained-first orders). All
 *   retained beam states, per-depth representatives and greedy prefixes are
 *   collected as candidate plans and reduced to the frontier above. For
 *   very large piece counts (> 180) the beam is skipped and only the greedy
 *   constructions are used. Runtime is bounded and fast for the intended
 *   size (up to ~20 pieces/tier, ~35 models) in a browser.
 */
(function (root) {
  'use strict';

  var EPS = 1e-9;
  var BEAM_TARGET_EXPANSIONS = 90000;
  var BEAM_MAX_WIDTH = 192;
  var BEAM_MIN_WIDTH = 24;
  var BEAM_MAX_PIECES = 180;
  var CANDIDATE_CAP_SMALL = 20;
  var CANDIDATE_CAP_MEDIUM = 14;
  var CANDIDATE_CAP_LARGE = 10;

  function fail(message) {
    throw new TypeError('PFAllocate: ' + message);
  }

  function cleanNumber(value) {
    if (!isFinite(value)) return value;
    var rounded = Math.round(value * 1e9) / 1e9;
    return rounded === 0 ? 0 : rounded;
  }

  function epsFor(value) {
    return EPS * Math.max(1, Math.abs(value));
  }

  function compareText(a, b) {
    var left = String(a);
    var right = String(b);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  // Positive when `a` covers more of the harder tiers than `b`.
  function tierLexDiff(a, b, tierCount) {
    for (var tier = tierCount - 1; tier >= 0; tier--) {
      var diff = a[tier] - b[tier];
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function normalizeSettings(settingsInput) {
    var countsInput = Array.isArray(settingsInput.counts) ? settingsInput.counts : [];
    var floorsInput = Array.isArray(settingsInput.floors) ? settingsInput.floors : [];
    var unitsInput = Array.isArray(settingsInput.units) ? settingsInput.units : [];
    var tierCount = countsInput.length || floorsInput.length || unitsInput.length || 3;
    var counts = [];
    var floors = [];
    var units = [];
    for (var tier = 0; tier < tierCount; tier++) {
      var rawCount = Number(countsInput[tier]);
      counts.push(isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0);
      var rawFloor = Number(floorsInput[tier]);
      floors.push(floorsInput[tier] === undefined || floorsInput[tier] === null || !isFinite(rawFloor) ? 0 : rawFloor);
      if (unitsInput[tier] === undefined || unitsInput[tier] === null) {
        units.push(1);
      } else {
        var rawUnit = Number(unitsInput[tier]);
        units.push(isFinite(rawUnit) ? Math.max(0, rawUnit) : 1);
      }
    }

    var rawBudget = settingsInput.budget;
    if (rawBudget === undefined || rawBudget === null) rawBudget = settingsInput.maxCost;
    if (rawBudget === undefined || rawBudget === null) rawBudget = settingsInput.max_cost;
    if (rawBudget === undefined || rawBudget === null) rawBudget = settingsInput.costCap;
    var budget = Infinity;
    if (Array.isArray(rawBudget)) {
      var best = -Infinity;
      rawBudget.forEach(function (value) {
        var parsed = Number(value);
        if (isFinite(parsed) && parsed > best) best = parsed;
      });
      budget = best === -Infinity ? Infinity : Math.max(0, best);
    } else if (rawBudget !== undefined && rawBudget !== null) {
      var parsedBudget = Number(rawBudget);
      if (isFinite(parsedBudget)) budget = Math.max(0, parsedBudget);
    }

    return { counts: counts, floors: floors, units: units, tierCount: tierCount, budget: budget };
  }

  function normalizeModels(modelsInput) {
    var models = [];
    var poolCaps = [];
    var poolIndexByKey = Object.create(null);

    modelsInput.forEach(function (item, index) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      var scoreRaw = item.score !== undefined && item.score !== null ? item.score : item.intelligence;
      var score = Number(scoreRaw);
      var cost = Number(item.cost);
      var burn = item.burn === undefined || item.burn === null ? 0 : Number(item.burn);
      if (!isFinite(score) || !isFinite(cost) || cost < 0 || !isFinite(burn) || burn < 0) return;

      var id = item.id !== undefined && item.id !== null ? String(item.id) : String(index);
      var name = item.name !== undefined && item.name !== null ? String(item.name) : id;
      var hasPool = item.pool !== undefined && item.pool !== null && String(item.pool) !== '';
      var poolOut = hasPool ? String(item.pool) : id;
      var poolKey = hasPool ? 'pool:' + String(item.pool) : 'own:' + index;
      var poolIdx = poolIndexByKey[poolKey];
      if (poolIdx === undefined) {
        poolIdx = poolCaps.length;
        poolIndexByKey[poolKey] = poolIdx;
        poolCaps.push(Infinity);
      }

      var capacity = Infinity;
      if (item.capacity !== undefined && item.capacity !== null) {
        var parsedCapacity = Number(item.capacity);
        capacity = isFinite(parsedCapacity) ? Math.max(0, parsedCapacity) : Infinity;
      }
      if (capacity < poolCaps[poolIdx]) poolCaps[poolIdx] = capacity;

      models.push({
        id: id,
        name: name,
        pool: poolOut,
        poolIdx: poolIdx,
        score: score,
        cost: cost,
        burn: burn,
        capacity: capacity
      });
    });

    return { models: models, poolCaps: poolCaps, poolCount: poolCaps.length };
  }

  function PFAllocate(modelsInput, settingsInput) {
    if (!Array.isArray(modelsInput)) fail('models must be an array');
    if (settingsInput === undefined || settingsInput === null) settingsInput = {};
    if (typeof settingsInput !== 'object' || Array.isArray(settingsInput)) {
      fail('settings must be an object');
    }

    var settings = normalizeSettings(settingsInput);
    var tierCount = settings.tierCount;
    var counts = settings.counts;
    var floors = settings.floors;
    var units = settings.units;
    var budget = settings.budget;

    var normalized = normalizeModels(modelsInput);
    var models = normalized.models;
    var poolCaps = normalized.poolCaps;
    var poolCount = normalized.poolCount;

    var totalPieces = 0;
    counts.forEach(function (count) { totalPieces += count; });

    // Canonical piece order: hardest tier first (and within a tier, pieces
    // are identical). This makes "skip" fall on easier pieces first, which
    // is the hard-first tie-break the beam/greedy searches inherit.
    var pieces = [];
    for (var tier = tierCount - 1; tier >= 0; tier--) {
      for (var copy = 0; copy < counts[tier]; copy++) {
        pieces.push({ tier: tier, idx: pieces.length, units: units[tier] });
      }
    }
    var graph = settingsInput.graph;
    if (graph) {
      pieces = graph.map(function (node, index) {
        return { tier: node.tier, idx: index, units: units[node.tier], parents: node.parents };
      });
    }
    var pieceCount = pieces.length;

    function makeEmptyCounts() {
      var values = [];
      for (var i = 0; i < tierCount; i++) values.push(0);
      return values;
    }

    function buildInternal(choices, signature) {
      var tierCov = makeEmptyCounts();
      var countsByModel = new Array(models.length);
      var pieceIdx;
      var modelIdx;
      for (pieceIdx = 0; pieceIdx < pieceCount; pieceIdx++) {
        modelIdx = choices[pieceIdx];
        if (modelIdx === undefined || modelIdx === null || modelIdx < 0) continue;
        var tierOfPiece = pieces[pieceIdx].tier;
        tierCov[tierOfPiece]++;
        if (!countsByModel[modelIdx]) countsByModel[modelIdx] = makeEmptyCounts();
        countsByModel[modelIdx][tierOfPiece]++;
      }

      var rows = [];
      var totalCost = 0;
      var totalQuality = 0;
      var totalBurn = 0;
      var covered = 0;
      tierCov.forEach(function (value) { covered += value; });

      for (modelIdx = 0; modelIdx < models.length; modelIdx++) {
        var rowCounts = countsByModel[modelIdx];
        if (!rowCounts) continue;
        var model = models[modelIdx];
        var rowCost = 0;
        var rowBurn = 0;
        for (var t = 0; t < tierCount; t++) {
          if (!rowCounts[t]) continue;
          rowCost += rowCounts[t] * units[t] * model.cost;
          rowBurn += rowCounts[t] * units[t] * model.burn;
          totalQuality += rowCounts[t] * model.score;
        }
        totalCost += rowCost;
        totalBurn += rowBurn;
        rows.push({
          id: model.id,
          name: model.name,
          pool: model.pool,
          counts: rowCounts.slice(),
          cost: cleanNumber(rowCost),
          burn: cleanNumber(rowBurn),
          capacity: poolCaps[model.poolIdx]
        });
      }

      return {
        plan: {
          cost: cleanNumber(totalCost),
          covered: covered,
          quality: cleanNumber(totalQuality),
          ...(graph ? { assignments: choices.map(function (choice) {
            return choice < 0 ? null : models[choice].id;
          }) } : {}),
          rows: rows
        },
        cost: totalCost,
        covered: covered,
        quality: totalQuality,
        tierCov: tierCov,
        totalBurn: totalBurn,
        signature: signature
      };
    }

    function zeroChoices() {
      var choices = [];
      for (var i = 0; i < pieceCount; i++) choices.push(-1);
      return choices;
    }

    if (pieceCount === 0 || models.length === 0) {
      return [buildInternal(zeroChoices(), '').plan];
    }

    // ---- Eligibility and per-tier candidate pruning ---------------------
    var eligibleByTier = [];
    var candidateByTier = [];
    var tierCostScale = [];
    var tierQualityScale = [];

    for (var candidateTier = 0; candidateTier < tierCount; candidateTier++) {
      var eligible = [];
      var floor = floors[candidateTier];
      models.forEach(function (model, modelIdx) {
        if (model.score + epsFor(floor) >= floor) eligible.push(modelIdx);
      });
      eligibleByTier.push(eligible);

      var maxCost = 0;
      var maxScore = 0;
      eligible.forEach(function (modelIdx) {
        if (models[modelIdx].cost > maxCost) maxCost = models[modelIdx].cost;
        if (models[modelIdx].score > maxScore) maxScore = models[modelIdx].score;
      });
      tierCostScale.push(maxCost > 0 ? maxCost : 1);
      tierQualityScale.push(maxScore > 0 ? maxScore : 1);

      candidateByTier.push(pruneTierCandidates(eligible, pieceCount));
    }

    function pruneTierCandidates(eligible, totalPiecesHere) {
      if (!eligible.length) return [];

      // Group by pool; within a pool a model dominated on
      // (cost, burn, score) by a pool-mate can never be the better piece
      // assignment. Across pools nothing is pruned on burn grounds, since
      // each pool's capacity is a separate budget.
      var poolLists = [];
      for (var p = 0; p < poolCount; p++) poolLists.push([]);
      eligible.forEach(function (modelIdx) {
        poolLists[models[modelIdx].poolIdx].push(modelIdx);
      });

      var nondominatedLists = poolLists.map(function (list) {
        var kept = [];
        list.forEach(function (modelIdxB, positionB) {
          var modelB = models[modelIdxB];
          var dominated = false;
          list.forEach(function (modelIdxA, positionA) {
            if (dominated || positionA === positionB) return;
            var modelA = models[modelIdxA];
            var costLe = modelA.cost <= modelB.cost + epsFor(modelB.cost);
            var burnLe = modelA.burn <= modelB.burn + epsFor(modelB.burn);
            var scoreGe = modelA.score >= modelB.score - epsFor(modelB.score);
            if (!costLe || !burnLe || !scoreGe) return;
            var strict = modelA.cost < modelB.cost - epsFor(modelB.cost) ||
              modelA.burn < modelB.burn - epsFor(modelB.burn) ||
              modelA.score > modelB.score + epsFor(modelB.score);
            if (strict || positionA < positionB) dominated = true;
          });
          if (!dominated) kept.push(modelIdxB);
        });
        kept.sort(function (a, b) {
          var modelA = models[a];
          var modelB = models[b];
          if (modelA.cost !== modelB.cost) return modelA.cost - modelB.cost;
          if (modelA.score !== modelB.score) return modelB.score - modelA.score;
          if (modelA.burn !== modelB.burn) return modelA.burn - modelB.burn;
          return compareText(modelA.id, modelB.id) || compareText(modelA.name, modelB.name);
        });
        return kept;
      });

      var cap = totalPiecesHere <= 12 ? CANDIDATE_CAP_SMALL :
        (totalPiecesHere <= 30 ? CANDIDATE_CAP_MEDIUM : CANDIDATE_CAP_LARGE);
      var selected = [];
      var selectedMark = Object.create(null);
      function addCandidate(modelIdx) {
        if (modelIdx === undefined || selectedMark[modelIdx]) return;
        if (selected.length >= cap) return;
        selectedMark[modelIdx] = 1;
        selected.push(modelIdx);
      }

      // Phase 1: cheapest model of every pool (coverage when a pool runs dry).
      nondominatedLists.forEach(function (list) {
        if (list.length) addCandidate(list[0]);
      });
      // Phase 2: best-quality model of every pool.
      nondominatedLists.forEach(function (list) {
        var bestIdx = null;
        list.forEach(function (modelIdx) {
          if (bestIdx === null ||
              models[modelIdx].score > models[bestIdx].score ||
              (models[modelIdx].score === models[bestIdx].score &&
               models[modelIdx].cost < models[bestIdx].cost)) {
            bestIdx = modelIdx;
          }
        });
        if (bestIdx !== null) addCandidate(bestIdx);
      });
      // Phase 3: lowest-burn model of every pool.
      nondominatedLists.forEach(function (list) {
        var bestIdx = null;
        list.forEach(function (modelIdx) {
          if (bestIdx === null ||
              models[modelIdx].burn < models[bestIdx].burn ||
              (models[modelIdx].burn === models[bestIdx].burn &&
               models[modelIdx].cost < models[bestIdx].cost)) {
            bestIdx = modelIdx;
          }
        });
        if (bestIdx !== null) addCandidate(bestIdx);
      });
      // Phase 4: round-robin by ascending cost within each pool.
      var maxRank = 0;
      nondominatedLists.forEach(function (list) {
        if (list.length > maxRank) maxRank = list.length;
      });
      for (var rank = 0; rank < maxRank; rank++) {
        for (var poolIdxRound = 0; poolIdxRound < nondominatedLists.length; poolIdxRound++) {
          var poolList = nondominatedLists[poolIdxRound];
          if (rank < poolList.length) addCandidate(poolList[rank]);
          if (selected.length >= cap) break;
        }
        if (selected.length >= cap) break;
      }

      selected.sort(function (a, b) {
        var modelA = models[a];
        var modelB = models[b];
        if (modelA.cost !== modelB.cost) return modelA.cost - modelB.cost;
        if (modelA.score !== modelB.score) return modelB.score - modelA.score;
        if (modelA.burn !== modelB.burn) return modelA.burn - modelB.burn;
        if (modelA.poolIdx !== modelB.poolIdx) return modelA.poolIdx - modelB.poolIdx;
        return compareText(modelA.id, modelB.id) || compareText(modelA.name, modelB.name);
      });
      return selected;
    }

    function fitsBudget(currentCost, addedCost) {
      if (!isFinite(budget)) return true;
      return currentCost + addedCost <= budget + epsFor(budget);
    }

    function fitsPool(poolUsed, poolIdx, addedBurn) {
      var cap = poolCaps[poolIdx];
      if (!isFinite(cap)) return true;
      return poolUsed[poolIdx] + addedBurn <= cap + epsFor(cap);
    }

    function poolPressure(poolUsed) {
      var pressure = 0;
      for (var p = 0; p < poolCount; p++) {
        var cap = poolCaps[p];
        if (isFinite(cap) && cap > 0) pressure += poolUsed[p] / cap;
        else if (cap === 0 && poolUsed[p] > 0) pressure += 1e9;
      }
      return pressure;
    }

    // ---- Candidate collection -------------------------------------------
    var candidateEntries = [];
    var candidateSeen = Object.create(null);

    function addCandidateChoices(choices) {
      var copy = choices.slice();
      // Greedy sweeps can visit a child first. Remove the entire blocked
      // subtree before computing coverage, quality, cost or quota burn.
      if (graph) pieces.forEach(function (piece) {
        if (piece.parents.some(function (parent) { return copy[parent] < 0; })) copy[piece.idx] = -1;
      });
      var signature = copy.join(',');
      if (candidateSeen[signature]) return;
      candidateSeen[signature] = 1;
      candidateEntries.push({ choices: copy, signature: signature });
    }

    // ---- Beam search ------------------------------------------------------
    var nextStateSeq = 1;

    function makeState(cost, quality, covered, tierCov, poolUsed, parent, choice, depth) {
      return {
        seq: nextStateSeq++,
        cost: cost,
        quality: quality,
        covered: covered,
        tierCov: tierCov,
        poolUsed: poolUsed,
        parent: parent,
        choice: choice,
        depth: depth,
        pressure: poolPressure(poolUsed)
      };
    }

    function choicesFromState(state) {
      var choices = zeroChoices();
      var node = state;
      while (node && node.parent) {
        choices[node.depth - 1] = node.choice;
        node = node.parent;
      }
      return choices;
    }

    function stateByQuality(a, b) {
      if (a.quality !== b.quality) return b.quality - a.quality;
      if (a.cost !== b.cost) return a.cost - b.cost;
      var tierDiff = tierLexDiff(b.tierCov, a.tierCov, tierCount);
      if (tierDiff !== 0) return tierDiff;
      return a.pressure - b.pressure;
    }

    function stateByCost(a, b) {
      if (a.cost !== b.cost) return a.cost - b.cost;
      if (a.quality !== b.quality) return b.quality - a.quality;
      var tierDiff = tierLexDiff(b.tierCov, a.tierCov, tierCount);
      if (tierDiff !== 0) return tierDiff;
      return a.pressure - b.pressure;
    }

    function stateByHardFirst(a, b) {
      var tierDiff = tierLexDiff(b.tierCov, a.tierCov, tierCount);
      if (tierDiff !== 0) return tierDiff;
      if (a.pressure !== b.pressure) return a.pressure - b.pressure;
      if (a.quality !== b.quality) return b.quality - a.quality;
      return a.cost - b.cost;
    }

    function statePreference(a, b) {
      if (a.covered !== b.covered) return b.covered - a.covered;
      if (a.quality !== b.quality) return b.quality - a.quality;
      var tierDiff = tierLexDiff(b.tierCov, a.tierCov, tierCount);
      if (tierDiff !== 0) return tierDiff;
      if (a.cost !== b.cost) return a.cost - b.cost;
      return a.pressure - b.pressure;
    }

    function collectRepresentatives(states) {
      var buckets = Object.create(null);
      states.forEach(function (state) {
        var key = String(state.covered);
        if (!buckets[key]) buckets[key] = [];
        buckets[key].push(state);
      });
      var comparators = [stateByQuality, stateByCost, stateByHardFirst];
      Object.keys(buckets).forEach(function (key) {
        var bucket = buckets[key];
        var pickedMark = Object.create(null);
        comparators.forEach(function (compare) {
          var best = bucket[0];
          for (var i = 1; i < bucket.length; i++) {
            if (compare(bucket[i], best) < 0) best = bucket[i];
          }
          if (best && !pickedMark[best.seq]) {
            pickedMark[best.seq] = 1;
            addCandidateChoices(choicesFromState(best));
          }
        });
      });
    }

    function pruneBeam(states, width) {
      if (states.length <= width) return states;

      var ordered = states.slice().sort(statePreference);

      // States with equal tier coverage, cost and quality are near-
      // duplicates for every remaining piece; the preference order keeps
      // the lowest-pool-pressure representative first.
      var deduped = [];
      var seenKeys = Object.create(null);
      ordered.forEach(function (state) {
        var key = state.tierCov.join(',') + '|' +
          Math.round(state.cost * 1e6) + '|' +
          Math.round(state.quality * 1e6);
        if (seenKeys[key]) return;
        seenKeys[key] = 1;
        deduped.push(state);
      });
      if (deduped.length <= width) return deduped;

      // Retain diversity: round-robin across covered-count buckets (most
      // covered first), and within a bucket interleave the preference order
      // (quality-led, inherited from `deduped`), cheapest-first and
      // hard-first/lowest-pool-pressure orderings.
      var buckets = Object.create(null);
      deduped.forEach(function (state) {
        var key = String(state.covered);
        if (!buckets[key]) buckets[key] = [];
        buckets[key].push(state);
      });
      var bucketKeys = Object.keys(buckets).map(function (key) {
        return Number(key);
      }).sort(function (a, b) { return b - a; });

      var bucketOrders = Object.create(null);
      bucketKeys.forEach(function (coveredValue) {
        var bucket = buckets[String(coveredValue)];
        var lists = [
          bucket,
          bucket.slice().sort(stateByCost),
          bucket.slice().sort(stateByHardFirst)
        ];
        var order = [];
        var seenStates = Object.create(null);
        var progressed = true;
        var round = 0;
        while (progressed) {
          progressed = false;
          lists.forEach(function (list) {
            var candidate = list[round];
            if (candidate && !seenStates[candidate.seq]) {
              seenStates[candidate.seq] = 1;
              order.push(candidate);
              progressed = true;
            }
          });
          round++;
        }
        bucketOrders[String(coveredValue)] = order;
      });

      var pointers = Object.create(null);
      bucketKeys.forEach(function (coveredValue) { pointers[String(coveredValue)] = 0; });
      var selected = [];
      var progressedSelection = true;
      while (selected.length < width && progressedSelection) {
        progressedSelection = false;
        for (var k = 0; k < bucketKeys.length; k++) {
          var bucketKey = String(bucketKeys[k]);
          var bucketOrder = bucketOrders[bucketKey];
          var pointer = pointers[bucketKey];
          if (pointer < bucketOrder.length) {
            selected.push(bucketOrder[pointer]);
            pointers[bucketKey] = pointer + 1;
            progressedSelection = true;
            if (selected.length >= width) break;
          }
        }
      }
      return selected;
    }

    function runBeamSearch() {
      var weightedBranch = 0;
      pieces.forEach(function (piece) {
        weightedBranch += candidateByTier[piece.tier].length;
      });
      var averageBranch = pieceCount > 0 ? weightedBranch / pieceCount : 0;
      var denominator = Math.max(1, pieceCount * (averageBranch + 1) * (1 + 0.1 * poolCount));
      var width = Math.floor(BEAM_TARGET_EXPANSIONS / denominator);
      if (width < BEAM_MIN_WIDTH) width = BEAM_MIN_WIDTH;
      if (width > BEAM_MAX_WIDTH) width = BEAM_MAX_WIDTH;

      var rootTierCov = makeEmptyCounts();
      var rootPoolUsed = [];
      for (var p = 0; p < poolCount; p++) rootPoolUsed.push(0);
      var root = makeState(0, 0, 0, rootTierCov, rootPoolUsed, null, -1, 0);
      var beam = [root];
      addCandidateChoices(choicesFromState(root));

      for (var depth = 0; depth < pieceCount; depth++) {
        var piece = pieces[depth];
        var pieceUnits = piece.units;
        var candidates = candidateByTier[piece.tier];
        var expanded = [];

        beam.forEach(function (state) {
          // Skip this piece (partial plans are first-class candidates).
          expanded.push(makeState(
            state.cost, state.quality, state.covered,
            state.tierCov, state.poolUsed, state, -1, depth + 1
          ));

          if (graph && piece.parents.length) {
            var prior = choicesFromState(state);
            if (piece.parents.some(function (parent) { return prior[parent] < 0; })) return;
          }
          candidates.forEach(function (modelIdx) {
            var model = models[modelIdx];
            var addedCost = model.cost * pieceUnits;
            var addedBurn = model.burn * pieceUnits;
            if (!fitsBudget(state.cost, addedCost)) return;
            if (!fitsPool(state.poolUsed, model.poolIdx, addedBurn)) return;

            var nextPoolUsed = state.poolUsed.slice();
            nextPoolUsed[model.poolIdx] += addedBurn;
            var nextTierCov = state.tierCov.slice();
            nextTierCov[piece.tier]++;
            expanded.push(makeState(
              state.cost + addedCost,
              state.quality + model.score,
              state.covered + 1,
              nextTierCov, nextPoolUsed, state, modelIdx, depth + 1
            ));
          });
        });

        collectRepresentatives(expanded);
        beam = pruneBeam(expanded, width);
        beam.forEach(function (state) {
          addCandidateChoices(choicesFromState(state));
        });
        if (!beam.length) break;
      }
    }

    // ---- Greedy constructions --------------------------------------------
    var greedyRules = [
      { kind: 'cheap' },
      { kind: 'quality' },
      { kind: 'burn' },
      { kind: 'qPerCost' },
      { kind: 'qPerBurn' },
      { kind: 'balanced', alpha: 0.25 },
      { kind: 'balanced', alpha: 0.5 },
      { kind: 'balanced', alpha: 0.75 }
    ];

    function greedyMetricValue(rule, metric, costScale, qualityScale) {
      if (rule.kind === 'cheap') return metric.pcost;
      if (rule.kind === 'quality') return -metric.pqual;
      if (rule.kind === 'burn') return metric.pburn;
      if (rule.kind === 'qPerCost') return -(metric.pqual / (metric.pcost + 1e-12));
      if (rule.kind === 'qPerBurn') return -(metric.pqual / (metric.pburn + 1e-12));
      return rule.alpha * (metric.pcost / costScale) -
        (1 - rule.alpha) * (metric.pqual / qualityScale) +
        0.02 * metric.pressureAfter;
    }

    function greedyIsBetter(rule, candidate, incumbent, costScale, qualityScale) {
      var candidateValue = greedyMetricValue(rule, candidate, costScale, qualityScale);
      var incumbentValue = greedyMetricValue(rule, incumbent, costScale, qualityScale);
      if (candidateValue !== incumbentValue) return candidateValue < incumbentValue;
      if (candidate.pcost !== incumbent.pcost) return candidate.pcost < incumbent.pcost;
      if (candidate.pqual !== incumbent.pqual) return candidate.pqual > incumbent.pqual;
      if (candidate.pburn !== incumbent.pburn) return candidate.pburn < incumbent.pburn;
      return candidate.modelIdx < incumbent.modelIdx;
    }

    function runGreedy(order, rule) {
      var choices = zeroChoices();
      var poolUsed = [];
      for (var p = 0; p < poolCount; p++) poolUsed.push(0);
      var spentCost = 0;

      order.forEach(function (piece) {
        var best = null;
        eligibleByTier[piece.tier].forEach(function (modelIdx) {
          var model = models[modelIdx];
          var pcost = model.cost * piece.units;
          var pburn = model.burn * piece.units;
          if (!fitsBudget(spentCost, pcost)) return;
          if (!fitsPool(poolUsed, model.poolIdx, pburn)) return;
          var poolCap = poolCaps[model.poolIdx];
          var metric = {
            modelIdx: modelIdx,
            pcost: pcost,
            pburn: pburn,
            pqual: model.score,
            pressureAfter: isFinite(poolCap) && poolCap > 0
              ? (poolUsed[model.poolIdx] + pburn) / poolCap
              : 0
          };
          if (!best || greedyIsBetter(
            rule, metric, best, tierCostScale[piece.tier], tierQualityScale[piece.tier]
          )) {
            best = metric;
          }
        });

        if (best) {
          choices[piece.idx] = best.modelIdx;
          poolUsed[models[best.modelIdx].poolIdx] += best.pburn;
          spentCost += best.pcost;
        }
        // Every prefix is a valid partial plan candidate.
        addCandidateChoices(choices);
      });
    }

    function sequencesEqual(a, b) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) {
        if (a[i].idx !== b[i].idx) return false;
      }
      return true;
    }

    function runGreedySweeps() {
      var hardFirstOrder = pieces.slice();
      var constrainedOrder = pieces.slice().sort(function (a, b) {
        var eligibleDiff = eligibleByTier[a.tier].length - eligibleByTier[b.tier].length;
        if (eligibleDiff !== 0) return eligibleDiff;
        if (a.tier !== b.tier) return b.tier - a.tier;
        return a.idx - b.idx;
      });
      var orders = sequencesEqual(hardFirstOrder, constrainedOrder)
        ? [hardFirstOrder]
        : [hardFirstOrder, constrainedOrder];
      orders.forEach(function (order) {
        greedyRules.forEach(function (rule) {
          runGreedy(order, rule);
        });
      });
    }

    addCandidateChoices(zeroChoices());
    if (pieceCount <= BEAM_MAX_PIECES) runBeamSearch();
    runGreedySweeps();

    // ---- Frontier reduction ------------------------------------------------
    var internals = candidateEntries.map(function (entry) {
      return buildInternal(entry.choices, entry.signature);
    });

    internals.sort(function (a, b) {
      var costEps = EPS * Math.max(1, Math.abs(a.cost), Math.abs(b.cost));
      var costDiff = a.cost - b.cost;
      if (Math.abs(costDiff) > costEps) return costDiff;
      if (a.covered !== b.covered) return b.covered - a.covered;
      var qualityEps = EPS * Math.max(1, Math.abs(a.quality), Math.abs(b.quality));
      var qualityDiff = a.quality - b.quality;
      if (Math.abs(qualityDiff) > qualityEps) return -qualityDiff;
      var tierDiff = tierLexDiff(a.tierCov, b.tierCov, tierCount);
      if (tierDiff !== 0) return -tierDiff;
      var burnEps = EPS * Math.max(1, Math.abs(a.totalBurn), Math.abs(b.totalBurn));
      var burnDiff = a.totalBurn - b.totalBurn;
      if (Math.abs(burnDiff) > burnEps) return burnDiff;
      return compareText(a.signature, b.signature);
    });

    var emitted = [];
    var bestCovered = -1;
    var bestQuality = -Infinity;
    var scanIndex = 0;
    while (scanIndex < internals.length) {
      var groupCost = internals[scanIndex].cost;
      var groupEps = epsFor(groupCost);
      var groupEnd = scanIndex + 1;
      while (groupEnd < internals.length &&
             internals[groupEnd].cost - groupCost <= groupEps) {
        groupEnd++;
      }
      // First entry in the cost group is its lexicographic best
      // (covered, then quality, then hard-first tiers, then lowest burn).
      var best = internals[scanIndex];
      var improves = best.covered > bestCovered ||
        (best.covered === bestCovered && best.quality > bestQuality + epsFor(bestQuality));
      if (improves) {
        emitted.push(best.plan);
        bestCovered = best.covered;
        bestQuality = best.quality;
      }
      scanIndex = groupEnd;
    }

    if (!emitted.length) {
      return [buildInternal(zeroChoices(), '').plan];
    }
    // The zero-cost group is scanned first, so emitted[0] is the zero plan:
    // empty when nothing is free, otherwise the best free coverage.
    return emitted;
  }

  root.PFAllocate = function (models, settings) {
    if (!Array.isArray(models) || !models.some(function (m) { return m && m.unknown; })) {
      return PFAllocate(models, settings);
    }
    // Conditional capacity may fill gaps, never displace a known full plan.
    var known = models.filter(function (m) { return !m.unknown; });
    var priced = PFAllocate(known, settings);
    var covered = priced[priced.length - 1].covered;
    var byId = new Map(models.map(function (m) { return [m.id, m]; }));
    var fallback = PFAllocate(models, settings).filter(function (plan) {
      return plan.covered > covered;
    });
    fallback.forEach(function (plan) {
      plan.rows.forEach(function (row) {
        if (byId.get(row.id).unpriced) row.cost = plan.cost = null;
      });
    });
    return priced.concat(fallback);
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
