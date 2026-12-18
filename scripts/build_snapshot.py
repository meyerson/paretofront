#!/usr/bin/env python3
"""Build the deterministic ParetoFront model snapshot.

Fetches:
  - OpenCode Go model catalogue + per-model monthly usage allowances
  - Artificial Analysis Data API (official, authenticated) for Intelligence Index
    and list-price cost per task

The snapshot is intentionally a static data file: the website, HTTP API and MCP
server derive subscription-amortized costs from it without network calls inside
a request. Re-run this script to refresh prices.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"
ZEN_MODELS_URL = "https://opencode.ai/zen/v1/models"
AA_API_URL = "https://artificialanalysis.ai/api/v2/language/models/free"
AA_API_KEY_ENV = "AA_KEY"
CODEX_PRICING_URL = "https://chatgpt.com/codex/pricing"
USER_AGENT = "paretofront-snapshot/1.0 (+https://github.com/meyerson/paretofront)"

# Go model id -> Artificial Analysis slug.
GO_AA_MAP: dict[str, str] = {
    "deepseek-v4.1-flash": "deepseek-v4-1-flash",
    "deepseek-v4.1-flash-fast": "deepseek-v4-1-flash-fast",
    "deepseek-v4-pro": "deepseek-v4-pro",
    "glm-5.3": "glm-5-3",
    "glm-5.3-flash": "glm-5-3-flash",
    "glm-5.4": "glm-5-4",
    "grok-4.7": "grok-4-7",
    "gpt-5.6-luna": "gpt-5-6-luna",
    "gpt-6-luna": "gpt-6-luna",
    "claude-haiku-5-5": "claude-haiku-5-5",
    "kimi-k3": "kimi-k3-low",
    "kimi-k3.1-pro": "kimi-k3-1-pro",
    "mimo-v2.6-flash": "mimo-v2-6-flash",
    "mimo-v2.6-pro": "mimo-v2-6-pro",
    "minimax-m3": "minimax-m3",
    "minimax-m3.1-flash": "minimax-m3-1-flash",
    "minimax-m4": "minimax-m4",
    "qwen3.8-max": "qwen3-8-max",
    "qwen3.8-flash": "qwen3-8-flash-next",
    "qwen3.7-plus": "qwen3-7-plus",
    "qwen4-max": "qwen4-max",
    "gemini-4-argon": "gemini-4-argon",
    "hy4": "tencent-hy4",
    "hy4-flash": "tencent-hy4-flash",
    "longcat-2.5": "longcat-2-5",
    "step-5": "step-5",
    "muse-ember-1.1": "muse-ember-1-1",
}

# OpenAI models available in Codex / ChatGPT Pro; names are the display names.
OPENAI_MODELS: list[tuple[str, str]] = [
    ("GPT-6.3 Astra", "gpt-6-3-astra"),
    ("GPT-6.2 Astra", "gpt-6-2-astra"),
    ("GPT-6.2 Sol", "gpt-6-2-sol"),
    ("GPT-6 Astra", "gpt-6-astra"),
    ("GPT-6 Sol", "gpt-6-sol"),
    ("GPT-6.1 Sol", "gpt-6-1-sol"),
    ("GPT-6.1 Terra", "gpt-6-1-terra"),
    ("GPT-6 Luna", "gpt-6-luna"),
    ("GPT-5.6 Terra", "gpt-5-6-terra"),
    ("GPT-5.6 Luna", "gpt-5-6-luna"),
]

# OpenCode Free (Zen) chat model id -> Artificial Analysis slug.
OPENCODE_FREE_MODELS: dict[str, str] = {
    "deepseek-v4.1-flash-free": "deepseek-v4-1-flash",
    "muse-ember-1.1-free": "muse-ember-1-1",
    "hy4-flash-free": "tencent-hy4-flash",
    "mimo-v2.6-flash-free": "mimo-v2-6-flash",
    "nemotron-3.5-super-vl-free": "nemotron-3-5-super-vl",
    "nemotron-3.5-lightning-free": "nemotron-3-5-lightning",
}

CATALOG: dict[str, Any] = {
    "providers": [
        {
            "id": "opencode-go",
            "name": "OpenCode Go",
            "short_name": "Go",
            "color": "#0f766e",
            "plans": [
                {"id": "go", "name": "Go", "monthly_usd": 10, "allowance_key": "go"},
                {"id": "go-plus", "name": "Go Plus", "monthly_usd": 40, "allowance_key": "go-plus"},
                {
                    "id": "go-teams",
                    "name": "Go Teams",
                    "monthly_usd": 20,
                    "allowance_key": "go-teams",
                    "note": "per member / month",
                },
            ],
            "allowance": {
                "type": "per_model_monthly_usd",
                "source": "published",
                "five_hour_fraction": 0.2,
                "weekly_fraction": 0.5,
                "monthly_fraction": 1.0,
                "note": "Per-model monthly Go allowance from the live Go models endpoint; 5-hour cap 20%, weekly cap 50%, monthly cap 100%.",
            },
        },
        {
            "id": "opencode",
            "name": "OpenCode Free (Zen)",
            "short_name": "OpenCode Free",
            "color": "#15803d",
            "plans": [
                {"id": "free", "name": "Free", "monthly_usd": 0},
            ],
            "allowance": {
                "type": "free_unmetered",
                "source": "unpublished_daily_limit",
                "note": "Free chat models: $0 subscription and $0 effective cost per AA task. Daily request limit is unpublished and enforced per IP; not modeled.",
            },
        },
        {
            "id": "openai",
            "name": "ChatGPT / Codex",
            "short_name": "Codex",
            "color": "#6d28d9",
            "plans": [
                {
                    "id": "free",
                    "name": "Free",
                    "monthly_usd": 0,
                    "model_ids": ["openai/gpt-6-luna"],
                    "note": "Limited trial access; modeled for GPT-6 Luna only",
                },
                {"id": "go", "name": "Go", "monthly_usd": 8},
                {"id": "plus", "name": "Plus", "monthly_usd": 20},
                {"id": "pro-100", "name": "Codex Pro", "monthly_usd": 100},
                {"id": "pro-200", "name": "Codex Pro", "monthly_usd": 200},
                {"id": "pro-500", "name": "Codex Pro", "monthly_usd": 500},
            ],
            "allowance": {
                "type": "unpublished",
                "source": "unknown_allowance",
                "weekly_allowance_usd": None,
                "note": "OpenAI publishes ChatGPT Free/Go/Plus and Pro pricing, but not weekly dollar allowances. Paid plans have unknown allowance unless weekly_allowance_usd is supplied (never inferred 1:1 from the fee). Free is a $0 limited trial modeled for GPT-6 Luna only.",
            },
        },
    ]
}

DEFAULT_SUBSCRIPTIONS: list[dict[str, Any]] = [
    {"provider": "opencode-go", "plan": "go", "monthly_usd": 10},
    {"provider": "openai", "plan": "pro-200", "monthly_usd": 200},
]


def _get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 45.0) -> dict[str, Any]:
    request_headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if headers:
        request_headers.update(headers)
    request = urllib.request.Request(url, headers=request_headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise RuntimeError(
                f"Request rejected (HTTP {exc.code}) for {url}; for Artificial Analysis "
                f"check the {AA_API_KEY_ENV} secret and key tier/permissions"
            ) from exc
        if exc.code == 429:
            retry_after = exc.headers.get("Retry-After", "unknown")
            raise RuntimeError(
                f"Rate limit exceeded (HTTP 429) for {url}; Retry-After={retry_after}s"
            ) from exc
        raise RuntimeError(f"Request failed (HTTP {exc.code}) for {url}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError(f"Expected a JSON object from {url}")
    return payload


def parse_aa_api_row(row: dict[str, Any]) -> dict[str, Any] | None:
    """Normalize one Artificial Analysis Data API model row."""
    if not isinstance(row, dict):
        return None
    slug = row.get("slug")
    if not isinstance(slug, str) or not slug:
        return None
    evaluations = row.get("evaluations") if isinstance(row.get("evaluations"), dict) else {}
    intelligence = evaluations.get("artificial_analysis_intelligence_index")
    cost_block = (
        row.get("artificial_analysis_intelligence_index_cost")
        if isinstance(row.get("artificial_analysis_intelligence_index_cost"), dict)
        else {}
    )
    per_task = cost_block.get("cost_per_task") if isinstance(cost_block.get("cost_per_task"), dict) else {}
    cost_per_task = per_task.get("total_cost")
    if (
        not isinstance(intelligence, (int, float))
        or isinstance(intelligence, bool)
        or not isinstance(cost_per_task, (int, float))
        or isinstance(cost_per_task, bool)
    ):
        return None
    data: dict[str, Any] = {
        "aa_slug": slug,
        "aa_name": row.get("name"),
        "intelligence": round(float(intelligence), 2),
        "aa_cost_per_task": round(float(cost_per_task), 6),
    }
    if isinstance(row.get("id"), str) and row["id"]:
        data["aa_id"] = row["id"]
    creator = row.get("model_creator") if isinstance(row.get("model_creator"), dict) else {}
    if isinstance(creator.get("name"), str) and creator["name"]:
        data["aa_creator"] = creator["name"]
    if isinstance(row.get("release_date"), str) and row["release_date"]:
        data["aa_release_date"] = row["release_date"]
    pricing = row.get("pricing") if isinstance(row.get("pricing"), dict) else {}
    for source_key, target_key in (
        ("price_1m_input_tokens", "aa_input_price_per_m"),
        ("price_1m_output_tokens", "aa_output_price_per_m"),
        ("price_1m_cache_hit_tokens", "aa_cache_hit_price"),
    ):
        value = pricing.get(source_key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            data[target_key] = value
    return data


def fetch_aa_models(api_key: str) -> tuple[dict[str, dict[str, Any]], float | None]:
    """Fetch all language models from the official Artificial Analysis API."""
    if not api_key:
        raise RuntimeError(
            f"{AA_API_KEY_ENV} is not set; export it locally or add it as a GitHub Actions secret"
        )
    by_slug: dict[str, dict[str, Any]] = {}
    page = 1
    max_pages = 20
    index_version: float | None = None
    while True:
        url = f"{AA_API_URL}?page={page}"
        payload = _get_json(url, headers={"x-api-key": api_key}, timeout=45.0)
        version = payload.get("intelligence_index_version")
        if isinstance(version, (int, float)) and not isinstance(version, bool):
            index_version = float(version)
        rows = payload.get("data")
        if not isinstance(rows, list):
            raise RuntimeError("Artificial Analysis API response is missing a data list")
        for row in rows:
            parsed = parse_aa_api_row(row)
            if parsed is not None:
                by_slug[parsed["aa_slug"]] = parsed
        pagination = payload.get("pagination") if isinstance(payload.get("pagination"), dict) else {}
        if not pagination.get("has_more"):
            break
        next_page = pagination.get("page", page)
        page = int(next_page) + 1 if isinstance(next_page, (int, float)) else page + 1
        if page > max_pages:
            raise RuntimeError(f"Artificial Analysis API pagination exceeded {max_pages} pages")
    return by_slug, index_version


def build_snapshot(
    go_payload: dict[str, Any] | list[dict[str, Any]],
    aa_by_slug: dict[str, dict[str, Any] | None],
    fetched_at: str | None = None,
    aa_index_version: float | None = None,
    zen_payload: dict[str, Any] | list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a snapshot from already-fetched upstream data (pure function)."""
    go_models = go_payload.get("data", []) if isinstance(go_payload, dict) else go_payload
    models: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []

    for go_model in go_models:
        model_id = go_model.get("id", "")
        if go_model.get("type") != "chat" or model_id not in GO_AA_MAP:
            continue
        limits = {
            key: float(value)
            for key, value in ((go_model.get("go") or {}).get("monthly_usage") or {}).items()
            if key in ("go", "go-plus", "go-teams") and isinstance(value, (int, float))
        }
        if not limits:
            continue
        slug = GO_AA_MAP[model_id]
        aa = aa_by_slug.get(slug)
        if not aa:
            skipped.append({"model": f"opencode-go/{model_id}", "reason": "no AA intelligence/cost data"})
            continue
        cost = go_model.get("cost") or {}
        text_cost = cost.get("text") or {}
        input_price = (text_cost.get("input") or {}).get("price")
        cache_read_price = ((text_cost.get("input") or {}).get("cache") or {}).get("read")
        output_price = (text_cost.get("output") or {}).get("price")
        limits_data = go_model.get("limit") or {}
        entry: dict[str, Any] = {
            "provider": "opencode-go",
            "model_id": f"opencode-go/{model_id}",
            "source_id": model_id,
            "name": go_model.get("name") or aa.get("aa_name") or model_id,
            "aa_slug": slug,
            "aa_name": aa.get("aa_name"),
            "intelligence": aa["intelligence"],
            "aa_cost_per_task": aa["aa_cost_per_task"],
            "monthly_allowances": limits,
            "release_date": go_model.get("release_date"),
            "context_tokens": limits_data.get("context"),
            "max_output_tokens": limits_data.get("output"),
            "input_price_per_m": input_price,
            "output_price_per_m": output_price,
            "cache_read_price_per_m": cache_read_price,
        }
        for extra in (
            "aa_id",
            "aa_creator",
            "aa_release_date",
            "aa_input_price_per_m",
            "aa_output_price_per_m",
            "aa_cache_hit_price",
        ):
            if extra in aa:
                entry[extra] = aa[extra]
        models.append(entry)

    for display_name, slug in OPENAI_MODELS:
        aa = aa_by_slug.get(slug)
        if not aa:
            skipped.append({"model": f"openai/{slug}", "reason": "no AA intelligence/cost data"})
            continue
        entry = {
            "provider": "openai",
            "model_id": f"openai/{slug}",
            "source_id": slug,
            "name": display_name,
            "aa_slug": slug,
            "aa_name": aa.get("aa_name"),
            "intelligence": aa["intelligence"],
            "aa_cost_per_task": aa["aa_cost_per_task"],
        }
        for extra in (
            "aa_id",
            "aa_creator",
            "aa_release_date",
            "aa_input_price_per_m",
            "aa_output_price_per_m",
            "aa_cache_hit_price",
        ):
            if extra in aa:
                entry[extra] = aa[extra]
        models.append(entry)

    zen_models = (
        (zen_payload.get("data", []) if isinstance(zen_payload, dict) else zen_payload)
        if zen_payload
        else []
    )
    for zen_model in zen_models:
        zen_id = zen_model.get("id", "")
        if zen_model.get("type") != "chat" or zen_id not in OPENCODE_FREE_MODELS:
            continue
        slug = OPENCODE_FREE_MODELS[zen_id]
        aa = aa_by_slug.get(slug)
        if not aa:
            skipped.append({"model": f"opencode/{zen_id}", "reason": "no AA intelligence/cost data"})
            continue
        limits_data = zen_model.get("limit") or {}
        entry = {
            "provider": "opencode",
            "model_id": f"opencode/{zen_id}",
            "source_id": zen_id,
            "name": zen_model.get("name") or aa.get("aa_name") or zen_id,
            "aa_slug": slug,
            "aa_name": aa.get("aa_name"),
            "intelligence": aa["intelligence"],
            "aa_cost_per_task": aa["aa_cost_per_task"],
            "release_date": zen_model.get("release_date"),
            "context_tokens": limits_data.get("context"),
            "max_output_tokens": limits_data.get("output"),
            "input_price_per_m": 0,
            "output_price_per_m": 0,
        }
        for extra in (
            "aa_id",
            "aa_creator",
            "aa_release_date",
            "aa_input_price_per_m",
            "aa_output_price_per_m",
            "aa_cache_hit_price",
        ):
            if extra in aa:
                entry[extra] = aa[extra]
        models.append(entry)

    models.sort(key=lambda item: (item["provider"], item["name"].lower()))
    timestamp = fetched_at or dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "schema_version": 1,
        "fetched_at": timestamp,
        "sources": {
            "opencode_go_models": GO_MODELS_URL,
            "opencode_zen_models": ZEN_MODELS_URL,
            "artificial_analysis": AA_API_URL,
            "openai_codex_pricing": CODEX_PRICING_URL,
        },
        "assumptions": {
            "go_five_hour_cap_fraction": 0.2,
            "go_weekly_cap_fraction": 0.5,
            "go_monthly_cap_fraction": 1.0,
            "weeks_per_month": 52 / 12,
            "days_per_month": 7 * (52 / 12),
            "horizon_fee_formula": "monthly_usd * horizon_days / (7 * 52 / 12)",
            "effective_cost_formula": "subscription_horizon_fee_usd * aa_cost_per_task / horizon_allowance_usd",
            "codex_pro_weekly_allowance": "OpenAI ChatGPT paid plans (Go/Plus/Pro): weekly dollar allowance unpublished; unknown unless weekly_allowance_usd override is supplied (no default 1:1)",
            "free_plans": "OpenAI/ChatGPT Free and OpenCode Free (Zen): $0 subscription fee, $0 effective cost per task, no published dollar allowance; unpublished daily/free usage limits not modeled. The website workload planner excludes or flags unknown/free quotas unless explicit assumed AA units are supplied",
            "aa_metric": "Artificial Analysis Intelligence Index and cost per task from the official Data API; attribution required; benchmark estimate, not an actual bill",
            **({"aa_intelligence_index_version": aa_index_version} if aa_index_version is not None else {}),
        },
        "defaults": {"subscriptions": DEFAULT_SUBSCRIPTIONS, "horizon": "week"},
        "catalog": CATALOG,
        "models": models,
        "skipped": skipped,
    }


def fetch_live_snapshot(api_key: str | None = None) -> dict[str, Any]:
    key = os.environ.get(AA_API_KEY_ENV, "") if api_key is None else api_key
    go_payload = _get_json(GO_MODELS_URL, timeout=30.0)
    zen_payload = _get_json(ZEN_MODELS_URL, timeout=30.0)
    aa_by_slug, aa_index_version = fetch_aa_models(key)
    return build_snapshot(
        go_payload,
        aa_by_slug,
        aa_index_version=aa_index_version,
        zen_payload=zen_payload,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="site/snapshot.json", help="Output snapshot path")
    args = parser.parse_args(argv)
    try:
        snapshot = fetch_live_snapshot()
    except RuntimeError as exc:
        print(f"build_snapshot: error: {exc}", file=sys.stderr)
        return 1
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")
    print(
        f"wrote {output} with {len(snapshot['models'])} models "
        f"({len(snapshot.get('skipped', []))} skipped) fetched_at={snapshot['fetched_at']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
