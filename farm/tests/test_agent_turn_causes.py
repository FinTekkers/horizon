"""HZ-1057: a failed Agent-screen turn stores a stable cause code.

Each cause is injected where it really happens: farmd or the Horizon server
answering 502/503 over real HTTP (a deploy), a refused port, a snapshot read
that times out, run_agent raising, a reply that will not parse twice, and a
turn left past the 600 s pending limit. The turn file must then carry the
cause's code in `errorCode` and its fixed CAUSE_TEXT in `error` — never the
generic "the agent hit an error", never exception text.

conftest hard-assigns FARM_HOME, STATE_DIR and the secrets before any farm
import, so nothing here reaches the real farm; this file spawns no process.
"""

import copy
import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from fastapi.responses import JSONResponse

from farm import concierge_agent as ca
from farm import farmd, project_agent_inbox as inbox
from farm.agent_runner import AgentError
from test_project_agent import HZ, PROPOSE, SNAP, clean_state, hubs, state_of, stub, web_turn  # noqa: F401 — fixtures

GENERIC = "the agent hit an error"
SECRET_TOKEN = "sk-test-4f9a2b7c1d0e"
REAL_FETCH_SNAPSHOT = ca.fetch_snapshot
TRACEBACK = 'Traceback (most recent call last):\n  File "/srv/farm/agent_runner.py", line 412, in run_agent'


class StatusServer:
    """Answers every GET with answer(path) -> (status, body) and records it."""

    def __init__(self, answer):
        self.paths = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                server.paths.append(self.path)
                status, body = answer(self.path)
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                server.paths.append(f"POST {self.path}")
                self.send_response(500)
                self.end_headers()

        self._http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self._http.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self._http.server_port}"

    def close(self):
        self._http.shutdown()
        self._http.server_close()


@pytest.fixture
def servers():
    made = []

    def make(answer):
        made.append(StatusServer(answer))
        return made[-1]

    yield make
    for s in made:
        s.close()


def refused_url():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    return f"http://127.0.0.1:{port}"


def stored(turn_id, project_id=HZ):
    return json.loads((inbox.INBOX_DIR / str(project_id) / f"{turn_id}.json").read_text())


def age(turn_id, seconds, project_id=HZ):
    path = inbox.INBOX_DIR / str(project_id) / f"{turn_id}.json"
    turn = json.loads(path.read_text())
    turn["queuedAt"] -= seconds
    path.write_text(json.dumps(turn))


def assert_cause(turn_id, code):
    turn = stored(turn_id)
    assert turn["status"] == "failed"
    assert turn["errorCode"] == code
    assert turn["error"] == inbox.CAUSE_TEXT[code]
    assert GENERIC not in json.dumps(turn)
    status = inbox.status(HZ, turn_id)
    assert (status["status"], status["errorCode"], status["error"]) == ("failed", code, inbox.CAUSE_TEXT[code])


def run_turn(turn_id, farmd_url):
    turn = next(t for t in inbox.pending() if t["turnId"] == turn_id)
    ca.process_turn(turn, state_of(), farmd_url, farmd_url)


class Model:
    """Stands in for run_agent: each call takes the next answer — a reply
    text, or an exception to raise."""

    def __init__(self, monkeypatch, *answers):
        self.calls = 0
        self.answers = list(answers)
        monkeypatch.setattr(ca, "run_agent", self)

    def __call__(self, prompt, **kwargs):
        self.calls += 1
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, BaseException):
            raise answer
        return {"result": answer, "session_id": f"sess-{self.calls}"}


def serve_snapshot(monkeypatch):
    monkeypatch.setattr(ca, "fetch_snapshot", lambda farmd_url=ca.FARMD: copy.deepcopy(SNAP))


def raise_from_snapshot(monkeypatch, exc):
    def fetch(farmd_url=ca.FARMD):
        raise exc

    monkeypatch.setattr(ca, "fetch_snapshot", fetch)


def farmd_relaying_to(server_url, monkeypatch, servers):
    """A stub farmd whose /internal/snapshot is farmd's real relay, pointed
    at a Horizon server stub."""
    monkeypatch.setattr(farmd, "HORIZON_URL", server_url)

    def answer(path):
        res = farmd.internal_snapshot("agent")
        return (res.status_code, json.loads(res.body)) if isinstance(res, JSONResponse) else (200, res)

    return servers(answer)


# ---- metric 1: each cause stores its own code and text ----


@pytest.mark.parametrize("status", [502, 503])
def test_metric_1_and_3_farmd_answering_502_or_503_stores_agent_not_running(monkeypatch, servers, status):
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    down = servers(lambda path: (status, {"error": "deploying"}))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, down.url)

    assert down.paths == ["/internal/snapshot?scope=agent"]
    assert_cause(turn_id, inbox.AGENT_NOT_RUNNING)


@pytest.mark.parametrize("status", [502, 503])
def test_metric_3_the_horizon_server_answering_502_or_503_through_farmd_stores_agent_not_running(monkeypatch, servers, status):
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    server = servers(lambda path: (status, {"error": "deploying"}))
    relay = farmd_relaying_to(server.url, monkeypatch, servers)
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, relay.url)

    assert server.paths == ["/api/farm/snapshot?scope=agent"]
    assert_cause(turn_id, inbox.AGENT_NOT_RUNNING)


def test_metric_3_a_refused_connection_to_farmd_stores_agent_not_running(monkeypatch):
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, refused_url())

    assert_cause(turn_id, inbox.AGENT_NOT_RUNNING)


def test_metric_3_a_connect_timeout_is_agent_not_running_not_snapshot_timeout(monkeypatch):
    # ConnectTimeout is an httpx.TimeoutException; a farmd that never accepts
    # the connection is down, not slow, so it is checked first.
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    raise_from_snapshot(monkeypatch, httpx.ConnectTimeout("connect timed out"))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, refused_url())

    assert_cause(turn_id, inbox.AGENT_NOT_RUNNING)


def test_metric_1_a_snapshot_read_timeout_stores_snapshot_timeout(monkeypatch):
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    raise_from_snapshot(monkeypatch, httpx.ReadTimeout("read timed out"))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, refused_url())

    assert_cause(turn_id, inbox.SNAPSHOT_TIMEOUT)


def test_metric_1_run_agent_failing_stores_model_error(monkeypatch, stub, hubs):
    serve_snapshot(monkeypatch)
    Model(monkeypatch, AgentError("provider overloaded"))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, stub.url)

    assert_cause(turn_id, inbox.MODEL_ERROR)


def test_metric_1_a_reply_that_will_not_parse_twice_stores_invalid_reply(monkeypatch, stub, hubs):
    serve_snapshot(monkeypatch)
    model = Model(monkeypatch, "I am not JSON at all")
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, stub.url)

    assert model.calls == 2  # the reply and its one lossless retry
    assert_cause(turn_id, inbox.INVALID_REPLY)


def test_metric_1_a_model_failure_on_the_parse_retry_stays_model_error(monkeypatch, stub, hubs):
    serve_snapshot(monkeypatch)
    model = Model(monkeypatch, "I am not JSON at all", AgentError("provider cut off"))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, stub.url)

    assert model.calls == 2
    assert_cause(turn_id, inbox.MODEL_ERROR)


def test_metric_1_a_disabled_project_stores_agent_not_running(monkeypatch, stub):
    serve_snapshot(monkeypatch)
    Model(monkeypatch, json.dumps({"reply": "never asked"}))
    turn_id = web_turn(4, "Anything for Ledger?")  # Ledger is disabled in the fixture

    turn = next(t for t in inbox.pending() if t["turnId"] == turn_id)
    ca.process_turn(turn, state_of(), stub.url, stub.url)

    assert stored(turn_id, 4)["errorCode"] == inbox.AGENT_NOT_RUNNING


@pytest.mark.parametrize("claimed", [False, True], ids=["pending_turn", "claimed_turn"])
def test_metric_1_the_sweep_stores_no_reply_past_600_s_and_leaves_599_s_alone(monkeypatch, claimed):
    Model(monkeypatch, AgentError("never asked"))
    raise_from_snapshot(monkeypatch, AssertionError("an expired turn is never run"))
    old, young = web_turn(HZ, "anyone there?"), web_turn(HZ, "still waiting")
    if claimed:
        inbox.claim(HZ, old)
        inbox.claim(HZ, young)
    age(old, inbox.PENDING_LIMIT_S + 1)
    age(young, inbox.PENDING_LIMIT_S - 1)

    ran = ca.poll_inbox_once(state_of(), refused_url(), refused_url()) if claimed else inbox.expire_stale()

    if claimed:
        assert ran == 0  # a claimed turn is never pending again
    else:
        assert ran == 1
    assert_cause(old, inbox.NO_REPLY)
    assert stored(young)["status"] == ("claimed" if claimed else "pending")
    assert stored(young)["errorCode"] is None


def test_guardrail_1_done_wins_over_the_sweep(monkeypatch):
    turn_id = web_turn(HZ, "slow one")
    inbox.claim(HZ, turn_id)
    age(turn_id, inbox.PENDING_LIMIT_S + 1)
    assert inbox.expire_stale() == 1

    inbox.finish(HZ, turn_id, "Late, but here.", [], None)

    status = inbox.status(HZ, turn_id)
    assert (status["status"], status["errorCode"], status["error"], status["reply"]) == ("done", None, None, "Late, but here.")
    assert inbox.cause_counts()[inbox.NO_REPLY] == 0


def test_fail_refuses_free_text():
    turn_id = web_turn(HZ, "hello")
    with pytest.raises(ValueError):
        inbox.fail(HZ, turn_id, "the agent hit an error; nothing was changed")
    assert stored(turn_id)["status"] == "pending"


# ---- metrics 2 and 5, guardrail 1: the 50-turn fixture run ----


def test_metrics_2_and_5_fifty_turns_ten_per_cause_store_no_generic_text_and_count_back(monkeypatch, servers, stub, hubs):
    down = servers(lambda path: (503, {"error": "deploying"}))
    injected = {code: [] for code in inbox.CAUSES}

    def inject(code):
        turn_id = web_turn(HZ, f"turn for {code}")
        injected[code].append(turn_id)
        if code == inbox.NO_REPLY:
            age(turn_id, inbox.PENDING_LIMIT_S + 1)
            ca.poll_inbox_once(state_of(), stub.url, stub.url)
            return
        if code == inbox.AGENT_NOT_RUNNING:
            monkeypatch.setattr(ca, "fetch_snapshot", REAL_FETCH_SNAPSHOT)
            farmd_url = down.url
        else:
            farmd_url = stub.url
            if code == inbox.SNAPSHOT_TIMEOUT:
                raise_from_snapshot(monkeypatch, httpx.ReadTimeout("read timed out"))
            else:
                serve_snapshot(monkeypatch)
        if code == inbox.INVALID_REPLY:
            Model(monkeypatch, "not JSON")
        else:
            Model(monkeypatch, AgentError("provider overloaded"))
        run_turn(turn_id, farmd_url)

    for _ in range(10):
        for code in inbox.CAUSES:
            inject(code)

    files = list((inbox.INBOX_DIR / str(HZ)).glob("t_*.json"))
    assert len(files) == 50
    assert not [f for f in files if GENERIC in f.read_text()]
    for code, turn_ids in injected.items():
        assert {stored(t)["errorCode"] for t in turn_ids} == {code}
    assert inbox.cause_counts() == {code: 10 for code in inbox.CAUSES}
    # Guardrail 1: no failed turn reached a change-set (or any other) write.
    assert stub.posts() == []
    assert [p for p in down.paths if p.startswith("POST")] == []


def test_metric_5_farmd_status_reports_the_counts(monkeypatch):
    for code in inbox.CAUSES:
        inbox.fail(HZ, web_turn(HZ, code), code)
    inbox.fail(HZ, web_turn(HZ, "again"), inbox.MODEL_ERROR)

    assert farmd.farm_status()["agent_turn_causes"] == {**{code: 1 for code in inbox.CAUSES}, inbox.MODEL_ERROR: 2}


def test_cause_counts_skips_a_corrupt_file_and_an_unknown_code():
    inbox.fail(HZ, web_turn(HZ, "one"), inbox.SNAPSHOT_TIMEOUT)
    (inbox.INBOX_DIR / str(HZ) / "t_corrupt1.json").write_text("{not json")
    odd = web_turn(HZ, "odd")
    path = inbox.INBOX_DIR / str(HZ) / f"{odd}.json"
    path.write_text(json.dumps({**stored(odd), "status": "failed", "errorCode": "made_up"}))

    assert inbox.cause_counts() == {**{code: 0 for code in inbox.CAUSES}, inbox.SNAPSHOT_TIMEOUT: 1}


# ---- guardrails 2 and 3 ----


def test_guardrail_2_a_secret_and_a_traceback_in_the_exception_never_reach_the_turn_file(monkeypatch, stub, hubs):
    serve_snapshot(monkeypatch)
    Model(monkeypatch, AgentError(f"auth failed for key {SECRET_TOKEN}\n{TRACEBACK}"))
    turn_id = web_turn(HZ, "Why did the check fail?")

    run_turn(turn_id, stub.url)

    raw = (inbox.INBOX_DIR / str(HZ) / f"{turn_id}.json").read_text()
    assert SECRET_TOKEN not in raw
    assert "Traceback" not in raw
    assert "agent_runner.py" not in raw
    assert stored(turn_id)["errorCode"] == inbox.MODEL_ERROR


def test_guardrail_3_a_turn_stored_before_hz_1057_loads_with_no_code():
    turn_id = web_turn(HZ, "from before")
    path = inbox.INBOX_DIR / str(HZ) / f"{turn_id}.json"
    old = {k: v for k, v in stored(turn_id).items() if k != "errorCode"}
    old.update(status="failed", error="the agent hit an error; nothing was changed")
    path.write_text(json.dumps(old))

    status = inbox.status(HZ, turn_id)

    assert (status["status"], status["errorCode"], status["error"]) == ("failed", None, "the agent hit an error; nothing was changed")
    assert inbox.cause_counts() == {code: 0 for code in inbox.CAUSES}


def test_a_web_turn_that_answers_still_proposes_once(monkeypatch, stub, hubs):
    # Unchanged success path: classification only touches the failure branch.
    serve_snapshot(monkeypatch)
    Model(monkeypatch, json.dumps({"reply": "Proposed.", "actions": [PROPOSE]}))
    turn_id = web_turn(HZ, "Tighten the HZ-12 metric")

    run_turn(turn_id, stub.url)

    status = inbox.status(HZ, turn_id)
    assert (status["status"], status["errorCode"]) == ("done", None)
    assert [p for p, _ in stub.posts()] == [f"/internal/projects/{HZ}/change-sets"]
