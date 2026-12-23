---
name: ParetoFront
description: Route a task to a model given a quality floor and remaining subscription quota, plan a multi-chunk workload, check usage/quota, and explain a routing choice. Use when choosing which subscribed model to run a task on, planning several chunks of work, checking remaining allowance, or explaining why a model was recommended.
---

# ParetoFront

ParetoFront (https://paretofront.net) allocates work across subscriptions you
already pay for. Use the OpenCode plugin for remote allocation when installed;
use local stdio MCP for private jobs or local estimates.

## OpenCode plugin

The installed plugin needs no second MCP registration. It exposes:

- `usage_stats`: takes no arguments and reads local usage/quota only.
- `pareto_allocate`: requires `nodes`; its only optional arguments are `hours`,
  `tokens`, `previewQuality`, `units`, `floors`, and `subscriptions`
  (`[{"provider":"openai","plan":"plus"}]`). It refreshes local usage on every
  call and forwards only the anonymous DAG plus selected providers' quota
  percentages, reset times and observation times to hosted `allocate_workload`.

When supplied, subscriptions must be the user's selected plans, never guessed
defaults. Neither tool sends raw `usage_state`, user/prompt text, code, labels,
mappings or job details. Allocation does not dispatch work.

## Local stdio MCP

Never ask the user to classify or break down work. Infer the DAG locally from
one request. Keep all prompt text, code, chunk descriptions, labels and mappings
on the local machine.

From the ParetoFront repository, build and run the local server (Node 18+):

```sh
python3 scripts/build_worker.py
node scripts/local_mcp.mjs
```

The local MCP auto-runs the local usage collector and infers the user's
subscriptions from that usage state. It evaluates against the local worker and
snapshot; private details never leave the machine. Do not send private details
to the hosted service.

## Usage and quota (`usage_stats`)

With the plugin, call `usage_stats` with no arguments. Without it, run from the
skill directory:

```sh
python3 scripts/route.py --usage-stats
```

This prints each subscription/window's used and remaining percentage, reset
time and source from the local collector. Provider-reported readings (OpenCode
Go usage and Codex/ChatGPT percentages) differ from partial local estimates and
`unknown`; report missing data as `unknown` and never invent allowances. The Go
token is used only against `opencode.ai` and must never be printed, logged, or
sent to ParetoFront. For the raw local object, `python3 scripts/route.py
--print-usage` prints only `usage_state` v1 (`version`, `used_allowance_usd`,
`subscriptions`, `windows`).

## Ranking (`rank_models`)

Local/direct `rank_models` calls `ParetoCore.accessibleRank`. Effective
subscription cost is the subscription fee prorated to `hours` divided by
usable capacity by that deadline. `hours` defaults to the selected `horizon`
and changes both fee and capacity; resets exactly at the deadline do not count.
`workUnits` (default `1`) is the nominal workload a known-capacity model must
fit to enter the deterministic frontier.

An optional per-work-unit estimate is
`tokens: {"input":1000,"output":200,"cached":100,"messages":2}`. `input`
excludes cached reads. Token prices replace the AA-task normalization for
dollar-metered capacity; there is no fixed token-to-task or token-to-message
conversion. Without `tokens`, one unit is one AA task on Go and other
dollar-metered rows, or one local-message proxy on Plus. `messages` is
optional, but required to estimate Plus whenever `tokens` is supplied.

## Workload planning (`pareto_allocate` / `allocate_workload`)

Use plugin `pareto_allocate` when installed; otherwise call `allocate_workload`
before dispatching. Both require `nodes`, even for one indivisible task. Induce
only meaningful, testable milestones. Make independent nodes siblings, including
independent review preparation. Add edges for actual prerequisites, shared-write
ordering and true joins; avoid artificial global barriers.

Every node must contain only `tier` and `depends_on`; use `[]` for independent
work. Direct remote MCP calls also require non-empty `subscriptions` with
explicit provider and plan IDs. Use the user's selected plans, never guessed
defaults. Example public scenario:

```json
{
  "subscriptions": [{"provider": "openai", "plan": "plus"}],
  "nodes": [
    {"tier": 0, "depends_on": []},
    {"tier": 1, "depends_on": []},
    {"tier": 2, "depends_on": [0, 1]}
  ],
  "units": [1, 1, 1]
}
```

`depends_on` lists unique zero-based indices of other nodes. Forward references
are allowed; cycles are rejected. Use at most 20 nodes per tier.
Tiers are `0` routine, `1` judgment, `2`
reasoning, with default AA floors `[32, 38, 43]`. `units` is per-tier work
units. The optional `tokens` object has the same per-work-unit meaning as for
`rank_models`; it does not convert tokens into a fixed number of AA tasks or
Plus messages. Never include task text or descriptions in node or workload
fields.

For local/direct `allocate_workload`, there is no default budget:

- **Omit `budget`** to maximize coverage at effective subscription cost.
  `previewQuality` is `0`–`100` (default `0`) and moves between efficiency and
  quality among maximum-coverage plans; it is rejected when `budget` is
  provided. Unknown paid capacity is conditional, not an AA-list-price proxy.
- **Provide explicit `budget`** to cap amortized subscription cost.

ChatGPT Plus point capacity uses the geometric midpoint of each published
local-message range per shared 5-hour window. Sensitivity sampling is
log-uniform across each range, with one draw shared by Plus models in that
pool. The weekly cap is unknown. For both ranking and allocation, `hours`
sets fee proration and usable capacity; the deadline is exclusive, so a reset
exactly at the deadline contributes nothing.

## Presenting workload results

Map results back to your local labels and show:

- the local labeled DAG, `dag.waves` (wave order) and each `dag.nodes[i]`'s
  `model_id` (`null` means blocked/uncovered);
- the selected plan rows, quota burn (row burn/capacity), `conditional`, `next`
  upgrade and notes;
- `frontier` entries `{cost, quality, covered}` and `selected_index` as a
  zero-based index into `frontier` (or `null`);
- `scenario_url`, which contains aggregate settings only and excludes usage and
  the DAG (never append private usage, labels or DAG details yourself).

Allocation never dispatches automatically. Dispatch only `dag.ready_now` using
the host's subagents. `dag.waves` describes dependencies, not current capacity.
For `dag.deferred`, refresh and replan after quota resets or change plans.
Parallelize independent work. After each completed
wave, remove only successful nodes and their edges, renumber indices while preserving the
local ID-to-task mapping, then replan the entire unfinished DAG with fresh
quota, remaining hours and unspent budget. Never drop or
complete failed prerequisites; keep their dependents blocked. Stop if no work is
ready and explain the blocker.

Where provider, window and source are comparable, compare observed quota before
and after. Do not attribute changes solely to this workload; concurrent traffic
may contribute.

For an aggregate simulation only, the CLI uses `/api/v1/allocate` locally:
`python3 scripts/route.py --workload '{"counts":[10,0,2],"units":[1,1,1]}' --hours 8`.
Add `--budget 1.00` only for explicit subscription budgeting. `--public` skips
private usage. Explain quota differences if the shared link gives another split.

## Single-task routing

For one short generic label, use the local MCP `route_task` (or
`python3 scripts/route.py --route --task planning --horizon week`). Infer the
floor and AA units locally from the rubric (routine 32, judgment 38, reasoning
43; explicit overrides win). Send only a generic label such as `code-edit`,
`review` or `planning` — never prompt text. Present the recommended model,
quality vs floor, remaining allowance/source (`provider`, local estimate or
`unknown`), effective cost per task, an alternative, and any warnings/rejected
reasons.

Honor an explicit user model choice without overriding it silently; flag quota
or quality concerns, then comply. Pass only subscriptions the user actually has
(explicit flags override inferred/`PARETOFRONT_SUBSCRIPTIONS` defaults).

## Privacy rules

- Never send prompt text, raw `usage_state`, chunk descriptions, code,
  per-piece mappings, labels, raw logs, authentication tokens, credentials or
  raw job details to hosted ParetoFront services. Plugin calls may contain only
  the documented anonymous DAG, numeric token estimates and aggregate
  quota/timing fields.
- Use local stdio MCP for private inputs; minimal non-plugin hosted fallback
  calls may carry only public scenario settings without usage or labels.
- Never embed `usage_state`, DAG nodes/labels or raw job details in
  `scenario_url`; never invent missing usage.
