"""HZ-1015: an agent turn reads the light snapshot (scope=agent) and fetches
detail only for the items its message names.

farmd and the Node server are StubHorizon over real HTTP; fetch_snapshot is
not monkeypatched, so the query string and every detail read are checked on
the wire. The model is a recorder, so the prompt checked is the one the turn
really built.

conftest hard-assigns FARM_HOME, STATE_DIR and the secrets before any farm
import, so nothing here reaches the real farm; this file spawns no process.
"""

import copy
import json
from pathlib import Path

import httpx
import pytest

from farm import concierge_agent as ca
from farm import concierge_routing as routing
from farm import config, project_agent_inbox as inbox
from farm.config import STATE_DIR, ensure_dirs
from wa_fakes import FakeTransport, StubHorizon

HZ, LG = 3, 4
SHAPE = json.loads((Path(__file__).parent / "fixtures" / "agent_snapshot_response.json").read_text())
ERROR_TEXT = "the agent hit an error; nothing was changed"


def light(item_id, project_id, title, step=None, **extra):
    """One item as GET /api/farm/snapshot?scope=agent sends it."""
    step = step or {"index": 4, "key": "change.plan-options", "label": "Plan options", "kind": "agent", "phase": "Plan", "gate": False}
    return {"id": item_id, "title": title, "priority": "High", "project_id": project_id, "currentStep": step, "pr": None, "pr_mergeable": None, "paused": False, "activeRun": None, **extra}


def detail(item_id, project_id, closed=False):
    """The fields of GET /api/farm/projects/:id/items/:itemId the prompt reads."""
    step = {"index": 16, "label": "Closed", "kind": "done", "phase": "Done", "gate": False} if closed else light(item_id, project_id, "")["currentStep"]
    return {
        "id": item_id, "title": f"{item_id} title", "priority": "High", "project_id": project_id, "currentStep": step,
        "desc": f"{item_id} outcome text", "metric": f"{item_id} metric text", "pr": 77, "pr_url": f"https://example.test/pull/{item_id}",
        "release_tag": None, "release_url": None,
        "stepOutputs": {"0": {"output": f"{item_id} step summary", "attempt": 1, "artifact": f"{item_id} artifact body", "label": "First step"}},
    }


PROJECTS = [
    {"id": HZ, "name": "Horizon", "enabled": True, "repos": [{"repo": "FinTekkers/horizon", "prefix": "HZ"}]},
    {"id": LG, "name": "Ledger", "enabled": True, "repos": [{"repo": "FinTekkers/ledger", "prefix": "LG"}]},
]
SNAPSHOT = {
    "projects": PROJECTS,
    "activeProjectId": HZ,
    "items": [light("HZ-1", HZ, "First"), light("HZ-2", HZ, "Second"), light("HZ-4", HZ, "Fourth"), light("LG-1", LG, "Ledger one"), light("LOC-1", None, "Unowned")],
}
# HZ-9 is closed, so the light list leaves it out; a turn naming it still gets it.
DETAILS = {(HZ, "HZ-1"): detail("HZ-1", HZ), (HZ, "HZ-2"): detail("HZ-2", HZ), (HZ, "HZ-9"): detail("HZ-9", HZ, closed=True), (LG, "LG-1"): detail("LG-1", LG)}


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", ["15550001111"])
    ensure_dirs()

    def wipe():
        for path in [*inbox.INBOX_DIR.glob("*/t_*.json"), *inbox.INBOX_DIR.glob("*/t_*.claim")]:
            path.unlink()
        for path in STATE_DIR.glob("concierge-session-_p*"):
            path.unlink()
        for pattern in ca.LEGACY_STATE_FILES:
            (STATE_DIR / pattern.format(ca.CONCIERGE_KEY)).unlink(missing_ok=True)

    wipe()
    yield
    wipe()


@pytest.fixture
def make_stub():
    stubs = []

    def make(snapshot=SNAPSHOT, details=DETAILS, **kwargs):
        stub = StubHorizon(items=snapshot["items"], snapshot=copy.deepcopy(snapshot), details=copy.deepcopy(details), **kwargs)
        stubs.append(stub)
        return stub

    yield make
    for stub in stubs:
        stub.close()


class Model:
    """Stands in for run_agent: records each prompt, answers one reply."""

    def __init__(self, monkeypatch, reply="Here is where things stand."):
        self.prompts = []
        self.reply = reply
        monkeypatch.setattr(ca, "run_agent", self)

    def __call__(self, prompt, **kwargs):
        self.prompts.append(prompt)
        return {"result": json.dumps({"reply": self.reply}), "session_id": f"sess-{len(self.prompts)}"}


def state_of(t=None):
    return ca.ConciergeState(ca.CONCIERGE_KEY, t or FakeTransport())


def run_turn(stub, project_id, text):
    """HZ-1055: the web project agent drains the inbox, not the WhatsApp poll."""
    turn_id = inbox.enqueue(project_id, text, "web")
    ca.poll_inbox_once(ca.ConciergeState("_agent", None), stub.url, farmd_url=stub.url)
    return inbox.status(project_id, turn_id)


def snapshot_scopes(stub):
    return [query.get("scope") for (path, query) in stub.queries if path == "/internal/snapshot"]


def detail_paths(stub):
    return [p for (m, p, _b) in stub.requests if m == "GET" and (p.startswith("/internal/unowned-items/") or (p.startswith("/internal/projects/") and not p.endswith("/plan")))]


def assert_has_detail(prompt, item_id):
    for text in (f"{item_id} outcome text", f"{item_id} metric text", f"{item_id} step summary", f"{item_id} artifact body"):
        assert text in prompt, text


# ---- metric 2: one light read, exactly the named items' detail, a reply posted ----


def test_metric_2_a_turn_naming_3_items_reads_scope_agent_once_and_exactly_their_3_details_then_replies(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub()

    status = run_turn(stub, HZ, "Where are HZ-1, HZ-2 and the closed HZ-9?")

    assert snapshot_scopes(stub) == [["agent"]]
    assert all(scope != ["enabled"] for scope in snapshot_scopes(stub))
    assert detail_paths(stub) == ["/internal/projects/3/items/HZ-1", "/internal/projects/3/items/HZ-2", "/internal/projects/3/items/HZ-9"]
    # The turn ran end to end: one reply posted, not the error.
    assert status["status"] == "done"
    assert status["reply"] == "Here is where things stand."
    assert ERROR_TEXT not in json.dumps(status)
    assert len(model.prompts) == 1


def test_a_turn_naming_no_item_reads_no_detail(monkeypatch, make_stub):
    Model(monkeypatch)
    stub = make_stub()
    status = run_turn(stub, HZ, "What is waiting on me?")
    assert status["status"] == "done"
    assert snapshot_scopes(stub) == [["agent"]]
    assert detail_paths(stub) == []


# ---- metric 4: the named item's detail reaches the prompt the model gets ----


def test_metric_4_a_web_turn_prompt_carries_the_named_items_outcome_metric_summaries_and_artifacts(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub()

    run_turn(stub, HZ, "Tell me about HZ-1 and HZ-9")

    prompt = model.prompts[0]
    assert_has_detail(prompt, "HZ-1")
    assert_has_detail(prompt, "HZ-9")
    assert "PR: #77 https://example.test/pull/HZ-1" in prompt
    # The closed item joins the list it was fetched for, listed once.
    assert prompt.count("- HZ-9 [High] HZ-9 title — closed") == 1
    # An item the message does not name gets its line, and no detail.
    assert "- HZ-4 [High] Fourth" in prompt and "Details for HZ-4" not in prompt


def test_metric_4_a_whatsapp_message_prompt_carries_the_named_items_detail(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub()
    t = FakeTransport()
    state = state_of(t)  # baselined before the message, so it is read
    t.seed("what is the status of HZ-2?")

    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert snapshot_scopes(stub) == [["agent"]]
    assert detail_paths(stub) == ["/internal/projects/3/items/HZ-2"]
    assert_has_detail(model.prompts[0], "HZ-2")
    assert len(t.sent) == 1 and t.sent[0][1].startswith("Here is where things stand.")


def test_with_named_details_returns_a_new_snapshot_and_leaves_its_input_alone(make_stub):
    stub = make_stub()
    original = copy.deepcopy(SNAPSHOT)
    merged = ca.with_named_details(original, "HZ-1 please", HZ, stub.url)
    assert original == SNAPSHOT
    assert merged["items"][0]["desc"] == "HZ-1 outcome text"
    assert merged["projects"] == PROJECTS


# ---- metric 1: the server's light item and detail render (shared fixture) ----


def test_metric_1_the_servers_light_items_and_detail_render_from_the_shared_fixture(monkeypatch, make_stub):
    """fixtures/agent_snapshot_response.json is pinned to the real server by
    server/test/farm-agent-snapshot.test.mjs; a renamed field fails one side."""
    items = [{**it, "project_id": HZ} for it in SHAPE["items"]]
    gate, running = (ca._item_line(it) for it in items)
    assert gate.startswith("- SNA-5001 [High] Shape item at a gate — ")
    assert 'AWAITING HUMAN APPROVAL at gate "Approve & prioritize this work" (PR #4242, has merge conflicts)' in gate
    assert "(step_key change.approve-prioritize)" in gate
    first_label = SHAPE["detail"]["stepOutputs"]["0"]["label"]
    assert running == f'- SNA-5002 [High] Shape item running — agent working on "{first_label}"'

    projects = [{"id": HZ, "name": "Snap Alpha", "enabled": True, "repos": [{"repo": "snap-org/sna", "prefix": "SNA"}]}]
    model = Model(monkeypatch)
    stub = make_stub(snapshot={"projects": projects, "items": items}, details={(HZ, "SNA-5001"): SHAPE["detail"]})
    run_turn(stub, HZ, "How is SNA-5001 doing?")
    prompt = model.prompts[0]
    assert "outcome: Shape outcome." in prompt
    assert "success metric: - Shape metric." in prompt
    assert "PR: #4242 https://github.com/snap-org/sna/pull/4242" in prompt
    assert "release: v9.9.9" in prompt
    assert f'0. "{first_label}" (attempt 1): Shape step summary.' in prompt
    assert "    ## Shape artifact\n    It carries detail." in prompt


# ---- guardrail 1: the project fence, farm side ----


def test_guardrail_1_a_named_item_of_another_project_gets_no_detail_read(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub()

    status = run_turn(stub, HZ, "Compare HZ-1 with LG-1")

    assert detail_paths(stub) == ["/internal/projects/3/items/HZ-1"]
    assert not [p for (_m, p, _b) in stub.requests if "LG-1" in p]
    assert "LG-1 metric text" not in model.prompts[0]
    assert "LG-1 belongs to another project; I can only read Horizon." in status["notes"]


def test_guardrail_1_the_shared_session_naming_a_project_item_gets_one_404_and_no_detail_and_still_replies(monkeypatch, make_stub):
    """No listed project (so the shared session answers) and an item of
    project 3: the shared session reads unowned items only."""
    model = Model(monkeypatch)
    snapshot = {"projects": [], "items": [light("HZ-7", HZ, "Seventh")]}
    stub = make_stub(snapshot=snapshot, details={(HZ, "HZ-7"): detail("HZ-7", HZ)})
    t = FakeTransport()
    state = state_of(t)  # baselined before the message, so it is read
    t.seed("what about HZ-7?")

    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)

    assert detail_paths(stub) == ["/internal/unowned-items/HZ-7"]
    for text in ("HZ-7 outcome text", "HZ-7 metric text", "HZ-7 step summary", "HZ-7 artifact body"):
        assert text not in model.prompts[0]
    assert len(t.sent) == 1 and t.sent[0][1].startswith("Here is where things stand.")


# ---- guardrail 3: no retry, the 15 s timeout unchanged ----


def test_guardrail_3_a_failed_snapshot_is_read_once_and_the_turn_fails_without_a_retry(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub(snapshot_failures=1)

    status = run_turn(stub, HZ, "Where is HZ-1?")

    assert snapshot_scopes(stub) == [["agent"]]
    assert detail_paths(stub) == []
    assert status["status"] == "failed"
    assert model.prompts == []


def test_guardrail_3_fetch_snapshot_keeps_its_15_second_limit(monkeypatch, make_stub):
    stub = make_stub()
    seen = []
    real_get = httpx.get

    def spy(url, *, params=None, timeout=None, **kwargs):
        seen.append((url, params, timeout))
        return real_get(url, params=params, timeout=timeout, **kwargs)

    monkeypatch.setattr(ca.httpx, "get", spy)
    ca.fetch_snapshot(stub.url)
    assert seen == [(f"{stub.url}/internal/snapshot", {"scope": "agent"}, 15)]


def test_guardrail_3_a_failed_detail_read_is_made_once_and_the_turn_still_replies(monkeypatch, make_stub):
    model = Model(monkeypatch)
    stub = make_stub(details={**DETAILS, (HZ, "HZ-1"): 500})

    status = run_turn(stub, HZ, "Where is HZ-1?")

    assert detail_paths(stub) == ["/internal/projects/3/items/HZ-1"]
    assert status["status"] == "done"
    assert "- HZ-1 [High] First" in model.prompts[0]
    assert "HZ-1 outcome text" not in model.prompts[0]


# ---- HZ-1060 metric 4: a turn's prompt lists the light snapshot only ----

BIG = {
    "projects": PROJECTS,
    "activeProjectId": HZ,
    "items": [
        *(light(f"HZ-{n}", HZ, f"Horizon task number {n}") for n in range(100, 155)),
        *(light(f"LG-{n}", LG, f"Ledger task number {n}") for n in range(100, 105)),
    ],
}
# HZ-900 is closed: the server's light list leaves it out, so its title must
# not reach a prompt that does not name it.
BIG_DETAILS = {(HZ, "HZ-900"): {**detail("HZ-900", HZ, closed=True), "title": "Closed Horizon secret"}}


def listed_lines(prompt):
    lines = prompt.splitlines()
    start = lines.index("Current work items:") + 1
    return lines[start : lines.index("", start)]


@pytest.mark.parametrize("source", ["web", "handoff"])
def test_hz1060_metric_4_a_turn_in_a_55_item_project_lists_exactly_the_light_snapshots_lines(monkeypatch, make_stub, source):
    model = Model(monkeypatch)
    stub = make_stub(snapshot=BIG, details=BIG_DETAILS)
    expected = [ca._item_line(it) for it in routing.scope_snapshot(copy.deepcopy(BIG), {HZ})["items"]]
    assert len(expected) == 55

    inbox.enqueue(HZ, "What is waiting on me?", source)
    ca.poll_inbox_once(ca.ConciergeState("_agent", None), stub.url, farmd_url=stub.url)  # HZ-1055: the web agent drains the inbox

    [prompt] = model.prompts
    assert listed_lines(prompt) == expected
    assert snapshot_scopes(stub) == [["agent"]]
    for title in ["Closed Horizon secret", *(it["title"] for it in BIG["items"] if it["project_id"] == LG)]:
        assert title not in prompt, title
