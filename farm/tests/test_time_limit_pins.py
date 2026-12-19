"""HZ-1073: every production time limit and default that the slow tests now
shorten is still today's value.

The tests shorten these waits through env hooks (FARM_TEST_*, FARM_CHECK_TIMEOUT_S,
HORIZON_HEALTH_*, HORIZON_DEPLOY_DRAIN_*). None of that may change what a host
gets with the hooks unset. Each pin reads the source and anchors on the env
name plus its default, so it passes on main (literal values, before the
FARM_TEST_* hooks existed) and on the branch (hooked, same default). It never
imports farmd: importing it boots a farm.
"""

import re
from pathlib import Path

from farm import rehearsal

REPO_ROOT = Path(__file__).resolve().parents[2]


def _source(rel: str) -> str:
    return (REPO_ROOT / rel).read_text()


def _function(rel: str, name: str) -> str:
    """The body of a top-level def in a Python file, up to the next one."""
    match = re.search(rf"^def {name}\(.*?(?=^[A-Za-z_@#])", _source(rel), re.S | re.M)
    assert match, f"{rel}: no def {name}"
    return match.group(0)


def _hooked_default(name: str) -> float | None:
    """The default farm/config.py gives a FARM_TEST_* hook, or None on main."""
    match = re.search(rf'_test_limit\(\s*"{name}",\s*([0-9.]+)\s*\)', _source("farm/config.py"))
    return float(match.group(1)) if match else None


def _assert_farm_pin(rel: str, func: str, literal: str, hook: str, attr: str, default: float):
    """`func` in `rel` either still has the literal (main), or reads
    farm_config.<attr>, whose hook defaults to `default`."""
    body = _function(rel, func)
    if re.search(literal, body):
        return
    assert f"farm_config.{attr}" in body, f"{rel}: {func} has neither the literal default {default} nor farm_config.{attr}"
    assert _hooked_default(hook) == default, f"farm/config.py: {hook} must default to {default}, as {rel} {func} did"


def test_farmd_watchdog_ticks_every_15_s():
    _assert_farm_pin("farm/farmd.py", "_watchdog", r"time\.sleep\(15\)", "FARM_TEST_WATCHDOG_INTERVAL_S", "TEST_WATCHDOG_INTERVAL_S", 15)


def test_farmd_dispatcher_ticks_every_3_s():
    _assert_farm_pin(
        "farm/farmd.py", "_ephemeral_dispatcher", r"time\.sleep\(3\)", "FARM_TEST_DISPATCH_INTERVAL_S", "TEST_DISPATCH_INTERVAL_S", 3
    )


def test_farmd_retries_a_result_forward_after_2_s():
    _assert_farm_pin("farm/farmd.py", "_forward_result", r"time\.sleep\(2\)", "FARM_TEST_FORWARD_RETRY_S", "TEST_FORWARD_RETRY_S", 2)


def test_a_run_plan_budget_minute_is_60_s():
    _assert_farm_pin(
        "farm/task_job.py", "_run_job", r'int\(block\["budget_minutes"\]\) \* 60\b', "FARM_TEST_JOB_BUDGET_UNIT_S", "TEST_JOB_BUDGET_UNIT_S", 60
    )


def test_check_time_limit_defaults_to_600_s():
    assert 'os.environ.get("FARM_CHECK_TIMEOUT_S", "600")' in _source("farm/checks.py"), "farm/checks.py: FARM_CHECK_TIMEOUT_S must default to 600"


def test_rehearsal_caps_are_210_and_600_s():
    assert rehearsal.CAP_S == 210, "farm/rehearsal.py: CAP_S must be 210"
    assert rehearsal.PULL_CAP_S == 600, "farm/rehearsal.py: PULL_CAP_S must be 600"


def test_deploy_health_window_is_30_s_polled_every_2_s():
    for rel in ("infra/host/deploy-horizon.sh", "infra/host/deploy-ui-service.sh"):
        text = _source(rel)
        assert "${HORIZON_HEALTH_TIMEOUT_S:-30}" in text, f"{rel}: HORIZON_HEALTH_TIMEOUT_S must default to 30"
        assert "${HORIZON_HEALTH_POLL_S:-2}" in text, f"{rel}: HORIZON_HEALTH_POLL_S must default to 2"


def test_deploy_drain_defaults():
    rel = "infra/host/deploy-drain.mjs"
    text = _source(rel)
    for pin, what in (
        ("export const DEFAULT_TIMEOUT_S = 1500", "HORIZON_DEPLOY_DRAIN_TIMEOUT_S must default to 1500"),
        ("export const DEFAULT_STEP_TIMEOUT_S = 1500", "HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S must default to 1500"),
        ("seconds(env.HORIZON_DEPLOY_DRAIN_POLL_S, 5)", "HORIZON_DEPLOY_DRAIN_POLL_S must default to 5"),
        ("seconds(env.HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S, 10)", "HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S must default to 10"),
        ("seconds(env.HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S, 60)", "HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S must default to 60"),
    ):
        assert pin in text, f"{rel}: {what}"
