"""HZ-1119: a tenant project's design round draws a Horizon design page with
an agent given no tools at all. It never reaches design_backend.resolve(),
FARM_DESIGN_BACKEND, Meta Studio or Claude Design; every agent call in it —
the first, the re-prompt, a stale resume, a model fallback and the handoff —
stays tool-less; a provider that cannot enforce that (Muse) is refused before
it runs. A project not plainly internal is a tenant's (fail closed). Internal
rounds are unchanged.

HZ-1124: farmd stores a tenant page only for the run whose own token
(X-Horizon-Run-Token) comes with it, on top of the loopback check. The token
rides only in the tenant spool's task; the step pops it before anything else
runs and it reaches no prompt, env, log, artifact or task file."""

import asyncio
import dataclasses
import io
import json
import os
import subprocess
import sys
import time
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from domain.py import providers as domain_providers
from farm import agent_runner, credentials, design_backend, design_canvas, farmd, handoff, run_token, step_agent, visual_page
from farm.providers import claude as claude_provider
from farm.providers import muse as muse_provider
from farm.providers.base import AgentError, AgentExhaustedError, AgentModelUnavailableError
from farm.tests.test_design_substep import _task
from farm.tests.test_tenant_job import load_tenant_entry

TENANT = {"id": 4, "name": "Parvati Real Estate", "isolation": "tenant"}
TENANT_RUN = 11190
HELP_WITH_TOOLS = "  --tools <tools...>    Specify the list of available tools from the built-in set.\n"
HELP_WITHOUT_TOOLS = "  --allowedTools <tools...>    Allowed tools.\n  --model <model>    Model.\n"


def _page(body: str = "<h1>News</h1>") -> str:
    return f"<!doctype html>\n<html>\n<body>\n{body}\n</body>\n</html>\n"


def _page_reply(body: str = "<h1>News</h1>") -> str:
    return json.dumps({"summary": "the news page", "page_html": _page(body), "artifact_md": "`News`: the list."})


def _tenant_task(project=TENANT) -> dict:
    task = _task()
    task["run_id"] = TENANT_RUN
    if project == "absent":
        del task["project"]
    else:
        task["project"] = project
    return task


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    for name in (design_backend.ENV, "ANTHROPIC_API_KEY", "FARM_PROVIDER", "HORIZON_DEFAULT_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    monkeypatch.setattr(claude_provider, "_cli_tools_support", {})


loopback = TestClient(farmd.app, client=("127.0.0.1", 50000))
remote = TestClient(farmd.app, client=("203.0.113.9", 50000))
tenant_loopback = TestClient(farmd.tenant_app, client=("127.0.0.1", 50000))
tenant_remote = TestClient(farmd.tenant_app, client=("203.0.113.9", 50000))
REQUIRED = {"error": "run token required"}
MISMATCH = {"error": "run token does not match this run"}


def _auth(token=None) -> dict:
    """The X-Horizon-Run-Token header of `token`, by default the step's own."""
    return {run_token.HEADER: token or step_agent._RUN_TOKEN}


@pytest.fixture
def active_tenant_run():
    """farmd's claimed task for the tenant design run TENANT_RUN."""
    path = farmd.QUEUE_DIR / "runs" / "active" / f"{TENANT_RUN}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(_tenant_task()))
    try:
        yield path
    finally:
        path.unlink(missing_ok=True)


@pytest.fixture
def published(monkeypatch, active_tenant_run):
    """visual_page.publish recorded: (item id, html, slot) per call. A tenant
    round's calls to farmd go to farmd's real routes over loopback, so its
    page is published there, as the farm user."""
    calls = []

    def fake(item_id, html, *, deadline, log=None, slot=visual_page.VISUAL_SLOT):
        calls.append((item_id, html, slot))
        return {"round": len(calls)}

    monkeypatch.setattr(visual_page, "publish", fake)
    route = lambda url: url.removeprefix(step_agent.FARMD)  # noqa: E731
    monkeypatch.setattr(step_agent.httpx, "get", lambda url, timeout, headers=None: loopback.get(route(url), headers=headers))
    monkeypatch.setattr(step_agent.httpx, "post", lambda url, json, timeout, headers=None: loopback.post(route(url), json=json, headers=headers))
    # HZ-1124: the run's own token, as main() holds it.
    monkeypatch.setattr(step_agent, "_RUN_TOKEN", run_token.mint(TENANT_RUN, farmd._run_token_dir()))
    try:
        yield calls
    finally:
        run_token.discard(TENANT_RUN, farmd._run_token_dir())


@pytest.fixture
def agent(monkeypatch):
    """step_agent.run_agent recorded, answering each queued reply in turn."""
    replies, seen = [], []

    def fake(prompt, **kwargs):
        seen.append(kwargs)
        reply = replies.pop(0)
        if isinstance(reply, BaseException):
            raise reply
        return {"result": reply, "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    monkeypatch.setattr(step_agent, "run_agent", fake)
    return replies, seen


@pytest.fixture
def no_other_tool(monkeypatch):
    """Studio, Claude Design and resolve() fail the test if a round reaches them."""
    for name in ("_design_studio", "_design_claude"):
        monkeypatch.setattr(step_agent, name, lambda *a, _n=name, **k: pytest.fail(f"{_n} must not run for a tenant"))
    monkeypatch.setattr(design_backend, "resolve", lambda *a, **k: pytest.fail("resolve() must not run for a tenant"))
    monkeypatch.setattr(design_canvas, "run_studio", lambda *a, **k: pytest.fail("Studio must not be called"))


def _fake_cli(tmp_path, monkeypatch, *, help_text=HELP_WITH_TOOLS, replies=None, fail_first_resume=False):
    """A real executable standing in for `claude`: answers --help with
    help_text, records each run's argv, and replies with the queued
    envelopes' results (the last one repeats)."""
    log = tmp_path / "argv.jsonl"
    queue = tmp_path / "replies.json"
    queue.write_text(json.dumps(replies or [_page_reply()]))
    script = tmp_path / "claude"
    script.write_text(
        f"""#!{sys.executable}
import json, sys
args = sys.argv[1:]
if args == ["--help"]:
    sys.stdout.write({help_text!r})
    sys.exit(0)
sys.stdin.read()
with open({str(log)!r}, "a") as f:
    f.write(json.dumps(args) + "\\n")
if {fail_first_resume!r} and "--resume" in args:
    sys.stderr.write("No conversation found with session ID")
    sys.exit(1)
replies = json.load(open({str(queue)!r}))
n = sum(1 for _ in open({str(log)!r}))
print(json.dumps({{"type": "result", "result": replies[min(n, len(replies)) - 1], "session_id": "s-%d" % n}}))
"""
    )
    script.chmod(0o755)
    monkeypatch.setattr(claude_provider, "CLAUDE_BIN", str(script))
    monkeypatch.setenv("FARM_RUNNER", "subprocess")

    def runs():
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    return runs


def _assert_no_tools(argv):
    i = argv.index("--tools")
    assert argv[i + 1] == "", "the empty string comes right after --tools"
    assert "--allowedTools" not in argv and "--disallowedTools" not in argv
    assert "--strict-mcp-config" in argv


# ---- R1: the whole chain, real run_agent and the Claude CLI path ----


def test_a_tenant_round_runs_claude_with_no_tools_and_stores_a_page(tmp_path, monkeypatch, published, no_other_tool):
    runs = _fake_cli(tmp_path, monkeypatch)
    out = step_agent._execute_design(_tenant_task())
    [argv] = runs()
    _assert_no_tools(argv)
    md = out["artifacts"]["artifact_md"]
    assert md.split("\n", 1)[0] == design_backend.format_page_line("HO-9", 1)
    assert step_agent.DESIGN_TENANT_NOTE in md
    assert md.count(design_backend.TENANT_REASON) <= 1
    assert out["artifacts"]["design"] == {"tool": "html", "system": "horizon-production", "fallback_from": None}
    assert out["artifacts"]["provider"] == "claude"
    # R3: the clean page is published to the same slot internal rounds use.
    assert [(item, slot) for item, _html, slot in published] == [("HO-9", visual_page.DESIGN_SLOT)]


# ---- R3: visual_page still gates a tenant's HTML ----


def test_a_tenant_page_loading_an_external_script_is_never_published(agent, published, no_other_tool):
    bad = _page_reply('<script src="https://cdn.evil.test/app.js"></script>')
    agent[0].extend([bad, bad])
    # The validator's rejection leaves _run_and_parse as it does for an internal round.
    with pytest.raises(ValueError, match=r"page_html: external URL \(cdn\.evil\.test\)"):
        step_agent._execute_design(_tenant_task())
    assert published == []
    assert all(call["no_tools"] is True for call in agent[1])


def test_the_tenant_page_is_checked_again_before_publish(monkeypatch, agent, published, no_other_tool):
    # A reply salvaged from an exhausted run never passed the validator.
    monkeypatch.setattr(step_agent, "_design_page_reply_validator", lambda parsed: parsed)
    agent[0].append(_page_reply('<script src="https://cdn.evil.test/app.js"></script>'))
    with pytest.raises(AgentError, match=r"external URL \(cdn\.evil\.test\)"):
        step_agent._execute_design(_tenant_task())
    assert published == []


# ---- M2: the Claude provider's two runners ----


def test_the_cli_runner_puts_an_empty_tools_list_and_no_allow_list(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch, replies=['{"summary": "s"}'])
    out = claude_provider._run_subprocess("p", model="m", max_turns=3, no_tools=True)
    assert out["result"] == '{"summary": "s"}'
    [argv] = runs()
    _assert_no_tools(argv)


def test_the_cli_runner_without_no_tools_is_unchanged(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch, replies=['{"summary": "s"}'])
    claude_provider._run_subprocess("p", allowed_tools="Read")
    [argv] = runs()
    assert "--tools" not in argv and argv[argv.index("--allowedTools") + 1] == "Read"


def _fake_sdk(monkeypatch, *, with_tools=True):
    """claude_agent_sdk with options recorded and one result message."""
    seen = {}

    @dataclasses.dataclass
    class Options:
        system_prompt: object = None
        cwd: object = None
        model: object = None
        max_turns: object = None
        allowed_tools: list = dataclasses.field(default_factory=list)
        disallowed_tools: list = dataclasses.field(default_factory=list)
        add_dirs: list = dataclasses.field(default_factory=list)
        resume: object = None
        strict_mcp_config: bool = False
        cli_path: object = None
        max_buffer_size: object = None
        plugins: list = dataclasses.field(default_factory=list)

    if with_tools:
        Options = dataclasses.make_dataclass("Options", [("tools", object, None)], bases=(Options,))

    class ResultMessage:
        subtype, is_error, result, session_id, num_turns, duration_ms = "success", False, '{"summary": "s"}', "sdk-1", 1, 10

    def query(*, prompt, options):
        seen["options"] = options

        async def gen():
            yield ResultMessage()

        return gen()

    fake = types.SimpleNamespace(
        ClaudeAgentOptions=Options,
        query=query,
        SystemMessage=type("SystemMessage", (), {}),
        AssistantMessage=type("AssistantMessage", (), {}),
        TextBlock=type("TextBlock", (), {}),
        ToolUseBlock=type("ToolUseBlock", (), {}),
        ResultMessage=ResultMessage,
    )
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", fake)
    return seen


def test_the_sdk_runner_passes_an_empty_tool_set(monkeypatch):
    seen = _fake_sdk(monkeypatch)
    out = asyncio.run(
        claude_provider._stream_query("p", session_id=None, append_system=None, cwd=None, model="m", max_turns=3, allowed_tools=None, no_tools=True)
    )
    assert out["result"] == '{"summary": "s"}'
    options = seen["options"]
    assert options.tools == [] and options.allowed_tools == [] and options.strict_mcp_config is True


def test_the_sdk_runner_refuses_when_the_sdk_has_no_tools_option(monkeypatch):
    seen = _fake_sdk(monkeypatch, with_tools=False)
    with pytest.raises(AgentError, match="no `tools` option"):
        asyncio.run(
            claude_provider._stream_query("p", session_id=None, append_system=None, cwd=None, model="m", max_turns=3, allowed_tools=None, no_tools=True)
        )
    assert seen == {}, "no query is made"


def test_the_installed_sdk_has_the_tools_option():
    sdk = pytest.importorskip("claude_agent_sdk")
    assert "tools" in {f.name for f in dataclasses.fields(sdk.ClaudeAgentOptions)}


# ---- R5: a CLI that does not list --tools is refused ----


def test_a_cli_without_the_tools_flag_refuses_a_no_tool_run(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch, help_text=HELP_WITHOUT_TOOLS)
    with pytest.raises(AgentError, match="cannot run with no tools"):
        claude_provider.run("p", model="m", no_tools=True)
    assert runs() == [], "no agent call is made"


def test_a_cli_listing_only_a_longer_tools_flag_is_refused(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch, help_text="  --tools-foo <x>    Not the tools flag.\n" + HELP_WITHOUT_TOOLS)
    with pytest.raises(AgentError, match="cannot run with no tools"):
        claude_provider.run("p", model="m", no_tools=True)
    assert runs() == []


def test_the_cli_help_is_read_once(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch)
    real_run, helps = subprocess.run, []

    def counting(cmd, *a, **k):
        if cmd[1:] == ["--help"]:
            helps.append(cmd)
        return real_run(cmd, *a, **k)

    monkeypatch.setattr(claude_provider.subprocess, "run", counting)
    assert claude_provider.cli_supports_no_tools() and claude_provider.cli_supports_no_tools()
    assert len(helps) == 1


# ---- M3 / R4: Muse is refused ----


def test_a_tenant_round_on_muse_fails_before_muse_runs(monkeypatch, published, no_other_tool):
    monkeypatch.setattr(muse_provider, "run", lambda *a, **k: pytest.fail("Muse must never run a no-tool call"))
    real_model = step_agent._design_model
    monkeypatch.setattr(step_agent, "_design_model", lambda task: (real_model(task)[0], "muse", None))
    with pytest.raises(AgentError, match=f"provider 'muse' {agent_runner.NO_TOOLS_REFUSAL}"):
        step_agent._execute_design(_tenant_task())
    assert published == []


def test_a_model_fallback_never_lands_on_a_provider_without_no_tools():
    head = ("claude", domain_providers.default_model("claude"))

    def walk(**kwargs):
        tried, found = frozenset({head}), []
        while (nxt := agent_runner._next_unavailable_candidate(*head, False, tried, **kwargs)) is not None:
            found.append(nxt)
            tried |= {nxt}
        return found

    assert any(p == "muse" for p, _ in walk()), "without no_tools Muse is a candidate"
    found = walk(no_tools=True)
    assert found and all(p == "claude" for p, _ in found)


# ---- M4: a tenant never reaches Studio or Claude Design ----


@pytest.mark.parametrize("setup", ["pinned-studio", "pinned-claude", "waterfall-claude-first", "waterfall-studio-first"])
def test_a_tenant_round_never_reaches_studio_or_claude(setup, monkeypatch, agent, published, no_other_tool):
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    if setup.startswith("pinned-"):
        monkeypatch.setenv(design_backend.ENV, setup.split("-", 1)[1])
    if setup in ("pinned-claude", "waterfall-claude-first"):
        monkeypatch.setattr(design_backend, "claude_availability", lambda now=None: (True, None))
        monkeypatch.setattr(design_backend, "claude_skip", lambda now=None: None)
    agent[0].append(_page_reply())
    out = step_agent._execute_design(_tenant_task())
    assert out["artifacts"]["design"]["tool"] == "html"
    [call] = agent[1]
    assert call["no_tools"] is True and call["allowed_tools"] is None


# ---- M5: an internal round is unchanged ----


def test_an_internal_round_keeps_design_tools_and_its_resolved_tool(monkeypatch, agent, published):
    monkeypatch.setenv(design_backend.ENV, "html")
    expected = design_backend.resolve()
    agent[0].append(_page_reply())
    out = step_agent._execute_design(_task())
    assert step_agent.DESIGN_TOOLS is None
    [call] = agent[1]
    assert call["allowed_tools"] is step_agent.DESIGN_TOOLS and call["no_tools"] is False
    assert out["artifacts"]["design"] == expected.provenance()
    assert step_agent.DESIGN_TENANT_NOTE not in out["artifacts"]["artifact_md"]


def test_an_internal_round_still_reaches_studio(monkeypatch):
    monkeypatch.setenv(design_backend.ENV, "studio")
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    seen = []
    monkeypatch.setattr(step_agent, "_design_studio", lambda task, resolved: seen.append(resolved) or {"summary": "s"})
    assert step_agent._execute_design(_task()) == {"summary": "s"}
    assert seen == [design_backend.resolve()]


# ---- R2: every call in a tenant round stays tool-less ----


def test_the_reprompt_stays_tool_less(agent, published, no_other_tool):
    agent[0].extend(["I could not write JSON this time.", _page_reply()])
    step_agent._execute_design(_tenant_task())
    assert len(agent[1]) == 2
    for call in agent[1]:
        assert call["no_tools"] is True and call["allowed_tools"] is None
    assert agent[1][1]["session_id"] == "s", "the second call resumes the first"


def test_an_exhausted_round_hands_off_with_no_call(monkeypatch, agent, published, no_other_tool):
    monkeypatch.setattr(handoff, "run_agent", lambda *a, **k: pytest.fail("the handoff must not resume a no-tool run"))
    agent[0].append(AgentExhaustedError("out of turns", partial_text="half a page", session_id="s-1"))
    with pytest.raises(AgentExhaustedError):
        step_agent._execute_design(_tenant_task())
    [call] = agent[1]
    assert call["no_tools"] is True and call["allowed_tools"] is None
    assert "half a page" in (handoff.read_note("HO-9", _task()["step"]["label"]) or "")


def test_a_stale_resume_retries_fresh_with_no_tools(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch, replies=['{"summary": "s"}'], fail_first_resume=True)
    claude_provider._run_subprocess("p", session_id="gone", model="m", no_tools=True)
    first, retry = runs()
    assert "--resume" in first and "--resume" not in retry
    _assert_no_tools(first)
    _assert_no_tools(retry)


def _fake_provider(run, **flags):
    return types.SimpleNamespace(SUPPORTS_RESUME=True, assert_subscription_auth=lambda: None, run=run, **flags)


def test_a_model_fallback_keeps_no_tools(monkeypatch):
    calls = []

    def claude_run(prompt, **kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            raise AgentModelUnavailableError(f"model '{kwargs['model']}' not found")
        return {"result": "ok", "session_id": "s"}

    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(claude_run, ENFORCES_NO_TOOLS=True))
    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(lambda *a, **k: pytest.fail("Muse must not run")))
    reply = agent_runner.run_agent("p", agent="eng", provider="claude", no_tools=True)
    assert reply["provider"] == "claude" and len(calls) == 2 and calls[0]["model"] != calls[1]["model"]
    assert all(call["no_tools"] is True and call["allowed_tools"] is None for call in calls)


# ---- R6: no_tools takes no other tool option ----


@pytest.mark.parametrize(
    "extra",
    [
        {"allowed_tools": "Read"},
        {"disallowed_tools": "Bash"},
        {"add_dirs": ["/tmp/x"]},
        {"plugin_dirs": ["/tmp/p"]},
        {"overlay": {"models": {}}},
    ],
    ids=["allowed", "disallowed", "add-dirs", "plugin-dirs", "overlay"],
)
def test_no_tools_with_any_other_tool_option_is_refused(extra, monkeypatch):
    monkeypatch.setitem(
        agent_runner._PROVIDERS, "claude", _fake_provider(lambda *a, **k: pytest.fail("refused before run"), ENFORCES_NO_TOOLS=True)
    )
    with pytest.raises(AgentError, match="a no-tool run takes no"):
        agent_runner.run_agent("p", agent="eng", provider="claude", no_tools=True, **extra)


def test_the_claude_runner_refuses_a_tool_option_with_no_tools(tmp_path, monkeypatch):
    runs = _fake_cli(tmp_path, monkeypatch)
    with pytest.raises(AgentError, match="a no-tool run takes no"):
        claude_provider._run_subprocess("p", allowed_tools="Read", no_tools=True)
    assert runs() == []


def test_request_note_makes_no_call_for_a_no_tool_run(monkeypatch):
    monkeypatch.setattr(handoff, "run_agent", lambda *a, **k: pytest.fail("no resumed call"))
    monkeypatch.setattr(handoff, "provider_resumes_after_exhaustion", lambda name: True)
    ctx = handoff.HandoffContext(
        item_id="HO-9",
        step="s",
        agent="eng",
        persona=None,
        append_system=None,
        cwd=None,
        deadline=time.monotonic() + 600,
        no_tools=True,
    )
    note = handoff.request_note(AgentExhaustedError("x", partial_text="tail", session_id="s-1"), ctx)
    assert "tail" in note


# ---- fail closed ----


@pytest.mark.parametrize(
    "project",
    ["absent", None, {}, {"isolation": "weird"}, [], {"isolation": "Internal"}, {"isolation": None}, TENANT],
    ids=["missing", "none", "empty", "weird", "list", "wrong-case", "isolation-none", "tenant"],
)
def test_a_project_not_plainly_internal_is_a_tenant_round(project, monkeypatch):
    drawn = []
    monkeypatch.setattr(step_agent, "_design_html", lambda task, resolved, **kw: drawn.append((resolved, kw)) or {})
    monkeypatch.setattr(design_backend, "resolve", lambda *a, **k: pytest.fail("resolve() must not run"))
    step_agent._execute_design(_tenant_task(project))
    assert drawn == [(design_backend.tenant(), {"no_tools": True})]
    assert credentials.is_internal_project(None if project == "absent" else project) is False


def test_only_isolation_internal_is_internal():
    assert credentials.is_internal_project({"isolation": "internal"}) is True
    assert credentials.is_tenant_project({}) is False, "is_tenant_project is unchanged"


# ---- farmd captures and stores a tenant round's page, as the farm user ----


def test_farmd_stores_a_tenant_page_only_for_its_active_design_run(published):
    ok = loopback.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth())
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"design_page": {"round": 1}}
    assert published == [("HO-9", _page(), visual_page.DESIGN_SLOT)]
    assert remote.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth()).status_code == 403
    idle = run_token.mint(TENANT_RUN + 1, farmd._run_token_dir())
    try:
        assert loopback.post(f"/internal/design-pages/{TENANT_RUN + 1}", json={"html": _page()}, headers=_auth(idle)).status_code == 404
    finally:
        run_token.discard(TENANT_RUN + 1, farmd._run_token_dir())
    assert len(published) == 1


@pytest.mark.parametrize("change", ["internal", "not-design"])
def test_farmd_refuses_an_internal_or_non_design_run(change, published, active_tenant_run):
    task = _tenant_task()
    if change == "internal":
        task["project"] = {"id": 1, "name": "Horizon", "isolation": "internal"}
    else:
        task["substep"]["output"] = "spec"
    active_tenant_run.write_text(json.dumps(task))
    res = loopback.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth())
    assert (res.status_code, res.json()) == (404, {"error": "no active tenant design run"})
    assert published == []


def test_farmd_checks_the_tenant_page_again_and_names_a_capture_failure(monkeypatch, agent, published, no_other_tool):
    bad = loopback.post(
        f"/internal/design-pages/{TENANT_RUN}", json={"html": _page('<script src="https://cdn.evil.test/a.js"></script>')}, headers=_auth()
    )
    assert bad.status_code == 422
    assert "external URL (cdn.evil.test)" in bad.json()["error"]
    assert published == []

    def broken(*a, **k):
        raise visual_page.VisualPageError("the capture worker could not start")

    monkeypatch.setattr(visual_page, "publish", broken)
    agent[0].append(_page_reply())
    with pytest.raises(AgentError, match="could not be captured: the capture worker could not start"):
        step_agent._execute_design(_tenant_task())


# ---- HZ-1124: only the run's own token stores its page ----

OTHER_RUN = 11197
FINISHED_RUN = 11198
SENTINEL = "run-token-sentinel-hz1124-77"


def test_on_the_tenant_listener_only_the_runs_own_token_stores_its_page(published):
    other = run_token.mint(OTHER_RUN, farmd._run_token_dir())
    try:
        for client in (tenant_loopback, loopback):
            res = client.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()})
            assert (res.status_code, res.json()) == (401, REQUIRED)
            res = client.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth(other))
            assert (res.status_code, res.json()) == (401, MISMATCH)
        assert published == [], "nothing is stored without the run's own token"
        ok = tenant_loopback.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth())
        assert ok.status_code == 200, ok.text
        assert published == [("HO-9", _page(), visual_page.DESIGN_SLOT)]
    finally:
        run_token.discard(OTHER_RUN, farmd._run_token_dir())


def test_the_loopback_check_stays_first_with_a_valid_token(published):
    for client in (remote, tenant_remote):
        res = client.post(f"/internal/design-pages/{TENANT_RUN}", json={"html": _page()}, headers=_auth())
        assert (res.status_code, res.json()) == (403, {"error": "loopback only"})
    assert published == []


def test_a_finished_runs_token_is_refused(published, monkeypatch):
    claimed = farmd.QUEUE_DIR / "runs" / "active" / f"{FINISHED_RUN}.json"
    claimed.write_text(json.dumps({**_tenant_task(), "run_id": FINISHED_RUN}))
    monkeypatch.setattr(farmd, "_result_spools", lambda run_id: False)
    monkeypatch.setattr(farmd, "_forward_result", lambda body: 200)
    token = run_token.mint(FINISHED_RUN, farmd._run_token_dir())
    try:
        # The run's normal end: its result, delivered.
        done = tenant_loopback.post("/internal/steps/result", json={"run_id": FINISHED_RUN, "ok": True}, headers=_auth(token))
        assert done.status_code == 200, done.text
        assert not (farmd._run_token_dir() / f"{FINISHED_RUN}{run_token.SUFFIX}").exists()
        for run_id in (FINISHED_RUN, TENANT_RUN):
            for client in (tenant_loopback, loopback):
                res = client.post(f"/internal/design-pages/{run_id}", json={"html": _page()}, headers=_auth(token))
                assert (res.status_code, res.json()) == (401, REQUIRED)
        assert published == []
    finally:
        claimed.unlink(missing_ok=True)
        run_token.discard(FINISHED_RUN, farmd._run_token_dir())


def test_a_refused_token_is_never_echoed_or_logged(published, capsys):
    for client, path in ((tenant_loopback, f"/internal/design-pages/{TENANT_RUN}"), (loopback, f"/internal/design-pages/{TENANT_RUN}"), (tenant_loopback, "/internal/steps/checks")):
        res = client.post(path, json={"html": _page(), "run_id": TENANT_RUN}, headers=_auth(SENTINEL))
        assert res.status_code == 401
        assert SENTINEL not in res.text + str(res.headers)
    out = capsys.readouterr()
    assert SENTINEL not in out.out + out.err
    assert published == []


def test_the_spooled_token_reaches_farmd_from_a_real_step_and_nowhere_else(tmp_path, monkeypatch, published, no_other_tool, active_tenant_run, capsys):
    """R1 and R2: farmd mints the token into the spool, tenant-entry hands it
    over on stdin, step_agent.main() pops it and posts it with the page to the
    tenant listener, which stores the page. The sentinel token is found in no
    prompt, agent call, env, log, task file, artifact or result."""
    monkeypatch.setattr(run_token, "secrets", types.SimpleNamespace(token_urlsafe=lambda n: SENTINEL))
    monkeypatch.setattr(step_agent, "_RUN_TOKEN", None)
    monkeypatch.setenv("HZ1124_GITHUB_TOKEN", "gh-token-hz1124")
    monkeypatch.setattr(farmd, "_run_user_home", lambda user: str(tmp_path / "home" / user))
    forwarded = []
    monkeypatch.setattr(farmd, "_result_spools", lambda run_id: False)
    monkeypatch.setattr(farmd, "_forward_result", lambda body: forwarded.append(body) or 200)
    sent = []
    route = lambda url: url.removeprefix(step_agent.FARMD)  # noqa: E731

    def post(url, json, timeout, headers=None):
        sent.append((route(url), headers))
        return tenant_loopback.post(route(url), json=json, headers=headers)

    monkeypatch.setattr(step_agent.httpx, "get", lambda url, timeout, headers=None: tenant_loopback.get(route(url), headers=headers))
    monkeypatch.setattr(step_agent.httpx, "post", post)

    task = _tenant_task({**TENANT, "githubTokenRef": "$HZ1124_GITHUB_TOKEN", "runUser": "hz-p4"})
    spool = farmd._tenant_spool(task)
    payload = json.loads(spool.read_text())
    spool.unlink()
    assert payload["task"][run_token.TASK_KEY] == SENTINEL
    stored = (farmd._run_token_dir() / f"{TENANT_RUN}{run_token.SUFFIX}").read_text()
    assert stored == run_token.digest(SENTINEL) and SENTINEL not in stored

    entry = load_tenant_entry()
    execs = []
    monkeypatch.setenv("SUDO_UID", str(os.getuid() + 1))
    monkeypatch.setattr(entry.os, "execve", lambda path, argv, env: execs.append((argv, env)))
    entry.main(io.StringIO(json.dumps(payload)))
    [(argv, env)] = execs
    task_file = Path(argv[-1])

    calls = []

    def agent(prompt, **kwargs):
        calls.append({"prompt": prompt, "kwargs": repr(kwargs), "environ": repr(dict(os.environ)), "task_file": task_file.read_text()})
        return {"result": _page_reply(), "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    monkeypatch.setattr(step_agent, "run_agent", agent)
    monkeypatch.setattr(sys, "argv", ["step_agent", "--task", str(task_file)])
    assert step_agent.main() == 0

    assert published == [("HO-9", _page(), visual_page.DESIGN_SLOT)], "the run's own token stored the page"
    assert (f"/internal/design-pages/{TENANT_RUN}", {run_token.HEADER: SENTINEL}) in sent
    assert [body["ok"] for body in forwarded] == [True]
    assert not (farmd._run_token_dir() / f"{TENANT_RUN}{run_token.SUFFIX}").exists(), "the delivered result ended the token"
    out = capsys.readouterr()
    channels = {
        "the session env": json.dumps(env),
        "the tenant-entry argv": json.dumps(argv),
        "farmd's claimed task file": active_tenant_run.read_text(),
        "the agent call": json.dumps(calls),
        "the forwarded result (artifacts, summary, issue text)": json.dumps(forwarded),
        "the step and farmd logs": out.out + out.err,
    }
    assert calls, "the agent ran"
    for name, text in channels.items():
        assert SENTINEL not in text, f"the run token reached {name}"
