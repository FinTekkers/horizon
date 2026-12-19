"""HZ-1056 unit cases: the agent's code fingerprint, the drain checks in the
agent loop, and farmd's relaunch guards. farm/tests/test_agent_relaunch_on_deploy.py
runs the same paths end to end on a real farmd.

R10  fingerprint() keeps a path's first hash; a module first imported after
     its file changed records LATE, and changed() reports both (metric 1).
R11  another FARM_HOME's agent session is never drained or killed (guardrail 3).
R12  no launch, from the watchdog's revive or /farm/start's, replaces the
     session while it drains (guardrail 2).
R13  a forced stop fails only the stopped agent's claimed turns (guardrail 2).
R14  with a drain requested, neither a WhatsApp message nor a web turn is
     claimed (guardrail 4)."""

import json
import os
import subprocess
import time
from types import SimpleNamespace

import pytest

from farm import agent_version, farmd
from farm import concierge_agent as ca
from farm import project_agent_inbox as inbox
from farm.config import STATE_DIR, ensure_dirs
from wa_fakes import FakeTransport

SESSION = farmd.CONCIERGE_SESSION


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    ensure_dirs()
    agent_version.clear_drain()
    agent_version.VERSION_FILE.unlink(missing_ok=True)
    monkeypatch.setattr(farmd, "_agent", {"deployed_commit": None, "confirmed_pid": None, "state": agent_version.STATE_CURRENT, "drain_started_at": None})
    yield
    agent_version.clear_drain()
    agent_version.VERSION_FILE.unlink(missing_ok=True)
    for path in inbox.INBOX_DIR.glob("*/t_*.json"):
        path.unlink()


def _modules(*paths):
    return {f"m{i}": SimpleNamespace(__file__=str(p)) for i, p in enumerate(paths)}


# ---- R10 ----


def test_r10_a_loaded_hash_is_kept_and_a_late_import_of_a_changed_file_is_late(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_version, "REPO_ROOT", tmp_path)
    loaded, late, untouched = tmp_path / "loaded.py", tmp_path / "late.py", tmp_path / "untouched.py"
    loaded.write_text("A = 1\n")
    untouched.write_text("C = 1\n")
    outside = SimpleNamespace(__file__="/usr/lib/python3/dist-packages/x.py")
    first = agent_version.fingerprint(modules={**_modules(loaded), "x": outside})
    assert list(first) == [str(loaded)], "only repo modules are fingerprinted"
    started_at = time.time()

    # A deploy rewrites the loaded module, then the agent imports two more.
    time.sleep(0.01)
    loaded.write_text("A = 2\n")
    late.write_text("B = 2\n")
    os.utime(untouched, (started_at - 60, started_at - 60))
    later = agent_version.fingerprint(first, started_at, modules=_modules(loaded, late, untouched))

    assert later[str(loaded)] == first[str(loaded)], "a recorded path is never re-hashed"
    assert later[str(late)] == agent_version.LATE
    assert later[str(untouched)] == agent_version.rehash({str(untouched): ""})[str(untouched)]
    assert agent_version.changed(later) == sorted([str(loaded), str(late)])
    assert agent_version.changed({str(untouched): later[str(untouched)]}) == []


def test_a_data_file_the_agent_read_is_fingerprinted_like_a_module(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_version, "REPO_ROOT", tmp_path)
    prompt = tmp_path / "concierge.md"
    prompt.write_text("You are the project agent.\n")
    fp = agent_version.fingerprint(modules={}, files=(prompt,))
    assert agent_version.changed(fp) == []
    prompt.write_text("You are the project agent, v2.\n")
    assert agent_version.changed(fp) == [str(prompt.resolve())]


def test_r10_version_round_trip_and_a_corrupt_file_reads_none():
    agent_version.write_version("a" * 40, {"/x.py": "h"}, 12.5)
    assert agent_version.read_version() == {"pid": os.getpid(), "commit": "a" * 40, "started_at": 12.5, "fingerprint": {"/x.py": "h"}}
    agent_version.VERSION_FILE.write_text("{not json")
    assert agent_version.read_version() is None


def test_a_drain_file_names_one_pid():
    agent_version.request_drain(os.getpid() + 1)
    assert not agent_version.drain_requested(os.getpid()), "a file for another pid is ignored"
    agent_version.request_drain(os.getpid())
    assert agent_version.drain_requested(os.getpid())
    agent_version.clear_drain()
    assert not agent_version.drain_requested(os.getpid())


# ---- R11 ----


def test_r11_another_farm_homes_agent_session_is_never_drained_or_killed(fake_tmux, monkeypatch, tmp_path):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "running")
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    other = subprocess.Popen(["sleep", "30"], env={**os.environ, "FARM_HOME": str(tmp_path / "other-farm")})
    try:
        _wait_environ(other.pid)
        fake_tmux.sessions.add(SESSION)
        fake_tmux.pane_pids[SESSION] = [other.pid]
        fake_tmux.calls.clear()

        farmd._reconcile_agent_code()

        assert not agent_version.DRAIN_FILE.exists()
        assert farmd._agent["state"] == agent_version.STATE_CURRENT
        assert SESSION in fake_tmux.sessions
        assert not [c for c in fake_tmux.calls if c[0] in ("kill-session", "new-session")]
        assert other.poll() is None
    finally:
        other.kill()
        other.wait()


def _wait_environ(pid):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if open(f"/proc/{pid}/environ", "rb").read():
            return
        time.sleep(0.02)


# ---- R12 ----


def test_r12_no_launch_replaces_the_session_while_it_drains(fake_tmux, monkeypatch):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    fake_tmux.sessions.add(SESSION)
    farmd._agent["state"] = agent_version.STATE_DRAINING
    fake_tmux.calls.clear()

    assert farmd._maybe_launch_concierge() is False
    # /farm/start's launch path.
    monkeypatch.setattr(farmd, "_persist_state", lambda: None)
    monkeypatch.setitem(farmd.state, "status", "starting")
    farmd._start_async({"id": 1, "name": "FinTekkers"}, [], None)

    assert not [c for c in fake_tmux.calls if c[0] in ("kill-session", "new-session")]
    assert SESSION in fake_tmux.sessions
    # Once the drain ends, its thread relaunches.
    assert farmd._maybe_launch_concierge(after_drain=True) is True
    assert [c[c.index("-s") + 1] for c in fake_tmux.calls if c[0] == "new-session"] == [SESSION]


# ---- R13 ----


def test_r13_a_forced_stop_fails_only_the_stopped_agents_turns(fake_tmux):
    ours = inbox.enqueue(1, "ours", "web")
    theirs = inbox.enqueue(1, "theirs", "web")
    older = inbox.enqueue(1, "older agent", "web")
    waiting = inbox.enqueue(1, "not claimed", "web")
    inbox.claim(1, ours, {"pid": 424242, "commit": "a" * 40})
    inbox.claim(1, theirs, {"pid": 515151, "commit": "a" * 40})
    inbox.claim(1, older)
    fake_tmux.sessions.add(SESSION)

    farmd._force_stop_agent(424242)

    def raw(turn_id):
        return json.loads((inbox.INBOX_DIR / "1" / f"{turn_id}.json").read_text())

    assert raw(ours)["status"] == "failed"
    assert raw(ours)["error"] == farmd.DRAIN_KILLED_ERROR
    assert raw(older)["status"] == "failed"
    assert raw(theirs)["status"] == "claimed", "another agent's turn is left alone"
    assert raw(waiting)["status"] == "pending"
    assert SESSION not in fake_tmux.sessions
    assert inbox.status(1, ours)["status"] == "failed"
    assert [t["turnId"] for t in inbox.pending()] == [waiting]


# ---- R14 ----


def test_r14_a_drain_request_stops_whatsapp_and_web_claims(monkeypatch):
    for name in ("cursor", "processed"):
        (STATE_DIR / f"concierge-{name}-_hz1056.json").unlink(missing_ok=True)
        (STATE_DIR / f"concierge-{name}-_hz1056.txt").unlink(missing_ok=True)
    transport = FakeTransport()
    state = ca.ConciergeState("_hz1056", transport)
    transport.seed("what is left on HZ-12?")
    turn_id = inbox.enqueue(1, "What is left?", "web")
    ran = []
    monkeypatch.setattr(ca, "process_message", lambda *a, **k: ran.append("message"))
    monkeypatch.setattr(ca, "process_turn", lambda *a, **k: ran.append("turn"))
    agent_version.request_drain(os.getpid())

    assert ca.poll_messages_once(transport, state, "http://127.0.0.1:9", "http://127.0.0.1:9") == 0
    assert ca.poll_inbox_once(state, "http://127.0.0.1:9", "http://127.0.0.1:9") == 0

    assert ran == []
    assert state.cursor == 0 and state.processed == [], "the message stays for the relaunched agent"
    assert inbox.status(1, turn_id)["status"] == "pending"
    assert json.loads((inbox.INBOX_DIR / "1" / f"{turn_id}.json").read_text())["status"] == "pending"

    # Positive control: with no drain, both are taken.
    agent_version.clear_drain()
    monkeypatch.setattr(ca, "sender_allowed", lambda jid: True)
    ca.poll_messages_once(transport, state, "http://127.0.0.1:9", "http://127.0.0.1:9")
    assert ran == ["message", "turn"]
    for path in STATE_DIR.glob("concierge-*-_hz1056.*"):
        path.unlink()


def test_a_turn_is_claimed_with_the_agents_pid_and_commit_before_the_model_runs(monkeypatch):
    turn_id = inbox.enqueue(1, "hello", "web")
    monkeypatch.setitem(ca.RUNNING, "commit", "b" * 40)
    seen = []

    def snapshot(farmd_url):
        seen.append(json.loads((inbox.INBOX_DIR / "1" / f"{turn_id}.json").read_text()))
        raise RuntimeError("stop here")

    monkeypatch.setattr(ca, "fetch_snapshot", snapshot)
    ca.process_turn(inbox.pending()[0], SimpleNamespace(), "http://127.0.0.1:9", "http://127.0.0.1:9")
    assert seen[0]["status"] == "claimed"
    assert seen[0]["claimedBy"] == {"pid": os.getpid(), "commit": "b" * 40}


def test_agent_status_reads_not_running_with_no_agent(fake_tmux):
    farmd._agent["deployed_commit"] = "c" * 40
    status = farmd.farm_status()["agent"]
    assert status["state"] == agent_version.STATE_NOT_RUNNING
    assert status["match"] is False
    assert status["deployed_commit"] == "c" * 40


def test_repo_head_is_this_checkouts_commit_or_none(tmp_path):
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=agent_version.REPO_ROOT, capture_output=True, text=True).stdout.strip()
    assert agent_version.repo_head() == head
    assert agent_version.repo_head(tmp_path) is None


def test_repo_head_reads_a_packed_ref_without_running_git(tmp_path, monkeypatch):
    git = tmp_path / ".git"
    git.mkdir()
    (git / "HEAD").write_text("ref: refs/heads/main\n")
    (git / "packed-refs").write_text(f"# pack-refs with: peeled\n{'d' * 40} refs/heads/main\n")
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: pytest.fail("repo_head ran a subprocess"))
    assert agent_version.repo_head(tmp_path) == "d" * 40
