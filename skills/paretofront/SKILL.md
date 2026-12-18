---
name: ParetoFront
description: Route a task to a model given a quality floor and remaining subscription quota, check usage/quota, and explain a routing choice. Use when choosing which subscribed model to run a task on, checking remaining allowance, or explaining why a model was recommended.
---

# ParetoFront

ParetoFront (https://paretofront.net) ranks models by quality versus
remaining subscription allowance. Prefer its `route_task` MCP tool, or the
bundled `scripts/route.py` helper (HTTP `POST https://paretofront.net/api/v1/route`).
Other MCP tools: `rank_models`, `plan_usage`, `subscription_catalog`.

## Workflow

For `usage_stats` or “how much quota is left?”, run `python3 scripts/route.py --usage-stats`.
Codex supplies ChatGPT quota through its signed-in app-server. Each percentage
is specific to the displayed window; missing provider readings are unknown.

1. **Clarify / accept inputs.** Confirm a short generic task label (e.g.
   `code-edit`, `planning`, `review`), a quality floor (default 40 for
   execution, 47 for planning), a horizon (default `week`), and any
   reservations (allowance to keep back, e.g. `reserve_fraction`).
   Accept values the user already stated; do not interrogate for defaults.

2. **Get usage_state.** Prefer the bundled helper:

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

   If the script is unavailable, ask the user for their remaining allowances
   manually. **Never invent usage.** Missing data must be reported as
   `unknown`, not estimated silently. A usable `usage_state` is version 1
   (see `references/usage-state.json`): `version`, `used_allowance_usd`
   (legacy, keyed by model), `subscriptions{provider/plan: {source, coverage,
   observed_at, observed_usd, windows}}`, and `windows`.

3. **Route.** Call ParetoFront `route_task` (MCP), or let the helper POST:

   ```sh
   python3 scripts/route.py --route \
     --task code-edit --quality-floor 40 --horizon week --task-units 1 \
     --subscriptions '[{"provider":"opencode-go","plan":"go"}]'
   ```

   Pass only subscriptions the user actually has. Defaults from
   `PARETOFRONT_SUBSCRIPTIONS` (JSON) apply when `--subscriptions` is omitted.

4. **Present the recommendation transparently:** model; quality vs the floor;
   remaining allowance and its source (`provider`, local estimate, or
   `unknown`); effective cost per task; one alternative; and any
   `usage_warnings` or rejected reasons returned. If coverage is unknown,
   say so.

5. **Honor an explicit user model choice.** If the user names a model, use
   it; never override silently. Flag quota/quality concerns, then comply.

## Privacy rules

- **Never send prompt text to ParetoFront.** The task is a short generic
  label only (e.g. `code-edit`), never the user's actual prompt, code, or
  content.
- Never upload raw logs or tokens. `usage_state` contains only aggregates
  (per-model USD used, per-subscription observed USD and window percentages).
- The Go token (`OPENCODE_GO_API_KEY` if set, otherwise the active local
  OpenCode login from the credential store) is used only against
  `opencode.ai` and must never be printed, logged, or sent to ParetoFront.
