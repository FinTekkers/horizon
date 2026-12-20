"""HZ-1058: structured, schema-bound agent replies.

Every Agent-screen and WhatsApp turn hands domain/agentReply.schema.json to
the provider as structured output. The parser and validate_reply are
unchanged, so for the same model output the actions and the WhatsApp text are
today's. A reply Horizon has to retry counts in agent_reply_stats, which
farmd serves on /farm/status.

What the count counts: each reply that took the turn's one retry, and the
retried reply when it broke too. A reply validate_reply accepts with a note
(a 4th action, an unknown type) is not retried, so it is not counted.

fixtures/agent_turns/replies.jsonl holds 50 turns recorded on 2026-12-18 with
claude 2.1.285 through `claude -p --output-format json --json-schema`, the
concierge role and the project fence (--allowedTools Read,Grep,Glob, the
denied tools, --strict-mcp-config, 10 chains of 5 resumed turns) and
MAX_STRUCTURED_OUTPUT_RETRIES=1, on a made-up Demo project. parity.json is
today's parse of those replies (and of five hand-written ones), written by
the unchanged validate_reply before this item changed any farm file.
"""

import json
import re
import stat
import subprocess
import types
from datetime import datetime
from pathlib import Path

import pytest

from farm import agent_reply_stats, agent_runner, config
from farm import concierge_agent as ca
from farm.config import ensure_dirs
from farm.credentials import without_gate_credentials
from farm.providers import claude as claude_provider
from farm.providers.base import AgentExhaustedError, AgentModelUnavailableError
from wa_fakes import FakeTransport, StubHorizon

FIXTURES = Path(__file__).parent / "fixtures" / "agent_turns"
PARITY = json.loads((FIXTURES / "parity.json").read_text())
PARITY_BY_NAME = {entry["name"]: entry for entry in PARITY}
RECORDED = [json.loads(line) for line in (FIXTURES / "replies.jsonl").read_text().splitlines()]
WIRE_SCHEMA = claude_provider.wire_schema(ca.REPLY_SCHEMA)
VALID = json.dumps({"reply": "ok after retry", "actions": []})


@pytest.fixture(autouse=True)
def allowlist(monkeypatch):
    monkeypatch.setattr(config, "FARM_WA_ALLOWED_JIDS", ["15550001111"])


@pytest.fixture
def stats(tmp_path, monkeypatch):
    path = tmp_path / "state" / "agent-replies.json"
    monkeypatch.setattr(agent_reply_stats, "STATS_PATH", path)
    return path


@pytest.fixture
def stub():
    s = StubHorizon(items=[{"id": "HZ-7", "title": "WhatsApp for the farm", "priority": "Medium", "paused": False, "activeRun": None}])
    yield s
    s.close()


def _whatsapp_turn(stub, slug, text="hello HZ-7"):
    ensure_dirs()
    t = FakeTransport()
    state = ca.ConciergeState(slug, t)
    t.seed(text)
    ca.poll_messages_once(t, state, stub.url, farmd_url=stub.url)
    return t


def _replies(monkeypatch, *texts, raise_on=None):
    """ca.run_agent handing out `texts` in order; records each call's kwargs."""
    calls = []

    def fake_run(prompt, **kw):
        calls.append(kw)
        if raise_on is not None and len(calls) == raise_on[0]:
            raise raise_on[1]
        return {"result": texts[min(len(calls), len(texts)) - 1], "session_id": "s1"}

    monkeypatch.setattr(ca, "run_agent", fake_run)
    return calls


def _completed(envelope, code=0):
    return subprocess.CompletedProcess(args=[], returncode=code, stdout=json.dumps(envelope), stderr="")


# ---- metric 1: the provider call carries the reply schema ----


def test_the_subprocess_call_passes_the_reply_schema_next_to_output_format_json(stub, stats, monkeypatch):
    monkeypatch.setattr(ca, "run_agent", agent_runner.run_agent)
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    seen = []

    def fake_subprocess_run(cmd, **kw):
        seen.append((cmd, kw["env"]))
        body = {"reply": "hello", "actions": []}
        return _completed({"type": "result", "result": json.dumps(body), "structured_output": body, "session_id": "s1"})

    monkeypatch.setattr(claude_provider.subprocess, "run", fake_subprocess_run)
    t = _whatsapp_turn(stub, "m1-argv", "hi")

    assert t.sent[0][1] == "hello"
    (cmd, env), = seen
    assert cmd[cmd.index("--output-format") + 1] == "json"
    assert json.loads(cmd[cmd.index("--json-schema") + 1]) == WIRE_SCHEMA
    assert WIRE_SCHEMA["properties"].keys() == ca.REPLY_SCHEMA["properties"].keys()
    assert "$schema" not in WIRE_SCHEMA and "title" not in WIRE_SCHEMA
    # No hidden CLI retry: the turn's one retry is the only one.
    assert env["MAX_STRUCTURED_OUTPUT_RETRIES"] == "1"


def test_the_sdk_options_carry_the_reply_schema_as_output_format(stats, monkeypatch):
    sdk = pytest.importorskip("claude_agent_sdk")
    monkeypatch.setenv("FARM_RUNNER", "sdk")
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    seen = []
    real_options = sdk.ClaudeAgentOptions
    body = {"reply": "hello", "actions": []}

    def recording_options(**kwargs):
        seen.append(kwargs)
        return real_options(**kwargs)

    def fake_query(*, prompt, options=None, **kwargs):
        async def gen():
            yield _sdk_result(sdk, json.dumps(body), structured=body)

        return gen()

    monkeypatch.setattr(sdk, "ClaudeAgentOptions", recording_options)
    monkeypatch.setattr(sdk, "query", fake_query)
    reply = agent_runner.run_agent("hi", agent=ca.CONCIERGE_MODEL_AGENT, json_schema=ca.REPLY_SCHEMA)

    assert seen[0]["output_format"] == {"type": "json_schema", "schema": WIRE_SCHEMA}
    assert seen[0]["env"] == {"MAX_STRUCTURED_OUTPUT_RETRIES": "1"}
    assert json.loads(reply["result"]) == body


def test_a_call_with_no_schema_builds_todays_options_and_argv(monkeypatch):
    seen = []
    monkeypatch.setattr(
        claude_provider.subprocess, "run", lambda cmd, **kw: seen.append((cmd, kw["env"])) or _completed({"result": "x", "session_id": "s"})
    )
    claude_provider._run_subprocess("p")
    cmd, env = seen[0]
    assert "--json-schema" not in cmd
    assert env == without_gate_credentials()


def test_the_retry_call_also_carries_the_schema(stub, stats, monkeypatch):
    calls = _replies(monkeypatch, "plain prose, no json", VALID)
    t = _whatsapp_turn(stub, "m1-retry")
    assert t.sent[0][1] == "ok after retry"
    assert [kw.get("json_schema") for kw in calls] == [ca.REPLY_SCHEMA, ca.REPLY_SCHEMA]


def test_the_model_unavailable_fallback_call_keeps_the_schema(monkeypatch):
    calls = []

    def provider(name):
        def run(prompt, **kwargs):
            calls.append((name, kwargs.get("model"), kwargs.get("json_schema")))
            if len(calls) == 1:
                raise AgentModelUnavailableError("model 'claude-sonnet-5' not found")
            return {"result": VALID, "session_id": "s2"}

        return types.SimpleNamespace(SUPPORTS_RESUME=True, ENFORCES_DENY_RULES=True, ACCEPTS_JSON_SCHEMA=True, assert_subscription_auth=lambda: None, run=run)

    for name in ("claude", "muse"):
        monkeypatch.setitem(agent_runner._PROVIDERS, name, provider(name))
    monkeypatch.delenv("FARM_PROVIDER", raising=False)

    reply = agent_runner.run_agent("hi", agent=ca.CONCIERGE_MODEL_AGENT, json_schema=ca.REPLY_SCHEMA)

    assert reply["result"] == VALID
    assert len(calls) >= 2
    assert all(schema is ca.REPLY_SCHEMA for _, _, schema in calls), calls


# ---- guardrail 3: a provider with no schema flag (Muse) runs as before ----


def test_muse_gets_no_json_schema_kwarg_and_the_turn_completes(stub, stats, monkeypatch, recording_providers):
    monkeypatch.setattr(ca, "run_agent", agent_runner.run_agent)
    monkeypatch.setenv("FARM_PROVIDER", "muse")
    recorder = recording_providers(json.dumps({"reply": "from muse", "actions": []}))

    t = _whatsapp_turn(stub, "muse-no-schema")

    assert t.sent[0][1] == "from muse"
    assert [c["provider"] for c in recorder.calls] == ["muse"]
    assert "json_schema" not in recorder.calls[0]


# ---- metric 2: an invalid reply adds exactly one, and farmd shows it ----


def test_fail_then_valid_counts_exactly_one_and_farm_status_shows_it(stub, stats, monkeypatch):
    from fastapi.testclient import TestClient

    from farm import farmd

    assert agent_reply_stats.read() is None
    _replies(monkeypatch, json.dumps({"actions": []}), VALID)

    t = _whatsapp_turn(stub, "m2-bump")

    assert t.sent[0][1] == "ok after retry"
    got = agent_reply_stats.read()
    assert (got["count"], got["invalid"], got["failed"]) == (1, 1, 0)
    assert got["turns"] == {"web": 0, "whatsapp": 1}
    assert datetime.strptime(got["last_at"], "%Y-%m-%dT%H:%M:%SZ")
    assert got["events"] == [
        {"at": got["last_at"], "project": None, "channel": "whatsapp", "why": "reply_missing", "retry_why": None, "outcome": "retry_valid"}
    ]
    status = TestClient(farmd.app).get("/farm/status").json()
    assert status["agent_replies"]["count"] == 1
    assert status["agent_replies"]["invalid"] == 1


def test_a_four_action_reply_is_trimmed_with_no_retry_and_counts_zero(stub, stats, monkeypatch):
    four = PARITY_BY_NAME["four_actions"]["result"]
    calls = _replies(monkeypatch, four)
    ca._ask_model("p", ca.ConciergeState("four", None), None, {}, channel="web")
    assert len(calls) == 1
    got = agent_reply_stats.read()
    assert (got["count"], got["invalid"], got["turns"]["web"]) == (0, 0, 1)


# ---- metric 3: the 50 recorded turns, through the provider's extraction ----


def test_fifty_recorded_turns_replay_through_the_provider_with_at_most_one_retry(stats, monkeypatch, tmp_path):
    assert len(RECORDED) == 50
    monkeypatch.setattr(ca, "run_agent", agent_runner.run_agent)
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    envelope_file = tmp_path / "envelope.json"
    monkeypatch.setenv("FAKE_CLAUDE_ENVELOPE", str(envelope_file))
    retries = 0
    real_parse = ca.parse_agent_reply

    def counting_parse(text, retry, **kw):
        def counted(prompt):
            nonlocal retries
            retries += 1
            return retry(prompt)

        return real_parse(text, counted, **kw)

    monkeypatch.setattr(ca, "parse_agent_reply", counting_parse)
    state = ca.ConciergeState("replay", None)
    for row in RECORDED:
        envelope_file.write_text(json.dumps(row["envelope"]))
        if row["envelope"]["subtype"] != "success":
            # The CLI gave up on the schema: one invalid reply, one retry
            # (which replays the same refusal here), never a crash.
            with pytest.raises(ca.AgentError):
                ca._ask_model("p", state, 1, {}, channel=row["channel"])
            continue
        value, notes, owner_actions = ca._ask_model("p", state, 1, {}, channel=row["channel"])
        expected = PARITY_BY_NAME[f"recorded turn {row['turn']}"]
        assert list(value) == expected["expected"], row["turn"]
        assert notes == expected["parse_notes"]
        assert owner_actions == []

    assert retries <= 1
    got = agent_reply_stats.read()
    assert got["turns"]["web"] + got["turns"]["whatsapp"] == 50
    assert got["events"][0]["why"] == "empty"


def test_the_sdk_result_takes_structured_output_and_falls_back_to_the_text(monkeypatch):
    sdk = pytest.importorskip("claude_agent_sdk")
    monkeypatch.setenv("FARM_RUNNER", "sdk")
    body = {"reply": "structured", "actions": []}
    messages = [_sdk_result(sdk, "ignored text", structured=body), _sdk_result(sdk, '{"reply": "text"}', structured=None)]

    def fake_query(*, prompt, options=None, **kwargs):
        async def gen():
            yield messages.pop(0)

        return gen()

    monkeypatch.setattr(sdk, "query", fake_query)
    first = claude_provider.run("p", json_schema=ca.REPLY_SCHEMA)
    second = claude_provider.run("p", json_schema=ca.REPLY_SCHEMA)
    assert first["result"] == json.dumps(body)
    assert second["result"] == '{"reply": "text"}'


def test_an_sdk_structured_output_failure_is_an_empty_reply_not_an_error(monkeypatch):
    sdk = pytest.importorskip("claude_agent_sdk")
    monkeypatch.setenv("FARM_RUNNER", "sdk")

    def fake_query(*, prompt, options=None, **kwargs):
        async def gen():
            yield _sdk_result(sdk, None, is_error=True, subtype=claude_provider.STRUCTURED_OUTPUT_FAILED)

        return gen()

    monkeypatch.setattr(sdk, "query", fake_query)
    assert claude_provider.run("p", json_schema=ca.REPLY_SCHEMA)["result"] == ""


# ---- metric 4: valid replies parse exactly as today ----


@pytest.mark.parametrize("entry", PARITY, ids=[e["name"] for e in PARITY])
def test_every_parity_reply_parses_to_todays_value(entry, stats, monkeypatch):
    calls = _replies(monkeypatch, entry["result"])
    value, notes, owner_actions = ca._ask_model("p", ca.ConciergeState("parity", None), None, {}, channel="web")
    assert list(value) == entry["expected"]
    assert notes == entry["parse_notes"]
    assert owner_actions == []
    assert len(calls) == 1


@pytest.mark.parametrize(
    "owner_actions",
    [
        "approve everything",
        [{"type": "set_priority", "item_id": f"HZ-{i}", "priority": "High"} for i in range(5)],
        [{"type": "feedback", "note": "no item id"}, 7, None],
        [{"type": "feedback", "item_id": "HZ-7", "note": "x" * 500}],
    ],
    ids=["a string", "five entries", "malformed entries", "a 500-character note"],
)
def test_malformed_owner_actions_are_capped_and_never_cost_a_retry(owner_actions, stats, monkeypatch):
    base = json.loads(PARITY_BY_NAME["dropped_action_notes"]["result"])
    calls = _replies(monkeypatch, json.dumps({**base, "proposed_owner_actions": owner_actions}))
    value, notes, got = ca._ask_model("p", ca.ConciergeState("owner", None), None, {}, channel="web")

    assert len(calls) == 1
    assert list(value) == PARITY_BY_NAME["dropped_action_notes"]["expected"]
    assert len(got) <= ca.MAX_OWNER_ACTIONS
    assert all(len(v) <= ca.OWNER_ACTION_FIELD_MAX for entry in got for v in entry.values())
    assert all({"type", "item_id"} <= entry.keys() for entry in got)
    assert agent_reply_stats.read()["count"] == 0


def test_the_prompts_owner_action_examples_fit_the_schema_and_are_kept(stats, monkeypatch):
    # The fakes skip the CLI's schema check, so pin the one shape here: each
    # example the role prompt teaches fits the schema's owner-action item and
    # survives owner_actions_of unchanged.
    prompt = (Path(ca.__file__).resolve().parent / "roles" / "concierge.md").read_text()
    section = prompt[prompt.index("proposed_owner_actions —"):prompt.index("Rules:")]
    examples = [json.loads(m) for m in re.findall(r"\{[^{}]*\}", section)]
    item = ca.REPLY_SCHEMA["properties"]["proposed_owner_actions"]["items"]

    assert len(examples) == 3
    for example in examples:
        assert set(item["required"]) <= example.keys() <= item["properties"].keys(), example
    base = json.loads(PARITY_BY_NAME["dropped_action_notes"]["result"])
    _replies(monkeypatch, json.dumps({**base, "proposed_owner_actions": examples}))
    _, _, got = ca._ask_model("p", ca.ConciergeState("owner", None), None, {}, channel="web")
    assert got == examples


# ---- guardrail 1: WhatsApp sends today's text ----


@pytest.mark.parametrize("name", ["gate_options_legacy_step_index", "dropped_action_notes", "gate_option_by_key_and_a_malformed_one"])
def test_whatsapp_sends_todays_text_for_the_same_reply(name, stub, stats, monkeypatch):
    entry = PARITY_BY_NAME[name]
    _replies(monkeypatch, entry["result"])
    t = _whatsapp_turn(stub, f"wa-{name}")
    assert t.sent[0][1] == entry["whatsapp_text"]
    assert stub.posts() == entry["horizon_posts"]


def test_an_unwritable_state_dir_still_sends_the_reply(stub, tmp_path, monkeypatch):
    locked = tmp_path / "locked"
    locked.mkdir()
    monkeypatch.setattr(agent_reply_stats, "STATS_PATH", locked / "agent-replies.json")
    locked.chmod(stat.S_IRUSR | stat.S_IXUSR)
    try:
        _replies(monkeypatch, "not json", VALID)
        t = _whatsapp_turn(stub, "unwritable")
    finally:
        locked.chmod(stat.S_IRWXU)
    assert t.sent[0][1] == "ok after retry"
    assert list(locked.iterdir()) == []


# ---- guardrail 2: proposed owner actions are never run ----


def test_an_approve_gate_owner_action_sends_no_request(stub, stats, monkeypatch):
    reply = {
        "reply": "HZ-7 is ready for you.",
        "actions": [],
        "proposed_owner_actions": [{"type": "approve_gate", "item_id": "HZ-7", "gate": "change.accept-code"}],
    }
    _replies(monkeypatch, json.dumps(reply))
    t = _whatsapp_turn(stub, "owner-approve")
    assert t.sent[0][1] == "HZ-7 is ready for you."
    assert stub.posts() == []
    assert all(method == "GET" for method, *_ in stub.requests), stub.requests


# ---- guardrail 4: one retry per turn, and no reply text stored ----


def test_both_replies_failing_makes_two_calls_sends_todays_error_and_counts_two(stub, stats, monkeypatch):
    secret = "SECRET-REPLY-TEXT-7f2"
    calls = _replies(monkeypatch, f"prose {secret}", f"still prose {secret}")
    t = _whatsapp_turn(stub, "both-fail")

    assert len(calls) == 2
    assert t.sent[0][1] == "Sorry — I hit an error handling that message. Nothing was changed; please try again."
    got = agent_reply_stats.read()
    assert (got["count"], got["invalid"], got["failed"]) == (2, 2, 1)
    assert got["events"][0]["outcome"] == "turn_failed"
    assert (got["events"][0]["why"], got["events"][0]["retry_why"]) == ("not_json", "not_json")
    assert secret not in stats.read_text()


def test_an_exhausted_first_call_counts_nothing(stub, stats, monkeypatch):
    _replies(monkeypatch, VALID, raise_on=(1, AgentExhaustedError("out of turns")))
    t = _whatsapp_turn(stub, "exhausted")
    assert "hit an error" in t.sent[0][1]
    assert agent_reply_stats.read() is None


def test_an_exhausted_retry_counts_only_the_first_reply(stub, stats, monkeypatch):
    _replies(monkeypatch, "not json", raise_on=(2, AgentExhaustedError("out of turns")))
    _whatsapp_turn(stub, "exhausted-retry")
    got = agent_reply_stats.read()
    assert (got["count"], got["failed"], got["events"][0]["retry_why"]) == (1, 1, None)


def test_a_scanned_first_reply_with_an_unparseable_retry_answers_and_counts_one(stub, stats, monkeypatch):
    """parse_agent_reply's attempt-3 branch: the first reply parses only by
    the scan, so the retry runs; the retry will not parse, so the scanned
    object wins and nothing raises. One reply took the retry: count 1."""
    calls = _replies(monkeypatch, 'Here: {"reply": "scanned answer", "actions": []} and also {"note": 1}', "no json at all")
    t = _whatsapp_turn(stub, "scanned")

    assert len(calls) == 2
    # Today's parse note says the first object was used; the reply is sent.
    assert t.sent[0][1].startswith("scanned answer\n")
    got = agent_reply_stats.read()
    assert (got["count"], got["failed"], got["events"][0]["outcome"]) == (1, 0, "retry_valid")


def test_a_cli_structured_output_failure_counts_one_and_takes_the_retry(stub, stats, monkeypatch):
    monkeypatch.setattr(ca, "run_agent", agent_runner.run_agent)
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    body = {"reply": "second try in shape", "actions": []}
    answers = [
        _completed({"type": "result", "subtype": claude_provider.STRUCTURED_OUTPUT_FAILED, "is_error": True, "result": None, "session_id": "s1"}, code=1),
        _completed({"type": "result", "subtype": "success", "result": json.dumps(body), "structured_output": body, "session_id": "s1"}),
    ]
    monkeypatch.setattr(claude_provider.subprocess, "run", lambda cmd, **kw: answers.pop(0))

    t = _whatsapp_turn(stub, "cli-failed")

    assert answers == []
    assert t.sent[0][1] == "second try in shape"
    got = agent_reply_stats.read()
    assert (got["count"], got["events"][0]["why"], got["events"][0]["outcome"]) == (1, "empty", "retry_valid")


def test_a_web_turn_counts_under_web_with_its_project_name(stats, monkeypatch):
    _replies(monkeypatch, "nope", VALID)
    ca._ask_model("p", ca.ConciergeState("web", None), 3, {}, channel="web", project="Sample Shop")
    got = agent_reply_stats.read()
    assert got["turns"] == {"web": 1, "whatsapp": 0}
    assert got["events"][0]["project"] == "Sample Shop"


def test_the_schema_lets_a_project_turn_ask_for_its_reads():
    # HZ-1063's reads are actions too: a schema without them would hold the
    # model to a reply that can never read.
    actions = ca.REPLY_SCHEMA["properties"]["actions"]
    assert set(actions["items"]["properties"]["type"]["enum"]) == set(ca.PROJECT_TURN_ACTIONS)
    assert actions["maxItems"] == ca.MAX_ACTIONS + ca.MAX_READS_PER_ROUND
    assert actions["items"]["required"] == ["type"]


def test_each_read_rounds_retry_counts_and_every_call_carries_the_schema(stats, monkeypatch):
    monkeypatch.setattr(ca, "run_reads", lambda *a, **k: "read_attempts HZ-7: {}")
    reading = json.dumps({"reply": "Reading.", "actions": [{"type": "read_attempts", "item_id": "HZ-7"}]})
    calls = _replies(monkeypatch, "nope", reading, "still nope", VALID)

    value, _notes, _ = ca._ask_model("p", ca.ConciergeState("rounds", None), 3, {}, channel="web", reads=True, project="Sample Shop")

    assert value[0] == "ok after retry"
    assert len(calls) == 4
    assert all(kw.get("json_schema") is ca.REPLY_SCHEMA for kw in calls)
    got = agent_reply_stats.read()
    assert (got["count"], got["invalid"], got["failed"], got["turns"]["web"]) == (2, 2, 0, 1)


# ---- the stats file ----


def test_the_window_drops_old_days_and_a_malformed_file_reads_none(stats):
    old = datetime(2026, 12, 1, 9, 0)
    agent_reply_stats.record_turn("web", why="not_json", now=old)
    agent_reply_stats.record_turn("whatsapp", now=datetime(2026, 12, 17, 9, 0))
    got = agent_reply_stats.read(now=datetime(2026, 12, 18, 9, 0))
    assert (got["count"], got["invalid"], got["turns"], got["events"]) == (1, 0, {"web": 0, "whatsapp": 1}, [])
    for bad in ("{", '{"count": -1, "days": {}, "events": []}', '{"count": "1", "days": {}, "events": []}', "[]"):
        stats.write_text(bad)
        assert agent_reply_stats.read() is None, bad


def _sdk_result(sdk, result, *, structured=None, is_error=False, subtype="success"):
    return sdk.ResultMessage(
        subtype=subtype,
        duration_ms=1000,
        duration_api_ms=900,
        is_error=is_error,
        num_turns=2,
        session_id="sdk-session",
        result=result,
        structured_output=structured,
    )
