#!/usr/bin/env python3
"""Build the deterministic ParetoFront model snapshot.

Fetches:
  - OpenCode Go model catalogue + per-model monthly usage allowances
  - Artificial Analysis Intelligence Index and list-price cost per task

The snapshot is intentionally a static data file: the website, HTTP API and MCP
server derive subscription-amortized costs from it without scraping live sites
inside a request. Re-run this script to refresh prices.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any

GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"
AA_MODEL_URL = "https://artificialanalysis.ai/models/{}"
CODEX_PRICING_URL = "https://chatgpt.com/codex/pricing"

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
            "id": "openai",
            "name": "ChatGPT / Codex Pro",
            "short_name": "Codex Pro",
            "color": "#6d28d9",
            "plans": [
                {"id": "pro-100", "name": "Codex Pro $100/mo", "monthly_usd": 100},
                {"id": "pro-200", "name": "Codex Pro $200/mo", "monthly_usd": 200},
                {"id": "pro-500", "name": "Codex Pro $500/mo", "monthly_usd": 500},
            ],
            "allowance": {
                "type": "unpublished",
                "source": "assumed_1:1",
                "weekly_allowance_usd": None,
                "note": "OpenAI publishes Pro pricing and says weekly limits may apply, but not a dollar allowance. By default weekly fee is valued 1:1 with list-price usage; pass weekly_allowance_usd to model a known allowance.",
            },
        },
    ]
}

DEFAULT_SUBSCRIPTIONS: list[dict[str, Any]] = [
    {"provider": "opencode-go", "plan": "go", "monthly_usd": 10},
    {"provider": "openai", "plan": "pro-200", "monthly_usd": 200},
]


def _get(url: str, timeout: float = 45.0) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": "paretofront-snapshot/1.0"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", "replace")


def extract_initial_models(html: str) -> list[dict[str, Any]]:
    """Extract the RSC `initialModels` array embedded in an AA model page."""
    chunks: list[str] = []
    for match in re.finditer(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)', html):
        try:
            chunks.append(json.loads(match.group(1)))
        except Exception:
            pass
    text = "".join(chunks)
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        key = text.find('"initialModels":', offset)
        if key < 0:
            break
        i = key + len('"initialModels":')
        while i < len(text) and text[i] in " \n\t":
            i += 1
        if i >= len(text) or text[i] != "[":
            offset = i
            continue
        depth = 0
        j = i
        in_string = False
        escaped = False
        while j < len(text):
            char = text[j]
            if in_string:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    in_string = False
            else:
                if char == '"':
                    in_string = True
                elif char == "[":
                    depth += 1
                elif char == "]":
                    depth -= 1
                    if depth == 0:
                        j += 1
                        break
            j += 1
        try:
            array = json.loads(text[i:j])
            if isinstance(array, list):
                out.extend(item for item in array if isinstance(item, dict))
        except Exception:
            pass
        offset = j
    return out


def parse_aa_row(slug: str, rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    row = next((item for item in rows if item.get("slug") == slug), None)
    if row is None:
        return None
    intelligence = row.get("intelligenceIndex")
    cost_per_task = ((row.get("intelligenceIndexCostPerTask") or {}).get("cost") or {}).get("total") if isinstance(row.get("intelligenceIndexCostPerTask"), dict) else None
    if intelligence is None or cost_per_task is None:
        return None
    data: dict[str, Any] = {
        "aa_slug": slug,
        "aa_name": row.get("name"),
        "intelligence": round(float(intelligence), 2),
        "aa_cost_per_task": round(float(cost_per_task), 6),
    }
    for source_key, target_key in (
        ("releaseDate", "aa_release_date"),
        ("price1mInputTokens", "aa_input_price_per_m"),
        ("price1mOutputTokens", "aa_output_price_per_m"),
        ("cacheHitPrice", "aa_cache_hit_price"),
    ):
        value = row.get(source_key)
        if isinstance(value, (int, float)):
            data[target_key] = value
    return data


def fetch_aa_row(slug: str) -> dict[str, Any] | None:
    try:
        return parse_aa_row(slug, extract_initial_models(_get(AA_MODEL_URL.format(slug))))
    except Exception:
        return None


def fetch_aa_rows(slugs: list[str]) -> dict[str, dict[str, Any] | None]:
    unique = sorted(set(slugs))
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(fetch_aa_row, unique))
    return dict(zip(unique, results))


def build_snapshot(
    go_payload: dict[str, Any] | list[dict[str, Any]],
    aa_by_slug: dict[str, dict[str, Any] | None],
    fetched_at: str | None = None,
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
        }
        for extra in ("aa_release_date", "aa_input_price_per_m", "aa_output_price_per_m", "aa_cache_hit_price"):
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
        for extra in ("aa_release_date", "aa_input_price_per_m", "aa_output_price_per_m", "aa_cache_hit_price"):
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
            "artificial_analysis": "https://artificialanalysis.ai/models/<slug>",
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
            "codex_pro_weekly_allowance": "unpublished; default 1:1 weekly fee; user may override weekly_allowance_usd",
            "aa_metric": "Artificial Analysis Intelligence Index and cost per task; benchmark estimate, not an actual bill",
        },
        "defaults": {"subscriptions": DEFAULT_SUBSCRIPTIONS, "horizon": "week"},
        "catalog": CATALOG,
        "models": models,
        "skipped": skipped,
    }


def fetch_live_snapshot() -> dict[str, Any]:
    go_payload = json.loads(_get(GO_MODELS_URL, timeout=30.0))
    go_models = go_payload.get("data", [])
    slugs = [
        GO_AA_MAP[item["id"]]
        for item in go_models
        if item.get("type") == "chat" and item.get("id") in GO_AA_MAP
    ] + [slug for _, slug in OPENAI_MODELS]
    aa_by_slug = fetch_aa_rows(slugs)
    return build_snapshot(go_payload, aa_by_slug)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="site/snapshot.json", help="Output snapshot path")
    args = parser.parse_args(argv)
    snapshot = fetch_live_snapshot()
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
