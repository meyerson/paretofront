#!/usr/bin/env python3
"""Collect local model usage into a ParetoFront usage_state JSON object (v1).

Reads best-effort token logs from OpenCode, Codex and Claude, prices them with
the per-million token prices in a ParetoFront snapshot, and emits:

    {"usage_state": {"version": 1, "used_allowance_usd": {"<model_id>": <usd>},
                     "subscriptions": {...}, "exhausted_model_ids": []}}

The result can be posted directly to /api/v1/route or /api/v1/plan. Existing
output keys (generated_at, snapshot, window, usage_state.used_allowance_usd,
totals, sources, price_notes, unmapped) are unchanged. By default only local
files are read; ``--go-usage`` additionally fetches the authoritative OpenCode
Go usage endpoint using ``OPENCODE_GO_API_KEY`` if set, otherwise the active
local OpenCode login from the OpenCode credential store (the token is sent
only to opencode.ai and is never printed). ``--windows`` computes
per-model spend for the 5h/week/month quota windows ending at ``--until`` and
sets the top-level ``used_allowance_usd``/``window.since`` to the week window.

Subscription coverage rule (deterministic): if ``--go-usage`` succeeded for
opencode-go, that subscription is source="provider", coverage="complete".
Otherwise, when local logs matched models of a provider, coverage is
"partial" with source="local_estimate" (local logs may miss other machines);
when nothing matched, coverage and source are "unknown" and observed_usd is
null (not 0, so "no visibility" is distinguishable from "no spend").
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sqlite3
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SNAPSHOT = ROOT / "site" / "snapshot.json"
DATE_SUFFIX_RE = re.compile(r"-20\d{2}-?\d{2}-?\d{2}$")
DEFAULT_SOURCES = ("opencode", "codex", "claude")
WINDOW_NAMES = ("5h", "week", "month")
GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage"
GO_PROVIDER = "opencode-go"


async def read_codex_limits():
    proc = await asyncio.create_subprocess_exec(
        "codex", "app-server", stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )

    async def send(message):
        proc.stdin.write(json.dumps(message).encode() + b"\n")
        await proc.stdin.drain()

    async def request(number, method, params):
        await send({"id": number, "method": method, "params": params})
        while line := await proc.stdout.readline():
            reply = json.loads(line)
            if reply.get("id") == number:
                if "error" in reply:
                    raise ValueError("Codex quota request declined")
                return reply["result"]
        raise ValueError("Codex disconnected")

    try:
        await request(1, "initialize", {"clientInfo": {"name": "paretofront", "version": "1"}})
        await send({"method": "initialized"})
        return await request(2, "account/rateLimits/read", {})
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()


def decode_codex_limits(reply):
    limits = (reply.get("rateLimitsByLimitId") or {}).get("codex") or reply["rateLimits"]
    plan = limits.get("planType") or "unknown"
    windows = {}
    for slot in ("primary", "secondary"):
        window = limits.get(slot) or {}
        name = {300: "5h", 10080: "week"}.get(window.get("windowDurationMins"))
        pct = window.get("usedPercent")
        if name and type(pct) in (int, float) and 0 <= pct <= 100:
            reset = window.get("resetsAt")
            windows[name] = {"used_pct": pct, "resets_at": iso_utc(parse_timestamp(reset)) if reset else None}
    return plan, windows


def fetch_codex_limits():
    try:
        return decode_codex_limits(asyncio.run(asyncio.wait_for(read_codex_limits(), 6)))
    except (OSError, TimeoutError, ValueError, KeyError, AttributeError, TypeError):
        return "unknown", {}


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


def window_start(name: str, until: datetime) -> datetime:
    """Start (inclusive, UTC) of quota window ``name`` containing ``until``.

    "5h" is the rolling window ``until`` minus 5 hours; "week" is Monday
    00:00 UTC of ``until``'s week; "month" is day 1, 00:00 UTC.
    """
    if name not in WINDOW_NAMES:
        raise ValueError(f"unknown window {name!r}: expected one of {', '.join(WINDOW_NAMES)}")
    if not isinstance(until, datetime):
        raise TypeError(f"window_start until must be a datetime, got {type(until).__name__}")
    moment = until.astimezone(timezone.utc) if until.tzinfo else until.replace(tzinfo=timezone.utc)
    if name == "5h":
        return moment - timedelta(hours=5)
    midnight = moment.replace(hour=0, minute=0, second=0, microsecond=0)
    if name == "week":
        return midnight - timedelta(days=moment.weekday())
    return midnight.replace(day=1)


_GO_WINDOW_KEYS = (("rolling", "5h"), ("weekly", "week"), ("monthly", "month"))


def parse_go_usage(payload) -> dict:
    """Map an OpenCode Go usage payload to per-window provider usage.

    Input:  {"usage": {"rolling": {...}, "weekly": {...}, "monthly": {...}}}
    Output: {"5h": {"used_pct": ..., "status": ..., "resets_at": ...},
             "week": {...}, "month": {...}}
    Unknown keys are ignored. Malformed payloads (missing sections, missing
    or non-numeric percent, percent outside 0..100) raise ValueError.
    """
    if not isinstance(payload, dict):
        raise ValueError("malformed Go usage payload: top level must be an object")
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        raise ValueError("malformed Go usage payload: missing 'usage' object")
    result: dict[str, dict] = {}
    for source_key, window_name in _GO_WINDOW_KEYS:
        entry = usage.get(source_key)
        if not isinstance(entry, dict):
            raise ValueError(f"malformed Go usage payload: missing or invalid '{source_key}' object")
        if "percent" not in entry:
            raise ValueError(f"malformed Go usage payload: '{source_key}' is missing 'percent'")
        percent = entry["percent"]
        if isinstance(percent, bool) or not isinstance(percent, (int, float)):
            raise ValueError(f"malformed Go usage payload: '{source_key}.percent' must be a number")
        used_pct = float(percent)
        if not 0.0 <= used_pct <= 100.0:
            raise ValueError(f"malformed Go usage payload: '{source_key}.percent' out of range 0..100")
        status = entry.get("status")
        if status is not None and not isinstance(status, str):
            raise ValueError(f"malformed Go usage payload: '{source_key}.status' must be a string")
        resets_raw = entry.get("resetsAt")
        if resets_raw is None:
            resets_at = None
        elif isinstance(resets_raw, str):
            resets_at = resets_raw
        elif isinstance(resets_raw, (int, float)) and not isinstance(resets_raw, bool):
            parsed = parse_timestamp(resets_raw)
            if parsed is None:
                raise ValueError(f"malformed Go usage payload: '{source_key}.resetsAt' is not a timestamp")
            resets_at = iso_utc(parsed)
        else:
            raise ValueError(f"malformed Go usage payload: '{source_key}.resetsAt' must be a string or timestamp")
        result[window_name] = {"used_pct": used_pct, "status": status, "resets_at": resets_at}
    return result


def default_opencode_db_path() -> Path:
    return (
        Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))
        / "opencode"
        / "opencode.db"
    )


_CREDENTIAL_TOKEN_KEYS = ("access", "api_key", "key", "token")


def read_opencode_credential_token(db_path) -> tuple[str | None, str | None]:
    """Read the active opencode token from the OpenCode credential store.

    Return (token, error); exactly one is not None. Reads the SQLite DB
    read-only, skips malformed rows, and picks the most recently updated
    active ``opencode`` row. Never includes a secret in the error message.
    """
    path = Path(db_path)
    if not path.exists():
        return None, f"missing OpenCode credential store: {path}"
    try:
        conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    except sqlite3.Error as exc:
        return None, f"unreadable OpenCode credential store: {exc}"
    try:
        try:
            rows = conn.execute(
                "SELECT value FROM credential "
                "WHERE integration_id = 'opencode' AND active = 1 "
                "ORDER BY time_updated DESC, time_created DESC"
            ).fetchall()
        except sqlite3.Error as exc:
            return None, f"unreadable OpenCode credential store: {exc}"
    finally:
        conn.close()
    for (value,) in rows:
        try:
            payload = json.loads(value) if value else None
        except (TypeError, ValueError):
            continue
        if not isinstance(payload, dict):
            continue
        for key in _CREDENTIAL_TOKEN_KEYS:
            token = payload.get(key)
            if isinstance(token, str) and token:
                return token, None
    return None, "no active OpenCode credential found in credential store"


def fetch_go_usage(
    api_key: str | None = None, opencode_db=None
) -> tuple[dict | None, str | None]:
    """Fetch authoritative OpenCode Go usage; return (windows, error).

    Exactly one of the two is not None. Never raises for fetch/parse failures
    and never includes the token in the returned error message.

    Token resolution order: explicit ``api_key`` -> nonempty
    ``OPENCODE_GO_API_KEY`` env var -> active local OpenCode credential.
    """
    token = api_key or os.environ.get("OPENCODE_GO_API_KEY") or None
    if not token:
        db_path = Path(opencode_db) if opencode_db is not None else default_opencode_db_path()
        token, error = read_opencode_credential_token(db_path)
        if token is None:
            return None, error
    request = urllib.request.Request(
        GO_USAGE_URL,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "User-Agent": "paretofront-usage-state/1.0",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read()
        text = body.decode("utf-8") if isinstance(body, (bytes, bytearray)) else str(body)
        return parse_go_usage(json.loads(text)), None
    except Exception as exc:  # provider failures belong in JSON, not tracebacks
        message = " ".join(f"{type(exc).__name__}: {exc}".split())[:200]
        if token in message:
            message = message.replace(token, "***")
        return None, message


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
    # Free-provider rows have explicit zero input/output prices; AA's list
    # cache price is informational only and must not be billed on free models.
    if model.get("input_price_per_m") == 0 and model.get("output_price_per_m") == 0:
        return {
            "input_per_m": 0.0,
            "output_per_m": 0.0,
            "cache_read_per_m": 0.0,
            "cache_read_source": "free_model",
        }, "free_model"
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


def _provider_of(model_id: str) -> str | None:
    provider, sep, _rest = model_id.partition("/")
    return provider if sep and provider else None


def _defaults_subscriptions(snapshot: dict) -> list[tuple[str, str]]:
    """(provider, plan) pairs from snapshot defaults.subscriptions."""
    defaults = snapshot.get("defaults")
    if defaults is None:
        return []
    if not isinstance(defaults, dict):
        raise ValueError("invalid snapshot: 'defaults' must be an object")
    subscriptions = defaults.get("subscriptions")
    if subscriptions is None:
        return []
    pairs: list[tuple[str, str]] = []
    if isinstance(subscriptions, dict):
        for provider, value in subscriptions.items():
            if not isinstance(provider, str) or not provider:
                raise ValueError("invalid snapshot defaults.subscriptions: provider must be a non-empty string")
            if isinstance(value, str) and value:
                pairs.append((provider, value))
            elif isinstance(value, dict) and isinstance(value.get("plan"), str) and value["plan"]:
                pairs.append((provider, value["plan"]))
            else:
                raise ValueError(f"invalid snapshot defaults.subscriptions entry for {provider!r}")
        return pairs
    if not isinstance(subscriptions, list):
        raise ValueError("invalid snapshot: 'defaults.subscriptions' must be a list or object")
    for entry in subscriptions:
        if not isinstance(entry, dict):
            raise ValueError("invalid snapshot defaults.subscriptions entry: must be an object")
        provider = entry.get("provider")
        plan = entry.get("plan") or entry.get("id")
        if not isinstance(provider, str) or not provider or not isinstance(plan, str) or not plan:
            raise ValueError("invalid snapshot defaults.subscriptions entry: needs 'provider' and 'plan'")
        pairs.append((provider, plan))
    return pairs


def _catalog_first_plans(snapshot: dict) -> dict[str, str]:
    catalog = snapshot.get("catalog")
    plans: dict[str, str] = {}
    if not isinstance(catalog, dict):
        return plans
    providers = catalog.get("providers")
    if not isinstance(providers, list):
        return plans
    for provider in providers:
        if not isinstance(provider, dict) or not isinstance(provider.get("id"), str):
            continue
        plan_list = provider.get("plans")
        if isinstance(plan_list, list) and plan_list and isinstance(plan_list[0], dict):
            first = plan_list[0].get("id")
            if isinstance(first, str) and first:
                plans[provider["id"]] = first
    return plans


def build_subscriptions(
    snapshot: dict,
    agg: Aggregator,
    used: dict,
    unmapped: list,
    observed_at: str | None,
    provider_windows: dict | None = None,
    provider_error: str | None = None,
    window_used: dict | None = None,
    codex_limits=None,
) -> dict:
    """Build usage_state v1 subscriptions (see module docstring coverage rule).

    Every subscription carries explicit ``windows`` entries for 5h/week/month
    with ``used_pct``/``resets_at`` keys: provider values for Go, nulls (with
    per-window local ``observed_usd`` when ``window_used`` is given) for local
    estimates, and nulls throughout when coverage is unknown.
    """
    if provider_windows is not None:
        if not isinstance(provider_windows, dict) or not all(
            isinstance(value, dict) for value in provider_windows.values()
        ):
            raise ValueError("provider_windows must be a {window: {...}} object")
    plan_map = _catalog_first_plans(snapshot)
    providers: list[str] = []

    def remember(provider: str | None) -> None:
        if provider and provider not in providers:
            providers.append(provider)

    for provider, plan in _defaults_subscriptions(snapshot):
        plan_map[provider] = plan
        remember(provider)
    for model_id in sorted(used):
        remember(_provider_of(model_id))
    for item in unmapped:
        model = item.get("model") if isinstance(item, dict) else None
        if isinstance(model, str):
            remember(_provider_of(model))

    messages_by_provider: dict[str, int] = {}
    for model_id, count in agg.messages_by_model.items():
        provider = _provider_of(model_id)
        if provider:
            messages_by_provider[provider] = messages_by_provider.get(provider, 0) + count
    usd_by_provider: dict[str, float] = {}
    for model_id, usd in used.items():
        provider = _provider_of(model_id)
        if provider:
            usd_by_provider[provider] = usd_by_provider.get(provider, 0.0) + float(usd)

    def window_usd_by_provider(window_name: str, provider_name: str) -> float | None:
        if not isinstance(window_used, dict):
            return None
        per_model = window_used.get(window_name)
        if not isinstance(per_model, dict):
            return None
        total = 0.0
        for model_id, usd in per_model.items():
            if _provider_of(model_id) == provider_name:
                total += float(usd)
        return round(total, 6)

    subscriptions: dict[str, dict] = {}
    if codex_limits:
        remember("openai")
    for provider in providers:
        matched = messages_by_provider.get(provider, 0)
        is_go = provider == GO_PROVIDER
        plan = plan_map.get(provider, "default")
        if provider == "openai":
            plan, windows = codex_limits or ("unknown", {})
            source = "provider" if windows else "unknown"
            coverage = "complete" if len(windows) == 2 else "partial" if windows else "unknown"
        elif is_go and provider_windows is not None:
            source, coverage = "provider", "complete"
            windows = {}
            for window_name in WINDOW_NAMES:
                raw_window = provider_windows.get(window_name)
                raw_window = raw_window if isinstance(raw_window, dict) else {}
                windows[window_name] = {
                    "used_pct": raw_window.get("used_pct"),
                    "status": raw_window.get("status"),
                    "resets_at": raw_window.get("resets_at"),
                }
        elif matched > 0:
            source, coverage = "local_estimate", "partial"
            windows = {
                window_name: {
                    "used_pct": None,
                    "resets_at": None,
                    "observed_usd": window_usd_by_provider(window_name, provider),
                }
                for window_name in WINDOW_NAMES
            }
        else:
            source, coverage = "unknown", "unknown"
            windows = {
                window_name: {"used_pct": None, "resets_at": None, "observed_usd": None}
                for window_name in WINDOW_NAMES
            }
        entry = {
            "provider": provider,
            "plan": plan,
            "source": source,
            "coverage": coverage,
            "observed_at": observed_at,
            "observed_usd": round(usd_by_provider.get(provider, 0.0), 6) if matched > 0 else None,
            "windows": windows,
        }
        if is_go and provider_error:
            entry["provider_error"] = provider_error
        subscriptions[f"{provider}/{plan}"] = entry
    return subscriptions


def build_result(
    snapshot_path: Path,
    opencode_db: Path,
    codex_dir: Path,
    claude_dir: Path,
    sources: tuple[str, ...],
    since: datetime | None = None,
    until: datetime | None = None,
    *,
    compute_windows: bool = False,
    codex_limits=None,
    provider_windows: dict | None = None,
    provider_error: str | None = None,
) -> dict:
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("models"), list):
        raise ValueError(f"invalid snapshot at {snapshot_path}: missing models list")
    index = ModelIndex(snapshot)
    generated_at_dt = utc_now()

    def collect(win_since: datetime | None, win_until: datetime | None) -> tuple[Aggregator, dict]:
        agg_inner = Aggregator(index)
        stats_inner: dict[str, dict] = {}
        if "opencode" in sources:
            stats_inner["opencode"] = collect_opencode(opencode_db, index, agg_inner, win_since, win_until)
        if "codex" in sources:
            stats_inner["codex"] = collect_codex(codex_dir, index, agg_inner, win_since, win_until)
        if "claude" in sources:
            stats_inner["claude"] = collect_claude(claude_dir, index, agg_inner, win_since, win_until)
        return agg_inner, stats_inner

    windows_map: dict[str, dict] | None = None
    if compute_windows:
        until_ref = until if until is not None else generated_at_dt
        runs: dict[str, tuple[Aggregator, dict]] = {}
        windows_map = {}
        for window_name in WINDOW_NAMES:
            agg_w, stats_w = collect(window_start(window_name, until_ref), until_ref)
            runs[window_name] = (agg_w, stats_w)
            windows_map[window_name] = agg_w.finish()[0]
        agg, source_stats = runs["week"]
        since_effective: datetime | None = window_start("week", until_ref)
        until_effective: datetime | None = until_ref
    else:
        agg, source_stats = collect(since, until)
        since_effective, until_effective = since, until

    used, by_model, unmapped = agg.finish()
    if windows_map is not None:
        windows_map["week"] = used
    total = round(sum(used.values()), 6)
    observed_at = iso_utc(until_effective if until_effective is not None else generated_at_dt)
    subscriptions = build_subscriptions(
        snapshot, agg, used, unmapped, observed_at, provider_windows, provider_error,
        windows_map, codex_limits
    )
    usage_state: dict = {
        "version": 1,
        "used_allowance_usd": used,
        "subscriptions": subscriptions,
    }
    if windows_map is not None:
        usage_state["windows"] = {
            window_name: {
                "since": iso_utc(window_start(window_name, until_effective)),
                "until": iso_utc(until_effective),
                "used_allowance_usd": windows_map[window_name],
            }
            for window_name in WINDOW_NAMES
        }
    usage_state["exhausted_model_ids"] = []
    return {
        "generated_at": iso_utc(generated_at_dt),
        "snapshot": {"path": str(snapshot_path), "fetched_at": snapshot.get("fetched_at")},
        "window": {"since": iso_utc(since_effective), "until": iso_utc(until_effective)},
        "usage_state": usage_state,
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
    parser.add_argument(
        "--windows",
        action="store_true",
        help="Compute used_allowance_usd for each of the 5h/week/month windows ending at --until; "
        "the top-level window/used_allowance_usd is the week window",
    )
    parser.add_argument(
        "--window",
        choices=list(WINDOW_NAMES),
        default=None,
        help="Single quota window (5h, week or month) ending at --until; mutually exclusive with --days/--since/--windows",
    )
    parser.add_argument(
        "--go-usage",
        action="store_true",
        help="Fetch authoritative OpenCode Go usage (Bearer $OPENCODE_GO_API_KEY if set, otherwise the active local OpenCode login); failures are reported in JSON, exit stays 0",
    )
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
    if args.window is not None and (
        args.days is not None or args.since is not None or args.windows
    ):
        print(
            "usage_state: --window is mutually exclusive with --days, --since and --windows",
            file=sys.stderr,
        )
        return 2
    try:
        until = parse_since_arg(args.until) if args.until else utc_now()
        since = parse_since_arg(args.since) if args.since else None
        if args.window is not None:
            since = window_start(args.window, until)
        elif args.days is not None:
            since = until - timedelta(days=args.days)
        if since is not None and since > until:
            raise ValueError("--since must not be after --until")
        provider_windows: dict | None = None
        provider_error: str | None = None
        if args.go_usage:
            provider_windows, provider_error = fetch_go_usage(opencode_db=args.opencode_db)
        result = build_result(
            args.snapshot,
            args.opencode_db,
            args.codex_dir,
            args.claude_dir,
            sources,
            since,
            until,
            compute_windows=args.windows,
            codex_limits=fetch_codex_limits() if "codex" in sources and not args.until else None,
            provider_windows=provider_windows,
            provider_error=provider_error,
        )
    except (OSError, ValueError, sqlite3.Error) as exc:
        print(f"usage_state: error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2 if args.pretty else None, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
