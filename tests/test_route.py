"""Tests for the skill's route.py payload hygiene helpers."""

import importlib.util
from pathlib import Path

_ROUTE_PATH = Path(__file__).resolve().parent.parent / "skills" / "paretofront" / "scripts" / "route.py"
_spec = importlib.util.spec_from_file_location("paretofront_route", _ROUTE_PATH)
route = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(route)

DEFAULT_BUNDLE = [{"provider": "opencode-go", "plan": "go"}, {"provider": "openai", "plan": "pro-200"}]


def test_filter_drops_out_of_bundle_subscriptions():
    usage_state = {
        "version": 1,
        "subscriptions": {
            "opencode-go/go": {"source": "local_estimate"},
            "opencode/free": {"source": "local_estimate"},
            "openai/pro-200": {"source": "local_estimate"},
        },
    }
    filtered = route.filter_usage_state_to_subscriptions(usage_state, DEFAULT_BUNDLE)
    assert set(filtered["subscriptions"]) == {"opencode-go/go", "openai/pro-200"}
    # Original untouched.
    assert "opencode/free" in usage_state["subscriptions"]


def test_filter_leaves_other_fields_alone():
    usage_state = {
        "version": 1,
        "used_allowance_usd": {"opencode/deepseek-v4.1-flash-free": 0.0},
        "subscriptions": {"opencode/free": {}},
        "windows": {"week": {"used_allowance_usd": {"opencode-go/deepseek-v4.1-flash": 1.5}}},
    }
    filtered = route.filter_usage_state_to_subscriptions(usage_state, DEFAULT_BUNDLE)
    assert filtered["subscriptions"] == {}
    assert filtered["used_allowance_usd"] == {}
    assert filtered["windows"] == usage_state["windows"]


def test_filter_without_subscriptions_object_is_noop():
    usage_state = {"version": 1, "used_allowance_usd": {}}
    assert route.filter_usage_state_to_subscriptions(usage_state, DEFAULT_BUNDLE) == usage_state


def test_auto_bundle_uses_detected_plus_and_rejects_mismatch(monkeypatch):
    import pytest
    monkeypatch.delenv("PARETOFRONT_SUBSCRIPTIONS", raising=False)
    state = {"subscriptions": {"openai/plus": {"source": "provider"}}}
    assert {"provider": "openai", "plan": "plus"} in route.parse_subscriptions(None, state)
    with pytest.raises(SystemExit, match="differs from Codex"):
        route.parse_subscriptions('[{"provider":"openai","plan":"pro-200"}]', state)
    assert not any(s["provider"] == "openai" for s in route.parse_subscriptions(None, {}))


def test_collect_usage_state_passes_go_usage_without_env_key(monkeypatch):
    monkeypatch.delenv("OPENCODE_GO_API_KEY", raising=False)
    monkeypatch.setattr(route, "require_collector", lambda: Path("collector.py"))
    captured = {}

    def stub_run_collector(collector, extra_args):
        captured["args"] = list(extra_args)
        return {"usage_state": {"version": 1, "used_allowance_usd": {}}}

    monkeypatch.setattr(route, "run_collector", stub_run_collector)
    state = route.collect_usage_state()
    assert captured["args"] == ["--windows", "--go-usage"]
    assert state == {"version": 1, "used_allowance_usd": {}}
