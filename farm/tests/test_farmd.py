"""farmd contract tests: session names, /steps/cancel, /runs/{id}/log, the
HZ-5 subscription guardrail, and the rules stamp on /steps/run (HZ-9's
payload-visibility metric)."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from farm import farmd, tmux_mgr, workspaces
from farm.config import LOGS_DIR, PM_MALFORMED_GRACE_S, QUEUE_DIR, STATE_DIR
from farm.tests.conflict_fixtures import (
    HZ157_CONFTEST,
    HZ157_CONFTEST_BRANCH_LINE,
    HZ157_CONFTEST_MAIN_LINE,
    clone_and_read,
    git,
    make_repo_hub,
    origin_branch_sha,
    push_new_branch,
    seed_hz157_conftest_conflict,
)
from farm.tests.test_farmd_jobs import _write_finished, job_payload

client = TestClient(farmd.app)

REPO_ROOT = Path(__file__).resolve().parent.parent.parent


def make_task(run_id, item_id="hz-3", step_index=10, attempt=2):
    return {
        "run_id": run_id,
        "attempt": attempt,
        # HZ-207: /steps/run refuses a task without its own project and repo.
        "project": {"id": 1, "name": "FinTekkers"},
        "item": {"id": item_id, "repo": "acme/demo"},
        "step": {"index": step_index, "label": "x"},
    }


def test_run_session_name_matches_dispatcher_format():
    name = farmd._run_session_name(make_task(9, item_id="HZ-3", step_index=10, attempt=2))
    assert name == "farm-run-hz-3-s10-a2"


def test_a_substep_runs_session_name_ends_with_round_and_keeps_its_item():
    """HZ-1064: a sub-step run's name gains a suffix, not an infix, so the
    step-index parse and backfill_check_metrics' ITEM_RE still read it."""
    from farm.tools.backfill_check_metrics import ITEM_RE

    task = {**make_task(9, item_id="HZ-3", step_index=10, attempt=2), "substep": {"id": "design-1", "output": "design"}}
    name = farmd._run_session_name(task)
    assert name == "farm-run-hz-3-s10-a2-round"
    assert farmd._session_step_index(name) == 10
    assert ITEM_RE.search(f"{name}.log").group(1) == "hz-3"


def test_cancel_removes_a_queued_task():
    runs = QUEUE_DIR / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    task_path = runs / "41.json"
    task_path.write_text(json.dumps(make_task(41)))

    res = client.post("/steps/cancel", json={"run_id": 41})
    assert res.status_code == 200
    body = res.json()
    assert body["removed"] is True
    assert not task_path.exists()


def test_cancel_of_unknown_run_is_a_noop():
    res = client.post("/steps/cancel", json={"run_id": 999999})
    assert res.status_code == 200
    assert res.json()["removed"] is False


@pytest.fixture
def running_farm(monkeypatch):
    """Flip farmd to running for one test; tasks go to the pm queue (step 9).
    The background dispatcher consumes that queue since HZ-212, so its tick
    is paused first — a test reads its own queue file without a race."""
    monkeypatch.setattr(farmd, "_dispatch_tick", lambda: None)
    # HZ-207: a task's repo has no hub in the test FARM_HOME; never clone it.
    monkeypatch.setattr(farmd, "_provision_hub", lambda repo: False)
    saved = dict(farmd.state)
    farmd.state.update(status="running", project={"id": 1, "name": "FinTekkers"})
    try:
        yield
    finally:
        farmd.state.update(saved)
        for f in (QUEUE_DIR / "pm").glob("*.json"):
            f.unlink(missing_ok=True)


# ---- HZ-190: a running farm under test never reaches the host's tmux ----


class _StopWatchdog(Exception):
    pass


def test_running_farm_never_reaches_real_tmux(running_farm, fake_tmux, monkeypatch):
    """running_farm puts farmd in exactly the state its watchdog revives
    sessions for — the incident's farm-pm-fintekkers / farm-concierge-
    fintekkers respawns. Drive one real watchdog pass on this thread and
    prove the concierge launch lands in FakeTmux, the real _tmux never runs,
    and (HZ-212) no farm-pm-* session is launched at all."""
    real_tmux_calls = []

    def real_subprocess_run(argv, *args, **kwargs):
        real_tmux_calls.append(argv)
        raise AssertionError(f"real tmux reached: {argv!r}")

    # tmux_mgr's own `subprocess` binding is used only by the real _tmux, so
    # this catches a bypassed fake without touching the shared module.
    monkeypatch.setattr(tmux_mgr, "subprocess", SimpleNamespace(run=real_subprocess_run))

    # time.sleep is shared with farmd's live background threads: only this
    # thread's second sleep stops the loop; every other caller really sleeps.
    test_thread = threading.current_thread()
    real_sleep = time.sleep
    slept = []

    def one_pass_sleep(seconds):
        if threading.current_thread() is not test_thread:
            return real_sleep(seconds)
        if slept:
            raise _StopWatchdog
        slept.append(seconds)

    monkeypatch.setattr(farmd.time, "sleep", one_pass_sleep)
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", True)

    with pytest.raises(_StopWatchdog):
        farmd._watchdog()

    launched = {call[call.index("-s") + 1]: call[-1] for call in fake_tmux.calls if call[0] == "new-session"}
    # Positive control: the revive branch really ran.
    assert "farm-concierge-_shared" in launched
    assert "farm-agent-_shared" in launched  # HZ-1055: the web agent too
    assert "HORIZON_URL=http://127.0.0.1:9 " in launched["farm-concierge-_shared"]
    assert not [name for name in launched if name.startswith("farm-pm-")]
    assert real_tmux_calls == []


def test_farmd_import_did_not_adopt_host_state():
    """Importing farmd runs _adopt_existing() against STATE_DIR. Under an
    inherited production FARM_HOME that adopted the real running FinTekkers
    project for the whole run (and pointed the dispatcher at the real queue)."""
    farm_home = Path(os.environ["FARM_HOME"])
    assert farm_home.name.startswith("horizon-farm-test-")
    assert farmd.STATE_FILE.is_relative_to(farm_home)
    assert farmd.QUEUE_DIR.is_relative_to(farm_home)
    assert farmd.state["status"] != "running"


def test_steps_run_stamps_the_repos_rules_into_the_task_payload(running_farm):
    task = make_task(101, item_id="HZ-9", step_index=9)
    task["item"]["repo"] = "FinTekkers/ui-service"
    res = client.post("/steps/run", json=task)
    assert res.status_code == 200

    queued = json.loads((QUEUE_DIR / "pm" / "101.json").read_text())
    # The success metric's payload check: the migrated ui-service rules are in
    # the queued task verbatim, alongside the project-level FinTekkers rules.
    # HZ-114: `rules` is now a list of unrendered parts (project, then repo) —
    # render_rules_section() decides the whole-part-drop-with-note later, at
    # prompt-build time, not here.
    assert isinstance(queued["rules"], list)
    rules_blob = "\n\n".join(queued["rules"])
    assert "FinTekkers/ui-service — repo rules" in rules_blob
    assert "npm install --ignore-scripts" in rules_blob
    assert "FinTekkers — project rules" in rules_blob


def test_steps_run_without_matching_rules_stamps_an_empty_list(running_farm):
    task = make_task(102, item_id="X-1", step_index=9)
    task["project"] = {"id": 2, "name": "NoSuchProject"}
    task["item"]["repo"] = "acme/unmapped"
    res = client.post("/steps/run", json=task)
    assert res.status_code == 200
    assert json.loads((QUEUE_DIR / "pm" / "102.json").read_text())["rules"] == []


# ---- /conflicts/resolve (HZ-92) ----
# No tmux session, no queue file, no agent — a direct call into
# conflict_resolver.resolve(), run off-thread. These tests only exercise the
# route's contract (status codes, request wiring, error handling); the real
# git merge/conflict/test-gate behavior is covered end-to-end in
# test_conflict_resolver.py.


def test_conflicts_resolve_requires_a_running_farm():
    res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}})
    assert res.status_code == 409


def test_conflicts_resolve_requires_item_id_and_repo(running_farm):
    res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1"}})
    assert res.status_code == 400


def test_conflicts_resolve_returns_the_resolver_result(running_farm, monkeypatch):
    calls = []
    monkeypatch.setattr(
        farmd.conflict_resolver,
        "resolve",
        lambda repo, item_id, branch, base_branch: calls.append((repo, item_id, branch, base_branch))
        or {"resolved": True, "files": "1 file changed", "summary": "merged"},
    )

    res = client.post(
        "/conflicts/resolve",
        json={"item": {"id": "HZ-1", "repo": "acme/demo"}, "branch": "horizon/hz-1", "base_branch": "main"},
    )

    assert res.status_code == 200
    assert res.json() == {"ok": True, "resolved": True, "files": "1 file changed", "summary": "merged"}
    assert calls == [("acme/demo", "HZ-1", "horizon/hz-1", "main")]


def test_conflicts_resolve_surfaces_an_infrastructure_failure_as_500(running_farm, monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("hub workspace not provisioned for acme/demo — restart the farm")

    monkeypatch.setattr(farmd.conflict_resolver, "resolve", boom)

    res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}})

    assert res.status_code == 500
    assert "not provisioned" in res.json()["error"]


def test_conflicts_resolve_end_to_end_over_http_does_a_real_merge_and_push(running_farm, tmp_path, monkeypatch):
    """Unlike the contract tests above, nothing here is mocked: a real local
    git remote stands in for GitHub, and the request goes all the way through
    FastAPI routing into conflict_resolver.resolve()'s real git merge +
    checks + push, off the event-loop thread exactly as production does it.
    Proves the wiring itself works, not just each layer in isolation."""
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    monkeypatch.delenv("FARM_CHECK_CMD", raising=False)
    _hub, origin = make_repo_hub(tmp_path)
    push_new_branch(
        tmp_path, origin, "horizon/hz-5", lambda w: (w / "shared.txt").write_text("line1 (branch edit)\nline2\nline3\n"), "branch"
    )
    push_new_branch(tmp_path, origin, "main", lambda w: (w / "other.txt").write_text("new on main\n"), "main-advance")

    res = client.post(
        "/conflicts/resolve", json={"item": {"id": "HZ-5", "repo": "acme/demo"}, "checks_waiver": "no_checks"}
    )

    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["resolved"] is True

    merged = clone_and_read(tmp_path, origin, "horizon/hz-5", "shared.txt", "after")
    assert "branch edit" in merged
    assert (tmp_path / "read-after" / "other.txt").exists()  # main's independent change made it in too


SCOPED_RESOLVE_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "scoped_resolve_response.json"


def test_conflicts_resolve_end_to_end_over_http_takes_the_scoped_path(running_farm, tmp_path, monkeypatch):
    """The HZ-154 sibling of the test above: an OVERLAPPING conflict, which the
    mechanical path would have escalated, goes all the way through FastAPI
    routing into the real scoped resolution — real git stages, real diff3
    reference, real scope check, real checks gate, real push.

    The body it returns is the recorded payload in
    fixtures/scoped_resolve_response.json, which
    server/test/orchestrator-resolve-conflicts.test.mjs feeds to the Node side
    verbatim — so the two halves of the seam are pinned to one real reply
    rather than to two hand-written literals that can drift apart.
    """
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    monkeypatch.setenv("FARM_CHECK_CMD", "true")  # the scoped path refuses to push behind a suite that never ran
    monkeypatch.delenv("FARM_CONFLICT_SCOPED_ENABLED", raising=False)
    _hub, origin = make_repo_hub(tmp_path)
    push_new_branch(
        tmp_path, origin, "horizon/hz-124",
        lambda w: (w / "shared.txt").write_text("line1\nline2\nours-added\nline3\n"), "branch",
    )
    push_new_branch(
        tmp_path, origin, "main",
        lambda w: (w / "shared.txt").write_text("line1\nline2\ntheirs-added\nline3\n"), "main-advance",
    )

    res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-124", "repo": "acme/demo"}})

    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["resolved"] is True
    assert body["mode"] == "scoped"
    assert body["resolution"]["paths"] == ["shared.txt"]
    assert body["resolution"]["hunks"] == 1
    assert body["resolution"]["strategy"] == "deterministic"
    assert body["review"]["verdict"] == "pass"
    assert body["review"]["reviewed"] is False

    # Both sides survived the merge the route just pushed.
    merged = clone_and_read(tmp_path, origin, "horizon/hz-124", "shared.txt", "scoped-after")
    assert merged == "line1\nline2\nours-added\ntheirs-added\nline3\n"

    # `files` is a diffstat whose column widths depend on the path, so it is
    # the one key the recorded payload does not pin; everything the Node side
    # actually renders is compared exactly.
    recorded = json.loads(SCOPED_RESOLVE_FIXTURE.read_text())
    assert isinstance(body.pop("files"), str)
    assert recorded.pop("files", None) is not None, "the recorded payload must keep a files key for the Node side"
    # HZ-257: the pushed sha and the finish time change on every run too; both
    # sides must carry them, and the sha must be a full commit id.
    for key in ("checks_passed_sha", "checks_finished_at"):
        assert recorded.pop(key, None) is not None, f"the recorded payload must keep a {key} key for the Node side"
    assert re.fullmatch(r"[0-9a-f]{40}", body.pop("checks_passed_sha"))
    assert isinstance(body.pop("checks_finished_at"), str)
    # HZ-327: the post-merge check run's per-test rows, under a fresh
    # check_run id every run; the Node side stores them (testResults.js).
    [test_run] = body.pop("test_runs")
    assert test_run["tests"] and all(row["status"] == "pass" for row in test_run["tests"])
    assert body == recorded, f"regenerate {SCOPED_RESOLVE_FIXTURE.name} — farmd's scoped reply shape changed"


# ---- one run per item (HZ-188) ----
# farmd refuses a second /conflicts/resolve on its own — no server involved —
# and the same item_lock keeps the implement/review steps out of a worktree
# the resolver owns. Every lock here is a real flock.


@pytest.fixture
def lock_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    return tmp_path


def test_conflicts_resolve_answers_409_and_starts_nothing_while_the_item_is_locked(running_farm, lock_dir, monkeypatch):
    calls = []
    monkeypatch.setattr(farmd.conflict_resolver, "resolve", lambda *a: calls.append(a) or {"resolved": True})

    with workspaces.item_lock("acme/demo", "HZ-1", wait_s=0):
        res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}})

    assert res.status_code == 409
    assert res.json() == {"error": "resolve_in_progress"}
    assert calls == []
    # Released with the holder: the next request runs.
    assert client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}}).status_code == 200
    assert len(calls) == 1


def test_conflicts_resolve_releases_the_lock_when_the_resolver_raises(running_farm, lock_dir, monkeypatch):
    def boom(*_a):
        raise RuntimeError("git fetch failed")

    monkeypatch.setattr(farmd.conflict_resolver, "resolve", boom)

    res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}})

    assert res.status_code == 500
    assert "error" in res.json()
    with workspaces.item_lock("acme/demo", "HZ-1", wait_s=0):
        pass


def test_conflicts_resolve_validates_input_before_taking_the_lock(running_farm, lock_dir):
    with workspaces.item_lock("acme/demo", "HZ-1", wait_s=0):
        res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-1"}})
    assert res.status_code == 400


def test_item_lock_is_released_when_its_holder_process_is_killed(lock_dir):
    """A crashed resolver (farmd killed mid-run) must not leave the item
    locked: the kernel drops a flock with its process."""
    assert not workspaces.item_lock_held("acme/demo", "HZ-188")  # no lock file yet
    child = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys, time\n"
            f"sys.path.insert(0, {str(REPO_ROOT)!r})\n"
            "from pathlib import Path\n"
            "from farm import workspaces\n"
            f"workspaces.WORKSPACES_DIR = Path({str(workspaces.WORKSPACES_DIR)!r})\n"
            "with workspaces.item_lock('acme/demo', 'HZ-188', wait_s=0):\n"
            "    print('locked', flush=True)\n"
            "    time.sleep(60)\n",
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert child.stdout.readline().strip() == "locked"
        with pytest.raises(workspaces.ItemBusy):
            with workspaces.item_lock("acme/demo", "HZ-188", wait_s=0):
                pass
        assert workspaces.item_lock_held("acme/demo", "HZ-188")
    finally:
        child.kill()
        child.wait(timeout=10)

    assert not workspaces.item_lock_held("acme/demo", "HZ-188")
    with workspaces.item_lock("acme/demo", "HZ-188", wait_s=0):
        pass


def test_item_lock_held_never_takes_the_lock_itself(lock_dir, monkeypatch):
    """Pool eviction asks item_lock_held about every worktree. If the probe
    briefly took the lock, farmd's wait_s=0 acquire at that moment would
    answer a spurious 409 resolve_in_progress with nothing running."""
    with workspaces.item_lock("acme/demo", "HZ-1", wait_s=0):
        pass  # the lock file now exists, unheld
    with workspaces.item_lock("acme/demo", "HZ-2", wait_s=0):
        real_flock = workspaces.fcntl.flock
        probes = []
        monkeypatch.setattr(workspaces.fcntl, "flock", lambda *a: probes.append(a) or real_flock(*a))
        assert not workspaces.item_lock_held("acme/demo", "HZ-1")
        assert workspaces.item_lock_held("acme/demo", "HZ-2")
        assert probes == []


def test_item_lock_is_case_insensitive_and_lives_outside_every_worktree(lock_dir):
    with workspaces.item_lock("acme/demo", "HZ-188", wait_s=0):
        with pytest.raises(workspaces.ItemBusy):
            with workspaces.item_lock("acme/demo", "hz-188", wait_s=0):
                pass
        # Another item is a different lock.
        with workspaces.item_lock("acme/demo", "HZ-189", wait_s=0):
            pass
    lock_path = workspaces._item_lock_path("acme/demo", "HZ-188")
    items_root = workspaces._items_root("acme/demo")
    assert not lock_path.is_relative_to(items_root), "git clean -fd in a worktree must never reach the lock"
    assert workspaces.existing_item_ids("acme/demo") == []


def test_item_lock_waits_for_a_holder_that_releases(lock_dir):
    held = threading.Event()

    def holder():
        with workspaces.item_lock("acme/demo", "HZ-1", wait_s=0):
            held.set()
            time.sleep(1)

    t = threading.Thread(target=holder)
    t.start()
    assert held.wait(5)
    waits = []
    with workspaces.item_lock("acme/demo", "HZ-1", wait_s=5, on_wait=lambda: waits.append(1)):
        pass
    t.join()
    assert waits == [1]  # logged once, not once per retry


@pytest.mark.parametrize("label", ["Specialist agent implements", "Automated review (code + QA)"])
def test_step_never_touches_a_worktree_the_resolver_holds(lock_dir, monkeypatch, label):
    from farm import step_agent

    touched = []
    monkeypatch.setattr(step_agent, "ITEM_LOCK_WAIT_S", 0)
    monkeypatch.setattr(step_agent, "ensure_item_worktree", lambda *a: touched.append("ensure_item_worktree"))
    monkeypatch.setattr(step_agent, "prepare_branch", lambda *a: touched.append("prepare_branch"))
    task = {
        "run_id": 1,
        "attempt": 1,
        "item": {"id": "HZ-188", "title": "t", "repo": "acme/demo", "issue": 1},
        "step": {"index": 11, "label": label, "agent": "Eng"},
        "artifacts": [],
        "feedback": [],
    }

    with workspaces.item_lock("acme/demo", "hz-188", wait_s=0):
        with pytest.raises(RuntimeError, match="workspace busy"):
            step_agent.execute(task)

    assert touched == []


def test_hz157_replay_five_rapid_clicks_make_one_resolver_run_and_one_push(running_farm, tmp_path, monkeypatch):
    """HZ-157: five clicks on Resolve conflicts for a 1-hunk conflict in
    farm/tests/conftest.py started five resolvers that reset each other's
    merges. Replayed against a real fixture repo: the five requests overlap
    for real (the winner is held until the other four have answered), and
    exactly one resolver runs and pushes once."""
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    monkeypatch.setenv("FARM_CHECK_CMD", "true")
    monkeypatch.delenv("FARM_CONFLICT_SCOPED_ENABLED", raising=False)
    _hub, origin = make_repo_hub(tmp_path)
    seed_hz157_conftest_conflict(tmp_path, origin, "horizon/hz-157")
    before = origin_branch_sha(origin, "horizon/hz-157")

    real_resolve = farmd.conflict_resolver.resolve
    others_answered = threading.Event()
    runs = []

    def held_resolve(*args):
        runs.append(args)
        assert others_answered.wait(30), "the other four requests never answered"
        return real_resolve(*args)

    monkeypatch.setattr(farmd.conflict_resolver, "resolve", held_resolve)

    responses = []
    lock = threading.Lock()

    def click():
        res = client.post("/conflicts/resolve", json={"item": {"id": "HZ-157", "repo": "acme/demo"}})
        with lock:
            responses.append(res)
            if sum(r.status_code == 409 for r in responses) == 4:
                others_answered.set()

    threads = [threading.Thread(target=click) for _ in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)

    assert sorted(r.status_code for r in responses) == [200, 409, 409, 409, 409]
    assert [r.json() for r in responses if r.status_code == 409] == [{"error": "resolve_in_progress"}] * 4
    winner = next(r.json() for r in responses if r.status_code == 200)
    assert winner["resolved"] is True
    assert winner["resolution"]["paths"] == [HZ157_CONFTEST]
    assert winner["resolution"]["hunks"] == 1
    assert len(runs) == 1

    after = origin_branch_sha(origin, "horizon/hz-157")
    pushed = git(origin, "rev-list", "--first-parent", f"{before}..{after}").stdout.split()
    assert len(pushed) == 1, "exactly one push: one merge commit on top of the branch's old tip"
    merged = clone_and_read(tmp_path, origin, "horizon/hz-157", HZ157_CONFTEST, "hz157-after")
    assert HZ157_CONFTEST_BRANCH_LINE in merged and HZ157_CONFTEST_MAIN_LINE in merged


# ---- /runs/status (HZ-54) ----
# Board/tracker guardrail: the farm reports a small {state, reason} vocabulary
# only — never a tmux session name — so a queued run can't be told apart from
# an executing one by string-matching a naming convention.


@pytest.fixture
def queue_dirs():
    for sub in ("pm", "runs", "runs/active"):
        (QUEUE_DIR / sub).mkdir(parents=True, exist_ok=True)
    yield
    for sub in ("pm", "runs", "runs/active"):
        for f in (QUEUE_DIR / sub).glob("*.json"):
            f.unlink(missing_ok=True)


def test_farm_status_reports_both_capacity_limits(tmp_path, monkeypatch):
    """HZ-144: the check limiter is otherwise invisible — a run blocked on a
    check slot looks exactly like a run that is merely slow, and "who is
    waiting" was the one thing the file-lock design gave up next to a
    farmd-brokered lease.

    Both keys are ADDITIVE. server/src/orchestrator.js's waitForFarmRunning
    (the only consumer of this route in server/ or ui/) reads `status` and
    `error` only, so the two are asserted to still be exactly where they were.
    """
    monkeypatch.setattr(farmd, "MAX_EPHEMERAL", 6)
    monkeypatch.setattr(farmd, "_ephemeral_sessions", lambda: ["farm-run-a-s10-a1", "farm-run-b-s10-a1"])
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    # Both `busy` and `waiting` are read off the real lock directory, so
    # FARM_HOME must be a throwaway. conftest.py now makes the whole suite
    # hermetic, but this stays explicit: it is what the assertions below
    # actually depend on, and a per-test redirect is cheaper to reason about
    # than a module-level one when this test is read on its own.
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))

    body = client.get("/farm/status").json()

    assert body["status"] == farmd.state["status"]
    assert "error" in body
    assert body["agents"] == {"limit": 6, "busy": 2}
    assert body["checks"]["limit"] == 2
    assert body["checks"]["busy"] == 0
    assert body["checks"]["waiting"] == []


def test_farm_status_reports_the_check_limiter_as_disabled_when_switched_off(tmp_path, monkeypatch):
    """`waiting` is read unconditionally, including at limit 0 — a marker left
    by a run that was queued when the limiter was switched off is still a fact
    worth reporting. So this needs the same FARM_HOME redirect as the test
    above: without it, one neighbouring run queued for a slot makes the
    `"waiting": []` assertion fail against LIVE farm state, which under the
    farm's own check gate discards the whole implement attempt."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "0")
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    checks_block = client.get("/farm/status").json()["checks"]
    assert checks_block == {"limit": 0, "busy": 0, "waiting": [], "holders": [], "unthrottled_24h": 0}


def test_farm_status_counts_check_rounds_that_ran_unthrottled_in_the_last_24h(tmp_path, monkeypatch):
    """HZ-1078 metric 3: the count Farm health's warning reads."""
    from farm import check_metrics

    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    path = check_metrics.metrics_path()
    path.parent.mkdir(parents=True)
    now = time.time()

    def stamp(ago):
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - ago))

    path.write_text(
        "".join(
            json.dumps(r) + "\n"
            for r in (
                {"ts": stamp(3600), "slot_mode": "fail-open", "slot_wait_timed_out": True},
                {"ts": stamp(25 * 3600), "slot_mode": "fail-open", "slot_wait_timed_out": True},
                {"ts": stamp(60), "slot_mode": "held", "slot_wait_timed_out": False},
            )
        )
    )

    assert client.get("/farm/status").json()["checks"]["unthrottled_24h"] == 1


def test_farm_status_reports_its_resolved_default_provider(tmp_path, monkeypatch):
    """HZ-1023 metric 5: Farm health's farmd/server mismatch check reads this
    key, so a rename or a dropped key would silently remove the warning."""
    from farm import features as farm_features

    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.setenv("HORIZON_DEFAULT_PROVIDER", "muse")
    monkeypatch.setattr(farm_features, "provider_states", lambda *a, **k: {"muse": "on"})

    body = client.get("/farm/status").json()

    assert body["default_provider"] == {"provider": "muse", "reason": "applied", "requested": "muse"}


def test_farm_status_default_provider_is_none_when_resolving_fails(tmp_path, monkeypatch):
    """HZ-1023: a resolver failure blanks the key; /farm/status never 500s on it."""
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))

    def boom():
        raise RuntimeError("resolver broke")

    monkeypatch.setattr(farmd.farm_config, "default_provider", boom)

    resp = client.get("/farm/status")

    assert resp.status_code == 200
    assert resp.json()["default_provider"] is None


def test_farm_status_lists_the_run_holding_a_check_slot(tmp_path, monkeypatch):
    """HZ-574 metric 1, through the route: while another process holds a
    check slot, /farm/status's checks.holders names it — slot, item, run,
    caller, check label and start — and never its pid."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.setenv("FARM_MIN_MEM_AVAILABLE_PCT", "0")
    monkeypatch.delenv("FARM_IN_CHECKS", raising=False)
    acquired = tmp_path / "acquired"
    release = tmp_path / "release"
    script = (
        "import os, sys, time\n"
        "from farm import check_slots\n"
        "with check_slots.check_slot(run_id='901', item_id='HZ-101', caller='step_agent') as slot:\n"
        "    slot.set_label('test slot, line 2')\n"
        "    open(sys.argv[1], 'w').write(str(slot.slot_index))\n"
        "    deadline = time.monotonic() + 60\n"
        "    while not os.path.exists(sys.argv[2]) and time.monotonic() < deadline:\n"
        "        time.sleep(0.02)\n"
    )
    started = time.time()
    holder = subprocess.Popen(
        [sys.executable, "-c", script, str(acquired), str(release)],
        cwd=REPO_ROOT,
        env={**os.environ, "PYTHONPATH": str(REPO_ROOT)},
    )
    try:
        deadline = time.monotonic() + 15
        while not acquired.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert acquired.exists(), "the holder never took a slot"
        checks_block = client.get("/farm/status").json()["checks"]
    finally:
        release.write_text("")
        holder.wait(timeout=30)

    assert checks_block["busy"] == 1
    [held] = checks_block["holders"]
    assert set(held) == {"slot", "run_id", "item_id", "caller", "label", "since", "held_s"}
    assert held["slot"] == int(acquired.read_text())
    assert (held["run_id"], held["item_id"], held["caller"], held["label"]) == (
        "901",
        "HZ-101",
        "step_agent",
        "test slot, line 2",
    )
    assert started <= held["since"] <= time.time()


def test_runs_status_reports_queued_for_a_pm_queued_task(queue_dirs):
    (QUEUE_DIR / "pm" / "201.json").write_text(json.dumps(make_task(201, step_index=9)))
    res = client.post("/runs/status", json={"run_ids": [201]})
    assert res.status_code == 200
    assert res.json() == {
        "states": {"201": {"state": "queued", "reason": "waiting for the PM agent", "lane": "pm", "position": 0}}
    }


def test_runs_status_reports_queued_for_an_ephemeral_queued_task_with_the_busy_count(queue_dirs, monkeypatch):
    monkeypatch.setattr(farmd, "_ephemeral_sessions", lambda: ["farm-run-a-s11-a1", "farm-run-b-s11-a1"])
    (QUEUE_DIR / "runs" / "202.json").write_text(json.dumps(make_task(202)))
    res = client.post("/runs/status", json={"run_ids": ["202"]})
    assert res.json() == {
        "states": {
            "202": {
                "state": "queued",
                "reason": f"waiting for a free agent slot (2/{farmd.MAX_EPHEMERAL + farmd.FARM_EXPRESS_SLOTS} in use)",
                "lane": "runs",
                "position": 0,
            }
        }
    }


def test_runs_status_says_a_long_step_waits_for_a_general_slot_while_express_is_free(queue_dirs, monkeypatch):
    """HZ-477: four implements hold every general slot. A queued implement
    names that wait, not a free slot it can never take; a queued short step
    keeps the plain slot count."""
    monkeypatch.setattr(farmd, "MAX_EPHEMERAL", 4)
    monkeypatch.setattr(farmd, "FARM_EXPRESS_SLOTS", 1)
    monkeypatch.setattr(farmd, "_ephemeral_sessions", lambda: [f"farm-run-hz-9{i}-s11-a1" for i in range(4)])
    (QUEUE_DIR / "runs" / "203.json").write_text(json.dumps(make_task(203, step_index=11)))
    (QUEUE_DIR / "runs" / "204.json").write_text(json.dumps(make_task(204, step_index=4)))
    res = client.post("/runs/status", json={"run_ids": ["203", "204"]})
    assert res.json() == {
        "states": {
            "203": {
                "state": "queued",
                "reason": "waiting for a free general agent slot (4/4 running long steps; the express slot takes short steps only)",
                "lane": "runs",
                "position": 0,
            },
            "204": {"state": "queued", "reason": "waiting for a free agent slot (4/5 in use)", "lane": "runs", "position": 1},
        }
    }


def test_runs_status_gives_each_queued_task_its_lane_and_position_in_dispatch_order(queue_dirs):
    """HZ-1079: position counts the same-lane tasks ahead, in the order the
    dispatcher claims them: oldest first in the PM lane, _by_stage in the runs
    lane (an implement outranks an earlier-queued plan step)."""
    now = time.time()
    pm = [QUEUE_DIR / "pm" / f"{run_id}.json" for run_id in (301, 302, 303)]
    for age, path in zip((30, 20, 10), pm):
        path.write_text(json.dumps(make_task(int(path.stem), step_index=9)))
        os.utime(path, (now - age, now - age))
    early_plan = QUEUE_DIR / "runs" / "311.json"
    late_implement = QUEUE_DIR / "runs" / "312.json"
    early_plan.write_text(json.dumps(make_task(311, step_index=4)))
    late_implement.write_text(json.dumps(make_task(312, step_index=11)))
    os.utime(early_plan, (now - 30, now - 30))
    os.utime(late_implement, (now - 10, now - 10))
    assert farmd.stage_for_index(11) > farmd.stage_for_index(4), "the fixture needs the later task to outrank"

    states = client.post("/runs/status", json={"run_ids": [303, 301, 302, 311, 312]}).json()["states"]
    assert {rid: (s["lane"], s["position"]) for rid, s in states.items()} == {
        "301": ("pm", 0),
        "302": ("pm", 1),
        "303": ("pm", 2),
        "312": ("runs", 0),
        "311": ("runs", 1),
    }


def test_runs_status_reports_running_for_a_claimed_task_not_in_either_queue(queue_dirs):
    # Claimed tasks live in runs/active/, which /runs/status never globs —
    # they fall through to "running" without needing to know about tmux.
    (QUEUE_DIR / "runs" / "active" / "203.json").write_text(json.dumps(make_task(203)))
    res = client.post("/runs/status", json={"run_ids": [203]})
    assert res.json() == {"states": {"203": {"state": "running"}}}


def test_runs_status_reports_running_for_an_unknown_run_id(queue_dirs):
    # Defaults to "running" (today's behavior) rather than inventing a new
    # value — this is the fail-soft shape the Node poller relies on.
    res = client.post("/runs/status", json={"run_ids": [999999]})
    assert res.json() == {"states": {"999999": {"state": "running"}}}


def test_runs_status_never_leaks_a_tmux_session_name(queue_dirs):
    (QUEUE_DIR / "pm" / "204.json").write_text(json.dumps(make_task(204, item_id="HZ-54", step_index=9)))
    (QUEUE_DIR / "runs" / "205.json").write_text(json.dumps(make_task(205, item_id="HZ-54", step_index=11)))
    res = client.post("/runs/status", json={"run_ids": [204, 205]})
    body = json.dumps(res.json())
    assert "farm-run-" not in body
    assert "farm-pm-" not in body


# ---- /internal/steps/result forwarding (HZ-29) ----
# farmd is a dumb relay here: it must forward the agent's reported artifacts
# to the Node server byte-for-byte, with no re-slicing of its own — any cap
# on artifact size belongs to the agent (write side) and the server
# (dispatch-time budget), not this hop.


def test_steps_result_forwards_a_large_artifact_verbatim(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["url"], captured["json"] = url, json
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    big = "z" * 50000
    res = client.post(
        "/internal/steps/result",
        json={"run_id": 55, "ok": True, "summary": "done", "artifacts": {"artifact_md": big}},
    )
    assert res.status_code == 200
    assert captured["json"]["artifacts"]["artifact_md"] == big


# ---- HZ-76: reason forwarding on failure ----
# The server only auto-retries a small, explicit set of failure reasons
# (never_picked_up/timeout/unreachable/turn_cap) — farmd's job here is just
# to relay whatever step_agent.py reported, not decide retryability itself.


def test_steps_result_forwards_a_reason_on_failure(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["url"], captured["json"] = url, json
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    res = client.post(
        "/internal/steps/result",
        json={"run_id": 56, "ok": False, "error": "ran out of turns", "reason": "turn_cap"},
    )
    assert res.status_code == 200
    assert captured["url"].endswith("/api/farm/steps/56/fail")
    assert captured["json"] == {"error": "ran out of turns", "reason": "turn_cap"}


def test_steps_result_forwards_a_usage_limit_with_its_reset_provider_and_model(monkeypatch):
    """HZ-422: the server needs all three to fall back or wait for the reset."""
    captured = {}

    class FakeResponse:
        status_code = 200

    monkeypatch.setattr(farmd.httpx, "post", lambda url, json=None, headers=None, timeout=None: captured.update(json=json) or FakeResponse())
    reason = farmd.reasons.REASON["USAGE_LIMITED"]
    body = {"error": "429 quota", "reason": reason, "reset_at": "2026-10-12T14:00:00Z", "provider": "muse", "model": "muse-spark-1.3"}
    res = client.post("/internal/steps/result", json={"run_id": 57, "ok": False, **body})
    assert res.status_code == 200
    assert captured["json"] == body


def test_steps_result_forwards_a_blocked_report_to_the_blocked_route(monkeypatch):
    """HZ-346: an implement run stopped by a rule goes to /blocked with its
    rule and needs — never /complete or /fail."""
    captured = {}

    class FakeResponse:
        status_code = 200

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["url"], captured["json"] = url, json
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    res = client.post(
        "/internal/steps/result",
        json={"run_id": 58, "ok": True, "blocked": {"rule": "guardrail 6", "needs": "a ledger-models release"}},
    )
    assert res.status_code == 200
    assert captured["url"].endswith("/api/farm/steps/58/blocked")
    assert captured["json"] == {"rule": "guardrail 6", "needs": "a ledger-models release"}


def test_steps_result_omits_reason_when_the_agent_did_not_report_one(monkeypatch):
    """A checks-failed (or any other unclassified) failure must not carry a
    reason field at all — that's what keeps the server pausing for a human
    instead of auto-retrying a real defect."""
    captured = {}

    class FakeResponse:
        status_code = 200

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["json"] = json
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    res = client.post(
        "/internal/steps/result",
        json={"run_id": 57, "ok": False, "error": "repo checks failed: eslint exited 1"},
    )
    assert res.status_code == 200
    assert "reason" not in captured["json"]


def test_steps_result_reports_a_rejected_fail_as_a_failure(monkeypatch, capsys):
    """HZ-184: a /fail the server rejects (e.g. 400, over the route's length
    limit) is a lost failure report — never answered as delivered."""

    class FakeResponse:
        status_code = 400
        text = '{"statusCode":400,"error":"Bad Request","message":"body/error must NOT have more than 2000 characters"}'

    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: FakeResponse())
    res = client.post("/internal/steps/result", json={"run_id": 58, "ok": False, "error": "x" * 5000})

    assert res.status_code == 502
    assert res.json()["forwarded"] == 400
    assert "REJECTED run 58 fail (400)" in capsys.readouterr().out


# ---- HZ-57: /started notify + claim-time launch gate ----
# The server's timeout used to start counting at dispatch, so time a step
# spent sitting in the farm's queue burned the same clock as its actual
# execution. The fix's farm-side half: tell the server the instant a task is
# actually claimed (flips its watchdog from queue-wait to execution), and
# refuse to launch a task the server has already given up on.


def test_notify_started_posts_to_the_server_and_returns_its_active_flag(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"active": False}

    def fake_post(url, headers=None, timeout=None):
        captured["url"], captured["headers"] = url, headers
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    assert farmd._notify_started(77) is False
    assert captured["url"] == f"{farmd.HORIZON_URL}/api/farm/steps/77/started"
    assert captured["headers"]["x-farm-secret"] == farmd.SHARED_SECRET


def test_notify_started_defaults_active_true_when_the_server_omits_the_flag(monkeypatch):
    class FakeResponse:
        status_code = 200

        def json(self):
            return {}

    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: FakeResponse())
    assert farmd._notify_started(78) is True


def test_notify_started_fails_open_when_the_server_is_unreachable(monkeypatch):
    """A network hiccup here must not strand a legitimate task in the queue
    forever — the server's own queue/execution timers are the real backstop,
    this call is only an optimization."""
    attempts = []
    monkeypatch.setattr(farmd.time, "sleep", lambda s: None)

    def raising_post(*a, **k):
        attempts.append(1)
        raise ConnectionError("farm can't reach horizon-server")

    monkeypatch.setattr(farmd.httpx, "post", raising_post)
    assert farmd._notify_started(79) is True
    assert len(attempts) == 2  # both retries used, matching /internal/steps/result's pattern


def test_notify_started_fails_open_on_a_non_2xx_reply(monkeypatch):
    class FakeResponse:
        status_code = 500

        def json(self):
            return {"active": False}  # must be ignored — status_code wasn't 200

    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: FakeResponse())
    assert farmd._notify_started(80) is True


# ---- HZ-458: the implement step's checks pause the server's step clock ----


def test_steps_checks_relays_the_phase_to_the_server_with_the_secret(monkeypatch):
    captured = []

    class FakeResponse:
        status_code = 200

    def fake_post(url, json=None, headers=None, timeout=None):
        captured.append((url, json, headers["x-farm-secret"]))
        return FakeResponse()

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    for phase in ("start", "end"):
        res = client.post("/internal/steps/checks", json={"run_id": 81, "phase": phase})
        assert res.status_code == 200 and res.json() == {"ok": True}
    url = f"{farmd.HORIZON_URL}/api/farm/steps/81/checks"
    assert captured == [(url, {"phase": "start"}, farmd.SHARED_SECRET), (url, {"phase": "end"}, farmd.SHARED_SECRET)]


def test_steps_checks_fails_open_when_the_server_is_unreachable_or_refuses(monkeypatch):
    """A lost notify leaves the server's step clock running — how a run was
    timed before HZ-458 — so the implement step must never fail on it."""
    attempts = []
    monkeypatch.setattr(farmd.time, "sleep", lambda s: None)

    def raising_post(*a, **k):
        attempts.append(1)
        raise ConnectionError("farm can't reach horizon-server")

    monkeypatch.setattr(farmd.httpx, "post", raising_post)
    res = client.post("/internal/steps/checks", json={"run_id": 82, "phase": "start"})
    assert res.status_code == 200 and res.json() == {"ok": True}
    assert len(attempts) == 2

    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: SimpleNamespace(status_code=500))
    assert client.post("/internal/steps/checks", json={"run_id": 82, "phase": "end"}).json() == {"ok": True}
    # Nothing to relay without a run id and a known phase.
    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: pytest.fail("nothing to relay"))
    assert client.post("/internal/steps/checks", json={"phase": "start"}).json() == {"ok": True}
    assert client.post("/internal/steps/checks", json={"run_id": 82, "phase": "pause"}).json() == {"ok": True}


def test_claim_and_launch_launches_when_the_run_is_still_active(tmp_path, monkeypatch):
    launched = []
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda name, *a, **k: launched.append(name))
    farmd.RUN_SESSIONS.pop("201", None)

    runs_dir = tmp_path / "runs"
    runs_dir.mkdir()
    task_path = _write_task(runs_dir / "201.json", 201, item_id="hz-20", step_index=4)

    name = farmd._claim_and_launch(task_path, runs_dir, tmp_path)
    assert name == "farm-run-hz-20-s4-a2"
    assert launched == [name]
    assert not task_path.exists()  # claimed: moved out of the plain queue dir
    assert (runs_dir / "active" / "201.json").exists()
    assert farmd.RUN_SESSIONS["201"] == name


def test_claim_and_launch_does_not_launch_a_run_the_server_already_gave_up_on(tmp_path, monkeypatch):
    launched = []
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: False)
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda name, *a, **k: launched.append(name))
    farmd.RUN_SESSIONS.pop("202", None)

    runs_dir = tmp_path / "runs"
    runs_dir.mkdir()
    task_path = _write_task(runs_dir / "202.json", 202, item_id="hz-20", step_index=4)

    name = farmd._claim_and_launch(task_path, runs_dir, tmp_path)
    assert name is None
    assert launched == []  # must not launch — the server already cancelled this run
    assert not task_path.exists()
    assert not (runs_dir / "active" / "202.json").exists()  # claimed copy dropped, not left behind
    assert "202" not in farmd.RUN_SESSIONS


def test_with_the_flag_off_the_web_agent_launches_and_the_concierge_does_not(monkeypatch):
    """HZ-1055: the web project agent runs whether or not WhatsApp is on; the
    concierge serves WhatsApp only, so it launches only with the flag on."""
    launched = []
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda name, *a, **k: launched.append(name))
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "My Proj"})
    assert farmd._maybe_launch_concierge() is False
    assert farmd._maybe_launch_agent() is True
    assert launched == ["farm-agent-_shared"]


def test_concierge_launches_when_the_flag_is_on(monkeypatch):
    launched = []
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda name, *a, **k: launched.append(name))
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", True)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "My Proj"})
    assert farmd._maybe_launch_concierge() is True
    assert launched == ["farm-concierge-_shared"]


def _one_watchdog_pass(monkeypatch):
    test_thread, real_sleep, slept = threading.current_thread(), time.sleep, []

    def one_pass_sleep(seconds):
        if threading.current_thread() is not test_thread:
            return real_sleep(seconds)
        if slept:
            raise _StopWatchdog
        slept.append(seconds)

    monkeypatch.setattr(farmd.time, "sleep", one_pass_sleep)
    with pytest.raises(_StopWatchdog):
        farmd._watchdog()
    return slept


def _watchdog_passes(monkeypatch, n, slept):
    """Runs `n` watchdog passes on this thread: stops on the n+1th sleep.
    `slept` gets one entry per pass started, so fakes can tell passes apart."""
    test_thread, real_sleep = threading.current_thread(), time.sleep

    def n_pass_sleep(seconds):
        if threading.current_thread() is not test_thread:
            return real_sleep(seconds)
        if len(slept) >= n:
            raise _StopWatchdog
        slept.append(seconds)

    monkeypatch.setattr(farmd.time, "sleep", n_pass_sleep)
    with pytest.raises(_StopWatchdog):
        farmd._watchdog()
    return slept


def _tmux_hangs_on_pass_one(monkeypatch, slept):
    """session_exists raises the tmux timeout while the first pass runs, then
    answers normally (HZ-1133: the 26 Dec `tmux has-session` stall)."""
    real_exists, failed = farmd.tmux_mgr.session_exists, []

    def session_exists(name):
        if len(slept) == 1:
            failed.append(name)
            raise subprocess.TimeoutExpired(["tmux", "has-session", "-t", name], 15)
        return real_exists(name)

    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", session_exists)
    return failed


def test_hz1133_a_tmux_stall_in_one_watchdog_pass_still_polls_jobs_and_the_next_pass_runs(running_farm, fake_tmux, monkeypatch):
    """Metric 1: the session check raises on pass one; that pass still polls
    jobs, nothing is revived because of the stall, and pass two runs."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    slept = []
    failed = _tmux_hangs_on_pass_one(monkeypatch, slept)
    polls = []
    monkeypatch.setattr(farmd, "_poll_jobs", lambda: polls.append(len(slept)))
    revives = []
    monkeypatch.setattr(farmd, "_maybe_launch_agent", lambda: revives.append(len(slept)))

    _watchdog_passes(monkeypatch, 2, slept)

    assert slept == [15, 15]  # the interval is unchanged and pass two ran
    assert failed == ["farm-agent-_shared"]
    assert polls == [1, 2]  # the stalled pass still polled jobs
    assert 1 not in revives  # a stall is never "session gone"
    assert revives == [2]  # pass two saw the session really missing and revived it


def test_hz1133_a_finished_job_is_forwarded_exactly_once_across_a_stalled_pass(running_farm, fake_tmux, monkeypatch, tmp_path):
    """Metric 2: a finished job is forwarded on the pass whose session check
    stalled, once, and its task file is released; the next pass sends nothing."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    fake_tmux.sessions.add("farm-agent-_shared")  # alive: pass two revives nothing
    farmd.JOB_SESSIONS.clear()
    farmd.launch_job(job_payload(9131, repo_dir=str(tmp_path)))
    _write_finished("HZ-13", ".")
    task_file = QUEUE_DIR / "jobs" / "active" / "9131.json"
    forwarded = []
    monkeypatch.setattr(farmd, "_forward_result", lambda body: forwarded.append(body) or 200)
    slept = []
    failed = _tmux_hangs_on_pass_one(monkeypatch, slept)

    try:
        _watchdog_passes(monkeypatch, 2, slept)
        released = not task_file.exists()
    finally:
        task_file.unlink(missing_ok=True)
        (QUEUE_DIR / "jobs" / "active" / "9131.env.json").unlink(missing_ok=True)
        (STATE_DIR / "jobs" / "HZ-13.json").unlink(missing_ok=True)
        farmd.JOB_SESSIONS.pop("9131", None)
        fake_tmux.sessions.discard("farm-job-hz-13")

    assert slept == [15, 15]
    assert "farm-agent-_shared" in failed
    assert [body["run_id"] for body in forwarded] == [9131]
    assert forwarded[0]["ok"] is True
    assert released  # delivered: the task file is released


def _new_sessions(fake_tmux):
    return [call[call.index("-s") + 1] for call in fake_tmux.calls if call[0] == "new-session"]


def test_hz1053_whatsapp_off_farmd_launches_and_watchdog_revives_the_agent(running_farm, fake_tmux, monkeypatch):
    """HZ-1055: the agent is farm-agent-_shared; no concierge with WhatsApp off."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)

    assert farmd._maybe_launch_agent() is True
    assert "farm-agent-_shared" in fake_tmux.sessions
    fake_tmux.calls.clear()

    tmux_mgr.kill_session("farm-agent-_shared")
    assert "farm-agent-_shared" not in fake_tmux.sessions

    slept = _one_watchdog_pass(monkeypatch)

    assert slept == [15]  # one watchdog cycle
    assert _new_sessions(fake_tmux) == ["farm-agent-_shared"]
    assert "farm-agent-_shared" in fake_tmux.sessions


def test_hz1053_with_the_agent_disabled_farmd_never_launches_or_revives_it(running_farm, fake_tmux, monkeypatch):
    """Test harnesses set FARM_AGENT_DISABLED: the session name is not scoped
    by FARM_HOME, so a test farmd must never create farm-concierge-*."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", True)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", True)

    assert farmd._maybe_launch_concierge() is False
    assert farmd._maybe_launch_agent() is False
    _one_watchdog_pass(monkeypatch)

    assert not [n for n in _new_sessions(fake_tmux) if n.startswith(("farm-concierge-", "farm-agent-"))]
    assert not [n for n in fake_tmux.sessions if n.startswith(("farm-concierge-", "farm-agent-"))]


# ---- HZ-1055: the web project agent at boot ----


def test_hz1055_whatsapp_off_boot_launches_the_agent_and_a_turn_is_accepted(running_farm, fake_tmux, monkeypatch):
    """Metric 1: with FARM_WA_ENABLED off, /farm/start's boot launches
    farm-agent-_shared (holding its own credential, never WA_APPROVAL_SECRET)
    and the Agent screen's message is queued, not refused 503."""
    from farm import project_agent_inbox

    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    monkeypatch.setattr(farmd, "_persist_state", lambda: None)

    farmd._start_async({"id": 1, "name": "FinTekkers"}, [], None)

    launched = {call[call.index("-s") + 1]: call[-1] for call in fake_tmux.calls if call[0] == "new-session"}
    assert list(launched) == ["farm-agent-_shared"]
    line = launched["farm-agent-_shared"]
    assert line.endswith("-m farm.project_agent")
    assert "-u WA_APPROVAL_SECRET" in line and "-u FARM_SHARED_SECRET" in line
    assert f"FARM_AGENT_SECRET={farmd.farm_config.FARM_AGENT_SECRET}" in line
    assert farmd.state["status"] == "running"

    res = TestClient(farmd.app).post("/agent/projects/1/messages", json={"text": "What is left?"}, headers={"x-farm-secret": farmd.SHARED_SECRET})
    try:
        assert res.status_code == 202, res.text
        assert res.json()["status"] == "pending"
    finally:
        for path in project_agent_inbox.INBOX_DIR.glob("1/t_*.json"):
            path.unlink()


def test_hz1055_with_the_agent_disabled_boot_never_kills_the_concierge(running_farm, fake_tmux, monkeypatch):
    """Guardrail 4: a test farmd (FARM_AGENT_DISABLED) with WhatsApp off must
    not kill farm-concierge-_shared — the name is shared by the host's tmux,
    so it could be the live WhatsApp concierge."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", True)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    monkeypatch.setattr(farmd, "_session_in_this_farm", lambda name: True)
    fake_tmux.sessions.add("farm-concierge-_shared")

    farmd._launch_project_agents()

    assert "farm-concierge-_shared" in fake_tmux.sessions
    assert not [c for c in fake_tmux.calls if c[0] in ("kill-session", "new-session")]


def test_hz1055_whatsapp_off_boot_retires_only_this_farms_leftover_concierge(running_farm, fake_tmux, monkeypatch):
    """Positive control: an HZ-1053 concierge this farm left draining the inbox
    is killed at boot with WhatsApp off; another FARM_HOME's is left alone."""
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    for ours, survives in ((False, True), (True, False)):
        fake_tmux.reset()
        fake_tmux.sessions.add("farm-concierge-_shared")
        monkeypatch.setattr(farmd, "_session_in_this_farm", lambda name, ours=ours: ours)

        farmd._launch_project_agents()

        assert ("farm-concierge-_shared" in fake_tmux.sessions) is survives
        assert "farm-agent-_shared" in fake_tmux.sessions


# ---- HZ-5 cost guardrail ----


def test_farm_start_refuses_with_api_key_set(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    res = client.post("/farm/start", json={"project": {"id": 1, "name": "P"}, "repos": []})
    assert res.status_code == 500
    assert "ANTHROPIC_API_KEY" in res.json()["error"]


@pytest.fixture
def private_tmux_env():
    """The env for a subprocess that imports farmd: FakeTmux does not reach a
    child process, and farmd's boot kills legacy farm-pm-* sessions (HZ-212),
    so the child gets its own throwaway tmux socket — never the host's."""
    socket_dir = tempfile.mkdtemp(prefix="hz-tmux-", dir=tempfile.gettempdir())
    env = {k: v for k, v in os.environ.items() if k != "TMUX"}
    env["TMUX_TMPDIR"] = socket_dir
    try:
        yield env
    finally:
        # HZ-714: a booted farmd's ensure_server() leaves that throwaway server
        # running (exit-empty off); stop it by its own socket path.
        private_socket = Path(socket_dir) / f"tmux-{os.getuid()}" / "default"
        if private_socket.exists():
            subprocess.run(["tmux", "-S", str(private_socket), "kill-server"], capture_output=True, timeout=15)
        shutil.rmtree(socket_dir, ignore_errors=True)


def test_farmd_refuses_to_boot_with_api_key_set(private_tmux_env):
    """Module init runs the guardrail, so the adopt path (which never goes
    through /farm/start) can't bring up a farm on API billing either."""
    env = {**private_tmux_env, "ANTHROPIC_API_KEY": "sk-ant-test"}
    proc = subprocess.run(
        [sys.executable, "-c", "import farm.farmd"],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO_ROOT),
        timeout=60,
    )
    assert proc.returncode != 0
    assert "ANTHROPIC_API_KEY" in proc.stderr


# ---- /runs/{run_id}/log (HZ-5 live activity tail) ----


def _seed_run_log(run_id, text, item_id="hz-5", step_index=11, attempt=1):
    task = make_task(run_id, item_id=item_id, step_index=step_index, attempt=attempt)
    name = farmd._run_session_name(task)
    farmd.RUN_SESSIONS[str(run_id)] = name
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    (LOGS_DIR / f"{name}.log").write_text(text)
    return name


def test_run_log_pages_by_offset(monkeypatch):
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: True)
    _seed_run_log(101, "hello\nworld\n")

    res = client.get("/runs/101/log")
    assert res.status_code == 200
    body = res.json()
    assert body == {"content": "hello\nworld\n", "next_offset": 12, "active": True}

    res = client.get("/runs/101/log", params={"offset": body["next_offset"]})
    assert res.json() == {"content": "", "next_offset": 12, "active": True}


def test_run_log_offset_past_eof_returns_empty_with_unchanged_offset(monkeypatch):
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    _seed_run_log(102, "short")
    res = client.get("/runs/102/log", params={"offset": 9999})
    assert res.json() == {"content": "", "next_offset": 9999, "active": False}


def test_run_log_caps_each_read_at_64k(monkeypatch):
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: True)
    _seed_run_log(103, "x" * (70 * 1024))
    res = client.get("/runs/103/log")
    body = res.json()
    assert len(body["content"]) == 64 * 1024
    assert body["next_offset"] == 64 * 1024
    # The remainder arrives on the next page.
    res = client.get("/runs/103/log", params={"offset": body["next_offset"]})
    assert len(res.json()["content"]) == 6 * 1024


def test_run_log_active_flips_false_when_the_session_dies(monkeypatch):
    _seed_run_log(104, "output\n")
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    res = client.get("/runs/104/log")
    assert res.json()["active"] is False


def test_run_log_resolves_a_claimed_task_file_after_restart(monkeypatch):
    """A farmd restart empties RUN_SESSIONS; the active task file rescan
    must still resolve the run (same seam _adopt_existing uses)."""
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: True)
    task = make_task(105, item_id="hz-5", step_index=11, attempt=1)
    name = farmd._run_session_name(task)
    active = QUEUE_DIR / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    (active / "105.json").write_text(json.dumps(task))
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    (LOGS_DIR / f"{name}.log").write_text("resumed\n")
    farmd.RUN_SESSIONS.pop("105", None)

    res = client.get("/runs/105/log")
    assert res.status_code == 200
    assert res.json()["content"] == "resumed\n"
    (active / "105.json").unlink()


def test_run_log_unknown_run_is_404():
    """Covers PM-queue runs too (steps 0/1/2/9 share the PM session's log and
    never enter RUN_SESSIONS): the endpoint 404s and the UI panel stays away."""
    (QUEUE_DIR / "pm").mkdir(parents=True, exist_ok=True)
    (QUEUE_DIR / "pm" / "106.json").write_text(json.dumps(make_task(106, step_index=1)))
    res = client.get("/runs/106/log")
    assert res.status_code == 404
    assert res.json() == {"error": "unknown run"}


def test_run_log_404s_after_the_run_leaves_run_sessions():
    _seed_run_log(107, "gone\n")
    farmd.RUN_SESSIONS.pop("107")
    res = client.get("/runs/107/log")
    assert res.status_code == 404


def test_cancel_of_active_run_removes_task_and_reports_kill_state():
    active = QUEUE_DIR / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    task_path = active / "42.json"
    task_path.write_text(json.dumps(make_task(42)))

    res = client.post("/steps/cancel", json={"run_id": 42})
    assert res.status_code == 200
    body = res.json()
    assert body["removed"] is True
    assert not task_path.exists()
    # No such tmux session exists in tests; the endpoint reports killed=None
    # rather than failing — the kill is best-effort by design.
    assert body["killed"] is None


# ---- HZ-50: concurrency cap + per-item workspace-mutating mutex ----
# workspace_path(repo) used to be shared by every item in a repo, so ANY
# second implement (11) session was blocked globally — the only thing
# stopping two runs from fighting over one working tree. Per-item git
# worktrees (workspaces.py) remove that shared tree, so the dispatcher only
# needs to serialize step 11/12 runs against the SAME item; different items
# must be free to run fully concurrently, which is the entire point of
# raising FARM_MAX_EPHEMERAL.


def _write_task(path, run_id, item_id, step_index):
    path.write_text(json.dumps(make_task(run_id, item_id=item_id, step_index=step_index)))
    return path


def test_max_ephemeral_default_is_four(monkeypatch):
    """The cap-raise itself (farmd.py:54): 2 -> 4, still env-overridable.

    The delenv is belt as well as braces for HZ-144. This exact assertion is
    what failed on every implement run on 30 Sept 2026 when
    FARM_MAX_EPHEMERAL=6 leaked from /etc/horizon/farm.env into the checked
    repo's pytest. The real fix is the two scrub seams
    (farm/tests/test_check_env_scrub.py); this line additionally protects a
    developer who has exported the variable in their own shell. MAX_EPHEMERAL
    is import-bound, so re-reading it here (rather than reloading farmd, which
    would rebind the module this suite's TestClient is holding) is what keeps
    the two facts — the default, and where it comes from — in one place.
    """
    monkeypatch.delenv("FARM_MAX_EPHEMERAL", raising=False)
    assert farmd.MAX_EPHEMERAL == 4
    assert int(os.environ.get("FARM_MAX_EPHEMERAL", "4")) == 4


def test_max_ephemeral_stays_env_overridable(monkeypatch, private_tmux_env):
    """Guardrail: the target must remain a variable, not a hardcoded
    constant — a smaller host must be able to lower it without a code
    change."""
    env = {**private_tmux_env, "FARM_MAX_EPHEMERAL": "1"}
    proc = subprocess.run(
        [sys.executable, "-c", "from farm import farmd; print(farmd.MAX_EPHEMERAL)"],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO_ROOT),
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    # The last line: farmd's boot may first list legacy PM files (HZ-212).
    assert proc.stdout.strip().splitlines()[-1] == "1"


def _import_farmd_caps(env: dict) -> tuple[dict, str]:
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import json; from farm import farmd; "
            "print(json.dumps([farmd.PM_LANE_CAP, farmd.MAX_EPHEMERAL, farmd.FARM_EXPRESS_SLOTS]))",
        ],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO_ROOT),
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    # The last line: farmd's boot may first list legacy PM files (HZ-212).
    pm, ephemeral, express = json.loads(proc.stdout.strip().splitlines()[-1])
    return {"pm": pm, "ephemeral": ephemeral, "express": express}, proc.stderr


def test_pm_lane_cap_is_import_safe_and_leaves_the_other_caps_alone(private_tmux_env, tmp_path):
    """HZ-1049 guardrail 3: a bad FARM_PM_LANE_CAP never stops farmd from
    importing (it warns once and runs 1), and setting it changes neither
    FARM_MAX_EPHEMERAL nor FARM_EXPRESS_SLOTS. FARM_HOME is a throwaway, never
    the real farm's."""
    base = {k: v for k, v in private_tmux_env.items() if k != "FARM_PM_LANE_CAP"}
    base["FARM_HOME"] = str(tmp_path / "farm-home")
    unset, unset_err = _import_farmd_caps(base)
    bad, bad_err = _import_farmd_caps({**base, "FARM_PM_LANE_CAP": "abc"})
    three, three_err = _import_farmd_caps({**base, "FARM_PM_LANE_CAP": "3"})

    assert unset["pm"] == 1 and "FARM_PM_LANE_CAP" not in unset_err
    assert bad == unset
    assert [line for line in bad_err.splitlines() if "FARM_PM_LANE_CAP" in line] == [
        "farmd: FARM_PM_LANE_CAP='abc' is not a positive integer; using 1"
    ]
    assert three == {**unset, "pm": 3} and "FARM_PM_LANE_CAP" not in three_err


def test_item_worktree_busy_matches_only_s11_and_s12_sessions_for_that_item():
    sessions = ["farm-run-hz-3-s11-a1", "farm-run-hz-9-s4-a1", "farm-run-hz-3-s12-a2"]
    assert farmd._item_worktree_busy("hz-3", sessions) is True
    assert farmd._item_worktree_busy("hz-9", sessions) is False  # s4 isn't workspace-mutating
    assert farmd._item_worktree_busy("hz-1", sessions) is False  # no sessions for this item at all


def test_select_dispatchable_respects_the_free_slot_count(tmp_path):
    paths = [_write_task(tmp_path / f"{i}.json", i, item_id=f"hz-{i}", step_index=4) for i in range(3)]
    selected = farmd._select_dispatchable(paths, sessions=[], slots=2)
    assert selected == paths[:2]


def test_the_dispatcher_launches_up_to_the_configured_cap_and_no_further(tmp_path, monkeypatch):
    """HZ-144 metric 1, automated half: at a cap of 6, six queued steps on
    six different items launch on one tick and the seventh stays queued.

    A runner cannot start six real agents on this 2-vCPU host, so the
    cap-honouring logic is proven here and the "6 simultaneous farm-run-*
    sessions" observation is a committed `tmux list-sessions` capture in
    docs/hz-144-check-concurrency-measurement.md. Neither alone is enough.
    """
    monkeypatch.setattr(farmd, "MAX_EPHEMERAL", 6)
    paths = [_write_task(tmp_path / f"{i}.json", i, item_id=f"hz-{i}", step_index=10) for i in range(7)]

    # Nothing ephemeral in flight, so the dispatcher's own arithmetic
    # (MAX_EPHEMERAL - live farm-run-* sessions) gives every slot away.
    selected = farmd._select_dispatchable(paths, sessions=[], slots=farmd.MAX_EPHEMERAL)

    assert selected == paths[:6]
    assert paths[6] not in selected

    # ...and with five already in flight, exactly one more goes out.
    in_flight = [f"farm-run-hz-9{i}-s10-a1" for i in range(5)]
    slots = farmd.MAX_EPHEMERAL - len(in_flight)
    assert farmd._select_dispatchable(paths, sessions=in_flight, slots=slots) == paths[:1]


def test_select_dispatchable_serializes_step11_and_step12_for_the_same_item(tmp_path):
    a = _write_task(tmp_path / "a.json", 1, item_id="hz-3", step_index=11)
    b = _write_task(tmp_path / "b.json", 2, item_id="hz-3", step_index=12)

    selected = farmd._select_dispatchable([a, b], sessions=[], slots=4)

    # Only the first is launched this tick — the second would prepare_branch
    # against the SAME item's worktree while the first is still using it.
    assert selected == [a]


def test_select_dispatchable_runs_different_items_step11_fully_concurrently(tmp_path):
    """This is the raised-concurrency case the old global s11-vs-s11 lock
    would have blocked: two different items' implement steps, same repo,
    same tick — both must be dispatchable since HZ-50 gives them separate
    worktrees."""
    a = _write_task(tmp_path / "a.json", 1, item_id="hz-3", step_index=11)
    b = _write_task(tmp_path / "b.json", 2, item_id="hz-9", step_index=11)

    selected = farmd._select_dispatchable([a, b], sessions=[], slots=4)

    assert selected == [a, b]


def test_select_dispatchable_treats_an_existing_live_session_as_busy(tmp_path):
    task = _write_task(tmp_path / "a.json", 1, item_id="hz-3", step_index=12)
    live_sessions = ["farm-run-hz-3-s11-a1"]  # e.g. this item's implement step is mid-run

    selected = farmd._select_dispatchable([task], sessions=live_sessions, slots=4)

    assert selected == []


def test_select_dispatchable_backfills_past_a_busy_item_within_the_slot_budget(tmp_path):
    """Item hz-3 is mid-run and gets deferred; a later-queued task for a
    different item still fills the free slot instead of the tick going idle."""
    busy = _write_task(tmp_path / "busy.json", 1, item_id="hz-3", step_index=12)
    free = _write_task(tmp_path / "free.json", 2, item_id="hz-9", step_index=11)
    live_sessions = ["farm-run-hz-3-s11-a1"]

    selected = farmd._select_dispatchable([busy, free], sessions=live_sessions, slots=1)

    assert selected == [free]


def test_a_crashed_sessions_slot_is_freed_by_recounting_live_tmux_sessions(monkeypatch):
    """The cap is enforced by counting live farm-run-* tmux sessions
    (_ephemeral_sessions -> tmux_mgr.list_farm_sessions), never an in-memory
    counter — so a session that dies without reporting still frees its slot
    on the very next dispatcher tick."""
    live = ["farm-run-hz-3-s11-a1", "farm-run-hz-9-s11-a1"]
    monkeypatch.setattr(farmd.tmux_mgr, "list_farm_sessions", lambda: live)
    assert farmd.MAX_EPHEMERAL - len(farmd._ephemeral_sessions()) == farmd.MAX_EPHEMERAL - 2

    live.pop()  # simulate one session crashing out from under farmd
    assert farmd.MAX_EPHEMERAL - len(farmd._ephemeral_sessions()) == farmd.MAX_EPHEMERAL - 1


# ---- HZ-477: one express slot for short steps, and later-stage steps first ----
# Every case drives _dispatch_runs_lane itself, with _ephemeral_sessions and
# _claim_and_launch patched, so the wiring (_queued -> _by_stage ->
# _select_dispatchable with _runs_lane_slots' caps) is what is proven.


def _queue_runs(runs_dir, specs):
    """Writes one queued task per (item_id, step_index), oldest first: each
    file's mtime is a second later than the one before."""
    paths = []
    for n, (item_id, step_index) in enumerate(specs):
        path = _write_task(runs_dir / f"{500 + n}.json", 500 + n, item_id=item_id, step_index=step_index)
        os.utime(path, (1_000_000 + n, 1_000_000 + n))
        paths.append(path)
    return paths


@pytest.fixture
def runs_lane(tmp_path, monkeypatch):
    """A live session list the dispatcher reads, and the task files it
    launches, in order. A launch adds its session, as tmux would."""
    monkeypatch.setattr(farmd, "MAX_EPHEMERAL", 4)
    monkeypatch.setattr(farmd, "FARM_EXPRESS_SLOTS", 1)
    # HZ-1078: the dispatcher reads the check queue's waiting markers, so they
    # come from a throwaway FARM_HOME and the default slot limit.
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv("FARM_MAX_CONCURRENT_CHECKS", raising=False)
    lane = SimpleNamespace(sessions=[], launched=[], runs_dir=tmp_path / "runs")
    lane.runs_dir.mkdir()
    monkeypatch.setattr(farmd, "_ephemeral_sessions", lambda: list(lane.sessions))

    def launch(task_path, runs_dir, repo_root):
        lane.launched.append(task_path)
        task = json.loads(task_path.read_text())
        if isinstance(task["step"].get("index"), int):
            lane.sessions.append(farmd._run_session_name(task))
        task_path.unlink()

    monkeypatch.setattr(farmd, "_claim_and_launch", launch)
    lane.tick = lambda: farmd._dispatch_runs_lane(lane.runs_dir, REPO_ROOT)
    return lane


def _implements(n, prefix="hz-9"):
    return [f"farm-run-{prefix}{i}-s11-a1" for i in range(n)]


def test_dispatch_runs_lane_uses_express_for_a_short_step_only(runs_lane):
    """Metric 1: four implements fill the general slots; the queued step 4
    starts at once in the express slot, the queued implement waits."""
    runs_lane.sessions = _implements(4)
    implement, plan_options = _queue_runs(runs_lane.runs_dir, [("hz-1", 11), ("hz-2", 4)])

    runs_lane.tick()

    assert runs_lane.launched == [plan_options]
    assert implement.exists()


def test_runs_lane_starts_furthest_stage_first(runs_lane):
    """Metric 2: 14 queued first and 4 last, with 11 queued before 12 so
    oldest-first order alone would get it wrong; one general slot frees per
    tick, and they start 14, 12, 11, 4. A short step keeps express busy, or
    12 and 4 would both start at once there."""
    original_longs = _implements(4)
    runs_lane.sessions = [*original_longs, "farm-run-hz-80-s6-a1"]
    _queue_runs(runs_lane.runs_dir, [("hz-1", 14), ("hz-3", 11), ("hz-2", 12), ("hz-4", 4)])

    runs_lane.tick()
    assert runs_lane.launched == []  # 4 long + 1 short: every slot busy
    for freed in original_longs:
        runs_lane.sessions.remove(freed)
        runs_lane.tick()

    assert [farmd._session_step_index(s) for s in runs_lane.sessions[-4:]] == [14, 12, 11, 4]


# ---- HZ-1064: a sub-step run (design round, golden cases) uses the runs lane ----

DESIGN_SUBSTEP = {"id": "design-1", "label": "Design the screens", "output": "design", "persona": "designer"}


def _round(run_id, item_id="hz-7", step_index=1, attempt=1):
    return {**make_task(run_id, item_id=item_id, step_index=step_index, attempt=attempt), "substep": dict(DESIGN_SUBSTEP)}


def test_lane_for_task_sends_a_pm_steps_substep_run_to_the_runs_lane():
    """Metric 1: the same step index goes to "pm" without a sub-step and to
    "runs" with one."""
    view = farmd.steps.FARM_VIEWS["change"]
    assert farmd.lane_for_task(view, make_task(1, step_index=1)) == "pm"
    assert farmd.lane_for_task(view, _round(1, step_index=1)) == "runs"


def test_lane_for_task_keeps_a_job_steps_lane_with_a_substep():
    """Guardrail 1: only a PM-lane step's sub-step run moves; a job step
    stays a job whatever it carries."""
    view = farmd.steps.FARM_VIEWS["task"]
    job_index = next(row["index"] for row in view if row["runsIn"] == "job")
    assert farmd.lane_for_task(view, make_task(1, step_index=job_index)) == "job"
    assert farmd.lane_for_task(view, _round(1, step_index=job_index)) == "job"


def test_steps_run_queues_a_substep_run_in_the_runs_lane(running_farm):
    """Metric 1, through the route: a round lands in queue/runs, never
    queue/pm; the same body without a sub-step still lands in queue/pm."""
    try:
        assert client.post("/steps/run", json=_round(10641)).status_code == 200
        assert (QUEUE_DIR / "runs" / "10641.json").exists()
        assert not (QUEUE_DIR / "pm" / "10641.json").exists()

        assert client.post("/steps/run", json=make_task(10642, item_id="hz-7", step_index=1)).status_code == 200
        assert (QUEUE_DIR / "pm" / "10642.json").exists()
        assert not (QUEUE_DIR / "runs" / "10642.json").exists()
    finally:
        (QUEUE_DIR / "runs" / "10641.json").unlink(missing_ok=True)


def test_a_queued_round_never_falls_back_to_a_free_pm_slot(runs_lane, monkeypatch):
    """Metric 3: every runs slot is busy and the PM slot is free; the round
    stays queued in the runs lane, and no PM dispatch starts it."""
    runs_lane.sessions = [*_implements(4), "farm-run-hz-80-s6-a1"]
    pm_dir = runs_lane.runs_dir.parent / "pm"
    pm_dir.mkdir()
    monkeypatch.setattr(farmd, "QUEUE_DIR", runs_lane.runs_dir.parent)
    queued = runs_lane.runs_dir / "700.json"
    queued.write_text(json.dumps(_round(700)))
    assert farmd._lane_busy(runs_lane.sessions)["pm"] == 0

    farmd._dispatch_pm_lane(runs_lane.runs_dir, REPO_ROOT)
    runs_lane.tick()

    assert runs_lane.launched == []
    assert queued.exists()
    assert list(pm_dir.glob("*.json")) == []
    assert not [s for s in runs_lane.sessions if s.endswith(farmd.SUBSTEP_SESSION_SUFFIX)]


def test_two_rounds_of_one_item_start_one_at_a_time(runs_lane):
    """Guardrail 1: two rounds for hz-7, attempt 1, share a session name, so
    one tick launches only one; the other waits for it to end."""
    first, second = runs_lane.runs_dir / "701.json", runs_lane.runs_dir / "702.json"
    first.write_text(json.dumps(_round(701)))
    os.utime(first, (1_000_000, 1_000_000))
    second.write_text(json.dumps(_round(702)))
    os.utime(second, (1_000_001, 1_000_001))

    runs_lane.tick()

    assert runs_lane.launched == [first]
    assert runs_lane.sessions == ["farm-run-hz-7-s1-a1-round"]
    assert second.exists()

    runs_lane.sessions.clear()
    runs_lane.tick()
    assert runs_lane.launched == [first, second]


def test_adopt_existing_readopts_a_live_round(queue_dirs, fake_tmux, tmp_path, monkeypatch):
    """Guardrail 1: a farmd restart re-adopts a live round under its -round
    name, so /steps/cancel can still stop it."""
    active = QUEUE_DIR / "runs" / "active"
    (active / "703.json").write_text(json.dumps(_round(703)))
    fake_tmux.sessions.add("farm-run-hz-7-s1-a1-round")
    state_file = tmp_path / "farmd-state.json"
    state_file.write_text(json.dumps({"project": {"id": 1, "name": "FinTekkers"}, "repos": []}))
    monkeypatch.setattr(farmd, "STATE_FILE", state_file)
    monkeypatch.setattr(farmd, "state", dict(farmd.state))
    monkeypatch.setattr(farmd, "RUN_SESSIONS", {})

    farmd._adopt_existing()

    assert farmd.RUN_SESSIONS == {"703": "farm-run-hz-7-s1-a1-round"}


def test_equal_stages_start_oldest_first(runs_lane):
    """Metric 2: a tie on stage goes to the oldest file by mtime, not by name."""
    runs_lane.sessions = _implements(3) + ["farm-run-hz-80-s6-a1"]
    newer = _write_task(runs_lane.runs_dir / "100.json", 100, item_id="hz-1", step_index=11)
    older = _write_task(runs_lane.runs_dir / "200.json", 200, item_id="hz-2", step_index=11)
    os.utime(newer, (2_000_000, 2_000_000))
    os.utime(older, (1_000_000, 1_000_000))

    runs_lane.tick()

    assert runs_lane.launched == [older]


def test_one_tick_from_empty_starts_four_long_and_one_short(runs_lane, monkeypatch):
    """Metric 3: from an empty farm, one tick starts at most 4 long + 1
    short. The long steps past the general cap are skipped, not stopped at,
    so the short step queued behind them still starts. HZ-1078: with 4 check
    slots and none waited on, the check gate leaves the lane caps to decide."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "4")
    _queue_runs(runs_lane.runs_dir, [(f"hz-{i}", 11) for i in range(6)] + [("hz-20", 6), ("hz-21", 6)])

    runs_lane.tick()

    started = [farmd._session_step_index(s) for s in runs_lane.sessions]
    assert sorted(started) == [6, 11, 11, 11, 11]
    assert len(list(runs_lane.runs_dir.glob("*.json"))) == 3


def test_slot_caps_total_five_long_four_and_zero_express_restores_today(runs_lane, monkeypatch):
    """Metric 3: the caps are 4 general + 1 express; FARM_EXPRESS_SLOTS=0
    gives back today's MAX_EPHEMERAL - runs, and a short step then waits."""
    assert farmd._runs_lane_slots([]) == (5, 4)
    assert farmd._runs_lane_slots(_implements(4)) == (1, 0)
    assert farmd._runs_lane_slots(_implements(4) + ["farm-run-hz-80-s6-a1"]) == (0, 0)
    # A PM-lane session holds neither the general nor the express slot.
    assert farmd._runs_lane_slots(["farm-run-hz-1-s9-a1"]) == (5, 4)

    monkeypatch.setattr(farmd, "FARM_EXPRESS_SLOTS", 0)
    for sessions in ([], _implements(2), _implements(3) + ["farm-run-hz-80-s6-a1"], _implements(4)):
        slots, _long_slots = farmd._runs_lane_slots(sessions)
        assert slots == farmd.MAX_EPHEMERAL - farmd._lane_busy(sessions)["runs"]

    runs_lane.sessions = _implements(4)
    _queue_runs(runs_lane.runs_dir, [("hz-1", 4)])
    runs_lane.tick()
    assert runs_lane.launched == []


def test_over_cap_sessions_are_left_running_and_nothing_starts(runs_lane, monkeypatch):
    """Guardrail: never pre-empt. Five runs live after a rollback to
    FARM_EXPRESS_SLOTS=0: nothing is killed, and nothing new starts."""
    monkeypatch.setattr(farmd, "FARM_EXPRESS_SLOTS", 0)

    def no_kill(*args, **kwargs):
        raise AssertionError("the dispatcher must never stop a running step")

    monkeypatch.setattr(tmux_mgr, "kill_session", no_kill)
    monkeypatch.setattr(tmux_mgr, "kill_all_farm_sessions", no_kill)
    live = _implements(4) + ["farm-run-hz-80-s6-a1"]
    runs_lane.sessions = list(live)
    _queue_runs(runs_lane.runs_dir, [("hz-1", 4)])

    runs_lane.tick()

    assert runs_lane.launched == []
    assert runs_lane.sessions == live


def test_dispatch_ranks_by_stage_within_kind_not_raw_index(runs_lane):
    """Guardrail: a Task's Verify & report (index 25, stage 9) queued first
    loses to a change implement (index 11, stage 11). Ranking on the raw
    index would start 25."""
    runs_lane.sessions = _implements(3) + ["farm-run-hz-80-s6-a1"]
    task_verify, change_implement = _queue_runs(runs_lane.runs_dir, [("hz-1", 25), ("hz-2", 11)])

    runs_lane.tick()

    assert runs_lane.launched == [change_implement]
    assert task_verify.exists()


def test_express_never_runs_a_long_step_even_with_no_short_queued(runs_lane):
    """Guardrail: the express slot is free, but only long steps are queued."""
    runs_lane.sessions = _implements(4)
    _queue_runs(runs_lane.runs_dir, [("hz-1", 11), ("hz-2", 14), ("hz-3", 21)])

    runs_lane.tick()

    assert runs_lane.launched == []


def test_a_task_without_a_known_index_ranks_last_counts_long_and_still_runs(runs_lane):
    """Guardrail: a task the step table cannot place (an unknown index, or
    no index at all) ranks behind every known step, needs a general slot,
    and still runs. So does a live session whose name has no index."""
    no_index = runs_lane.runs_dir / "600.json"
    no_index.write_text(json.dumps({**make_task(600, item_id="hz-1"), "step": {"label": "x"}}))
    os.utime(no_index, (1, 1))
    unknown, plan_options = _queue_runs(runs_lane.runs_dir, [("hz-2", 99), ("hz-3", 4)])

    runs_lane.sessions = _implements(4)
    runs_lane.tick()
    assert runs_lane.launched == [plan_options]  # only the short step took express

    assert farmd._runs_lane_slots(["farm-run-oddname"]) == (4, 3)

    runs_lane.sessions = []
    runs_lane.tick()
    assert runs_lane.launched == [plan_options, no_index, unknown]  # equal stages: oldest first


# ---- HZ-101: reconcile claimed runs against live tmux sessions ----
# farmd is the side that holds the truth about whether an agent is alive; it
# must report a dead claimed run itself (POST /steps/{run_id}/fail) instead
# of waiting for the server's execution timer (up to STEP_TIMEOUT_S) to
# expire. Proof of death is the absence of a session, nothing weaker — a live
# session must never be touched, reported, or have its task file removed.


class _FakeFailResponse:
    def __init__(self, status_code=200):
        self.status_code = status_code


def _write_claimed_task(run_id, claimed_at, item_id="hz-3", step_index=11, attempt=1):
    active = QUEUE_DIR / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    task = make_task(run_id, item_id=item_id, step_index=step_index, attempt=attempt)
    task["claimed_at"] = claimed_at
    path = active / f"{run_id}.json"
    path.write_text(json.dumps(task))
    return path


def _old_enough(seconds_past_grace=1):
    return farmd.time.time() - farmd.farm_config.RECONCILE_GRACE_S - seconds_past_grace


def test_reconcile_reports_and_removes_a_dead_claimed_run(queue_dirs, monkeypatch):
    task_path = _write_claimed_task(301, claimed_at=_old_enough())
    farmd.RUN_SESSIONS["301"] = "farm-run-hz-3-s11-a1"
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    captured = {}

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["url"], captured["json"], captured["headers"] = url, json, headers
        return _FakeFailResponse(200)

    monkeypatch.setattr(farmd.httpx, "post", fake_post)

    farmd._reconcile_claimed_runs()

    assert not task_path.exists()
    assert "301" not in farmd.RUN_SESSIONS
    assert captured["url"] == f"{farmd.HORIZON_URL}/api/farm/steps/301/fail"
    assert captured["headers"]["x-farm-secret"] == farmd.SHARED_SECRET
    assert captured["json"]["reason"] == "unreachable"  # already in AUTO_RETRY_REASONS
    assert "301" in captured["json"]["error"]


def test_reconcile_never_touches_or_reports_a_run_whose_session_is_alive(queue_dirs, monkeypatch):
    task_path = _write_claimed_task(302, claimed_at=_old_enough())
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: True)

    def must_not_be_called(*_a, **_k):
        raise AssertionError("a live session must never be checked with the server or reported")

    monkeypatch.setattr(farmd, "_notify_started", must_not_be_called)
    monkeypatch.setattr(farmd.httpx, "post", must_not_be_called)

    farmd._reconcile_claimed_runs()

    assert task_path.exists()  # untouched: a false positive here kills live work


def test_reconcile_skips_a_run_still_inside_the_grace_period(queue_dirs, tmp_path, monkeypatch):
    """Drives the real claim path (_claim_and_launch) instead of hand-patching
    a timestamp: proves the grace period is measured from an honest
    claimed_at stamp, not stat().st_mtime (which rename() never updates)."""
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda *a, **k: None)
    farmd.RUN_SESSIONS.pop("303", None)

    runs_dir = QUEUE_DIR / "runs"
    task_path = _write_task(runs_dir / "303.json", 303, item_id="hz-3", step_index=11)
    name = farmd._claim_and_launch(task_path, runs_dir, tmp_path)
    claimed_path = runs_dir / "active" / "303.json"
    assert claimed_path.exists()  # genuinely claimed just now

    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda n: False)  # session not up yet

    def must_not_be_called(*_a, **_k):
        raise AssertionError("a run still inside the grace period must not be judged dead")

    monkeypatch.setattr(farmd, "_notify_started", must_not_be_called)
    monkeypatch.setattr(farmd.httpx, "post", must_not_be_called)

    farmd._reconcile_claimed_runs()

    assert claimed_path.exists()
    claimed_path.unlink()
    farmd.RUN_SESSIONS.pop("303", None)


def test_reconcile_releases_without_reporting_when_the_server_no_longer_considers_the_run_active(queue_dirs, monkeypatch):
    """The dropped-cancel case: the server already gave up on this run (its
    own /steps/cancel callback to farmd was lost). Once the session is
    confirmed dead, farmd must release its own bookkeeping without sending a
    redundant /fail — that would double-report a run the server already
    resolved."""
    task_path = _write_claimed_task(304, claimed_at=_old_enough())
    farmd.RUN_SESSIONS["304"] = "farm-run-hz-3-s11-a1"
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: False)

    def must_not_be_called(*_a, **_k):
        raise AssertionError("must not /fail a run the server no longer considers active")

    monkeypatch.setattr(farmd.httpx, "post", must_not_be_called)

    farmd._reconcile_claimed_runs()

    assert not task_path.exists()
    assert "304" not in farmd.RUN_SESSIONS


def test_reconcile_makes_no_destructive_change_when_the_server_is_unreachable(queue_dirs, monkeypatch):
    task_path = _write_claimed_task(305, claimed_at=_old_enough())
    farmd.RUN_SESSIONS["305"] = "farm-run-hz-3-s11-a1"
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)

    def raising_post(*a, **k):
        raise ConnectionError("farm can't reach horizon-server")

    monkeypatch.setattr(farmd.httpx, "post", raising_post)

    farmd._reconcile_claimed_runs()

    assert task_path.exists()  # unreachable server is not evidence the run is dead
    assert "305" in farmd.RUN_SESSIONS


def test_reconcile_does_not_report_the_same_run_twice_on_a_second_pass(queue_dirs, monkeypatch):
    _write_claimed_task(306, claimed_at=_old_enough())
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    posts = []

    def fake_post(url, json=None, headers=None, timeout=None):
        posts.append(url)
        return _FakeFailResponse(200)

    monkeypatch.setattr(farmd.httpx, "post", fake_post)

    farmd._reconcile_claimed_runs()
    farmd._reconcile_claimed_runs()

    assert len(posts) == 1  # the task file was gone by the second pass


def test_reconcile_survives_a_crash_between_reporting_and_removing_the_task_file(queue_dirs, monkeypatch):
    """Report first, then remove — but if the process dies (or the unlink
    itself errors) in between, the next pass must not double-report: by then
    the server already resolved the run, so _notify_started returns False and
    the second pass only releases."""
    task_path = _write_claimed_task(307, claimed_at=_old_enough())
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    posts = []

    def fake_post(url, json=None, headers=None, timeout=None):
        posts.append(url)
        return _FakeFailResponse(200)

    monkeypatch.setattr(farmd.httpx, "post", fake_post)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)

    real_unlink = Path.unlink

    def flaky_unlink(self, missing_ok=False):
        if self == task_path:
            raise OSError("disk full")
        return real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", flaky_unlink)
    farmd._reconcile_claimed_runs()  # reports successfully, then "crashes" removing the file
    assert len(posts) == 1
    assert task_path.exists()

    monkeypatch.setattr(Path, "unlink", real_unlink)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: False)  # server already resolved it
    farmd._reconcile_claimed_runs()

    assert len(posts) == 1  # no second /fail call
    assert not task_path.exists()


def test_reconcile_isolates_a_corrupt_task_file_from_the_rest_of_the_batch(queue_dirs, monkeypatch):
    (QUEUE_DIR / "runs" / "active").mkdir(parents=True, exist_ok=True)
    (QUEUE_DIR / "runs" / "active" / "not-json.json").write_text("{not valid json")
    good_path = _write_claimed_task(308, claimed_at=_old_enough())
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: _FakeFailResponse(200))

    farmd._reconcile_claimed_runs()

    assert not good_path.exists()  # the corrupt sibling didn't abort the batch


def test_reconcile_at_boot_reports_a_dead_run_left_over_from_a_prior_farmd_crash(queue_dirs, monkeypatch):
    """The success metric's boot scenario, driven the same way _adopt_existing
    is exercised elsewhere in this file — no live process, no tmux session,
    just a claimed task file left behind."""
    task_path = _write_claimed_task(309, claimed_at=_old_enough())
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: _FakeFailResponse(200))

    farmd._reconcile_claimed_runs()  # what farmd calls once at boot, right after _adopt_existing()

    assert not task_path.exists()


def test_reconcile_guardrail_skips_a_claimed_task_with_no_claimed_at_stamp(queue_dirs, monkeypatch):
    """The item's own guardrail: 'proof of death is the absence of a session
    for a claimed run, nothing weaker; when the check itself cannot be
    performed, do nothing.' A task file claimed by a pre-HZ-101 farmd (or one
    edited/corrupted after claim) has no claimed_at, so reconcile cannot tell
    'still launching' from 'dead' and must leave it untouched rather than
    guess via mtime or any other proxy."""
    active = QUEUE_DIR / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    task_path = active / "310.json"
    task_path.write_text(json.dumps(make_task(310, item_id="hz-3", step_index=11)))  # no claimed_at

    def must_not_be_called(*_a, **_k):
        raise AssertionError("without claimed_at the check cannot be performed — must do nothing")

    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", must_not_be_called)
    monkeypatch.setattr(farmd, "_notify_started", must_not_be_called)
    monkeypatch.setattr(farmd.httpx, "post", must_not_be_called)

    farmd._reconcile_claimed_runs()

    assert task_path.exists()


def test_report_run_dead_returns_false_on_a_non_2xx_response(monkeypatch):
    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: _FakeFailResponse(500))
    assert farmd._report_run_dead(999, "farm-run-hz-3-s11-a1") is False


def test_reconcile_leaves_the_file_in_place_on_a_non_2xx_fail_response(queue_dirs, monkeypatch):
    """A non-2xx reply (server up but rejected/errored the report) must be
    treated the same as unreachable: not confirmation the server actually
    recorded the failure, so the file stays for the next pass to retry."""
    task_path = _write_claimed_task(311, claimed_at=_old_enough())
    farmd.RUN_SESSIONS["311"] = "farm-run-hz-3-s11-a1"
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.httpx, "post", lambda *a, **k: _FakeFailResponse(500))

    farmd._reconcile_claimed_runs()

    assert task_path.exists()
    assert "311" in farmd.RUN_SESSIONS


# ---- HZ-101 end-to-end: real tmux sessions, real HTTP round trip ----
# Every test above monkeypatches tmux_mgr.session_exists and httpx.post, so
# none of them exercises the real `tmux has-session` subprocess call or an
# actual HTTP request/response over a socket — exactly the two boundaries
# this item is about (farmd's own proof of liveness, and the wire format the
# server actually receives). These drive _reconcile_claimed_runs() unmodified
# against a real tmux session (or the deliberate absence of one) and a
# throwaway local HTTP server standing in for the horizon server, mirroring
# test_step_agent.py's run_smoke_check e2e tests.


class _FakeHorizonHandler(BaseHTTPRequestHandler):
    requests: list = []
    fail_status = 200
    # HZ-140: what GET /api/farm/snapshot answers when farmd proxies it.
    snapshot_status = 200

    def do_GET(self):
        self.__class__.requests.append({"path": self.path, "headers": dict(self.headers), "body": None})
        status = self.__class__.snapshot_status
        payload = json.dumps({"items": [{"id": "HZ-140"}]}).encode() if status == 200 else b'{"error":"nope"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else b""
        self.__class__.requests.append(
            {
                "path": self.path,
                "headers": dict(self.headers),
                "body": json.loads(body) if body else None,
            }
        )
        if self.path.endswith("/started"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"active": True}).encode())
        else:
            self.send_response(self.__class__.fail_status)
            self.end_headers()

    def log_message(self, *args):
        pass  # keep test output quiet


def _serve_fake_horizon(fail_status: int = 200, snapshot_status: int = 200):
    requests: list = []
    handler = type(
        "Handler",
        (_FakeHorizonHandler,),
        {"requests": requests, "fail_status": fail_status, "snapshot_status": snapshot_status},
    )
    # Non-daemon handler threads, so server_close() joins them: no handler
    # is left running (and able to raise) past the test that started it.
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def stop():
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

    return stop, f"http://127.0.0.1:{server.server_port}", requests


@pytest.mark.real_tmux
def test_reconcile_end_to_end_over_real_tmux_and_http_reports_a_dead_run(queue_dirs, monkeypatch):
    """No mocks on tmux_mgr or httpx: the tmux session named by the task file
    is genuinely never created (a real `tmux has-session` lookup proves it's
    gone), and a real local HTTP server stands in for the horizon server —
    this proves the whole reconcile path wires together end to end, not just
    each layer in isolation under a monkeypatch."""
    stop_server, url, requests = _serve_fake_horizon(fail_status=200)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    name = "farm-run-hz-e2e-s11-a1"
    assert not tmux_mgr.session_exists(name)  # real tmux lookup: genuinely dead
    task_path = _write_claimed_task(9001, claimed_at=_old_enough(), item_id="hz-e2e", step_index=11)
    try:
        farmd._reconcile_claimed_runs()
    finally:
        stop_server()

    assert not task_path.exists()
    started_reqs = [r for r in requests if r["path"].endswith("/api/farm/steps/9001/started")]
    assert len(started_reqs) == 1
    fail_reqs = [r for r in requests if r["path"].endswith("/api/farm/steps/9001/fail")]
    assert len(fail_reqs) == 1
    assert fail_reqs[0]["headers"]["x-farm-secret"] == farmd.SHARED_SECRET
    assert fail_reqs[0]["body"]["reason"] == "unreachable"  # already in AUTO_RETRY_REASONS


@pytest.mark.real_tmux
def test_reconcile_end_to_end_over_real_tmux_never_touches_a_real_live_session(queue_dirs, monkeypatch):
    """The other half of the same wiring, with a genuinely live tmux session
    this time — proves the real `tmux has-session` short-circuits before any
    HTTP call is ever made, matching the guardrail that a live session must
    never be reported or removed."""
    stop_server, url, requests = _serve_fake_horizon(fail_status=200)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    name = "farm-run-hz-e2e2-s11-a1"
    tmux_mgr.new_session(name, "sleep 30", cwd="/tmp")
    task_path = _write_claimed_task(9002, claimed_at=_old_enough(), item_id="hz-e2e2", step_index=11)
    try:
        assert tmux_mgr.session_exists(name)  # real tmux lookup: genuinely alive
        farmd._reconcile_claimed_runs()
    finally:
        tmux_mgr.kill_session(name)
        stop_server()

    assert task_path.exists()  # a false positive here would kill live work
    assert requests == []  # never even asked the server about a live session


# ---- /runs/alive (HZ-100) ----
# The Node reconciliation sweep's proof-of-life check — deliberately NOT
# /runs/status: that endpoint defaults an unrecognized run_id to "running"
# (a fail-soft default for the UI, pinned by test_runs_status_reports_running
# _for_an_unknown_run_id above), which would make it useless for deciding
# whether to fail a stranded run. /runs/alive defaults to False instead.


def test_runs_alive_true_for_a_claimed_run_with_a_live_session(queue_dirs, monkeypatch):
    (QUEUE_DIR / "runs" / "active" / "401.json").write_text(
        json.dumps(make_task(401, item_id="hz-1", step_index=11, attempt=1))
    )
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: name == "farm-run-hz-1-s11-a1")
    res = client.post("/runs/alive", json={"run_ids": [401]})
    assert res.json() == {"alive": {"401": True}}


def test_runs_alive_false_for_a_claimed_run_whose_session_is_gone(queue_dirs, monkeypatch):
    # This is exactly the HZ-93 shape at the farmd layer: a claimed task file
    # with nothing left running it.
    (QUEUE_DIR / "runs" / "active" / "402.json").write_text(json.dumps(make_task(402, item_id="hz-1", step_index=11)))
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    res = client.post("/runs/alive", json={"run_ids": [402]})
    assert res.json() == {"alive": {"402": False}}


def test_runs_alive_true_for_a_task_still_queued_in_pm_or_runs(queue_dirs):
    (QUEUE_DIR / "pm" / "403.json").write_text(json.dumps(make_task(403, step_index=9)))
    (QUEUE_DIR / "runs" / "404.json").write_text(json.dumps(make_task(404, step_index=11)))
    res = client.post("/runs/alive", json={"run_ids": [403, 404]})
    assert res.json() == {"alive": {"403": True, "404": True}}


def test_runs_alive_false_for_a_run_the_farm_has_no_record_of(queue_dirs):
    # No task file anywhere, no session, no PM/ephemeral tracking — the farm
    # genuinely does not know about this run.
    res = client.post("/runs/alive", json={"run_ids": [999999]})
    assert res.json() == {"alive": {"999999": False}}


def test_runs_alive_true_for_an_in_flight_pm_claimed_run(queue_dirs, monkeypatch):
    """HZ-212: a claimed PM run lives in runs/active with its own
    farm-run-*-s9-* session, like any other step — no PM_ACTIVE_RUNS."""
    (QUEUE_DIR / "runs" / "active" / "405.json").write_text(json.dumps(make_task(405, item_id="hz-1", step_index=9, attempt=1)))
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: name == "farm-run-hz-1-s9-a1")
    res = client.post("/runs/alive", json={"run_ids": [405]})
    assert res.json() == {"alive": {"405": True}}


def test_runs_alive_false_for_a_pm_claimed_run_whose_session_died(queue_dirs, monkeypatch):
    (QUEUE_DIR / "runs" / "active" / "406.json").write_text(json.dumps(make_task(406, item_id="hz-1", step_index=9, attempt=1)))
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    res = client.post("/runs/alive", json={"run_ids": [406]})
    assert res.json() == {"alive": {"406": False}}


def test_runs_alive_never_leaks_a_tmux_session_name(queue_dirs):
    (QUEUE_DIR / "runs" / "active" / "407.json").write_text(json.dumps(make_task(407, item_id="HZ-100", step_index=11)))
    res = client.post("/runs/alive", json={"run_ids": [407]})
    assert "farm-run-" not in json.dumps(res.json())


# ---- /runs/alive end to end: a real tmux session, real `tmux has-session` ----
# Every test above monkeypatches tmux_mgr.session_exists, so none of them
# exercises the real subprocess call this endpoint's whole guardrail rests
# on. These mirror the HZ-101 real-tmux tests above but for /runs/alive
# specifically — the Node reconciliation sweep's own proof-of-life check.


@pytest.mark.real_tmux
def test_runs_alive_end_to_end_over_real_tmux_reports_false_for_a_claimed_run_with_no_session(queue_dirs):
    """No monkeypatch on tmux_mgr: a claimed task file names a tmux session
    that was genuinely never created — a real `tmux has-session` lookup, not
    a stubbed one, is what proves it's gone. This is the exact HZ-93 shape at
    the farmd layer, driven through the real endpoint the Node sweep calls."""
    task = make_task(501, item_id="hz-e2e-alive", step_index=11, attempt=1)
    name = farmd._run_session_name(task)
    assert not tmux_mgr.session_exists(name)
    (QUEUE_DIR / "runs" / "active" / "501.json").write_text(json.dumps(task))

    res = client.post("/runs/alive", json={"run_ids": [501]})

    assert res.json() == {"alive": {"501": False}}


@pytest.mark.real_tmux
def test_runs_alive_end_to_end_over_real_tmux_reports_true_for_a_claimed_run_with_a_live_session(queue_dirs):
    """The other half of the same wiring: a genuinely live tmux session this
    time, proving the real `tmux has-session` call — not a stub — is what
    shields a live run from being reported dead."""
    task = make_task(502, item_id="hz-e2e-alive2", step_index=11, attempt=1)
    name = farmd._run_session_name(task)
    tmux_mgr.new_session(name, "sleep 30", cwd="/tmp")
    (QUEUE_DIR / "runs" / "active" / "502.json").write_text(json.dumps(task))
    try:
        assert tmux_mgr.session_exists(name)
        res = client.post("/runs/alive", json={"run_ids": [502]})
    finally:
        tmux_mgr.kill_session(name)

    assert res.json() == {"alive": {"502": True}}


# ---- HZ-140: /internal/snapshot, the concierge's credential-free read path ----
# The concierge no longer holds FARM_SHARED_SECRET (no agent session does), so
# its one authenticated read goes through farmd — the process that does hold it.


def test_internal_snapshot_forwards_with_the_farm_secret_and_returns_the_body(monkeypatch):
    stop_server, url, requests = _serve_fake_horizon()
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        res = client.get("/internal/snapshot")
    finally:
        stop_server()

    assert res.status_code == 200
    assert res.json() == {"items": [{"id": "HZ-140"}]}
    # HZ-209: the path now carries ?scope=enabled, so match on the path alone.
    gets = [r for r in requests if r["path"].split("?", 1)[0].endswith("/api/farm/snapshot")]
    assert len(gets) == 1
    assert gets[0]["path"].endswith("?scope=enabled")
    assert gets[0]["headers"]["x-farm-secret"] == farmd.SHARED_SECRET


def test_internal_snapshot_forwards_scope_agent_and_the_default_stays_enabled(monkeypatch):
    """HZ-1015: the concierge asks for the light snapshot; every other caller
    still gets scope=enabled."""
    stop_server, url, requests = _serve_fake_horizon()
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        light = client.get("/internal/snapshot", params={"scope": "agent"})
        default = client.get("/internal/snapshot")
        bogus = client.get("/internal/snapshot", params={"scope": "everything"})
    finally:
        stop_server()

    assert light.status_code == 200 and default.status_code == 200
    assert bogus.status_code == 422
    assert [r["path"] for r in requests] == ["/api/farm/snapshot?scope=agent", "/api/farm/snapshot?scope=enabled"]


@pytest.mark.parametrize(
    "farmd_path, server_path",
    [
        ("/internal/projects/3/items/HZ-7", "/api/farm/projects/3/items/HZ-7"),
        ("/internal/unowned-items/LOC-1", "/api/farm/unowned-items/LOC-1"),
    ],
)
def test_the_item_detail_relays_forward_with_the_farm_secret_and_pass_the_status_through(monkeypatch, farmd_path, server_path):
    """HZ-1015: a named item's detail. The server's fence answers 404 for
    another project's item; farmd passes that through."""
    stop_server, url, requests = _serve_fake_horizon(snapshot_status=404)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        res = client.get(farmd_path)
    finally:
        stop_server()

    assert res.status_code == 404
    assert [r["path"] for r in requests] == [server_path]
    assert requests[0]["headers"]["x-farm-secret"] == farmd.SHARED_SECRET


def test_internal_snapshot_needs_no_credential_from_its_caller(monkeypatch):
    """The concierge sends nothing: that is the point. farmd is the only farm
    process holding a server credential."""
    stop_server, url, _ = _serve_fake_horizon()
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        res = client.get("/internal/snapshot")
    finally:
        stop_server()
    assert res.status_code == 200


@pytest.mark.parametrize("upstream", [401, 500])
def test_internal_snapshot_maps_an_upstream_error_to_502_without_passing_it_through(monkeypatch, upstream):
    stop_server, url, _ = _serve_fake_horizon(snapshot_status=upstream)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        res = client.get("/internal/snapshot")
    finally:
        stop_server()

    assert res.status_code == 502
    assert res.json() == {"error": "could not reach horizon server"}


def test_internal_snapshot_reports_502_when_the_server_is_unreachable(monkeypatch):
    # Port 1 on loopback: nothing listens, so the request fails at connect.
    monkeypatch.setattr(farmd, "HORIZON_URL", "http://127.0.0.1:1")
    res = client.get("/internal/snapshot")
    assert res.status_code == 502
    assert res.json() == {"error": "could not reach horizon server"}


# ---- HZ-130: queue files are written atomically ----
# The race underneath the PM lane's silent data loss: a plain write_text let a
# poller read a task file mid-write and get truncated JSON. The final path must
# only ever hold a complete payload.

TRUNCATED_TASK = '{\n  "run_id": 881,\n  "item": {\n    "id": "HZ-128"'


def _big_task(run_id, filler="x"):
    """A payload large enough that a single write() is genuinely interruptible —
    a real task carries rules and prior artifacts, not four short keys."""
    return dict(make_task(run_id), blob=filler * 200_000)


def test_write_task_atomic_writes_a_complete_parseable_file(tmp_path):
    path = tmp_path / "881.json"
    farmd._write_task_atomic(path, make_task(881))
    assert json.loads(path.read_text())["run_id"] == 881


def test_write_task_atomic_leaves_no_temp_file_behind(tmp_path):
    path = tmp_path / "881.json"
    farmd._write_task_atomic(path, make_task(881))
    assert [p.name for p in tmp_path.iterdir()] == ["881.json"]


def test_a_temp_file_is_invisible_to_every_readers_glob(tmp_path, monkeypatch):
    """The temp name must not end `.json`: every reader in farmd and the PM
    agent globs `*.json`, and matching a partial file is the whole bug."""
    seen = {}
    real_replace = farmd.os.replace

    def spy_replace(src, dst):
        if str(dst) == str(tmp_path / "881.json"):
            seen["during"] = sorted(p.name for p in tmp_path.glob("*.json"))
            seen["temps"] = sorted(p.name for p in tmp_path.iterdir())
        return real_replace(src, dst)

    monkeypatch.setattr(farmd.os, "replace", spy_replace)
    farmd._write_task_atomic(tmp_path / "881.json", make_task(881))

    assert seen["during"] == [], "no *.json file may exist at the final path until the rename"
    assert len(seen["temps"]) == 1 and seen["temps"][0].endswith(".json.tmp")


def test_a_failed_write_leaves_nothing_at_the_final_path(tmp_path, monkeypatch):
    """The rename fails (disk full, EXDEV): the caller must see the failure and
    the final path must not exist at all, half-written or otherwise."""
    path = tmp_path / "881.json"
    real_replace = farmd.os.replace

    def failing_replace(src, dst):
        if str(dst) == str(path):  # scoped: os.replace is process-global
            raise OSError("no space left on device")
        return real_replace(src, dst)

    monkeypatch.setattr(farmd.os, "replace", failing_replace)
    with pytest.raises(OSError):
        farmd._write_task_atomic(path, make_task(881))

    assert not path.exists()
    assert list(tmp_path.iterdir()) == [], "the temp file must be cleaned up too"


def test_a_concurrent_reader_never_observes_a_partial_queue_file(tmp_path):
    """Success metric 1, asserted the way the metric is stated: a poller
    globbing the queue while the writer runs must only ever see complete,
    parseable task files. The reader is deadline-bounded and joined — a stuck
    reader has to fail the suite, not hang it."""
    path = tmp_path / "881.json"
    body = _big_task(881)
    errors = []
    reads = []
    done = threading.Event()

    def read_loop():
        deadline = time.time() + 30
        while not done.is_set() and time.time() < deadline:
            for p in tmp_path.glob("*.json"):  # exactly what the pollers do
                try:
                    reads.append(json.loads(p.read_text())["run_id"])
                except (json.JSONDecodeError, OSError, KeyError) as exc:
                    errors.append(f"{p.name}: {exc}")
                    return

    reader = threading.Thread(target=read_loop, daemon=True)
    reader.start()
    try:
        for _ in range(200):
            farmd._write_task_atomic(path, body)
    finally:
        done.set()
    reader.join(timeout=10)

    assert not reader.is_alive()
    assert errors == []
    assert reads, "the reader never observed the file at all — the test proved nothing"
    assert set(reads) == {881}
    assert list(tmp_path.glob("*.tmp")) == []


def test_two_concurrent_writers_of_the_same_run_never_splice_their_payloads(tmp_path):
    """A fixed `<run_id>.json.tmp` would let two writes for one run_id
    interleave into the same temp file — a fresh instance of the exact race
    this change closes. Unique temp names mean each payload lands whole."""
    path = tmp_path / "881.json"
    bodies = [_big_task(881, filler=c) for c in ("a", "b")]
    blobs = {b["blob"] for b in bodies}
    errors = []

    def writer(body):
        try:
            for _ in range(40):
                farmd._write_task_atomic(path, body)
                observed = json.loads(path.read_text())  # whoever's write is current
                if observed["blob"] not in blobs:
                    errors.append("spliced payload at the final path")
                    return
        except Exception as exc:
            errors.append(f"{type(exc).__name__}: {exc}")

    threads = [threading.Thread(target=writer, args=(b,), daemon=True) for b in bodies]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)

    assert not any(t.is_alive() for t in threads)
    assert errors == []
    assert json.loads(path.read_text())["blob"] in blobs
    assert list(tmp_path.glob("*.tmp")) == []


def test_steps_run_enqueues_atomically(running_farm, monkeypatch):
    """The enqueue write named in HZ-130 — asserted through the HTTP route, not
    just on the helper, so the call site can't regress to write_text."""
    calls = []
    real = farmd._write_task_atomic
    monkeypatch.setattr(farmd, "_write_task_atomic", lambda path, body: (calls.append(path), real(path, body))[1])

    res = client.post("/steps/run", json=make_task(881, item_id="HZ-130", step_index=9))
    assert res.status_code == 200

    queued = QUEUE_DIR / "pm" / "881.json"
    assert calls == [queued]
    assert json.loads(queued.read_text())["run_id"] == 881


def test_teardown_removes_a_leaked_temp_queue_file(monkeypatch):
    """A farmd killed between the temp write and the rename leaks a
    `.json.tmp`; `*.json` would never reach it and nothing else cleans it."""
    monkeypatch.setattr(farmd.tmux_mgr, "kill_all_farm_sessions", lambda: [])
    for sub in ("pm", "runs", "runs/active"):
        (QUEUE_DIR / sub).mkdir(parents=True, exist_ok=True)
    leaked = QUEUE_DIR / "pm" / "881.abcdef.json.tmp"
    leaked.write_text(TRUNCATED_TASK)
    queued = QUEUE_DIR / "pm" / "882.json"
    queued.write_text(json.dumps(make_task(882)))

    farmd._teardown()

    assert not leaked.exists()
    assert not queued.exists()


def test_a_leaked_temp_file_never_makes_a_run_look_queued_or_alive(queue_dirs):
    """Proof the `.json.tmp` suffix is load-bearing on the read side too: a
    leftover temp file must not hold a run alive with no worker."""
    leaked_pm = QUEUE_DIR / "pm" / "881.abcdef.json.tmp"
    leaked_runs = QUEUE_DIR / "runs" / "882.abcdef.json.tmp"
    try:
        leaked_pm.write_text(TRUNCATED_TASK)
        leaked_runs.write_text(TRUNCATED_TASK)

        assert farmd._run_alive("881") is False
        assert farmd._run_alive("882") is False
        states = client.post("/runs/status", json={"run_ids": [881, 882]}).json()["states"]
        assert states["881"]["state"] != "queued"
        assert states["882"]["state"] != "queued"
    finally:
        leaked_pm.unlink(missing_ok=True)
        leaked_runs.unlink(missing_ok=True)


# ---- HZ-130: the contract the PM and ephemeral lanes share ----
# Success metric 6, stated precisely. The lanes are NOT identical: the PM lane
# eventually reports an unusable file, the ephemeral lane never does (guardrail
# 4 forbids changing it — it is the reference implementation). What they share,
# and what this asserts, is the three-part read contract: SKIP the file, NEVER
# delete it, and RETRY it on the next poll.
#
# Known residual gap, stated rather than implied: because the ephemeral lane
# does not report, farmd's _run_alive still answers True while an unparseable
# `queue/runs/<id>.json` exists, so such a run can sit active with no worker
# and no report. Atomic writes remove the *cause* on both lanes, leaving only
# corrupt-on-disk; closing the ephemeral report path needs its own item, since
# guardrail 4 puts it out of scope here.


@pytest.mark.parametrize("payload", [TRUNCATED_TASK, "", "not json at all"])
def test_both_lanes_skip_an_unparseable_task_file_without_deleting_it(tmp_path, monkeypatch, payload):
    """The shared input class is a file that does not parse. (Valid JSON that
    is merely unusable is PM-specific — the ephemeral lane's own field
    handling is out of scope under guardrail 4 and is unchanged here.)"""

    ephemeral = tmp_path / "runs"
    ephemeral.mkdir()
    eph_path = ephemeral / "881.json"
    eph_path.write_text(payload)
    pm_dir = tmp_path / "pm"
    pm_dir.mkdir()
    pm_path = pm_dir / "881.json"
    pm_path.write_text(payload)

    # Ephemeral lane: the reference. Skips, keeps.
    assert farmd._select_dispatchable([eph_path], [], 4) == []
    assert eph_path.exists()
    # PM lane: same skip, same keep.
    assert farmd._select_pm_dispatchable([pm_path], []) == ([], [])
    assert pm_path.exists()


def test_both_lanes_retry_the_file_once_it_becomes_valid(tmp_path, monkeypatch):
    ephemeral = tmp_path / "runs"
    ephemeral.mkdir()
    eph_path = ephemeral / "881.json"
    eph_path.write_text(TRUNCATED_TASK)
    pm_dir = tmp_path / "pm"
    pm_dir.mkdir()
    pm_path = pm_dir / "881.json"
    pm_path.write_text(TRUNCATED_TASK)

    assert farmd._select_dispatchable([eph_path], [], 4) == []
    assert farmd._select_pm_dispatchable([pm_path], []) == ([], [])

    valid = json.dumps(make_task(881, item_id="hz-130", step_index=9))
    eph_path.write_text(valid)
    pm_path.write_text(valid)

    assert farmd._select_dispatchable([eph_path], [], 4) == [eph_path]  # dispatchable now
    assert farmd._select_pm_dispatchable([pm_path], []) == ([pm_path], [])


# ---- HZ-130 end to end: enqueue, corrupt, report, stop being alive ----
# Nothing below is mocked except the far side of the network (a real local
# HTTP server standing in for the Node horizon server). The enqueue goes
# through the real /steps/run route, the report through farmd's own PM-lane
# dispatch (HZ-212), and the liveness answer comes from the real /runs/alive
# route — the same idiom as the reconcile end-to-end tests above.


def _age_file(path: Path, seconds: float) -> None:
    when = path.stat().st_mtime - seconds
    os.utime(path, (when, when))


def test_an_unusable_pm_task_file_is_reported_end_to_end_over_real_http(queue_dirs, running_farm, monkeypatch):
    """HZ-128's stall, replayed through the real wiring, and the assertion the
    item actually turns on: the run must stop being alive.

    Before HZ-130 run 881's truncated task file was deleted and nobody was
    told, so /runs/alive kept answering... nothing — the file was gone, the PM
    had never reported, and `agent_started_at` stayed NULL. The run sat
    `active` server-side with no worker and no report for 11 minutes.
    """
    stop_server, url, requests = _serve_fake_horizon(fail_status=200)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        res = client.post("/steps/run", json=make_task(881, item_id="HZ-128", step_index=9))
        assert res.status_code == 200 and res.json()["queued"] == "pm"
        task_path = QUEUE_DIR / "pm" / "881.json"
        assert json.loads(task_path.read_text())["run_id"] == 881  # enqueued whole

        # The truncated read the non-atomic write used to hand a poller, aged
        # past the grace so this poll has to decide rather than retry.
        task_path.write_text(TRUNCATED_TASK)
        _age_file(task_path, PM_MALFORMED_GRACE_S + 1)
        assert client.post("/runs/alive", json={"run_ids": [881]}).json()["alive"]["881"] is True

        farmd._dispatch_pm_lane(QUEUE_DIR / "runs", REPO_ROOT)
    finally:
        stop_server()

    fails = [r for r in requests if r["path"] == "/api/farm/steps/881/fail"]
    assert len(fails) == 1, f"expected exactly one fail report, got {[r['path'] for r in requests]}"
    assert fails[0]["headers"]["x-farm-secret"] == farmd.SHARED_SECRET
    assert fails[0]["body"]["reason"] == "unreachable"  # in AUTO_RETRY_REASONS: auto-retried, not human-paused
    assert "881.json" in fails[0]["body"]["error"]
    # The run was never claimed, so it must never have been marked started —
    # reporting a failure and arming the execution timer are different things.
    assert not [r for r in requests if r["path"].endswith("/started")]

    # Metric 5, the assertion that actually closes this item: the run is no
    # longer alive in the farm, and the server has been told why.
    assert not (QUEUE_DIR / "pm" / "881.json").exists()
    assert client.post("/runs/alive", json={"run_ids": [881]}).json()["alive"]["881"] is False


def test_an_unusable_pm_task_file_stays_alive_and_on_disk_when_the_report_is_not_accepted(
    queue_dirs, running_farm, monkeypatch
):
    """The other half of the same wiring: the report reaches the Node server
    and it 503s. A report that was not accepted is not evidence the run was
    handled — the file must stay, the run must stay alive, and the next poll
    must retry it.

    (A real 503 from the fake server, rather than an unreachable host: farmd's
    forward retries twice with a 2s backoff, and the only way to skip that
    would be patching the shared `time` module out from under farmd's own
    daemon threads.)"""
    stop_server, url, requests = _serve_fake_horizon(fail_status=503)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    try:
        client.post("/steps/run", json=make_task(882, item_id="HZ-128", step_index=9))
        task_path = QUEUE_DIR / "pm" / "882.json"
        task_path.write_text(TRUNCATED_TASK)
        _age_file(task_path, PM_MALFORMED_GRACE_S + 1)

        farmd._dispatch_pm_lane(QUEUE_DIR / "runs", REPO_ROOT)
        assert task_path.exists(), "an unacknowledged report must not release the file"
        assert client.post("/runs/alive", json={"run_ids": [882]}).json()["alive"]["882"] is True

        # And it is retried rather than abandoned after the refused report.
        farmd._dispatch_pm_lane(QUEUE_DIR / "runs", REPO_ROOT)
    finally:
        stop_server()

    assert len([r for r in requests if r["path"] == "/api/farm/steps/882/fail"]) == 2
    assert (QUEUE_DIR / "pm" / "882.json").exists()


# ---- HZ-245: check commands and Admin's placeholders ----


def test_conflicts_resolve_passes_the_tasks_check_commands_through(running_farm, monkeypatch):
    calls = []
    monkeypatch.setattr(
        farmd.conflict_resolver,
        "resolve",
        lambda repo, item_id, branch, base_branch, configured=None: calls.append(configured) or {"resolved": True},
    )
    cc = {"install": None, "test": "npm test", "lint": None, "e2e": None}
    body = {"item": {"id": "HZ-1", "repo": "acme/demo"}, "check_commands": cc}
    assert client.post("/conflicts/resolve", json=body).status_code == 200
    assert client.post("/conflicts/resolve", json={"item": {"id": "HZ-1", "repo": "acme/demo"}}).status_code == 200
    assert calls == [cc, None]


@pytest.mark.parametrize("repo", ["../x", "a/b/c", "", "acme", "./x", "acme/..", None, 7])
def test_check_defaults_refuses_anything_but_owner_name(repo):
    assert client.post("/repos/check-defaults", json={"repo": repo}).status_code == 400


def test_check_defaults_with_no_hub_is_all_null(tmp_path, monkeypatch):
    monkeypatch.setattr(farmd.workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    res = client.post("/repos/check-defaults", json={"repo": "acme/demo"})
    assert res.status_code == 200
    assert res.json() == {
        "repo": "acme/demo",
        "defaults": {"install": None, "test": None, "lint": None, "e2e": None, "screenshots": None},
    }


def test_check_defaults_reads_detection_off_the_hub(tmp_path, monkeypatch):
    monkeypatch.setattr(farmd.workspaces, "WORKSPACES_DIR", tmp_path / "workspaces")
    hub = farmd.workspaces.hub_path("acme/demo")
    (hub / ".git").mkdir(parents=True)
    (hub / "package.json").write_text('{"scripts": {"test": "node --test"}}')
    (hub / "node_modules").mkdir()
    res = client.post("/repos/check-defaults", json={"repo": "acme/demo"})
    assert res.json()["defaults"] == {
        "install": None,
        "test": "npm test --silent",
        "lint": None,
        "e2e": None,
        "screenshots": None,
    }


# ---- HZ-321: a farmd restart re-adopts a live run ----


@pytest.mark.real_tmux
def test_restarted_farmd_readopts_live_run(queue_dirs, tmp_path, monkeypatch):
    """Metric line 1: a farm-run session started before farmd restarts is
    still alive after it. The restarted farmd's boot (adopt, then reconcile)
    keeps the run active — nothing is ever reported, least of all as gone —
    and the agent's later result reaches the server for the same run_id."""
    stop_server, url, requests = _serve_fake_horizon(fail_status=200)
    monkeypatch.setattr(farmd, "HORIZON_URL", url)
    name = "farm-run-hz-321-s11-a3"
    tmux_mgr.new_session(name, "sleep 60", cwd="/tmp")
    task_path = _write_claimed_task(9321, claimed_at=_old_enough(), item_id="hz-321", step_index=11, attempt=3)
    state_file = tmp_path / "farmd-state.json"
    state_file.write_text(json.dumps({"project": {"id": 1, "name": "FinTekkers"}, "repos": []}))
    monkeypatch.setattr(farmd, "STATE_FILE", state_file)
    monkeypatch.setattr(farmd, "state", dict(farmd.state))
    # The restart: a fresh farmd process starts with an empty run map.
    monkeypatch.setattr(farmd, "RUN_SESSIONS", {})
    try:
        farmd._adopt_existing()
        farmd._reconcile_claimed_runs()

        assert tmux_mgr.session_exists(name), "the restart left the session running"
        assert farmd.RUN_SESSIONS == {"9321": name}, "the restarted farmd re-adopted the run"
        assert task_path.exists(), "the run is still claimed, not cancelled"
        assert requests == [], "a live run is never reported, as gone or otherwise"
        # The server's own reconcile sweep (HZ-100) asks this, and keeps the run.
        assert client.post("/runs/alive", json={"run_ids": ["9321"]}).json()["alive"] == {"9321": True}

        # The agent finishes: its result is forwarded for the same run.
        res = client.post("/internal/steps/result", json={"run_id": 9321, "ok": True, "summary": "done after the restart"})
        assert res.status_code == 200 and res.json()["ok"] is True
        # step_agent.main removes its task file after reporting, and the session ends.
        task_path.unlink()
        tmux_mgr.kill_session(name)
        farmd._reconcile_claimed_runs()
    finally:
        tmux_mgr.kill_session(name)
        stop_server()

    assert [r["path"] for r in requests] == ["/api/farm/steps/9321/complete"]
    assert requests[0]["body"]["summary"] == "done after the restart"
    assert not any(r["path"].endswith("/fail") for r in requests)


# ---- HZ-1078: no check-running run starts while the check queue is full ----

IMPLEMENT = 11  # change.implement, the step with "runsChecks": true


def test_implement_is_the_check_running_step():
    from domain.py import steps as steps_module

    assert farmd.CHECK_RUNNING_STEPS == frozenset({IMPLEMENT})
    assert steps_module.STEP_BY_INDEX[IMPLEMENT]["key"] == "change.implement"


def _slot_waiter(name, pid=None):
    """A live run waiting for a check slot, as check_slots writes it."""
    from farm import check_slots

    waiting = check_slots.slot_dir() / "waiting"
    waiting.mkdir(parents=True, exist_ok=True)
    marker = waiting / f"{pid or os.getpid()}-{name}.json"
    marker.write_text(json.dumps({"pid": pid or os.getpid(), "run_id": name, "waiting_on": "slot", "since": time.time()}))
    return marker


def test_a_full_check_queue_holds_an_implement_and_it_starts_once_a_waiter_clears(runs_lane, monkeypatch):
    """Metric 1: limit 2 and 2 runs waiting for a slot. A queued implement
    does not start, and /runs/status names the hold; one waiter gone, the
    next tick starts it."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    monkeypatch.setattr(farmd, "QUEUE_DIR", runs_lane.runs_dir.parent)
    first = _slot_waiter("r-1")
    _slot_waiter("r-2")
    [implement] = _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT)])

    runs_lane.tick()

    assert runs_lane.launched == []
    assert implement.exists()
    assert client.post("/runs/status", json={"run_ids": [implement.stem]}).json() == {
        "states": {
            implement.stem: {
                "state": "queued",
                "reason": "Waiting for check capacity (2 runs waiting for 2 check slots)",
                "hold": farmd.CHECK_CAPACITY_HOLD,
                "lane": "runs",
                "position": 0,
            }
        }
    }

    first.unlink()
    runs_lane.tick()

    assert runs_lane.launched == [implement]


def test_the_threshold_is_the_check_slot_limit(runs_lane, monkeypatch):
    """Metric 2: two waiters. At limit 2 nothing starts; raising
    FARM_MAX_CONCURRENT_CHECKS to 3 starts exactly one of two implements,
    with no other setting."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    _slot_waiter("r-1")
    _slot_waiter("r-2")
    _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT), ("hz-2", IMPLEMENT)])

    assert farmd._check_start_budget() == 0
    runs_lane.tick()
    assert runs_lane.launched == []

    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "3")
    assert farmd._check_start_budget() == 1
    runs_lane.tick()
    assert len(runs_lane.launched) == 1
    assert len(list(runs_lane.runs_dir.glob("*.json"))) == 1


def test_one_tick_spends_the_check_budget_once(runs_lane, monkeypatch):
    """Metric 2: limit 2, one waiter, three implements queued. The budget is
    1, so one tick starts exactly one, not a burst."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    _slot_waiter("r-1")
    _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT), ("hz-2", IMPLEMENT), ("hz-3", IMPLEMENT)])

    runs_lane.tick()

    assert len(runs_lane.launched) == 1


def test_a_full_check_queue_never_touches_running_runs(runs_lane, monkeypatch):
    """Guardrail 1: the gate only holds starts. A claimed run's task file and
    every live session are left exactly as they were."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")

    def no_kill(*args, **kwargs):
        raise AssertionError("the check gate must never stop a running step")

    monkeypatch.setattr(tmux_mgr, "kill_session", no_kill)
    monkeypatch.setattr(tmux_mgr, "kill_all_farm_sessions", no_kill)
    active = runs_lane.runs_dir / "active"
    active.mkdir()
    claimed = _write_task(active / "700.json", 700, item_id="hz-7", step_index=IMPLEMENT)
    before = claimed.read_bytes()
    live = ["farm-run-hz-7-s11-a2"]
    runs_lane.sessions = list(live)
    _slot_waiter("r-1")
    _slot_waiter("r-2")
    _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT)])

    runs_lane.tick()

    assert runs_lane.launched == []
    assert claimed.read_bytes() == before
    assert runs_lane.sessions == live


def test_a_full_check_queue_holds_only_check_running_steps_in_stage_order(runs_lane, monkeypatch):
    """Guardrail 2: with the queue full, a step that runs no checks gets no
    hold and still starts in _by_stage order; once room frees, held
    implements start oldest first, as the dispatcher ranks them."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    monkeypatch.setattr(farmd, "QUEUE_DIR", runs_lane.runs_dir.parent)
    first = _slot_waiter("r-1")
    _slot_waiter("r-2")
    older, newer, review, plan = _queue_runs(
        runs_lane.runs_dir, [("hz-1", IMPLEMENT), ("hz-2", IMPLEMENT), ("hz-3", 12), ("hz-4", 4)]
    )

    states = client.post("/runs/status", json={"run_ids": [older.stem, review.stem]}).json()["states"]
    assert states[older.stem]["hold"] == farmd.CHECK_CAPACITY_HOLD
    assert "hold" not in states[review.stem]

    runs_lane.tick()
    assert runs_lane.launched == [review, plan]

    first.unlink()
    runs_lane.tick()
    assert runs_lane.launched == [review, plan, older]
    assert newer.exists()


def test_unreadable_markers_fail_open_and_the_implement_starts(runs_lane, monkeypatch):
    """Guardrail 4: a check queue farmd cannot read never holds a run."""
    from farm import check_slots

    def boom():
        raise OSError("markers unreadable")

    monkeypatch.setattr(check_slots, "slot_waiting_count", boom)
    [implement] = _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT)])

    assert farmd._check_start_budget() is None
    runs_lane.tick()
    assert runs_lane.launched == [implement]


def test_dead_waiters_never_hold_an_implement(runs_lane, monkeypatch):
    """Guardrail 4: two markers left by killed waiters count as 0."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    _slot_waiter("r-dead1", pid=999991)
    _slot_waiter("r-dead2", pid=999992)
    [implement] = _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT)])

    runs_lane.tick()

    assert runs_lane.launched == [implement]


def test_a_held_task_file_starts_from_a_fresh_farmd_process(runs_lane, monkeypatch):
    """Guardrail 4: the queue file is the only state a hold has. It is left
    byte-for-byte in queue/runs, and a newly started farmd process (a restart)
    launches it on its first tick with room."""
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "2")
    first = _slot_waiter("r-1")
    _slot_waiter("r-2")
    [implement] = _queue_runs(runs_lane.runs_dir, [("hz-1", IMPLEMENT)])
    before = implement.read_bytes()
    runs_lane.tick()
    assert runs_lane.launched == []
    assert implement.read_bytes() == before

    first.unlink()
    script = (
        "import sys\n"
        "from pathlib import Path\n"
        "from farm import farmd\n"
        "launched = []\n"
        "farmd._ephemeral_sessions = lambda: []\n"
        "farmd._claim_and_launch = lambda path, runs_dir, repo_root: launched.append(path.name)\n"
        "farmd._dispatch_runs_lane(Path(sys.argv[1]), Path('.'))\n"
        "print(','.join(launched))\n"
    )
    # The other waiter stays live because this test process holds its pid.
    out = subprocess.run(
        [sys.executable, "-c", script, str(runs_lane.runs_dir)],
        cwd=REPO_ROOT,
        env={**os.environ, "PYTHONPATH": str(REPO_ROOT)},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip().splitlines()[-1] == implement.name
