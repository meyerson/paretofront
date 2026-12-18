---
name: ParetoFront
description: Route a task to a model given a quality floor and remaining subscription quota, plan a multi-chunk workload, check usage/quota, and explain a routing choice. Use when choosing which subscribed model to run a task on, planning several chunks of work, checking remaining allowance, or explaining why a model was recommended.
---

# ParetoFront

ParetoFront (https://paretofront.net) ranks models by quality versus
remaining subscription allowance. Prefer its `route_task` MCP tool, or the
bundled `scripts/route.py` helper (HTTP `POST https://paretofront.net/api/v1/route`).
For multi-chunk jobs use the `allocate_workload` MCP tool, or the helper's
`--workload` mode (HTTP `POST https://paretofront.net/api/v1/allocate`).
Other MCP tools: `rank_models`, `plan_usage`, `subscription_catalog`.

## Workflow

1. **Infer the work locally; never ask the user to classify it.** Decompose
   the user's job into chunks yourself and estimate each chunk's difficulty
   and AA units locally using this rubric:

   | Difficulty | Default AA floor | Use for |
   | --- | --- | --- |
   | `routine` | 32 | mechanical, low-ambiguity steps (rename, format, extract, small edits) |
   | `judgment` | 38 | some judgment or tradeoffs (review, tests, feature work, bug fixes, small design choices) |
   | `reasoning` | 43 | open-ended reasoning (planning, architecture, diagnosis, races, security, complex debugging) |

   AA units measure task size: `1.0` is one standard Artificial Analysis
   task; larger or multi-step chunks take proportionally more units, tiny
   chunks less. Estimate a representative AA-unit value for each difficulty
   tier (`units[easy/medium/hard]`) and count chunks per tier (`counts`).

   Defaults are recalibrated for AA 5.1. **Never ask the user to classify chunks
   or provide AA floors.** Make those
   calls yourself and state your assumptions briefly. Honor explicit user
   overrides for counts, units, floors, budget, hours, horizon, subscriptions
   or a named model instead of overriding them.

   **Keep the per-piece mapping local.** Record chunk IDs/short labels, their
   assigned tier and units only on the local machine. Never put chunk
   descriptions, prompt text, code or the mapping in a tool flag or HTTP
   request; send only the aggregate counts/units/floors.

2. **Get usage_state (and keep usage-stats intact).** Prefer the bundled
   helper:

   ```sh
   python3 scripts/route.py --print-usage
   ```

   This runs the local collector `scripts/usage_state.py` and prints only the
   `usage_state` object. Go quota is fetched automatically: the collector's
   `--go-usage` mode queries authoritative OpenCode Go usage from
   `https://opencode.ai/inference/go/v1/usage` with `OPENCODE_GO_API_KEY`
   if set, otherwise the active local OpenCode login (credential store).
   The token is sent only to `opencode.ai`, never to ParetoFront, and
   must never be printed.

   For “how much quota is left?” or `usage_stats`, run
   `python3 scripts/route.py --usage-stats`. It prints the existing
   subscription/window quota table. Codex supplies ChatGPT quota through its
   signed-in app-server. Each percentage is specific to the displayed window;
   missing provider readings are unknown.

   If the script is unavailable, ask the user for their remaining allowances
   manually. **Never invent usage.** Missing data must be reported as
   `unknown`, not estimated silently. A usable `usage_state` is version 1
   (see `references/usage-state.json`): `version`, `used_allowance_usd`
   (legacy, keyed by model), `subscriptions{provider/plan: {source, coverage,
   observed_at, observed_usd, windows}}`, and `windows`.

3. **Plan a multi-chunk workload with `--workload`.** Pass only your inferred
   aggregate JSON object with optional floors:

   ```sh
   python3 scripts/route.py --workload \
     '{"counts":[10,0,2],"units":[1,1,1]}' \
     --budget 1.00 --hours 8 --horizon week \
     --subscriptions '[{"provider":"opencode-go","plan":"go"}]'
   ```

   The object accepts only `counts` and `units` (three difficulty tiers:
   routine, judgment, reasoning) plus an optional `floors` array; omitted
   floors default to `[32, 38, 43]`. `--budget` defaults to `1.00` (amortized
   USD cap, not new cash), `--hours` defaults to `8` (deadline from now) and
   `--horizon` defaults to `week`. The helper validates every field and the
   subscription list, rejects unknown keys, runs the current local collector,
   filters `usage_state` to the requested subscriptions, and POSTs **only**
   the validated aggregate
   `{counts, units, floors, budget, hours, subscriptions, horizon, usage_state}`
   to `https://paretofront.net/api/v1/allocate`. It prints response JSON
   `{settings, plan, notes, next, scenario_url}`.

   The returned `scenario_url` encodes only scenario settings/workload and
   **excludes private usage** (`usage_state` stays local and is never added to
   the link). Do not append usage data to the link yourself.

4. **Route a single task with `--route`.** For one short generic label, let
   the helper infer the floor and AA units locally instead of using a fixed
   default; explicit flags always override:

   ```sh
   python3 scripts/route.py --route \
     --task planning --horizon week \
     --subscriptions '[{"provider":"opencode-go","plan":"go"}]'
   ```

   `--task` is a short generic label only (e.g. `code-edit`, `review`,
   `planning`), never prompt text. Labels are mapped locally to the rubric
   floors (routine 32, judgment 38, reasoning 43) and a standard AA-unit
   estimate. `--quality-floor` and `--task-units` explicitly override the
   inferred values. The helper then POSTs to `/api/v1/route`.

   Pass only subscriptions the user actually has. Defaults from
   `PARETOFRONT_SUBSCRIPTIONS` (JSON) apply when `--subscriptions` is omitted.

5. **Present the result transparently:**
   - For `--route`: model; quality vs the floor; remaining allowance and its
     source (`provider`, local estimate, or `unknown`); effective cost per
     task; one alternative; and any `usage_warnings` or rejected reasons
     returned. If coverage is unknown, say so.
   - For `--workload`: summarize `settings`, the selected `plan` rows (model,
     per-tier `counts`, cost, burn/capacity, covered vs uncovered pieces),
     `notes`, `next`, and the `scenario_url`.
   - **Map rows back to the original chunks locally.** Each plan row has
     `counts` for `[routine, judgment, reasoning]`; use your local chunk
     mapping to list which original chunks (by local ID/short name) that row
     covers, and explicitly identify any uncovered chunks or suggested `next`
     upgrades. Never send the descriptions or mapping to the service.
   - **Explain quota differences.** Different subscriptions/windows show
     different remaining quota because coverage differs: provider-reported
     readings (e.g. Codex 5h/week percentages or authoritative Go usage) vs
     partial local estimates vs `unknown`; Go has per-model 5h/weekly/monthly
     caps with resets, while ChatGPT plans have unpublished dollar allowance;
     shared pools split capacity across models; and `usage_state` was filtered
     to the user's subscription bundle. Do not invent missing allowances; call
     out unknown/provisional pools from `notes`.

6. **Honor an explicit user model choice.** If the user names a model, use
   it; never override silently. Flag quota/quality concerns, then comply.

## Privacy rules

- **Never send prompt text, chunk descriptions, code, per-piece mappings, or
  raw logs to ParetoFront.** For `--route` use a short generic label only;
  for `--workload` send only the validated aggregate keys
  `{counts, units, floors, budget, hours, subscriptions, horizon, usage_state}`
  and reject unknown keys.
- Never upload raw logs or tokens. `usage_state` contains only aggregates
  (per-model USD used, per-subscription observed USD and window percentages).
- The scenario link returned by `/api/v1/allocate` excludes private usage;
  never embed `usage_state` or raw job details in it.
- The Go token (`OPENCODE_GO_API_KEY` if set, otherwise the active local
  OpenCode login from the credential store) is used only against
  `opencode.ai` and must never be printed, logged, or sent to ParetoFront.
