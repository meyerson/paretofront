#!/usr/bin/env python3
"""Collect local model usage into a ParetoFront usage_state JSON object.

Reads best-effort token logs from OpenCode, Codex and Claude, prices them with
the per-million token prices in a ParetoFront snapshot, and emits:

    {"usage_state": {"used_allowance_usd": {"<model_id>": <usd>}}}

The result can be posted directly to /api/v1/route or /api/v1/plan. Only local
files are read; no network calls and no secrets are printed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SNAPSHOT = ROOT / "site" / "snapshot.json"
DATE_SUFFIX_RE = re.compile(r"-20\d{2}-?\d{2}-?\d{2}$")
DEFAULT_SOURCES = ("opencode", "codex", "claude")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_timestamp(value) -> datetime | None:
    """Parse ISO strings or unix seconds/milliseconds into aware UTC."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, (int, float)):
        seconds = value / 1000.0 if abs(value) > 1e12 else float(value)
        dt = datetime.fromtimestamp(seconds, tz=timezone.utc)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if re.fullmatch(r"\d+(?:\.\d+)?", text):
            return parse_timestamp(float(text))
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def parse_since_arg(text: str) -> datetime:
    dt = parse_timestamp(text)
    if dt is None:
        raise ValueError(f"could not parse timestamp: {text!r}")
    return dt


def normalize_model_name(name: str) -> str:
    text = name.strip().lower()
    if "/" in text:
        text = text.split("/", 1)[1]
    text = text.replace("_", "-").replace(".", "-")
    text = DATE_SUFFIX_RE.sub("", text)
    return text


def first_number(*values) -> float | None:
    for value in values:
        if value is None or value == "" or isinstance(value, bool):
            continue
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number >= 0:
            return number
    return None


def model_prices(model: dict) -> tuple[dict, str]:
    """Return per-million token prices and the cache-read price source."""
    input_price = first_number(model.get("input_price_per_m"), model.get("aa_input_price_per_m"))
    output_price = first_number(model.get("output_price_per_m"), model.get("aa_output_price_per_m"))
    explicit_cache = first_number(
        model.get("cache_read_price_per_m"),
        model.get("input_cache_read_price_per_m"),
        model.get("aa_cache_hit_price"),
    )
    if explicit_cache is not None:
        cache_price = explicit_cache
        cache_source = "explicit"
    else:
        cache_price = input_price
        cache_source = "input_fallback" if input_price is not None else "missing"
    return {
        "input_per_m": input_price,
        "output_per_m": output_price,
        "cache_read_per_m": cache_price,
        "cache_read_source": cache_source,
    }, cache_source


class ModelIndex:
    def __init__(self, snapshot: dict):
        self.models = {m["model_id"]: m for m in snapshot.get("models", []) if m.get("model_id")}
        self.prices: dict[str, dict] = {}
        self.price_notes: dict[str, str] = {}
        for model_id, model in self.models.items():
            prices, source = model_prices(model)
            self.prices[model_id] = prices
            if source != "explicit":
                self.price_notes[model_id] = source
        self._normalized: dict[str, list[str]] = {}
        self._provider_preference: dict[str, list[str]] = {}
        for model_id, model in self.models.items():
            keys = {normalize_model_name(model_id)}
            if model.get("source_id"):
                keys.add(normalize_model_name(str(model["source_id"])))
            if model.get("name"):
                keys.add(normalize_model_name(str(model["name"])))
            for key in keys:
                self._normalized.setdefault(key, [])
                if model_id not in self._normalized[key]:
                    self._normalized[key].append(model_id)

    def resolve(self, model_name: str | None, provider_hint: str | None = None) -> str | None:
        if not model_name:
            return None
        raw = str(model_name).strip()
        if raw in self.models:
            return raw
        for candidate in (f"{provider_hint}/{raw}" if provider_hint else None, f"openai/{raw}", raw.lower()):
            if candidate and candidate in self.models:
                return candidate
        matches = self._normalized.get(normalize_model_name(raw), [])
        if len(matches) == 1:
            return matches[0]
        if matches:
            if provider_hint:
                hinted = [m for m in matches if m.startswith(provider_hint + "/")]
                if len(hinted) == 1:
                    return hinted[0]
            preferred = [m for m in matches if m.startswith("openai/")]
            if len(preferred) == 1:
                return preferred[0]
            return sorted(matches)[0]
        return None


def empty_tokens() -> dict:
    return {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}


def add_tokens(total: dict, tokens: dict) -> None:
    for key in ("input", "output", "cache_read", "cache_write"):
        total[key] = total.get(key, 0) + int(tokens.get(key, 0) or 0)


def token_cost(prices: dict, tokens: dict) -> float:
    input_price = prices.get("input_per_m") or 0.0
    output_price = prices.get("output_per_m") or 0.0
    cache_price = prices.get("cache_read_per_m")
    if cache_price is None:
        cache_price = input_price
    # Cache writes (if reported) are billed at the input token price.
    input_equiv = tokens.get("input", 0) + tokens.get("cache_write", 0)
    return (
        input_equiv / 1e6 * input_price
        + tokens.get("output", 0) / 1e6 * output_price
        + tokens.get("cache_read", 0) / 1e6 * cache_price
    )


def in_window(ts: datetime | None, since: datetime | None, until: datetime | None, stats: dict) -> bool:
    if since is None and until is None:
        return True
    if ts is None:
        stats["missing_timestamp_events"] += 1
        return False
    if since is not None and ts < since:
        return False
    if until is not None and ts > until:
        return False
    return True


class Aggregator:
    def __init__(self, index: ModelIndex):
        self.index = index
        self.tokens_by_model: dict[str, dict] = {}
        self.messages_by_model: dict[str, int] = {}
        self.unmapped: dict[tuple[str, str], dict] = {}

    def add(self, source: str, model_id: str, tokens: dict) -> None:
        add_tokens(self.tokens_by_model.setdefault(model_id, empty_tokens()), tokens)
        self.messages_by_model[model_id] = self.messages_by_model.get(model_id, 0) + 1

    def add_unmapped(self, source: str, model_name: str, tokens: dict) -> None:
        key = (source, model_name or "<missing>")
        record = self.unmapped.setdefault(
            key,
            {"source": source, "model": model_name or None, "messages": 0, "tokens": empty_tokens()},
        )
        record["messages"] += 1
        add_tokens(record["tokens"], tokens)

    def finish(self) -> tuple[dict, dict, dict]:
        used: dict[str, float] = {}
        by_model: dict[str, dict] = {}
        for model_id, tokens in sorted(self.tokens_by_model.items()):
            prices = self.index.prices[model_id]
            usd = token_cost(prices, tokens)
            used[model_id] = round(usd, 6)
            by_model[model_id] = {
                "usd": round(usd, 6),
                "messages": self.messages_by_model.get(model_id, 0),
                "tokens": tokens,
                "prices_per_million": prices,
            }
        return used, by_model, list(self.unmapped.values())


def collect_opencode(db_path: Path, index: ModelIndex, agg: Aggregator, since, until) -> dict:
    stats = {
        "status": "ok",
        "path": str(db_path),
        "messages": 0,
        "matched_messages": 0,
        "unmapped_messages": 0,
        "missing_timestamp_events": 0,
        "parse_errors": 0,
    }
    if not db_path.exists():
        stats["status"] = "missing"
        return stats
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
    except sqlite3.Error as exc:
        stats["status"] = "error"
        stats["error"] = str(exc)
        return stats
    try:
        try:
            rows = conn.execute(
                "SELECT id, time_created, data FROM session_message WHERE type = 'assistant' ORDER BY time_created, seq"
            ).fetchall()
        except sqlite3.Error as exc:
            stats["status"] = "error"
            stats["error"] = str(exc)
            return stats
        for row in rows:
            stats["messages"] += 1
            try:
                data = json.loads(row["data"]) if row["data"] else {}
            except (TypeError, ValueError):
                stats["parse_errors"] += 1
                continue
            if not isinstance(data, dict):
                stats["parse_errors"] += 1
                continue
            tokens = data.get("tokens") or {}
            if not isinstance(tokens, dict):
                tokens = {}
            cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
            raw_tokens = {
                "input": int(tokens.get("input") or 0),
                "output": int(tokens.get("output") or 0),
                "cache_read": int(cache.get("read") or 0),
                "cache_write": int(cache.get("write") or 0),
            }
            if sum(raw_tokens.values()) == 0:
                continue
            time_info = data.get("time") if isinstance(data.get("time"), dict) else {}
            ts = parse_timestamp(time_info.get("created")) or parse_timestamp(row["time_created"])
            if not in_window(ts, since, until, stats):
                continue
            model_info = data.get("model") if isinstance(data.get("model"), dict) else {}
            provider = model_info.get("providerID") or model_info.get("provider") or ""
            model_name = model_info.get("id") or model_info.get("modelID") or ""
            lookup = f"{provider}/{model_name}" if provider and model_name else str(model_name or "")
            model_id = index.resolve(lookup)
            if model_id is None and provider and model_name:
                candidate = f"{provider}/{model_name}"
                if candidate in index.models:
                    model_id = candidate
            if model_id is None:
                stats["unmapped_messages"] += 1
                agg.add_unmapped("opencode", lookup, raw_tokens)
            else:
                stats["matched_messages"] += 1
                agg.add("opencode", model_id, raw_tokens)
    finally:
        conn.close()
    return stats


def codex_usage_tokens(info: dict) -> dict | None:
    last = info.get("last_token_usage") if isinstance(info.get("last_token_usage"), dict) else None
    if last is None:
        return None
    input_tokens = int(last.get("input_tokens") or 0)
    cached = int(last.get("cached_input_tokens") or 0)
    # Codex input_tokens includes cached input; split them for cache pricing.
    uncached = max(0, input_tokens - cached)
    return {
        "input": uncached,
        "output": int(last.get("output_tokens") or 0),
        "cache_read": cached,
        "cache_write": 0,
    }


def collect_codex(base_dir: Path, index: ModelIndex, agg: Aggregator, since, until) -> dict:
    stats = {
        "status": "ok",
        "path": str(base_dir),
        "files": 0,
        "messages": 0,
        "matched_messages": 0,
        "unmapped_messages": 0,
        "missing_timestamp_events": 0,
        "parse_errors": 0,
    }
    sessions = base_dir / "sessions"
    if not sessions.is_dir():
        stats["status"] = "no_files"
        return stats
    files = sorted(sessions.rglob("rollout-*.jsonl"))
    stats["files"] = len(files)
    if not files:
        stats["status"] = "no_files"
        return stats
    for path in files:
        model_name: str | None = None
        last_total: dict | None = None
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError as exc:
            stats["parse_errors"] += 1
            stats.setdefault("errors", []).append(f"{path}: {exc}")
            continue
        for line in lines:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                stats["parse_errors"] += 1
                continue
            if not isinstance(obj, dict):
                continue
            payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
            event_type = obj.get("type")
            if event_type == "turn_context":
                model_name = payload.get("model") or model_name
                continue
            if event_type == "session_meta":
                model_name = model_name or payload.get("model")
                continue
            if event_type != "event_msg" or payload.get("type") != "token_count":
                continue
            info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
            raw_tokens = codex_usage_tokens(info)
            if raw_tokens is None:
                total = info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None
                if total is None:
                    continue
                totals = {
                    "input_tokens": int(total.get("input_tokens") or 0),
                    "cached_input_tokens": int(total.get("cached_input_tokens") or 0),
                    "output_tokens": int(total.get("output_tokens") or 0),
                }
                if last_total is None:
                    delta = totals
                else:
                    delta = {key: max(0, totals[key] - last_total.get(key, 0)) for key in totals}
                last_total = totals
                input_tokens = delta["input_tokens"]
                cached = delta["cached_input_tokens"]
                raw_tokens = {
                    "input": max(0, input_tokens - cached),
                    "output": delta["output_tokens"],
                    "cache_read": cached,
                    "cache_write": 0,
                }
            if sum(raw_tokens.values()) == 0:
                continue
            ts = parse_timestamp(obj.get("timestamp") or payload.get("timestamp"))
            if not in_window(ts, since, until, stats):
                continue
            stats["messages"] += 1
            model_id = index.resolve(model_name, "openai")
            if model_id is None:
                stats["unmapped_messages"] += 1
                agg.add_unmapped("codex", model_name or "", raw_tokens)
            else:
                stats["matched_messages"] += 1
                agg.add("codex", model_id, raw_tokens)
    return stats


def collect_claude(base_dir: Path, index: ModelIndex, agg: Aggregator, since, until) -> dict:
    stats = {
        "status": "ok",
        "path": str(base_dir),
        "files": 0,
        "messages": 0,
        "matched_messages": 0,
        "unmapped_messages": 0,
        "missing_timestamp_events": 0,
        "parse_errors": 0,
    }
    projects = base_dir / "projects"
    if not projects.is_dir():
        stats["status"] = "no_files"
        return stats
    files = sorted(projects.rglob("*.jsonl"))
    stats["files"] = len(files)
    if not files:
        stats["status"] = "no_files"
        return stats
    for path in files:
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError as exc:
            stats["parse_errors"] += 1
            stats.setdefault("errors", []).append(f"{path}: {exc}")
            continue
        for line in lines:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                stats["parse_errors"] += 1
                continue
            if not isinstance(obj, dict):
                continue
            message = obj.get("message") if isinstance(obj.get("message"), dict) else None
            if obj.get("type") != "assistant" and not (message and message.get("role") == "assistant"):
                continue
            if message is None:
                continue
            usage = message.get("usage") if isinstance(message.get("usage"), dict) else None
            if usage is None:
                continue
            raw_tokens = {
                "input": int(usage.get("input_tokens") or 0),
                "output": int(usage.get("output_tokens") or 0),
                "cache_read": int(usage.get("cache_read_input_tokens") or 0),
                "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
            }
            if sum(raw_tokens.values()) == 0:
                continue
            ts = parse_timestamp(obj.get("timestamp") or message.get("timestamp"))
            if not in_window(ts, since, until, stats):
                continue
            stats["messages"] += 1
            model_name = message.get("model") or obj.get("model")
            model_id = index.resolve(model_name)
            if model_id is None:
                stats["unmapped_messages"] += 1
                agg.add_unmapped("claude", str(model_name or ""), raw_tokens)
            else:
                stats["matched_messages"] += 1
                agg.add("claude", model_id, raw_tokens)
    return stats


def build_result(
    snapshot_path: Path,
    opencode_db: Path,
    codex_dir: Path,
    claude_dir: Path,
    sources: tuple[str, ...],
    since: datetime | None,
    until: datetime | None,
) -> dict:
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("models"), list):
        raise ValueError(f"invalid snapshot at {snapshot_path}: missing models list")
    index = ModelIndex(snapshot)
    agg = Aggregator(index)
    source_stats: dict[str, dict] = {}
    if "opencode" in sources:
        source_stats["opencode"] = collect_opencode(opencode_db, index, agg, since, until)
    if "codex" in sources:
        source_stats["codex"] = collect_codex(codex_dir, index, agg, since, until)
    if "claude" in sources:
        source_stats["claude"] = collect_claude(claude_dir, index, agg, since, until)
    used, by_model, unmapped = agg.finish()
    total = round(sum(used.values()), 6)
    return {
        "generated_at": iso_utc(utc_now()),
        "snapshot": {"path": str(snapshot_path), "fetched_at": snapshot.get("fetched_at")},
        "window": {"since": iso_utc(since), "until": iso_utc(until)},
        "usage_state": {"used_allowance_usd": used},
        "totals": {"total_usd": total, "by_model": by_model},
        "sources": source_stats,
        "price_notes": index.price_notes,
        "unmapped": unmapped,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Scan OpenCode, Codex and Claude logs into a ParetoFront usage_state JSON."
    )
    parser.add_argument("--snapshot", type=Path, default=DEFAULT_SNAPSHOT)
    parser.add_argument(
        "--opencode-db",
        type=Path,
        default=Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))
        / "opencode"
        / "opencode.db",
    )
    parser.add_argument(
        "--codex-dir",
        type=Path,
        default=Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))),
    )
    parser.add_argument(
        "--claude-dir",
        type=Path,
        default=Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))),
    )
    parser.add_argument("--sources", default=",".join(DEFAULT_SOURCES))
    parser.add_argument("--days", type=float, default=None, help="Rolling window ending at --until (or now)")
    parser.add_argument("--since", default=None, help="ISO timestamp lower bound (inclusive)")
    parser.add_argument("--until", default=None, help="ISO timestamp upper bound (inclusive; default now)")
    parser.add_argument("--pretty", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    sources = tuple(s.strip().lower() for s in args.sources.split(",") if s.strip())
    if not sources:
        print("usage_state: --sources must name at least one of opencode,codex,claude", file=sys.stderr)
        return 2
    invalid = [s for s in sources if s not in DEFAULT_SOURCES]
    if invalid:
        print(f"usage_state: unknown sources: {', '.join(invalid)}", file=sys.stderr)
        return 2
    if args.days is not None and args.days <= 0:
        print("usage_state: --days must be > 0", file=sys.stderr)
        return 2
    if args.days is not None and args.since is not None:
        print("usage_state: use either --days or --since, not both", file=sys.stderr)
        return 2
    try:
        until = parse_since_arg(args.until) if args.until else utc_now()
        since = parse_since_arg(args.since) if args.since else None
        if args.days is not None:
            since = until - timedelta(days=args.days)
        if since is not None and since > until:
            raise ValueError("--since must not be after --until")
        result = build_result(
            args.snapshot,
            args.opencode_db,
            args.codex_dir,
            args.claude_dir,
            sources,
            since,
            until,
        )
    except (OSError, ValueError, sqlite3.Error) as exc:
        print(f"usage_state: error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2 if args.pretty else None, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
