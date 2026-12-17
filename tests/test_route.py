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
    assert filtered["used_allowance_usd"] == usage_state["used_allowance_usd"]
    assert filtered["windows"] == usage_state["windows"]


def test_filter_without_subscriptions_object_is_noop():
    usage_state = {"version": 1, "used_allowance_usd": {}}
    assert route.filter_usage_state_to_subscriptions(usage_state, DEFAULT_BUNDLE) == usage_state
