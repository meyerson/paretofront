"""Offline tests for the ParetoFront skill workload and inference helpers."""

import importlib.util
import json
from pathlib import Path
from urllib import request as urllib_request

import pytest

_ROOT = Path(__file__).resolve().parent.parent
_ROUTE_PATH = _ROOT / "skills" / "paretofront" / "scripts" / "route.py"
_SKILL_PATH = _ROOT / "skills" / "paretofront" / "SKILL.md"
_spec = importlib.util.spec_from_file_location("paretofront_route_workload", _ROUTE_PATH)
route = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(route)

GO = [{"provider": "opencode-go", "plan": "go"}]


def usage_state_sample():
    return {
        "version": 1,
        "used_allowance_usd": {
            "opencode-go/deepseek": 1.25,
            "opencode-go/zero-model": 0.0,
            "opencode/free": 0.0,
        },
        "subscriptions": {
            "opencode-go/go": {
                "source": "provider",
                "windows": {"5h": {"used_pct": 25.0, "resets_at": "2026-12-18T15:00:00Z"}},
            },
            "opencode/free": {"source": "local_estimate"},
            "openai/plus": {"source": "provider", "windows": {"week": {"used_pct": 40.0}}},
        },
        "windows": {
            "week": {
                "used_allowance_usd": {
                    "opencode-go/deepseek": 1.0,
                    "opencode-go/zero-model": 0.0,
                }
            }
        },
    }


def test_workload_payload_is_exact_validated_aggregate_with_defaults():
    workload = route.parse_workload_json('{"counts":[10,0,2],"units":[1,1,1]}')
    payload = route.build_allocate_payload(
        workload,
        None,
        route.DEFAULT_WORKLOAD_HOURS,
        GO,
        "week",
        usage_state_sample(),
    )
    assert list(payload) == [
        key for key in route.ALLOCATE_PAYLOAD_KEYS if key != "budget"
    ]
    assert set(payload) == {
        "counts", "units", "floors", "hours",
        "subscriptions", "horizon", "usage_state",
    }
    assert payload["counts"] == [10, 0, 2]
    assert payload["units"] == [1, 1, 1]
    assert payload["floors"] == [32, 38, 43]
    assert "budget" not in payload
    assert payload["hours"] == 8.0
    assert payload["subscriptions"] == GO
    assert payload["horizon"] == "week"
    assert set(payload["usage_state"]["subscriptions"]) == {"opencode-go/go"}
    assert payload["usage_state"]["used_allowance_usd"] == {"opencode-go/deepseek": 1.25}
    assert payload["usage_state"]["windows"]["week"]["used_allowance_usd"] == {
        "opencode-go/deepseek": 1.0
    }


def test_workload_explicit_floors_budget_hours_and_subscriptions_are_kept():
    payload = route.build_allocate_payload(
        route.validate_workload_object(
            {"counts": [2, 3, 4], "units": [0.5, 1.5, 2], "floors": [30, 40, 50]}
        ),
        1.25,
        24,
        [{"provider": "openai", "plan": "pro-200", "weekly_allowance_usd": 50.0}],
        "month",
        {"version": 1, "subscriptions": {"openai/pro-200": {"source": "local_estimate"}}},
    )
    assert payload["floors"] == [30, 40, 50]
    assert payload["units"] == [0.5, 1.5, 2]
    assert payload["budget"] == 1.25
    assert payload["hours"] == 24
    assert payload["horizon"] == "month"
    assert payload["subscriptions"] == [
        {"provider": "openai", "plan": "pro-200", "weekly_allowance_usd": 50.0}
    ]


@pytest.mark.parametrize(
    "bad_workload, message",
    [
        ({"counts": [1, 0, 0]}, "must include units"),
        ({"units": [1, 1, 1]}, "must include counts"),
        ({"counts": [1, 0], "units": [1, 1, 1]}, "counts must be an array of 3"),
        ({"counts": [1, 0, 2.5], "units": [1, 1, 1]}, "counts\\[2\\] must be an integer"),
        ({"counts": [True, 0, 0], "units": [1, 1, 1]}, "counts\\[0\\] must be an integer"),
        ({"counts": [-1, 0, 0], "units": [1, 1, 1]}, "counts\\[0\\] must be >= 0"),
        ({"counts": [21, 0, 0], "units": [1, 1, 1]}, "counts\\[0\\] must be <= 20"),
        ({"counts": [1, 0, 0], "units": [1, 0, 1]}, "units\\[1\\] must be a finite number > 0"),
        ({"counts": [1, 0, 0], "units": [1, 1, "2"]}, "units\\[2\\] must be a finite number > 0"),
        ({"counts": [1, 0, 0], "units": [1, 1, 1], "floors": [35, 42]}, "floors must be an array of 3"),
        ({"counts": [1, 0, 0], "units": [1, 1, 1], "floors": [35, 42, -1]}, "floors\\[2\\] must be >= 0"),
        (
            {"counts": [1, 0, 0], "units": [1, 1, 1], "description": "private text"},
            "unknown key\\(s\\): description",
        ),
        (
            {"counts": [1, 0, 0], "units": [1, 1, 1], "chunks": ["secret"]},
            "unknown key\\(s\\): chunks",
        ),
        (["not", "an", "object"], "must be a JSON object"),
    ],
)
def test_workload_validation_rejects_bad_or_private_inputs(bad_workload, message):
    with pytest.raises(ValueError, match=message):
        route.validate_workload_object(bad_workload)


def test_parse_workload_rejects_invalid_json():
    with pytest.raises(ValueError, match="not valid JSON"):
        route.parse_workload_json("{not json")


@pytest.mark.parametrize(
    "kwargs, message",
    [
        ({"budget": -0.1}, "--budget must be >= 0"),
        ({"budget": float("nan")}, "--budget must be a finite number"),
        ({"hours": 0}, "--hours must be > 0"),
        ({"hours": float("inf")}, "--hours must be a finite number"),
        ({"horizon": "year"}, "horizon must be one of"),
        ({"subscriptions": []}, "non-empty list"),
        (
            {"subscriptions": [{"provider": "opencode-go", "plan": "go", "description": "x"}]},
            "unknown key\\(s\\): description",
        ),
        (
            {"subscriptions": [{"provider": "opencode-go", "plan": "go", "monthly_usd": -1}]},
            "monthly_usd must be a finite number >= 0",
        ),
    ],
)
def test_allocate_payload_validation_rejects_bad_shell_fields(kwargs, message):
    arguments = {
        "workload": {"counts": [1, 0, 0], "units": [1, 1, 1]},
        "budget": 0.65,
        "hours": 8,
        "subscriptions": GO,
        "horizon": "week",
        "usage_state": {"version": 1},
    }
    arguments.update(kwargs)
    with pytest.raises(ValueError, match=message):
        route.build_allocate_payload(
            arguments["workload"], arguments["budget"], arguments["hours"],
            arguments["subscriptions"], arguments["horizon"], arguments["usage_state"],
        )


def test_workload_cli_prints_only_response_json_and_posts_aggregate(monkeypatch, capsys):
    monkeypatch.setattr(route, "collect_usage_state", usage_state_sample)
    captured = {}

    def fake_post(payload):
        captured["payload"] = payload
        return route.normalize_allocate_response(
            {
                "settings": {"counts": [10, 0, 2]},
                "plan": {"rows": [{"id": "m", "counts": [10, 0, 2]}]},
                "notes": ["quota note"],
                "next": {"upgrade": None},
                "scenario_url": (
                    "https://paretofront.net/?counts=10,0,2&usage_state=private&scene=ok"
                ),
                "private_extra": "should not print",
            }
        )

    monkeypatch.setattr(route, "post_allocate", fake_post)
    code = route.main([
        "--workload", '{"counts":[10,0,2],"units":[1,1,1]}',
        "--subscriptions", json.dumps(GO),
    ])
    assert code == 0
    payload = captured["payload"]
    assert set(payload) == {
        "counts", "units", "floors", "hours",
        "subscriptions", "horizon", "usage_state",
    }
    assert payload["floors"] == [32, 38, 43]
    assert "budget" not in payload
    assert payload["hours"] == 8.0
    assert "description" not in json.dumps(payload)
    printed = json.loads(capsys.readouterr().out)
    assert list(printed) == list(route.ALLOCATE_RESPONSE_KEYS)
    assert set(printed) == {
        "settings", "plan", "notes", "next", "scenario_url",
        "basis", "frontier", "selected_index", "conditional",
    }
    assert "usage_state" not in printed["scenario_url"]
    assert "scene=ok" in printed["scenario_url"]
    assert "private_extra" not in printed


def test_workload_cli_applies_explicit_floors_budget_hours_horizon(monkeypatch, capsys):
    monkeypatch.setattr(route, "collect_usage_state", usage_state_sample)
    captured = {}

    def fake_post(payload):
        captured["payload"] = payload
        return {key: None for key in route.ALLOCATE_RESPONSE_KEYS}

    monkeypatch.setattr(route, "post_allocate", fake_post)
    code = route.main([
        "--workload",
        '{"counts":[2,3,4],"units":[0.5,1.5,2],"floors":[30,40,50]}',
        "--budget", "3.5", "--hours", "24", "--horizon", "month",
        "--subscriptions", json.dumps(GO),
    ])
    assert code == 0
    payload = captured["payload"]
    assert payload["floors"] == [30, 40, 50]
    assert payload["budget"] == 3.5
    assert payload["hours"] == 24.0
    assert payload["horizon"] == "month"
    json.loads(capsys.readouterr().out)


def test_workload_cli_public_skips_collector_and_omits_private_fields(monkeypatch, capsys):
    def fail_collect():
        raise AssertionError("public scenario must not run the collector")

    monkeypatch.setattr(route, "collect_usage_state", fail_collect)
    captured = {}

    def fake_post(payload):
        captured["payload"] = payload
        return {key: None for key in route.ALLOCATE_RESPONSE_KEYS}

    monkeypatch.setattr(route, "post_allocate", fake_post)
    code = route.main([
        "--workload", '{"counts":[10,0,2],"units":[1,1,1]}',
        "--public", "--subscriptions", json.dumps(GO),
    ])
    assert code == 0
    payload = captured["payload"]
    assert set(payload) == {
        "counts", "units", "floors", "hours",
        "subscriptions", "horizon",
    }
    assert "usage_state" not in payload
    assert "budget" not in payload
    assert payload["subscriptions"] == GO
    json.loads(capsys.readouterr().out)


def test_invalid_workload_fails_before_collecting_or_posting(monkeypatch, capsys):
    def fail(*args, **kwargs):
        raise AssertionError("collector should not run for invalid workload")

    monkeypatch.setattr(route, "collect_usage_state", fail)
    code = route.main(["--workload", '{"counts":[10,0,2],"units":[1,1,1],"text":"secret"}'])
    assert code == 2
    assert "unknown key(s): text" in capsys.readouterr().err


def test_post_allocate_uses_allocate_url_and_prints_parsed_json(monkeypatch):
    captured = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return json.dumps({
                "settings": {"budget": 0.65},
                "plan": {"rows": []},
                "notes": [],
                "next": {"action": "add-more"},
                "scenario_url": "https://paretofront.net/scenario/abc",
                "secret": "drop-me",
            }).encode("utf-8")

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["method"] = request.get_method()
        captured["headers"] = dict(request.header_items())
        captured["body"] = json.loads(request.data.decode("utf-8"))
        assert timeout > 0
        return FakeResponse()

    monkeypatch.setenv("PARETOFRONT_ALLOCATE_URL", "https://example.test/api/v1/allocate")
    monkeypatch.setattr(urllib_request, "urlopen", fake_urlopen)
    payload = {"counts": [1, 0, 0], "units": [1, 1, 1], "floors": [35, 42, 47]}
    result = route.post_allocate(payload)
    assert captured["url"] == "https://example.test/api/v1/allocate"
    assert captured["method"] == "POST"
    assert captured["body"] == payload
    assert set(result) == set(route.ALLOCATE_RESPONSE_KEYS)
    assert "secret" not in result


@pytest.mark.parametrize(
    "label, tier, floor",
    [
        ("code-edit", "routine", 32),
        ("format-json", "routine", 32),
        ("review", "judgment", 38),
        ("add-tests", "judgment", 38),
        ("planning", "reasoning", 43),
        ("debug-race", "reasoning", 43),
        ("routine", "routine", 32),
        ("judgment", "judgment", 38),
        ("reasoning", "reasoning", 43),
        ("mystery-label", "judgment", 38),
    ],
)
def test_route_label_inference_maps_local_rubric(label, tier, floor):
    profile = route.infer_task_profile(label)
    assert profile["tier"] == tier
    assert profile["quality_floor"] == floor
    assert profile["task_units"] > 0


def test_route_cli_public_skips_collector_and_omits_task_and_usage(monkeypatch, capsys):
    def fail_collect():
        raise AssertionError("public scenario must not run the collector")

    monkeypatch.setattr(route, "collect_usage_state", fail_collect)
    captured = {}

    def fake_post_route(payload):
        captured["payload"] = payload
        return {"recommendation": None, "feasible": []}

    monkeypatch.setattr(route, "post_route", fake_post_route)
    code = route.main([
        "--route", "--public", "--task", "planning",
        "--subscriptions", json.dumps(GO),
    ])
    assert code == 0
    payload = captured["payload"]
    assert "task" not in payload
    assert "usage_state" not in payload
    assert payload["quality_floor"] == 43
    assert payload["task_units"] == 1.0
    assert payload["horizon"] == "week"
    capsys.readouterr()


def test_route_explicit_overrides_win_over_label_inference(monkeypatch, capsys):
    monkeypatch.setattr(route, "collect_usage_state", usage_state_sample)
    captured = {}

    def fake_post_route(payload):
        captured["payload"] = payload
        return {
            "recommendation": {"model_id": "opencode-go/model", "intelligence": 50},
            "feasible": [],
        }

    monkeypatch.setattr(route, "post_route", fake_post_route)
    code = route.main([
        "--route", "--task", "planning", "--quality-floor", "55",
        "--task-units", "2.5", "--subscriptions", json.dumps(GO),
    ])
    assert code == 0
    payload = captured["payload"]
    assert payload["task"] == "planning"
    assert payload["quality_floor"] == 55.0
    assert payload["task_units"] == 2.5
    assert "recommendation:" in capsys.readouterr().out


def test_route_infers_floor_and_units_from_generic_label(monkeypatch, capsys):
    monkeypatch.setattr(route, "collect_usage_state", usage_state_sample)
    captured = {}

    def fake_post_route(payload):
        captured["payload"] = payload
        return {"recommendation": None, "feasible": []}

    monkeypatch.setattr(route, "post_route", fake_post_route)
    assert route.main(["--route", "--task", "planning", "--subscriptions", json.dumps(GO)]) == 0
    payload = captured["payload"]
    assert payload["quality_floor"] == 43
    assert payload["task_units"] == 1.0
    capsys.readouterr()


def test_usage_stats_output_remains_intact(monkeypatch, capsys):
    monkeypatch.setattr(route, "collect_usage_state", usage_state_sample)
    assert route.main(["--usage-stats"]) == 0
    lines = capsys.readouterr().out.strip().splitlines()
    assert lines[0] == "Subscription | Window | Used | Remaining | Reset (UTC) | Source"
    assert lines[1] == (
        "opencode-go/go | 5h | 25% | 75% | 2026-12-18T15:00:00Z | provider"
    )
    assert "openai/plus | 5h | unknown | unknown | unknown | unknown" in lines
    assert "openai/plus | week | 40% | 60% | unknown | provider" in lines


def test_skill_documents_inference_workload_privacy_and_quota_presentation():
    text = _SKILL_PATH.read_text(encoding="utf-8")
    for needle in (
        "routine",
        "judgment",
        "reasoning",
        "32",
        "38",
        "43",
        "Never ask the user to classify",
        "AA floors",
        "--workload",
        '{"counts":[10,0,2],"units":[1,1,1]}',
        "--budget",
        "1.00",
        "--hours",
        "8",
        "/api/v1/allocate",
        "allocate_workload",
        "dag.waves",
        "scenario_url",
        "selected_index",
        "excludes usage",
        "quota differences",
        "renumber indices",
        "Never send prompt text",
    ):
        assert needle in text, f"SKILL.md is missing: {needle}"
    example = json.loads(text.split("```json\n", 1)[1].split("```", 1)[0])
    assert "counts" not in example
    assert all(set(node) == {"tier", "depends_on"} for node in example["nodes"])


def test_parse_args_defaults_budget_to_none_and_parses_public():
    args = route.parse_args([
        "--workload", '{"counts":[10,0,2],"units":[1,1,1]}', "--public",
    ])
    assert args.budget is None
    assert args.public is True


def test_sanitize_public_payload_removes_private_keys():
    payload = {
        "task": "private label",
        "usage_state": {"version": 1},
        "counts": [1, 0, 0],
        "horizon": "week",
    }
    assert route.sanitize_public_payload(payload) == {
        "counts": [1, 0, 0],
        "horizon": "week",
    }
    assert "task" in payload
    assert "usage_state" in payload
