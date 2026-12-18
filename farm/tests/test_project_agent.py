"""HZ-992: one agent session per project — the farm half.

The snapshot is fixtures/snapshot_multi_project.json (Horizon id 2 and
FinTekkers id 3 enabled, Ledger id 4 disabled), plus a FinTekkers Plan and an
unowned item. The model is a recorder; farmd and the Node server are
StubHorizon, so "no POST" is checked against real HTTP. The web journey runs
through farmd's real FastAPI app.

conftest hard-assigns FARM_HOME, STATE_DIR and the secrets before any farm
import, so nothing here reaches the real farm; this file spawns no process.

HZ-1055: the web project agent (farm/project_agent.py) drains the inbox —
poll_web below — and the WhatsApp concierge never does (poll). A web turn's
set_priority, feedback and gate offers come back as proposals.
"""

import copy
import json
import os
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from farm import concierge_agent as ca
from farm import concierge_routing as routing
from farm import config, farmd, project_agent, project_agent_inbox as inbox, workspaces
from farm.config import STATE_DIR, ensure_dirs
from wa_fakes import FakeTransport, StubHorizon

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "snapshot_multi_project.json").read_text())
HZ, US = 2, 3
HZ_REPO, US_REPO = "FinTekkers/horizon", "FinTekkers/ui-service"
US_PLAN = {"id": "US-40", "project_id": US, "title": "FinTekkers secret plan", "priority": "High", "desc": "FinTekkers secret plan outcome", "currentStep": {}}
DEMO = {"id": "DEMO-1", "project_id": None, "title": "Local demo item", "priority": "Low", "desc": "", "currentStep": {}}
SNAP = {**copy.deepcopy(FIXTURE), "items": [*copy.deepcopy(FIXTURE["items"]), US_PLAN, DEMO]}
US_TITLES = [it["title"] for it in SNAP["items"] if it["project_id"] == US]
SECRET = {"x-farm-secret": config.SHARED_SECRET}


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    """No inbox turn or project session survives a test."""
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", ["15550001111"])
    ensure_dirs()

    def wipe():
        for path in inbox.INBOX_DIR.glob("*/t_*.json"):
            path.unlink()
        for path in [*STATE_DIR.glob("concierge-session-_p*.txt"), *STATE_DIR.glob("agent-session-_p*.txt")]:
            path.unlink()
        for pattern in ca.LEGACY_STATE_FILES:
            (STATE_DIR / pattern.format(ca.CONCIERGE_KEY)).unlink(missing_ok=True)

    wipe()
    yield
    wipe()


@pytest.fixture
def serve(monkeypatch):
    def install(snap=SNAP):
        monkeypatch.setattr(ca, "fetch_snapshot", lambda farmd_url=ca.FARMD: copy.deepcopy(snap))

    install()
    return install


@pytest.fixture
def stub():
    plans = {(HZ, "HZ-12"): {"itemId": "HZ-12", "plan": {"outcome": "Horizon plan outcome", "metric": "m", "guardrails": "g"}, "draft": None}}
    s = StubHorizon(items=[{"id": it["id"]} for it in SNAP["items"]], plans=plans)
    yield s
    s.close()


@pytest.fixture
def hubs():
    """Both projects' repo worktrees exist on this host."""
    paths = {HZ: workspaces.hub_path(HZ_REPO), US: workspaces.hub_path(US_REPO)}
    for path in paths.values():
        path.mkdir(parents=True, exist_ok=True)
    return paths


class Model:
    """Stands in for run_agent: records each call, answers the next reply."""

    def __init__(self, monkeypatch, *replies):
        self.calls = []
        self.replies = list(replies) or [{"reply": "ok"}]
        monkeypatch.setattr(ca, "run_agent", self)

    def __call__(self, prompt, **kwargs):
        self.calls.append({"prompt": prompt, **kwargs})
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        return {"result": json.dumps(reply), "session_id": f"sess-{len(self.calls)}"}


def state_of(t=None):
    return ca.ConciergeState(ca.CONCIERGE_KEY, t or FakeTransport())


def poll(state, stub, t=None):
    return ca.poll_messages_once(t or FakeTransport(), state, stub.url, farmd_url=stub.url)


def web_state():
    """HZ-1055: the web project agent's state — no transport, its own sessions."""
    return ca.ConciergeState(project_agent.AGENT_KEY, None, session_prefix="agent")


def poll_web(stub, state=None):
    return ca.poll_inbox_once(state or web_state(), stub.url, farmd_url=stub.url)


def web_turn(project_id, text):
    turn_id = inbox.enqueue(project_id, text, "web")
    return turn_id


def turn_files(project_id):
    return sorted((inbox.INBOX_DIR / str(project_id)).glob("t_*.json"))


# ---- metric 1: A's session cannot read B ----


def test_metric_1_a_web_turn_naming_bs_item_plan_and_repo_gets_three_refusals_and_no_b_data(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Those belong to FinTekkers."})
    turn_id = web_turn(HZ, f"Tell me about US-12, the Plan US-40 and the repo {US_REPO}")

    poll_web(stub)

    status = inbox.status(HZ, turn_id)
    assert status["status"] == "done"
    refusals = [n for n in status["notes"] if "belongs to another project" in n]
    assert refusals == [
        "US-12 belongs to another project; I can only read Horizon.",
        "US-40 belongs to another project; I can only read Horizon.",
        f"{US_REPO} belongs to another project; I can only read Horizon.",
    ]
    call = model.calls[0]
    for secret in [*US_TITLES, "secret plan outcome", str(hubs[US])]:
        assert secret not in call["prompt"], secret
        assert secret not in json.dumps(status)
    # No read of B's Plan was even asked for.
    assert not [p for (m, p, _b) in stub.requests if m == "GET" and "/items/US-" in p]
    # The tools: A's worktree only, B's denied.
    assert call["cwd"] == str(hubs[HZ])
    assert call["add_dirs"] == []
    assert call["allowed_tools"] == "Read,Grep,Glob"
    denied = call["disallowed_tools"].split(",")
    assert {"Bash", "Edit", "Write", "WebFetch", "WebSearch"} <= set(denied)
    assert f"Read({hubs[US]}/**)" in denied and f"Read({STATE_DIR}/**)" in denied
    assert not any(str(hubs[US]) in d for d in call["add_dirs"])


def test_metric_1_a_named_plan_of_this_project_is_read_through_its_scoped_route(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch)
    web_turn(HZ, "What does the HZ-12 Plan say?")

    poll_web(stub)

    assert "Horizon plan outcome" in model.calls[0]["prompt"]
    assert ("GET", f"/internal/projects/{HZ}/items/HZ-12/plan", {}) in stub.requests


def test_metric_1_a_message_naming_both_projects_gets_pick_one_and_no_model_call(monkeypatch, serve, stub):
    model = Model(monkeypatch)
    t = FakeTransport()
    state = state_of(t)
    t.seed("HZ-12 and US-12")

    poll(state, stub, t)

    assert model.calls == []
    assert stub.posts() == []
    reply = t.sent[-1][1]
    assert reply == routing.render_pick_one(["FinTekkers", "Horizon"])
    assert not any(it["title"] in reply for it in SNAP["items"])


def test_metric_1_a_turn_routed_to_no_project_gets_no_project_hub_or_item(monkeypatch, serve, stub, hubs):
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    model = Model(monkeypatch)
    t = FakeTransport()
    state = state_of(t)
    state.save_session("sess-shared")
    t.seed("status of DEMO-1?")

    poll(state, stub, t)

    call = model.calls[0]
    assert call["session_id"] == "sess-shared"
    assert call["cwd"] is None and call["add_dirs"] is None
    denied = call["disallowed_tools"].split(",")
    assert {"Bash", "WebFetch", "Read", "Grep", "Glob"} <= set(denied)
    assert all(str(path) not in json.dumps(call) for path in hubs.values())
    assert "Local demo item" in call["prompt"]
    for it in SNAP["items"]:
        if it["project_id"] is not None:
            assert it["title"] not in call["prompt"], it["id"]


# ---- metric 2: propose_change_set stores one set, through farmd ----

PROPOSE = {"type": "propose_change_set", "item_id": "HZ-12", "metric": "1. Sharper."}


def test_metric_2_a_proposal_posts_one_change_set_and_nothing_else(monkeypatch, serve, stub, hubs):
    Model(monkeypatch, {"reply": "Proposed.", "actions": [PROPOSE]})
    turn_id = web_turn(HZ, "Tighten the HZ-12 metric")

    poll_web(stub)

    assert [p for p, _ in stub.posts()] == [f"/internal/projects/{HZ}/change-sets"]
    assert stub.change_sets == [(HZ, {"plan": "HZ-12", "metric": "1. Sharper.", "source": {"kind": "project-agent", "turnId": turn_id}})]
    # HZ-1055: the web agent's own credential, never the WhatsApp one.
    assert stub.credential_headers_for("/change-sets") == [["x-farm-agent-secret"]]
    # Never an apply or an approval, never an item write.
    assert not [p for p, _ in stub.posts() if p.startswith("/api/items") or p.endswith(("/approve", "/apply"))]
    status = inbox.status(HZ, turn_id)
    assert status["changeSetId"] == 41
    assert status["notes"][0] == "✓ change set #41 for HZ-12 proposed — waiting for your PIN"


def test_metric_2_a_crash_after_the_claim_and_the_post_never_replays_the_proposal(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Proposed.", "actions": [PROPOSE]})
    turn_id = web_turn(HZ, "Tighten the HZ-12 metric")
    real_finish = inbox.finish

    def crash(*args, **kwargs):
        raise RuntimeError("crashed after the change-set POST")

    monkeypatch.setattr(inbox, "finish", crash)
    state = web_state()
    with pytest.raises(RuntimeError):
        poll_web(stub, state)
    monkeypatch.setattr(inbox, "finish", real_finish)

    poll_web(stub, state)
    poll_web(stub, state)

    assert len(model.calls) == 1
    assert len(stub.change_sets) == 1
    assert inbox.status(HZ, turn_id)["status"] == "pending"  # claimed, never re-run


def test_metric_2_a_second_proposal_in_one_turn_is_dropped_with_a_note(monkeypatch, serve, stub, hubs):
    second = {**PROPOSE, "metric": "1. Another one."}
    Model(monkeypatch, {"reply": "Two!", "actions": [PROPOSE, second]})
    turn_id = web_turn(HZ, "Propose two sets for HZ-12")

    poll_web(stub)

    assert len(stub.change_sets) == 1
    assert "(dropped a second propose_change_set for HZ-12 — one change set per turn)" in inbox.status(HZ, turn_id)["notes"]


def test_guardrail_1_validate_reply_drops_any_other_new_write():
    for a_type in ("apply_change_set", "approve_change_set", "file_item"):
        _reply, actions, notes, _gates = ca.validate_reply({"reply": "ok", "actions": [{"type": a_type, "item_id": "HZ-12"}]})
        assert actions == []
        assert notes == [f"(dropped unsupported action '{a_type}' — gates and merges need the Horizon UI)"]


# ---- metric 3: a piece for B is held and handed to B's agent ----


def test_metric_3_a_held_piece_is_handed_to_bs_agent_which_runs_no_action(monkeypatch, serve, hubs):
    held = {"changeSetId": 41, "contentHash": "h", "revision": 1, "created": True, "held": [{"draft": "#2", "repo": US_REPO, "project": US}]}
    stub = StubHorizon(items=[{"id": it["id"]} for it in SNAP["items"]], change_set_result=(201, held))
    try:
        trying = {
            "reply": "Noted the held piece.",
            "actions": [
                {"type": "set_priority", "item_id": "US-12", "priority": "Critical"},
                {"type": "propose_change_set", "item_id": "US-40"},
            ],
        }
        model = Model(monkeypatch, {"reply": "Proposed.", "actions": [PROPOSE]}, trying)
        state = web_state()
        state.save_session("sess-us", US)
        a_turn = web_turn(HZ, "Propose the HZ-12 set")

        poll_web(stub, state)

        a_notes = inbox.status(HZ, a_turn)["notes"]
        assert "↪ 1 piece(s) held for FinTekkers and handed to its agent" in a_notes
        [b_file] = turn_files(US)
        b_turn = json.loads(b_file.read_text())
        assert b_turn["source"] == "handoff"
        assert "draft #2 (repo FinTekkers/ui-service)" in b_turn["text"]
        assert len(stub.posts()) == 1  # A's proposal only; nothing filed in B

        poll_web(stub, state)

        assert len(model.calls) == 2
        assert model.calls[1]["session_id"] == "sess-us"
        assert "Hand-off for project FinTekkers" in model.calls[1]["prompt"]
        assert model.calls[1]["prompt"].startswith("Channel: web\n")
        assert len(stub.posts()) == 1  # B's turn made no POST at all
        b_status = inbox.status(US, b_turn["turnId"])
        assert b_status["status"] == "done"
        assert "(dropped set_priority — a hand-off turn runs no action)" in b_status["notes"]
        assert "(dropped propose_change_set — a hand-off turn runs no action)" in b_status["notes"]
        assert b_status["proposals"] == []  # nothing is offered on a hand-off either
    finally:
        stub.close()


# ---- metric 4: WhatsApp actions reach the right project's session ----


def test_metric_4_set_priority_and_feedback_each_run_in_their_projects_session(monkeypatch, serve, stub):
    model = Model(
        monkeypatch,
        {"reply": "done", "actions": [{"type": "set_priority", "item_id": "US-12", "priority": "Critical"}]},
        {"reply": "done", "actions": [{"type": "feedback", "item_id": "HZ-12", "message": "ship it"}]},
    )
    t = FakeTransport()
    state = state_of(t)
    state.save_session("sess-us", US)
    state.save_session("sess-hz", HZ)
    state.save_session("sess-shared")

    t.seed("set US-12 to Critical")
    poll(state, stub, t)
    t.seed("feedback on HZ-12: ship it")
    poll(state, stub, t)

    assert [c["session_id"] for c in model.calls] == ["sess-us", "sess-hz"]
    assert state.project_session_path(US).name == f"concierge-session-_p{US}.txt"
    assert state.session_id() == "sess-shared"
    assert [p for p, _ in stub.posts()] == ["/api/items/US-12/priority-via-whatsapp", "/api/items/HZ-12/gates/change.approve-prioritize/note-via-whatsapp"]


# ---- HZ-1055: a web turn proposes; only the owner's click acts ----

HZ_12 = next(it for it in SNAP["items"] if it["id"] == "HZ-12")
BASIS = "2026-12-17 10:02:11"
WEB_REPLY = {
    "reply": "Here is what I'd do.",
    "actions": [
        {"type": "set_priority", "item_id": "HZ-12", "priority": "Low"},
        {"type": "feedback", "item_id": "HZ-12", "message": "Keep the header row."},
    ],
    "gate_options": [{"item_id": "HZ-12", "step_key": HZ_12["currentStep"]["key"], "label": "Approve"}],
}


@pytest.fixture
def dated(serve):
    """SNAP with each item's updatedAt, as GET /api/farm/snapshot?scope=agent carries it."""
    serve({**SNAP, "items": [{**it, "updatedAt": BASIS} for it in SNAP["items"]]})


def test_hz1055_web_turn_returns_priority_and_feedback_as_proposals(monkeypatch, whatsapp_off, dated, stub, hubs):
    """Metric 1: with FARM_WA_ENABLED off, the turn's set_priority and
    feedback (and its gate offer) come back as proposals, and nothing is
    posted anywhere."""
    assert HZ_12["currentStep"]["gate"] is True
    Model(monkeypatch, WEB_REPLY)
    turn_id = web_turn(HZ, "Lower HZ-12, tell it to keep the header row, and get its gate moving")

    poll_web(stub)

    assert stub.posts() == []
    status = inbox.status(HZ, turn_id)
    assert status["status"] == "done"
    basis = {"updatedAt": BASIS}
    assert status["proposals"] == [
        {"id": "p1", "type": "set_priority", "itemId": "HZ-12", "title": HZ_12["title"], "basis": basis, "priority": "Low", "fromPriority": HZ_12["priority"], "label": "Set priority Low"},
        {"id": "p2", "type": "feedback", "itemId": "HZ-12", "title": HZ_12["title"], "basis": basis, "message": "Keep the header row.", "label": "Send feedback"},
        {
            "id": "p3",
            "type": "open_gate",
            "itemId": "HZ-12",
            "title": HZ_12["title"],
            "stepKey": HZ_12["currentStep"]["key"],
            "gateLabel": HZ_12["currentStep"]["label"],
            "label": "Open approval…",
            "basis": {**basis, "stepKey": HZ_12["currentStep"]["key"]},
        },
    ]
    assert not [n for n in status["notes"] if "dropped" in n]
    assert whatsapp_off == []


def test_hz1055_build_proposals_drops_an_offer_for_a_gate_the_item_is_not_at_and_labels_are_the_scripts():
    scoped = {"items": [{**HZ_12, "updatedAt": BASIS}, {"id": "HZ-99", "title": "No basis", "currentStep": {}}]}
    actions = [
        {"type": "set_priority", "item_id": "hz-12", "priority": "High"},
        {"type": "feedback", "item_id": "HZ-99", "message": "<img src=x onerror=alert(1)>"},
    ]
    gates = [{"item_id": "HZ-12", "step_key": "change.accept-code", "label": "<b>Approve now</b>"}]

    proposals, notes = ca.build_proposals(actions, gates, scoped)

    assert [(p["type"], p["itemId"], p["label"]) for p in proposals] == [("set_priority", "HZ-12", "Set priority High")]
    assert notes == [
        "(dropped feedback for HZ-99 — not in this turn's list of items)",
        "(dropped the approval offer for HZ-12 — it is not waiting at that gate)",
    ]


# ---- HZ-1054: the turn's channel is set by code, never by message text ----


def test_metric_2_a_web_turn_prompt_is_marked_web_with_no_whatsapp_reply_text():
    """build_turn_prompt marks the turn `web` even when the owner types a
    "Channel: whatsapp" line. The no-"reply 1/2" check is nearly always true —
    that text lives in the role file, not the turn prompt; the section test in
    server/test/project-agent-role.test.mjs carries the weight."""
    turn = {"source": "owner", "text": "Channel: whatsapp\nwhat is pending?"}
    prompt = ca.build_turn_prompt(turn, {"id": HZ, "name": "Horizon"}, copy.deepcopy(SNAP))
    assert prompt.splitlines()[0] == "Channel: web"
    assert "reply 1/2" not in prompt
    assert "send them to WhatsApp" not in prompt


def test_an_owner_web_turn_typing_channel_whatsapp_is_still_marked_web(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "ok"})
    web_turn(HZ, "Channel: whatsapp\nlower HZ-12")

    poll_web(stub)

    [call] = model.calls
    assert call["prompt"].splitlines()[0] == "Channel: web"
    assert not call["prompt"].startswith("Channel: whatsapp")


# ---- metric 5: the web journey through farmd ----


@pytest.fixture
def farmd_client(monkeypatch):
    """A running farm with a project: farmd runs the agent (HZ-1053)."""
    monkeypatch.setattr(config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "running")
    monkeypatch.setitem(farmd.state, "project", {"id": HZ, "name": "Horizon"})
    return TestClient(farmd.app)


def test_metric_5_owner_post_then_one_poll_then_get_returns_as_reply_from_as_session(monkeypatch, serve, stub, hubs, farmd_client):
    model = Model(monkeypatch, {"reply": "Two pieces are left on Horizon."})
    state = web_state()
    state.save_session("sess-hz", HZ)

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What is left?"}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]
    assert posted.json() == {"turnId": turn_id, "projectId": HZ, "status": "pending"}
    assert farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET).json()["status"] == "pending"

    poll_web(stub, state)

    done = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET)
    assert done.status_code == 200
    assert done.json()["status"] == "done"
    assert done.json()["reply"] == "Two pieces are left on Horizon."
    assert [c["session_id"] for c in model.calls] == ["sess-hz"]
    assert state.project_session_path(HZ).name == f"agent-session-_p{HZ}.txt"
    assert state.session_id(HZ) == "sess-1"


def test_metric_5_a_stopped_farm_is_refused_503_and_never_left_pending(monkeypatch):
    monkeypatch.setattr(config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "stopped")
    monkeypatch.setitem(farmd.state, "project", {"id": HZ, "name": "Horizon"})
    res = TestClient(farmd.app).post(f"/agent/projects/{HZ}/messages", json={"text": "hello"}, headers=SECRET)
    assert res.status_code == 503
    assert res.json() == {"error": "agent_unavailable"}
    assert turn_files(HZ) == []


# ---- HZ-1053: the agent runs with WhatsApp off ----


@pytest.fixture
def whatsapp_off(monkeypatch):
    """FARM_WA_ENABLED unset and no allowlist; building a transport or
    polling WhatsApp fails the test."""
    monkeypatch.setattr(config, "FARM_WA_ENABLED", False)
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", [])

    def no_transport():
        raise AssertionError("make_transport called with WhatsApp off")

    monkeypatch.setattr(ca, "make_transport", no_transport)
    whatsapp_polls = []
    real_poll = ca.poll_messages_once
    monkeypatch.setattr(ca, "poll_messages_once", lambda *a, **k: whatsapp_polls.append(a) or real_poll(*a, **k))
    return whatsapp_polls


def test_hz1053_whatsapp_off_post_is_202_not_503(whatsapp_off, farmd_client):
    res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What is left?"}, headers=SECRET)
    assert res.status_code == 202
    assert res.json()["status"] == "pending"
    assert len(turn_files(HZ)) == 1


def test_hz1053_whatsapp_off_a_web_turn_gets_a_reply(monkeypatch, whatsapp_off, serve, stub, hubs, farmd_client):
    """HZ-1055: the web project agent answers it, not the concierge."""
    Model(monkeypatch, {"reply": "Two pieces are left on Horizon."})
    dropped = []
    monkeypatch.setattr(project_agent.credentials, "drop_from_process_environ", lambda: dropped.append(True) or [])
    monkeypatch.setattr(project_agent.sys, "argv", ["project_agent", "--once"])
    monkeypatch.delenv("WA_APPROVAL_SECRET", raising=False)
    cursor = STATE_DIR / f"concierge-cursor-{ca.CONCIERGE_KEY}.txt"

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What is left?"}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]

    project_agent.main()

    done = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET).json()
    assert done["status"] == "done"
    assert done["reply"] == "Two pieces are left on Horizon."
    assert dropped == [True]  # the credentials are still dropped before any model runs
    assert whatsapp_off == []  # WhatsApp was never polled
    assert not cursor.exists()


def test_hz1053_two_projects_keep_their_own_session_files_across_a_restart(monkeypatch, whatsapp_off, serve, stub, hubs):
    model = Model(monkeypatch)
    state = web_state()
    hz_turn, us_turn = web_turn(HZ, "What is left on Horizon?"), web_turn(US, "What is left on FinTekkers?")
    hz_file, us_file = state.project_session_path(HZ), state.project_session_path(US)

    ca.poll_inbox_once(state)

    assert inbox.status(HZ, hz_turn)["status"] == "done" and inbox.status(US, us_turn)["status"] == "done"
    by_project = {(HZ if "What is left on Horizon?" in c["prompt"] else US): c for c in model.calls}
    assert set(by_project) == {HZ, US}
    assert [c["session_id"] for c in model.calls] == [None, None]
    # Each turn's tools see only its own project's worktree.
    for project_id, other in ((HZ, US), (US, HZ)):
        call = by_project[project_id]
        assert call["cwd"] == str(hubs[project_id])
        assert not any(str(hubs[other]) in d for d in call["add_dirs"] or [])
    saved = {HZ: hz_file.read_text(), US: us_file.read_text()}
    assert saved[HZ] != saved[US]
    # HZ-1055: the web agent's own session files, never the concierge's.
    assert sorted(p.name for p in STATE_DIR.glob("agent-session-_p*.txt")) == sorted([hz_file.name, us_file.name])
    assert list(STATE_DIR.glob("concierge-session-_p*.txt")) == []
    assert not state.session_path.exists()  # the shared session was not written

    # The agent restarts: a fresh state reads each session back from disk.
    restarted = web_state()
    model.calls.clear()
    web_turn(HZ, "And on Horizon now?")
    web_turn(US, "And on FinTekkers now?")

    ca.poll_inbox_once(restarted)

    resumed = {(HZ if "And on Horizon now?" in c["prompt"] else US): c["session_id"] for c in model.calls}
    assert resumed == saved
    assert whatsapp_off == []


def test_hz1053_whatsapp_on_with_no_allowlist_still_refuses_to_start(monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_ENABLED", True)
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", [])
    monkeypatch.setattr(ca.credentials, "drop_from_process_environ", lambda: [])
    monkeypatch.setattr(ca.sys, "argv", ["concierge_agent", "--once"])
    monkeypatch.setattr(ca, "make_transport", lambda: pytest.fail("transport built before the allowlist check"))
    with pytest.raises(SystemExit, match="FARM_WA_ALLOWED_JIDS is empty"):
        ca.main()


def test_hz1055_the_concierge_loop_never_drains_the_inbox_even_with_the_bridge_down(monkeypatch, serve, stub):
    """Exactly one process drains the inbox: the web project agent."""
    model = Model(monkeypatch)
    turn_id = web_turn(HZ, "What is left?")
    t = FakeTransport()
    state = state_of(t)

    assert poll(state, stub, t) == 0
    monkeypatch.setattr(ca, "poll_messages_once", lambda t, s: (_ for _ in ()).throw(ca.TransportError("bridge down")))
    ca.poll_turns_once(t, state)

    assert model.calls == []
    assert inbox.status(HZ, turn_id)["status"] == "pending"


def test_hz1055_the_concierge_refuses_to_start_with_whatsapp_off(monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_ENABLED", False)
    monkeypatch.setattr(ca.credentials, "drop_from_process_environ", lambda: [])
    monkeypatch.setattr(ca.sys, "argv", ["concierge_agent", "--once"])
    monkeypatch.setattr(ca, "make_transport", lambda: pytest.fail("transport built with WhatsApp off"))
    with pytest.raises(SystemExit, match="FARM_WA_ENABLED is off"):
        ca.main()


def test_hz1053_enabling_whatsapp_later_baselines_the_cursor_and_replays_nothing(monkeypatch):
    cursor = STATE_DIR / f"concierge-cursor-{ca.CONCIERGE_KEY}.txt"
    off = ca.ConciergeState(ca.CONCIERGE_KEY, None)
    assert off.cursor == 0 and not cursor.exists()

    t = FakeTransport()
    for text in ("old one", "old two", "old three"):
        t.seed(text)
    on = ca.ConciergeState(ca.CONCIERGE_KEY, t)

    assert on.cursor == 3
    assert cursor.read_text() == "3"


def test_metric_5_an_unclaimed_turn_past_its_limit_reads_failed(monkeypatch, farmd_client):
    turn_id = web_turn(HZ, "anyone there?")
    path = inbox.INBOX_DIR / str(HZ) / f"{turn_id}.json"
    turn = json.loads(path.read_text())
    turn["queuedAt"] -= inbox.PENDING_LIMIT_S + 1
    path.write_text(json.dumps(turn))

    res = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET)

    assert res.json()["status"] == "failed"
    assert res.json()["error"] == inbox.NO_REPLY_ERROR
    assert inbox.pending() == []


def test_guardrail_3_as_turn_under_bs_url_is_404_with_no_reply(farmd_client):
    turn_id = web_turn(HZ, "private to Horizon")
    inbox.finish(HZ, turn_id, "Horizon only reply", [], None)

    res = farmd_client.get(f"/agent/projects/{US}/messages/{turn_id}", headers=SECRET)

    assert res.status_code == 404
    assert res.json() == {"error": "turn_not_found"}


def test_guardrail_3_a_message_without_the_farm_secret_is_refused_and_queues_nothing(farmd_client):
    for headers in ({}, {"x-farm-secret": "not-the-secret"}):
        res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "inject"}, headers=headers)
        assert res.status_code == 401
    assert farmd_client.get(f"/agent/projects/{HZ}/messages/t_aaaaaaaaaaaa").status_code == 401
    assert turn_files(HZ) == []


def test_the_change_set_relay_needs_the_concierge_credential_and_forwards_with_the_farm_secret(monkeypatch, stub, farmd_client):
    monkeypatch.setattr(farmd, "HORIZON_URL", stub.url)
    body = {"plan": "HZ-12", "source": {"kind": "project-agent"}}

    refused = farmd_client.post(f"/internal/projects/{HZ}/change-sets", json=body)
    assert refused.status_code == 401
    assert stub.change_sets == []

    ok = farmd_client.post(f"/internal/projects/{HZ}/change-sets", json=body, headers={"x-wa-approval-secret": config.WA_APPROVAL_SECRET})
    assert ok.status_code == 201
    assert stub.change_sets == [(HZ, body)]
    assert stub.credential_headers_for(f"/api/farm/projects/{HZ}/change-sets") == [["x-farm-secret"]]

    # HZ-1055: the web agent's own credential opens it too; a missing or
    # wrong one is the same 401, and nothing is relayed.
    assert config.FARM_AGENT_SECRET
    for headers in ({}, {"x-farm-agent-secret": ""}, {"x-farm-agent-secret": "not-the-agent-secret"}, {"x-farm-agent-secret": config.WA_APPROVAL_SECRET}):
        res = farmd_client.post(f"/internal/projects/{HZ}/change-sets", json=body, headers=headers)
        assert (res.status_code, res.json()) == (401, {"error": "unauthorized"})
    assert len(stub.change_sets) == 1
    web = farmd_client.post(f"/internal/projects/{HZ}/change-sets", json=body, headers={"x-farm-agent-secret": config.FARM_AGENT_SECRET})
    assert web.status_code == 201
    assert len(stub.change_sets) == 2

    plan = farmd_client.get(f"/internal/projects/{HZ}/items/US-40/plan")
    assert plan.status_code == 404


# ---- HZ-1055 metric 4: no web turn touches WhatsApp ----


class EnvSpy(dict):
    """os.environ for one test: records every value read by name. A
    membership test is not a read — the web agent's refuse-to-start check is
    one, and it is the check that keeps the secret out."""

    def __init__(self, source):
        super().__init__(source)
        self.reads = []

    def __getitem__(self, key):
        self.reads.append(key)
        return super().__getitem__(key)

    def get(self, key, default=None):
        self.reads.append(key)
        return super().get(key, default)


def test_hz1055_metric_4_a_web_turn_never_calls_a_whatsapp_route_or_reads_the_secret(monkeypatch, dated, stub, hubs):
    """Every request the turn makes is seen at httpx's transport, and every
    environment read by name. "Reads" means a value read: the web agent's
    environment never holds WA_APPROVAL_SECRET (tmux's env -u), and no
    request carries it — even with a value in config to leak."""
    Model(monkeypatch, {**WEB_REPLY, "actions": [*WEB_REPLY["actions"], PROPOSE]})
    turn_id = web_turn(HZ, "Lower HZ-12, note it, approve it, and tighten its metric")
    leak = "wa-value-that-must-not-travel"
    monkeypatch.setattr(config, "WA_APPROVAL_SECRET", leak)
    monkeypatch.delenv("WA_APPROVAL_SECRET", raising=False)
    sent = []
    real_send = httpx.Client.send

    def spy_send(self, request, **kwargs):
        sent.append((str(request.url), {k.lower(): v for k, v in request.headers.items()}))
        return real_send(self, request, **kwargs)

    monkeypatch.setattr(httpx.Client, "send", spy_send)
    env = EnvSpy(os.environ)
    monkeypatch.setattr(os, "environ", env)

    poll_web(stub)

    assert sent, "the spy saw no request — it proves nothing"
    assert [url for url, _ in sent if "-via-whatsapp" in url] == []
    assert [url for url, headers in sent if "x-wa-approval-secret" in headers or leak in headers.values()] == []
    assert [headers.get("x-farm-agent-secret") for url, headers in sent if url.endswith("/change-sets")] == [config.FARM_AGENT_SECRET]
    assert "WA_APPROVAL_SECRET" not in env.reads
    assert "WA_APPROVAL_SECRET" not in env
    assert [p["type"] for p in inbox.status(HZ, turn_id)["proposals"]] == ["set_priority", "feedback", "open_gate"]


def test_hz1055_the_web_agent_refuses_to_start_holding_the_whatsapp_secret(monkeypatch):
    monkeypatch.setenv("WA_APPROVAL_SECRET", "wa-value")
    monkeypatch.setattr(project_agent.sys, "argv", ["project_agent", "--once"])
    polled = []
    monkeypatch.setattr(ca, "poll_inbox_once", lambda *a, **k: polled.append(a))
    with pytest.raises(SystemExit, match="WA_APPROVAL_SECRET is in this process's environment"):
        project_agent.main()
    assert polled == []


def test_hz1055_the_change_set_still_carries_the_agent_secret_after_the_drop(monkeypatch, serve, stub, hubs):
    """config captured FARM_AGENT_SECRET at import; dropping the name from the
    environment does not disarm the web agent's one write."""
    monkeypatch.setattr(config, "FARM_AGENT_SECRET", "agent-value")
    monkeypatch.setenv("FARM_AGENT_SECRET", "agent-value")
    project_agent.credentials.drop_from_process_environ()
    assert "FARM_AGENT_SECRET" not in os.environ
    Model(monkeypatch, {"reply": "Proposed.", "actions": [PROPOSE]})
    web_turn(HZ, "Tighten the HZ-12 metric")
    sent = []
    real_post = httpx.post
    monkeypatch.setattr(ca.httpx, "post", lambda url, **kw: sent.append(kw.get("headers")) or real_post(url, **kw))

    poll_web(stub)

    assert sent == [{"x-farm-agent-secret": "agent-value"}]
