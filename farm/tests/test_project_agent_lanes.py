"""HZ-1062: Agent-screen turns are served apart from the WhatsApp poll, one
lane per project, under one cap on model calls.

Since HZ-1055 WhatsApp is the concierge process's and the inbox the web
project agent's. Here both run in this process, on their own threads and
their own ConciergeState, as the two processes do.

The model is a thread-safe recorder (Recorder) that stamps each call's start
and end with time.monotonic(); a test's hook can hold a call on an Event or
fail it. farmd and the Node server are StubHorizon, the snapshot is
fixtures/snapshot_multi_project.json plus extra enabled projects. Every
ProjectLanes a test builds is stopped in teardown, and no dispatcher or lane
thread may outlive it.

conftest hard-assigns FARM_HOME, STATE_DIR and the secrets before any farm
import, so nothing here reaches the real farm; this file spawns no process.
"""

import ast
import copy
import fcntl
import json
import os
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from farm import concierge_agent as ca
from farm import config, farmd, project_agent, project_agent_inbox as inbox, workspaces
from farm.config import STATE_DIR, ensure_dirs
from wa_fakes import FakeTransport, StubHorizon

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "snapshot_multi_project.json").read_text())
HZ, US = 2, 3
HZ_REPO, US_REPO = "FinTekkers/horizon", "FinTekkers/ui-service"
# Ten more enabled projects, for the lanes-across-projects cases.
EXTRA = list(range(10, 20))
SNAP = {
    **copy.deepcopy(FIXTURE),
    "projects": [
        *copy.deepcopy(FIXTURE["projects"]),
        *({"id": pid, "name": f"Project {pid}", "enabled": True, "repos": [], "unlinked": False} for pid in EXTRA),
    ],
    "items": [
        *copy.deepcopy(FIXTURE["items"]),
        {"id": "DEMO-1", "project_id": None, "title": "Local demo item", "priority": "Low", "desc": "", "currentStep": {}},
    ],
}
SECRET = {"x-farm-secret": config.SHARED_SECRET}
BUDGET_S = 2.0  # metric lines 1 and 2


def _wipe():
    for pattern in ("*/t_*.json", "*/t_*.claim", "*/reset.json"):
        for path in inbox.INBOX_DIR.glob(pattern):
            path.unlink()
    for path in STATE_DIR.glob("concierge-session-_p*"):
        path.unlink()
    for pattern in ca.LEGACY_STATE_FILES:
        (STATE_DIR / pattern.format(ca.CONCIERGE_KEY)).unlink(missing_ok=True)


def _lane_threads():
    return [t for t in threading.enumerate() if t.name == ca.DISPATCH_THREAD or t.name.startswith(ca.LANE_THREAD_PREFIX)]


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    """No inbox turn, claim marker or project session survives a test, and
    the model-slot cap goes back to its default."""
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", ["15550001111"])
    monkeypatch.delenv("FARM_PROJECT_AGENT_CAP", raising=False)
    monkeypatch.setattr(ca, "fetch_snapshot", lambda farmd_url=ca.FARMD: copy.deepcopy(SNAP))
    ensure_dirs()
    _wipe()
    yield
    ca.configure_model_slots(config.PROJECT_AGENT_CAP_DEFAULT)
    _wipe()


@pytest.fixture
def lanes():
    """Builds ProjectLanes with the model-slot cap set to match; stops every
    one in teardown and checks no dispatcher or lane thread is left alive."""
    built = []

    def make(state, cap):
        ca.configure_model_slots(cap)
        made = ca.ProjectLanes(state, cap, base_url=stub_url[0], farmd_url=stub_url[0])
        built.append(made)
        return made

    stub = StubHorizon(items=[{"id": it["id"]} for it in SNAP["items"]], plans={(HZ, "HZ-12"): {"itemId": "HZ-12", "plan": {"outcome": "o", "metric": "m", "guardrails": "g"}, "draft": None}})
    stub_url = [stub.url]
    make.stub = stub
    try:
        yield make
    finally:
        for made in built:
            made.stop()
        stub.close()
        deadline = time.monotonic() + 5
        while _lane_threads() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert _lane_threads() == [], "a dispatcher or lane thread outlived its test"


@pytest.fixture
def hubs():
    """Both fixture projects' repo worktrees exist on this host."""
    paths = {HZ: workspaces.hub_path(HZ_REPO), US: workspaces.hub_path(US_REPO)}
    for path in paths.values():
        path.mkdir(parents=True, exist_ok=True)
    return paths


@pytest.fixture
def farmd_client(monkeypatch):
    monkeypatch.setattr(config, "FARM_AGENT_DISABLED", False)
    monkeypatch.setitem(farmd.state, "status", "running")
    monkeypatch.setitem(farmd.state, "project", {"id": HZ, "name": "Horizon"})
    return TestClient(farmd.app)


class Recorder:
    """Stands in for run_agent from any thread. Each call records its prompt,
    kwargs, start, end and thread; `hook(call)` runs outside the lock and may
    sleep, wait on an Event or raise."""

    def __init__(self, monkeypatch, hook=None, reply=None):
        self.hook = hook
        self.reply = reply or {"reply": "ok"}
        self.calls: list[dict] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self._cond = threading.Condition()
        monkeypatch.setattr(ca, "run_agent", self)

    def __call__(self, prompt, **kwargs):
        with self._cond:
            call = {"prompt": prompt, **kwargs, "n": len(self.calls) + 1, "start": time.monotonic(), "end": None, "thread": threading.current_thread().name}
            self.calls.append(call)
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)
            self._cond.notify_all()
        try:
            if self.hook:
                self.hook(call)
            return {"result": json.dumps(self.reply), "session_id": f"sess-{call['n']}"}
        finally:
            with self._cond:
                self.in_flight -= 1
                call["end"] = time.monotonic()
                self._cond.notify_all()

    def wait_for(self, predicate, timeout=20):
        with self._cond:
            assert self._cond.wait_for(lambda: predicate(self.calls), timeout), "timed out waiting on the model stub"

    def with_text(self, text):
        return [c for c in self.calls if text in c["prompt"]]


def state_of():
    """The web project agent's state."""
    return ca.ConciergeState(project_agent.AGENT_KEY, None)


def wa_state_of(t):
    """The WhatsApp concierge's state. Built with no transport so its cursor
    starts at 0 and the messages seeded on `t` are read, not baselined past."""
    return ca.ConciergeState(ca.CONCIERGE_KEY, None)


def wait_status(project_id, turn_id, want="done", timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if inbox.status(project_id, turn_id)["status"] == want:
            return
        time.sleep(0.02)
    raise AssertionError(f"turn {turn_id} never reached {want}: {inbox.status(project_id, turn_id)}")


def marker(project_id, turn_id):
    return inbox.INBOX_DIR / str(project_id) / f"{turn_id}.claim"


# ---- metric 1: a WhatsApp burst does not hold up a web turn ----


def test_metric_1_a_web_turn_queued_behind_a_50_message_burst_starts_within_2s_and_every_message_is_answered(monkeypatch, lanes):
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.1) if "WhatsApp message" in call["prompt"] else None)
    t = FakeTransport()
    for i in range(50):
        t.seed(f"HZ-12 status, burst {i}?")
    state = wa_state_of(t)
    lane_set = lanes(state_of(), 3)
    lane_set.start_dispatcher()
    burst = threading.Thread(target=ca.poll_messages_once, args=(t, state, lanes.stub.url, lanes.stub.url))
    burst.start()
    try:
        model.wait_for(lambda calls: any("WhatsApp message" in c["prompt"] for c in calls))
        queued = time.monotonic()
        turn_id = inbox.enqueue(HZ, "web turn after the burst", "web")
        model.wait_for(lambda calls: any("web turn after the burst" in c["prompt"] for c in calls))
    finally:
        burst.join(60)
    [web] = model.with_text("web turn after the burst")
    assert web["start"] - queued < BUDGET_S
    # It ran mid-burst: WhatsApp calls started after it did.
    assert [c for c in model.with_text("WhatsApp message") if c["start"] > web["start"]]
    wait_status(HZ, turn_id)
    # Guardrail 4: every WhatsApp message is still answered; none dropped.
    assert len(t.sent) == 50
    assert len(model.with_text("WhatsApp message")) == 50
    assert state.cursor == 50


# ---- metric 2: a slow turn in A does not hold up B ----


def test_metric_2_with_project_a_held_30s_a_web_turn_in_b_starts_within_2s(monkeypatch, lanes):
    release = threading.Event()
    model = Recorder(monkeypatch, hook=lambda call: release.wait(30) if "slow turn in A" in call["prompt"] else None)
    lane_set = lanes(state_of(), 3)
    lane_set.start_dispatcher()
    try:
        inbox.enqueue(HZ, "slow turn in A", "web")
        model.wait_for(lambda calls: any("slow turn in A" in c["prompt"] for c in calls))
        queued = time.monotonic()
        b_turn = inbox.enqueue(US, "quick turn in B", "web")
        model.wait_for(lambda calls: any("quick turn in B" in c["prompt"] for c in calls))
        [b_call] = model.with_text("quick turn in B")
        assert b_call["start"] - queued < BUDGET_S
        wait_status(US, b_turn)
        [a_call] = model.with_text("slow turn in A")
        assert a_call["end"] is None  # A is still held
    finally:
        release.set()


def test_metric_2_journey_b_posted_to_farmd_while_a_is_held_gets_its_reply_from_the_status_route(monkeypatch, lanes, farmd_client):
    release = threading.Event()
    model = Recorder(monkeypatch, hook=lambda call: release.wait(30) if "slow turn in A" in call["prompt"] else None, reply={"reply": "B is answered."})
    lane_set = lanes(state_of(), 3)
    lane_set.start_dispatcher()
    try:
        inbox.enqueue(HZ, "slow turn in A", "web")
        model.wait_for(lambda calls: any("slow turn in A" in c["prompt"] for c in calls))
        posted_at = time.monotonic()
        posted = farmd_client.post(f"/agent/projects/{US}/messages", json={"text": "quick turn in B"}, headers=SECRET)
        assert posted.status_code == 202
        turn_id = posted.json()["turnId"]
        model.wait_for(lambda calls: any("quick turn in B" in c["prompt"] for c in calls))
        [b_call] = model.with_text("quick turn in B")
        assert b_call["start"] - posted_at < BUDGET_S
        deadline = time.monotonic() + 20
        while (got := farmd_client.get(f"/agent/projects/{US}/messages/{turn_id}", headers=SECRET).json())["status"] == "pending":
            assert time.monotonic() < deadline, got
            time.sleep(0.02)
        assert got["status"] == "done"
        assert got["reply"] == "B is answered."
        assert model.with_text("slow turn in A")[0]["end"] is None  # A is still held
    finally:
        release.set()


# ---- metric 3: one project runs one turn at a time, in queue order ----


def _record_finishes(monkeypatch):
    finished = {}
    real_finish = inbox.finish

    def finish(project_id, turn_id, *args, **kwargs):
        real_finish(project_id, turn_id, *args, **kwargs)
        finished[turn_id] = time.monotonic()

    monkeypatch.setattr(inbox, "finish", finish)
    return finished


def test_metric_3_three_turns_in_one_project_run_one_at_a_time_in_queue_order(monkeypatch, lanes):
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.1))
    finished = _record_finishes(monkeypatch)
    turn_ids = [inbox.enqueue(HZ, f"ordered turn {i}", "web") for i in range(3)]
    lane_set = lanes(state_of(), 3)

    assert lane_set.dispatch_once() == 3
    assert lane_set.wait_idle(20)

    assert [c["prompt"].count("ordered turn 0") + 2 * c["prompt"].count("ordered turn 1") + 3 * c["prompt"].count("ordered turn 2") for c in model.calls] == [1, 2, 3]
    for before, after, before_id in zip(model.calls, model.calls[1:], turn_ids):
        assert after["start"] >= before["end"]
        assert after["start"] >= finished[before_id]
    assert [inbox.status(HZ, t)["status"] for t in turn_ids] == ["done"] * 3


def test_metric_3_turns_arriving_mid_run_keep_queued_at_order_not_file_order(monkeypatch, lanes):
    release = threading.Event()
    model = Recorder(monkeypatch, hook=lambda call: release.wait(20) if "first turn" in call["prompt"] else time.sleep(0.05))
    lane_set = lanes(state_of(), 3)
    first = inbox.enqueue(HZ, "first turn", "web")
    lane_set.dispatch_once()
    model.wait_for(lambda calls: len(calls) == 1)
    try:
        a, b = inbox.enqueue(HZ, "late turn a", "web"), inbox.enqueue(HZ, "late turn b", "web")
        # The later file name gets the earlier queuedAt, so file order and
        # queue order disagree.
        early, late = (a, b) if a > b else (b, a)
        now = time.time()
        for turn_id, at in ((early, now - 5), (late, now - 1)):
            path = inbox.INBOX_DIR / str(HZ) / f"{turn_id}.json"
            turn = json.loads(path.read_text())
            turn["queuedAt"] = at
            path.write_text(json.dumps(turn))
        assert lane_set.dispatch_once() == 2
    finally:
        release.set()
    assert lane_set.wait_idle(20)

    texts = {first: "first turn", a: "late turn a", b: "late turn b"}
    assert [next(tid for tid, text in texts.items() if text in c["prompt"]) for c in model.calls] == [first, early, late]
    for before, after in zip(model.calls, model.calls[1:]):
        assert after["start"] >= before["end"]


def test_metric_3_a_failed_turn_does_not_stall_its_lane_and_is_logged(monkeypatch, lanes, capsys):
    def hook(call):
        if "turn that breaks" in call["prompt"]:
            raise RuntimeError("model blew up")

    model = Recorder(monkeypatch, hook=hook)
    broken = inbox.enqueue(HZ, "turn that breaks", "web")
    after = inbox.enqueue(HZ, "turn after it", "web")
    lane_set = lanes(state_of(), 3)

    lane_set.dispatch_once()
    assert lane_set.wait_idle(20)

    assert len(model.with_text("turn after it")) == 1
    assert inbox.status(HZ, broken)["status"] == "failed"
    assert inbox.status(HZ, after)["status"] == "done"
    assert f"turn {broken} for project {HZ}: agent failed — model blew up" in capsys.readouterr().out


def test_metric_3_an_error_escaping_a_turn_is_logged_re_raised_and_the_lane_moves_on(monkeypatch, lanes, capsys):
    Recorder(monkeypatch)
    real_finish = inbox.finish
    broken = inbox.enqueue(HZ, "turn whose finish crashes", "web")
    after = inbox.enqueue(HZ, "turn after the crash", "web")

    def finish(project_id, turn_id, *args, **kwargs):
        if turn_id == broken:
            raise RuntimeError("crashed in finish")
        real_finish(project_id, turn_id, *args, **kwargs)

    monkeypatch.setattr(inbox, "finish", finish)
    lane_set = lanes(state_of(), 3)

    with pytest.raises(RuntimeError, match="crashed in finish"):
        ca.poll_inbox_once(lane_set.state, lanes.stub.url, lanes.stub.url, lanes=lane_set)

    assert inbox.status(HZ, after)["status"] == "done"
    assert inbox.status(HZ, broken)["status"] == "pending"  # claimed, never re-run
    assert f"turn {broken} for project {HZ}: lane error" in capsys.readouterr().out
    assert lane_set.dispatch_once() == 0


# ---- metric 4: racing workers claim each turn exactly once ----


def test_metric_4_eight_workers_racing_pending_and_claim_claim_each_of_100_turns_once():
    projects = [HZ, US, 10, 11, 12]
    turn_ids = {inbox.enqueue(projects[i % 5], f"race {i}", "web") for i in range(100)}
    claimed: list[str] = []
    guard = threading.Lock()
    start = threading.Barrier(8)

    def worker():
        start.wait(10)
        while turns := inbox.pending():
            for turn in turns:
                if inbox.claim(turn["projectId"], turn["turnId"]):
                    with guard:
                        claimed.append(turn["turnId"])

    workers = [threading.Thread(target=worker) for _ in range(8)]
    for w in workers:
        w.start()
    for w in workers:
        w.join(60)

    assert len(claimed) == 100
    assert set(claimed) == turn_ids
    assert inbox.pending() == []
    for path in inbox.INBOX_DIR.glob("*/t_*.json"):
        assert json.loads(path.read_text())["status"] == "claimed"


def test_metric_4_eight_lane_workers_then_two_lane_sets_drain_every_turn_once(monkeypatch, lanes):
    model = Recorder(monkeypatch)
    projects = [HZ, US, 10, 11, 12]

    def drain(lane_sets, label):
        turn_ids = {inbox.enqueue(projects[i % 5], f"{label} {i:03d}.", "web"): f"{label} {i:03d}." for i in range(100)}
        racers = [threading.Thread(target=s.dispatch_once) for s in lane_sets]
        for r in racers:
            r.start()
        for r in racers:
            r.join(30)
        for s in lane_sets:
            assert s.wait_idle(60)
            assert s.take_error() is None
        seen = [text for c in model.calls for text in turn_ids.values() if text in c["prompt"]]
        assert sorted(seen) == sorted(turn_ids.values())  # each exactly once
        for turn_id in turn_ids:
            project_id = next(p for p in projects if (inbox.INBOX_DIR / str(p) / f"{turn_id}.json").exists())
            assert inbox.status(project_id, turn_id)["status"] == "done"

    drain([lanes(state_of(), 8)], "one lane set")
    # The --once shape: two lane sets on one inbox still never double-run.
    drain([lanes(state_of(), 4), lanes(state_of(), 4)], "two lane sets")
    assert inbox.pending() == []


# ---- metric 5: the cap ----


def test_metric_5_ten_projects_with_the_cap_at_3_never_run_more_than_3_model_calls(monkeypatch, lanes):
    monkeypatch.setenv("FARM_PROJECT_AGENT_CAP", "3")
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.3))
    turns = {pid: inbox.enqueue(pid, f"capped turn in {pid}", "web") for pid in EXTRA}
    lane_set = lanes(state_of(), ca.agent_cap())

    lane_set.dispatch_once()
    assert lane_set.wait_idle(30)

    assert len(model.calls) == 10
    assert model.max_in_flight == 3  # never more, and the lanes did run side by side
    assert all(inbox.status(pid, turn_id)["status"] == "done" for pid, turn_id in turns.items())


def test_metric_5_the_default_cap_comes_from_config_and_bad_values_are_safe(monkeypatch):
    monkeypatch.delenv("FARM_PROJECT_AGENT_CAP", raising=False)
    assert config.PROJECT_AGENT_CAP_DEFAULT == 3
    assert ca.agent_cap() == config.PROJECT_AGENT_CAP_DEFAULT
    for raw, want in (("0", 1), ("-2", 1), ("lots", 3), ("5", 5)):
        monkeypatch.setenv("FARM_PROJECT_AGENT_CAP", raw)
        assert ca.agent_cap() == want, raw


# ---- guardrail 1: claim before action ----


def test_guardrail_1_each_turn_is_claimed_before_its_model_call_and_never_run_again(monkeypatch, lanes):
    turn_ids = {}
    marked_at_call = []
    model = Recorder(monkeypatch, hook=lambda call: marked_at_call.append(all(marker(HZ, t).exists() for text, t in turn_ids.items() if text in call["prompt"])))
    for text in ("claimed turn one", "claimed turn two"):
        turn_ids[text] = inbox.enqueue(HZ, text, "web")
    lane_set = lanes(state_of(), 3)

    lane_set.dispatch_once()
    assert lane_set.wait_idle(20)
    assert marked_at_call == [True, True]

    assert lane_set.dispatch_once() == 0
    assert lane_set.wait_idle(5)
    assert len(model.calls) == 2


def test_guardrail_1_a_turn_claimed_before_a_crash_is_never_run_by_a_fresh_lane_set(monkeypatch, lanes):
    model = Recorder(monkeypatch)
    turn_id = inbox.enqueue(HZ, "claimed then crashed", "web")
    marker(HZ, turn_id).touch()  # the process died after the claim marker

    restarted = lanes(state_of(), 3)
    assert restarted.dispatch_once() == 0
    assert restarted.dispatch_once() == 0
    assert restarted.wait_idle(5)

    assert model.calls == []
    assert inbox.status(HZ, turn_id)["status"] == "pending"
    path = inbox.INBOX_DIR / str(HZ) / f"{turn_id}.json"
    turn = json.loads(path.read_text())
    turn["queuedAt"] -= inbox.PENDING_LIMIT_S + 1
    path.write_text(json.dumps(turn))
    assert inbox.status(HZ, turn_id)["status"] == "failed"


# ---- guardrail 2: one cap over every model call, no path outside the lanes ----


def test_guardrail_2_the_cap_covers_whatsapp_and_web_calls_together(monkeypatch, lanes):
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.3))
    t = FakeTransport()
    t.seed("status of DEMO-1?")
    inbox.enqueue(HZ, "capped web turn one", "web")
    inbox.enqueue(US, "capped web turn two", "web")
    lane_set = lanes(state_of(), 2)

    lane_set.dispatch_once()
    ca.poll_messages_once(t, wa_state_of(t), lanes.stub.url, lanes.stub.url)
    assert lane_set.wait_idle(20)

    assert len(model.calls) == 3
    assert model.max_in_flight <= 2
    assert len(t.sent) == 1


def test_guardrail_2_a_slot_held_by_the_other_process_counts_against_the_cap(monkeypatch, lanes):
    """The concierge and the web agent are two processes sharing the slot
    files. flock binds per open file, so a slot file opened and locked here
    stands for the other process holding it."""
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.2))
    lane_set = lanes(state_of(), 2)
    ca.MODEL_SLOTS_DIR.mkdir(parents=True, exist_ok=True)
    held = os.open(ca.MODEL_SLOTS_DIR / "0.lock", os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        turns = {pid: inbox.enqueue(pid, f"turn beside the concierge in {pid}", "web") for pid in (HZ, US)}
        lane_set.dispatch_once()
        model.wait_for(lambda calls: len(calls) == 2 and all(c["end"] for c in calls))
        assert model.max_in_flight == 1  # one slot was the other process's
    finally:
        os.close(held)
    assert lane_set.wait_idle(20)
    assert all(inbox.status(pid, turn_id)["status"] == "done" for pid, turn_id in turns.items())


def _callers(source: str, name: str) -> set[str]:
    """Qualified names of the functions that call `name(` in `source`."""
    found: set[str] = set()

    def walk(node, scope):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                walk(child, [*scope, child.name])
                continue
            if isinstance(child, ast.Call) and isinstance(child.func, ast.Name) and child.func.id == name:
                found.add(".".join(scope) or "<module>")
            walk(child, scope)

    walk(ast.parse(source), [])
    return found


def test_guardrail_2_no_code_path_starts_a_turn_outside_the_lanes(monkeypatch, lanes):
    source = Path(ca.__file__).read_text()
    assert _callers(source, "run_agent") == {"_ask_model.call", "_ask_model.retry_once"}
    assert _callers(source, "process_turn") == {"ProjectLanes._run_next"}

    # The WhatsApp poll no longer drains the inbox.
    model = Recorder(monkeypatch)
    turn_id = inbox.enqueue(HZ, "left for the lanes", "web")
    ca.poll_messages_once(FakeTransport(), state_of(), lanes.stub.url, lanes.stub.url)
    assert model.calls == []
    assert not marker(HZ, turn_id).exists()
    assert [t["turnId"] for t in inbox.pending()] == [turn_id]


# ---- guardrail 3: a lane touches only its own project ----


def test_guardrail_3_two_projects_running_at_once_keep_their_own_session_tools_and_files(monkeypatch, lanes, hubs):
    both = threading.Barrier(2)
    model = Recorder(monkeypatch, hook=lambda call: both.wait(10))
    state = state_of()
    state.save_session("sess-hz", HZ, ca.CHANNEL_WEB)
    state.save_session("sess-us", US, ca.CHANNEL_WEB)
    hz_turn, us_turn = inbox.enqueue(HZ, "own turn on Horizon", "web"), inbox.enqueue(US, "own turn on FinTekkers", "web")
    lane_set = lanes(state, 3)

    lane_set.dispatch_once()
    assert lane_set.wait_idle(20)

    [hz_call], [us_call] = model.with_text("own turn on Horizon"), model.with_text("own turn on FinTekkers")
    assert hz_call["end"] > us_call["start"] and us_call["end"] > hz_call["start"]  # they overlapped
    assert (hz_call["session_id"], us_call["session_id"]) == ("sess-hz", "sess-us")
    assert (hz_call["cwd"], us_call["cwd"]) == (str(hubs[HZ]), str(hubs[US]))
    assert not any(str(hubs[US]) in d for d in hz_call["add_dirs"] or [])
    assert not any(str(hubs[HZ]) in d for d in us_call["add_dirs"] or [])
    assert state.session_id(HZ, ca.CHANNEL_WEB) == f"sess-{hz_call['n']}" and state.session_id(US, ca.CHANNEL_WEB) == f"sess-{us_call['n']}"
    for project_id, turn_id in ((HZ, hz_turn), (US, us_turn)):
        files = sorted(p.name for p in (inbox.INBOX_DIR / str(project_id)).iterdir())
        assert files == [f"{turn_id}.claim", f"{turn_id}.json"]
        assert inbox.status(project_id, turn_id)["status"] == "done"


def test_guardrail_3_whatsapp_and_web_turns_for_one_project_keep_their_own_sessions_and_both_saves_land(monkeypatch, lanes):
    """HZ-1060 gave each channel its own session file and HZ-1055 its own
    process, so the two run side by side and neither save clobbers the other."""
    model = Recorder(monkeypatch, hook=lambda call: time.sleep(0.4))
    t = FakeTransport()
    t.seed("HZ-12 status from WhatsApp?")
    wa_state, web_state = wa_state_of(t), state_of()
    wa_state.save_session("sess-hz-wa", HZ)
    web_state.save_session("sess-hz-web", HZ, ca.CHANNEL_WEB)
    turn_id = inbox.enqueue(HZ, "web turn on HZ-12", "web")
    lane_set = lanes(web_state, 3)

    lane_set.dispatch_once()
    ca.poll_messages_once(t, wa_state, lanes.stub.url, lanes.stub.url)
    assert lane_set.wait_idle(20)

    [wa_call], [web_call] = model.with_text("WhatsApp message"), model.with_text("web turn on HZ-12")
    assert (wa_call["session_id"], web_call["session_id"]) == ("sess-hz-wa", "sess-hz-web")
    assert wa_state.session_id(HZ) == f"sess-{wa_call['n']}"
    assert web_state.session_id(HZ, ca.CHANNEL_WEB) == f"sess-{web_call['n']}"
    assert inbox.status(HZ, turn_id)["status"] == "done"
    assert len(t.sent) == 1
