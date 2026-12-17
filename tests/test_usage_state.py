import json
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import usage_state  # noqa: E402


def make_snapshot(tmp_path: Path) -> Path:
    snapshot = {
        "schema_version": 1,
        "fetched_at": "2026-12-17T00:00:00Z",
        "models": [
            {
                "model_id": "opencode-go/deepseek-v4.1-flash",
                "source_id": "deepseek-v4.1-flash",
                "name": "DeepSeek V4.1 Flash 1214",
                "provider": "opencode-go",
                "input_price_per_m": 0.15,
                "output_price_per_m": 0.60,
                "aa_cache_hit_price": 0.003,
            },
            {
                "model_id": "opencode-go/claude-haiku-5-5",
                "source_id": "claude-haiku-5-5",
                "name": "Claude Haiku 5.5",
                "provider": "opencode-go",
                "input_price_per_m": 0.1,
                "output_price_per_m": 0.5,
                "aa_cache_hit_price": 0.01,
            },
            {
                "model_id": "openai/gpt-6-luna",
                "source_id": "gpt-6-luna",
                "name": "GPT-6 Luna",
                "provider": "openai",
                "aa_input_price_per_m": 0.1,
                "aa_output_price_per_m": 0.5,
                "aa_cache_hit_price": 0.01,
            },
        ],
    }
    path = tmp_path / "snapshot.json"
    path.write_text(json.dumps(snapshot), encoding="utf-8")
    return path


def make_opencode_db(db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    conn.execute(
        """CREATE TABLE session_message (
            id TEXT, session_id TEXT, type TEXT, seq INTEGER,
            time_created INTEGER, time_updated INTEGER, data TEXT
        )"""
    )
    inside = "2026-12-17T10:00:00Z"
    rows = [
        (
            "m1",
            "s1",
            "assistant",
            1,
            None,
            None,
            json.dumps(
                {
                    "model": {"providerID": "opencode-go", "id": "deepseek-v4.1-flash"},
                    "tokens": {"input": 1_000_000, "output": 500_000, "cache": {"read": 2_000_000}},
                    "time": {"created": 1797501600000 if False else _ms(inside)},
                }
            ),
        ),
        (
            "m2",
            "s1",
            "assistant",
            2,
            None,
            None,
            json.dumps(
                {
                    "model": {"providerID": "opencode-go", "id": "deepseek-v4.1-flash"},
                    "tokens": {"input": 0, "output": 1_000_000, "cache": {"read": 0}},
                    "time": {"created": _ms("2026-12-17T11:00:00Z")},
                }
            ),
        ),
        (
            "m-old",
            "s1",
            "assistant",
            3,
            None,
            None,
            json.dumps(
                {
                    "model": {"providerID": "opencode-go", "id": "deepseek-v4.1-flash"},
                    "tokens": {"input": 9_000_000, "output": 9_000_000, "cache": {"read": 0}},
                    "time": {"created": _ms("2026-12-15T11:00:00Z")},
                }
            ),
        ),
        (
            "m-unmapped",
            "s1",
            "assistant",
            4,
            None,
            None,
            json.dumps(
                {
                    "model": {"providerID": "unknown-provider", "id": "mystery-model"},
                    "tokens": {"input": 1000, "output": 500, "cache": {"read": 0}},
                    "time": {"created": _ms(inside)},
                }
            ),
        ),
        (
            "m-missing-time",
            "s1",
            "assistant",
            5,
            None,
            None,
            json.dumps(
                {
                    "model": {"providerID": "opencode-go", "id": "deepseek-v4.1-flash"},
                    "tokens": {"input": 1000, "output": 500, "cache": {"read": 0}},
                }
            ),
        ),
        ("m-bad-json", "s1", "assistant", 6, None, None, "{not json"),
        (
            "m-user",
            "s1",
            "user",
            7,
            None,
            None,
            json.dumps({"tokens": {"input": 1, "output": 2}}),
        ),
    ]
    conn.executemany("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
    conn.commit()
    conn.close()


def _ms(iso: str) -> int:
    from datetime import datetime, timezone

    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp() * 1000)


def write_jsonl(path: Path, lines: list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")


def make_codex_logs(codex_dir: Path) -> None:
    write_jsonl(
        codex_dir / "sessions" / "2026" / "12" / "17" / "rollout-a.jsonl",
        [
            {"timestamp": "2026-12-17T10:00:00Z", "type": "session_meta", "payload": {"model": "gpt-6-luna"}},
            {
                "timestamp": "2026-12-17T10:01:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "last_token_usage": {
                            "input_tokens": 1_000_000,
                            "cached_input_tokens": 200_000,
                            "output_tokens": 100_000,
                        }
                    },
                },
            },
        ],
    )
    write_jsonl(
        codex_dir / "sessions" / "2026" / "12" / "17" / "rollout-b.jsonl",
        [
            {"timestamp": "2026-12-17T10:00:00Z", "type": "turn_context", "payload": {"model": "gpt-6-luna"}},
            {
                "timestamp": "2026-12-17T10:02:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 500_000,
                            "cached_input_tokens": 0,
                            "output_tokens": 100_000,
                        }
                    },
                },
            },
            {
                "timestamp": "2026-12-17T10:03:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 1_000_000,
                            "cached_input_tokens": 200_000,
                            "output_tokens": 200_000,
                        }
                    },
                },
            },
            {
                "timestamp": "2026-12-15T10:03:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {"last_token_usage": {"input_tokens": 9_000_000, "output_tokens": 9_000_000}},
                },
            },
        ],
    )
    write_jsonl(
        codex_dir / "sessions" / "2026" / "12" / "17" / "rollout-c.jsonl",
        [
            {"timestamp": "2026-12-17T10:00:00Z", "type": "turn_context", "payload": {"model": "mystery-codex"}},
            {
                "timestamp": "2026-12-17T10:04:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {"last_token_usage": {"input_tokens": 1000, "output_tokens": 100}},
                },
            },
        ],
    )


def make_claude_logs(claude_dir: Path) -> None:
    write_jsonl(
        claude_dir / "projects" / "example" / "session.jsonl",
        [
            {
                "type": "assistant",
                "timestamp": "2026-12-17T10:00:00Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-haiku-5-5-20260101",
                    "usage": {
                        "input_tokens": 1_000_000,
                        "output_tokens": 1_000_000,
                        "cache_creation_input_tokens": 100_000,
                        "cache_read_input_tokens": 2_000_000,
                    },
                },
            },
            {
                "type": "assistant",
                "timestamp": "2026-12-17T10:01:00Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-99",
                    "usage": {"input_tokens": 500, "output_tokens": 100},
                },
            },
            {
                "type": "assistant",
                "timestamp": "2026-12-15T10:01:00Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-haiku-5-5-20260101",
                    "usage": {"input_tokens": 9_000_000, "output_tokens": 9_000_000},
                },
            },
        ],
    )


def test_collects_prices_and_filters_window_for_all_sources(tmp_path):
    snapshot = make_snapshot(tmp_path)
    db_path = tmp_path / "opencode.db"
    make_opencode_db(db_path)
    codex_dir = tmp_path / "codex"
    make_codex_logs(codex_dir)
    claude_dir = tmp_path / "claude"
    make_claude_logs(claude_dir)

    from datetime import timezone

    since = usage_state.parse_timestamp("2026-12-17T00:00:00Z")
    until = usage_state.parse_timestamp("2026-12-18T00:00:00Z")
    assert since.tzinfo == timezone.utc

    result = usage_state.build_result(
        snapshot, db_path, codex_dir, claude_dir, ("opencode", "codex", "claude"), since, until
    )
    used = result["usage_state"]["used_allowance_usd"]
    # OpenCode: (1M*.15 + .5M*.60 + 2M*.003) + (1M*.60) = .456 + .60 = 1.056
    assert used["opencode-go/deepseek-v4.1-flash"] == pytest.approx(1.056)
    # Codex: rollout-a .132 + rollout-b (first .10 + delta .082) = .314
    assert used["openai/gpt-6-luna"] == pytest.approx(0.314)
    # Claude Haiku: (1M + .1M)*.1 + 1M*.5 + 2M*.01 = .63
    assert used["opencode-go/claude-haiku-5-5"] == pytest.approx(0.63)
    assert result["totals"]["total_usd"] == pytest.approx(2.0)
    assert set(result["usage_state"]["used_allowance_usd"]) == {
        "opencode-go/deepseek-v4.1-flash",
        "opencode-go/claude-haiku-5-5",
        "openai/gpt-6-luna",
    }
    assert result["sources"]["opencode"]["parse_errors"] == 1
    assert result["sources"]["opencode"]["unmapped_messages"] == 1
    assert result["sources"]["opencode"]["missing_timestamp_events"] == 1
    assert result["sources"]["codex"]["matched_messages"] == 3
    assert result["sources"]["codex"]["unmapped_messages"] == 1
    assert result["sources"]["claude"]["matched_messages"] == 1
    assert result["sources"]["claude"]["unmapped_messages"] == 1
    unmapped_models = sorted(item["model"] for item in result["unmapped"])
    assert unmapped_models == ["claude-opus-99", "mystery-codex", "unknown-provider/mystery-model"]


def test_missing_sources_are_reported_without_failing(tmp_path):
    snapshot = make_snapshot(tmp_path)
    result = usage_state.build_result(
        snapshot,
        tmp_path / "missing.db",
        tmp_path / "no-codex",
        tmp_path / "no-claude",
        ("opencode", "codex", "claude"),
        None,
        None,
    )
    assert result["usage_state"]["version"] == 1
    assert result["usage_state"]["used_allowance_usd"] == {}
    assert result["usage_state"]["exhausted_model_ids"] == []
    assert result["sources"]["opencode"]["status"] == "missing"
    assert result["sources"]["codex"]["status"] == "no_files"
    assert result["sources"]["claude"]["status"] == "no_files"
    assert result["totals"]["total_usd"] == 0


def test_cli_emits_json_with_days_window(tmp_path, capsys):
    snapshot = make_snapshot(tmp_path)
    db_path = tmp_path / "opencode.db"
    make_opencode_db(db_path)
    codex_dir = tmp_path / "codex"
    make_codex_logs(codex_dir)
    claude_dir = tmp_path / "claude"
    make_claude_logs(claude_dir)
    rc = usage_state.main(
        [
            "--snapshot",
            str(snapshot),
            "--opencode-db",
            str(db_path),
            "--codex-dir",
            str(codex_dir),
            "--claude-dir",
            str(claude_dir),
            "--sources",
            "opencode",
            "--until",
            "2026-12-17T23:00:00Z",
            "--days",
            "2",
        ]
    )
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    # Two-day window from Dec 17 23:00 UTC starts Dec 15 23:00, so Dec 15 11:00 stays excluded.
    assert payload["usage_state"]["used_allowance_usd"]["opencode-go/deepseek-v4.1-flash"] == pytest.approx(1.056)
    assert list(payload["sources"]) == ["opencode"]
    assert payload["window"] == {
        "since": "2026-12-15T23:00:00Z",
        "until": "2026-12-17T23:00:00Z",
    }


@pytest.mark.parametrize(
    "args, code",
    [
        (["--sources", "bogus"], 2),
        (["--days", "0"], 2),
        (["--days", "2", "--since", "2026-12-01T00:00:00Z"], 2),
        (["--since", "not-a-date"], 1),
        (["--since", "2026-12-20T00:00:00Z", "--until", "2026-12-17T00:00:00Z"], 1),
    ],
)
def test_cli_validation_errors(tmp_path, capsys, args, code):
    snapshot = make_snapshot(tmp_path)
    assert usage_state.main(["--snapshot", str(snapshot), *args]) == code
    captured = capsys.readouterr()
    assert captured.err.startswith("usage_state:")
    assert captured.out == ""


def test_price_fallback_notes_and_model_normalization(tmp_path):
    snapshot = {
        "models": [
            {
                "model_id": "opencode-go/glm-5.3",
                "source_id": "glm-5.3",
                "name": "GLM-5.3",
                "input_price_per_m": 0.2,
                "output_price_per_m": 0.8,
            }
        ]
    }
    path = tmp_path / "snap.json"
    path.write_text(json.dumps(snapshot), encoding="utf-8")
    result = usage_state.build_result(
        path, tmp_path / "db", tmp_path / "codex", tmp_path / "claude", ("opencode",), None, None
    )
    assert result["price_notes"] == {"opencode-go/glm-5.3": "input_fallback"}
    index = usage_state.ModelIndex(snapshot)
    assert index.resolve("GLM-5.3") == "opencode-go/glm-5.3"
    assert index.resolve("glm-5.3-20260101") == "opencode-go/glm-5.3"
    assert index.resolve("nope") is None


def test_window_start_windows():
    until = usage_state.parse_timestamp("2026-12-17T22:00:00Z")
    assert usage_state.window_start("week", until) == usage_state.parse_timestamp("2026-12-14T00:00:00Z")
    assert usage_state.window_start("month", until) == usage_state.parse_timestamp("2026-12-01T00:00:00Z")
    assert usage_state.window_start("5h", until) == usage_state.parse_timestamp("2026-12-17T17:00:00Z")


def test_parse_go_usage_maps_windows():
    payload = {
        "usage": {
            "rolling": {"status": "ok", "percent": 30, "resetsAt": "2026-11-21T15:00:00.000Z"},
            "weekly": {"status": "rate-limited", "percent": 100, "resetsAt": "2026-11-23T00:00:00.000Z"},
            "monthly": {"percent": 50},
        }
    }
    result = usage_state.parse_go_usage(payload)
    assert set(result) == {"5h", "week", "month"}
    assert result["5h"]["used_pct"] == 30
    assert result["week"]["used_pct"] == 100
    assert result["month"]["used_pct"] == 50
    assert result["5h"]["resets_at"] == "2026-11-21T15:00:00.000Z"
    assert result["week"]["resets_at"] == "2026-11-23T00:00:00.000Z"
    assert result["month"]["resets_at"] is None

    malformed = {
        "usage": {
            "rolling": {"status": "ok", "percent": 150, "resetsAt": "2026-11-21T15:00:00.000Z"},
            "weekly": {"status": "rate-limited", "percent": 100, "resetsAt": "2026-11-23T00:00:00.000Z"},
            "monthly": {"percent": 50},
        }
    }
    with pytest.raises(ValueError):
        usage_state.parse_go_usage(malformed)

    with pytest.raises(ValueError):
        usage_state.parse_go_usage({})


def test_windows_shape_and_week_matches_top_level(tmp_path):
    snapshot = make_snapshot(tmp_path)
    db_path = tmp_path / "opencode.db"
    make_opencode_db(db_path)
    codex_dir = tmp_path / "codex"
    make_codex_logs(codex_dir)
    claude_dir = tmp_path / "claude"
    make_claude_logs(claude_dir)
    until = usage_state.parse_timestamp("2026-12-17T23:00:00Z")
    result = usage_state.build_result(
        snapshot,
        db_path,
        codex_dir,
        claude_dir,
        ("opencode", "codex", "claude"),
        None,
        until,
        compute_windows=True,
    )
    windows = result["usage_state"]["windows"]
    assert set(windows) == {"5h", "week", "month"}
    for entry in windows.values():
        assert isinstance(entry["used_allowance_usd"], dict)
    assert windows["week"]["used_allowance_usd"] == result["usage_state"]["used_allowance_usd"]
    assert windows["week"]["since"] == "2026-12-14T00:00:00Z"


def test_v1_subscriptions_unknown_without_evidence(tmp_path):
    snapshot_path = make_snapshot(tmp_path)
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    snapshot["defaults"] = {
        "subscriptions": [
            {"provider": "opencode-go", "plan": "go"},
            {"provider": "openai", "plan": "pro-200"},
        ]
    }
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")
    result = usage_state.build_result(
        snapshot_path,
        tmp_path / "missing.db",
        tmp_path / "no-codex",
        tmp_path / "no-claude",
        ("opencode", "codex", "claude"),
        None,
        None,
    )
    subscriptions = result["usage_state"]["subscriptions"]
    assert subscriptions["opencode-go/go"]["coverage"] == "unknown"
    assert subscriptions["opencode-go/go"]["observed_usd"] is None
