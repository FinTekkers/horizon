"""HZ-1056 unit cases: the agent's code fingerprint, the drain checks in the
agent loop, and farmd's relaunch guards. farm/tests/test_agent_relaunch_on_deploy.py
runs the same paths end to end on a real farmd.

R10  fingerprint() keeps a path's first hash; a module first imported after
     its file changed records LATE, and changed() reports both (metric 1).
R11  another FARM_HOME's agent session is never drained or killed (guardrail 3).
R12  no launch, from the watchdog's revive or /farm/start's, replaces a
     session while it drains (guardrail 2).
R13  a forced stop fails only the stopped agent's claimed turns (guardrail 2).
R14  with a drain requested, neither a WhatsApp message nor a web turn is
     claimed (guardrail 4).
Metric 5 a web agent kept on unchanged code keeps proposing change sets with
     the credential an older boot minted; a relaunch retires it.
Metric 2 a draining web agent's in-flight turn still proposes its change set
     with that credential; the drain's end retires it."""

import json
import os
import signal
import subprocess
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from farm import agent_version, farmd
from farm import concierge_agent as ca
from farm import project_agent_inbox as inbox
from farm.config import STATE_DIR, ensure_dirs
from wa_fakes import FakeTransport

SESSION = farmd.AGENT_SESSION
KEYS = (agent_version.WEB, agent_version.WHATSAPP)


def _forget():
    for key in KEYS:
        agent_version.clear_drain(key)
        agent_version.version_file(key).unlink(missing_ok=True)


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    ensure_dirs()
    _forget()
    monkeypatch.setattr(farmd, "_agent_code", {"deployed_commit": None})
    monkeypatch.setattr(
        farmd,
        "_agents",
        {
            session: {"key": key, "confirmed_pid": None, "state": agent_version.STATE_CURRENT, "drain_started_at": None, "kept_secret_sha256": None}
            for session, key in ((farmd.AGENT_SESSION, agent_version.WEB), (farmd.CONCIERGE_SESSION, agent_version.WHATSAPP))
        },
    )
    yield
    _forget()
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
    web, whatsapp = KEYS
    agent_version.write_version(web, "a" * 40, {"/x.py": "h"}, 12.5, "s" * 64)
    assert agent_version.read_version(web) == {
        "pid": os.getpid(),
        "commit": "a" * 40,
        "started_at": 12.5,
        "fingerprint": {"/x.py": "h"},
        "secret_sha256": "s" * 64,
    }
    assert agent_version.read_version(whatsapp) is None, "each process has its own record"
    agent_version.version_file(web).write_text("{not json")
    assert agent_version.read_version(web) is None


def test_a_drain_file_names_one_pid_of_one_process():
    web, whatsapp = KEYS
    agent_version.request_drain(web, os.getpid() + 1)
    assert not agent_version.drain_requested(web, os.getpid()), "a file for another pid is ignored"
    agent_version.request_drain(web, os.getpid())
    assert agent_version.drain_requested(web, os.getpid())
    assert not agent_version.drain_requested(whatsapp, os.getpid())
    agent_version.clear_drain(web)
    assert not agent_version.drain_requested(web, os.getpid())


def test_the_credential_is_recorded_hashed_never_as_its_value():
    agent_version.Loaded(agent_version.WEB, secret="the-agent-secret")
    raw = agent_version.version_file(agent_version.WEB).read_text()
    assert "the-agent-secret" not in raw
    assert json.loads(raw)["secret_sha256"] == agent_version.secret_digest("the-agent-secret")
    assert agent_version.secret_digest("") is None


# ---- R11 ----


def test_r11_another_farm_homes_agent_session_is_never_drained_or_killed(fake_tmux, monkeypatch, tmp_path):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "running")
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    other = subprocess.Popen(["sleep", "30"], env={**os.environ, "FARM_HOME": str(tmp_path / "other-farm")})
    try:
        _wait_environ(other.pid)
        for session in (farmd.AGENT_SESSION, farmd.CONCIERGE_SESSION):
            fake_tmux.sessions.add(session)
            fake_tmux.pane_pids[session] = [other.pid]
            fake_tmux.calls.clear()

            farmd._reconcile_agent_code(session)

            assert not agent_version.drain_file(farmd._agents[session]["key"]).exists()
            assert farmd._agents[session]["state"] == agent_version.STATE_CURRENT
            assert session in fake_tmux.sessions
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


@pytest.mark.parametrize("session", [farmd.AGENT_SESSION, farmd.CONCIERGE_SESSION])
def test_r12_no_launch_replaces_a_session_while_it_drains(fake_tmux, monkeypatch, session):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", True)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    other = farmd.CONCIERGE_SESSION if session == farmd.AGENT_SESSION else farmd.AGENT_SESSION
    fake_tmux.sessions.update({session, other})
    farmd._agents[session]["state"] = agent_version.STATE_DRAINING
    fake_tmux.calls.clear()
    launch = farmd._agent_launchers()[session]

    assert launch() is False
    # /farm/start's launch path.
    monkeypatch.setattr(farmd, "_persist_state", lambda: None)
    monkeypatch.setitem(farmd.state, "status", "starting")
    farmd._start_async({"id": 1, "name": "FinTekkers"}, [], None)
    # The watchdog's revive, with the session gone mid-drain.
    fake_tmux.sessions.discard(session)
    monkeypatch.setattr(farmd, "_poll_jobs", lambda: None)
    test_thread, real_sleep, slept = farmd.threading.current_thread(), time.sleep, []

    def one_pass(seconds):
        if farmd.threading.current_thread() is not test_thread:
            return real_sleep(seconds)
        if slept:
            raise StopIteration
        slept.append(seconds)

    monkeypatch.setattr(farmd.time, "sleep", one_pass)
    with pytest.raises(StopIteration):
        farmd._watchdog()

    assert session not in [c[c.index("-s") + 1] for c in fake_tmux.calls if c[0] == "new-session"]
    assert not [c for c in fake_tmux.calls if c[0] == "kill-session" and c[-1] == f"={session}"]
    # Once the drain ends, its thread relaunches.
    fake_tmux.calls.clear()
    assert launch(after_drain=True) is True
    assert [c[c.index("-s") + 1] for c in fake_tmux.calls if c[0] == "new-session"] == [session]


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

    farmd._force_stop_agent(SESSION, 424242)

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


def test_r13_a_forced_stop_kills_the_panes_before_anything_else(fake_tmux, monkeypatch):
    """HZ-1139: the panes get SIGKILL before any other pid gets a signal —
    tmux wakes a frozen pane, so freezing them lets the agent see its model
    die. The whole tree is collected before the first signal."""
    panes = [424242, 424243]
    children = {424242: [515151], 424243: [515152, 515153]}
    calls: list = []

    def pane_pids(session):
        calls.append(("pane_pids", session))
        return list(panes)

    def descendants(pid):
        calls.append(("descendants", pid))
        return list(children.get(pid, []))

    def kill(pid, sig):
        calls.append(("kill", pid, sig))

    monkeypatch.setattr(farmd.tmux_mgr, "pane_pids", pane_pids)
    monkeypatch.setattr(farmd.pause, "descendants", descendants)
    monkeypatch.setattr(farmd.os, "kill", kill)
    fake_tmux.sessions.add(SESSION)

    farmd._force_stop_agent(SESSION, None)

    kinds = [c[0] for c in calls]
    first_kill = kinds.index("kill")
    assert kinds[:first_kill] == ["pane_pids", "descendants", "descendants"]
    assert "pane_pids" not in kinds[first_kill:] and "descendants" not in kinds[first_kill:]
    kills = [c[1:] for c in calls if c[0] == "kill"]
    assert kills[:2] == [(424242, signal.SIGKILL), (424243, signal.SIGKILL)]
    rest = kills[2:]
    assert sorted(pid for pid, sig in rest if sig == signal.SIGSTOP) == [515151, 515152, 515153]
    assert sorted(pid for pid, sig in rest if sig == signal.SIGKILL) == [515151, 515152, 515153]
    stops = [i for i, (_, sig) in enumerate(rest) if sig == signal.SIGSTOP]
    kill_sigs = [i for i, (_, sig) in enumerate(rest) if sig == signal.SIGKILL]
    assert max(stops) < min(kill_sigs), "the rest is frozen before its final kill"
    assert SESSION not in fake_tmux.sessions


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

    # The WhatsApp concierge and the web agent each read their own drain file.
    monkeypatch.setitem(ca.RUNNING, "key", agent_version.WHATSAPP)
    agent_version.request_drain(agent_version.WHATSAPP, os.getpid())
    assert ca.poll_messages_once(transport, state, "http://127.0.0.1:9", "http://127.0.0.1:9") == 0
    monkeypatch.setitem(ca.RUNNING, "key", agent_version.WEB)
    agent_version.request_drain(agent_version.WEB, os.getpid())
    assert ca.poll_inbox_once(state, "http://127.0.0.1:9", "http://127.0.0.1:9") == 0

    assert ran == []
    assert state.cursor == 0 and state.processed == [], "the message stays for the relaunched agent"
    assert inbox.status(1, turn_id)["status"] == "pending"
    assert json.loads((inbox.INBOX_DIR / "1" / f"{turn_id}.json").read_text())["status"] == "pending"

    # Positive control: with no drain, both are taken.
    _forget()
    monkeypatch.setattr(ca, "sender_allowed", lambda jid: True)
    ca.poll_messages_once(transport, state, "http://127.0.0.1:9", "http://127.0.0.1:9")
    ca.poll_inbox_once(state, "http://127.0.0.1:9", "http://127.0.0.1:9")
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


def test_agent_status_reads_not_running_with_no_agent(fake_tmux, monkeypatch):
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", True)
    farmd._agent_code["deployed_commit"] = "c" * 40
    status = farmd.farm_status()["agent"]
    assert status["state"] == agent_version.STATE_NOT_RUNNING
    assert status["match"] is False
    assert status["deployed_commit"] == "c" * 40
    assert status["whatsapp"]["state"] == agent_version.STATE_NOT_RUNNING
    monkeypatch.setattr(farmd.farm_config, "FARM_WA_ENABLED", False)
    assert farmd.farm_status()["agent"]["whatsapp"] is None


# ---- Metric 5: the kept web agent's credential ----


def test_metric_5_a_kept_web_agent_keeps_its_credential_until_it_is_relaunched(fake_tmux, monkeypatch):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    monkeypatch.setattr(farmd, "_session_in_this_farm", lambda name: True)
    monkeypatch.setattr(farmd, "_relay_to_server", lambda *a, **k: {"ok": True})
    client = TestClient(farmd.app)

    def propose(secret):
        return client.post("/internal/projects/1/change-sets", json={"title": "t"}, headers={"x-farm-agent-secret": secret}).status_code

    # The agent an older boot launched: its credential is not this boot's.
    agent_version.Loaded(agent_version.WEB, secret="older-boot-secret")
    fake_tmux.sessions.add(SESSION)
    fake_tmux.pane_pids[SESSION] = [os.getpid()]
    assert propose("older-boot-secret") == 401, "not before farmd confirmed the agent"

    farmd._reconcile_agent_code(SESSION)

    assert farmd._agents[SESSION]["confirmed_pid"] == os.getpid(), "unchanged code is kept, not drained"
    assert not agent_version.drain_file(agent_version.WEB).exists()
    assert not [c for c in fake_tmux.calls if c[0] in ("kill-session", "new-session")]
    assert propose("older-boot-secret") == 200
    assert propose(farmd.farm_config.FARM_AGENT_SECRET) == 200
    assert propose("a-guess") == 401

    # Any relaunch gives the new process this boot's credential only.
    assert farmd._maybe_launch_agent() is True
    assert propose("older-boot-secret") == 401
    assert propose(farmd.farm_config.FARM_AGENT_SECRET) == 200


def test_metric_2_a_draining_web_agent_proposes_its_in_flight_change_set_until_the_drain_ends(fake_tmux, monkeypatch, tmp_path):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "project", {"id": 1, "name": "FinTekkers"})
    monkeypatch.setattr(farmd, "_session_in_this_farm", lambda name: True)
    monkeypatch.setattr(farmd, "_relay_to_server", lambda *a, **k: {"ok": True})
    drain = farmd._drain_agent
    monkeypatch.setattr(farmd, "_drain_agent", lambda *a: None)
    client = TestClient(farmd.app)

    def propose(secret):
        return client.post("/internal/projects/1/change-sets", json={"title": "t"}, headers={"x-farm-agent-secret": secret}).status_code

    # The agent an older boot launched, mid-turn, on code a deploy then changed.
    code = tmp_path / "agent_code.py"
    code.write_text("A = 1\n")
    fp = agent_version.fingerprint(files=(code,))
    agent_version.write_version(agent_version.WEB, None, fp, time.time(), agent_version.secret_digest("older-boot-secret"))
    code.write_text("A = 2\n")
    fake_tmux.sessions.add(SESSION)
    fake_tmux.pane_pids[SESSION] = [os.getpid()]

    farmd._reconcile_agent_code(SESSION)

    assert farmd._agents[SESSION]["state"] == agent_version.STATE_DRAINING
    assert propose("older-boot-secret") == 200, "the turn it finishes still proposes its change set"
    assert propose("a-guess") == 401

    # It finished and exited: the relaunched agent holds this boot's credential only.
    fake_tmux.sessions.discard(SESSION)
    drain(SESSION, os.getpid(), 0)
    assert farmd._agents[SESSION]["state"] == agent_version.STATE_CURRENT
    assert propose("older-boot-secret") == 401
    assert propose(farmd.farm_config.FARM_AGENT_SECRET) == 200


def test_a_web_agent_that_recorded_no_credential_is_drained_not_kept(fake_tmux, monkeypatch):
    monkeypatch.setattr(farmd.farm_config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setattr(farmd, "_session_in_this_farm", lambda name: True)
    monkeypatch.setattr(farmd, "_drain_agent", lambda *a: None)
    fake_tmux.sessions.add(SESSION)
    fake_tmux.pane_pids[SESSION] = [os.getpid()]
    for recorded in (None, 12345, "not-a-sha256"):
        farmd._agents[SESSION]["state"] = agent_version.STATE_CURRENT
        agent_version.clear_drain(agent_version.WEB)
        agent_version.write_version(agent_version.WEB, None, agent_version.fingerprint(files=(__file__,)), time.time(), recorded)

        farmd._reconcile_agent_code(SESSION)

        assert farmd._agents[SESSION]["state"] == agent_version.STATE_DRAINING, recorded
        assert farmd._agents[SESSION]["kept_secret_sha256"] is None
        assert agent_version.drain_requested(agent_version.WEB, os.getpid())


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
