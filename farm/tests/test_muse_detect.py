"""HZ-1022: Muse binary detection with a readable refusal.

- Metric 1: with FARM_MUSE_BIN missing, muse.detect() reads off, and farmd's
  GET /farm/features (Farm health's source) lists Muse off with a reason that
  names FARM_MUSE_BIN and never the path.
- Metric 2: a step that needs a missing Muse, provider-locked or not, fails
  through step_agent.main() before any spawn: Muse's, Claude's or any
  subprocess. The posted error and the log name FARM_MUSE_BIN, and carry no
  "muse binary not found", no traceback, no path and no reason tag.
- Metric 3: with a real, runnable fake binary and the real lookup, Muse runs
  once on today's model.
- Metric 4: detect() and the health route start no subprocess, and with Muse
  missing farmd still claims a queued step and starts its session.
- Guardrails: FARM_MUSE_BIN unset leaves a Claude call untouched (no lookup);
  a refusal never falls back to Claude, and a retry onto Muse stops there; the
  provider's own backstop names FARM_MUSE_BIN, never the path.
"""

import json
import subprocess
import sys
import threading

import pytest
from fastapi.testclient import TestClient

from domain.py import providers as domain_providers
from farm import design_backend, farmd, step_agent
from farm import features as farm_features
from farm.agent_runner import AgentError, AgentModelUnavailableError, ProviderUnavailableError, run_agent
from farm.providers import claude, muse

LOCKED_LABEL = "Deploy the changes"
UNLOCKED_LABEL = "Plan options & trade-offs (pros / cons)"


def _task(run_id: int, index: int, label: str) -> dict:
    return {
        "run_id": run_id,
        "attempt": 1,
        "item": {
            "id": "T-1022",
            "title": "Test item",
            "desc": "Deliver the thing",
            "metric": "It works",
            "guardrails": "",
            "priority": "Medium",
            "repo": "acme/demo",
            "issue": 42,
        },
        "step": {"index": index, "label": label, "agent": "Eng"},
        "artifacts": [],
        "feedback": [],
    }


@pytest.fixture
def spawns(monkeypatch):
    """Records every spawn this test's thread (or a feature-detect thread)
    makes: Muse's _stream, Claude's run, subprocess.run and subprocess.Popen.
    Other threads (farmd's own loops) pass through untouched. Each recorded
    call raises, so a spawn can never quietly succeed."""
    calls: list[str] = []
    test_thread = threading.current_thread()

    def watch(name, real):
        def spawn(*args, **kwargs):
            me = threading.current_thread()
            if real is not None and me is not test_thread and not me.name.startswith("feature-detect-"):
                return real(*args, **kwargs)
            calls.append(name)
            raise AssertionError(f"{name} spawned")

        return spawn

    monkeypatch.setattr(muse, "_stream", watch("muse._stream", None))
    monkeypatch.setattr(claude, "run", watch("claude.run", None))
    monkeypatch.setattr(subprocess, "run", watch("subprocess.run", subprocess.run))
    monkeypatch.setattr(subprocess, "Popen", watch("subprocess.Popen", subprocess.Popen))
    return calls


def _features_body(monkeypatch) -> tuple[dict, str]:
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    monkeypatch.setattr(farm_features, "_inflight", {})
    monkeypatch.setattr(farm_features, "_snapshot", {"features": [], "detectedAt": None})
    farm_features.refresh(detects={"muse": muse.detect})
    res = TestClient(farmd.app, client=("127.0.0.1", 50000)).get("/farm/features")
    assert res.status_code == 200
    return res.json(), res.text


# ---- metric 1 ----


def test_missing_binary_detects_off_and_health_shows_reason(muse_missing):
    ok, reason = muse.detect()
    assert ok is False
    assert reason and "FARM_MUSE_BIN" in reason
    assert muse_missing not in reason


def test_farmd_health_route_lists_muse_off_with_a_reason_and_no_path(muse_missing, monkeypatch):
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    monkeypatch.setattr(farm_features, "_inflight", {})
    monkeypatch.setattr(farm_features, "_snapshot", {"features": [], "detectedAt": None})
    farm_features.refresh()
    res = TestClient(farmd.app, client=("127.0.0.1", 50000)).get("/farm/features")
    assert res.status_code == 200
    [row] = [r for r in res.json()["features"] if r["id"] == "muse"]
    assert row["state"] == "off"
    assert row["reason"] and "FARM_MUSE_BIN" in row["reason"]
    assert muse_missing not in res.text and "/home/" not in res.text


# ---- metric 2 ----


@pytest.mark.parametrize("label, index, locked", [(UNLOCKED_LABEL, 4, False), (LOCKED_LABEL, 14, True)])
def test_missing_muse_fails_before_spawn(label, index, locked, muse_missing, spawns, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("FARM_PROVIDER", "muse")
    posted: list[dict] = []
    monkeypatch.setattr(step_agent, "post_result", posted.append)
    task_file = tmp_path / f"task-{index}.json"
    task_file.write_text(json.dumps(_task(1022 + index, index, label)))
    monkeypatch.setattr(sys, "argv", ["step_agent", "--task", str(task_file)])

    assert step_agent.main() == 0

    assert spawns == []
    [result] = posted
    assert result["ok"] is False
    assert "reason" not in result
    error = result["error"]
    assert "FARM_MUSE_BIN" in error
    if locked:
        assert "provider-locked" in error
    log = capsys.readouterr().out
    assert "FARM_MUSE_BIN" in log
    for text in (error, log):
        assert "muse binary not found" not in text
        assert "Traceback" not in text
        assert muse_missing not in text


# ---- metric 3 ----


def test_real_lookup_runs_muse_once_on_todays_model(muse_real_lookup, tmp_path, monkeypatch):
    fake = tmp_path / "bin" / "muse"
    fake.parent.mkdir()
    fake.write_text("#!/bin/sh\nexit 0\n")
    fake.chmod(0o755)
    monkeypatch.setattr(muse, "FARM_MUSE_BIN", str(fake))
    monkeypatch.setenv("FARM_PROVIDER", "muse")
    cmds = []

    def fake_stream(cmd, **kwargs):
        cmds.append(cmd)
        payload = json.dumps({"payload_type": "run.terminal.completed", "payload": {"terminal": "completed", "text": "hi", "command_id": "c-1"}})
        return subprocess.CompletedProcess(args=cmd, returncode=0, stdout=payload, stderr="")

    monkeypatch.setattr(muse, "_stream", fake_stream)

    reply = run_agent("say hi", agent="eng")

    assert len(cmds) == 1
    assert cmds[0][0] == str(fake)
    assert (reply["provider"], reply["model"]) == ("muse", domain_providers.default_model("muse"))


# ---- metric 4 ----


def test_detect_spawns_nothing(muse_missing, spawns, monkeypatch):
    assert muse.detect()[0] is False
    body, _ = _features_body(monkeypatch)
    assert [r["state"] for r in body["features"] if r["id"] == "muse"] == ["off"]
    assert spawns == []


def test_farmd_claims_a_queued_step_with_muse_missing(muse_missing, tmp_path, monkeypatch):
    launched = []
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd.tmux_mgr, "new_session", lambda name, *a, **k: launched.append(name))
    farmd.RUN_SESSIONS.pop("10224", None)
    runs_dir = tmp_path / "runs"
    runs_dir.mkdir()
    task = {**_task(10224, 4, UNLOCKED_LABEL), "project": {"id": 1, "name": "FinTekkers"}}
    task["item"]["id"] = "hz-1022"
    task_path = runs_dir / "10224.json"
    task_path.write_text(json.dumps(task))

    name = farmd._claim_and_launch(task_path, runs_dir, tmp_path)

    assert name == "farm-run-hz-1022-s4-a1"
    assert launched == [name]
    assert (runs_dir / "active" / "10224.json").exists()
    farmd.RUN_SESSIONS.pop("10224", None)


# ---- guardrails ----


def test_unset_muse_bin_leaves_claude_untouched(monkeypatch):
    monkeypatch.delenv("FARM_MUSE_BIN", raising=False)
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    monkeypatch.setattr(muse, "FARM_MUSE_BIN", "muse")
    lookups = []
    monkeypatch.setattr(muse, "_resolves", lambda: lookups.append(1) or False)
    models = []

    def fake_claude(prompt, **kwargs):
        models.append(kwargs.get("model"))
        return {"result": "ok", "session_id": "s-1"}

    monkeypatch.setattr(claude, "run", fake_claude)
    monkeypatch.setattr(claude, "assert_subscription_auth", lambda: None)

    reply = run_agent("hi", agent="eng")

    assert lookups == []
    assert reply["provider"] == "claude"
    assert reply["model"] == models[0]


def test_a_muse_refusal_never_falls_back_to_claude(muse_missing, spawns, monkeypatch):
    monkeypatch.setenv("FARM_PROVIDER", "muse")
    with pytest.raises(ProviderUnavailableError, match="FARM_MUSE_BIN"):
        run_agent("hi", agent="eng")
    assert spawns == []


def test_a_retry_onto_a_missing_muse_stops_there(muse_missing, monkeypatch):
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    monkeypatch.setattr(claude, "assert_subscription_auth", lambda: None)
    tried = []

    def unavailable(prompt, **kwargs):
        tried.append(kwargs.get("model"))
        raise AgentModelUnavailableError("model does not exist")

    monkeypatch.setattr(claude, "run", unavailable)
    muse_runs = []
    monkeypatch.setattr(muse, "_stream", lambda cmd, **k: muse_runs.append(cmd))

    with pytest.raises(ProviderUnavailableError, match="FARM_MUSE_BIN"):
        run_agent("hi", agent="eng")

    # Every Claude candidate once, then Muse's refusal ends the call: no
    # second Muse candidate, and no Muse spawn.
    assert len(tried) == len(set(tried)) >= 1
    assert muse_runs == []


def test_the_backstop_names_the_variable_not_the_path(muse_missing, monkeypatch):
    def not_found(cmd, **kwargs):
        raise FileNotFoundError(cmd[0])

    monkeypatch.setattr(muse, "_stream", not_found)
    with pytest.raises(AgentError) as raised:
        muse.run("hello")
    assert "FARM_MUSE_BIN" in str(raised.value)
    assert muse_missing not in str(raised.value)
