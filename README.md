# ParetoFront

Subscription-aware model choice for LLM subscriptions: given the plans you
already pay for, and a time horizon, rank models by **effective cost per
task** against **Artificial Analysis Intelligence Index**, and show the
combined Pareto frontier.

Live: <https://paretofront.net> · Math and uncertainty model: <https://paretofront.net/math.html>

ParetoFront does not sell inference. It answers: *for the subscription bundle
I already have, which models give the most intelligence per effective dollar
over the next 5 hours / week / month?*

## How it works

1. A static snapshot (`site/snapshot.json`, schema version 1) is built from
   live sources (see [Snapshot provenance](#snapshot-provenance)).
2. `ParetoCore.accessibleRank` in `site/core.js` (behind `/api/v1/rank` and
   MCP `rank_models`) derives, per model and per subscription:
   - the subscription fee prorated to the exact `hours` deadline,
   - usable planning-unit capacity by that deadline after current usage and
     qualifying resets (see [Formulas](#formulas-and-assumptions)),
   - effective subscription cost = `prorated_fee / usable_capacity`.
3. Models with known capacity for `workUnits` are sorted by effective cost; a
   model is on the frontier if no cheaper feasible model has >= its
   intelligence. The summary also reports the cheapest frontier model, a
   sweet-spot pick, and the highest-intelligence (quality) pick.
4. `accessibleRank` also runs a seeded Monte Carlo sensitivity analysis over
   normal AA-index noise and log-normal effective-cost noise, returning
   `frontier_probability` per model and a pointwise quantile band over the
   frontier envelope. ChatGPT Plus additionally samples its published local
   message ranges with a log-uniform draw shared across the 5-hour pool. Paid
   OpenAI rows without either a Plus local-message estimate or a
   `weekly_allowance_usd` override have unknown allowance (null effective
   cost) and do not enter the deterministic frontier or Monte Carlo; the
   legacy `sigma_log_assumed_allowance` parameter is accepted but inactive.
   The [math page](https://paretofront.net/math.html) documents the formulas
   and limits; see [Uncertainty](#uncertainty).
5. `ParetoCore.planUsage` adds time-indexed planning for long-running agents:
   pass a portable `usage_state` v1 object (allowance already spent, per
   `model_id`; see [`usage_state` v1](#usage_state-v1)) and `planned_tasks`
   (`model_id`, `count`, optional `label`). It returns remaining allowance
   per model, `remaining_cost_per_task`, whether planned tasks fit, and the
   frontier recomputed on what is left. Exhausted models drop out of the
   remaining frontier.
6. `ParetoCore.routeTask` turns the same math into a one-shot router: given
   a `quality_floor`, a task estimate (`task_units` or `task_tokens`), and a
   `usage_state` v1 object, it returns the cheapest feasible model above the
   floor plus rejected alternatives and why. `scripts/usage_state.py` builds
   `usage_state` from local OpenCode, Codex and Claude logs (and, optionally,
   the official OpenCode Go usage endpoint).
7. The website is subscription-first: choose your subscriptions, optionally
   import `usage_state` v1 locally for current quota, then read the model
   frontier. Workload controls are collapsed under Advanced. The primary
   assistant path is the local stdio MCP server (`scripts/local_mcp.mjs`,
   Node 18+): build with `python3 scripts/build_worker.py`, then run
   `node scripts/local_mcp.mjs`. The OpenCode skill guides the host
   agent to decompose one request locally, execute DAG waves
   in order (in parallel within each wave), and replan unfinished nodes after
   each wave from local results. The local server auto-injects current quota
   via the local collector and infers subscriptions. MCP `allocate_workload`
   requires anonymous DAG `nodes`; HTTP `/api/v1/allocate` alternatively
   accepts aggregate `counts`/`units`. There is no default budget: an omitted
   budget uses `previewQuality` 0–100 (default 0) to choose among
   maximum-coverage plans by effective subscription cost and quality; an
   explicit budget caps amortized subscription cost. With local stdio, private
   usage and task content stay on the local machine.

## OpenCode plugin

Install the skill and both tools together (OpenCode v2, Python 3.10+, GitHub SSH access):

```sh
opencode plugin add git+ssh://git@github.com/meyerson/paretofront.git#main
```

For a checkout, add its absolute directory to `plugins` in `opencode.jsonc`.
No separate MCP registration or local Worker build is needed. Try “Use
ParetoFront to check my quota and plan a migration with rollback and tests.”

- `usage_stats` reads local subscription evidence and queries the Go provider
  and signed-in Codex app-server when available. Missing quota is unknown.
- `pareto_allocate` collects again on each call. It calls the hosted MCP with
  anonymous tiers and dependency indices, numeric settings, selected plan IDs,
  and provider-reported percentages, observation and reset times. Use
  `subscriptions` to restrict or correct inferred plans. Local estimates,
  per-model spend, credentials, diagnostics and task text are never forwarded.
- The host dispatches `dag.ready_now` in parallel. `dag.waves` shows planned
  dependencies; `dag.deferred` lists roots that need more quota. Replan the
  unfinished graph after each wave or reset. Use local stdio for private
  planning, per-model estimates or an explicit subscription budget.

System overview:

```mermaid
flowchart LR
  AA["Artificial Analysis API"] --> SN["scripts/build_snapshot.py"]
  GO["OpenCode Go models + usage"] --> SN
  CX["chatgpt.com/codex/pricing"] --> SN
  SN --> SNAP["site/snapshot.json (committed)"]
  SNAP --> CORE["site/core.js (ParetoCore)"]
  CORE --> SITE["Static site"]
  CORE --> API["Worker API /api/v1/* + remote MCP"]
  SITE --> W["Cloudflare Worker: paretofront.net"]
  API --> W
  subgraph Local["Local machine — prompts and usage details never leave it"]
    LOGS["OpenCode/Codex/Claude logs"] --> US["scripts/usage_state.py (usage_state v1)"]
    GOAPI["Go usage endpoint"] --> US
    US --> MCP["scripts/local_mcp.mjs (local stdio MCP)"]
    ROUTER["Existing host router"] -->|"one request, decomposed internally; replans remaining DAG after each wave with local results"| MCP
    SNAP --> MCP
    CORE --> MCP
  end
```

Providers and plans in the catalog:

| Provider | Plan id | Price | Allowance basis |
| --- | --- | --- | --- |
| `opencode-go` (OpenCode Go) | `go` | $10/mo | Per-model monthly allowance from the Go models endpoint |
| `opencode-go` | `go-plus` | $40/mo | Per-model monthly allowance, plan-specific |
| `opencode-go` | `go-teams` | $20/member/mo | Per-model monthly allowance, plan-specific |
| `openai` (ChatGPT / Codex Pro) | `pro-100` | $100/mo | Unpublished allowance; unknown unless `weekly_allowance_usd` override |
| `openai` | `pro-200` | $200/mo | Unpublished allowance; unknown unless `weekly_allowance_usd` override |
| `openai` | `pro-500` | $500/mo | Unpublished allowance; unknown unless `weekly_allowance_usd` override |

One subscription per provider per request. Default bundle (when none is
given): OpenCode Go `go` + Codex Pro `pro-200`, horizon `week`.

## Formulas and assumptions

Horizons: `5h`, `week`, `month`, or `{"days": N}`.
A month is `7 * 52/12 = 30.333` days; a week is 7 days. `accessibleRank`
accepts `hours` (default `24 * horizon_days`), `workUnits` (default `1`), and
an optional per-work-unit `tokens` estimate. The exact deadline determines
both fee proration and usable capacity.

```
prorated_fee_usd = monthly_usd * hours / (24 * (7 * 52/12))
effective_cost_per_work_unit = prorated_fee_usd / usable_work_units
```

For dollar-denominated capacity, `usable_work_units =
usable_allowance_usd / unit_price_usd`, so the equivalent formula is
`prorated_fee_usd * unit_price_usd / usable_allowance_usd`. Without `tokens`,
unit price is the model's AA benchmark cost per task. An estimate such as
`tokens: {"input":1000,"output":200,"cached":100,"messages":2}` instead
prices each work unit from snapshot input, output and cache-read token prices.
`input` excludes cached reads. There is no fixed token-to-AA-task or
token-to-message conversion. `messages` is optional, but required to estimate
Plus whenever `tokens` is supplied; without `tokens`, one unit is one AA task
on Go and other dollar-metered rows, or one local-message proxy on Plus.

- **OpenCode Go allowance** by the deadline is the minimum of the scaled
  caps, with at least one estimated window per cap:
  - 5-hour cap: `20% of monthly allowance * max(1, ceil(hours / 5))`
  - weekly cap: `50% of monthly allowance * max(1, ceil(hours / 168))`
  - monthly cap: `100% of monthly allowance * max(1, ceil(hours / (24 * 30.333)))`
  - The binding cap is returned as `binding_cap` (`5h` / `weekly` / `monthly`).
  - With provider reset times, only resets strictly before the deadline count;
    the deadline is exclusive. Current usage and reserves reduce capacity.
- **ChatGPT Plus** uses published model-specific local-message ranges per
  shared 5-hour window. Point capacity uses the geometric midpoint of each
  range, divided by `messages` per work unit. Uncertainty sampling draws
  log-uniformly between the endpoints with one draw shared across Plus models
  in the 5-hour pool. The weekly cap is unknown and is never inferred by
  repeating the 5-hour range or from the subscription fee.
- **Other Codex / OpenAI paid plans** have an unpublished dollar allowance.
  Without a `weekly_allowance_usd` override the allowance is unknown
  (`binding_cap = "unknown_allowance"`, effective cost `null`); it is never
  inferred 1:1 from the subscription fee. An explicit `weekly_allowance_usd`
  supplies a separate user-defined dollar model (`binding_cap =
  "weekly_allowance_override"`).
- **Shared subscription allowance** (`usage_state` v1): a subscription's
  consumption fraction is `sum(used_i / allowance_i)` across its models
  (a provider-reported window percentage overrides this); per-model
  remaining is `remaining_i = allowance_i * (1 - fraction)`. The optional
  `reserve_fraction` (`0 <= f < 1`) holds allowance back:
  `usable = max(0, remaining - f * allowance)`. See
  [`usage_state` v1](#usage_state-v1).

Caveats:

- AA Intelligence Index and cost/task are **benchmark estimates, not an
  actual bill**. Your real usage mix, caching, retries, and agent behaviour
  will differ; effective cost is a comparison metric, not a prediction of
  your invoice (there is no per-token invoice for a flat subscription).
- Go allowances use the published per-model monthly_usage caps; actual
  enforcement (windows, resets, plan sharing) is the provider's.
- Codex quota percentages indicate availability; they do not establish
  the dollar cost of a future task.
- The frontier is only as good as the snapshot (next section).

## Workload planner (website)

The website is subscription-first: choose your subscriptions, optionally
import remaining quota locally (paste `python3 scripts/usage_state.py --days 7`
output under **Import remaining quota locally**; readings stay in browser
memory), then read the model frontier. Workload controls are collapsed under
**Advanced: simulate a workload or inspect a router plan**. The routine,
moderate and complex sliders rebalance the same sample, keeping total work
fixed. Bars show each model’s share by difficulty; teal rings mark allocated
models on the frontier. Leave the budget empty (the default) to maximize
coverage at effective subscription cost and use the efficiency–quality slider
to choose among maximum-coverage plans; enter an explicit budget to cap
amortized subscription cost.

Ask your assistant to **use ParetoFront to plan this job**. The OpenCode skill
has the existing host router handle the single request itself: decompose it
locally into an anonymous DAG, estimate difficulty and size, and call the local
stdio MCP server (`scripts/local_mcp.mjs`) with the local collector. The host
executes `dag.waves` in order, schedules nodes within a wave in parallel, maps
`dag.nodes` model assignments back to local labels, and replans the unfinished
DAG after each wave using actual local results and refreshed quota. No plugin
is required. Hosted `/api/v1/allocate` and remote MCP are for anonymous aggregates
only: never send private `usage_state`, task labels or prompts to hosted
services. The returned `scenario_url` reproduces only aggregate workload
settings and excludes both `usage_state` and the DAG. The browser and Worker
share `site/capacity.js` and `site/allocator.js`.

- **Workload defaults:** 10 easy + 2 hard tasks (0–20 per difficulty; medium
  defaults to 0). Each difficulty has an editable AA Index quality floor
  (defaults 32 / 38 / 43, recalibrated for AA 5.1 vs prior 35 / 42 / 47 —
  both Kimi K3.1 Pro and MiniMax M4 scored 47 before and 43 under 5.1) and
  editable work units per task (default 1.0). Without `tokens`, one unit is one
  standard AA task on dollar-metered rows or one local-message proxy on Plus;
  the optional per-unit token estimate follows [Formulas](#formulas-and-assumptions).
  Units scale cost and quota use. There is no default dollar budget: an omitted
  `budget` uses `previewQuality` 0–100 (default 0) to choose among
  maximum-coverage plans by effective subscription cost and quality; an
  explicit `budget` caps amortized subscription cost. For dollar-metered plans,
  each unit consumes `unit_price / usable_allowance` of the shared pool and
  costs that fraction of the prorated fee.
- **Amortized budget, not cash:** when an explicit budget is provided, it caps
  a plan's amortized cost — the horizon subscription fee spread over planned
  tasks and allowance. The subscriptions are prepaid, marginal tasks inside
  an allowance cost $0 cash, and the planner never buys anything; raising the
  budget only lets the accounting cost of work climb toward pricier or scarcer
  quota.
- **Deadline:** `hours` determines both subscription-fee proration and usable
  capacity. Shorter deadlines shrink fast-reset (5-hour / weekly) windows.
  Only provider resets strictly before the deadline count; a reset exactly at
  the deadline contributes nothing. When resets are unknown, the estimate uses
  ceiling-counted fresh windows. The deadline does **not** cap execution
  runtime.
- **Unknown and free quotas:** every allocation uses effective subscription
  cost. With no budget, unknown paid capacity may be used only in a clearly
  conditional fallback plan, subject to provider-reported exhaustion; it is
  not assigned an AA list price or treated as known feasible capacity. An
  explicit budget requires known capacity, so paid ChatGPT plans other than
  Plus local-message estimates require `weekly_allowance_usd`. Free plans
  require explicit `Assumed free units` (`freeUnits`) for budgeted planning.
  Neither fees nor percentages imply a dollar quota.
- **Objective and approximation:** plans respect floors, shared-pool
  capacities, DAG dependencies and (when given) the budget. The search
  maximizes **coverage** first (tasks assigned), then summed AA scores (once
  per task), then hard-tier coverage. The score is a proxy, not a probability
  or calibrated success forecast. `PFAllocate` is a bounded, deterministic
  beam-search + greedy heuristic for an NP-hard assignment problem, so the
  returned plan frontier is approximate, not a proof of global optimality.
- **Privacy:** pasted `usage_state` v1 JSON (or `{ "usage_state": ... }`) is
  parsed and kept in browser memory only. It is never written to the URL and
  never sent over the network. Never send private usage or prompts to hosted
  endpoints; quota-aware assistant routing runs locally through the local
  stdio MCP server.

The chart and planner use the same effective subscription costs. Only models
with enough estimated capacity for `workUnits` can join the point frontier.
See the [worked example](https://paretofront.net/math.html#coverage).

## Uncertainty

`rankModels` accepts an optional `uncertainty` object; defaults are:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `sigma_intelligence` | `1.5` | Normal noise on each model's AA Intelligence Index (points) |
| `sigma_log_cost` | `0.30` | Log-normal noise on effective cost |
| `sigma_log_assumed_allowance` | `0.50` | Legacy compatibility parameter: accepted but inactive (core emits no `assumed_1:1` rows) |
| `draws` | `2000` | Monte Carlo draws (integer 200–5000) |
| `band` | `0.90` | Central quantile band width |
| `seed` | `20261217` | Deterministic PRNG seed |

Each draw samples `I_m ~ Normal(I_m, sigma_intelligence^2)` and
`C_m ~ LogNormal(ln c_m, sigma_eff^2)`, marks the nondominated set, and
accumulates `probabilities[model_id]` (`frontier_probability` on each row).
Plus capacity uses a shared log-uniform draw across model-specific ranges.
Unknown capacity and draws with insufficient coverage are excluded.
The band sweeps 121 log-spaced cost budgets from `min c
* exp(-2 sigma_eff)` to `max c * exp(+2 sigma_eff)`: at each budget `x`, the
envelope is `Y_s(x) = max { I_m^s : C_m^s <= x }`, and the low/median/high
curves are the pointwise empirical quantiles across draws (grid points with no
affordable model are trimmed). Results appear as
`uncertainty.band.{cost,low,median,high}` and per-row `frontier_probability`.
These are **modeled sensitivity bands, not Artificial Analysis confidence
intervals**; the deterministic ranking and summary picks do not depend on the
draw. See the [math page](https://paretofront.net/math.html) for the full
derivation and limitations.

## Snapshot provenance

`scripts/build_snapshot.py` fetches, at build time only:

- OpenCode Go models + per-model monthly usage:
  `https://opencode.ai/inference/go/v1/models`
- Artificial Analysis Intelligence Index + list-price cost/task via the official
  Data API: `https://artificialanalysis.ai/api/v2/language/models/free`
  (authenticated with `AA_KEY` in the `x-api-key` header; attribution required)
- Codex pricing (plan prices): `https://chatgpt.com/codex/pricing`

Output `site/snapshot.json` records `sources`, `assumptions`, `defaults`,
`catalog`, `fetched_at` (UTC, `Z` suffix), and `skipped` models with reasons.
The committed snapshot tracks AA Intelligence Index 5.1 and carries measured
models across all three providers (OpenCode Go, OpenAI, and OpenCode
Zen/free); exact model counts move as AA and provider catalogues change on
each refresh, so they are not pinned here — tests require all three providers
present, unique `model_id`s, a substantial total (>= 20), and positive
measured intelligence/cost. Runtime requests never call external sites; the GitHub Actions
workflow refreshes the committed snapshot every 4 hours from the official
AA Data API (normally 2 requests per refresh, well under the Free tier’s
100 requests/24h limit). Models without AA data, non-chat Go models, and
models without a monthly allowance are skipped.

Artificial Analysis attribution is required on all API tiers; the site footer
credits Artificial Analysis. Public redistribution or commercial use of API
data is governed by Artificial Analysis’s Terms of Use and Data Platform
Terms — contact them for redistribution rights if needed.

## Local development

Requires Python 3 (stdlib only for the builder) and [just](https://just.systems).

```sh
just --list          # show recipes
just test            # python3 -m pytest -q
just serve           # static site at http://localhost:8080 (site/)
# Export AA_KEY from your password manager/secret file first, e.g.:
#   set -a; . ~/.config/paretofront/aa.env; set +a
just snapshot        # rebuild site/snapshot.json from live sources (network)
just build-worker    # generate dist/worker.js from site/ + snapshot
just build           # alias for build-worker (no network)
just refresh         # snapshot + build-worker
just deploy          # deploy to Cloudflare (see below)
```

Or without just, the same commands are plain `python3 …` invocations
(see the `Justfile`).

Browser core-logic harness (no build step): serve the repo root
(`python3 -m http.server 8080 --directory .`) and open
`http://localhost:8080/tests/test_core.html`; it loads `../site/core.js` and
writes PASS/FAIL into the DOM.

## HTTP API

Base URL: `https://paretofront.net`

Hosted endpoints serve the site and anonymous scenarios, including the plugin's
filtered provider windows. **Never send
private `usage_state`, task content or prompts to hosted endpoints.** Run
private quota-aware calls through the local stdio MCP
(`scripts/local_mcp.mjs`) or `scripts/route.py`; by default the helper collects
usage locally and evaluates the local worker bundle (`dist/worker.js`)
in-process. With `--route` or `--workload`, `--public` explicitly skips the
collector and calls the hosted public scenario without `usage_state` or `task`.

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/health` | Liveness check |
| `GET /api/v1/catalog` | Providers, plans, horizons, assumptions |
| `GET /api/v1/snapshot` | The static snapshot JSON |
| `POST /api/v1/rank` | Rank models for a subscription bundle + horizon |
| `POST /api/v1/plan` | Rank remaining allowance after usage/planned tasks |
| `POST /api/v1/allocate` | Assign a workload by difficulty (counts or DAG nodes), optional budget and deadline |
| `POST /api/v1/route` | Pick the cheapest feasible model above a quality floor for one task |
| `GET /math.html` | Math and uncertainty documentation page |
| `POST /mcp` | Remote MCP server (tools below) |

The Worker also serves the static site.

### Allocate a workload

```sh
curl -s https://paretofront.net/api/v1/allocate \
  -H 'content-type: application/json' \
  -d '{"counts":[10,0,2],"budget":1.00,"hours":8,"subscriptions":[{"provider":"opencode-go","plan":"go"}]}'
```

For HTTP, `counts` is the aggregate alternative to a DAG and is ordered easy,
medium, hard; MCP `allocate_workload` instead requires `nodes` (see [MCP](#mcp)).
The response contains `settings`, the selected `plan`, the next upgrade
(`next`), `notes`, `basis` (`list` or `subscription`), `frontier` entries
`{cost, quality, covered}`, `selected_index` (a zero-based index into
`frontier`, or `null`), `conditional`, and `scenario_url`. DAG requests also
return `dag.nodes` (`id`, `tier`, `depends_on`, `model_id`, `status`) and
`dag.waves`. The scenario URL contains aggregate settings only and omits both
private usage and the DAG. The skill infers workloads and schedules results
locally.

### Rank

```sh
curl -s https://paretofront.net/api/v1/rank \
  -H 'content-type: application/json' \
  -d '{
    "horizon": "week",
    "subscriptions": [
      {"provider": "opencode-go", "plan": "go"},
      {"provider": "openai", "plan": "pro-200"}
    ]
  }'
```

Response: `horizon`, `subscriptions`, `models` (sorted by effective
`cost`, each with `intelligence`, `aa_list_cost_per_task`, `allowance_usd`,
`binding_cap`, `on_frontier`, `frontier_probability`), `frontier`,
`uncertainty` (`assumptions`, `probabilities`, `band`), and `summary`
(`total_monthly_usd`, `total_horizon_fee_usd`, `cheapest`, `sweet_spot`,
`quality_pick`). Pass an optional `uncertainty` object in the request body to
override the defaults in [Uncertainty](#uncertainty).

### Plan over time

For a long-running agent, pass what you intend to run over the horizon. This
hosted example is a public scenario and therefore omits private `usage_state`
and task labels:

```sh
curl -s https://paretofront.net/api/v1/plan \
  -H 'content-type: application/json' \
  -d '{
    "horizon": "month",
    "as_of": "2026-12-17T00:00:00Z",
    "subscriptions": [
      {"provider": "opencode-go", "plan": "go-plus"},
      {"provider": "openai", "plan": "pro-200", "weekly_allowance_usd": 120}
    ],
    "planned_tasks": [
      {"model_id": "opencode-go/deepseek-v4.1-flash", "count": 200},
      {"model_id": "openai/gpt-6-1-sol", "count": 50}
    ]
  }'
```

For actual private usage and labels, use `plan_usage` through the local stdio
MCP instead of the hosted endpoint.

Response adds `planned_tasks` results (`ok`, `required_allowance_usd`,
`shortfall_allowance_usd`, `remaining_allowance_after_usd`),
`planned_tasks_ok`, per-model `used_allowance_usd` /
`remaining_allowance_usd` / `remaining_equivalent_tasks` /
`remaining_cost_per_task` / `exhausted`, and the frontier recomputed on
remaining allowance. Unknown `model_id`s in `usage_state` or
`planned_tasks` are an error.

`monthly_usd` may override a plan's catalog price per subscription
(e.g. a negotiated or per-member total).

### Route one task

Given an optional task label (echoed only; deterministic, no LLM call), a
minimum AA Intelligence Index (`quality_floor`), and what you have already
used, `routeTask` estimates the task's usage and picks the cheapest model
that (a) meets the floor and (b) still has enough remaining allowance to
cover it. This hosted example is public and omits both `task` and
`usage_state`:

```sh
curl -s https://paretofront.net/api/v1/route \
  -H 'content-type: application/json' \
  -d '{
    "horizon": "week",
    "quality_floor": 40,
    "task_units": 1,
    "subscriptions": [
      {"provider": "opencode-go", "plan": "go"},
      {"provider": "openai", "plan": "pro-200"}
    ]
  }'
```

For a private quota-aware route with a short generic label, run locally:

```sh
python3 scripts/route.py --route --task code-edit --horizon week
```

The helper collects `usage_state` and evaluates `dist/worker.js` locally. Add
`--public` only when deliberately requesting a hosted public scenario without
private usage or a task label.

- `task_units` (default `1`) scales the model's AA list cost per task:
  estimated usage = `aa_cost_per_task * task_units`.
- `task_tokens` (`{input_tokens, output_tokens, cache_read_tokens}`) instead
  prices an explicit token estimate using the model's per-million token
  prices in the snapshot (Go rows use `input_price_per_m`/`output_price_per_m`;
  OpenAI rows use `aa_*` prices; cache-read price falls back to the input price).
- Remaining allowance comes from the `usage_state` v1 object (same shape as
  `/api/v1/plan`), using the precedence, shared-allowance, and
  `reserve_fraction` rules in [`usage_state` v1](#usage_state-v1). Feasible
  means not exhausted and remaining allowance >= estimated usage. Models in
  `exhausted_model_ids` are rejected even if the allowance math would allow
  them. Effective task cost is
  `subscription_fee_usd * estimated_usage_usd / remaining_allowance_usd`
  (unmetered rows, if present, cost `$0`).
- Response: `recommendation` (or `null`), ranked `feasible` list, `rejected`
  list with `reason` (`below_quality_floor`, `exhausted`,
  `insufficient_allowance`), `shortfall_allowance_usd`, `usage_warnings`
  (when usage evidence is missing — missing usage is **not** treated as
  zero), and `summary`. Ties go to higher intelligence, then name/provider.
  Invalid inputs or unknown `usage_state` model ids fail with a clear error.

### `usage_state` v1

`usage_state` is a portable object accepted by local evaluation of
`/api/v1/plan`, `/api/v1/allocate` and `/api/v1/route`, and by local stdio MCP
`plan_usage`, `allocate_workload` and `route_task`. Keep private usage local;
hosted public-scenario calls must omit it:

```
{
  "version": 1,
  "used_allowance_usd": {"<model_id>": <usd>},          // legacy map, retained
  "subscriptions": {
    "<provider>/<plan>": {
      "source": "provider" | "local_estimate" | "unknown",
      "coverage": "complete" | "partial" | "unknown",
      "observed_at": "<timestamp>",
      "observed_usd": <usd> | null,
      "windows": {
        "5h" | "week" | "month": {"used_pct": <pct>, "resets_at": "<timestamp>", "status": "<status>"}
      },
      "exhausted_models": ["<model_id>"]
    }
  },
  "windows": {
    "5h" | "week" | "month": {"since": "<timestamp>", "until": "<timestamp>", "used_allowance_usd": {"<model_id>": <usd>}}
  },
  "exhausted_model_ids": ["<model_id>"]
}
```

- **Precedence** (per horizon, highest first): provider-reported percentage
  for the horizon's window > `windows[window].used_allowance_usd` > the
  legacy top-level `used_allowance_usd` map. Horizon mapping: `5h` -> `5h`,
  `week` -> `week`, `month` -> `month`; custom horizons
  have no window and fall through to the legacy map.
- **Shared allowance**: a subscription's consumption fraction is
  `sum(used_i / allowance_i)` across its models (provider percentage
  overrides), so `remaining_i = allowance_i * (1 - fraction)`. The optional
  `reserve_fraction` option (`0 <= f < 1`) holds allowance back:
  `usable = max(0, remaining - f * allowance)`.
- **`exhausted_model_ids`**: models known to be exhausted (e.g. a free-tier
  limit hit) are rejected by routing even if the allowance math would allow
  them.
- Missing usage is **not** treated as zero anymore: `routeTask` reports it
  in `usage_warnings`.

### Build `usage_state` from local logs

`scripts/usage_state.py` is a stdlib-only, read-only scanner for OpenCode
(SQLite `session_message`), Codex (`sessions/**/rollout-*.jsonl`) and Claude
(`projects/**/*.jsonl`) logs. It prices tokens with the snapshot and prints
JSON whose `usage_state` can be posted directly:

```sh
python3 scripts/usage_state.py --days 7 --pretty > usage.json
# or see one-shot output:
python3 scripts/usage_state.py --days 7 | python3 -m json.tool | head
```

```sh
python3 scripts/usage_state.py --windows            # nested per-window maps; top-level used_allowance_usd = week window
python3 scripts/usage_state.py --window 5h          # single window (5h | week | month)
python3 scripts/usage_state.py --windows --go-usage # also query the official OpenCode Go usage endpoint
```

`--snapshot` defaults to `site/snapshot.json`; `--opencode-db`,
`--codex-dir`, `--claude-dir`, `--sources opencode,codex,claude`, `--since`,
`--until`, and `--days` override paths/windows. Missing sources are reported
in `sources` without failing. Unmapped models (not present in the snapshot,
e.g. OpenCode free models today) are listed per source under `unmapped` and
excluded from `used_allowance_usd`.

`--go-usage` queries the official OpenCode Go usage endpoint automatically,
using `OPENCODE_GO_API_KEY` if set, otherwise the active local OpenCode login
from the OpenCode credential store (the token is sent only to `opencode.ai`
and never printed). Failures degrade to
`coverage: unknown` plus a `provider_error` entry, with exit code 0.
Coverage per subscription: `provider` / `complete` when the Go API succeeds;
`local_estimate` / `partial` when local logs matched; `unknown` / `unknown`
with `observed_usd: null` when there is no evidence either way.

Pricing assumptions for the scanner: cache writes are billed at the input
token price; Codex `input_tokens` are split into cached (`cached_input_tokens`
→ cache-read price) and uncached input; if a snapshot row has no cache-read
price it falls back to the input price and notes `input_fallback` in
`price_notes`. `usage_state` contains whole-window spend, not
provider-enforced rolling windows; pair it with the same horizon you pass to
`/api/v1/route` or `/api/v1/plan`.

## OpenCode skill

The skill lives in `skills/paretofront/` in this repo: `SKILL.md`,
`scripts/route.py`, `scripts/usage_state.py` (a bundled copy of the collector,
kept in sync by `scripts/build_worker.py`), and
`references/usage-state.json`. Install it in OpenCode V2 via a remote skills
catalog: add `"skills": ["https://paretofront.net/skills/"]` to
`opencode.json(c)`; the catalog index at
<https://paretofront.net/skills/index.json> lists the files. Local alternative:
symlink the directory to `~/.config/opencode/skills/paretofront`.

`scripts/route.py` modes:

- `--print-usage` collects `usage_state` locally and prints only that object
  (no network except the automatic Go query, which uses `OPENCODE_GO_API_KEY`
  if set, otherwise the active local OpenCode credential).
- `--route` and `--workload` evaluate a recommendation or aggregate simulation
  with local quota and the built Worker. `--public` skips collection and sends
  only public settings to the hosted endpoint.

Collector resolution order: `$PARETOFRONT_USAGE_SCRIPT` env >
`usage_state.py` alongside `route.py` >
`~/gits/paretofront/scripts/usage_state.py`. Default subscriptions:
`$PARETOFRONT_SUBSCRIPTIONS` JSON, or `opencode-go/go` plus the detected Codex
plan when supported. Use `route.py --usage-stats` to display provider quota.

## MCP

From the repository root, build the Worker and register local stdio in OpenCode:

```sh
python3 scripts/build_worker.py
opencode mcp add paretofront --global -- node "$PWD/scripts/local_mcp.mjs"
```

The skill directs the host agent to infer the graph from one request and
dispatch ready nodes. The server validates and allocates it. No plugin is
required. `allocate_workload` requires `nodes`, even for a single step.
Remote calls must include a non-empty `subscriptions` array with an explicit
provider and plan per entry. Local stdio can infer it from quota readings.

```json
{"subscriptions":[{"provider":"openai","plan":"plus"}],"nodes":[{"tier":0,"depends_on":[]},{"tier":1,"depends_on":[]},{"tier":2,"depends_on":[0,1]}]}
```

Each node must contain exactly `tier` (0 routine, 1 judgment, 2 reasoning)
and `depends_on` (unique zero-based indices of prerequisites). Forward
references are valid. Empty graphs, cycles, self-references, missing targets
and more than 20 nodes per tier are rejected. Keep labels local. Match
`dag.nodes` to inputs by ID and dispatch `dag.waves` only after prerequisites
succeed. Refresh quota and renumber the remaining graph after each wave.

Remote MCP `https://paretofront.net/mcp` is for public scenarios only.
Use local stdio for private quota and task fields.

| Tool | Arguments | Mirrors |
| --- | --- | --- |
| `subscription_catalog` | — | `GET /api/v1/catalog` |
| `rank_models` | `subscriptions`, `horizon` or `hours`, optional `workUnits`, `tokens`, `usage_state`, `uncertainty` | `POST /api/v1/rank` |
| `plan_usage` | `subscriptions`, `horizon`, `as_of`, `usage_state`, `planned_tasks` | `POST /api/v1/plan` |
| `allocate_workload` | **`nodes`**, `units`, `floors`, `budget` or `previewQuality`, `hours`, `freeUnits`, `subscriptions`, `horizon`, `usage_state` | `POST /api/v1/allocate` |
| `route_task` | `task`, `quality_floor`, `task_units` / `task_tokens`, `subscriptions`, `horizon`, `usage_state` | `POST /api/v1/route` |

## Deployment

### Automated refresh and deploy

`.github/workflows/refresh.yml` runs:

- every 4 hours (`cron: "0 */4 * * *"`, UTC),
- on manual `workflow_dispatch`,
- on pushes to `main` touching `site/`, `worker/`, `scripts/`, `tests/`, the
  `Justfile`, or the workflow itself.

Each run fetches the live sources, validates `site/snapshot.json`, commits the
refreshed snapshot back to `main`, rebuilds `dist/worker.js`, uploads the
Worker to Cloudflare, and smoke-tests the live `/api/v1/health` (must match
the new snapshot's `fetched_at`) and `/api/v1/rank`. Pushes made by the
workflow's `GITHUB_TOKEN` do not re-trigger the workflow.

```mermaid
flowchart TD
  push["push to main<br/>(site/ worker/ scripts/ tests/ Justfile)"] --> run
  sched["cron every 4h (UTC) + workflow_dispatch"] --> run
  subgraph GH["GitHub Actions — refresh.yml"]
    run["checkout main"] --> fetch["build_snapshot.py<br/>fetch AA + Go + Codex pricing"]
    fetch --> validate["validate site/snapshot.json"]
    validate --> commitb["commit refreshed snapshot back to main"]
    commitb --> build["build_worker.py → dist/worker.js"]
    build --> deploy{"Cloudflare secrets set?"}
    deploy -->|"yes"| cf["deploy_cloudflare.py<br/>upload Worker (--no-domains)"]
    deploy -->|"no"| warn["warn: deploy skipped"]
    cf --> smoke["smoke test live paretofront.net<br/>/api/v1/health fetched_at match + /api/v1/rank"]
  end
  smoke --> live["live site + API updated"]
```

Repository Actions secrets (Settings → Secrets and variables → Actions):

```sh
AA_KEY=…                    # Artificial Analysis Data API key (x-api-key)
CLOUDFLARE_API_TOKEN=…
CLOUDFLARE_ACCOUNT_ID=…
```

The token needs **Account → Workers Scripts: Edit** for routine uploads
(the workflow passes `--no-domains`, so custom domains are only managed by a
manual deploy). If the secrets are absent, the refresh job still commits the
snapshot and warns that deployment was skipped.

### Manual deploy

1. Refresh the snapshot (needs network and `AA_KEY`):

   ```sh
   set -a; . ~/.config/paretofront/aa.env; set +a
   python3 scripts/build_snapshot.py --output site/snapshot.json
   # or: just refresh
   ```

2. Generate the Worker bundle `dist/worker.js` from `site/` + snapshot:

   ```sh
   python3 scripts/build_worker.py
   # or: just build
   ```

3. Provide Cloudflare credentials in `~/.config/paretofront/cloudflare.env`
   (not committed):

   ```sh
   CLOUDFLARE_API_TOKEN=…
   CLOUDFLARE_ACCOUNT_ID=…
   ```

4. Deploy:

   ```sh
   just deploy   # python3 scripts/deploy_cloudflare.py
   ```

   The deploy reads the env file above and uploads `dist/worker.js` as the
   `paretofront.net` Worker, which serves both the static site and the API.
   It also attaches `paretofront.net` / `www.paretofront.net`; the automated
   workflow uses `--no-domains` and only rotates the uploaded bundle.

## Repo layout

```
site/
  snapshot.json   generated model snapshot (schema v1)
  core.js         ParetoCore: rankModels / planUsage / routeTask / subscriptionCatalog (+ uncertainty)
  capacity.js     workload planner: pool capacity from core rows
  allocator.js    workload planner: approximate plan frontier and allocation
  planner.js      browser-only workload planner UI and local state
  planner.css     workload planner styling
  index.html      static site (served by the Worker)
  math.html       math and uncertainty model documentation page
  styles.css
  app.js
scripts/
  build_snapshot.py    fetch Go + AA sources -> site/snapshot.json
  usage_state.py       scan local OpenCode/Codex/Claude logs -> usage_state JSON
  build_worker.py      site/ + snapshot -> dist/worker.js
  deploy_cloudflare.py upload dist/worker.js via Cloudflare API
worker/
  worker.js       Worker source template inputs (API + MCP + static)
tests/
  test_snapshot.py   pytest: snapshot builder + committed snapshot sanity
  test_usage_state.py pytest: local usage scanner + window/pricing rules
  test_core.html     browser harness for site/core.js
dist/             generated Worker bundle (gitignored)
Justfile          task recipes (just)
.github/
  workflows/refresh.yml  scheduled snapshot refresh + Cloudflare deploy
```
