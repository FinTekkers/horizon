"""HZ-1074: the checks run once on a new main commit, in a scratch worktree at
exactly that commit. Real git and a real pytest: a failing test makes the
result "checks_failed" with the test named, a later passing commit is ok, a
test that fails once and passes on its rerun is ok, and a check that cannot
run is never "checks_failed"."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

from farm import check_slots, main_check, premerge, validate, workspaces
from farm.tests.test_workspaces import git, make_repo_hub

REPO = "acme/demo"
PYTEST = f"{sys.executable} -m pytest -q --junitxml=$HORIZON_TEST_REPORT_DIR/pytest.xml"
FAILING = "def test_board_hides_stale_items():\n    assert 1 == 2\n"
PASSING = "def test_board_hides_stale_items():\n    assert True\n"


@pytest.fixture
def hub(tmp_path, monkeypatch):
    root = tmp_path / "workspaces"
    for module in (workspaces, premerge, validate):
        monkeypatch.setattr(module, "WORKSPACES_DIR", root)
    for name in ("FARM_CHECK_CMD", check_slots.IN_CHECKS_ENV, "FARM_CHECK_RERUN"):
        monkeypatch.delenv(name, raising=False)
    hub, _origin = make_repo_hub(tmp_path)
    return hub


def push_main(tmp_path, files: dict[str, str]) -> str:
    """Commits `files` on the seed and pushes them to origin's main, as a
    direct push would; the hub has not fetched them. Returns the sha."""
    seed = tmp_path / "seed"
    for path, text in files.items():
        (seed / path).parent.mkdir(parents=True, exist_ok=True)
        (seed / path).write_text(text)
    git(seed, "add", "-A")
    git(seed, "commit", "-m", "main moves on")
    git(seed, "push", str(tmp_path / "origin.git"), "main")
    return subprocess.run(["git", "-C", str(seed), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()


def run(sha, configured=None, **kwargs):
    return main_check.main_check(
        REPO,
        sha,
        timeout_s=kwargs.pop("timeout_s", 600),
        log=lambda *_: None,
        configured={"test": PYTEST} if configured is None else configured,
        **kwargs,
    )


def test_a_failing_test_on_main_is_checks_failed_and_named_then_a_passing_commit_is_ok(hub, tmp_path):
    red = push_main(tmp_path, {"tests/test_board.py": FAILING})
    result = run(red)
    assert result["ok"] is False
    assert result["reason"] == "checks_failed"
    assert result["sha"] == red
    assert any("test_board_hides_stale_items" in name for name in result["failed_tests"]), result
    assert "pytest" in result["failing_check"]

    green = push_main(tmp_path, {"tests/test_board.py": PASSING})
    result = run(green)
    assert result["ok"] is True, result
    assert result["sha"] == green


def test_a_test_that_fails_once_and_passes_on_its_rerun_leaves_main_green(hub, tmp_path):
    marker = tmp_path / "flaked-once"
    flaky = (
        "import pathlib\n\n\n"
        "def test_flaky():\n"
        f"    marker = pathlib.Path({str(marker)!r})\n"
        "    if not marker.exists():\n"
        "        marker.write_text('x')\n"
        "        assert 1 == 2\n"
    )
    sha = push_main(tmp_path, {"tests/test_flaky.py": flaky})
    result = run(sha)
    assert marker.exists(), "the test never ran"
    assert result["ok"] is True, result


def test_the_scratch_worktree_is_at_the_commit_and_removed_afterwards(hub, tmp_path):
    sha = push_main(tmp_path, {"tests/test_head.py": "import subprocess\n\n\ndef test_head():\n    assert True\n"})
    result = run(sha)
    assert result["ok"] is True, result
    ws = result["workspace"]
    assert "__validate" in ws
    assert not Path(ws).exists()


def test_no_hub_is_not_checks_failed(tmp_path, monkeypatch):
    root = tmp_path / "workspaces"
    for module in (workspaces, premerge, validate):
        monkeypatch.setattr(module, "WORKSPACES_DIR", root)
    result = run("a" * 40)
    assert result["ok"] is False
    assert result["reason"] == "no_hub"


def test_no_commands_is_no_checks_detected_not_checks_failed(hub, tmp_path):
    sha = push_main(tmp_path, {"README.md": "# demo, moved\n"})
    result = run(sha, configured={})
    assert result["ok"] is False
    assert result["reason"] == "no_checks_detected"


def test_a_check_that_runs_out_of_time_is_timed_out_not_checks_failed(hub, tmp_path, monkeypatch):
    sha = push_main(tmp_path, {"README.md": "# demo, slow\n"})

    def slow(*_args, **_kwargs):
        raise main_check.CheckFailure("repo checks timed out", command="sh -c pytest", reason="timed_out")

    monkeypatch.setattr(main_check, "run_checks", slow)
    result = run(sha)
    assert result["reason"] == "timed_out"
    assert "failed_tests" not in result


def test_a_touched_live_farm_is_a_crash_not_checks_failed(hub, tmp_path, monkeypatch):
    sha = push_main(tmp_path, {"README.md": "# demo, touched\n"})

    def touched(*_args, **_kwargs):
        raise main_check.CheckFailure("farmd was replaced", command=main_check.LIVE_FARM_COMMAND, tail="farmd was replaced")

    monkeypatch.setattr(main_check, "run_checks", touched)
    assert run(sha)["reason"] == "crash"


def test_bad_input_never_touches_git(monkeypatch):
    monkeypatch.setattr(validate, "scratch_worktree", lambda *a, **k: pytest.fail("git ran for bad input"))
    assert run("not-a-sha")["reason"] == "bad_input"
    assert main_check.main_check("not a repo", "a" * 40, timeout_s=60, log=lambda *_: None)["reason"] == "bad_input"


def test_the_cli_prints_one_json_line(hub, tmp_path, capsys):
    sha = push_main(tmp_path, {"tests/test_board.py": FAILING})
    code = main_check.main([REPO, sha, "--timeout-s", "600", "--json", "--check-commands", json.dumps({"test": PYTEST})])
    out = capsys.readouterr().out.strip().splitlines()
    assert code == 1
    assert len(out) == 1
    result = json.loads(out[0])
    assert result["reason"] == "checks_failed" and result["sha"] == sha
