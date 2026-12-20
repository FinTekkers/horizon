"""HZ-992: one agent session per project — the farm half.

The snapshot is fixtures/snapshot_multi_project.json (Horizon id 2 and
FinTekkers id 3 enabled, Ledger id 4 disabled), plus a FinTekkers Plan and an
unowned item. The model is a recorder; farmd and the Node server are
StubHorizon, so "no POST" is checked against real HTTP. The web journey runs
through farmd's real FastAPI app.

conftest hard-assigns FARM_HOME, STATE_DIR and the secrets before any farm
import, so nothing here reaches the real farm; this file spawns no process.
"""

import copy
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from farm import concierge_agent as ca
from farm import concierge_routing as routing
from farm import config, farmd, project_agent_inbox as inbox, project_agent_session as sessions, workspaces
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
        for pattern in ("*/t_*.json", "*/reset.json"):
            for path in inbox.INBOX_DIR.glob(pattern):
                path.unlink()
        for path in STATE_DIR.glob("concierge-session-_p*"):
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


def web_turn(project_id, text):
    turn_id = inbox.enqueue(project_id, text, "web")
    return turn_id


def turn_files(project_id):
    return sorted((inbox.INBOX_DIR / str(project_id)).glob("t_*.json"))


# ---- metric 1: A's session cannot read B ----


def test_metric_1_a_web_turn_naming_bs_item_plan_and_repo_gets_three_refusals_and_no_b_data(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"reply": "Those belong to FinTekkers."})
    state = state_of()
    turn_id = web_turn(HZ, f"Tell me about US-12, the Plan US-40 and the repo {US_REPO}")

    poll(state, stub)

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

    poll(state_of(), stub)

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

    poll(state_of(), stub)

    assert [p for p, _ in stub.posts()] == [f"/internal/projects/{HZ}/change-sets"]
    assert stub.change_sets == [(HZ, {"plan": "HZ-12", "metric": "1. Sharper.", "source": {"kind": "project-agent", "turnId": turn_id}})]
    assert stub.credential_headers_for("/change-sets") == [["x-wa-approval-secret"]]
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
    state = state_of()
    with pytest.raises(RuntimeError):
        poll(state, stub)
    monkeypatch.setattr(inbox, "finish", real_finish)

    poll(state, stub)
    poll(state, stub)

    assert len(model.calls) == 1
    assert len(stub.change_sets) == 1
    assert inbox.status(HZ, turn_id)["status"] == "pending"  # claimed, never re-run


def test_metric_2_a_second_proposal_in_one_turn_is_dropped_with_a_note(monkeypatch, serve, stub, hubs):
    second = {**PROPOSE, "metric": "1. Another one."}
    Model(monkeypatch, {"reply": "Two!", "actions": [PROPOSE, second]})
    turn_id = web_turn(HZ, "Propose two sets for HZ-12")

    poll(state_of(), stub)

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
        state = state_of()
        state.save_session("sess-us", US, ca.CHANNEL_WEB)  # HZ-1060: hand-offs resume the web session
        a_turn = web_turn(HZ, "Propose the HZ-12 set")

        poll(state, stub)

        a_notes = inbox.status(HZ, a_turn)["notes"]
        assert "↪ 1 piece(s) held for FinTekkers and handed to its agent" in a_notes
        [b_file] = turn_files(US)
        b_turn = json.loads(b_file.read_text())
        assert b_turn["source"] == "handoff"
        assert "draft #2 (repo FinTekkers/ui-service)" in b_turn["text"]
        assert len(stub.posts()) == 1  # A's proposal only; nothing filed in B

        poll(state, stub)

        assert len(model.calls) == 2
        assert model.calls[1]["session_id"] == "sess-us"
        assert "Hand-off for project FinTekkers" in model.calls[1]["prompt"]
        assert model.calls[1]["prompt"].startswith("Channel: web\n")
        assert len(stub.posts()) == 1  # B's turn made no POST at all
        b_status = inbox.status(US, b_turn["turnId"])
        assert b_status["status"] == "done"
        assert "(dropped set_priority — a hand-off turn runs no action)" in b_status["notes"]
        assert "(dropped propose_change_set — a hand-off turn runs no action)" in b_status["notes"]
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


def test_a_web_turn_drops_the_whatsapp_only_actions(monkeypatch, serve, stub, hubs):
    Model(monkeypatch, {"reply": "ok", "actions": [{"type": "set_priority", "item_id": "HZ-12", "priority": "Low"}, {"type": "feedback", "item_id": "HZ-12", "message": "x"}]})
    turn_id = web_turn(HZ, "lower HZ-12")

    poll(state_of(), stub)

    assert stub.posts() == []
    assert "(dropped set_priority for HZ-12 — it needs WhatsApp)" in inbox.status(HZ, turn_id)["notes"]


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

    poll(state_of(), stub)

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
    state = state_of()
    state.save_session("sess-hz", HZ, ca.CHANNEL_WEB)

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What is left?"}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]
    assert posted.json() == {"turnId": turn_id, "projectId": HZ, "status": "pending"}
    assert farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET).json()["status"] == "pending"

    poll(state, stub)

    done = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET)
    assert done.status_code == 200
    assert done.json()["status"] == "done"
    assert done.json()["reply"] == "Two pieces are left on Horizon."
    assert [c["session_id"] for c in model.calls] == ["sess-hz"]
    assert state.project_session_path(HZ, ca.CHANNEL_WEB).name == f"concierge-session-_p{HZ}-web.txt"
    assert state.session_id(HZ, ca.CHANNEL_WEB) == "sess-1"


def test_metric_5_a_stopped_farm_is_refused_503_and_never_left_pending(monkeypatch):
    monkeypatch.setattr(config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "stopped")
    monkeypatch.setitem(farmd.state, "project", {"id": HZ, "name": "Horizon"})
    res = TestClient(farmd.app).post(f"/agent/projects/{HZ}/messages", json={"text": "hello"}, headers=SECRET)
    assert res.status_code == 503
    assert res.json() == {"error": "agent_unavailable"}
    assert turn_files(HZ) == []


# ---- HZ-1059: the stated 20,000-character limit ----

CHECK_LOG_LINES = [
    "check run 4821 · SS-214 · branch ss-214-cart-totals",
    "== lint ==",
    "src/cart/test_cart.py:4:1 F401 decimal.ROUND_UP imported but unused",
    "== unit tests ==",
    "tests/test_cart.py::test_cart_totals FAILED",
    ">   assert cart.total() == 19.99",
    "E   AssertionError: assert 19.989 == 19.99",
    "1 failed, 127 passed in 6.42s",
]


def stored_text(project_id, turn_id):
    return json.loads((inbox.INBOX_DIR / str(project_id) / f"{turn_id}.json").read_text())["text"]


def check_log(n):
    """A pasted check log of exactly n characters."""
    out = ""
    while len(out) < n:
        out += "\n".join(CHECK_LOG_LINES) + "\n"
    return out[:n]


def test_hz1059_a_20000_char_web_message_is_queued_whole(farmd_client):
    assert inbox.TEXT_MAX == 20000
    text = "x" * 19999 + "y"

    res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": text}, headers=SECRET)

    assert res.status_code == 202
    stored = stored_text(HZ, res.json()["turnId"])
    assert len(stored) == 20000
    assert stored == text


def test_hz1059_a_20001_char_web_message_is_refused_and_nothing_is_queued(farmd_client):
    res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "x" * 20001}, headers=SECRET)

    assert res.status_code == 400
    assert res.json() == {"error": "message_too_long", "limit": 20000}
    assert turn_files(HZ) == []
    with pytest.raises(ValueError):
        inbox.enqueue(HZ, "x" * 20001, "web")
    assert turn_files(HZ) == []


def test_hz1059_an_empty_message_is_still_invalid_body(farmd_client):
    for text in ("", "   ", 7):
        res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": text}, headers=SECRET)
        assert res.status_code == 400
        assert res.json() == {"error": "invalid_body"}
    assert turn_files(HZ) == []


def test_hz1059_farmd_and_the_inbox_read_the_one_text_max(monkeypatch, farmd_client):
    monkeypatch.setattr(inbox, "TEXT_MAX", 10)

    refused = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "x" * 11}, headers=SECRET)
    assert refused.status_code == 400
    assert refused.json() == {"error": "message_too_long", "limit": 10}
    assert turn_files(HZ) == []

    ok = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "x" * 10}, headers=SECRET)
    assert ok.status_code == 202
    with pytest.raises(ValueError):
        inbox.enqueue(HZ, "x" * 11, "web")


def test_hz1059_a_handoff_turn_is_not_checked_and_keeps_its_text_whole():
    text = "h" * 20001
    turn_id = inbox.enqueue(US, text, "handoff")
    assert stored_text(US, turn_id) == text


def test_hz1059_a_1945_char_check_log_reaches_the_agent_whole_and_gets_a_reply(monkeypatch, serve, stub, hubs, farmd_client):
    model = Model(monkeypatch, {"reply": "Two checks failed, both in test_cart.py."})
    state = state_of()
    state.save_session("sess-hz", HZ)
    log = check_log(1945)
    assert len(log) == 1945

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": log}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]

    poll(state, stub)

    assert len(model.calls) == 1
    assert log in model.calls[0]["prompt"]
    done = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET)
    assert done.json()["status"] == "done"
    assert done.json()["reply"] == "Two checks failed, both in test_cart.py."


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
    Model(monkeypatch, {"reply": "Two pieces are left on Horizon."})
    dropped = []
    monkeypatch.setattr(ca.credentials, "drop_from_process_environ", lambda: dropped.append(True) or [])
    monkeypatch.setattr(ca.sys, "argv", ["concierge_agent", "--once"])
    cursor = STATE_DIR / f"concierge-cursor-{ca.CONCIERGE_KEY}.txt"

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What is left?"}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]

    ca.main()  # no SystemExit: an empty allowlist only matters with WhatsApp on

    done = farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET).json()
    assert done["status"] == "done"
    assert done["reply"] == "Two pieces are left on Horizon."
    assert dropped == [True]  # the credential is still dropped before any model runs
    assert whatsapp_off == []  # WhatsApp was never polled
    assert not cursor.exists()


def test_hz1053_two_projects_keep_their_own_session_files_across_a_restart(monkeypatch, whatsapp_off, serve, stub, hubs):
    model = Model(monkeypatch)
    state = ca.ConciergeState(ca.CONCIERGE_KEY, None)
    hz_turn, us_turn = web_turn(HZ, "What is left on Horizon?"), web_turn(US, "What is left on FinTekkers?")
    hz_file, us_file = state.project_session_path(HZ, ca.CHANNEL_WEB), state.project_session_path(US, ca.CHANNEL_WEB)

    ca.poll_turns_once(None, state)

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
    assert sorted(p.name for p in STATE_DIR.glob("concierge-session-_p*.txt")) == sorted([hz_file.name, us_file.name])
    assert not state.project_session_path(HZ).exists()  # nor WhatsApp's
    assert not state.session_path.exists()  # the shared session was not written

    # The agent restarts: a fresh state reads each session back from disk.
    restarted = ca.ConciergeState(ca.CONCIERGE_KEY, None)
    model.calls.clear()
    web_turn(HZ, "And on Horizon now?")
    web_turn(US, "And on FinTekkers now?")

    ca.poll_turns_once(None, restarted)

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


def test_hz1053_whatsapp_on_poll_once_polls_whatsapp_and_falls_back_to_the_inbox(monkeypatch):
    calls = []
    monkeypatch.setattr(ca, "poll_messages_once", lambda t, s: calls.append("whatsapp"))
    monkeypatch.setattr(ca, "poll_inbox_once", lambda s: calls.append("inbox"))
    t = FakeTransport()
    ca.poll_turns_once(t, state_of(t))
    assert calls == ["whatsapp"]

    calls.clear()

    def bridge_down(t, s):
        calls.append("whatsapp")
        raise ca.TransportError("bridge down")

    monkeypatch.setattr(ca, "poll_messages_once", bridge_down)
    ca.poll_turns_once(t, state_of(t))
    assert calls == ["whatsapp", "inbox"]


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
    assert res.json()["error"] == inbox.CAUSE_TEXT[inbox.NO_REPLY]
    assert res.json()["errorCode"] == "no_reply"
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

    plan = farmd_client.get(f"/internal/projects/{HZ}/items/US-40/plan")
    assert plan.status_code == 404


# ---- HZ-1060: New conversation and rollover ----


class UsageModel(Model):
    """A Model whose calls report usage: each answer is (reply, usage, num_turns)."""

    def __init__(self, monkeypatch, *answers):
        super().__init__(monkeypatch)
        self.answers = list(answers)

    def __call__(self, prompt, **kwargs):
        self.calls.append({"prompt": prompt, **kwargs})
        reply, usage, num_turns = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        return {"result": json.dumps(reply), "session_id": f"sess-{len(self.calls)}", "usage": usage, "num_turns": num_turns}


def usage(input_tokens, output_tokens=0):
    return {"input_tokens": input_tokens, "output_tokens": output_tokens, "cache_read_tokens": 0, "cache_write_tokens": 0, "cost_usd": 0.0}


def web_files(project_id):
    return [sessions.web_session_path(project_id), sessions.web_usage_path(project_id)]


def file_bytes(paths):
    return {str(p): p.read_bytes() if p.exists() else None for p in paths}


def all_turn_files():
    return {str(p): p.read_bytes() for p in inbox.INBOX_DIR.glob("*/t_*.json")}


def seed_web(project_id, session_id, tokens):
    sessions.web_session_path(project_id).write_text(session_id)
    sessions.web_usage_path(project_id).write_text(json.dumps({"contextTokens": tokens, "estimated": False, "at": 1.0}))


def test_hz1060_metric_1_new_conversation_in_a_starts_a_fresh_session_while_b_reuses_its_own(monkeypatch, serve, stub, hubs, farmd_client):
    model = Model(monkeypatch)
    state = state_of()
    seed_web(HZ, "sess-A", 10)
    seed_web(US, "sess-B", 10)
    state.save_session("sess-wa-A", HZ)  # A's WhatsApp session
    web_turn(HZ, "an earlier Horizon turn")
    before_b, before_wa, before_turns = file_bytes(web_files(US)), file_bytes([state.project_session_path(HZ)]), all_turn_files()

    res = farmd_client.post(f"/agent/projects/{HZ}/conversations", headers=SECRET)

    assert res.status_code == 200
    assert res.json() == {"projectId": HZ, "resetAt": inbox.last_reset_at(HZ)}
    assert not any(p.exists() for p in web_files(HZ))
    # Guardrails 1-3: B's files, A's WhatsApp session and every turn file are untouched.
    assert file_bytes(web_files(US)) == before_b
    assert file_bytes([state.project_session_path(HZ)]) == before_wa
    assert all_turn_files() == before_turns
    assert inbox.last_reset_at(US) == 0.0

    inbox.fail(HZ, json.loads(next(iter(before_turns.values())))["turnId"], inbox.MODEL_ERROR)
    web_turn(HZ, "What is left on Horizon?")
    web_turn(US, "What is left on FinTekkers?")
    poll(state, stub)

    by_project = {(HZ if "on Horizon?" in c["prompt"] else US): c["session_id"] for c in model.calls}
    assert by_project == {HZ: None, US: "sess-B"}


@pytest.mark.parametrize("path", ["first call", "retry"])
def test_hz1060_a_reset_during_a_turn_keeps_neither_its_session_nor_its_size(monkeypatch, serve, stub, hubs, farmd_client, path):
    calls = []

    def model(prompt, **kwargs):
        calls.append(kwargs["session_id"])
        if path == "first call" or len(calls) == 2:
            # The owner presses New conversation while this call runs.
            assert farmd_client.post(f"/agent/projects/{HZ}/conversations", headers=SECRET).status_code == 200
        result = "not json at all" if path == "retry" and len(calls) == 1 else json.dumps({"reply": "ok"})
        return {"result": result, "session_id": f"sess-late-{len(calls)}", "usage": usage(50_000), "num_turns": 1}

    monkeypatch.setattr(ca, "run_agent", model)
    state = state_of()
    seed_web(HZ, "sess-old", 10)
    turn_id = web_turn(HZ, "What is left?")

    poll(state, stub)

    assert inbox.status(HZ, turn_id)["status"] == "done"
    assert calls[0] == "sess-old"
    assert not any(p.exists() for p in web_files(HZ))

    calls.clear()
    monkeypatch.setattr(ca, "run_agent", lambda prompt, **kw: calls.append(kw["session_id"]) or {"result": json.dumps({"reply": "ok"}), "session_id": "sess-new"})
    web_turn(HZ, "And now?")
    poll(state, stub)
    assert calls == [None]


def test_hz1060_the_reset_route_works_with_whatsapp_off_and_refuses_a_wrong_secret(whatsapp_off, farmd_client):
    seed_web(HZ, "sess-A", 10)
    before = file_bytes(web_files(HZ))

    for headers in ({}, {"x-farm-secret": "not-the-secret"}):
        res = farmd_client.post(f"/agent/projects/{HZ}/conversations", headers=headers)
        assert res.status_code == 401
    assert file_bytes(web_files(HZ)) == before
    assert inbox.last_reset_at(HZ) == 0.0

    res = farmd_client.post(f"/agent/projects/{HZ}/conversations", headers=SECRET)
    assert res.status_code == 200
    assert res.json()["projectId"] == HZ
    assert not any(p.exists() for p in web_files(HZ))
    assert whatsapp_off == []


def test_hz1060_metric_3_rollover_fires_at_the_real_request_size_not_the_summed_one(monkeypatch, serve, stub, hubs):
    monkeypatch.setattr(config, "FARM_AGENT_ROLLOVER_AT", 1000)
    model = UsageModel(
        monkeypatch,
        ({"reply": "First answer."}, usage(2000, 10), 4),  # 4 requests of ~500: summed 2000 is over, each is under
        ({"reply": "Second answer."}, usage(1200, 10), 1),  # one request over the threshold
        ({"reply": "Third answer, fresh session."}, usage(300, 10), 1),
    )
    state = state_of()
    state.save_session("sess-wa-A", HZ)
    seed_web(US, "sess-B", 10)
    others = file_bytes([state.project_session_path(HZ), *web_files(US)])

    first = web_turn(HZ, "First question?")
    poll(state, stub)
    assert sessions.context_tokens(HZ) == 2000 // 4 + 10
    turns_so_far = all_turn_files()
    second = web_turn(HZ, "Second question?")
    poll(state, stub)
    assert inbox.status(HZ, second)["rolledOverAt"] is None
    assert sessions.context_tokens(HZ) == 1210
    turns_so_far = all_turn_files()
    third = web_turn(HZ, "Third question?")
    poll(state, stub)

    assert [c["session_id"] for c in model.calls] == [None, "sess-1", None]
    status = inbox.status(HZ, third)
    assert status["status"] == "done"
    assert status["reply"] == "Third answer, fresh session."
    assert isinstance(status["rolledOverAt"], float)
    prompt = model.calls[2]["prompt"]
    assert prompt.startswith("Channel: web\n")
    for text in ("Owner: First question?", "Agent: First answer.", "Owner: Second question?", "Agent: Second answer."):
        assert text in prompt, text
    assert inbox.status(HZ, first)["rolledOverAt"] is None
    # Guardrails 1-3: earlier turns, B's web session and A's WhatsApp session are untouched.
    assert {k: v for k, v in all_turn_files().items() if k in turns_so_far} == turns_so_far
    assert file_bytes([state.project_session_path(HZ), *web_files(US)]) == others


def test_hz1060_metric_3_with_no_usage_the_estimate_still_rolls_over(monkeypatch, serve, stub, hubs):
    """Muse reports no usage: the size is estimated from the text."""
    monkeypatch.setattr(config, "FARM_AGENT_ROLLOVER_AT", 50)
    model = UsageModel(monkeypatch, ({"reply": "No usage here."}, None, None))
    state = state_of()

    web_turn(HZ, "What is left?")
    poll(state, stub)
    tracked = json.loads(sessions.web_usage_path(HZ).read_text())
    assert tracked["estimated"] is True
    assert tracked["contextTokens"] >= len(model.calls[0]["prompt"]) // sessions.CHARS_PER_TOKEN >= 50

    turn_id = web_turn(HZ, "And now?")
    poll(state, stub)

    assert [c["session_id"] for c in model.calls] == [None, None]
    assert inbox.status(HZ, turn_id)["status"] == "done"
    assert isinstance(inbox.status(HZ, turn_id)["rolledOverAt"], float)


def test_hz1060_metric_3_a_thread_past_the_rollover_size_is_compacted_and_the_turn_still_replies(monkeypatch, serve, stub, hubs):
    """HZ-1061's web turn carries the stored thread and runs fresh, so its
    rollover leaves out the oldest turns: the newest that fit are kept."""
    monkeypatch.setattr(config, "FARM_AGENT_ROLLOVER_AT", 20)  # 80 characters
    model = Model(monkeypatch, {"reply": "Still here."})
    history = [
        {"turnId": f"t_fit000{n}", "text": f"Owner line {n} " + "x" * 20, "status": "done", "reply": f"Reply {n} " + "y" * 10}
        for n in (1, 2, 3)
    ]
    turn_id = inbox.enqueue(HZ, "And now?", "web", history=inbox.clean_history(history))

    ca.poll_inbox_once(state_of(), stub.url, farmd_url=stub.url)

    status = inbox.status(HZ, turn_id)
    assert (status["status"], status["reply"]) == ("done", "Still here.")
    assert isinstance(status["rolledOverAt"], float)
    [call] = model.calls
    assert call["session_id"] is None
    assert "Conversation so far on the Agent screen (1 earlier turns, oldest first):" in call["prompt"]
    assert "(2 older turns were left out: the conversation passed its size limit.)" in call["prompt"]
    assert "Owner line 3" in call["prompt"] and "Owner line 1" not in call["prompt"] and "Owner line 2" not in call["prompt"]


def test_hz1060_a_thread_under_the_rollover_size_is_sent_whole():
    history = [{"text": "a", "reply": "b", "error": None}] * 3
    assert sessions.fit_history(history) == (history, 0)


def test_hz1060_guardrail_3_whatsapp_resumes_its_own_session_after_a_web_reset_and_a_rollover(monkeypatch, serve, stub, hubs, farmd_client):
    monkeypatch.setattr(config, "FARM_AGENT_ROLLOVER_AT", 1000)
    model = Model(monkeypatch)
    t = FakeTransport()
    state = state_of(t)
    state.save_session("sess-wa-hz", HZ)
    wa_file = state.project_session_path(HZ)
    before = wa_file.read_bytes()

    seed_web(HZ, "sess-web", 10)
    assert farmd_client.post(f"/agent/projects/{HZ}/conversations", headers=SECRET).status_code == 200
    seed_web(HZ, "sess-web-2", 5000)
    rolled = web_turn(HZ, "What is left?")
    poll(state, stub, t)
    assert isinstance(inbox.status(HZ, rolled)["rolledOverAt"], float)
    assert wa_file.read_bytes() == before

    t.seed("feedback on HZ-12: ship it")
    poll(state, stub, t)

    assert [c["session_id"] for c in model.calls] == [None, "sess-wa-hz"]


# ---- HZ-1061: a web turn's history is Horizon's stored thread ----

HISTORY = [
    {"turnId": "t_hist0001", "text": "First owner line", "status": "done", "reply": "First agent reply", "notes": [], "changeSetId": None, "error": None, "at": "2026-12-18 10:00:00"},
    {"turnId": "t_hist0002", "text": "Second owner line", "status": "failed", "reply": None, "notes": [], "changeSetId": None, "error": "the agent hit an error", "at": "2026-12-18 10:01:00"},
    {"turnId": "t_hist0003", "text": "Third owner line", "status": "pending", "reply": None, "notes": [], "changeSetId": None, "error": None, "at": "2026-12-18 10:02:00"},
]


def test_hz1061_metric_3_farmd_keeps_the_posted_history_and_the_prompt_lists_exactly_it_in_order(monkeypatch, serve, stub, hubs, farmd_client):
    model = Model(monkeypatch, {"reply": "Noted."})
    state = state_of()
    state.save_session("sess-hz", HZ)
    session_file = state.project_session_path(HZ)
    saved = []
    monkeypatch.setattr(state, "save_session", lambda *a: saved.append(a))

    posted = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "What next?", "history": HISTORY}, headers=SECRET)
    assert posted.status_code == 202
    turn_id = posted.json()["turnId"]
    queued = json.loads(turn_files(HZ)[0].read_text())
    assert [(h["turnId"], h["text"], h["status"]) for h in queued["history"]] == [(h["turnId"], h["text"], h["status"]) for h in HISTORY]
    assert "history" not in farmd_client.get(f"/agent/projects/{HZ}/messages/{turn_id}", headers=SECRET).json()

    ca.poll_inbox_once(state, stub.url, farmd_url=stub.url)

    assert inbox.status(HZ, turn_id)["status"] == "done"
    [call] = model.calls
    lines = call["prompt"].splitlines()
    start = lines.index("Conversation so far on the Agent screen (3 earlier turns, oldest first):")
    assert lines[start + 1 : start + 7] == [
        "1. Owner: First owner line",
        "   Agent: First agent reply",
        "2. Owner: Second owner line",
        "   Agent: (no reply: the agent hit an error)",
        "3. Owner: Third owner line",
        "   Agent: (no reply yet)",
    ]
    assert call["session_id"] is None
    assert saved == []
    assert session_file.read_text() == "sess-hz"


def test_hz1061_a_web_turn_with_history_resumes_and_saves_no_session_even_on_the_retry(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch, {"not_a_reply": True}, {"reply": "Second try."})
    state = state_of()
    state.save_session("sess-hz", HZ)
    saved = []
    monkeypatch.setattr(state, "save_session", lambda *a: saved.append(a))
    turn_id = inbox.enqueue(HZ, "Again?", "web", history=inbox.clean_history(HISTORY))

    ca.poll_inbox_once(state, stub.url, farmd_url=stub.url)

    assert inbox.status(HZ, turn_id)["reply"] == "Second try."
    assert [c["session_id"] for c in model.calls] == [None, None]
    assert saved == []
    assert state.project_session_path(HZ).read_text() == "sess-hz"


def test_hz1061_a_web_turn_without_history_and_a_handoff_still_resume_the_session(monkeypatch, serve, stub, hubs):
    model = Model(monkeypatch)
    state = state_of()
    # HZ-1060: web and hand-off turns resume the project's web session file.
    state.save_session("sess-hz", HZ, ca.CHANNEL_WEB)
    web_turn(HZ, "Old server turn")
    ca.poll_inbox_once(state, stub.url, farmd_url=stub.url)
    assert [c["session_id"] for c in model.calls] == ["sess-hz"]
    assert "Conversation so far" not in model.calls[0]["prompt"]


def test_hz1061_an_empty_history_is_said_so_in_the_prompt():
    turn = {"turnId": "t_abcdef", "projectId": HZ, "source": "web", "text": "Hi", "history": []}
    prompt = ca.build_turn_prompt(turn, {"id": HZ, "name": "Horizon"}, copy.deepcopy(SNAP))
    assert "Conversation so far on the Agent screen: (none; this is the first message)" in prompt


@pytest.mark.parametrize(
    "history",
    [{"not": "a list"}, [{"text": 7}], ["plain string"], [{"text": "x"}] * (inbox.HISTORY_MAX + 1)],
    ids=["not-list", "text-not-str", "entry-not-object", "over-limit"],
)
def test_hz1061_farmd_refuses_a_malformed_history_400_and_logs_no_text(history, farmd_client, capsys, caplog):
    res = farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "Secret body text 5e2d", "history": history}, headers=SECRET)
    assert res.status_code == 400
    assert res.json() == {"error": "invalid_body"}
    assert turn_files(HZ) == []
    out = capsys.readouterr()
    for logged in (out.out, out.err, caplog.text):
        assert "Secret body text" not in logged


def test_hz1061_farmd_cuts_each_history_entry_to_its_cap(farmd_client):
    long = [{"turnId": "t_long0001", "text": "o" * (inbox.TEXT_MAX + 50), "status": "done", "reply": "r" * (inbox.HISTORY_REPLY_MAX + 50)}]
    assert farmd_client.post(f"/agent/projects/{HZ}/messages", json={"text": "hi", "history": long}, headers=SECRET).status_code == 202
    [kept] = json.loads(turn_files(HZ)[0].read_text())["history"]
    assert len(kept["text"]) == inbox.TEXT_MAX
    assert len(kept["reply"]) == inbox.HISTORY_REPLY_MAX


def test_hz1061_a_web_turn_with_history_logs_no_message_or_history_text(monkeypatch, serve, stub, hubs, capsys, caplog):
    Model(monkeypatch, {"reply": "Secret reply text 3b8e"})
    secret_history = [{"turnId": "t_hist0009", "text": "Secret history text 1a4c", "status": "done", "reply": "Secret old reply 2d6f"}]
    inbox.enqueue(HZ, "Secret owner text 8f0a", "web", history=inbox.clean_history(secret_history))
    ca.poll_inbox_once(state_of(), stub.url, farmd_url=stub.url)
    out = capsys.readouterr()
    for logged in (out.out, out.err, caplog.text):
        for secret in ("Secret owner text", "Secret history text", "Secret old reply", "Secret reply text"):
            assert secret not in logged
