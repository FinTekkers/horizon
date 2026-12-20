"""HZ-1063: the project agent's read-only reads — the farm half.

A project turn's reply may ask for read_attempts, read_checks, read_events or
read_run_log. The script runs them through farmd with the turn's own project
id, then asks the same session again with "Read results:" — at most twice a
turn. Its one write stays propose_change_set; a WhatsApp reply that asks for a
read has it dropped, unrun.

The model is a recorder and farmd plus the Node server are StubHorizon (the
fixtures come from test_project_agent), so every request is real HTTP.
"""

import json

import pytest

from farm import concierge_agent as ca
from farm import config, farmd, project_agent_inbox as inbox
from test_project_agent import HZ, SNAP, US, clean_state, farmd_client, hubs, poll, poll_web, serve, state_of, web_turn  # noqa: F401
from wa_fakes import FakeTransport, StubHorizon

FAILED_ATTEMPTS = {"attempts": [{"attempt": 1, "runId": 811, "result": "Done"}, {"attempt": 2, "runId": 812, "result": "Checks failed"}]}
FAILED_CHECKS = {
    "runId": 812,
    "checks": [{"command": "npm test", "outcome": "fail", "exit": 1, "noReport": False}],
    "failingTests": [{"command": "npm test", "suite": "api", "test": "rejects bad PIN", "status": "fail"}],
}
READ_FAILED = [{"type": "read_attempts", "item_id": "HZ-12"}, {"type": "read_checks", "item_id": "HZ-12"}]
ANSWER = "HZ-12 failed on attempt 2 (run 812): npm test failed — rejects bad PIN."


class Model:
    """Stands in for run_agent: records each call and answers the next reply.
    A str reply is sent as is (to test the parse retry); a dict as JSON."""

    def __init__(self, monkeypatch, *replies):
        self.calls = []
        self.replies = list(replies)
        monkeypatch.setattr(ca, "run_agent", self)

    def __call__(self, prompt, **kwargs):
        self.calls.append({"prompt": prompt, **kwargs})
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        return {"result": reply if isinstance(reply, str) else json.dumps(reply), "session_id": f"sess-{len(self.calls)}"}


@pytest.fixture
def stub():
    reads = {(HZ, "HZ-12", "attempts"): FAILED_ATTEMPTS, (HZ, "HZ-12", "checks"): FAILED_CHECKS}
    s = StubHorizon(items=[{"id": it["id"]} for it in SNAP["items"]], reads=reads)
    yield s
    s.close()


# ---- metric 1 on the agent's path, and guardrail 1 ----


def test_metric_1_a_turn_reads_the_failed_attempt_and_check_then_answers_from_them(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Reading.", "actions": READ_FAILED}, {"reply": ANSWER})
    turn_id = web_turn(HZ, "Why did HZ-12 fail?")

    poll_web(stub)

    assert len(model.calls) == 2
    second = model.calls[1]
    assert second["prompt"].startswith("Read results:")
    assert '"runId": 812' in second["prompt"]
    assert '"command": "npm test", "outcome": "fail"' in second["prompt"]
    assert second["session_id"] == "sess-1", "the re-ask resumes the same session"
    status = inbox.status(HZ, turn_id)
    assert status["status"] == "done"
    assert status["reply"] == ANSWER
    reads = [p for (m, p, _b) in stub.requests if p.endswith(("/attempts", "/checks"))]
    assert reads == [f"/internal/projects/{HZ}/items/HZ-12/attempts", f"/internal/projects/{HZ}/items/HZ-12/checks"]


def test_a_fresh_turns_read_round_resumes_only_its_own_session(monkeypatch, serve, stub, hubs):
    """HZ-1061's fresh web turn resumes no saved session, so its re-ask goes
    to the session its own first call started — and nothing is saved."""
    model = Model(monkeypatch, {"reply": "Reading.", "actions": READ_FAILED}, {"reply": ANSWER})
    state = state_of()
    saved = []
    monkeypatch.setattr(state, "save_session", lambda *a: saved.append(a))
    turn_id = inbox.enqueue(HZ, "Why did HZ-12 fail?", "web", history=[])

    ca.poll_inbox_once(state, stub.url, farmd_url=stub.url)

    assert [c["session_id"] for c in model.calls] == [None, "sess-1"]
    assert saved == []
    assert inbox.status(HZ, turn_id)["reply"] == ANSWER


def test_guardrail_1_a_reading_turn_sends_only_gets(monkeypatch, serve, stub, hubs):
    Model(monkeypatch, {"reply": "Reading.", "actions": [*READ_FAILED, {"type": "read_events", "item_id": "HZ-12"}, {"type": "read_run_log", "run_id": 812}]}, {"reply": ANSWER})
    web_turn(HZ, "Why did HZ-12 fail?")

    poll_web(stub)

    assert stub.posts() == []
    assert {m for (m, _p, _b) in stub.requests} == {"GET"}
    assert f"/internal/projects/{HZ}/runs/812/log-tail" in [p for (_m, p, _b) in stub.requests]


# ---- metric 4 ----


def test_metric_4_the_registered_tools_hold_one_write_and_cannot_drift():
    assert ca.WRITE_ACTIONS == ("propose_change_set",)
    assert set(ca.PROJECT_AGENT_TOOLS) == set(ca.READ_ACTIONS + ca.WRITE_ACTIONS)
    assert [name for name, kind in ca.PROJECT_AGENT_TOOLS.items() if kind == "write"] == ["propose_change_set"]
    assert all(ca.PROJECT_AGENT_TOOLS[name] == "read" for name in ca.READ_ACTIONS)


# ---- guardrail 2: a model-passed id never picks the project ----


def test_guardrail_2_a_read_of_another_projects_item_goes_to_the_turns_project(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Reading.", "actions": [{"type": "read_checks", "item_id": "US-12"}]}, {"reply": "Nothing there."})
    web_turn(HZ, "Why did my last item fail?")

    poll_web(stub)

    reads = [p for (_m, p, _b) in stub.requests if p.endswith("/checks")]
    assert reads == [f"/internal/projects/{HZ}/items/US-12/checks"]
    assert '{"empty": true}' in model.calls[1]["prompt"]


def test_guardrail_2_run_reads_quotes_the_item_and_drops_a_run_that_is_not_a_number(stub):
    ca.run_reads(
        [{"type": "read_checks", "item_id": "../../2/items/HZ-9"}, {"type": "read_run_log", "run_id": "812/../.."}],
        1,
        stub.url,
    )

    paths = [p for (_m, p, _b) in stub.requests]
    assert paths == ["/internal/projects/1/items/..%2F..%2F2%2Fitems%2FHZ-9/checks"]
    assert all(p.startswith("/internal/projects/1/") for p in paths)
    _reply, actions, notes, _gates = ca.validate_reply(
        {"reply": "r", "actions": [{"type": "read_run_log", "run_id": "812/../.."}]}, ca.PROJECT_TURN_ACTIONS
    )
    assert actions == []
    assert notes == ["(dropped read_run_log: run_id must be a run number)"]


@pytest.mark.parametrize(
    "farmd_path, server_path",
    [
        (f"/internal/projects/{HZ}/items/HZ-12/attempts", f"/api/farm/projects/{HZ}/items/HZ-12/attempts"),
        (f"/internal/projects/{HZ}/items/HZ-12/checks", f"/api/farm/projects/{HZ}/items/HZ-12/checks"),
        (f"/internal/projects/{HZ}/items/HZ-12/events", f"/api/farm/projects/{HZ}/items/HZ-12/events"),
        (f"/internal/projects/{HZ}/runs/812/log-tail", f"/api/farm/projects/{HZ}/runs/812/log-tail"),
    ],
)
def test_guardrail_2_each_read_relay_forwards_to_the_same_project_with_the_farm_secret(monkeypatch, stub, farmd_client, farmd_path, server_path):
    monkeypatch.setattr(farmd, "HORIZON_URL", stub.url)

    res = farmd_client.get(farmd_path)

    assert res.status_code == 200
    assert [p for (_m, p, _b) in stub.requests] == [server_path]
    assert stub.credential_headers_for(server_path) == [["x-farm-secret"]]


def test_guardrail_2_a_run_id_that_is_not_an_int_is_a_422_and_reaches_no_server(monkeypatch, stub, farmd_client):
    monkeypatch.setattr(farmd, "HORIZON_URL", stub.url)

    res = farmd_client.get(f"/internal/projects/{HZ}/runs/812x/log-tail")

    assert res.status_code == 422
    assert stub.requests == []


# ---- guardrail 4: WhatsApp is unchanged ----


def test_guardrail_4_a_whatsapp_read_is_dropped_and_reads_nothing(monkeypatch, serve, stub):
    model = Model(monkeypatch, {"reply": "Here is HZ-12.", "actions": [{"type": "read_checks", "item_id": "HZ-12"}]})
    t = FakeTransport()
    state = state_of(t)
    t.seed("why did HZ-12 fail?")

    poll(state, stub, t)

    assert len(model.calls) == 1
    assert not [p for (_m, p, _b) in stub.requests if p.endswith("/checks")]
    assert "(dropped unsupported action 'read_checks' — gates and merges need the Horizon UI)" in t.sent[-1][1]


# ---- the read loop's limits ----


def test_reads_run_at_most_two_rounds_and_leftover_reads_are_dropped(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Still reading.", "actions": [{"type": "read_events", "item_id": "HZ-12"}]})
    turn_id = web_turn(HZ, "Why did HZ-12 fail?")

    poll_web(stub)

    assert len(model.calls) == 1 + ca.MAX_READ_ROUNDS
    assert len([p for (_m, p, _b) in stub.requests if p.endswith("/events")]) == ca.MAX_READ_ROUNDS
    notes = inbox.status(HZ, turn_id)["notes"]
    assert "(dropped read_events — at most 2 read rounds per turn)" in notes


def test_a_read_round_then_an_invalid_reply_still_gets_its_one_retry(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Reading.", "actions": READ_FAILED}, "not json at all", {"reply": ANSWER})
    turn_id = web_turn(HZ, "Why did HZ-12 fail?")

    poll_web(stub)

    assert len(model.calls) == 3
    assert inbox.status(HZ, turn_id)["reply"] == ANSWER


def test_run_reads_caps_its_results_and_says_so(monkeypatch, stub):
    monkeypatch.setattr(ca, "READ_RESULTS_MAX_CHARS", 120)
    text = ca.run_reads(READ_FAILED, HZ, stub.url)
    assert len(text) < 120 + 200
    assert "cut at the read results limit" in text or "read results limit was reached" in text


# ---- farmd's tail read ----


def test_farmd_tail_reads_only_the_logs_end_and_says_where_it_started(monkeypatch, farmd_client):
    name = "farm-hz1063-tail"
    log_path = farmd.LOGS_DIR / f"{name}.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_bytes(b"".join(f"line {i}\n".encode() for i in range(10_000)))
    monkeypatch.setattr(farmd, "_session_for_run", lambda run_id: name)
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda n: False)
    try:
        tail = farmd_client.get("/runs/812/log", params={"tail": 100}).json()
        paged = farmd_client.get("/runs/812/log").json()
    finally:
        log_path.unlink()

    size = len(b"".join(f"line {i}\n".encode() for i in range(10_000)))
    assert tail["start"] == size - 100
    assert tail["content"].endswith("line 9999\n")
    assert len(tail["content"].encode()) == 100
    assert "start" not in paged
    assert paged["content"].startswith("line 0\n")


def test_reads_carry_no_credential_of_the_concierges_own(monkeypatch, serve, stub, hubs):
    """farmd holds the farm secret; the concierge's approval credential rides
    only on its change-set write, never on a read."""
    Model(monkeypatch, {"reply": "Reading.", "actions": READ_FAILED}, {"reply": ANSWER})
    web_turn(HZ, "Why did HZ-12 fail?")

    poll_web(stub)

    assert config.WA_APPROVAL_SECRET
    assert all(names == [] for names in stub.credential_headers_for("/checks"))
