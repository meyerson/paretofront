// ParetoFront Cloudflare Worker.
// Bundled by scripts/build_worker.py with __SNAPSHOT__, EMBEDDED and
// site/core.js (globalThis.ParetoCore) placed before this file.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, mcp-protocol-version, mcp-session-id",
};

function isCorsPath(pathname) {
  return pathname.startsWith("/api/") || pathname === "/mcp";
}

function withCors(response, url) {
  if (!url || !isCorsPath(url.pathname)) return response;
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function textResponse(text, status = 200, extraHeaders = {}) {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function assetResponse(body, contentType, cacheControl) {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function parseJsonBody(request) {
  const text = await request.text();
  if (!text || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error("Invalid JSON: " + error.message);
  }
}

function subscriptionSchema() {
  return {
    type: "array",
    description:
      "Subscription bundle; omit for defaults (OpenCode Go $10 + Codex Pro $200).",
    items: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["opencode-go", "opencode", "openai"] },
        plan: { type: "string" },
        monthly_usd: { type: "number" },
        weekly_allowance_usd: { type: ["number", "null"] },
      },
      required: ["provider"],
    },
  };
}

const allocationSubscriptions = subscriptionSchema();
allocationSubscriptions.description = "Selected subscriptions. Supply each provider and plan explicitly; use subscription_catalog for IDs.";
allocationSubscriptions.minItems = 1;
allocationSubscriptions.items.required = ["provider", "plan"];
allocationSubscriptions.items.additionalProperties = false;
allocationSubscriptions.items.properties.plan.minLength = 1;

function validateAllocationSubscriptions(subscriptions) {
  if (!Array.isArray(subscriptions) || !subscriptions.length) {
    throw new Error("allocate_workload requires a non-empty subscriptions array of {provider, plan}.");
  }
  const fields = allocationSubscriptions.items.properties;
  for (const sub of subscriptions) {
    if (!isPlainObject(sub) || !fields.provider.enum.includes(sub.provider) ||
        typeof sub.plan !== "string" || !sub.plan.trim() ||
        Object.keys(sub).some(key => !Object.hasOwn(fields, key)) ||
        (sub.monthly_usd !== undefined && !Number.isFinite(sub.monthly_usd)) ||
        (sub.weekly_allowance_usd != null && !Number.isFinite(sub.weekly_allowance_usd))) {
      throw new Error("Invalid subscription: specify provider and plan, with optional monthly_usd and weekly_allowance_usd.");
    }
  }
}

function uncertaintySchema() {
  return {
    type: "object",
    description:
      "Optional Monte Carlo uncertainty settings (modeled sensitivity, not AA confidence intervals); omitted fields use core defaults.",
    properties: {
      sigma_intelligence: {
        type: "number",
        minimum: 0,
        description: "Normal noise sigma on AA Intelligence Index points (default 1.5)",
      },
      sigma_log_cost: {
        type: "number",
        minimum: 0,
        description: "Log-normal noise sigma on effective cost (default 0.30)",
      },
      sigma_log_assumed_allowance: {
        type: "number",
        minimum: 0,
        description: "Extra log-normal noise sigma for assumed_1:1 OpenAI plans (default 0.50)",
      },
      draws: {
        type: "integer",
        minimum: 200,
        maximum: 5000,
        description: "Monte Carlo draws (default 2000)",
      },
      band: {
        type: "number",
        exclusiveMinimum: 0,
        exclusiveMaximum: 1,
        description: "Central quantile band width (default 0.90)",
      },
      seed: {
        type: "integer",
        minimum: 0,
        maximum: 4294967295,
        description: "PRNG seed (default 20261217)",
      },
    },
    additionalProperties: false,
  };
}

function horizonSchema() {
  return {
    description: "5h | day | week | month | {days: N}",
    oneOf: [
      { type: "string" },
      {
        type: "object",
        properties: { days: { type: "number" } },
        required: ["days"],
      },
    ],
  };
}

const ALLOCATE_FIELDS = new Set([
  "counts", "units", "floors", "budget", "previewQuality", "hours", "freeUnits",
  "subscriptions", "horizon", "usage_state", "tokens",
]);
const ALLOCATE_DEFAULTS = {
  counts: [10, 0, 2],
  units: [1, 1, 1],
  floors: [32, 38, 43],
  budget: 1,
  hours: 8,
  freeUnits: null,
};
const ALLOCATE_EPS = 1e-9;
const PROVIDER_PARAM_KEYS = {
  "opencode-go": "go",
  opencode: "opencode",
  openai: "codex",
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function allocateTierArray(value, name, valid, expected) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error(name + " must be an array of 3 numbers");
  }
  return value.map(function (item, index) {
    if (typeof item !== "number" || !Number.isFinite(item) || !valid(item)) {
      throw new Error(name + "[" + index + "] must be " + expected);
    }
    return item;
  });
}

function allocateNumber(value, name, valid, expected) {
  if (typeof value !== "number" || !Number.isFinite(value) || !valid(value)) {
    throw new Error(name + " must be " + expected);
  }
  return value;
}

function validateAllocateRequest(input, snapshot, Core) {
  if (!isPlainObject(input)) {
    throw new Error("Request body must be a JSON object");
  }
  Object.keys(input).forEach(function (key) {
    if (!ALLOCATE_FIELDS.has(key)) {
      throw new Error("Unexpected field '" + key + "'");
    }
  });
  const counts = input.counts === undefined
    ? ALLOCATE_DEFAULTS.counts.slice()
    : allocateTierArray(
      input.counts, "counts",
      function (n) { return Number.isInteger(n) && n >= 0 && n <= 20; },
      "an integer between 0 and 20"
    );
  const units = input.units === undefined
    ? ALLOCATE_DEFAULTS.units.slice()
    : allocateTierArray(
      input.units, "units",
      function (n) { return n > 0; },
      "a finite number > 0"
    );
  const floors = input.floors === undefined
    ? ALLOCATE_DEFAULTS.floors.slice()
    : allocateTierArray(
      input.floors, "floors",
      function (n) { return n >= 0; },
      "a finite number >= 0"
    );
  const budgetProvided = input.budget !== undefined;
  const budget = !budgetProvided
    ? ALLOCATE_DEFAULTS.budget
    : allocateNumber(input.budget, "budget", function (n) { return n >= 0; }, "a finite number >= 0");
  if (budgetProvided && input.previewQuality !== undefined) {
    throw new Error("previewQuality is only valid when budget is omitted and cannot be combined with an explicit budget");
  }
  const previewQuality = input.previewQuality === undefined
    ? 0
    : allocateNumber(
      input.previewQuality, "previewQuality",
      function (n) { return n >= 0 && n <= 100; },
      "a finite number between 0 and 100"
    );
  const hours = input.hours === undefined
    ? (input.horizon === undefined ? ALLOCATE_DEFAULTS.hours : Core.parseHorizon(input.horizon).days * 24)
    : allocateNumber(input.hours, "hours", function (n) { return n > 0; }, "a finite number > 0");
  let freeUnits = null;
  if (input.freeUnits !== undefined && input.freeUnits !== null) {
    freeUnits = allocateNumber(
      input.freeUnits, "freeUnits",
      function (n) { return n >= 0; }, "null or a finite number >= 0"
    );
  }
  const options = {};
  if (input.subscriptions !== undefined) options.subscriptions = input.subscriptions;
  if (input.horizon !== undefined) options.horizon = input.horizon;
  const normalizedSubscriptions = Core.normalizeSubscriptions(snapshot, options.subscriptions);
  const horizon = Core.parseHorizon(options.horizon);
  let usage = null;
  if (input.usage_state !== undefined && input.usage_state !== null) {
    if (!isPlainObject(input.usage_state)) {
      throw new Error("usage_state must be an object");
    }
    usage = input.usage_state;
  }
  return {
    counts, units, floors, budget, budgetProvided, previewQuality,
    hours, freeUnits, usage, options, normalizedSubscriptions, horizon,
  };
}

function allocateScenarioUrl(snapshot, subscriptions, horizon, publicSettings) {
  const providers =
    snapshot.catalog && Array.isArray(snapshot.catalog.providers)
      ? snapshot.catalog.providers
      : [];
  const active = {};
  subscriptions.forEach(function (sub) {
    active[sub.provider] = sub.plan;
  });
  const parts = [];
  providers.forEach(function (provider) {
    if (!provider || typeof provider.id !== "string") return;
    const key = PROVIDER_PARAM_KEYS[provider.id] || provider.id;
    const value = active[provider.id] || "off";
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(value));
  });
  const horizonKey = horizon && horizon.key ? String(horizon.key) : "week";
  parts.push("horizon=" + encodeURIComponent(horizonKey));
  const openai = subscriptions.find(function (sub) {
    return sub.provider === "openai";
  });
  if (openai && typeof openai.weekly_allowance_usd === "number" &&
      openai.weekly_allowance_usd > 0) {
    parts.push("codex_weekly=" + encodeURIComponent(String(openai.weekly_allowance_usd)));
  }
  return "https://paretofront.net/?" + parts.join("&") +
    "#workload=" + encodeURIComponent(JSON.stringify(publicSettings));
}

function prepareGraph(nodes) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 60) {
    throw new Error("nodes must contain 1–60 steps");
  }
  const counts = [0, 0, 0];
  const pending = nodes.map((node, id) => {
    if (!isPlainObject(node) || Object.keys(node).some(key => !["tier", "depends_on"].includes(key)) ||
        ![0, 1, 2].includes(node.tier)) throw new Error(`Invalid node ${id}: provide only tier and depends_on`);
    const parents = node.depends_on;
    if (!Array.isArray(parents) || parents.length >= nodes.length ||
        parents.some(parent => !Number.isInteger(parent) || parent < 0 || parent >= nodes.length || parent === id) ||
        new Set(parents).size !== parents.length) throw new Error(`Invalid depends_on at node ${id}: use unique indices of other nodes or []`);
    if (++counts[node.tier] > 20) throw new Error(`At most 20 nodes allowed in tier ${node.tier}`);
    return {id, tier: node.tier, depends_on: parents};
  });
  const graph = [], waves = [], position = new Map();
  while (graph.length < nodes.length) {
    const ready = pending.filter(node => !position.has(node.id) &&
      node.depends_on.every(parent => position.has(parent)));
    if (!ready.length) throw new Error("Dependency cycle in nodes");
    waves.push(ready.map(node => node.id));
    // Match the aggregate allocator's hard-first order within each wave.
    ready.sort((a, b) => b.tier - a.tier);
    for (const node of ready) {
      position.set(node.id, graph.length);
      graph.push({...node, parents: node.depends_on.map(parent => position.get(parent))});
    }
  }
  return {counts, graph, waves};
}

function assignedGraph(work, plan, settings, options) {
  const nodes = [];
  work.graph.forEach(({id, tier, depends_on}, index) => {
    const model_id = plan.assignments[index];
    const blocked = depends_on.some(parent => !nodes[parent].model_id);
    nodes[id] = {id, tier, depends_on, model_id,
      status: model_id ? "planned" : blocked ? "blocked" : "unassigned"};
  });
  const waves = work.waves.map(wave => wave.filter(id => nodes[id].model_id)).filter(wave => wave.length);
  // A plan can fit by the deadline only because a window will reset.
  // Reserve the shared pool across siblings before releasing the first wave.
  const current = globalThis.PFCapacity(__SNAPSHOT__, options, {...settings, currentOnly: true});
  const models = new Map(current.models.map(model => [model.id, model]));
  const spent = new Map();
  const ready_now = [], deferred = [];
  for (const node of work.graph) {
    if (node.parents.length || !nodes[node.id].model_id) continue;
    const model = models.get(nodes[node.id].model_id);
    const burn = model && (spent.get(model.pool) || 0) + model.burn * settings.units[node.tier];
    if (!model || (model.capacity !== null && burn > model.capacity + ALLOCATE_EPS)) {
      deferred.push(node.id);
    } else {
      spent.set(model.pool, burn);
      ready_now.push(node.id);
    }
  }
  return {nodes, waves, ready_now, deferred};
}

function allocateWorkload(input) {
  const Core = ParetoCore;
  let work;
  if (input && input.nodes !== undefined) {
    if (input.counts !== undefined) throw new Error("Provide nodes or counts, not both");
    const {nodes, ...settings} = input;
    work = prepareGraph(nodes);
    input = {...settings, counts: work.counts};
  }
  const validated = validateAllocateRequest(input, __SNAPSHOT__, Core);
  const preview = !validated.budgetProvided;
  const publicSettings = {
    counts: validated.counts,
    units: validated.units,
    floors: validated.floors,
    budget: validated.budget,
    hours: validated.hours,
    freeUnits: validated.freeUnits,
  };
  if (preview) publicSettings.previewQuality = validated.previewQuality;
  if (input.tokens !== undefined) publicSettings.tokens = input.tokens;
  const settings = Object.assign({}, publicSettings, { usage: validated.usage });
  settings.preview = preview;
  const capacity = globalThis.PFCapacity(__SNAPSHOT__, validated.options, settings);
  if (!capacity || !Array.isArray(capacity.models)) {
    throw new Error("PFCapacity failed to return models");
  }
  // The allocator's budget caps its output; the frontier is budget-independent
  // and the plan is selected from it below.
  const allocationSettings = Object.assign({}, settings);
  if (work) allocationSettings.graph = work.graph;
  delete allocationSettings.budget;
  const plans = globalThis.PFAllocate(capacity.models, allocationSettings);
  if (!Array.isArray(plans)) {
    throw new Error("PFAllocate failed to return plans");
  }
  const frontier = plans.map(({cost, quality, covered}) => ({cost, quality, covered}));
  let plan = null;
  let next = null;
  if (preview) {
    let maxCovered = 0;
    plans.forEach(function (candidate) {
      if (!candidate || typeof candidate !== "object") return;
      if (typeof candidate.covered === "number" && candidate.covered > maxCovered) {
        maxCovered = candidate.covered;
      }
    });
    const choices = plans.filter(function (candidate) {
      return candidate && typeof candidate === "object" &&
        candidate.covered === maxCovered;
    });
    choices.sort(function (a, b) { return (a.cost ?? Infinity) - (b.cost ?? Infinity); });
    const choiceIndex = choices.length
      ? Math.round(validated.previewQuality / 100 * (choices.length - 1))
      : -1;
    if (choiceIndex >= 0) {
      plan = choices[choiceIndex];
      if (choiceIndex + 1 < choices.length) next = choices[choiceIndex + 1];
    }
  } else {
    plan = { cost: 0, covered: 0, quality: 0, rows: [] };
    plans.forEach(function (candidate) {
      if (!candidate || typeof candidate !== "object") return;
      if (typeof candidate.cost !== "number" || !Number.isFinite(candidate.cost)) return;
      if (candidate.cost <= publicSettings.budget + ALLOCATE_EPS) {
        plan = candidate;
      } else if (next === null) {
        next = candidate;
      }
    });
  }
  const selectedIndex = plan ? plans.indexOf(plan) : -1;
  const dag = work ? assignedGraph(work, plan, settings, validated.options) : undefined;
  // Internal assignments follow topological order, not the caller's IDs.
  if (work) {
    delete plan.assignments;
    if (next) delete next.assignments;
  }
  return {
    basis: "subscription",
    settings: publicSettings,
    plan: plan,
    next: next,
    frontier: frontier,
    selected_index: selectedIndex >= 0 ? selectedIndex : null,
    conditional: plan.rows.some(row => !Number.isFinite(row.capacity) ||
      capacity.models.some(model => model.id === row.id && model.estimated)),
    dag,
    notes: Array.isArray(capacity.notes) ? capacity.notes : [],
    scenario_url: allocateScenarioUrl(
      __SNAPSHOT__,
      validated.normalizedSubscriptions,
      validated.horizon,
      publicSettings
    ),
  };
}

const usageStateSchema = {
  type: "object",
  description: "Aggregate usage_state from the local usage MCP collector. Never include credentials, prompts, or logs.",
  properties: {
    version: { type: "integer", enum: [1] },
    subscriptions: { type: "object", description: "Provider/plan readings with quota windows" },
    windows: { type: "object" },
    exhausted_model_ids: { type: "array", items: { type: "string" } },
    used_allowance_usd: { type: "object", additionalProperties: { type: "number" } },
  },
  additionalProperties: false,
};

const tokenSchema = {
  type: "object", additionalProperties: false,
  description: "Estimated tokens per work unit. Input excludes cached reads. Include estimated messages per unit for Plus capacity.",
  properties: {
    input: {type:"integer", minimum:0}, output: {type:"integer", minimum:0},
    cached: {type:"integer", minimum:0}, messages: {type:"integer", minimum:1}
  }
};
const MCP_TOOLS = [
  {
    name: "subscription_catalog",
    description:
      "List supported subscription providers/plans, cap rules, horizons, defaults and snapshot metadata.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "rank_models",
    description:
      "Rank subscribed models by effective cost per work unit and quality. Only models estimated to cover workUnits before the deadline enter the frontier. Returns coverage, capacity ranges, frontier probabilities and a sensitivity band.",
    inputSchema: {
      type: "object",
      properties: {
        subscriptions: subscriptionSchema(),
        horizon: horizonSchema(),
        uncertainty: uncertaintySchema(),
        hours: {type:"number", exclusiveMinimum:0},
        workUnits: {type:"number", exclusiveMinimum:0},
        tokens: tokenSchema,
        usage_state: usageStateSchema,
      },
      additionalProperties: false,
    },
  },
  {
    name: "plan_usage",
    description:
      "Plan subscription usage over time: subtract already-used allowance, test planned tasks per model_id, and return remaining allowance, remaining equivalent tasks and remaining Pareto frontier.",
    inputSchema: {
      type: "object",
      properties: {
        subscriptions: subscriptionSchema(),
        horizon: horizonSchema(),
        as_of: {
          type: "string",
          description: "ISO 8601 timestamp at which usage_state was measured",
        },
        usage_state: usageStateSchema,
        planned_tasks: {
          type: "array",
          description: "Planned tasks to test against remaining allowance, in order",
          items: {
            type: "object",
            properties: {
              model_id: { type: "string" },
              count: { type: "number" },
              label: { type: "string" },
            },
            required: ["model_id", "count"],
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "allocate_workload",
    description:
      "Infer a DAG locally from one request. Submit anonymous nodes, selected subscriptions and only sanitized provider windows from the plugin. Keep labels, prompts, logs and credentials local. Omit budget for maximum coverage at effective subscription costs. Show assignments, quota assumptions and frontier position. Dispatch only dag.ready_now; dag.deferred requires a fresh plan after quota changes. Replan unfinished nodes after each wave.",
    inputSchema: {
      type: "object",
      required: ["nodes", "subscriptions"],
      properties: {
        nodes: {
          type: "array", minItems: 1, maxItems: 60,
          description: "Acyclic graph. IDs are zero-based array indices. At most 20 nodes per tier.",
          items: {
            type: "object", required: ["tier", "depends_on"], additionalProperties: false,
            properties: {
              tier: {type: "integer", enum: [0, 1, 2], description: "0 routine, 1 judgment, 2 reasoning"},
              depends_on: {type: "array", description: "Prerequisite node indices; [] for roots.", uniqueItems: true, maxItems: 59, items: {type: "integer", minimum: 0, maximum: 59}},
            },
          },
        },
        units: {
          type: "array",
          items: { type: "number", exclusiveMinimum: 0 },
          minItems: 3,
          maxItems: 3,
          description: "Work units per task for each difficulty (default [1,1,1]). The token profile sizes one unit.",
        },
        floors: {
          type: "array",
          items: { type: "number", minimum: 0 },
          minItems: 3,
          maxItems: 3,
          description: "Minimum AA Intelligence Index per difficulty (default [32,38,43])",
        },
        budget: {
          type: "number",
          minimum: 0,
          description: "Optional amortized USD cap. When provided, previewQuality is rejected.",
        },
        previewQuality: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "0 = cheapest plan at best coverage, 100 = highest quality at best coverage. Only valid when budget is omitted.",
        },
        tokens: tokenSchema,
        hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Deadline in hours from now (default 8)",
        },
        freeUnits: {
          type: ["number", "null"],
          minimum: 0,
          description: "Assumed work units per free subscription. Unknown limits are conditional in preview and excluded in budget mode.",
        },
        subscriptions: allocationSubscriptions,
        horizon: horizonSchema(),
        usage_state: usageStateSchema,
      },
      additionalProperties: false,
    },
  },
  {
    name: "route_task",
    description:
      "Deterministically route one task to the cheapest feasible model at or above quality_floor, given subscriptions, horizon, optional usage_state and either AA task_units or explicit task_tokens. Returns recommendation, feasible list and rejected reasons.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Optional human label for the task (echoed only)" },
        quality_floor: { type: "number", minimum: 0, description: "Minimum AA Intelligence Index (default 0)" },
        task_units: { type: "number", exclusiveMinimum: 0, description: "Number of AA tasks to size for (default 1); used when task_tokens is omitted" },
        task_tokens: {
          type: "object",
          description: "Explicit per-task token counts priced at list per-million prices; omitted fields default to 0",
          properties: {
            input_tokens: { type: "number", minimum: 0 },
            output_tokens: { type: "number", minimum: 0 },
            cache_read_tokens: { type: "number", minimum: 0 },
          },
          additionalProperties: false,
        },
        subscriptions: subscriptionSchema(),
        horizon: horizonSchema(),
        usage_state: usageStateSchema,
      },
      additionalProperties: false,
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function handleMcpMessage(message) {
  // Notifications (no id) and notifications/*: no response body.
  if (!message || typeof message !== "object" || message.id === undefined) {
    return null;
  }

  const id = message.id;
  const method = message.method;
  const params = message.params || {};

  try {
    switch (method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion: params.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "paretofront", version: "0.1.0" },
        });
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: MCP_TOOLS });
      case "tools/call": {
        const name = params.name;
        const args = params.arguments || {};
        let data;
        try {
          if (name === "subscription_catalog") {
            data = ParetoCore.subscriptionCatalog(__SNAPSHOT__);
          } else if (name === "allocate_workload") {
            if (!isPlainObject(args) || args.nodes === undefined) {
              throw new Error("allocate_workload requires nodes with tier and depends_on.");
            }
            validateAllocationSubscriptions(args.subscriptions);
            data = allocateWorkload(args);
          } else if (name === "rank_models") {
            data = ParetoCore.accessibleRank(__SNAPSHOT__, args);
          } else if (name === "plan_usage") {
            data = ParetoCore.planUsage(__SNAPSHOT__, args);
          } else if (name === "route_task") {
            data = ParetoCore.routeTask(__SNAPSHOT__, args);
          } else {
            return rpcError(id, -32602, "Unknown tool: " + name);
          }
        } catch (error) {
          return rpcResult(id, {
            content: [{ type: "text", text: "Error: " + error.message }],
            isError: true,
          });
        }
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        });
      }
      default:
        return rpcError(id, -32601, "Method not found: " + method);
    }
  } catch (error) {
    return rpcError(id, -32603, error.message || "Internal error");
  }
}

async function handleMcp(request) {
  if (request.method === "GET") {
    return jsonResponse(
      { error: "Use POST /mcp for Streamable HTTP MCP" },
      405,
      { Allow: "POST" }
    );
  }
  if (request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, {
      Allow: "POST, DELETE",
    });
  }

  let parsed;
  try {
    const text = await request.text();
    parsed = JSON.parse(text);
  } catch (error) {
    return jsonResponse(
      rpcError(null, -32700, "Parse error: " + error.message),
      400
    );
  }

  if (Array.isArray(parsed)) {
    const responses = [];
    for (const message of parsed) {
      const response = handleMcpMessage(message);
      if (response !== null) responses.push(response);
    }
    if (responses.length === 0) return new Response(null, { status: 202 });
    return jsonResponse(responses, 200);
  }

  const response = handleMcpMessage(parsed);
  if (response === null) return new Response(null, { status: 202 });
  return jsonResponse(response, 200);
}

async function handleApiRankPlan(request, pathname) {
  let body;
  try {
    body = await parseJsonBody(request);
  } catch (error) {
    return jsonResponse({ error: error.message }, 400);
  }
  try {
    const data =
      pathname === "/api/v1/allocate"
        ? allocateWorkload(body)
        : pathname === "/api/v1/rank"
          ? ParetoCore.accessibleRank(__SNAPSHOT__, body)
          : pathname === "/api/v1/route"
            ? ParetoCore.routeTask(__SNAPSHOT__, body)
            : ParetoCore.planUsage(__SNAPSHOT__, body);
    return jsonResponse(data, 200);
  } catch (error) {
    return jsonResponse({ error: error.message }, 400);
  }
}

async function handleRequest(request) {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (url.hostname === "www.paretofront.net") {
    return Response.redirect(
      "https://paretofront.net" + pathname + url.search,
      301
    );
  }

  if (request.method === "OPTIONS" && isCorsPath(pathname)) {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS } });
  }

  if (pathname === "/mcp") {
    return handleMcp(request);
  }

  if (pathname === "/favicon.ico") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return new Response(null, { status: 204 });
  }

  if (pathname === "/" || pathname === "/index.html") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.index_html,
      "text/html; charset=utf-8",
      "no-cache"
    );
  }

  if (pathname === "/math.html" || pathname === "/math") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.math_html,
      "text/html; charset=utf-8",
      "public, max-age=300"
    );
  }

  if (pathname === "/styles.css") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.styles_css,
      "text/css; charset=utf-8",
      "public, max-age=300"
    );
  }

  if (pathname === "/core.js") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.core_js,
      "application/javascript; charset=utf-8",
      "public, max-age=300"
    );
  }

  if (pathname === "/app.js") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.app_js,
      "application/javascript; charset=utf-8",
      "public, max-age=300"
    );
  }

  const asset = pathname.slice(1);
  if (/\.(css|js)$/.test(asset) && Object.hasOwn(EMBEDDED, asset)) {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED[asset],
      asset.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8",
      "no-cache"
    );
  }

  if (pathname === "/snapshot.json") {
    if (request.method !== "GET") return textResponse("Method not allowed", 405);
    return assetResponse(
      EMBEDDED.snapshot_json,
      "application/json; charset=utf-8",
      "no-cache"
    );
  }

  if (pathname === "/api/v1/health") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return jsonResponse({
      ok: true,
      fetched_at: __SNAPSHOT__.fetched_at,
      schema_version: __SNAPSHOT__.schema_version,
    });
  }

  if (pathname === "/api/v1/catalog") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return jsonResponse(ParetoCore.subscriptionCatalog(__SNAPSHOT__));
  }

  if (pathname === "/api/v1/snapshot") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return jsonResponse(__SNAPSHOT__);
  }

  if (
    pathname === "/api/v1/allocate" ||
    pathname === "/api/v1/rank" ||
    pathname === "/api/v1/plan" ||
    pathname === "/api/v1/route"
  ) {
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return handleApiRankPlan(request, pathname);
  }

  if (pathname.startsWith("/api/")) {
    return jsonResponse({ error: "Not found: " + pathname }, 404);
  }

  if (
    pathname === "/skills" ||
    pathname === "/skills/" ||
    pathname === "/skills/index.json" ||
    pathname === "/skills/paretofront/SKILL.md" ||
    pathname === "/skills/paretofront.md" ||
    pathname === "/skills/paretofront/paretofront.md" ||
    pathname === "/skills/paretofront/scripts/route.py" ||
    pathname === "/skills/paretofront/scripts/usage_state.py"
  ) {
    // Older bundles may not embed the skill catalog; fall through to 404.
    const skillIndexJson =
      typeof EMBEDDED !== "undefined" ? EMBEDDED?.skill_index_json : undefined;
    const skillMd =
      typeof EMBEDDED !== "undefined" ? EMBEDDED?.skill_md : undefined;
    const skillRoutePy =
      typeof EMBEDDED !== "undefined" ? EMBEDDED?.skill_route_py : undefined;
    const skillUsagePy =
      typeof EMBEDDED !== "undefined" ? EMBEDDED?.skill_usage_py : undefined;

    let body;
    let contentType;
    if (
      pathname === "/skills" ||
      pathname === "/skills/" ||
      pathname === "/skills/index.json"
    ) {
      body = skillIndexJson;
      contentType = "application/json; charset=utf-8";
    } else if (
      pathname === "/skills/paretofront/SKILL.md" ||
      pathname === "/skills/paretofront.md" ||
      pathname === "/skills/paretofront/paretofront.md"
    ) {
      body = skillMd;
      contentType = "text/markdown; charset=utf-8";
    } else if (pathname === "/skills/paretofront/scripts/route.py") {
      body = skillRoutePy;
      contentType = "text/x-python; charset=utf-8";
    } else {
      body = skillUsagePy;
      contentType = "text/x-python; charset=utf-8";
    }

    if (typeof body === "string") {
      if (request.method !== "GET") return textResponse("Method not allowed", 405);
      return assetResponse(body, contentType, "public, max-age=300");
    }
  }

  return textResponse("Not found: " + pathname, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      const response = await handleRequest(request);
      return withCors(response, new URL(request.url));
    } catch (error) {
      const response = jsonResponse(
        { error: "Internal error: " + error.message },
        500
      );
      try {
        return withCors(response, new URL(request.url));
      } catch {
        return response;
      }
    }
  },
};
