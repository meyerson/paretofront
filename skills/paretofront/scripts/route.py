#!/usr/bin/env python3
"""ParetoFront routing helper: collect usage_state and/or route one task.

Stdlib only. Modes:
  --print-usage   Run the local usage_state collector and print only the
                  usage_state object (normalized to version 1).
  --route         Collect usage_state, POST it with a generic task label to
                  the ParetoFront route endpoint, and print the recommendation,
                  top feasible entries, usage warnings and rejected reasons.

The collector is located via $PARETOFRONT_USAGE_SCRIPT, a usage_state.py
next to this script, or ~/gits/paretofront/scripts/usage_state.py.
Never prints tokens or secrets; task labels must stay generic.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_ROUTE_URL = "https://paretofront.net/api/v1/route"
DEFAULT_SUBSCRIPTIONS = [
    {"provider": "opencode-go", "plan": "go"},
]
HTTP_TIMEOUT_SECONDS = 15
COLLECTOR_TIMEOUT_SECONDS = 120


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


def post_route(payload: dict) -> dict:
    url = os.environ.get("PARETOFRONT_ROUTE_URL") or DEFAULT_ROUTE_URL
    body = json.dumps(payload).encode("utf-8")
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
            f"route.py: route endpoint returned HTTP {exc.code}: {detail}",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"route.py: route request to {url} failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        print(f"route.py: route endpoint returned non-JSON: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    if not isinstance(parsed, dict):
        print("route.py: route endpoint must return a JSON object", file=sys.stderr)
        raise SystemExit(1)
    # Tolerate an envelope from MCP-style wrappers.
    for key in ("result", "data"):
        if isinstance(parsed.get(key), dict) and "recommendation" in parsed[key]:
            return parsed[key]
    if "error" in parsed and "recommendation" not in parsed:
        print(f"route.py: route endpoint error: {parsed['error']}", file=sys.stderr)
        raise SystemExit(1)
    return parsed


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
            "ParetoFront helper: print local usage_state or route a generic "
            "task label to a model given a quality floor and subscriptions."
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
        help="collect usage_state and POST a routing request",
    )
    parser.add_argument(
        "--task",
        default="code-edit",
        help="short generic task label (never prompt text); default: code-edit",
    )
    parser.add_argument(
        "--quality-floor",
        type=float,
        default=40.0,
        help="minimum model quality score; default: 40",
    )
    parser.add_argument(
        "--horizon",
        default="week",
        choices=("5h", "week", "month"),
        help="allowance horizon; default: week",
    )
    parser.add_argument(
        "--task-units",
        type=float,
        default=1.0,
        help="AA task units for the task; default: 1",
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
    usage_state = collect_usage_state()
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
    payload = {
        "horizon": args.horizon,
        "task": args.task,
        "quality_floor": args.quality_floor,
        "task_units": args.task_units,
        "subscriptions": subscriptions,
        "usage_state": filter_usage_state_to_subscriptions(
            strip_zero_usage_entries(usage_state), subscriptions
        ),
        "reserve_fraction": args.reserve_fraction,
    }
    result = post_route(payload)
    print_route_result(result, args.top)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
