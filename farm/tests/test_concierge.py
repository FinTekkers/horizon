"""Concierge pipeline tests (HZ-7): FakeTransport + fake_claude + a stub
Horizon server — the CI gate for "user can communicate via WhatsApp".

The real-bridge leg lives in test_e2e_whatsapp.py (FARM_WA_E2E=1, manual).
"""

import json

import httpx
import pytest

from farm import concierge_agent as ca
from domain.py import providers as domain_providers
from farm import config
from farm.config import ensure_dirs
from wa_fakes import FakeTransport, StubHorizon

STRANGER = "19998887777@s.whatsapp.net"

# HZ-398: ids read from domain/providers.json — Muse's pinned default, and a
# declared Claude id to stand in for the operator's emergency override.
MUSE_DEFAULT = domain_providers.default_model("muse")
EMERGENCY_MODEL = domain_providers.PROVIDERS["claude"]["models"][1]["id"]


@pytest.fixture(autouse=True)
def allowlist(monkeypatch):
    # wa_fakes.FakeTransport seeds from 15550001111 by default
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", ["15550001111"])


@pytest.fixture
def stub():
    s = StubHorizon(
        items=[
            {
                "id": "HZ-7",
                "title": "WhatsApp for the farm",
                "priority": "Medium",
                "desc": "talk to the farm from your phone",
                "metric": "round trip works",
                "paused": False,
                "activeRun": None,
                "stepOutputs": {"6": {"artifact": "# Impl plan\ntransport seam", "attempt": 1}},
            }
        ]
    )
    yield s
    s.close()


def make_state(transport, slug):
    ensure_dirs()
    return ca.ConciergeState(slug, transport)


# ---- the round trip ----


def test_round_trip_message_to_action_to_reply_to_cursor(stub):
    t = FakeTransport()
    state = make_state(t, "rt")
    msg = t.seed("set HZ-7 priority to Critical")

    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 1

    # action hit the server with the validated enum value
    assert stub.posts("/priority-via-whatsapp") == [
        ("/api/items/HZ-7/priority-via-whatsapp", {"priority": "Critical", "senderJid": msg.sender_jid, "sender": "...1111"})
    ]
    # reply went back to the same chat and reports the outcome
    assert len(t.sent) == 1
    chat, text = t.sent[0]
    assert chat == msg.chat_jid
    assert "HZ-7 priority set to Critical" in text
    # cursor + dedupe record persisted
    assert state.cursor == msg.cursor
    assert state.cursor_path.read_text() == str(msg.cursor)
    assert state.is_processed(msg.msg_id)


def test_question_produces_reply_but_no_actions(stub):
    t = FakeTransport()
    state = make_state(t, "question")
    t.seed("what's the status of HZ-7?")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert stub.posts() == []
    assert len(t.sent) == 1


def test_first_run_baselines_instead_of_replaying_history(stub):
    t = FakeTransport()
    t.seed("set HZ-7 priority to Low")  # already in the store before we start
    state = make_state(t, "baseline")
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 0
    assert stub.posts() == []
    assert t.sent == []


# ---- security: allowlist and action whitelist ----


def test_non_allowlisted_sender_is_dropped_silently(stub):
    t = FakeTransport()
    state = make_state(t, "stranger")
    msg = t.seed("set HZ-7 priority to Critical", sender=STRANGER, chat=STRANGER)
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 0
    assert stub.requests == []  # not even a snapshot fetch
    assert t.sent == []  # no reply that would confirm the bot exists
    assert state.cursor == msg.cursor  # but the message is consumed


def test_empty_allowlist_means_deny_all(stub, monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", [])
    t = FakeTransport()
    state = make_state(t, "denyall")
    t.seed("set HZ-7 priority to Critical")  # even the usual allowed sender
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 0
    assert stub.requests == []
    assert t.sent == []


def test_gate_approval_attempt_is_dropped_before_any_http_call(stub):
    t = FakeTransport()
    state = make_state(t, "gate")
    t.seed("approve the gate on HZ-7")  # fake_claude emits {"type": "approve_gate"}
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert stub.posts() == []  # the action never reached the server
    assert len(t.sent) == 1
    assert "dropped unsupported action" in t.sent[0][1]


def test_media_only_messages_are_skipped_without_crashing(stub):
    t = FakeTransport()
    state = make_state(t, "media")
    msg = t.seed("")  # media row: no text content
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 0
    assert t.sent == []
    assert state.cursor == msg.cursor


# ---- HZ-15: item wizard + gate choice are wired ahead of the Claude call ----


def test_new_item_trigger_is_intercepted_by_the_wizard_and_never_reaches_claude(stub, monkeypatch):
    def boom(*a, **kw):
        raise AssertionError("Claude must not be called for a [New Item] trigger")

    monkeypatch.setattr(ca, "run_agent", boom)
    t = FakeTransport()
    state = make_state(t, "wizard-no-claude")
    t.seed("[New Item] Something new")
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 1
    assert "outcome" in t.sent[-1][1].lower()


def test_bare_numeric_reply_with_a_pending_gate_choice_never_reaches_claude(monkeypatch):
    def boom(*a, **kw):
        raise AssertionError("Claude must not be called to resolve a numbered gate choice")

    monkeypatch.setattr(ca, "run_agent", boom)
    stub = StubHorizon(items=[{"id": "HZ-7"}])
    try:
        t = FakeTransport()
        state = make_state(t, "choice-no-claude")
        from farm import wizard

        wizard.offer_gate_choices(
            "15550001111@s.whatsapp.net",
            "15550001111@s.whatsapp.net",
            [{"item_id": "HZ-7", "step_index": 12, "label": "Accept the code"}],
            state.choice_store,
        )
        t.seed("1")
        assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 1
        assert "Approved HZ-7" in t.sent[-1][1]
        assert stub.approvals == [("HZ-7", 12, {"sender": "...1111", "senderJid": "15550001111@s.whatsapp.net"})]
    finally:
        stub.close()


def test_full_create_then_approve_loop_entirely_via_whatsapp(monkeypatch):
    """The literal success metric: create a work item and work it through
    (here, to gate approval) entirely over WhatsApp — no other interface."""
    created_id = "HZ-90"
    stub = StubHorizon(create_item_result=(200, {"ok": True, "id": created_id}))
    stub.known_ids.add(created_id)
    try:
        t = FakeTransport()
        state = make_state(t, "e2e")

        # 1) create the item via the wizard — deterministic, no Claude involved.
        t.seed("[New Item] Ship the thing")
        assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 1
        t.seed("users can do X")
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        t.seed("X happens 95% of the time")
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        t.seed("skip")
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        t.seed("2")  # High
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        t.seed("1")  # create
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        assert stub.created_items == [
            {"title": "Ship the thing", "outcome": "users can do X", "metric": "X happens 95% of the time",
             "guardrails": "", "priority": "High"}
        ]
        assert f"Created {created_id}!" in t.sent[-1][1]

        # 2) ask what's pending approval — Claude lists it and offers a numbered choice.
        def fake_run(prompt, **kw):
            inner = {
                "reply": f"{created_id} is awaiting approval at 'Accept the code'. Reply 1 to approve.",
                "actions": [],
                "gate_options": [{"item_id": created_id, "step_index": 12, "label": "Accept the code"}],
            }
            return {"result": json.dumps(inner), "session_id": "s1"}

        monkeypatch.setattr(ca, "run_agent", fake_run)
        t.seed("what's pending my approval?")
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        assert "awaiting approval" in t.sent[-1][1]

        # 3) approve it with a bare number — resolved deterministically, not by Claude.
        t.seed("1")
        ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
        assert stub.approvals == [(created_id, 12, {"sender": "...1111", "senderJid": "15550001111@s.whatsapp.net"})]
        assert f"Approved {created_id}" in t.sent[-1][1]
    finally:
        stub.close()


# ---- gate_options validation (the WhatsApp radio-button proxy) ----


def test_validate_reply_accepts_well_formed_gate_options():
    _, _, notes, gate_options = ca.validate_reply(
        {"reply": "ok", "actions": [], "gate_options": [{"item_id": "HZ-7", "step_index": 12, "label": "Accept the code"}]}
    )
    assert gate_options == [{"item_id": "HZ-7", "step_index": 12, "label": "Accept the code"}]
    assert notes == []


def test_validate_reply_drops_malformed_gate_options():
    _, _, notes, gate_options = ca.validate_reply(
        {
            "reply": "ok",
            "actions": [],
            "gate_options": [
                {"item_id": "", "step_index": 1, "label": "x"},  # empty item_id
                {"item_id": "HZ-7", "step_index": "12", "label": "x"},  # step_index not an int
                {"item_id": "HZ-7", "step_index": -1, "label": "x"},  # negative
                {"item_id": "HZ-7", "step_index": 1, "label": ""},  # empty label
                "not even a dict",
            ],
        }
    )
    assert gate_options == []
    assert len(notes) == 5
    assert all("malformed gate_options" in n for n in notes)


def test_validate_reply_caps_gate_options_at_nine():
    many = [{"item_id": f"HZ-{i}", "step_index": 1, "label": "x"} for i in range(12)]
    _, _, _, gate_options = ca.validate_reply({"reply": "ok", "actions": [], "gate_options": many})
    assert len(gate_options) == 9


# ---- delivery semantics ----


# HZ-790: both seed an item parked at a gate, so the note is saved (200) and
# exactly-once is proven on the success path, not on a 401.
def test_duplicate_delivery_executes_actions_exactly_once(gate_stub):
    stub = gate_stub
    t = FakeTransport()
    state = make_state(t, "dup")
    t.seed("feedback for HZ-7: please add more tests")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert len(stub.gate_notes) == 1

    # simulate the crash-replay window: cursor lost, processed store intact
    state.cursor_path.write_text("0")
    replay_state = ca.ConciergeState("dup", t)
    assert replay_state.cursor == 0
    assert ca.poll_messages_once(t, replay_state, stub.url, farmd_url=stub.url) == 0
    assert len(stub.gate_notes) == 1  # still exactly one note
    assert replay_state.cursor > 0  # cursor healed past the old message


def test_send_failure_never_reexecutes_the_action(gate_stub):
    stub = gate_stub
    t = FakeTransport()
    state = make_state(t, "sendfail")
    t.seed("feedback for HZ-7: tighten the seam tests")
    t.fail_send = True
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)  # action runs, send fails, no raise
    assert len(stub.gate_notes) == 1
    assert t.sent == []

    t.fail_send = False
    assert ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url) == 0  # claimed — never replayed
    assert len(stub.gate_notes) == 1


# ---- HZ-786: a note on a running agent step goes through Retry ----

# Punctuation, a comma and a newline: any trimming or rewording of the note
# on its way to the server fails the exact-text assertions below.
NOTE = "use the shorter button copy, please!\nAnd keep the old tests"
RETRY = "/retry-via-whatsapp"


def _item(**overrides):
    item = {"id": "HZ-7", "title": "x", "priority": "Medium", "desc": "", "metric": "", "paused": False,
            "activeRun": {"step_index": 11}, "stepOutputs": {},
            "currentStep": {"index": 11, "key": "change.implement", "label": "Implement", "kind": "agent",
                            "gate": False}}
    item.update(overrides)
    return item


GATE_STEP = {"index": 10, "key": "change.approve-run", "label": "Approve the run", "kind": "gate", "gate": True}


@pytest.fixture
def gate_stub():
    s = StubHorizon(items=[_item(activeRun=None, currentStep=GATE_STEP)])
    yield s
    s.close()


def _note(stub, slug, base_url=None):
    t = FakeTransport()
    state = make_state(t, slug)
    msg = t.seed(f"feedback for HZ-7: {NOTE}")
    ca.poll_messages_once(t, state, base_url or stub.url, farmd_url=stub.url)
    assert len(t.sent) == 1
    return msg, t.sent[0][1]


def test_feedback_on_active_item_warns_about_the_rerun():
    """Metrics 1 and 2: a note on a running agent step posts once to
    retry-via-whatsapp, with the exact note and the current step key, and never
    to /feedback."""
    stub = StubHorizon(items=[_item()], feedback_rerun=True)
    try:
        msg, reply = _note(stub, "rerun")
        assert stub.posts("/feedback") == []
        posts = stub.posts(RETRY)
        assert [path for path, _ in posts] == ["/api/items/HZ-7/retry-via-whatsapp"]
        body = posts[0][1]
        # The exact key set server/test/retry-via-whatsapp.test.mjs posts; the
        # route refuses any other key.
        assert set(body) == {"senderJid", "sender", "from", "note"}
        assert body["note"] == NOTE
        assert body["from"] == "change.implement"
        assert body["senderJid"] == msg.sender_jid
        assert stub.credential_headers_for(RETRY) == [["x-wa-approval-secret"]]
        assert "✓" in reply and "HZ-7" in reply
        assert "re-running" in reply
    finally:
        stub.close()


# ---- HZ-790: a note at a gate, and a priority change, carry the credential ----

GATE_NOTE = "/note-via-whatsapp"
PRIORITY = "/priority-via-whatsapp"


@pytest.mark.parametrize(
    "overrides",
    [{"activeRun": None}, {"activeRun": {"step_index": 10}}],
    ids=["at-gate", "at-gate-stale-run"],
)
def test_a_note_at_a_gate_posts_to_note_via_whatsapp_and_never_to_feedback(overrides, request):
    """Metric 3 and guardrail 3: one post to the gate's note route, by step key,
    with the exact note and the WhatsApp credential; none to /feedback, none
    to retry, and no approval."""
    stub = StubHorizon(items=[_item(currentStep=GATE_STEP, **overrides)])
    try:
        msg, reply = _note(stub, f"gate-note-{request.node.callspec.id}")
        assert stub.posts("/feedback") == []
        assert stub.posts(RETRY) == []
        assert stub.posts(GATE_NOTE) == [
            (
                "/api/items/HZ-7/gates/change.approve-run/note-via-whatsapp",
                {"message": NOTE, "senderJid": msg.sender_jid, "sender": "...1111"},
            )
        ]
        assert stub.credential_headers_for(GATE_NOTE) == [["x-wa-approval-secret"]]
        assert stub.approvals == []
        assert "✓ note saved on HZ-7" in reply
        assert "does not approve the gate" in reply
        assert config.WA_APPROVAL_SECRET not in reply
    finally:
        stub.close()


def test_a_note_at_a_gate_that_has_moved_on_is_not_retried_on_feedback():
    """Metric 3, stale snapshot: the server's 409 becomes a ✗ that says the
    item moved on, and the note is not sent anywhere else."""
    stub = StubHorizon(items=[_item(activeRun=None, currentStep=GATE_STEP)], note_result=(409, {"error": "not_at_gate"}))
    try:
        _msg, reply = _note(stub, "gate-note-stale")
        assert len(stub.posts(GATE_NOTE)) == 1
        assert stub.posts("/feedback") == []
        assert stub.posts(RETRY) == []
        assert "✗ HZ-7 has moved on" in reply
        assert "✓" not in reply
    finally:
        stub.close()


def test_a_priority_change_sends_the_credential_and_gets_a_tick(stub):
    """Metric 4: against a stub that enforces login on /priority, the change
    goes to priority-via-whatsapp with the credential and is confirmed."""
    t = FakeTransport()
    state = make_state(t, "priority-credential")
    t.seed("set HZ-7 priority to Critical")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert stub.posts("/priority") == []
    assert [path for path, _ in stub.posts(PRIORITY)] == ["/api/items/HZ-7/priority-via-whatsapp"]
    assert stub.credential_headers_for(PRIORITY) == [["x-wa-approval-secret"]]
    assert stub.priorities == [("HZ-7", stub.posts(PRIORITY)[0][1])]
    reply = t.sent[0][1]
    assert "✓ HZ-7 priority set to Critical" in reply
    assert config.WA_APPROVAL_SECRET not in reply


def test_a_priority_change_with_no_credential_set_makes_no_call(stub, monkeypatch):
    """Metric 4 and guardrail 2: with no WA_APPROVAL_SECRET on this host the
    change is refused locally, with a ✗, and nothing is sent."""
    monkeypatch.setattr(config, "WA_APPROVAL_SECRET", "")
    t = FakeTransport()
    state = make_state(t, "priority-no-secret")
    t.seed("set HZ-7 priority to Critical")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert stub.posts() == []
    reply = t.sent[0][1]
    assert "✗ priority change for HZ-7 failed" in reply
    assert "not configured" in reply


def test_the_stub_answers_401_to_feedback_and_priority_with_no_session(stub):
    """Metric 5: StubHorizon matches production — no session, no write, even
    with the WhatsApp credential."""
    for path, body in [
        ("/api/items/HZ-7/feedback", {"message": NOTE}),
        ("/api/items/HZ-7/priority", {"priority": "High"}),
    ]:
        for headers in [{}, {"x-wa-approval-secret": config.WA_APPROVAL_SECRET}]:
            res = httpx.post(f"{stub.url}{path}", json=body, headers=headers, timeout=5)
            assert res.status_code == 401, path
            assert res.json() == {"error": "login_required"}


def test_the_stub_holds_the_wa_routes_to_the_server_contract(stub):
    """Metrics 3 and 4: no credential is 401, and a body key the server's
    schema refuses is 400, so field drift between the halves fails here."""
    gate = f"{stub.url}/api/items/HZ-7/gates/change.approve-run/note-via-whatsapp"
    priority = f"{stub.url}/api/items/HZ-7/priority-via-whatsapp"
    good_note = {"message": NOTE, "senderJid": "15550001111@s.whatsapp.net", "sender": "David"}
    good_priority = {"priority": "High", "senderJid": "15550001111@s.whatsapp.net", "sender": "David"}
    creds = {"x-wa-approval-secret": config.WA_APPROVAL_SECRET}
    for url, good in [(gate, good_note), (priority, good_priority)]:
        assert httpx.post(url, json=good, timeout=5).status_code == 401
        assert httpx.post(url, json={**good, "target": "Eng"}, headers=creds, timeout=5).status_code == 400
        assert httpx.post(url, json={**good, "senderJid": ""}, headers=creds, timeout=5).status_code == 400
        assert httpx.post(url, json=good, headers=creds, timeout=5).status_code == 200
    assert stub.approvals == []


@pytest.mark.parametrize(
    "overrides",
    [
        {"paused": True},  # paused, with a stale activeRun
        {"activeRun": None},  # queued: an agent step with no run yet
        {"abandoned_at": "2026-11-01 00:00:00"},  # abandoned, with a stale activeRun
        {"currentStep": {"index": 99, "label": "Closed", "kind": "done", "gate": False}},  # finished
        {"abandoned_at": "2026-11-01 00:00:00", "activeRun": None, "currentStep": GATE_STEP},  # abandoned at a gate
    ],
    ids=["paused", "queued", "abandoned", "finished", "abandoned-at-gate"],
)
def test_only_a_running_agent_step_goes_to_retry(overrides, request):
    """Guardrail 3: every state that is neither running nor parked at a gate
    keeps today's /feedback call (HZ-790 sends gate notes to their own route)."""
    stub = StubHorizon(items=[_item(**overrides)])
    try:
        _note(stub, f"not-running-{request.node.callspec.id}")
        assert stub.posts(RETRY) == []
        assert stub.posts(GATE_NOTE) == []
        assert stub.posts("/feedback") == [("/api/items/HZ-7/feedback", {"message": NOTE})]
    finally:
        stub.close()


def test_a_note_for_an_item_missing_from_the_snapshot_goes_to_feedback():
    actions = [{"type": "feedback", "item_id": "HZ-7", "message": NOTE}]
    stub = StubHorizon(items=[_item()])
    try:
        notes = ca.execute_actions(actions, stub.url, items=[], sender="David", sender_jid="15550001111@s.whatsapp.net")
        assert stub.posts(RETRY) == []
        assert stub.posts("/feedback") == [("/api/items/HZ-7/feedback", {"message": NOTE})]
        assert len(notes) == 1
    finally:
        stub.close()


@pytest.mark.parametrize(
    "result",
    [
        (500, {"error": "boom"}),
        (404, {"error": "not_found"}),  # an old server, from before the route
        (409, {"error": "stale_step"}),
        (403, {"error": "sender_not_allowed"}),
    ],
    ids=["server-error", "old-server", "stale", "not-an-approver"],
)
def test_a_failed_retry_replies_with_a_cross_and_the_item_id(result):
    """Metric 5: a non-200 answer gives a ✗ naming the item, and the note is
    not quietly sent to /feedback instead."""
    stub = StubHorizon(items=[_item()], retry_result=result)
    try:
        _msg, reply = _note(stub, f"retry-fail-{result[0]}")
        assert len(stub.posts(RETRY)) == 1
        assert stub.posts("/feedback") == []
        assert "✗" in reply and "HZ-7" in reply
        assert "✓" not in reply
    finally:
        stub.close()


def test_an_unreachable_server_replies_with_a_cross_and_the_item_id():
    """Metric 5, network error: nothing listens at the action URL."""
    stub = StubHorizon(items=[_item()])
    try:
        _msg, reply = _note(stub, "retry-unreachable", base_url="http://127.0.0.1:1")
        assert "✗" in reply and "HZ-7" in reply
        assert "(Horizon unreachable)" in reply
    finally:
        stub.close()


def test_no_approval_credential_replies_with_a_cross_and_sends_nothing(monkeypatch):
    """Guardrail 4: a host without WA_APPROVAL_SECRET drops no note silently."""
    monkeypatch.setattr(config, "WA_APPROVAL_SECRET", "")
    stub = StubHorizon(items=[_item()])
    try:
        _msg, reply = _note(stub, "retry-no-secret")
        assert stub.posts() == []
        assert "✗" in reply and "HZ-7" in reply
        assert "WA_APPROVAL_SECRET" not in reply
    finally:
        stub.close()


def test_unknown_item_becomes_a_friendly_note(stub):
    t = FakeTransport()
    state = make_state(t, "unknown")
    t.seed("set ZZ-99 priority to High")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    # The stub answers 404 only after the credential check passed.
    assert [path for path, _ in stub.posts("/priority-via-whatsapp")] == ["/api/items/ZZ-99/priority-via-whatsapp"]
    assert stub.priorities[0][0] == "ZZ-99"
    assert "couldn't find ZZ-99" in t.sent[0][1]


# ---- model-output robustness ----


def test_invalid_json_reply_is_retried_once(stub, monkeypatch):
    calls = []

    def fake_run(prompt, **kw):
        calls.append(prompt)
        if len(calls) == 1:
            return {"result": "sorry, plain prose with no json", "session_id": "s1"}
        return {"result": json.dumps({"reply": "ok after retry", "actions": []}), "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    t = FakeTransport()
    state = make_state(t, "retry")
    t.seed("hello there")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert len(calls) == 2
    assert "invalid" in calls[1]  # the retry names what was wrong
    assert t.sent[0][1] == "ok after retry"


def test_persistently_invalid_reply_sends_an_error_and_claims(stub, monkeypatch):
    monkeypatch.setattr(ca, "run_agent", lambda prompt, **kw: {"result": "still not json", "session_id": "s1"})
    t = FakeTransport()
    state = make_state(t, "broken")
    msg = t.seed("hello?")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert stub.posts() == []
    assert "hit an error" in t.sent[0][1]
    assert state.is_processed(msg.msg_id)  # never retried forever


# ---- snapshot status lines (what the model gets to answer "what's pending?") ----


def _line(**overrides):
    item = {"id": "HZ-5", "title": "Agent output in tmux", "priority": "High",
            "paused": False, "activeRun": None}
    item.update(overrides)
    return ca._item_line(item)


def test_item_line_flags_a_gate_as_awaiting_human_approval():
    line = _line(currentStep={"index": 12, "label": "Accept the code", "kind": "gate", "gate": True}, pr=12)
    assert 'AWAITING HUMAN APPROVAL at gate "Accept the code" (PR #12)' in line


def test_item_line_flags_merge_conflicts_on_the_accept_gate():
    line = _line(currentStep={"label": "Accept the code", "kind": "gate", "gate": True},
                 pr=12, pr_mergeable=False)
    assert "(PR #12, has merge conflicts)" in line


def test_item_line_names_the_running_step():
    line = _line(currentStep={"label": "Specialist agent implements", "kind": "agent", "gate": False},
                 activeRun={"id": 1, "step_index": 11})
    assert 'agent working on "Specialist agent implements"' in line


def test_item_line_reports_paused_and_closed_states():
    assert 'paused at "Deploy the changes"' in _line(
        paused=True, currentStep={"label": "Deploy the changes", "kind": "agent", "gate": False})
    assert _line(currentStep={"label": "Closed", "kind": "done", "gate": False}).endswith("— closed")


def test_item_line_never_offers_an_abandoned_item_as_awaiting_approval():
    # Abandoned items keep their cursor, so HZ-79 abandoned at gate 5 still has a
    # gate as its current step. It must read as abandoned, never as awaiting,
    # and carry no step_index the model could turn into a gate option.
    line = _line(abandoned_at="2026-09-25 17:56:51",
                 currentStep={"index": 5, "label": "Approve the high-level design", "kind": "gate", "gate": True})
    assert line.endswith("— abandoned")
    assert "AWAITING" not in line and "step_index" not in line


def test_item_line_survives_a_snapshot_without_current_step():
    # An older server (or a test stub) that doesn't send currentStep must not crash the concierge.
    assert _line().endswith("— waiting")
    assert _line(activeRun={"id": 1}).endswith("— step running now")


# ---- named-item detail (status / artifact questions) ----


def _msg(text):
    from farm.whatsapp.transport import Inbound
    return Inbound(msg_id="M-1", chat_jid="c@s.whatsapp.net", sender_jid="15550001111@s.whatsapp.net",
                   text=text, ts="2026-07-20 10:00:00", cursor=1)


def _snapshot_item(**overrides):
    item = {
        "id": "HZ-9", "title": "Project-scoped persona rules", "priority": "High",
        "paused": False, "activeRun": None, "desc": "rules per project", "metric": "parity tests pass",
        "pr": 5, "pr_url": "https://github.com/FinTekkers/horizon/pull/5",
        "release_tag": "deploy-hz-9", "release_url": "https://github.com/FinTekkers/horizon/releases/deploy-hz-9",
        "stepOutputs": {
            "8": {"label": "QA reviews the test plan", "attempt": 2,
                  "output": "verdict: pass-with-conditions", "artifact": "# QA review\nAdd a parity test."},
        },
    }
    item.update(overrides)
    return item


def test_build_prompt_details_a_named_item_with_labeled_steps_and_artifacts():
    prompt = ca.build_prompt(_msg("what did QA say about HZ-9?"), {"items": [_snapshot_item()]})
    assert "PR: #5 https://github.com/FinTekkers/horizon/pull/5" in prompt
    assert "release: deploy-hz-9" in prompt
    assert '8. "QA reviews the test plan" (attempt 2): verdict: pass-with-conditions' in prompt
    assert 'artifact from step 8 "QA reviews the test plan":' in prompt
    assert "Add a parity test." in prompt


def test_build_prompt_keeps_detail_out_of_unnamed_items():
    prompt = ca.build_prompt(_msg("what's in the backlog?"), {"items": [_snapshot_item()]})
    assert "HZ-9" in prompt  # the one-line summary is always there
    assert "artifact from step" not in prompt
    assert "completed steps:" not in prompt


def test_build_prompt_falls_back_to_step_numbers_without_labels():
    item = _snapshot_item(stepOutputs={"6": {"attempt": 1, "output": "plan drafted", "artifact": "# Plan"}})
    prompt = ca.build_prompt(_msg("status of HZ-9"), {"items": [item]})
    assert '6. "step 6" (attempt 1): plan drafted' in prompt
    assert 'artifact from step 6 "step 6":' in prompt


def test_metric_3_a_whatsapp_prompt_is_marked_whatsapp():
    """HZ-1054: build_prompt is the WhatsApp builder, so line 1 names that
    channel; the role's WhatsApp-only rules (pinned word for word in
    server/test/project-agent-role.test.mjs) apply to this turn."""
    prompt = ca.build_prompt(_msg("status of HZ-9"), {"items": [_snapshot_item()]})
    lines = prompt.splitlines()
    assert lines[0] == "Channel: whatsapp"
    assert lines[1].startswith("WhatsApp message from ")


# ---- group-chat policy ----


def test_unlisted_group_messages_are_claimed_silently(stub, monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_GROUP_JIDS", [])
    t = FakeTransport()
    state = make_state(t, "group-unlisted")
    t.seed("status of HZ-7?", chat="12036300000@g.us")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert t.sent == []  # never replies into a group it wasn't invited to


def test_listed_group_message_from_allowlisted_sender_is_served(stub, monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_GROUP_JIDS", ["12036300000@g.us"])
    t = FakeTransport()
    state = make_state(t, "group-listed")
    t.seed("status of HZ-7?", chat="12036300000@g.us")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert len(t.sent) == 1
    assert t.sent[0][0] == "12036300000@g.us"  # reply lands in the group


# ---- HZ-140: the concierge holds no server credential ----


def test_the_snapshot_is_read_from_farmd_with_no_credential(stub):
    """The concierge used to send FARM_SHARED_SECRET straight to the server.
    It doesn't hold that credential any more — farmd does — so the read goes
    over loopback to farmd's /internal/snapshot, bare."""
    t = FakeTransport()
    state = make_state(t, "snapshot-via-farmd")
    t.seed("what's the status of HZ-7?")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    gets = [(method, path) for (method, path, _body) in stub.requests if method == "GET"]
    # HZ-1015: plus the named item's detail read, also from farmd.
    assert gets == [("GET", "/internal/snapshot"), ("GET", "/internal/unowned-items/HZ-7")]
    assert stub.credential_headers_for("/internal/snapshot") == [[]]
    assert stub.credential_headers_for("/internal/unowned-items/HZ-7") == [[]]


def test_fetch_snapshot_targets_farmd_not_the_horizon_server(stub):
    assert ca.fetch_snapshot(stub.url) == {"items": stub.items}
    assert [path for (_m, path, _b) in stub.requests] == ["/internal/snapshot"]
    assert stub.credential_headers_for("/internal/snapshot") == [[]]


def test_no_farm_module_but_config_and_farmd_still_reads_the_shared_secret():
    """Static guard: the credential must not creep back into the concierge or
    the wizard in a later change. farmd is the only consumer."""
    import re
    from pathlib import Path

    farm_dir = Path(ca.__file__).resolve().parent
    offenders = []
    for path in sorted(farm_dir.glob("*.py")):
        if path.name in ("config.py", "farmd.py"):
            continue
        # Comments record history on purpose; only live code counts.
        code = "\n".join(line.split("#", 1)[0] for line in path.read_text().splitlines())
        if re.search(r"\bSHARED_SECRET\b", code):
            offenders.append(path.name)
    assert offenders == []


# ---- HZ-156: the shared reply parser ----
# The concierge is not a step: it has no run output line and no artifact, so
# its WhatsApp reply is where parser notes surface.


def test_a_parsed_but_invalid_reply_still_takes_the_lossless_retry(stub, monkeypatch):
    """test_invalid_json_reply_is_retried_once above covers a reply that does
    not parse. This one PARSES and fails validate_reply for a missing 'reply'
    field — which took the retry before the parse path moved into
    agent_runner, because validation was inside the retry block. Handing the
    validator to parse_agent_reply is what keeps that true."""
    calls = []

    def fake_run(prompt, **kw):
        calls.append(prompt)
        if len(calls) == 1:
            return {"result": json.dumps({"actions": []}), "session_id": "s1"}
        return {"result": json.dumps({"reply": "ok after retry", "actions": []}), "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    t = FakeTransport()
    state = make_state(t, "validretry")
    t.seed("hello there")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert len(calls) == 2
    assert "missing 'reply'" in calls[1]  # the retry names what was actually wrong
    assert t.sent[0][1] == "ok after retry"


def test_the_retry_still_saves_the_session_it_was_given(stub, monkeypatch):
    """Session continuity across the retry lives in the closure, not in the
    shared helper — it must not have been lost in the move."""
    calls = []

    def fake_run(prompt, **kw):
        calls.append(kw.get("session_id"))
        if len(calls) == 1:
            return {"result": "not json", "session_id": "s-first"}
        return {"result": json.dumps({"reply": "ok", "actions": []}), "session_id": "s-second"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    t = FakeTransport()
    state = make_state(t, "sess")
    t.seed("hello there")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert calls[1] == "s-first"  # the retry resumed the first call's session
    assert state.session_id() == "s-second"  # and the retry's own id was saved


def test_an_empty_parse_note_list_leaves_the_whatsapp_text_unchanged(stub, monkeypatch):
    """_notes_for returns [] in this item, so the reply is byte-identical."""
    monkeypatch.setattr(
        ca, "run_agent", lambda prompt, **kw: {"result": json.dumps({"reply": "hello", "actions": []}), "session_id": "s1"}
    )
    t = FakeTransport()
    state = make_state(t, "nonotes")
    t.seed("hi")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert t.sent[0][1] == "hello"


def test_a_parse_note_is_appended_after_the_action_notes(stub, monkeypatch):
    from farm import agent_runner

    monkeypatch.setattr(agent_runner, "_notes_for", lambda text, parsed: ["fake parse note"])
    t = FakeTransport()
    state = make_state(t, "notes")
    t.seed("set HZ-7 priority to Critical")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    lines = t.sent[0][1].splitlines()
    assert "fake parse note" == lines[-1], "the parse note must come last, after the action results"
    assert any("priority set to Critical" in line for line in lines)


# ---- HZ-157: a repaired reply is logged AND texted, never sent silently ----
# The concierge is the caller the HZ-124 attempt-9 review actually rejected: it
# has no run output line and no artifact, so a silent repair here would leave
# no record anywhere. The outbound text is one surface, the session log is the
# other, and these tests assert both.


# `repair_counter` is the suite-wide autouse fixture in farm/tests/conftest.py,
# which repoints the counter into tmp_path — poll_messages_once() runs the real parser,
# which ticks a real file. Named in the signatures below so the dependency of a
# count assertion is visible where it is made.


def _replying(text, monkeypatch):
    calls = []

    def fake_run(prompt, **kw):
        calls.append(prompt)
        return {"result": text, "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    return calls


def test_the_success_metrics_concierge_shape_is_repaired_and_reported(
    stub, monkeypatch, capsys, repair_counter
):
    """The exact reply the success metric names: `{"reply":"ok","actions":[],}`.

    It must parse, it must be LOGGED as repaired, and the note must ride out on
    the WhatsApp text. A run where the human sees a bare "ok" and nothing else
    is the version review sent back.
    """
    from farm import agent_runner

    calls = _replying('{"reply":"ok","actions":[],}', monkeypatch)
    t = FakeTransport()
    state = make_state(t, "repaircomma")
    t.seed("what's up")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert len(calls) == 1, "a trailing comma must not cost a second agent run"
    sent = t.sent[0][1]
    assert sent.startswith("ok")
    assert agent_runner.TRAILING_COMMA_NOTE in sent, "the repair was sent silently"
    logged = capsys.readouterr().out
    assert "repaired to parse" in logged, "the repair was never logged"
    assert agent_runner.TRAILING_COMMA_NOTE in logged
    assert agent_runner.repair_counts() == {"trailing_comma": 1}


def test_a_single_quoted_concierge_reply_is_repaired_after_the_retry(
    stub, monkeypatch, capsys, repair_counter
):
    from farm import agent_runner

    calls = []

    def fake_run(prompt, **kw):
        calls.append(prompt)
        # Both attempts come back single-quoted, so the ambiguous rung is what
        # finally recovers it — after the lossless retry has really run.
        return {"result": "{'reply':'ok','actions':[]}", "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    t = FakeTransport()
    state = make_state(t, "repairquotes")
    t.seed("what's up")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert len(calls) == 2, "the lossless retry must run before an ambiguous repair"
    sent = t.sent[0][1]
    assert agent_runner.SINGLE_QUOTE_NOTE in sent
    assert "repaired to parse" in capsys.readouterr().out
    assert agent_runner.repair_counts() == {"single_quotes": 1}


def test_a_repaired_reply_still_goes_through_validate_reply(stub, monkeypatch, repair_counter):
    """validate_reply builds the 4-tuple process_message unpacks. A repaired
    value that skipped it would crash the unpack instead of replying — this is
    the concrete failure the architecture review flagged."""
    _replying(
        '{"reply":"done","actions":[{"type":"set_priority","item_id":"HZ-7",'
        '"priority":"Critical"},],}',
        monkeypatch,
    )
    t = FakeTransport()
    state = make_state(t, "repairvalidate")
    t.seed("set HZ-7 priority to Critical")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    lines = t.sent[0][1].splitlines()
    # The action survived validation and really executed...
    assert any("priority set to Critical" in line for line in lines)
    # ...and the parse note is still last, after the action results.
    from farm import agent_runner

    assert lines[-1] == agent_runner.TRAILING_COMMA_NOTE


def test_an_unrepairable_concierge_reply_sends_the_error_and_fabricates_nothing(
    stub, monkeypatch, repair_counter
):
    from farm import agent_runner

    _replying('{"reply":"he said "hi" to me","actions":[]}', monkeypatch)
    t = FakeTransport()
    state = make_state(t, "unrepairable")
    t.seed("hello")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    sent = t.sent[0][1]
    assert "hit an error" in sent, "an unrepairable reply must not be answered with a guess"
    assert "he said" not in sent
    assert agent_runner.repair_counts() == {}


def test_a_note_that_changed_no_byte_is_not_logged_as_a_repair(
    stub, monkeypatch, capsys, repair_counter
):
    """FIRST_OBJECT_NOTE says WHICH lossless attempt parsed the reply — not one
    byte was edited. Logging it as "repaired to parse" would claim a byte
    change that never happened, which misreports the parser just as badly as
    hiding a real repair does. It must still be logged, under its own wording.
    """
    from farm import agent_runner

    # Attempts 1 and 2 both fail, attempt 3 lifts the leading object out, and
    # the lossless retry then returns nothing usable — so the scanned object is
    # what the human gets, with its note.
    replies = ['{"reply":"ok","actions":[]} prose {"b":2}', "still just prose"]

    def fake_run(prompt, **kw):
        return {"result": replies.pop(0), "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    t = FakeTransport()
    state = make_state(t, "firstobject")
    t.seed("what's up")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert replies == [], "both the first reply and the lossless retry should have run"
    assert agent_runner.FIRST_OBJECT_NOTE in t.sent[0][1]
    logged = capsys.readouterr().out
    assert agent_runner.FIRST_OBJECT_NOTE in logged, "the note must still reach the log"
    assert "repaired to parse" not in logged, "no byte changed — this is not a repair"
    assert "parser note" in logged
    assert agent_runner.repair_counts() == {}


def test_every_rung_note_is_labelled_a_repair_in_the_log(monkeypatch, capsys):
    """The labelling rule stated over the whole ladder rather than per rung, so
    a rung added by part 3 is covered the day it lands: REPAIR_NOTES is derived
    from REPAIRS, so a new rung's note joins it without a second edit."""
    from farm import agent_runner

    assert agent_runner.REPAIR_NOTES == {rung.note for rung in agent_runner.REPAIRS}
    assert agent_runner.FIRST_OBJECT_NOTE not in agent_runner.REPAIR_NOTES


# ---- the concierge's model (HZ-192) ----
# The REAL run_agent() over recording providers (conftest): the model both
# concierge call sites handed their provider.


def _drive_concierge(stub, monkeypatch, recording_providers, slug):
    from farm import agent_runner

    monkeypatch.setattr(ca, "run_agent", agent_runner.run_agent)
    # An invalid first reply forces the retry call site too.
    recorder = recording_providers("plain prose, no json", json.dumps({"reply": "ok after retry", "actions": []}))
    t = FakeTransport()
    state = make_state(t, slug)
    t.seed("hello there")
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    assert t.sent[0][1] == "ok after retry"
    return recorder


def test_both_concierge_call_sites_hand_the_concierge_model_to_claude(stub, monkeypatch, recording_providers):
    monkeypatch.delenv("FARM_PROVIDER", raising=False)

    recorder = _drive_concierge(stub, monkeypatch, recording_providers, "model-claude")

    assert recorder.models()[0] == "claude-sonnet-5", "concierge_agent.process_message: first run_agent call"
    assert recorder.models()[1] == "claude-sonnet-5", "concierge_agent.process_message: retry_once run_agent call"


@pytest.mark.parametrize("override", [None, EMERGENCY_MODEL])
def test_both_concierge_calls_on_muse_receive_muses_own_default(stub, monkeypatch, recording_providers, override):
    """Unguarded before HZ-192: the env-selected concierge model went to whichever
    provider FARM_PROVIDER selected."""
    monkeypatch.setenv("FARM_PROVIDER", "muse")
    if override:
        monkeypatch.setenv("FARM_MODEL_OVERRIDE", override)

    recorder = _drive_concierge(stub, monkeypatch, recording_providers, f"model-muse-{bool(override)}")

    # HZ-398: Muse's pinned default, never the Claude override.
    assert [(c["provider"], c["model"]) for c in recorder.calls] == [("muse", MUSE_DEFAULT), ("muse", MUSE_DEFAULT)]


# ---- HZ-709: the gate by its step key ----


def test_item_line_names_an_awaiting_gate_by_its_step_key():
    line = _line(currentStep={"index": 13, "key": "change.accept-code", "label": "Accept the code", "kind": "gate", "gate": True})
    assert "(step_key change.accept-code)" in line
    assert "step_index" not in line


def test_item_line_falls_back_to_the_step_index_from_a_server_without_keys():
    line = _line(currentStep={"index": 13, "label": "Accept the code", "kind": "gate", "gate": True})
    assert "(step_index 13)" in line


def test_validate_reply_accepts_a_gate_option_by_step_key_and_drops_a_malformed_key():
    _, _, notes, gate_options = ca.validate_reply(
        {
            "reply": "ok",
            "actions": [],
            "gate_options": [
                {"item_id": "HZ-7", "step_key": "change.accept-code", "label": "Accept the code"},
                {"item_id": "HZ-8", "step_key": "Accept the code", "label": "x"},  # a label, not a key
                {"item_id": "HZ-9", "step_key": "change.accept-code/../x", "label": "x"},  # not a key shape
            ],
        }
    )
    assert gate_options == [{"item_id": "HZ-7", "step_key": "change.accept-code", "label": "Accept the code"}]
    assert len(notes) == 2 and all("malformed gate_options" in n for n in notes)
