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
    description: "5h | week | month | {days: N}",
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
  "counts", "units", "floors", "budget", "hours", "freeUnits",
  "subscriptions", "horizon", "usage_state",
]);
const ALLOCATE_DEFAULTS = {
  counts: [10, 0, 2],
  units: [1, 1, 1],
  floors: [35, 42, 47],
  budget: 0.65,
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
  const budget = input.budget === undefined
    ? ALLOCATE_DEFAULTS.budget
    : allocateNumber(input.budget, "budget", function (n) { return n >= 0; }, "a finite number >= 0");
  const hours = input.hours === undefined
    ? ALLOCATE_DEFAULTS.hours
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
    counts, units, floors, budget, hours, freeUnits, usage,
    options, normalizedSubscriptions, horizon,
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

function allocateWorkload(input) {
  const Core = ParetoCore;
  const validated = validateAllocateRequest(input, __SNAPSHOT__, Core);
  const publicSettings = {
    counts: validated.counts,
    units: validated.units,
    floors: validated.floors,
    budget: validated.budget,
    hours: validated.hours,
    freeUnits: validated.freeUnits,
  };
  const settings = Object.assign({}, publicSettings, { usage: validated.usage });
  const capacity = globalThis.PFCapacity(__SNAPSHOT__, validated.options, settings);
  if (!capacity || !Array.isArray(capacity.models)) {
    throw new Error("PFCapacity failed to return models");
  }
  // The allocator's budget caps its output; the frontier is budget-independent
  // and the last affordable / next-over-budget plans are selected below.
  const allocationSettings = Object.assign({}, settings);
  delete allocationSettings.budget;
  const plans = globalThis.PFAllocate(capacity.models, allocationSettings);
  if (!Array.isArray(plans)) {
    throw new Error("PFAllocate failed to return plans");
  }
  let plan = { cost: 0, covered: 0, quality: 0, rows: [] };
  let next = null;
  plans.forEach(function (candidate) {
    if (!candidate || typeof candidate !== "object") return;
    if (typeof candidate.cost !== "number" || !Number.isFinite(candidate.cost)) return;
    if (candidate.cost <= publicSettings.budget + ALLOCATE_EPS) {
      plan = candidate;
    } else if (next === null) {
      next = candidate;
    }
  });
  return {
    settings: publicSettings,
    plan: plan,
    next: next,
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
  description: "Aggregate usage_state from the local usage_stats collector. Never include credentials or logs.",
  properties: {
    version: { type: "integer", enum: [1] },
    subscriptions: { type: "object", description: "Provider/plan readings with quota windows" },
    windows: { type: "object" },
    exhausted_model_ids: { type: "array", items: { type: "string" } },
    used_allowance_usd: { type: "object", additionalProperties: { type: "number" } },
  },
  additionalProperties: false,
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
      "Rank models available through the supplied subscription bundle by effective amortized USD cost per Artificial Analysis task over a horizon. Returns models (with frontier_probability), Pareto frontier, modeled uncertainty band and summary.",
    inputSchema: {
      type: "object",
      properties: {
        subscriptions: subscriptionSchema(),
        horizon: horizonSchema(),
        uncertainty: uncertaintySchema(),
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
      "Allocate a workload of routine/easy, judgment/medium and reasoning/hard tasks across subscription pools within an amortized budget and deadline. Infer the three counts and AA-unit sizes locally from the task description; do not ask the user for quality floors (defaults are fine). Never send raw task content, prompts, or secrets: send only aggregate counts, units, settings and optional usage_state.",
    inputSchema: {
      type: "object",
      properties: {
        counts: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 20 },
          minItems: 3,
          maxItems: 3,
          description: "Task counts per difficulty [routine/easy, judgment/medium, reasoning/hard], integers 0-20 each (default [10,0,2])",
        },
        units: {
          type: "array",
          items: { type: "number", exclusiveMinimum: 0 },
          minItems: 3,
          maxItems: 3,
          description: "AA units per task for each difficulty (default [1,1,1])",
        },
        floors: {
          type: "array",
          items: { type: "number", minimum: 0 },
          minItems: 3,
          maxItems: 3,
          description: "Minimum AA Intelligence Index per difficulty (default [35,42,47])",
        },
        budget: {
          type: "number",
          minimum: 0,
          description: "Amortized USD budget cap (default 0.65)",
        },
        hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Deadline in hours from now (default 8)",
        },
        freeUnits: {
          type: ["number", "null"],
          minimum: 0,
          description: "Assumed AA units available per free subscription by the deadline (default null = exclude)",
        },
        subscriptions: subscriptionSchema(),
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
            data = allocateWorkload(args);
          } else if (name === "rank_models") {
            data = ParetoCore.rankModels(__SNAPSHOT__, args);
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
          ? ParetoCore.rankModels(__SNAPSHOT__, body)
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
