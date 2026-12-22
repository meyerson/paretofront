#!/usr/bin/env python3
"""ParetoFront routing helper: collect usage_state, route one task, or plan a workload.

Stdlib only. Modes:
  --print-usage   Run the local usage_state collector and print only the
                  usage_state object (normalized to version 1).
  --route         Infer a generic task's difficulty locally, collect
                  usage_state, POST it to the ParetoFront route endpoint, and
                  print the recommendation, top feasible entries, usage
                  warnings and rejected reasons.
  --workload      Validate an inferred workload aggregate, collect
                  usage_state, POST only aggregate settings to the ParetoFront
                  allocate endpoint, and print the returned scenario JSON.
                  If usage_state is present, the request runs against the local
                  worker bundle (dist/worker.js) instead of the network.
  --usage-stats   Print subscription quota windows from collected usage_state.

The collector is located via $PARETOFRONT_USAGE_SCRIPT, a usage_state.py
next to this script, or ~/gits/paretofront/scripts/usage_state.py.
Never prints tokens or secrets; task labels must stay generic and workload
descriptions/mappings must stay local. Actual remote requests never include
usage_state or task labels; pass --public to explicitly request a public
scenario without private usage.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DEFAULT_ROUTE_URL = "https://paretofront.net/api/v1/route"
DEFAULT_ALLOCATE_URL = "https://paretofront.net/api/v1/allocate"
DEFAULT_SUBSCRIPTIONS = [
    {"provider": "opencode-go", "plan": "go"},
]
HTTP_TIMEOUT_SECONDS = 15
COLLECTOR_TIMEOUT_SECONDS = 120
LOCAL_WORKER_TIMEOUT_SECONDS = 120
LOCAL_WORKER_ORIGIN = "https://paretofront.net"
ROUTE_ENDPOINT_PATH = "/api/v1/route"
ALLOCATE_ENDPOINT_PATH = "/api/v1/allocate"

# Difficulty rubric shared by the skill and the local label classifier.
TIER_ROUTINE = "routine"
TIER_JUDGMENT = "judgment"
TIER_REASONING = "reasoning"
TIER_FLOORS = {
    TIER_ROUTINE: 32,
    TIER_JUDGMENT: 38,
    TIER_REASONING: 43,
}
DEFAULT_WORKLOAD_COUNTS = [10, 0, 2]
DEFAULT_WORKLOAD_UNITS = [1, 1, 1]
DEFAULT_WORKLOAD_FLOORS = [32, 38, 43]
DEFAULT_WORKLOAD_HOURS = 8
DEFAULT_TASK_LABEL = "code-edit"
HORIZON_CHOICES = ("5h", "week", "month")
WORKLOAD_INPUT_KEYS = frozenset({"counts", "units", "floors"})
ALLOCATE_PAYLOAD_KEYS = (
    "counts",
    "units",
    "floors",
    "budget",
    "hours",
    "subscriptions",
    "horizon",
    "usage_state",
)
ALLOCATE_RESPONSE_KEYS = (
    "settings",
    "plan",
    "notes",
    "next",
    "scenario_url",
    "basis",
    "frontier",
    "selected_index",
    "conditional",
)
PRIVATE_PAYLOAD_KEYS = ("usage_state", "task")
SUBSCRIPTION_KEYS = frozenset({"provider", "plan", "monthly_usd", "weekly_allowance_usd"})
PRIVATE_SCENARIO_QUERY_KEYS = frozenset({
    "usage_state",
    "usage",
    "used_allowance_usd",
    "windows",
    "exhausted_model_ids",
})
MAX_COUNT_PER_TIER = 20

_REASONING_TOKENS = frozenset({
    "reasoning", "plan", "planning", "design", "architecture", "architect",
    "debug", "diagnose", "diagnosis", "investigate", "investigation",
    "root", "cause", "race", "concurrency", "security", "audit", "research",
    "strategy", "optimize", "optimise", "optimization", "optimisation",
    "migration", "proof", "prove", "theorem", "complex", "hard", "tradeoff",
    "tradeoffs", "system", "systems",
})
_JUDGMENT_TOKENS = frozenset({
    "judgment", "judgement", "review", "test", "testing", "feature",
    "implement", "implementation", "refactor", "analyze", "analyse", "analysis",
    "compare", "evaluate", "evaluation", "fix", "bugfix", "patch", "build",
    "develop", "draft", "write",
})
_ROUTINE_TOKENS = frozenset({
    "routine", "mechanical", "simple", "trivial", "format", "lint", "rename",
    "extract", "search", "lookup", "list", "summarize", "summary", "translate",
    "translation", "edit", "boilerplate", "cleanup", "clean", "sort", "typo",
    "grep", "commit", "tag", "copy", "move", "delete", "remove",
})
_LARGE_SCOPE_TOKENS = frozenset({
    "multi", "large", "big", "epic", "suite", "migration", "project",
    "comprehensive", "extensive", "full",
})
_SMALL_SCOPE_TOKENS = frozenset({
    "tiny", "quick", "small", "single", "minor", "one-liner", "oneliner",
})


def find_collector() -> Path | None:
    """Locate usage_state.py; an explicit env path that is missing is an error."""
    env_path = os.environ.get("PARETOFRONT_USAGE_SCRIPT")
    if env_path:
        path = Path(env_path).expanduser()
        if path.is_file():
            return path
        print(
            f"route.py: PARETOFRONT_USAGE_SCRIPT points to a missing file: {path}",
            file=sys.stderr,
        )
        return None
    alongside = Path(__file__).resolve().parent / "usage_state.py"
    if alongside.is_file():
        return alongside
    repo_path = Path.home() / "gits" / "paretofront" / "scripts" / "usage_state.py"
    if repo_path.is_file():
        return repo_path
    return None


def require_collector() -> Path:
    collector = find_collector()
    if collector is None:
        print(
            "route.py: no usage_state.py collector found. Set "
            "PARETOFRONT_USAGE_SCRIPT to its path, place it next to this "
            "script, or install it at ~/gits/paretofront/scripts/usage_state.py. "
            "Without a collector, provide remaining allowances manually.",
            file=sys.stderr,
        )
        raise SystemExit(2)
    return collector


def run_collector(collector: Path, extra_args: list[str]) -> dict:
    """Run the collector and return its parsed JSON output."""
    cmd = [sys.executable, str(collector), *extra_args]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=COLLECTOR_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        print("route.py: usage_state collector timed out", file=sys.stderr)
        raise SystemExit(1) from None
    except OSError as exc:
        print(f"route.py: could not run collector {collector}: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if proc.stderr.strip():
        print(proc.stderr.strip(), file=sys.stderr)
    if proc.returncode != 0:
        print(
            f"route.py: collector exited {proc.returncode}: {' '.join(cmd)}",
            file=sys.stderr,
        )
        raise SystemExit(1)
    try:
        parsed = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        print(f"route.py: collector output is not JSON: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if not isinstance(parsed, dict):
        print("route.py: collector output must be a JSON object", file=sys.stderr)
        raise SystemExit(1)
    return parsed


def normalize_usage_state(collector_output: dict) -> dict:
    """Extract usage_state, upgrading a legacy collector payload to v1."""
    usage_state = collector_output.get("usage_state")
    if isinstance(usage_state, dict):
        state = dict(usage_state)
    elif collector_output.get("version") == 1 or "used_allowance_usd" in collector_output:
        state = dict(collector_output)
    else:
        print(
            "route.py: collector output has no usage_state object",
            file=sys.stderr,
        )
        raise SystemExit(1)
    if state.get("version") == 1:
        return state
    # Legacy collector: only used_allowance_usd. Preserve it verbatim and wrap
    # it in the v1 envelope with no invented per-subscription coverage.
    normalized = {
        "version": 1,
        "used_allowance_usd": state.get("used_allowance_usd") or {},
        "subscriptions": state.get("subscriptions") or {},
        "windows": state.get("windows") or {},
    }
    generated_at = collector_output.get("generated_at") or state.get("generated_at")
    if generated_at:
        normalized["generated_at"] = generated_at
    return normalized


def strip_zero_usage_entries(usage_state: dict) -> dict:
    """Return a copy with zero-valued used_allowance_usd entries removed.

    Older deployed catalogs reject unknown free-model ids (e.g. a free
    model at 0.0) with HTTP 400; zero entries are uninformative, so
    dropping them client-side is safe for both old and new cores.
    """
    stripped = dict(usage_state)
    used = stripped.get("used_allowance_usd")
    if isinstance(used, dict):
        stripped["used_allowance_usd"] = {
            model_id: value
            for model_id, value in used.items()
            if not (isinstance(value, (int, float)) and not isinstance(value, bool) and value == 0)
        }
    windows = stripped.get("windows")
    if isinstance(windows, dict):
        stripped_windows = {}
        for window_name, window in windows.items():
            if isinstance(window, dict):
                window = dict(window)
                window_used = window.get("used_allowance_usd")
                if isinstance(window_used, dict):
                    window["used_allowance_usd"] = {
                        model_id: value
                        for model_id, value in window_used.items()
                        if not (
                            isinstance(value, (int, float))
                            and not isinstance(value, bool)
                            and value == 0
                        )
                    }
            stripped_windows[window_name] = window
        stripped["windows"] = stripped_windows
    return stripped


def filter_usage_state_to_subscriptions(usage_state: dict, subscriptions: list) -> dict:
    """Return a copy with usage_state.subscriptions limited to the bundle.

    The collector reports every provider with local evidence (e.g.
    opencode/free), but the core rejects subscription keys outside the
    requested bundle with HTTP 400. Dropping out-of-bundle entries
    client-side keeps --route working with the default bundle.
    """
    filtered = dict(usage_state)
    subs = filtered.get("subscriptions")
    if isinstance(subs, dict):
        allowed = {
            f"{item.get('provider')}/{item.get('plan')}"
            for item in subscriptions
            if isinstance(item, dict) and item.get("provider") and item.get("plan")
        }
        filtered["subscriptions"] = {
            key: value for key, value in subs.items() if key in allowed
        }
        providers = {item["provider"] for item in subscriptions}
        def included(model_id):
            return model_id.partition("/")[0] in providers
        def keep_models(values):
            return {key: value for key, value in values.items() if included(key)}
        if "used_allowance_usd" in filtered:
            filtered["used_allowance_usd"] = keep_models(filtered["used_allowance_usd"])
        if "windows" in filtered:
            filtered["windows"] = {
                key: {**window, "used_allowance_usd": keep_models(window["used_allowance_usd"])}
                if "used_allowance_usd" in window else window
                for key, window in filtered["windows"].items()
            }
        if "exhausted_model_ids" in filtered:
            filtered["exhausted_model_ids"] = [k for k in filtered["exhausted_model_ids"] if included(k)]
    return filtered


def collect_usage_state() -> dict:
    collector = require_collector()
    # Always ask for Go usage: the collector falls back to the local
    # OpenCode credential when OPENCODE_GO_API_KEY is unset.
    extra_args = ["--windows", "--go-usage"]
    try:
        output = run_collector(collector, extra_args)
    except SystemExit as exc:
        # Older collectors reject --windows/--go-usage (exit 2 from argparse).
        # Retry without the v1 flags so legacy installs still work, and note
        # on stderr that provider Go usage was not collected this run.
        if exc.code != 1:
            raise
        print(
            "route.py: collector does not support --windows/--go-usage; "
            "retrying without them (local estimate only)",
            file=sys.stderr,
        )
        output = run_collector(collector, [])
    return normalize_usage_state(output)


def parse_subscriptions(raw: str | None, usage_state=None) -> list:
    detected = next((key.split("/", 1)[1] for key, entry in
                     (usage_state or {}).get("subscriptions", {}).items()
                     if key.startswith("openai/") and entry.get("source") == "provider"), None)
    text = raw if raw is not None else os.environ.get("PARETOFRONT_SUBSCRIPTIONS")
    if text is None:
        bundle = [dict(item) for item in DEFAULT_SUBSCRIPTIONS]
        if detected in {"plus", "go", "free", "pro-100", "pro-200", "pro-500"}:
            bundle.append({"provider": "openai", "plan": detected})
        return bundle
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        print(f"route.py: --subscriptions is not valid JSON: {exc}", file=sys.stderr)
        raise SystemExit(2) from None
    if not isinstance(parsed, list) or not parsed:
        print(
            "route.py: --subscriptions must be a non-empty JSON list",
            file=sys.stderr,
        )
        raise SystemExit(2)
    for index, item in enumerate(parsed):
        if (
            not isinstance(item, dict)
            or not item.get("provider")
            or not item.get("plan")
        ):
            print(
                f"route.py: --subscriptions[{index}] must be an object with "
                "provider and plan",
                file=sys.stderr,
            )
            raise SystemExit(2)
        if item["provider"] == "openai" and detected and item["plan"] != detected:
            raise SystemExit(f"Configured OpenAI plan {item['plan']} differs from Codex plan {detected}")
    return parsed


def _is_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _require_number(value, name: str) -> float:
    if not _is_number(value):
        raise ValueError(f"{name} must be a finite number")
    return value


def _require_budget(value) -> float:
    budget = _require_number(value, "--budget")
    if budget < 0:
        raise ValueError("--budget must be >= 0")
    return budget


def _require_hours(value) -> float:
    hours = _require_number(value, "--hours")
    if hours <= 0:
        raise ValueError("--hours must be > 0")
    return hours


def _tokenize_label(label: str) -> set[str]:
    return {token for token in re.split(r"[^a-z0-9]+", str(label or "").lower()) if token}


def classify_task_label(label: str) -> str:
    """Classify a short generic task label into routine/judgment/reasoning."""
    tokens = _tokenize_label(label)
    if TIER_ROUTINE in tokens:
        return TIER_ROUTINE
    if TIER_JUDGMENT in tokens or "judgement" in tokens:
        return TIER_JUDGMENT
    if TIER_REASONING in tokens:
        return TIER_REASONING
    if tokens & _REASONING_TOKENS:
        return TIER_REASONING
    if tokens & _JUDGMENT_TOKENS:
        return TIER_JUDGMENT
    if tokens & _ROUTINE_TOKENS:
        return TIER_ROUTINE
    # Unknown generic labels are treated as middle-difficulty work rather
    # than silently inheriting the old fixed default floor of 40.
    return TIER_JUDGMENT


def infer_task_profile(label: str) -> dict:
    """Infer floor and AA-unit estimate from a short generic label locally."""
    tokens = _tokenize_label(label)
    tier = classify_task_label(label)
    if tokens & _LARGE_SCOPE_TOKENS:
        task_units = 2.0
    elif tokens & _SMALL_SCOPE_TOKENS:
        task_units = 0.5
    else:
        task_units = 1.0
    return {
        "tier": tier,
        "quality_floor": TIER_FLOORS[tier],
        "task_units": task_units,
    }


def resolve_route_profile(label: str, quality_floor, task_units) -> tuple[float, float]:
    """Apply explicit --quality-floor/--task-units overrides to inferred values."""
    profile = infer_task_profile(label)
    floor = profile["quality_floor"] if quality_floor is None else _require_number(
        quality_floor, "--quality-floor"
    )
    if floor < 0:
        raise ValueError("--quality-floor must be >= 0")
    units = profile["task_units"] if task_units is None else _require_number(
        task_units, "--task-units"
    )
    if units <= 0:
        raise ValueError("--task-units must be > 0")
    return floor, units


def validate_workload_object(workload) -> dict:
    """Validate the strictly aggregate workload object and fill default floors."""
    if not isinstance(workload, dict):
        raise ValueError("--workload must be a JSON object")
    unknown = sorted(set(workload) - WORKLOAD_INPUT_KEYS)
    if unknown:
        raise ValueError(
            "workload contains unknown key(s): "
            + ", ".join(unknown)
            + "; only counts, units and optional floors are accepted"
        )
    if "counts" not in workload:
        raise ValueError("workload must include counts")
    if "units" not in workload:
        raise ValueError("workload must include units")

    counts_input = workload["counts"]
    if not isinstance(counts_input, list) or len(counts_input) != 3:
        raise ValueError("workload.counts must be an array of 3 integers")
    counts = []
    for index, value in enumerate(counts_input):
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(f"workload.counts[{index}] must be an integer")
        if value < 0:
            raise ValueError(f"workload.counts[{index}] must be >= 0")
        if value > MAX_COUNT_PER_TIER:
            raise ValueError(
                f"workload.counts[{index}] must be <= {MAX_COUNT_PER_TIER}"
            )
        counts.append(value)

    units_input = workload["units"]
    if not isinstance(units_input, list) or len(units_input) != 3:
        raise ValueError("workload.units must be an array of 3 positive numbers")
    units = []
    for index, value in enumerate(units_input):
        if not _is_number(value) or value <= 0:
            raise ValueError(f"workload.units[{index}] must be a finite number > 0")
        units.append(value)

    if "floors" in workload:
        floors_input = workload["floors"]
        if not isinstance(floors_input, list) or len(floors_input) != 3:
            raise ValueError("workload.floors must be an array of 3 numbers")
        floors = []
        for index, value in enumerate(floors_input):
            if not _is_number(value):
                raise ValueError(f"workload.floors[{index}] must be a finite number")
            if value < 0:
                raise ValueError(f"workload.floors[{index}] must be >= 0")
            floors.append(value)
    else:
        floors = list(DEFAULT_WORKLOAD_FLOORS)

    return {"counts": counts, "units": units, "floors": floors}


def parse_workload_json(raw: str) -> dict:
    try:
        parsed = json.loads(raw)
    except (TypeError, json.JSONDecodeError) as exc:
        raise ValueError(f"--workload is not valid JSON: {exc}") from None
    return validate_workload_object(parsed)


def sanitize_subscriptions(subscriptions) -> list:
    """Keep only validated subscription fields; reject unknown keys."""
    if not isinstance(subscriptions, list) or not subscriptions:
        raise ValueError("subscriptions must be a non-empty list")
    sanitized = []
    for index, item in enumerate(subscriptions):
        if not isinstance(item, dict):
            raise ValueError(f"subscriptions[{index}] must be an object")
        unknown = sorted(set(item) - SUBSCRIPTION_KEYS)
        if unknown:
            raise ValueError(
                f"subscriptions[{index}] contains unknown key(s): "
                + ", ".join(unknown)
            )
        provider = item.get("provider")
        plan = item.get("plan")
        if not isinstance(provider, str) or not provider.strip():
            raise ValueError(f"subscriptions[{index}].provider must be a non-empty string")
        if not isinstance(plan, str) or not plan.strip():
            raise ValueError(f"subscriptions[{index}].plan must be a non-empty string")
        entry = {"provider": provider, "plan": plan}
        for key in ("monthly_usd", "weekly_allowance_usd"):
            if key not in item:
                continue
            value = item[key]
            if key == "weekly_allowance_usd" and value is None:
                entry[key] = None
                continue
            if not _is_number(value) or value < 0:
                raise ValueError(
                    f"subscriptions[{index}].{key} must be a finite number >= 0"
                )
            entry[key] = value
        sanitized.append(entry)
    return sanitized


def build_allocate_payload(
    workload: dict,
    budget,
    hours,
    subscriptions: list,
    horizon: str,
    usage_state: dict | None = None,
) -> dict:
    """Build the exact validated aggregate body for /api/v1/allocate."""
    settings = validate_workload_object(workload)
    validated_budget = None if budget is None else _require_budget(budget)
    validated_hours = _require_hours(hours)
    if horizon not in HORIZON_CHOICES:
        raise ValueError(
            f"horizon must be one of {', '.join(HORIZON_CHOICES)}"
        )
    if usage_state is not None and not isinstance(usage_state, dict):
        raise ValueError("usage_state must be an object")
    sanitized_subs = sanitize_subscriptions(subscriptions)
    payload = {
        "counts": settings["counts"],
        "units": settings["units"],
        "floors": settings["floors"],
        "hours": validated_hours,
        "subscriptions": sanitized_subs,
        "horizon": horizon,
    }
    if validated_budget is not None:
        payload["budget"] = validated_budget
    if usage_state is not None:
        payload["usage_state"] = filter_usage_state_to_subscriptions(
            strip_zero_usage_entries(usage_state), sanitized_subs
        )
    # Defend the exact outgoing shape even if dict construction changes later.
    return {key: payload[key] for key in ALLOCATE_PAYLOAD_KEYS if key in payload}


def sanitize_scenario_url(url):
    """Drop private usage parameters if a server ever put them in a link."""
    if not isinstance(url, str) or not url:
        return url
    parts = urllib.parse.urlsplit(url)
    pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    safe_pairs = [
        (key, value)
        for key, value in pairs
        if key not in PRIVATE_SCENARIO_QUERY_KEYS
    ]
    if len(safe_pairs) == len(pairs):
        return url
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(safe_pairs), parts.fragment)
    )


def normalize_allocate_response(parsed: dict) -> dict:
    for key in ("result", "data"):
        candidate = parsed.get(key)
        if isinstance(candidate, dict) and (
            "plan" in candidate or "settings" in candidate
        ):
            parsed = candidate
            break
    if "error" in parsed and "plan" not in parsed and "settings" not in parsed:
        raise ValueError(f"allocate endpoint error: {parsed['error']}")
    response = {
        "settings": parsed.get("settings"),
        "plan": parsed.get("plan"),
        "notes": parsed.get("notes", []),
        "next": parsed.get("next"),
        "scenario_url": sanitize_scenario_url(parsed.get("scenario_url")),
        "basis": parsed.get("basis"),
        "frontier": parsed.get("frontier"),
        "selected_index": parsed.get("selected_index"),
        "conditional": parsed.get("conditional"),
    }
    return {key: response[key] for key in ALLOCATE_RESPONSE_KEYS}


def find_worker_bundle() -> Path | None:
    """Locate the built local worker bundle (dist/worker.js)."""
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "dist" / "worker.js"
        if candidate.is_file():
            return candidate
    repo_path = Path.home() / "gits" / "paretofront" / "dist" / "worker.js"
    if repo_path.is_file():
        return repo_path
    return None


def require_worker_bundle() -> Path:
    bundle = find_worker_bundle()
    if bundle is None:
        print(
            "route.py: local worker bundle dist/worker.js was not found in the "
            "repo parents or ~/gits/paretofront. It is required to evaluate "
            "private usage_state locally; install the ParetoFront repo or pass "
            "--public for a public scenario without private usage.",
            file=sys.stderr,
        )
        raise SystemExit(2)
    return bundle


def payload_requires_local_worker(payload: dict) -> bool:
    return payload.get("usage_state") is not None


def sanitize_public_payload(payload: dict) -> dict:
    """Remove private usage and user task content from a remote payload."""
    return {
        key: value
        for key, value in payload.items()
        if key not in PRIVATE_PAYLOAD_KEYS
    }


def build_local_worker_script(bundle: Path, endpoint_path: str) -> str:
    target_url = LOCAL_WORKER_ORIGIN + endpoint_path
    return (
        "import worker from " + json.dumps(bundle.resolve().as_uri()) + ";\n"
        "const chunks = [];\n"
        "for await (const chunk of process.stdin) chunks.push(chunk);\n"
        "const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));\n"
        "const response = await worker.fetch(new Request("
        + json.dumps(target_url)
        + ", {\n"
        "  method: 'POST',\n"
        "  headers: {'content-type': 'application/json', "
        "'accept': 'application/json'},\n"
        "  body: JSON.stringify(payload)\n"
        "}));\n"
        "const text = await response.text();\n"
        "if (!response.ok) {\n"
        "  process.stderr.write(text);\n"
        "  process.exit(1);\n"
        "}\n"
        "process.stdout.write(text);\n"
    )


def post_local_worker(endpoint_path: str, payload: dict) -> dict:
    """Run worker.fetch in-process via node; private data never leaves local."""
    bundle = require_worker_bundle()
    script = build_local_worker_script(bundle, endpoint_path)
    cmd = ["node", "--input-type=module", "-e", script]
    try:
        proc = subprocess.run(
            cmd,
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=LOCAL_WORKER_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        print("route.py: local worker timed out", file=sys.stderr)
        raise SystemExit(1) from None
    except FileNotFoundError:
        print(
            "route.py: node executable was not found; Node.js is required to "
            "run the local ParetoFront worker for private usage_state. Install "
            "Node.js or pass --public for a public scenario without private "
            "usage.",
            file=sys.stderr,
        )
        raise SystemExit(2) from None
    except OSError as exc:
        print(
            f"route.py: could not run local worker via node: {exc}",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
    if proc.stderr.strip():
        print(proc.stderr.strip(), file=sys.stderr)
    if proc.returncode != 0:
        print(
            f"route.py: local worker exited {proc.returncode}",
            file=sys.stderr,
        )
        raise SystemExit(1)
    try:
        parsed = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        print(f"route.py: local worker returned non-JSON: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if not isinstance(parsed, dict):
        print("route.py: local worker must return a JSON object", file=sys.stderr)
        raise SystemExit(1)
    return parsed


def post_remote_json(url: str, payload: dict, kind: str) -> dict:
    public_payload = sanitize_public_payload(payload)
    body = json.dumps(public_payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "paretofront-skill/1.0 (+https://paretofront.net/skills/)",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            text = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        print(
            f"route.py: {kind} endpoint returned HTTP {exc.code}: {detail}",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"route.py: {kind} request to {url} failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        print(
            f"route.py: {kind} endpoint returned non-JSON: {exc}",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
    if not isinstance(parsed, dict):
        print(f"route.py: {kind} endpoint must return a JSON object", file=sys.stderr)
        raise SystemExit(1)
    return parsed


def normalize_route_response(parsed: dict) -> dict:
    # Tolerate an envelope from MCP-style wrappers.
    for key in ("result", "data"):
        if isinstance(parsed.get(key), dict) and "recommendation" in parsed[key]:
            return parsed[key]
    if "error" in parsed and "recommendation" not in parsed:
        print(f"route.py: route endpoint error: {parsed['error']}", file=sys.stderr)
        raise SystemExit(1)
    return parsed


def post_route(payload: dict) -> dict:
    if payload_requires_local_worker(payload):
        parsed = post_local_worker(ROUTE_ENDPOINT_PATH, payload)
        return normalize_route_response(parsed)
    url = os.environ.get("PARETOFRONT_ROUTE_URL") or DEFAULT_ROUTE_URL
    parsed = post_remote_json(url, payload, "route")
    return normalize_route_response(parsed)


def post_allocate(payload: dict) -> dict:
    if payload_requires_local_worker(payload):
        parsed = post_local_worker(ALLOCATE_ENDPOINT_PATH, payload)
    else:
        url = os.environ.get("PARETOFRONT_ALLOCATE_URL") or DEFAULT_ALLOCATE_URL
        parsed = post_remote_json(url, payload, "allocate")
    try:
        return normalize_allocate_response(parsed)
    except ValueError as exc:
        print(f"route.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from None


def print_allocate_result(result: dict) -> None:
    print(json.dumps(result, indent=2, ensure_ascii=False))


def compact_entry(entry: dict) -> str:
    parts = []
    label = entry.get("model_id") or entry.get("name") or "?"
    parts.append(str(label))
    for key in (
        "intelligence",
        "effective_task_cost_usd",
        "remaining_allowance_usd",
        "allowance_usd",
        "allowance_source",
        "required_allowance_usd",
    ):
        if entry.get(key) is not None:
            parts.append(f"{key}={entry[key]}")
    if entry.get("why"):
        parts.append(f"why={entry['why']}")
    return " ".join(parts)


def print_route_result(result: dict, top: int) -> None:
    recommendation = result.get("recommendation")
    if isinstance(recommendation, dict):
        print(f"recommendation: {compact_entry(recommendation)}")
    else:
        print("recommendation: none")
    feasible = result.get("feasible") or []
    print("feasible:")
    for entry in feasible[:top]:
        if isinstance(entry, dict):
            print(f"  {compact_entry(entry)}")
        else:
            print(f"  {entry}")
    warnings = result.get("usage_warnings")
    if warnings:
        print("usage_warnings:")
        for warning in warnings if isinstance(warnings, list) else [warnings]:
            print(f"  {warning}")
    rejected = result.get("rejected") or []
    if rejected:
        print("rejected:")
        for entry in rejected:
            if isinstance(entry, dict):
                reason = entry.get("reason") or entry.get("why") or "rejected"
                label = entry.get("model_id") or entry.get("name") or "?"
                print(f"  {label} reason={reason}")
            else:
                print(f"  {entry}")
    summary = result.get("summary")
    if isinstance(summary, dict) and summary.get("eligible_count") is not None:
        print(
            "summary: "
            f"eligible={summary.get('eligible_count')} "
            f"rejected={summary.get('rejected_count')}"
        )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "ParetoFront helper: print local usage_state, route a generic "
            "task label, or allocate an aggregate workload."
        )
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--usage-stats", action="store_true", help="show subscription quota windows")
    mode.add_argument(
        "--print-usage",
        action="store_true",
        help="run the usage_state collector and print only the usage_state object",
    )
    mode.add_argument(
        "--route",
        action="store_true",
        help="infer a generic task's difficulty locally and POST a routing request",
    )
    mode.add_argument(
        "--workload",
        metavar="JSON",
        help=(
            'validated aggregate workload JSON, e.g. '
            '\'{"counts":[10,0,2],"units":[1,1,1]}\' with optional floors; '
            "never pass chunk descriptions"
        ),
    )
    parser.add_argument(
        "--task",
        default=DEFAULT_TASK_LABEL,
        help=(
            "short generic task label for --route (never prompt text); "
            f"default: {DEFAULT_TASK_LABEL}"
        ),
    )
    parser.add_argument(
        "--public",
        action="store_true",
        help=(
            "request a public scenario: skip the usage_state collector and omit "
            "private usage_state and task labels from the request"
        ),
    )
    parser.add_argument(
        "--quality-floor",
        type=float,
        default=None,
        help=(
            "explicit minimum model quality score; default: inferred locally "
            "from --task (routine 32, judgment 38, reasoning 43)"
        ),
    )
    parser.add_argument(
        "--horizon",
        default="week",
        choices=HORIZON_CHOICES,
        help="allowance horizon; default: week",
    )
    parser.add_argument(
        "--task-units",
        type=float,
        default=None,
        help="explicit AA task units for --route; default: inferred from --task",
    )
    parser.add_argument(
        "--budget",
        type=float,
        default=None,
        help=(
            "amortized budget cap for --workload; omit for an AA list-price "
            "preview"
        ),
    )
    parser.add_argument(
        "--hours",
        type=float,
        default=DEFAULT_WORKLOAD_HOURS,
        help=f"deadline in hours from now for --workload; default: {DEFAULT_WORKLOAD_HOURS}",
    )
    parser.add_argument(
        "--reserve-fraction",
        type=float,
        default=None,
        help="fraction of remaining allowance to reserve (optional)",
    )
    parser.add_argument(
        "--subscriptions",
        default=None,
        help=(
            'JSON list, e.g. \'[{"provider":"opencode-go","plan":"go"}]\'; '
            "default: $PARETOFRONT_SUBSCRIPTIONS or OpenCode Go and the detected Codex plan"
        ),
    )
    parser.add_argument(
        "--top",
        type=int,
        default=5,
        help="number of feasible entries to print; default: 5",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.top <= 0:
        print("route.py: --top must be positive", file=sys.stderr)
        return 2
    if args.reserve_fraction is not None and not 0.0 <= args.reserve_fraction < 1.0:
        print(
            "route.py: --reserve-fraction must be between 0 and 1 (exclusive)",
            file=sys.stderr,
        )
        return 2
    if args.public and (args.print_usage or args.usage_stats):
        print(
            "route.py: --public cannot be combined with --print-usage or "
            "--usage-stats",
            file=sys.stderr,
        )
        return 2

    workload = None
    route_floor = None
    route_units = None
    if args.workload is not None:
        try:
            workload = parse_workload_json(args.workload)
            if args.budget is not None:
                _require_budget(args.budget)
            _require_hours(args.hours)
        except ValueError as exc:
            print(f"route.py: {exc}", file=sys.stderr)
            return 2
    else:
        try:
            route_floor, route_units = resolve_route_profile(
                args.task, args.quality_floor, args.task_units
            )
        except ValueError as exc:
            print(f"route.py: {exc}", file=sys.stderr)
            return 2

    usage_state = None if args.public else collect_usage_state()
    if args.print_usage:
        print(json.dumps(usage_state, indent=2))
        return 0
    if args.usage_stats:
        print("Subscription | Window | Used | Remaining | Reset (UTC) | Source")
        for key, entry in usage_state.get("subscriptions", {}).items():
            windows = entry.get("windows", {})
            names = ("5h", "week") if key.startswith("openai/") else windows or ("—",)
            for name in names:
                window = windows.get(name, {})
                pct = window.get("used_pct") if entry.get("source") == "provider" else None
                used = "unknown" if pct is None else f"{pct:g}%"
                left = "unknown" if pct is None else f"{100-pct:g}%"
                print(f"{key} | {name} | {used} | {left} | {window.get('resets_at') or 'unknown'} | "
                      f"{'provider' if pct is not None else 'unknown'}")
        return 0
    subscriptions = parse_subscriptions(args.subscriptions, usage_state)
    if args.workload is not None:
        try:
            payload = build_allocate_payload(
                workload,
                args.budget,
                args.hours,
                subscriptions,
                args.horizon,
                usage_state,
            )
        except ValueError as exc:
            print(f"route.py: {exc}", file=sys.stderr)
            return 2
        result = post_allocate(payload)
        print_allocate_result(result)
        return 0
    payload = {
        "horizon": args.horizon,
        "quality_floor": route_floor,
        "task_units": route_units,
        "subscriptions": subscriptions,
        "reserve_fraction": args.reserve_fraction,
    }
    if not args.public:
        payload["task"] = args.task
        payload["usage_state"] = filter_usage_state_to_subscriptions(
            strip_zero_usage_entries(usage_state), subscriptions
        )
    result = post_route(payload)
    print_route_result(result, args.top)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
