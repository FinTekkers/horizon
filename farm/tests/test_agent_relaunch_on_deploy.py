"""HZ-1056: a deploy that changes the agent's code relaunches the agent.

The agent here is the web project agent (farm-agent-_shared, HZ-1055), the
one that answers the Agent screen. The WhatsApp concierge follows the same
rule through the same farmd code; test_agent_version.py covers its guards.

Each test runs a real farmd subprocess, and the real agent it launches,
against real tmux (a private socket, never the host's server), in its own
FARM_HOME, from a throwaway git checkout of farm/ and domain/. A deploy is
a commit in that checkout and then what systemd's restart does under
KillMode=process: SIGKILL to farmd's pid alone, and a fresh farmd. The
agent's tmux session survives it, as it does in production.

The model is a fake: it records each call and sleeps when the turn asks
(SLEEP=<s>), so a turn can be in flight across the deploy. Turns go through
farmd's web routes, the ones the Agent screen's server routes call.

R1+R2  metric 1: a web turn after a deploy is answered by a new pid on the
       new HEAD, and /farm/status says current and matching.
R7     metric 5: a deploy that changes no module the agent loaded keeps its
       pid, writes no drain file, and reports the deployed commit.
R3-R5  metric 2: the in-flight turn ends done once on the old pid; mid-drain
       /farm/status says draining, no match; a turn queued during the drain
       is answered once, by the new pid.
R6     metric 3: a turn past the drain limit is failed, its model process is
       gone, and the agent is back within limit + 30s.
R8+R9  metric 3 and the KillMode must-cover: an agent from before HZ-1056
       (no version record, deaf to the drain) is replaced within limit +
       30s; a farm-run-* session and farmd itself keep running."""

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

from farm import config, tmux_mgr

pytestmark = pytest.mark.real_tmux

REPO_ROOT = Path(__file__).resolve().parents[2]
PROJECT = {"id": 1, "name": "FinTekkers"}
SNAPSHOT = {"projects": [{"id": 1, "name": "FinTekkers", "enabled": True, "repos": []}], "items": []}
SESSION = "farm-agent-_shared"
AGENT_MODULE = "farm/concierge_routing.py"
SECRET = {"x-farm-secret": config.SHARED_SECRET}
DRAIN_KILLED_ERROR = "No reply: the agent restarted for a deploy before this turn finished"

FAKE_MODEL = """#!{python}
import json, os, re, sys, time
prompt = sys.stdin.read()
tag = (re.search(r"TURN=(\\w+)", prompt) or [None, "?"])[1]
with open({calls!r}, "a") as f:
    f.write(json.dumps({{"tag": tag, "pid": os.getpid()}}) + "\\n")
naps = re.search(r"SLEEP=(\\d+)", prompt)
if naps:
    time.sleep(int(naps.group(1)))
print(json.dumps({{"type": "result", "result": json.dumps({{"reply": "answered " + tag, "actions": []}}), "session_id": "hz1056"}}))
"""


class StubServer:
    """The Horizon server: the agent's snapshot read, and 200 to any POST."""

    def __init__(self):
        class Handler(BaseHTTPRequestHandler):
            def _send(self, code, body):
                out = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_GET(self):
                if self.path.startswith("/api/farm/snapshot"):
                    self._send(200, SNAPSHOT)
                else:
                    self._send(404, {"error": "not_found"})

            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length") or 0))
                self._send(200, {"ok": True})

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_for(what, check, within_s):
    deadline = time.monotonic() + within_s
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.2)
    raise AssertionError(f"gave up waiting for {what} after {within_s}s")


def _alive(pid) -> bool:
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat[stat.rfind(")") + 2 :].split()[0] != "Z"


def _git(cwd, *args):
    return subprocess.run(
        ["git", "-c", "user.name=hz1056", "-c", "user.email=hz1056@example.invalid", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class Checkout:
    """The code farmd runs: farm/ and domain/ as they are in this worktree,
    committed to a throwaway repo. deploy() commits one more change."""

    def __init__(self, root: Path):
        self.root = root
        listed = _git(REPO_ROOT, "ls-files", "--cached", "--others", "--exclude-standard", "farm", "domain").splitlines()
        for rel in listed:
            src = REPO_ROOT / rel
            if rel.startswith("farm/tests/") or not src.is_file():
                continue
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(src.read_bytes())
            dst.chmod(src.stat().st_mode)
        _git(root, "init", "-q")
        _git(root, "add", "farm", "domain")
        _git(root, "commit", "-qm", "base")
        self.deploys = 0

    def head(self) -> str:
        return _git(self.root, "rev-parse", "HEAD")

    def deploy(self, rel: str) -> str:
        self.deploys += 1
        path = self.root / rel
        path.write_text(path.read_text() + f"\n# HZ-1056 test deploy {self.deploys}\n")
        _git(self.root, "commit", "-qam", f"deploy {self.deploys}")
        return self.head()


class Farm:
    def __init__(self, tmp: Path, stub: StubServer, drain_limit_s: int = 600):
        self.tmp = tmp
        self.home = tmp / "farm-home"
        (self.home / "state").mkdir(parents=True)
        # A farm already started for this project: farmd adopts it at boot.
        (self.home / "state" / "farmd-state.json").write_text(json.dumps({"project": PROJECT, "repos": []}))
        self.checkout = Checkout(tmp / "checkout")
        self.calls = tmp / "model-calls.jsonl"
        model = tmp / "fake-model"
        model.write_text(FAKE_MODEL.format(python=sys.executable, calls=str(self.calls)))
        model.chmod(0o755)
        self.proc: subprocess.Popen | None = None
        self.url = ""
        self.boots = 0
        # The inherited FARM_HOME is stripped and replaced: this farmd must
        # never see the suite's (or the host's) farm.
        self.env = {k: v for k, v in os.environ.items() if k != "FARM_HOME"}
        self.env.update(
            FARM_HOME=str(self.home),
            HORIZON_URL=stub.url,
            PYTHONPATH=str(self.checkout.root),
            FARM_AGENT_DISABLED="0",
            FARM_WA_ENABLED="0",
            FARM_WA_POLL_S="1",
            FARM_CLAUDE_BIN=str(model),
            FARM_RUNNER="subprocess",
            FARM_AGENT_DRAIN_LIMIT_S=str(drain_limit_s),
        )

    # -- farmd --

    def boot(self):
        self.boots += 1
        port = _free_port()
        self.url = f"http://127.0.0.1:{port}"
        log_path = self.tmp / f"farmd-{self.boots}.log"
        with open(log_path, "w") as log:
            self.proc = subprocess.Popen(
                [sys.executable, "-m", "farm.farmd"],
                cwd=str(self.checkout.root),
                env={**self.env, "FARM_PORT": str(port)},
                stdout=log,
                stderr=subprocess.STDOUT,
            )

        def up():
            if self.proc.poll() is not None:
                raise AssertionError(f"farmd exited at boot: {log_path.read_text()[-3000:]}")
            try:
                return httpx.get(f"{self.url}/farm/status", timeout=2).json().get("status") == "running"
            except httpx.HTTPError:
                return False

        _wait_for("farmd to come up running", up, 45)

    def restart(self):
        """KillMode=process: SIGKILL farmd's pid alone."""
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait(10)
        self.boot()

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGKILL)
            self.proc.wait(10)
        for call in self.model_calls():
            try:
                os.kill(call["pid"], signal.SIGKILL)
            except ProcessLookupError:
                pass

    def log(self) -> str:
        return "\n".join((self.tmp / f"farmd-{n}.log").read_text()[-3000:] for n in range(1, self.boots + 1))

    def agent(self) -> dict:
        return httpx.get(f"{self.url}/farm/status", timeout=10).json()["agent"]

    # -- the agent --

    def version(self) -> dict | None:
        try:
            return json.loads((self.home / "state" / "agent-code" / "agent-version.json").read_text())
        except (OSError, ValueError):
            return None

    def agent_pid(self, other_than=None, within_s=30) -> int:
        def running():
            v = self.version()
            pid = v and v.get("pid")
            return pid if pid and pid != other_than and _alive(pid) else None

        return _wait_for(f"an agent other than pid {other_than}", running, within_s)

    @property
    def drain_file(self) -> Path:
        return self.home / "state" / "agent-code" / "agent-drain"

    def model_calls(self) -> list[dict]:
        try:
            return [json.loads(line) for line in self.calls.read_text().splitlines()]
        except OSError:
            return []

    def calls_for(self, tag) -> list[dict]:
        return [c for c in self.model_calls() if c["tag"] == tag]

    # -- the Agent screen's routes --

    def ask(self, text) -> str:
        res = httpx.post(f"{self.url}/agent/projects/{PROJECT['id']}/messages", json={"text": text}, headers=SECRET, timeout=10)
        assert res.status_code == 202, res.text
        return res.json()["turnId"]

    def turn(self, turn_id) -> dict:
        return httpx.get(f"{self.url}/agent/projects/{PROJECT['id']}/messages/{turn_id}", headers=SECRET, timeout=10).json()

    def settled(self, turn_id, within_s=30) -> dict:
        return _wait_for(f"turn {turn_id} to settle", lambda: (t := self.turn(turn_id))["status"] != "pending" and t, within_s)

    def turn_file(self, turn_id) -> Path:
        return self.home / "state" / "project-agent" / str(PROJECT["id"]) / f"{turn_id}.json"

    def claimed_by(self, turn_id) -> dict:
        return json.loads(self.turn_file(turn_id).read_text()).get("claimedBy")


@pytest.fixture
def make_farm(tmp_path):
    stub = StubServer()
    farms = []

    def make(**kwargs):
        farm = Farm(tmp_path, stub, **kwargs)
        farms.append(farm)
        return farm

    try:
        yield make
    finally:
        for farm in farms:
            farm.stop()
        stub.close()


def test_metric_1_and_5_a_deploy_relaunches_the_agent_only_when_its_code_changed(make_farm):
    farm = make_farm()
    farm.boot()
    first = farm.agent_pid()
    old_head = farm.checkout.head()
    assert farm.version()["commit"] == old_head
    assert farm.settled(farm.ask("TURN=warm"))["status"] == "done"

    # R7 / metric 5: a deploy that touches no module the agent loaded.
    loaded = set(farm.version()["fingerprint"])
    untouched = "farm/task_driver.py"
    assert str((farm.checkout.root / untouched).resolve()) not in loaded
    assert str((farm.checkout.root / AGENT_MODULE).resolve()) in loaded
    second_head = farm.checkout.deploy(untouched)
    farm.restart()
    status = farm.agent()
    assert status["pid"] == first, f"the agent was relaunched for an unrelated deploy\n{farm.log()}"
    assert farm.version()["pid"] == first and _alive(first)
    assert not farm.drain_file.exists()
    assert status["state"] == "current"
    assert status["match"] is True
    assert status["commit"] == second_head
    assert status["started_commit"] == old_head
    assert status["deployed_commit"] == second_head

    # R1 + R2 / metric 1: a deploy that changes the agent's code.
    new_head = farm.checkout.deploy(AGENT_MODULE)
    farm.restart()
    relaunched = farm.agent_pid(other_than=first)
    assert not _alive(first)
    turn_id = farm.ask("TURN=after")
    answered = farm.settled(turn_id)
    assert answered["status"] == "done"
    assert answered["reply"] == "answered after"
    assert farm.claimed_by(turn_id) == {"pid": relaunched, "commit": new_head}
    status = farm.agent()
    assert (status["state"], status["match"], status["pid"]) == ("current", True, relaunched)
    assert status["commit"] == status["started_commit"] == status["deployed_commit"] == new_head


def test_metric_2_an_in_flight_turn_finishes_once_on_the_old_agent_before_the_relaunch(make_farm):
    farm = make_farm()
    farm.boot()
    old = farm.agent_pid()
    in_flight = farm.ask("TURN=inflight SLEEP=12")
    _wait_for("the model call to start", lambda: farm.calls_for("inflight"), 20)

    new_head = farm.checkout.deploy(AGENT_MODULE)
    farm.restart()
    assert farm.turn(in_flight)["status"] == "pending", "the deploy landed after the turn ended — host too slow for this test"
    # R3: mid-drain, the old agent is reported and does not match.
    status = farm.agent()
    assert (status["state"], status["match"], status["pid"]) == ("draining", False, old)
    # R4: a turn queued while the old agent drains.
    queued = farm.ask("TURN=queued")

    # R5: the in-flight turn completes on the old process, exactly once.
    done = farm.settled(in_flight, within_s=30)
    assert (done["status"], done["reply"]) == ("done", "answered inflight")
    assert farm.claimed_by(in_flight)["pid"] == old
    new = farm.agent_pid(other_than=old)
    assert farm.version()["started_at"] >= farm.turn_file(in_flight).stat().st_mtime, "the relaunch started before the turn finished"

    answered = farm.settled(queued)
    assert (answered["status"], answered["reply"]) == ("done", "answered queued")
    assert farm.claimed_by(queued) == {"pid": new, "commit": new_head}
    assert len(farm.calls_for("inflight")) == 1
    assert len(farm.calls_for("queued")) == 1
    status = farm.agent()
    assert (status["state"], status["match"], status["commit"]) == ("current", True, new_head)


def test_metric_3_a_turn_past_the_drain_limit_is_failed_and_the_agent_relaunches(make_farm):
    limit = 5
    farm = make_farm(drain_limit_s=limit)
    farm.boot()
    old = farm.agent_pid()
    stuck = farm.ask("TURN=stuck SLEEP=300")
    [call] = _wait_for("the model call to start", lambda: farm.calls_for("stuck"), 20)

    farm.checkout.deploy(AGENT_MODULE)
    farm.restart()
    booted = time.monotonic()
    new = farm.agent_pid(other_than=old, within_s=limit + 30)
    assert time.monotonic() - booted <= limit + 30

    failed = farm.settled(stuck, within_s=10)
    assert (failed["status"], failed["error"]) == ("failed", DRAIN_KILLED_ERROR)
    _wait_for("the stuck model process to be gone", lambda: not _alive(call["pid"]), 10)
    assert not _alive(old)

    follow_up = farm.ask("TURN=next")
    assert farm.settled(follow_up)["status"] == "done"
    assert farm.claimed_by(follow_up)["pid"] == new
    assert len(farm.calls_for("stuck")) == 1, "the failed turn ran again"
    assert farm.turn(stuck)["status"] == "failed"


def test_r8_r9_an_agent_from_before_hz1056_is_replaced_and_nothing_else_stops(make_farm):
    limit = 3
    farm = make_farm(drain_limit_s=limit)
    # Left by the previous farmd: an agent with no version record that never
    # reads the drain file, and a step run.
    tmux_mgr._tmux("new-session", "-d", "-s", SESSION, f"exec env FARM_HOME={farm.home} sleep 300")
    tmux_mgr._tmux("new-session", "-d", "-s", "farm-run-hz-1056-s9-a1", "exec sleep 300")
    [stale] = tmux_mgr.pane_pids(SESSION)
    [step_run] = tmux_mgr.pane_pids("farm-run-hz-1056-s9-a1")

    farm.boot()
    booted = time.monotonic()
    farmd_pid = farm.proc.pid
    farm.agent_pid(other_than=stale, within_s=limit + 30)
    assert time.monotonic() - booted <= limit + 30
    _wait_for("the stale agent to be gone", lambda: not _alive(stale), 10)

    # R9: only the agent was stopped.
    assert farm.proc.poll() is None and farm.proc.pid == farmd_pid
    assert tmux_mgr.session_exists("farm-run-hz-1056-s9-a1")
    assert tmux_mgr.pane_pids("farm-run-hz-1056-s9-a1") == [step_run] and _alive(step_run)
    status = farm.agent()
    assert (status["state"], status["match"]) == ("current", True)
