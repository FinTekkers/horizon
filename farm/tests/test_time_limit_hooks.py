"""HZ-1073: the test-only time limits in farm/config.py take effect only when
set. Unset, empty, not a number, 0 or below keeps the production value; a
valid value is what farmd and task_job then use. farmd warns at boot when any
is set (config.set_test_limits)."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from domain.py import run_plan
from farm import config as farm_config
from farm import task_job

HOOKS = {
    "FARM_TEST_WATCHDOG_INTERVAL_S": ("TEST_WATCHDOG_INTERVAL_S", 15),
    "FARM_TEST_DISPATCH_INTERVAL_S": ("TEST_DISPATCH_INTERVAL_S", 3),
    "FARM_TEST_JOB_BUDGET_UNIT_S": ("TEST_JOB_BUDGET_UNIT_S", 60),
    "FARM_TEST_FORWARD_RETRY_S": ("TEST_FORWARD_RETRY_S", 2),
}


REPO_ROOT = Path(__file__).resolve().parents[2]


def _imported(env: dict) -> dict:
    """Each hook's value and set_test_limits() in a fresh `import farm.config`
    under `env` (no FARM_TEST_* inherited), as farmd and task_job see them."""
    base = {k: v for k, v in os.environ.items() if k not in HOOKS}
    code = (
        "import json; from farm import config as c; "
        f"print(json.dumps({{'values': {{n: getattr(c, a) for n, (a, _) in {HOOKS!r}.items()}}, 'set': c.set_test_limits()}}))"
    )
    out = subprocess.run([sys.executable, "-c", code], cwd=REPO_ROOT, env={**base, **env}, capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def test_the_hook_list_is_every_hook():
    assert set(farm_config.TEST_LIMIT_NAMES) == set(HOOKS)


def test_unset_every_hook_is_the_production_value():
    got = _imported({})
    assert got == {"values": {name: default for name, (_, default) in HOOKS.items()}, "set": []}


@pytest.mark.parametrize("raw", ["", "abc", "0", "-1", "nan", "inf"])
def test_an_invalid_value_keeps_the_production_value(monkeypatch, raw):
    for name, (_, default) in HOOKS.items():
        monkeypatch.setenv(name, raw)
        assert farm_config._test_limit(name, default) == default, f"{name}={raw!r}"


@pytest.mark.parametrize("name", sorted(HOOKS))
def test_a_set_value_takes_effect_and_is_reported(name):
    got = _imported({name: "0.5"})
    assert got["values"][name] == 0.5
    assert {n: v for n, v in got["values"].items() if n != name} == {n: d for n, (_, d) in HOOKS.items() if n != name}
    assert got["set"] == [name]


def test_invalid_values_still_count_as_set_for_the_boot_warning():
    assert _imported({"FARM_TEST_WATCHDOG_INTERVAL_S": "abc"})["set"] == ["FARM_TEST_WATCHDOG_INTERVAL_S"]


def _budget_s(tmp_path, budget_minutes: int) -> int:
    """budget_s as task_job records it. The approved hash is wrong on purpose:
    the job writes its state and runs no command."""
    block = {"cwd": ".", "commands": ["true"], "budget_minutes": budget_minutes}
    artifact = "## Run plan block\n" + run_plan.render(block) + "\n"
    state_path = tmp_path / "state.json"
    task_job.run_job(
        run_id=1,
        item_id="HZ-1073",
        plan_artifact=artifact,
        approved_hash="not-the-plan-hash",
        runner="container",
        state_path=state_path,
        log_path=tmp_path / "job.log",
        repo_dir=str(tmp_path),
        env_values={},
    )
    state = json.loads(state_path.read_text())
    assert state["status"] == "hash_mismatch"
    return state["budget_s"]


def test_a_budget_minute_is_60_s_by_default(tmp_path, monkeypatch):
    monkeypatch.setattr(farm_config, "TEST_JOB_BUDGET_UNIT_S", 60)
    assert _budget_s(tmp_path, 2) == 120


def test_a_budget_minute_is_the_hook_value_when_set(tmp_path, monkeypatch):
    monkeypatch.setattr(farm_config, "TEST_JOB_BUDGET_UNIT_S", 3.0)
    assert _budget_s(tmp_path, 2) == 6
