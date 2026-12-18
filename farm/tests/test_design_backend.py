"""HZ-938: a design sub-step's round is drawn with the tool the box's
FARM_DESIGN_BACKEND names — Meta Studio, Claude Design or a Horizon page — and
a chosen tool that cannot run on this box draws a Horizon page instead, never
pausing the item. Studio is faked at design_canvas.run_studio (or one level
lower, at subprocess.run), the agent at step_agent.run_agent, and the capture
worker at visual_page.capture."""

import json
import re
import shutil
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from domain.py.personas import resolve_model

from farm import design_backend, design_canvas, step_agent, visual_page
from farm.agent_runner import AgentError
from farm.tests.test_design_substep import SLUG, URL, FakeStudio, _reply, _task

REPO = Path(__file__).resolve().parents[2]
JS = REPO / "domain" / "js" / "designCanvas.js"
PAGE_URL = "/api/items/HO-9/design-page"
PROJECT = "0b9f3c2e-5d41-4c6a-9e7b-2f1a8c3d4e5f"
OTHER_PROJECT = "11111111-2222-4333-8444-555555555555"


def _page(body: str) -> str:
    return f"<!doctype html>\n<html>\n<body>\n{body}\n</body>\n</html>\n"


@pytest.fixture(autouse=True)
def farm_home(tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv(design_backend.ENV, raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    return tmp_path / "farm-home"


@pytest.fixture
def agent(monkeypatch):
    replies, seen = [], []

    def fake(prompt, **kwargs):
        seen.append({"prompt": prompt, **kwargs})
        return {"result": replies.pop(0), "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    monkeypatch.setattr(step_agent, "run_agent", fake)
    return replies, seen


@pytest.fixture
def capture(monkeypatch):
    """capture() that writes both PNGs, or fails while `fail` is set."""
    state = {"fail": False, "calls": 0}

    def fake(html, out_dir, round_no, *, deadline, log=None, env=None):
        state["calls"] += 1
        if state["fail"]:
            return {"ok": False, "problems": ["capture failed (desktop): worker gone"], "shots": {}}
        names = visual_page.shot_names(round_no)
        for name in names.values():
            (Path(out_dir) / name).write_bytes(b"\x89PNG\r\n\x1a\n" + name.encode())
        return {"ok": True, "problems": [], "shots": names}

    monkeypatch.setattr(visual_page, "capture", fake)
    return state


def _page_reply(body="<h1>Board</h1>", summary="the board", artifact_md="`Board`: the filter row.") -> str:
    return json.dumps({"summary": summary, "page_html": _page(body), "artifact_md": artifact_md})


def _claude_reply(project_id=PROJECT, error=None) -> str:
    return json.dumps({"summary": "the board", "project_id": project_id, "artifact_md": "`board`: filters.", "error": error})


def _first(out: dict) -> str:
    return out["artifacts"]["artifact_md"].split("\n", 1)[0]


def _probe(ok=True, age=timedelta(hours=1), reason=None):
    at = (datetime.now(timezone.utc) - age).strftime("%Y-%m-%dT%H:%M:%SZ")
    design_backend.write_probe({"ok": ok, "reason": reason, "checkedAt": at})


def _no_studio(monkeypatch):
    monkeypatch.setattr(design_canvas, "run_studio", lambda *a, **k: pytest.fail("Studio must not be called"))


# ---- one contract, two languages ----


def _js_constant(name: str) -> str:
    return re.search(rf"export const {name} = '([^']+)'", JS.read_text()).group(1)


def test_the_python_line_constants_are_the_js_contract():
    for name in ("PAGE_MARKER", "PAGE_LINK_TEXT", "CLAUDE_MARKER", "CLAUDE_LINK_TEXT", "CLAUDE_HOST", "CLAUDE_PROJECT_PATTERN"):
        assert getattr(design_backend, name) == _js_constant(name), name


def test_the_js_reader_parses_every_line_the_farm_writes():
    node = shutil.which("node")
    assert node, "node is needed to read the lines with the server's own parser"
    lines = [
        design_canvas.format_canvas_line(SLUG, 4),
        design_backend.format_page_line("HO-9", 2),
        design_backend.format_claude_line(PROJECT, 3),
    ]
    script = (
        f"import {{ parseDesignLine }} from {json.dumps(JS.as_uri())};"
        "console.log(JSON.stringify(process.argv.slice(1).map((a) => parseDesignLine(a + '\\n\\nbody'))))"
    )
    out = subprocess.run([node, "--input-type=module", "-e", script, *lines], capture_output=True, text=True, check=True).stdout
    assert json.loads(out) == [
        {"tool": "studio", "url": URL, "id": SLUG, "round": 4},
        {"tool": "html", "url": PAGE_URL, "id": "HO-9", "round": 2},
        {"tool": "claude", "url": f"https://claude.ai/design/p/{PROJECT}", "id": PROJECT, "round": 3},
    ]


# ---- metric 1: each tool links its design; round 2 updates the same one ----


def test_html_round_one_links_the_design_page_and_round_two_keeps_the_link(monkeypatch, agent, capture):
    monkeypatch.setenv(design_backend.ENV, "html")
    _no_studio(monkeypatch)
    replies, seen = agent
    replies += [_page_reply("<h1>round one</h1>"), _page_reply("<h1>round two</h1>")]
    one = step_agent._execute_design(_task())
    assert _first(one) == f"**Design page:** [Open the design page]({PAGE_URL}) · round 1"
    assert "There is no design page yet" in seen[0]["prompt"]
    assert one["artifacts"]["design"] == {"tool": "html", "system": "horizon-production", "fallback_from": None}
    assert one["artifacts"]["design_page"]["round"] == 1
    two = step_agent._execute_design({**_task(), "design_round": {"n": 2, "brief": "bigger filters"}})
    assert _first(two) == f"**Design page:** [Open the design page]({PAGE_URL}) · round 2"
    assert "<h1>round one</h1>" in seen[1]["prompt"], "a later round is shown the page as it is"
    assert "Updated the design page (round 2)." in two["artifacts"]["artifact_md"]
    stored = visual_page.stored_file("HO-9", visual_page.PAGE_NAME, visual_page.DESIGN_SLOT)
    assert "<h1>round two</h1>" in stored.read_text()
    assert visual_page.stored_file("HO-9", visual_page.PAGE_NAME) is None, "the web-page visual slot is never written"


def test_studio_rounds_record_studio_and_fds_on_the_same_canvas(monkeypatch, agent):
    monkeypatch.setenv(design_backend.ENV, "studio")
    replies, _ = agent
    replies += [_reply(), _reply()]
    studio = FakeStudio()
    monkeypatch.setattr(design_canvas, "run_studio", studio)
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    one = step_agent._execute_design(_task())
    two = step_agent._execute_design(_task(previous_canvas_url=URL))
    assert one["artifacts"]["design"] == two["artifacts"]["design"] == {"tool": "studio", "system": "fds", "fallback_from": None}
    assert _first(one).startswith(f"**Canvas:** [Open the design canvas]({URL})")
    assert _first(two).startswith(f"**Canvas:** [Open the design canvas]({URL})")


def test_claude_round_one_links_its_project_and_round_two_updates_the_same_one(monkeypatch, agent):
    monkeypatch.setenv(design_backend.ENV, "claude")
    _probe()
    _no_studio(monkeypatch)
    replies, seen = agent
    replies += [_claude_reply(), _claude_reply()]
    one = step_agent._execute_design(_task())
    link = f"https://claude.ai/design/p/{PROJECT}"
    assert _first(one) == f"**Claude Design:** [Open the Claude Design project]({link}) · project `{PROJECT}` · round 1"
    assert one["artifacts"]["design"] == {"tool": "claude", "system": "claude-design", "fallback_from": None}
    assert seen[0]["allowed_tools"] == "DesignSync" and seen[0]["provider"] == "claude"
    assert seen[0]["cwd"] and not Path(seen[0]["cwd"]).exists(), "the run's temp cwd is removed"
    two = step_agent._execute_design({**_task(previous_canvas_url=link), "design_round": {"n": 2, "brief": "b"}})
    assert f"Update the project `{PROJECT}`" in seen[1]["prompt"]
    assert _first(two) == f"**Claude Design:** [Open the Claude Design project]({link}) · project `{PROJECT}` · round 2"


def test_a_claude_round_two_on_another_project_fails_the_run(monkeypatch, agent):
    monkeypatch.setenv(design_backend.ENV, "claude")
    _probe()
    agent[0].append(_claude_reply(OTHER_PROJECT))
    with pytest.raises(AgentError, match="not the previous round's project"):
        step_agent._execute_design(_task(previous_canvas_url=f"https://claude.ai/design/p/{PROJECT}"))


# ---- metric 2: a missing tool falls back to a Horizon page, never pauses ----


def test_studio_with_no_meta_on_the_path_draws_a_horizon_page(monkeypatch, agent, capture, tmp_path):
    monkeypatch.setenv(design_backend.ENV, "studio")
    empty = tmp_path / "bin"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))
    _no_studio(monkeypatch)
    replies, seen = agent
    replies.append(_page_reply())
    out = step_agent._execute_design(_task())
    assert out["artifacts"]["design"] == {"tool": "html", "system": "horizon-production", "fallback_from": "studio"}
    assert _first(out).startswith("**Design page:**")
    assert "Drawn as a Horizon page: Meta Studio (`meta`) is not installed on this box." in out["artifacts"]["artifact_md"]
    assert seen[0]["append_system"] == (step_agent.ROLES / step_agent.DESIGN_PAGE_ROLE).read_text()


def test_meta_missing_partway_into_a_studio_round_draws_a_horizon_page(monkeypatch, agent, capture):
    """HZ-929/HZ-935: `meta` passed the pre-round check, then `studio.system
    rules` raised FileNotFoundError."""
    monkeypatch.setenv(design_backend.ENV, "studio")
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)

    def gone(cmd, **kwargs):
        raise FileNotFoundError(2, "No such file or directory", "meta")

    monkeypatch.setattr(design_canvas.subprocess, "run", gone)
    replies, seen = agent
    replies.append(_page_reply())
    out = step_agent._execute_design(_task())
    assert out["artifacts"]["design"]["tool"] == "html"
    assert out["artifacts"]["design"]["fallback_from"] == "studio"
    assert "FileNotFoundError" in out["artifacts"]["artifact_md"]
    assert len(seen) == 1, "only the Horizon page's agent ran"


def test_a_tool_switch_between_rounds_makes_a_new_link_and_records_the_new_tool(monkeypatch, agent, capture):
    # HZ-1033: unset now means the waterfall; this case is about a pinned Studio.
    monkeypatch.setenv(design_backend.ENV, "studio")
    replies, _ = agent
    replies += [_reply(), _page_reply()]
    monkeypatch.setattr(design_canvas, "run_studio", FakeStudio())
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    one = step_agent._execute_design(_task())
    assert one["artifacts"]["design"]["tool"] == "studio"
    monkeypatch.setattr(design_canvas, "tool_available", lambda: False)
    two = step_agent._execute_design({**_task(previous_canvas_url=URL), "design_round": {"n": 2, "brief": "b"}})
    assert two["artifacts"]["design"] == {"tool": "html", "system": "horizon-production", "fallback_from": "studio"}
    assert _first(two) == f"**Design page:** [Open the design page]({PAGE_URL}) · round 1"


@pytest.mark.parametrize("record", ["missing", "failed", "expired"])
def test_claude_with_no_fresh_passing_probe_draws_a_horizon_page(monkeypatch, agent, capture, record):
    monkeypatch.setenv(design_backend.ENV, "claude")
    if record == "failed":
        _probe(ok=False, reason="create_project needs a permission prompt")
    elif record == "expired":
        _probe(age=timedelta(seconds=design_backend.PROBE_MAX_AGE_S + 60))
    replies, seen = agent
    replies.append(_page_reply())
    out = step_agent._execute_design(_task())
    assert out["artifacts"]["design"] == {"tool": "html", "system": "horizon-production", "fallback_from": "claude"}
    assert seen[0]["allowed_tools"] != "DesignSync"
    if record == "failed":
        assert "permission prompt" in out["artifacts"]["artifact_md"]


# ---- guardrail 2: every other tool error fails the round, never falls back ----


def test_a_studio_error_that_is_not_a_missing_meta_fails_the_run(monkeypatch, agent, capture):
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    monkeypatch.setattr(design_canvas, "run_studio", lambda args, stdin=None: (1, {"message": "rules service down"}))
    with pytest.raises(AgentError, match=re.escape(design_canvas.DESIGN_FAILED) + ".*rules service down"):
        step_agent._execute_design(_task())
    assert agent[1] == [] and capture["calls"] == 0


def test_a_failed_capture_fails_the_run_and_stores_nothing(monkeypatch, agent, capture):
    monkeypatch.setenv(design_backend.ENV, "html")
    capture["fail"] = True
    agent[0].append(_page_reply())
    with pytest.raises(AgentError, match=re.escape(design_canvas.DESIGN_FAILED) + ".*could not be captured"):
        step_agent._execute_design(_task())
    assert visual_page.read_manifest("HO-9", visual_page.DESIGN_SLOT) == []


def test_html_with_no_capture_worker_fails_naming_why(monkeypatch, agent):
    monkeypatch.setenv(design_backend.ENV, "studio")
    monkeypatch.setattr(design_canvas, "tool_available", lambda: False)
    monkeypatch.setattr(design_backend, "html_availability", lambda: (False, "the farm capture worker is not installed"))
    with pytest.raises(AgentError, match="studio cannot run on this box.*capture worker is not installed"):
        step_agent._execute_design(_task())
    assert agent[1] == []


def test_a_design_sync_error_after_a_fresh_probe_fails_the_run(monkeypatch, agent, capture):
    monkeypatch.setenv(design_backend.ENV, "claude")
    _probe()
    agent[0].append(_claude_reply(project_id=None, error="write_files was rejected: plan expired"))
    with pytest.raises(AgentError, match="Claude Design: write_files was rejected"):
        step_agent._execute_design(_task())
    assert capture["calls"] == 0, "no Horizon page is drawn in its place"


def test_an_unknown_backend_is_a_config_error_not_a_fallback(monkeypatch, agent, capture):
    monkeypatch.setenv(design_backend.ENV, "figma")
    with pytest.raises(AgentError, match="FARM_DESIGN_BACKEND='figma' is not one of"):
        step_agent._execute_design(_task())
    assert agent[1] == [] and capture["calls"] == 0


# ---- guardrail 3: never ANTHROPIC_API_KEY ----


def test_a_claude_round_with_an_api_key_set_is_refused(monkeypatch, agent):
    monkeypatch.setenv(design_backend.ENV, "claude")
    _probe()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    with pytest.raises(AgentError, match="ANTHROPIC_API_KEY"):
        step_agent._execute_design(_task())
    assert agent[1] == []


# ---- the Claude Design probe ----


def test_the_probe_records_a_pass_with_its_project():
    seen = {}

    def run(prompt, **kwargs):
        seen.update(kwargs)
        return {"result": json.dumps({"ok": True, "project_id": PROJECT, "reason": None})}

    record = design_backend.probe_claude(run=run)
    assert record["ok"] is True and record["reason"] is None and record["projectId"] == PROJECT
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", record["checkedAt"])
    assert design_backend.read_probe() == record
    assert seen["allowed_tools"] == "DesignSync" and seen["provider"] == "claude"
    # The real run_agent resolves a model from this agent name; a name with no
    # model fails the probe before any agent runs.
    assert resolve_model(seen["agent"], seen["step"])
    assert design_backend.claude_availability() == (True, None)


def test_the_probe_records_why_it_failed():
    record = design_backend.probe_claude(run=lambda prompt, **kw: {"result": '{"ok": false, "project_id": null, "reason": "create_project needs a permission prompt"}'})
    assert record["ok"] is False and "permission prompt" in record["reason"] and record["checkedAt"]
    assert design_backend.claude_availability()[0] is False


def test_the_probe_keeps_its_claude_pin_when_muse_is_the_default(monkeypatch):
    """HZ-1023: the probe's provider="claude" on a locked call is a pin in
    code, so the real run_agent runs it on Claude under
    HORIZON_DEFAULT_PROVIDER=muse instead of refusing it."""
    import types

    from farm import agent_runner

    seen = []

    def run(prompt, **kwargs):
        seen.append(kwargs)
        return {"result": json.dumps({"ok": True, "project_id": PROJECT, "reason": None}), "session_id": "s"}

    fake_claude = types.SimpleNamespace(SUPPORTS_RESUME=True, assert_subscription_auth=lambda: None, run=run)
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", fake_claude)
    monkeypatch.setenv("HORIZON_DEFAULT_PROVIDER", "muse")
    assert agent_runner.effective_provider(None) == "muse"
    record = design_backend.probe_claude()
    assert record["ok"] is True, record["reason"]
    assert len(seen) == 1


def test_the_probe_refuses_with_an_api_key_set(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    record = design_backend.probe_claude(run=lambda *a, **k: pytest.fail("no agent runs with an API key set"))
    assert record["ok"] is False and "ANTHROPIC_API_KEY" in record["reason"]
    assert "sk-ant-test" not in json.dumps(record)


# ---- the design slot never touches the web-page visual ----


def test_the_design_slot_and_the_visual_slot_keep_their_own_pages(capture):
    visual_page.publish("HO-9", _page("<h1>visual</h1>"), deadline=10**9)
    visual_page.publish("HO-9", _page("<h1>design</h1>"), deadline=10**9, slot=visual_page.DESIGN_SLOT)
    assert "visual" in visual_page.stored_file("HO-9", visual_page.PAGE_NAME).read_text()
    assert "design" in visual_page.stored_file("HO-9", visual_page.PAGE_NAME, visual_page.DESIGN_SLOT).read_text()
    assert visual_page.stored_file("HO-9", "../page.html", visual_page.DESIGN_SLOT) is None


# ---- HZ-1033: unset means the waterfall, Claude Design -> Studio -> Horizon page ----

NOW = datetime(2026, 12, 8, 12, 0, 0, tzinfo=timezone.utc)
LEAKY_REASON = "authorization failed for sk-ant-api03-LEAKLEAKLEAK at /home/ubuntu/.claude/creds"


def _probe_at(ok=True, at=NOW - timedelta(hours=1), reason=None):
    design_backend.write_probe({"ok": ok, "reason": reason, "checkedAt": at.strftime("%Y-%m-%dT%H:%M:%SZ") if isinstance(at, datetime) else at})


def _set_probe(state, farm_home):
    if state == "passing":
        _probe_at()
    elif state == "failed":
        _probe_at(ok=False, reason="no design-system authorization")
    elif state == "stale":
        _probe_at(at=NOW - timedelta(days=8))
    elif state == "unreadable":
        path = farm_home / "state" / design_backend.PROBE_FILE
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{not json")


@pytest.fixture
def meta(monkeypatch):
    """Whether `meta` is installed; Studio itself must never be started to decide."""
    state = {"installed": False}
    monkeypatch.setattr(design_canvas, "tool_available", lambda: state["installed"])
    return state


@pytest.mark.parametrize("installed", [True, False], ids=["meta", "no-meta"])
@pytest.mark.parametrize("probe", ["passing", "missing", "failed", "stale"])
def test_the_waterfall_picks_by_probe_state_and_meta(probe, installed, meta, farm_home):
    meta["installed"] = installed
    _set_probe(probe, farm_home)
    resolved = design_backend.resolve(NOW)
    expected = "claude" if probe == "passing" else "studio" if installed else "html"
    assert resolved.tool == expected
    assert resolved.waterfall is True
    assert resolved.fallback_from == ("claude" if expected == "html" else None)
    assert [tool for tool, _, _ in resolved.skipped] == list(design_backend.WATERFALL[: design_backend.WATERFALL.index(expected)])


@pytest.mark.parametrize(
    ("record", "tool", "code"),
    [
        ("unreadable", "studio", "claude_probe_unreadable"),
        ("bad-checked-at", "studio", "claude_probe_stale"),
        ("future", "studio", "claude_probe_stale"),
        ("exactly-max-age", "claude", None),
        ("one-second-over", "studio", "claude_probe_stale"),
    ],
)
def test_the_waterfall_probe_edges(record, tool, code, meta, farm_home):
    meta["installed"] = True
    if record == "unreadable":
        _set_probe("unreadable", farm_home)
    elif record == "bad-checked-at":
        _probe_at(at="yesterday")
    elif record == "future":
        _probe_at(at=NOW + timedelta(hours=1))
    elif record == "exactly-max-age":
        _probe_at(at=NOW - timedelta(seconds=design_backend.PROBE_MAX_AGE_S))
    else:
        _probe_at(at=NOW - timedelta(seconds=design_backend.PROBE_MAX_AGE_S + 1))
    resolved = design_backend.resolve(NOW)
    assert resolved.tool == tool
    assert [c for _, c, _ in resolved.skipped] == ([code] if code else [])


@pytest.mark.parametrize(
    ("probe", "code", "reason"),
    [
        ("missing", "claude_probe_missing", "no Claude Design probe has run on this box"),
        ("unreadable", "claude_probe_unreadable", "the Claude Design probe record on this box can't be read"),
        ("failed", "claude_probe_failed", "the Claude Design probe failed on this box: needs `/design-login`"),
        ("stale", "claude_probe_stale", "the Claude Design probe on this box is out of date; run it again"),
    ],
)
def test_each_skip_code_has_its_exact_reason(probe, code, reason, meta, farm_home):
    _set_probe(probe, farm_home)
    resolved = design_backend.resolve(NOW)
    assert resolved.skipped == (
        ("claude", code, reason),
        ("studio", "studio_not_installed", "Meta Studio (`meta`) is not installed on this box"),
    )


def test_a_waterfall_round_lists_each_skipped_tool_in_order(monkeypatch, meta, agent, capture):
    _probe(ok=False, reason=LEAKY_REASON)
    _no_studio(monkeypatch)
    agent[0].append(_page_reply())
    out = step_agent._execute_design(_task())
    design = out["artifacts"]["design"]
    assert design == {
        "tool": "html",
        "system": "horizon-production",
        "fallback_from": "claude",
        "skipped": [
            {"tool": "claude", "code": "claude_probe_failed", "reason": "the Claude Design probe failed on this box: needs `/design-login`"},
            {"tool": "studio", "code": "studio_not_installed", "reason": "Meta Studio (`meta`) is not installed on this box"},
        ],
    }
    md = out["artifacts"]["artifact_md"]
    assert "Skipped `claude`: the Claude Design probe failed on this box: needs `/design-login`." in md
    assert "Skipped `studio`: Meta Studio (`meta`) is not installed on this box." in md
    for leak in ("sk-ant", "LEAKLEAK", "/home/"):
        assert leak not in json.dumps(design) and leak not in md


def test_a_waterfall_round_drawn_by_studio_lists_the_claude_skip(monkeypatch, meta, agent):
    meta["installed"] = True
    monkeypatch.setattr(design_canvas, "run_studio", FakeStudio())
    agent[0].append(_reply())
    out = step_agent._execute_design(_task())
    assert out["artifacts"]["design"] == {
        "tool": "studio",
        "system": "fds",
        "fallback_from": None,
        "skipped": [{"tool": "claude", "code": "claude_probe_missing", "reason": "no Claude Design probe has run on this box"}],
    }


def test_a_waterfall_round_drawn_by_claude_skips_nothing(meta, agent):
    _probe()
    agent[0].append(_claude_reply())
    out = step_agent._execute_design(_task())
    assert out["artifacts"]["design"] == {"tool": "claude", "system": "claude-design", "fallback_from": None, "skipped": []}


def test_meta_missing_mid_waterfall_round_adds_studio_to_skipped(monkeypatch, meta, agent, capture):
    meta["installed"] = True

    def gone(cmd, **kwargs):
        raise FileNotFoundError(2, "No such file or directory", "/opt/meta/bin/meta")

    monkeypatch.setattr(design_canvas.subprocess, "run", gone)
    agent[0].append(_page_reply())
    out = step_agent._execute_design(_task())
    design = out["artifacts"]["design"]
    assert design["tool"] == "html" and design["fallback_from"] == "claude"
    assert [(s["tool"], s["code"]) for s in design["skipped"]] == [("claude", "claude_probe_missing"), ("studio", "studio_not_installed")]
    assert "/opt/meta" not in json.dumps(design) and "FileNotFoundError" not in json.dumps(design)
    assert len(agent[1]) == 1, "only the Horizon page's agent ran"


def test_a_studio_error_mid_waterfall_still_fails_the_round(monkeypatch, meta, agent, capture):
    meta["installed"] = True
    monkeypatch.setattr(design_canvas, "run_studio", lambda args, stdin=None: (1, {"message": "rules service down"}))
    assert design_backend.resolve().waterfall is True
    with pytest.raises(AgentError, match="rules service down"):
        step_agent._execute_design(_task())
    assert agent[1] == [] and capture["calls"] == 0, "no Horizon page is drawn in its place"


def test_a_design_sync_error_mid_waterfall_still_fails_the_round(monkeypatch, meta, agent, capture):
    meta["installed"] = True
    _probe()
    _no_studio(monkeypatch)
    agent[0].append(_claude_reply(project_id=None, error="write_files was rejected: plan expired"))
    with pytest.raises(AgentError, match="Claude Design: write_files was rejected"):
        step_agent._execute_design(_task())
    assert len(agent[1]) == 1 and capture["calls"] == 0, "neither Studio nor a Horizon page is tried"


def test_a_waterfall_html_round_with_no_capture_worker_names_each_skip(monkeypatch, meta, agent):
    monkeypatch.setattr(design_backend, "html_availability", lambda: (False, "the farm capture worker is not installed"))
    with pytest.raises(AgentError, match="`claude` skipped: no Claude Design probe.*`studio` skipped: Meta Studio.*capture worker"):
        step_agent._execute_design(_task())
    assert agent[1] == []


@pytest.mark.parametrize("probe", ["passing", "missing", "failed", "stale", "unreadable"])
def test_resolve_and_status_never_run_the_probe(probe, monkeypatch, meta, farm_home):
    _set_probe(probe, farm_home)

    def refuse(*_args, **_kwargs):
        raise AssertionError("deciding the tool must never run the probe, start a process or write a file")

    monkeypatch.setattr(design_backend, "probe_claude", refuse)
    monkeypatch.setattr(design_backend, "write_probe", refuse)
    monkeypatch.setattr(design_canvas, "run_studio", refuse)
    monkeypatch.setattr("subprocess.run", refuse)
    monkeypatch.setattr("subprocess.Popen", refuse)
    assert design_backend.resolve(NOW).tool in design_backend.TOOLS
    assert design_backend.status(now=NOW)["chosen"] == design_backend.CHOSEN_WATERFALL


def test_an_api_key_never_turns_claude_on(monkeypatch, meta):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    assert design_backend.resolve().tool == "html"
    assert design_backend.resolve().skipped[0][1] == "claude_probe_missing"


def test_an_api_key_with_a_fresh_probe_fails_the_round_through_the_refusal(monkeypatch, meta, agent, capture):
    _probe()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    assert design_backend.resolve().tool == "claude"
    with pytest.raises(AgentError, match="ANTHROPIC_API_KEY"):
        step_agent._execute_design(_task())
    assert agent[1] == [] and capture["calls"] == 0


def test_no_token_or_path_from_the_probe_reaches_provenance_or_status(meta):
    _probe(ok=False, reason=LEAKY_REASON)
    resolved = design_backend.resolve()
    body = design_backend.status()
    assert body["chosen"] == "waterfall" and body["tool"] == "html" and body["fallbackFrom"] == "claude"
    assert [(s["tool"], s["code"]) for s in body["skipped"]] == [("claude", "claude_probe_failed"), ("studio", "studio_not_installed")]
    for text in (json.dumps(resolved.provenance()["skipped"]), json.dumps(body["skipped"]), json.dumps(body)):
        for leak in ("sk-ant", "LEAKLEAK", "/home/"):
            assert leak not in text


def test_a_pinned_tool_lists_no_skips_in_status(monkeypatch, meta):
    monkeypatch.setenv(design_backend.ENV, "studio")
    body = design_backend.status()
    assert (body["chosen"], body["tool"], body["fallbackFrom"], body["skipped"]) == ("studio", "html", "studio", [])
    assert "skipped" not in design_backend.resolve().provenance()


def test_the_skip_codes_are_the_js_contract():
    node = shutil.which("node")
    assert node, "node is needed to read the server's own SKIP_TEXT"
    script = (
        f"import {{ SKIP_TEXT, DESIGN_WATERFALL }} from {json.dumps(JS.as_uri())};"
        "console.log(JSON.stringify({ codes: Object.fromEntries(Object.entries(SKIP_TEXT).map(([c, v]) => [c, v.tool])), order: DESIGN_WATERFALL }))"
    )
    out = json.loads(subprocess.run([node, "--input-type=module", "-e", script], capture_output=True, text=True, check=True).stdout)
    assert out["codes"] == design_backend.SKIP_CODES
    assert out["order"] == list(design_backend.WATERFALL)


# ---- HZ-1046: every tool's availability, and the cached Studio liveness answer ----

STUDIO_SECRET = "studio said sk-ant-api03-LIVELIVELIVE from /home/ubuntu/.meta/creds"


@pytest.fixture
def liveness(monkeypatch):
    """A clean liveness cache; any refresh thread a test starts is released and
    joined at teardown, so none outlives the test (a sleeping daemon can crash
    pytest at exit)."""
    monkeypatch.setattr(design_backend, "_liveness", None)
    monkeypatch.setattr(design_backend, "_liveness_thread", None)
    release = threading.Event()
    yield release
    release.set()
    thread = design_backend._liveness_thread
    if thread is not None:
        thread.join(timeout=5)
        assert not thread.is_alive()


def _live_threads():
    return [t for t in threading.enumerate() if t.name == "studio-liveness" and t.is_alive()]


@pytest.mark.parametrize("installed", [True, False], ids=["meta", "no-meta"])
@pytest.mark.parametrize("probe", ["passing", "missing", "failed", "stale", "unreadable"])
def test_status_lists_every_waterfall_tool_whatever_the_waterfall_reached(probe, installed, meta, farm_home, liveness):
    meta["installed"] = installed
    _set_probe(probe, farm_home)
    tools = design_backend.status(now=NOW)["tools"]
    assert [t["tool"] for t in tools] == list(design_backend.WATERFALL)
    by_tool = {t["tool"]: t for t in tools}
    claude_code = {"passing": None, "missing": "claude_probe_missing", "failed": "claude_probe_failed", "stale": "claude_probe_stale", "unreadable": "claude_probe_unreadable"}[probe]
    assert by_tool["claude"] == {"tool": "claude", "available": probe == "passing", "code": claude_code}
    assert by_tool["studio"] == {"tool": "studio", "available": installed, "code": None if installed else "studio_not_installed"}
    assert by_tool["html"] == {"tool": "html", "available": True, "code": None}
    for t in tools:
        assert t["code"] is None or design_backend.SKIP_CODES[t["code"]] == t["tool"]


def test_html_reads_unavailable_with_no_capture_worker(monkeypatch, meta, liveness):
    monkeypatch.setattr(design_backend, "html_availability", lambda: (False, "no worker"))
    assert design_backend.status(now=NOW)["tools"][-1] == {"tool": "html", "available": False, "code": None}


def test_liveness_never_waits_and_runs_one_refresh_at_a_time(meta, liveness):
    meta["installed"] = True
    started, calls = threading.Event(), []

    def refresh():
        calls.append(1)
        started.set()
        liveness.wait(10)  # blocked until the test lets it go
        return design_backend.STUDIO_ANSWERS

    kw = {"refresh": refresh}
    first = design_backend.studio_liveness(**kw)
    assert started.wait(5)
    # Returned while the refresh is still blocked on its Event.
    assert not liveness.is_set()
    assert first == {"state": design_backend.STUDIO_UNCHECKED, "checkedAt": None}
    second = design_backend.studio_liveness(**kw)
    assert second["state"] == design_backend.STUDIO_UNCHECKED
    assert len(_live_threads()) == 1 and calls == [1]
    liveness.set()
    design_backend._liveness_thread.join(5)
    third = design_backend.studio_liveness(**kw)
    assert third["state"] == design_backend.STUDIO_ANSWERS and third["checkedAt"]
    assert calls == [1], "a fresh answer starts no second refresh"


def test_the_design_route_returns_while_a_refresh_is_blocked(meta, liveness, monkeypatch):
    meta["installed"] = True
    started = threading.Event()

    def blocked():
        started.set()
        liveness.wait(10)
        return design_backend.STUDIO_ANSWERS

    monkeypatch.setattr(design_backend, "_refresh_liveness", blocked)
    from fastapi.testclient import TestClient

    from farm import farmd

    client = TestClient(farmd.app, client=("127.0.0.1", 50000))
    t0 = time.monotonic()
    body = client.get("/farm/design").json()
    assert started.wait(5)
    assert not liveness.is_set(), "the route answered while the refresh was still blocked"
    assert body["studio"] == {"state": design_backend.STUDIO_UNCHECKED, "checkedAt": None}
    assert client.get("/farm/design").json()["studio"]["state"] == design_backend.STUDIO_UNCHECKED
    assert len(_live_threads()) == 1
    assert time.monotonic() - t0 < 5  # loose: the Event above is the real check


def test_liveness_refreshes_only_after_the_ttl(meta, liveness):
    meta["installed"] = True
    now = [1000.0]
    calls = []

    def refresh():
        calls.append(now[0])
        return design_backend.STUDIO_REFUSED

    def settle():
        design_backend._liveness_thread.join(5)

    design_backend.studio_liveness(clock=lambda: now[0], refresh=refresh)
    settle()
    now[0] += design_backend.STUDIO_LIVENESS_TTL_S - 1
    assert design_backend.studio_liveness(clock=lambda: now[0], refresh=refresh)["state"] == design_backend.STUDIO_REFUSED
    settle()
    assert len(calls) == 1
    now[0] += 1
    design_backend.studio_liveness(clock=lambda: now[0], refresh=refresh)
    settle()
    assert len(calls) == 2


def test_no_meta_answers_not_installed_and_starts_no_thread(meta, liveness):
    meta["installed"] = False
    before = threading.active_count()
    assert design_backend.studio_liveness(refresh=lambda: pytest.fail("no refresh without meta")) == {
        "state": design_backend.STUDIO_NOT_INSTALLED,
        "checkedAt": None,
    }
    assert design_backend._liveness_thread is None and threading.active_count() == before


def test_a_features_read_starts_no_liveness_thread(meta, liveness, monkeypatch):
    from farm import features as farm_features

    meta["installed"] = True
    monkeypatch.setattr(design_backend, "_refresh_liveness", lambda: pytest.fail("a features read refreshed Studio liveness"))
    farm_features.detect_design_backend()
    assert design_backend.status()["studio"]["state"] == design_backend.STUDIO_UNCHECKED
    assert design_backend._liveness_thread is None


def test_refresh_reads_build_rules_once_with_a_10s_timeout(monkeypatch):
    seen = []

    def studio(args, *, stdin=None, timeout_s=None):
        seen.append((args, stdin, timeout_s))
        return 0, {"outside": "rules"}

    monkeypatch.setattr(design_canvas, "run_studio", studio)
    assert design_backend._refresh_liveness() == design_backend.STUDIO_ANSWERS
    assert seen == [(["studio.system", "rules", f"--system={design_canvas.DESIGN_SYSTEM}"], None, 10)]
    assert design_backend.STUDIO_LIVENESS_TIMEOUT_S == 10


@pytest.mark.parametrize(
    "error, state",
    [
        (design_canvas.StudioMissing(f"meta studio.system could not run ({STUDIO_SECRET})"), design_backend.STUDIO_NOT_INSTALLED),
        (design_canvas.StudioError(f"meta studio.system rules timed out after 10s {STUDIO_SECRET}"), design_backend.STUDIO_TIMED_OUT),
        (design_canvas.StudioError(f"could not read the fds build rules: {STUDIO_SECRET}"), design_backend.STUDIO_REFUSED),
        (RuntimeError(STUDIO_SECRET), design_backend.STUDIO_REFUSED),
    ],
    ids=["missing", "timed-out", "refused", "other"],
)
def test_refresh_maps_each_failure_and_logs_only_scrubbed_text(error, state, monkeypatch, capsys):
    def studio(*_args, **_kwargs):
        raise error

    monkeypatch.setattr(design_canvas, "run_studio", studio)
    assert design_backend._refresh_liveness() == state
    log = capsys.readouterr().out
    assert "Studio liveness" in log and "LIVELIVELIVE" not in log


def test_no_studio_text_reaches_status(meta, liveness, monkeypatch):
    meta["installed"] = True

    def studio(*_args, **_kwargs):
        return 1, {"message": STUDIO_SECRET}

    monkeypatch.setattr(design_canvas, "run_studio", studio)
    design_backend.status(liveness=True)
    design_backend._liveness_thread.join(5)
    body = design_backend.status(liveness=True)
    assert body["studio"]["state"] == design_backend.STUDIO_REFUSED
    assert "LIVELIVELIVE" not in json.dumps(body) and "/home/ubuntu" not in json.dumps(body)


def test_run_studio_keeps_its_default_timeout(monkeypatch):
    seen = []

    def run(cmd, *, timeout=None, **_kwargs):
        seen.extend([timeout])
        return subprocess.CompletedProcess(cmd, 0, stdout='{"outside": "rules"}', stderr="")

    monkeypatch.setattr(subprocess, "run", run)
    design_canvas.system_rules()
    assert seen == [design_canvas.STUDIO_TIMEOUT_S]


def test_the_studio_states_are_the_js_contract():
    node = shutil.which("node")
    assert node, "node is needed to read the server's own STUDIO_LIVENESS_TEXT"
    script = f"import {{ STUDIO_LIVENESS_TEXT }} from {json.dumps(JS.as_uri())}; console.log(JSON.stringify(Object.keys(STUDIO_LIVENESS_TEXT)))"
    out = json.loads(subprocess.run([node, "--input-type=module", "-e", script], capture_output=True, text=True, check=True).stdout)
    assert out == list(design_backend.STUDIO_STATES)
