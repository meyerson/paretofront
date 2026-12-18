"""Tests for scripts/build_snapshot.py and the committed snapshot.

Stdlib + pytest only, no network: build_snapshot is exercised as a pure
function over small fixtures.
"""
from __future__ import annotations

import datetime as dt
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILDER_PATH = ROOT / "scripts" / "build_snapshot.py"
SNAPSHOT_PATH = ROOT / "site" / "snapshot.json"


def _load_builder():
    spec = importlib.util.spec_from_file_location("build_snapshot", BUILDER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


build_snapshot_mod = _load_builder()

FETCHED_AT = "2026-01-01T00:00:00Z"


def _aa_row_parsed(name="Fixture Model", intelligence=40.0, cost=0.5, **extra):
    row = {
        "aa_slug": None,
        "aa_name": name,
        "intelligence": intelligence,
        "aa_cost_per_task": cost,
    }
    row.update(extra)
    return row


def _fixtures():
    go_payload = {
        "data": [
            {
                "id": "deepseek-v4.1-flash",
                "type": "chat",
                "name": "DeepSeek V4.1 Flash Fixture",
                "release_date": "2026-01-01",
                "go": {
                    "monthly_usage": {
                        "go": 100,
                        "go-plus": 200,
                        "go-teams": 105,
                        "ignored-plan": 999,
                    }
                },
                "cost": {"text": {"input": {"price": 0.15}, "output": {"price": 0.6}}},
                "limit": {"context": 1000000, "output": 384000},
            },
            # Non-chat model: must be skipped even though it is in GO_AA_MAP.
            {
                "id": "glm-5.3",
                "type": "embedding",
                "name": "GLM Embedding (not chat)",
                "go": {"monthly_usage": {"go": 200}},
            },
            # Chat model with no AA data: must be skipped and reported.
            {
                "id": "minimax-m3",
                "type": "chat",
                "name": "MiniMax M3 (no AA)",
                "go": {"monthly_usage": {"go": 60}},
            },
            # Chat model not in GO_AA_MAP: must be skipped silently.
            {
                "id": "not-a-mapped-model",
                "type": "chat",
                "name": "Unmapped",
                "go": {"monthly_usage": {"go": 10}},
            },
            # Chat model in the map but without monthly allowance: skipped.
            {
                "id": "qwen4-max",
                "type": "chat",
                "name": "Qwen4 Max (no allowance)",
                "go": {"monthly_usage": {}},
            },
        ]
    }
    aa_by_slug = {
        "deepseek-v4-1-flash": _aa_row_parsed(
            name="DeepSeek V4.1 Flash 1214 (Max)",
            intelligence=40.64,
            cost=0.857478,
            aa_input_price_per_m=0.3,
            aa_cache_hit_price=0.003,
        ),
        "glm-5-3": _aa_row_parsed(name="GLM-5.3 (Max)", intelligence=31.55, cost=5.009265),
        "minimax-m3": None,
        "qwen4-max": _aa_row_parsed(name="Qwen4 Max", intelligence=42.79, cost=3.268133),
        # One OpenAI model with data; the other OPENAI_MODELS entries are
        # absent and must land in `skipped`.
        "gpt-6-3-astra": _aa_row_parsed(
            name="GPT-6.3 Astra (Max)", intelligence=64.03, cost=6.130936
        ),
        "nemotron-3-5-lightning": None,
    }
    return go_payload, aa_by_slug


def _zen_fixture():
    return {
        "data": [
            {
                "id": "deepseek-v4.1-flash-free",
                "type": "chat",
                "name": "DeepSeek V4.1 Flash 1214 Free",
                "release_date": "2026-08-01",
                "limit": {"context": 200000, "output": 64000},
                "cost": {"text": {"input": {"price": 0}, "output": {"price": 0}}},
            },
            # Mapped free model without AA data: must be skipped and reported.
            {
                "id": "nemotron-3.5-lightning-free",
                "type": "chat",
                "name": "Nemotron Lightning Free",
                "limit": {"context": 128000, "output": 32000},
            },
            # Non-chat and unmapped models are ignored silently.
            {"id": "big-pickle", "type": "chat", "name": "Big Pickle"},
            {"id": "jev-1.13-free", "type": "decision", "name": "Jev"},
        ]
    }


def test_build_snapshot_maps_go_chat_model_with_allowances_and_prices():
    snapshot = build_snapshot_mod.build_snapshot(
        *_fixtures(), fetched_at=FETCHED_AT, zen_payload=_zen_fixture()
    )

    go_models = [m for m in snapshot["models"] if m["provider"] == "opencode-go"]
    assert len(go_models) == 1
    model = go_models[0]
    assert model["model_id"] == "opencode-go/deepseek-v4.1-flash"
    assert model["source_id"] == "deepseek-v4.1-flash"
    assert model["name"] == "DeepSeek V4.1 Flash Fixture"
    assert model["aa_slug"] == "deepseek-v4-1-flash"
    assert model["aa_name"] == "DeepSeek V4.1 Flash 1214 (Max)"
    assert model["intelligence"] == 40.64
    assert model["aa_cost_per_task"] == 0.857478
    # Only known plan keys survive, values coerced to float.
    assert model["monthly_allowances"] == {"go": 100.0, "go-plus": 200.0, "go-teams": 105.0}
    assert model["input_price_per_m"] == 0.15
    assert model["output_price_per_m"] == 0.6
    assert model["context_tokens"] == 1000000
    assert model["max_output_tokens"] == 384000
    assert model["release_date"] == "2026-01-01"
    assert model["aa_input_price_per_m"] == 0.3


def test_build_snapshot_skips_non_chat_missing_aa_unmapped_and_no_allowance():
    snapshot = build_snapshot_mod.build_snapshot(
        *_fixtures(), fetched_at=FETCHED_AT, zen_payload=_zen_fixture()
    )

    ids = {m["model_id"] for m in snapshot["models"]}
    assert "opencode-go/glm-5.3" not in ids  # non-chat
    assert "opencode-go/minimax-m3" not in ids  # no AA data
    assert "opencode-go/not-a-mapped-model" not in ids  # not in GO_AA_MAP
    assert "opencode-go/qwen4-max" not in ids  # no monthly allowance

    skipped = {(s["model"], s["reason"]) for s in snapshot["skipped"]}
    assert ("opencode-go/minimax-m3", "no AA intelligence/cost data") in skipped
    # Non-chat / unmapped / no-allowance models are skipped without a record.
    assert not any("glm-5.3" in model for model, _ in skipped)
    assert not any("not-a-mapped-model" in model for model, _ in skipped)
    assert not any("qwen4-max" in model for model, _ in skipped)


def test_build_snapshot_maps_openai_models():
    snapshot = build_snapshot_mod.build_snapshot(
        *_fixtures(), fetched_at=FETCHED_AT, zen_payload=_zen_fixture()
    )

    openai_models = [m for m in snapshot["models"] if m["provider"] == "openai"]
    assert len(openai_models) == 1
    model = openai_models[0]
    assert model["model_id"] == "openai/gpt-6-3-astra"
    assert model["source_id"] == "gpt-6-3-astra"
    assert model["name"] == "GPT-6.3 Astra"
    assert model["aa_slug"] == "gpt-6-3-astra"
    assert model["intelligence"] == 64.03
    assert model["aa_cost_per_task"] == 6.130936
    assert "monthly_allowances" not in model

    # Every other OPENAI_MODELS entry had no AA data and is reported skipped.
    skipped_models = {s["model"] for s in snapshot["skipped"]}
    assert "openai/gpt-6-astra" in skipped_models
    assert len(skipped_models) >= len(build_snapshot_mod.OPENAI_MODELS) - 1


def test_build_snapshot_envelope_schema_sources_assumptions_defaults_catalog():
    snapshot = build_snapshot_mod.build_snapshot(
        *_fixtures(), fetched_at=FETCHED_AT, zen_payload=_zen_fixture()
    )

    assert snapshot["schema_version"] == 1
    assert snapshot["fetched_at"] == FETCHED_AT
    assert snapshot["sources"]["opencode_go_models"] == build_snapshot_mod.GO_MODELS_URL
    assert snapshot["sources"]["opencode_zen_models"] == build_snapshot_mod.ZEN_MODELS_URL
    assert snapshot["sources"]["artificial_analysis"] == build_snapshot_mod.AA_API_URL
    assert "artificialanalysis.ai/api/v2/" in snapshot["sources"]["artificial_analysis"]
    assert snapshot["sources"]["openai_codex_pricing"] == build_snapshot_mod.CODEX_PRICING_URL
    assert snapshot["assumptions"]["go_five_hour_cap_fraction"] == 0.2
    assert snapshot["assumptions"]["go_weekly_cap_fraction"] == 0.5
    assert snapshot["assumptions"]["go_monthly_cap_fraction"] == 1.0
    assert snapshot["assumptions"]["days_per_month"] == 7 * (52 / 12)
    assert "weekly_allowance_usd" in snapshot["assumptions"]["codex_pro_weekly_allowance"]
    assert snapshot["defaults"]["horizon"] == "week"
    assert snapshot["defaults"]["subscriptions"] == [
        {"provider": "opencode-go", "plan": "go", "monthly_usd": 10},
        {"provider": "openai", "plan": "pro-200", "monthly_usd": 200},
    ]
    providers = {p["id"]: p for p in snapshot["catalog"]["providers"]}
    assert set(providers) == {"opencode-go", "opencode", "openai"}
    assert [p["id"] for p in providers["opencode-go"]["plans"]] == [
        "go",
        "go-plus",
        "go-teams",
    ]
    assert [p["id"] for p in providers["openai"]["plans"]] == [
        "free",
        "go",
        "plus",
        "pro-100",
        "pro-200",
        "pro-500",
    ]
    assert [p["id"] for p in providers["opencode"]["plans"]] == ["free"]
    assert providers["opencode-go"]["plans"][2]["monthly_usd"] == 20
    assert providers["opencode"]["plans"][0]["monthly_usd"] == 0
    free_plan = providers["openai"]["plans"][0]
    assert free_plan["monthly_usd"] == 0
    assert free_plan["model_ids"] == ["openai/gpt-6-luna"]
    assert providers["openai"]["plans"][1]["monthly_usd"] == 8
    assert providers["openai"]["plans"][2]["monthly_usd"] == 20


def test_build_snapshot_maps_opencode_free_models_without_dollar_allowance():
    snapshot = build_snapshot_mod.build_snapshot(
        *_fixtures(), fetched_at=FETCHED_AT, zen_payload=_zen_fixture()
    )
    free_models = [m for m in snapshot["models"] if m["provider"] == "opencode"]
    assert len(free_models) == 1
    model = free_models[0]
    assert model["model_id"] == "opencode/deepseek-v4.1-flash-free"
    assert model["source_id"] == "deepseek-v4.1-flash-free"
    assert model["name"] == "DeepSeek V4.1 Flash 1214 Free"
    assert model["intelligence"] == 40.64
    assert model["aa_cost_per_task"] == 0.857478
    assert model["input_price_per_m"] == 0
    assert model["output_price_per_m"] == 0
    assert model["context_tokens"] == 200000
    assert model["max_output_tokens"] == 64000
    assert model["aa_cache_hit_price"] == 0.003
    assert "monthly_allowances" not in model
    skipped = {(s["model"], s["reason"]) for s in snapshot["skipped"]}
    assert ("opencode/nemotron-3.5-lightning-free", "no AA intelligence/cost data") in skipped
    assert not any("big-pickle" in model_id for model_id, _ in skipped)


def test_parse_aa_api_row_extracts_intelligence_cost_and_numeric_extras():
    row = {
        "id": "aa-model-id",
        "slug": "gpt-6-3-astra",
        "name": "GPT-6.3 Astra (Max)",
        "release_date": "2026-08-18",
        "model_creator": {"id": "creator-id", "name": "OpenAI"},
        "evaluations": {
            "artificial_analysis_intelligence_index": 64.031,
            "artificial_analysis_coding_index": 60.0,
        },
        "artificial_analysis_intelligence_index_cost": {
            "total_cost": 1234.5,
            "cost_per_task": {"total_cost": 6.1309364},
        },
        "pricing": {
            "price_1m_input_tokens": 8,
            "price_1m_output_tokens": 40,
            "price_1m_cache_hit_tokens": 0.4,
            "price_1m_cache_write_tokens": None,
        },
    }
    parsed = build_snapshot_mod.parse_aa_api_row(row)
    assert parsed == {
        "aa_slug": "gpt-6-3-astra",
        "aa_name": "GPT-6.3 Astra (Max)",
        "aa_id": "aa-model-id",
        "aa_creator": "OpenAI",
        "aa_release_date": "2026-08-18",
        "intelligence": 64.03,
        "aa_cost_per_task": 6.130936,
        "aa_input_price_per_m": 8,
        "aa_output_price_per_m": 40,
        "aa_cache_hit_price": 0.4,
    }


def test_parse_aa_api_row_returns_none_for_missing_or_incomplete_rows():
    base = {
        "slug": "no-cost",
        "evaluations": {"artificial_analysis_intelligence_index": 10},
        "artificial_analysis_intelligence_index_cost": {"cost_per_task": {}},
    }
    assert build_snapshot_mod.parse_aa_api_row(None) is None
    assert build_snapshot_mod.parse_aa_api_row({"evaluations": {}}) is None
    assert build_snapshot_mod.parse_aa_api_row(base) is None
    no_intel = {
        "slug": "no-intelligence",
        "evaluations": {},
        "artificial_analysis_intelligence_index_cost": {"cost_per_task": {"total_cost": 1.0}},
    }
    assert build_snapshot_mod.parse_aa_api_row(no_intel) is None


def test_fetch_aa_models_paginates_and_uses_api_key_header(monkeypatch):
    calls = []
    pages = [
        {
            "tier": "free",
            "intelligence_index_version": 5,
            "pagination": {"page": 1, "page_size": 200, "total_pages": 2, "has_more": True},
            "data": [
                {
                    "slug": "model-a",
                    "name": "Model A",
                    "evaluations": {"artificial_analysis_intelligence_index": 40},
                    "artificial_analysis_intelligence_index_cost": {
                        "cost_per_task": {"total_cost": 0.5}
                    },
                }
            ],
        },
        {
            "tier": "free",
            "intelligence_index_version": 5,
            "pagination": {"page": 2, "page_size": 200, "total_pages": 2, "has_more": False},
            "data": [
                {
                    "slug": "model-b",
                    "name": "Model B",
                    "evaluations": {"artificial_analysis_intelligence_index": 50},
                    "artificial_analysis_intelligence_index_cost": {
                        "cost_per_task": {"total_cost": 1.5}
                    },
                }
            ],
        },
    ]

    def fake_get_json(url, headers=None, timeout=45.0):
        calls.append((url, headers))
        return pages[len(calls) - 1]

    monkeypatch.setattr(build_snapshot_mod, "_get_json", fake_get_json)
    rows, version = build_snapshot_mod.fetch_aa_models("test-key")
    assert version == 5
    assert set(rows) == {"model-a", "model-b"}
    assert rows["model-b"]["intelligence"] == 50
    assert len(calls) == 2
    assert calls[0][0].endswith("?page=1")
    assert calls[1][0].endswith("?page=2")
    assert calls[0][1] == {"x-api-key": "test-key"}


def test_fetch_aa_models_requires_api_key():
    try:
        build_snapshot_mod.fetch_aa_models("")
    except RuntimeError as exc:
        assert "AA_KEY" in str(exc)
    else:
        raise AssertionError("missing API key should fail loudly")


def test_committed_snapshot_exists_and_has_expected_shape():
    assert SNAPSHOT_PATH.exists(), f"missing committed snapshot: {SNAPSHOT_PATH}"
    snapshot = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))

    assert snapshot["schema_version"] == 1
    fetched_at = snapshot["fetched_at"]
    assert fetched_at.endswith("Z")
    parsed_at = dt.datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))
    assert parsed_at.tzinfo is not None

    models = snapshot["models"]
    # AA 5.1 measured catalogue (22 models at refresh) is smaller than earlier
    # snapshots. Pin shape/coverage, not exact counts: CI validates
    # schema_version + non-empty models; here require all three providers
    # present, unique ids, a substantial total, and positive measured values.
    assert len(models) >= 20
    model_ids = [model["model_id"] for model in models]
    assert len(set(model_ids)) == len(model_ids)
    counts = {}
    for model in models:
        counts[model["provider"]] = counts.get(model["provider"], 0) + 1
        assert isinstance(model["intelligence"], (int, float)) and model["intelligence"] > 0
        assert isinstance(model["aa_cost_per_task"], (int, float))
        assert model["aa_cost_per_task"] > 0
        assert model["model_id"].startswith(model["provider"] + "/")
    assert {"opencode-go", "openai", "opencode"} <= set(counts)
    assert all(count > 0 for count in counts.values())
    assert sum(counts.values()) == len(models)

    plan_ids = {
        plan["id"]
        for provider in snapshot["catalog"]["providers"]
        for plan in provider["plans"]
    }
    assert {
        "free",
        "go",
        "plus",
        "go-plus",
        "go-teams",
        "pro-100",
        "pro-200",
        "pro-500",
    } <= plan_ids
    assert "opencode" in {p["id"] for p in snapshot["catalog"]["providers"]}
    assert snapshot["sources"].get("opencode_zen_models") == build_snapshot_mod.ZEN_MODELS_URL
    assert snapshot["sources"]
    assert snapshot["assumptions"]
    assert snapshot["defaults"]["subscriptions"]


def test_worker_bundle_sources_include_math_page_and_uncertainty(tmp_path):
    worker_source = (ROOT / "worker" / "worker.js").read_text(encoding="utf-8")
    for directory in ("site", "worker", "skills"):
        (tmp_path / directory).symlink_to(ROOT / directory, target_is_directory=True)
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    builder = scripts / "build_worker.py"
    builder.write_bytes((ROOT / "scripts" / builder.name).read_bytes())
    (scripts / "usage_state.py").symlink_to(ROOT / "scripts" / "usage_state.py")
    subprocess.run([sys.executable, str(builder)], check=True)
    bundle = (tmp_path / "dist" / "worker.js").read_text(encoding="utf-8")
    assets, _ = json.JSONDecoder().raw_decode(bundle.split("const EMBEDDED = ", 1)[1])
    assert (ROOT / "site" / "math.html").exists()
    assert "EMBEDDED.math_html" in worker_source
    assert '"/math.html"' in worker_source and '"/math"' in worker_source
    assert "function uncertaintySchema()" in worker_source
    assert "uncertainty: uncertaintySchema()" in worker_source
    assert assets["math_html"] == (ROOT / "site" / "math.html").read_text()
    for name in ("allocator.js", "capacity.js", "plan-charts.js", "planner.js",
                 "plan-charts.css", "planner.css"):
        assert assets[name] == (ROOT / "site" / name).read_text()
