---
name: ParetoFront
description: Route a task to a model given a quality floor and remaining subscription quota, plan a multi-chunk workload, check usage/quota, and explain a routing choice. Use when choosing which subscribed model to run a task on, planning several chunks of work, checking remaining allowance, or explaining why a model was recommended.
---

# ParetoFront

ParetoFront (https://paretofront.net) allocates work across subscriptions you
already pay for. Use the local stdio MCP server for all private planning.

## Local stdio MCP

Never ask the user to classify or break down work. Infer a DAG locally from
one request, keeping a local map of node indices to tasks. Keep all prompt
text, code, chunk descriptions, labels and mappings on the local machine.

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

For remaining allowance or `usage_stats`, run from the skill directory:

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

## Workload planning with `allocate_workload`

Call `allocate_workload` before dispatching work. The tool requires `nodes`,
even for one indivisible task. Every node must contain only `tier` and
`depends_on`; use `[]` for independent work. The remote MCP also requires
non-empty `subscriptions` with explicit provider and plan IDs. Use the user's
selected plans, never guessed defaults. Only local stdio can infer omitted
subscriptions. Example public scenario:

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
reasoning, with default AA floors `[32, 38, 43]`. `units` is per-tier AA units.
Never include task text or descriptions in node or workload fields.

There is no default budget:

- **Omit `budget`** for an AA list-price preview across the subscriptions.
  `previewQuality` is `0`–`100` (default `0`) and selects a max-coverage,
  list-price proxy plan; it is rejected when `budget` is provided.
- **Provide explicit `budget`** for subscription-budget planning.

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

Dispatch only ready, assigned nodes using the host's subagents. Parallelize
independent work. Never treat a failed prerequisite as complete. After each
wave, use results locally to revise the remaining DAG, remove successful nodes
and their edges, renumber indices and replan with fresh quota. Stop if no work
is ready and explain the blocker. No plugin is required.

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

- Never send prompt text, chunk descriptions, code, per-piece mappings, labels,
  raw logs, tokens or credentials to hosted ParetoFront services.
- Use the local stdio MCP for private inputs; minimal hosted fallback calls may
  carry only public scenario settings without usage or labels.
- Never embed `usage_state`, DAG nodes/labels or raw job details in
  `scenario_url`; never invent missing usage.
