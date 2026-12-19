"""HZ-1091: a check run's commands get a temp dir of the run's own, and the
farm deletes it.

Every case runs real commands through checks.run_checks() — _run_bounded is
never faked — with run_reaper.RUN_TMP_ROOT pointed at a root of the test's
own, so "nothing new at the top level" is asserted exactly, and RUNS_DIR at
one of its own, so no lease or sweep reaches the suite's farm or the host's.

Metric line 1: TMPDIR, TMP and TEMP are one fresh dir per run, and Node's
os.tmpdir() and Python's tempfile both resolve to it. Metric line 2: the dir
is gone after a run that passes, exits non-zero, runs out of time or is
stopped, and after its owner is SIGKILLed and farmd sweeps. Metric line 3:
farmd's sweep removes a dir whose run is over and keeps one whose owner is
alive, bound to a run or not yet. Guardrails 1–3: the sweep touches only
this farm's marked dirs; a failed delete never changes the verdict; the
farm's own environment never changes.
"""

import json
import os
import signal
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from farm import check_slots, checks, procfs, run_reaper, workspace_sweep
from farm.tests.run_reaper_fakes import gone, wait_until

REPO_ROOT = Path(__file__).resolve().parents[2]

NODE_PROBE = """
const fs = require('fs'), os = require('os'), path = require('path');
const made = fs.mkdtempSync(path.join(os.tmpdir(), 'node-probe-'));
fs.writeFileSync(path.join(made, 'f'), 'x');
fs.writeFileSync(process.argv[2], JSON.stringify({
  TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP,
  tmpdir: os.tmpdir(), made,
}));
"""

PY_PROBE = """
import json, os, sys, tempfile
made = tempfile.mkdtemp(prefix="py-probe-")
with open(os.path.join(made, "f"), "w") as fh:
    fh.write("x")
with open(sys.argv[1], "w") as fh:
    json.dump({"TMPDIR": os.environ.get("TMPDIR"), "TMP": os.environ.get("TMP"), "TEMP": os.environ.get("TEMP"),
               "tmpdir": tempfile.gettempdir(), "made": made}, fh)
"""

OWNER = """
import sys, time
from pathlib import Path
from farm import run_reaper
root, runs = Path(sys.argv[1]), Path(sys.argv[2])
env = {}
with run_reaper.run_tmp_scope(env, root=root, runs_dir=runs) as run_tmp:
    with run_reaper.run_scope(env, runs_dir=runs, prefix="chk") as run_id:
        run_tmp.bind(run_id)
        print(run_tmp.path, flush=True)
        time.sleep(600)
"""


@pytest.fixture
def root(tmp_path, monkeypatch):
    """The run temp root, the runs dir and a workspace, all the test's own;
    no outer run's tag or slot rides along."""
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv(check_slots.IN_CHECKS_ENV, raising=False)
    monkeypatch.delenv(run_reaper.RUN_ENV, raising=False)
    monkeypatch.delenv("FARM_CHECK_CMD", raising=False)
    monkeypatch.setattr(run_reaper, "RUN_TMP_ROOT", root)
    monkeypatch.setattr(run_reaper.config, "RUNS_DIR", tmp_path / "runs")
    (tmp_path / "ws").mkdir()
    return root


def run(tmp_path, monkeypatch, command: str, *, timeout_s: str = "60", log=None, **kwargs):
    """('note', text) or ('failure', reason) for run_checks() on `command`."""
    monkeypatch.setenv("FARM_CHECK_CMD", command)
    monkeypatch.setenv("FARM_CHECK_TIMEOUT_S", timeout_s)
    try:
        return ("note", checks.run_checks(tmp_path / "ws", log=log or (lambda _: None), **kwargs))
    except checks.CheckFailure as exc:
        return ("failure", exc.reason)


def seen_tmpdir(tmp_path, monkeypatch, **kwargs) -> Path:
    out = tmp_path / f"seen-{len(list(tmp_path.glob('seen-*')))}"
    assert run(tmp_path, monkeypatch, f'printf %s "$TMPDIR" > {out}', **kwargs)[0] == "note"
    return Path(out.read_text())


# ---- metric line 1 ----


def test_node_and_python_both_resolve_their_temp_dir_to_the_one_run_dir(tmp_path, monkeypatch, root):
    (tmp_path / "probe.js").write_text(NODE_PROBE)
    (tmp_path / "probe.py").write_text(PY_PROBE)
    node_out, py_out = tmp_path / "node.json", tmp_path / "py.json"
    command = f"node {tmp_path / 'probe.js'} {node_out} && {sys.executable} {tmp_path / 'probe.py'} {py_out}"

    assert run(tmp_path, monkeypatch, command)[0] == "note"

    node, py = json.loads(node_out.read_text()), json.loads(py_out.read_text())
    run_dir = Path(node["TMPDIR"])
    assert run_dir.parent == root and run_dir.name.startswith(run_reaper.RUN_TMP_PREFIX)
    for seen in (node, py):
        assert {seen["TMPDIR"], seen["TMP"], seen["TEMP"], seen["tmpdir"]} == {str(run_dir)}
        assert Path(seen["made"]).parent == run_dir
    assert not run_dir.exists()


def test_each_run_gets_a_dir_of_its_own(tmp_path, monkeypatch, root):
    first = seen_tmpdir(tmp_path, monkeypatch)
    second = seen_tmpdir(tmp_path, monkeypatch)
    assert first != second
    assert first.parent == root and second.parent == root


# ---- metric line 2 ----


class Stopped(BaseException):
    """What farm/pause.py's SIGTERM handler raises in a step: Stop."""


def _stop_when(ready: Path):
    """Raises Stopped in this (the main) thread once `ready` exists."""
    def handler(_signum, _frame):
        raise Stopped()

    previous = signal.signal(signal.SIGUSR1, handler)

    def fire():
        wait_until("the command to start", ready.exists, 30)
        os.kill(os.getpid(), signal.SIGUSR1)

    threading.Thread(target=fire, daemon=True).start()
    return previous


@pytest.mark.parametrize("ending", ["passes", "exits-nonzero", "ends-on-deadline", "stopped"])
def test_the_run_dir_is_gone_however_the_run_ends(tmp_path, monkeypatch, root, ending):
    seen, pid_file = tmp_path / "seen", tmp_path / "pid"
    tail = {"passes": "true", "exits-nonzero": "exit 3", "ends-on-deadline": "sleep 30", "stopped": "sleep 30"}[ending]
    command = f'mktemp -d > /dev/null && printf %s "$TMPDIR" > {seen}.part && mv {seen}.part {seen} && echo $$ > {pid_file} && {tail}'
    before = sorted(os.listdir(root))
    previous = _stop_when(seen) if ending == "stopped" else None
    try:
        if ending == "stopped":
            with pytest.raises(Stopped):
                run(tmp_path, monkeypatch, command)
        else:
            outcome = run(tmp_path, monkeypatch, command, timeout_s="2")
            assert outcome[0] == ("note" if ending == "passes" else "failure")
    finally:
        if previous is not None:
            signal.signal(signal.SIGUSR1, previous)
        if pid_file.exists():
            pid = int(pid_file.read_text())
            if procfs.alive(pid):
                os.kill(pid, signal.SIGKILL)

    run_dir = Path(seen.read_text())
    assert run_dir.parent == root
    assert not run_dir.exists()
    assert sorted(os.listdir(root)) == before


def test_a_grandchild_that_left_the_group_is_reaped_before_the_dir_goes(tmp_path, monkeypatch, root):
    """R1: the command's own session ends at the deadline; a grandchild in a
    session of its own outlives that kill, and only the run's reap stops it."""
    seen, gpid = tmp_path / "seen", tmp_path / "gpid"
    command = (
        f'printf %s "$TMPDIR" > {seen}; '
        f'setsid sh -c \'echo $$ > {gpid}.part; mv {gpid}.part {gpid}; exec sleep 30\' & '
        "sleep 30"
    )
    try:
        assert run(tmp_path, monkeypatch, command, timeout_s="2")[0] == "failure"
        grandchild = int(gpid.read_text())
        wait_until("the grandchild to be gone", lambda: gone(grandchild), 5)
        run_dir = Path(seen.read_text())
        assert run_dir.parent == root and not run_dir.exists()
        assert os.listdir(root) == []
    finally:
        if gpid.exists() and procfs.alive(int(gpid.read_text())):
            os.kill(int(gpid.read_text()), signal.SIGKILL)


def test_a_nested_pre_merge_run_still_gets_a_dir_of_its_own_bound_to_the_outer_run(tmp_path, monkeypatch, root):
    """R4: pre-merge hands run_checks() an env already tagged with the run id
    it adopted, so run_scope() yields early; the temp dir is still made."""
    marker = tmp_path / "marker.json"
    command = f'printf %s "$TMPDIR" > {tmp_path / "seen"} && cp "$TMPDIR/{run_reaper.RUN_TMP_MARKER}" {marker}'
    assert run(tmp_path, monkeypatch, command, child_env={run_reaper.RUN_ENV: "pm-hz-1091-outer"})[0] == "note"
    run_dir = Path((tmp_path / "seen").read_text())
    assert run_dir.parent == root and not run_dir.exists()
    assert json.loads(marker.read_text())["run_id"] == "pm-hz-1091-outer"


def test_a_sigkilled_owners_dir_is_removed_by_farmds_sweep(tmp_path, monkeypatch, root):
    """R2: the owner never reaches its own clean-up; farmd's sweep (at boot and
    every tick) removes the dir."""
    child_env = {k: v for k, v in os.environ.items() if k != run_reaper.RUN_ENV}
    child_env["PYTHONPATH"] = str(REPO_ROOT)
    owner = subprocess.Popen(
        [sys.executable, "-c", OWNER, str(root), str(run_reaper.config.RUNS_DIR)],
        cwd=str(REPO_ROOT),
        env=child_env,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        run_dir = Path(owner.stdout.readline().strip())
        assert run_dir.parent == root and run_dir.is_dir()
    finally:
        owner.kill()
        owner.wait(10)
        owner.stdout.close()
    assert run_dir.is_dir(), "SIGKILL skips the owner's own clean-up"

    from farm import farmd

    monkeypatch.setattr(run_reaper, "sweep", lambda **_: [])
    monkeypatch.setattr(workspace_sweep, "sweep_check_orphans", lambda **_: [])
    farmd._sweep_runs()
    assert not run_dir.exists()
    assert os.listdir(root) == []


# ---- metric line 3 and guardrail 1: the sweep ----


def _marked(root: Path, name: str, marker: dict | None) -> Path:
    path = root / f"{run_reaper.RUN_TMP_PREFIX}{name}"
    path.mkdir()
    (path / "keep.txt").write_text("x")
    if marker is not None:
        (path / run_reaper.RUN_TMP_MARKER).write_text(json.dumps(marker))
    return path


def _owner(pid: int, runs_dir: Path, run_id=None) -> dict:
    return {"runs_dir": str(runs_dir), "owner_pid": pid, "owner_start": procfs.stat(pid).start, "run_id": run_id}


def test_farmds_sweep_removes_only_this_farms_dirs_whose_run_is_over(tmp_path, monkeypatch, root):
    runs = run_reaper.config.RUNS_DIR
    runs.mkdir()
    live = subprocess.Popen(["sleep", "600"])
    dead = subprocess.Popen(["sleep", "600"])
    try:
        dead_marker = _owner(dead.pid, runs, "chk-dead")
        dead.kill()
        dead.wait(5)
        (runs / "chk-ended.json").write_text(json.dumps({**_owner(live.pid, runs), "ended_at": "2026-12-19T00:00:00+00:00"}))
        (runs / "chk-live.json").write_text(json.dumps(_owner(live.pid, runs)))
        removed = {
            "dead-owner": _marked(root, "dead", dead_marker),
            "run-ended": _marked(root, "ended", _owner(live.pid, runs, "chk-ended")),
        }
        kept = {
            "live-owner": _marked(root, "live", _owner(live.pid, runs, "chk-live")),
            "live-owner-not-yet-bound": _marked(root, "unbound", _owner(live.pid, runs, None)),
            "live-owner-no-lease": _marked(root, "nolease", _owner(live.pid, runs, "chk-never-leased")),
            "no-marker": _marked(root, "nomarker", None),
            "other-farm-home": _marked(root, "otherhome", {**dead_marker, "runs_dir": str(tmp_path / "other" / "runs")}),
        }
        unrelated = root / "horizon-other-x"
        unrelated.mkdir()
        target = tmp_path / "link-target"
        target.mkdir()
        (root / f"{run_reaper.RUN_TMP_PREFIX}link").symlink_to(target, target_is_directory=True)

        from farm import farmd

        monkeypatch.setattr(run_reaper, "sweep", lambda **_: [])
        monkeypatch.setattr(workspace_sweep, "sweep_check_orphans", lambda **_: [])
        farmd._sweep_runs()

        for case, path in removed.items():
            assert not path.exists(), case
        for case, path in kept.items():
            assert (path / "keep.txt").exists(), case
        assert unrelated.is_dir() and target.is_dir()
        assert (root / f"{run_reaper.RUN_TMP_PREFIX}link").is_symlink()
    finally:
        live.kill()
        live.wait(5)


# ---- guardrails 2 and 3 ----


def test_a_failed_delete_is_logged_and_never_changes_the_verdict(tmp_path, monkeypatch, root):
    real_rmtree = run_reaper.shutil.rmtree

    def boom(path, *args, **kwargs):
        if Path(path).parent != root:
            return real_rmtree(path, *args, **kwargs)
        raise OSError("read-only file system")

    lines: list[str] = []
    with monkeypatch.context() as patched:
        patched.setattr(run_reaper.shutil, "rmtree", boom)
        run_dir = seen_tmpdir(tmp_path, monkeypatch, log=lines.append)
    assert run_dir.is_dir()
    assert [line for line in lines if "could not fully remove" in line] == [
        f"run_reaper: could not fully remove {run_dir} (OSError: read-only file system)"
    ]
    run_reaper.remove_run_tmp(run_dir)


def test_the_farms_own_temp_dir_never_changes(tmp_path, monkeypatch, root):
    before = {key: os.environ.get(key) for key in run_reaper.TMP_ENV_KEYS}
    run_dir = seen_tmpdir(tmp_path, monkeypatch)
    assert {key: os.environ.get(key) for key in run_reaper.TMP_ENV_KEYS} == before
    assert str(run_dir) not in before.values()
