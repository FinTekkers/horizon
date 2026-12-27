"""The Muse Code provider (HZ-83) — unit tests against a mocked muse._stream,
per docs/providers/muse-code.md (the verified interface spec for this
provider). Muse's exhaustion signal is explicitly marked unverified there;
tests that exercise it say so in their docstring rather than presenting it
as confirmed behaviour.
"""

import json
import subprocess
from pathlib import Path

import pytest

from farm.providers import muse
from farm.providers.base import AgentError, AgentExhaustedError

FIXTURES_DIR = Path(__file__).parent / "fixtures"


def _completed(stdout: str, returncode: int = 0, stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=["muse"], returncode=returncode, stdout=stdout, stderr=stderr)


def _terminal_completed_jsonl(text: str, command_id: str = "cmd-1") -> str:
    return json.dumps(
        {
            "payload_type": "run.terminal.completed",
            "payload": {"terminal": "completed", "text": text, "command_id": command_id},
        }
    )


def test_run_returns_result_from_terminal_completed_event(monkeypatch):
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return _completed(_terminal_completed_jsonl("horizon"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    reply = muse.run("reply with exactly the word: horizon", session_id="fixed-session")

    # HZ-1047: no session log for this session, so usage is unknown.
    assert reply == {
        "result": "horizon",
        "session_id": "fixed-session",
        "command_id": "cmd-1",
        "usage": None,
        "num_turns": None,
    }


def test_run_mints_a_session_id_when_caller_supplies_none(monkeypatch):
    def fake_run(cmd, **kwargs):
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    reply = muse.run("hello")

    assert reply["session_id"]  # caller-supplied ownership model: we mint a UUID
    assert reply["session_id"] != ""


def test_run_passes_headless_safety_flags(monkeypatch):
    """docs/providers/muse-code.md: --approval-mode defaults to on-request
    and blocks forever without --approval-mode never plus
    --user-input-auto-resolve; an untrusted workspace also loses agent
    delegation without --trust-workspace. Missing any of these hangs a real
    farm run, so this asserts the exact argv, not just success."""
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    muse.run("hello", session_id="sess-1", max_turns=12, timeout_s=30)

    cmd = captured["cmd"]
    assert "--approval-mode" in cmd and cmd[cmd.index("--approval-mode") + 1] == "never"
    assert "--user-input-auto-resolve" in cmd
    assert "--trust-workspace" in cmd
    assert "--session-id" in cmd and cmd[cmd.index("--session-id") + 1] == "sess-1"
    assert "--max-model-steps" in cmd and cmd[cmd.index("--max-model-steps") + 1] == "12"
    assert "--json" in cmd


@pytest.mark.parametrize(
    ("model", "expected"),
    [("muse-spark-1.3", "off"), ("muse-spark-1.3-contributor", "on"), (None, "off")],
    ids=["plain-model", "contributor-model", "no-model"],
)
def test_run_contributor_mode_follows_the_chosen_model(monkeypatch, model, expected):
    """HZ-1135: the model id alone decides contributor mode — the flag is
    always passed, so the machine's own Muse setting never decides."""
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    muse.run("hello", session_id="sess-1", model=model)

    cmd = captured["cmd"]
    assert cmd.count("--contributor-mode") == 1
    assert cmd[cmd.index("--contributor-mode") + 1] == expected


def test_run_contributor_mode_leaves_every_other_argument_unchanged(monkeypatch):
    """HZ-1135 metric 2: dropping the --contributor-mode pair leaves exactly
    the argv the farm passed before."""
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    muse.run("hello", session_id="sess-1", max_turns=12, model="muse-spark-1.3")

    cmd = list(captured["cmd"])
    idx = cmd.index("--contributor-mode")
    del cmd[idx : idx + 2]
    prompt_file = cmd[cmd.index("--prompt-file") + 1]
    assert cmd == [
        muse.FARM_MUSE_BIN, "exec", "--json", "--session-id", "sess-1", "--prompt-file", prompt_file,
        "--max-model-steps", "12", "--approval-mode", "never", "--user-input-auto-resolve",
        "--trust-workspace", "--model", "muse-spark-1.3",
    ]  # fmt: skip


def test_run_writes_the_prompt_to_a_file_not_argv(monkeypatch, tmp_path):
    """--prompt-file avoids ARG_MAX on long prompts (docs/providers/muse-code.md)
    — the prompt text itself must never appear as a raw argv element."""
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        idx = cmd.index("--prompt-file")
        captured["prompt_file_contents"] = open(cmd[idx + 1]).read()
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    muse.run("a very particular prompt marker XYZZY", append_system="be terse")

    assert "XYZZY" not in captured["cmd"]
    assert "be terse" in captured["prompt_file_contents"]
    assert "XYZZY" in captured["prompt_file_contents"]


def test_run_never_passes_a_metered_credential_flag(monkeypatch):
    """Regression guard for the HZ-5 guarantee on the muse side: there is no
    code path here that ever wires up Muse's metered-credential flags
    (--api-key-stdin), regardless of what's in the environment — metered
    billing is refused by absence, not a comment."""
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return _completed(_terminal_completed_jsonl("ok"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    monkeypatch.setenv("FARM_ALLOW_METERED_BILLING", "1")
    monkeypatch.setenv("FARM_METERED_SPEND_CAP_USD", "5.00")
    muse.run("hello")

    assert "--api-key-stdin" not in captured["cmd"]
    assert not any("key" in str(part).lower() for part in captured["cmd"])


def test_assert_subscription_auth_does_not_raise():
    """No `muse account status` command exists (unverified per
    docs/providers/muse-code.md — confirmed no `account` subcommand at
    all), so there's nothing for this to check today; it must not block
    ordinary runs."""
    muse.assert_subscription_auth()  # must not raise


def test_run_times_out_raises_agent_exhausted_error(monkeypatch):
    def fake_run(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentExhaustedError, match="timed out"):
        muse.run("hang forever", timeout_s=5)


def test_run_no_terminal_event_and_nonzero_exit_raises_agent_error(monkeypatch):
    def fake_run(cmd, **kwargs):
        return _completed(stdout="", returncode=1, stderr="boom")

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="muse exited 1"):
        muse.run("hello")


def test_run_exhaustion_event_raises_agent_exhausted_error(monkeypatch):
    """ASSUMPTION, explicitly: docs/providers/muse-code.md states the real
    exhaustion signal is unverified ("no exhausting run was observed"). This
    exercises this module's best-guess handling — a payload_type naming
    exhaustion — against a fake event, not a confirmed real one. Needs
    reconfirming against an actual exhausting Muse run; see the doc's "still
    unverified" section."""

    def fake_run(cmd, **kwargs):
        line = json.dumps({"payload_type": "run.terminal.exhausted", "payload": {}})
        return _completed(stdout=line, returncode=0)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentExhaustedError, match="exhaust"):
        muse.run("hello")


def test_the_exhaustion_event_carries_the_session_id_and_its_partial_text(monkeypatch):
    """HZ-158, against the same unverified fake event as the test above,
    unchanged: its payload has no text, so partial_text is None."""

    def fake_run(cmd, **kwargs):
        line = json.dumps({"payload_type": "run.terminal.exhausted", "payload": {}})
        return _completed(stdout=line, returncode=0)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentExhaustedError) as exc_info:
        muse.run("hello", session_id="sid-1")
    assert exc_info.value.session_id == "sid-1"
    assert exc_info.value.partial_text is None


def test_a_timeout_carries_the_minted_session_id_and_the_captured_output(monkeypatch):
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["sid"] = cmd[cmd.index("--session-id") + 1]
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout"), output=b'{"payload_type": "run.output.delta"}')

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentExhaustedError, match="timed out") as exc_info:
        muse.run("hang forever", timeout_s=5)
    assert exc_info.value.session_id == captured["sid"]
    assert exc_info.value.partial_text == '{"payload_type": "run.output.delta"}'


def test_binary_not_found_raises_agent_error(monkeypatch):
    def fake_run(cmd, **kwargs):
        raise FileNotFoundError()

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="muse binary not found"):
        muse.run("hello")


def test_run_no_terminal_event_and_zero_exit_raises_agent_error(monkeypatch):
    """The other half of the 'fails loudly, never an empty artifact'
    requirement: a clean exit (0) with no run.terminal.completed event must
    still raise, not silently return an empty result."""

    def fake_run(cmd, **kwargs):
        return _completed(stdout="", returncode=0)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="no terminal.completed event"):
        muse.run("hello")


# ---- provenance: command_id (HZ-102 success metric) ----


def test_run_returns_command_id_from_terminal_completed_event(monkeypatch):
    def fake_run(cmd, **kwargs):
        return _completed(_terminal_completed_jsonl("ok", command_id="a-real-run-id"))

    monkeypatch.setattr(muse, "_stream", fake_run)
    reply = muse.run("hello")

    assert reply["command_id"] == "a-real-run-id"


@pytest.mark.parametrize("bad_command_id", [None, "", "   "])
def test_run_raises_when_terminal_completed_is_missing_command_id(monkeypatch, bad_command_id):
    """Provenance is a hard requirement, not best-effort: a terminal event
    without a usable command_id must fail loudly rather than silently
    recording a run nobody can trace back to Muse."""

    def fake_run(cmd, **kwargs):
        line = json.dumps(
            {
                "payload_type": "run.terminal.completed",
                "payload": {"terminal": "completed", "text": "ok", "command_id": bad_command_id},
            }
        )
        return _completed(stdout=line)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="command_id"):
        muse.run("hello")


def test_run_raises_when_terminal_completed_has_no_command_id_field_at_all(monkeypatch):
    def fake_run(cmd, **kwargs):
        line = json.dumps({"payload_type": "run.terminal.completed", "payload": {"text": "ok"}})
        return _completed(stdout=line)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="command_id"):
        muse.run("hello")


# ---- recorded fixtures (QA requirement: a real event stream, not an
# inline-built one, proves the terminal-event parse) ----


def test_parses_a_recorded_terminal_completed_fixture(monkeypatch):
    """docs/providers/muse-code.md's own worked example, captured as a full
    JSONL event stream (farm/tests/fixtures/muse_terminal_completed.jsonl) —
    the observed sequence (runtime.command.accepted -> ... ->
    run.terminal.completed), not just the last line."""
    stdout = (FIXTURES_DIR / "muse_terminal_completed.jsonl").read_text()

    def fake_run(cmd, **kwargs):
        return _completed(stdout=stdout)

    monkeypatch.setattr(muse, "_stream", fake_run)
    reply = muse.run("Reply with exactly the word: horizon", session_id="fixed-session")

    assert reply == {
        "result": "horizon",
        "session_id": "fixed-session",
        "command_id": "e93cb8d2-f310-48f0-b698-539a49af55d5",
        "usage": None,
        "num_turns": None,
    }


def test_recorded_fixture_missing_terminal_completed_fails_loudly(monkeypatch):
    """A stream cut off before run.terminal.completed (killed run, truncated
    capture) must raise — never produce an empty or partial artifact."""
    stdout = (FIXTURES_DIR / "muse_missing_terminal.jsonl").read_text()

    def fake_run(cmd, **kwargs):
        return _completed(stdout=stdout)

    monkeypatch.setattr(muse, "_stream", fake_run)
    with pytest.raises(AgentError, match="no terminal.completed event"):
        muse.run("hello")


def test_the_muse_doc_says_muse_ignores_the_tool_allowlist():
    """HZ-369: the owner can put implement and review on Muse, whose CLI has
    no allowlist flag — the doc behind the item page's note must say so."""
    doc = (Path(__file__).resolve().parents[2] / "docs" / "providers" / "muse-code.md").read_text()
    section = doc.split("## Tool allowlist", 1)
    assert len(section) == 2, "docs/providers/muse-code.md has no '## Tool allowlist' section"
    assert "ignores" in section[1].split("\n## ", 1)[0]


# ---- HZ-422: Muse's usage-limit refusal ----
# SH-3 (12 Oct) saw "429 Subscription quota exhausted. Your usage window resets
# at …" with the reset time cut off by the 300-char stderr truncation.


def test_a_429_quota_message_is_a_usage_limit_with_its_full_reset_time(monkeypatch):
    from farm.providers.base import AgentUsageLimitedError

    stderr = "warn: " + "x" * 400 + "\nError: 429 Subscription quota exhausted. Your usage window resets at 2026-10-12T16:00:00+02:00\n"
    assert len(stderr) > 300
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed("", returncode=1, stderr=stderr))

    with pytest.raises(AgentUsageLimitedError) as err:
        muse.run("hello")

    assert err.value.reset_at == "2026-10-12T14:00:00Z"
    assert isinstance(err.value, AgentError)


def test_a_429_quota_message_with_no_parseable_reset_has_none(monkeypatch):
    from farm.providers.base import AgentUsageLimitedError

    stderr = "429 Subscription quota exhausted. Your usage window resets at"
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed("", returncode=1, stderr=stderr))

    with pytest.raises(AgentUsageLimitedError) as err:
        muse.run("hello")

    assert err.value.reset_at is None


def test_any_other_nonzero_exit_is_still_a_plain_agent_error(monkeypatch):
    from farm.providers.base import AgentUsageLimitedError

    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed("", returncode=2, stderr="model unavailable"))

    with pytest.raises(AgentError) as err:
        muse.run("hello")

    assert not isinstance(err.value, AgentUsageLimitedError)
    assert str(err.value) == "muse exited 2: model unavailable"


def test_a_model_not_found_404_is_model_unavailable(monkeypatch):
    from farm.providers.base import AgentModelUnavailableError

    stderr = "run ended with Failed: model `muse-spark-1.3` does not exist or you lack access [request_id=abc]"
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed("", returncode=1, stderr=stderr))

    with pytest.raises(AgentModelUnavailableError):
        muse.run("hello")


def test_a_completed_run_whose_reply_mentions_a_429_quota_is_not_a_usage_limit(monkeypatch):
    stdout = _terminal_completed_jsonl("fixed the 429 quota handling")
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed(stdout, stderr="429 quota exhausted"))

    assert muse.run("hello")["result"] == "fixed the 429 quota handling"


# ---- HZ-1047: usage and turns from Muse's session log ----


@pytest.fixture
def usage_log(tmp_path, monkeypatch):
    from farm.tests.test_muse_usage import install_session_log

    root = tmp_path / "muse-sessions"
    monkeypatch.setenv("FARM_MUSE_SESSIONS_DIR", str(root))
    return install_session_log(root)


def test_run_reads_the_runs_usage_and_turns_from_the_session_log(monkeypatch, usage_log):
    from farm.tests.test_muse_usage import CMD_1_USAGE, SID

    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed(_terminal_completed_jsonl("horizon")))

    reply = muse.run("hello", session_id=SID)

    assert reply == {"result": "horizon", "session_id": SID, "command_id": "cmd-1", "usage": CMD_1_USAGE, "num_turns": 3}


def test_run_output_carries_no_log_text_and_leaves_the_log_untouched(monkeypatch, usage_log):
    from farm.tests.test_muse_usage import SENTINEL, SID

    before = (usage_log.read_bytes(), usage_log.stat().st_mtime_ns)
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed(_terminal_completed_jsonl("horizon")))

    reply = muse.run("hello", session_id=SID)

    assert SENTINEL not in json.dumps(reply)
    strings = [v for v in reply["usage"].values() if isinstance(v, str)]
    assert strings == []
    assert (usage_log.read_bytes(), usage_log.stat().st_mtime_ns) == before


def test_a_reader_that_raises_never_changes_the_runs_result(monkeypatch, usage_log):
    from farm.tests.test_muse_usage import SID

    def broken(*args, **kwargs):
        raise RuntimeError("log reader broke")

    monkeypatch.setattr(muse, "usage_for_run", broken)
    monkeypatch.setattr(muse, "_stream", lambda cmd, **kw: _completed(_terminal_completed_jsonl("horizon")))

    reply = muse.run("hello", session_id=SID)

    assert reply == {"result": "horizon", "session_id": SID, "command_id": "cmd-1", "usage": None, "num_turns": None}


def _exhausted(cmd, **kw):
    return _completed(json.dumps({"payload_type": "run.terminal.exhausted", "payload": {}}))


def _timed_out(cmd, **kw):
    raise subprocess.TimeoutExpired(cmd=cmd, timeout=kw.get("timeout"))


def _limited(cmd, **kw):
    return _completed("", returncode=1, stderr="429 Subscription quota exhausted. Your usage window resets at")


@pytest.mark.parametrize(
    "stream, error",
    [(_timed_out, "AgentExhaustedError"), (_exhausted, "AgentExhaustedError"), (_limited, "AgentUsageLimitedError")],
    ids=["timed-out", "exhausted", "usage-limited"],
)
def test_error_paths_raise_as_before_and_never_read_the_log(monkeypatch, usage_log, stream, error):
    from farm.providers import base
    from farm.tests.test_muse_usage import SID

    calls = []
    monkeypatch.setattr(muse, "usage_for_run", lambda *a, **kw: calls.append(a) or (None, None))
    monkeypatch.setattr(muse, "_stream", stream)

    with pytest.raises(getattr(base, error)):
        muse.run("hello", session_id=SID, timeout_s=5)

    assert calls == []
