"""HZ-1047: a Muse run's tokens and turns, read from the Muse CLI's session
log (farm/providers/muse_usage.py).

The fixture fixtures/muse_session_usage.jsonl copies the record shape and
field names of the numbers-only sample in docs/providers/muse-code.md
("session usage log"). It holds run cmd-0 (99,999 in) and run cmd-1: a main
record (10,000 in, 4,000 cached, 500 out, 3 steps), a child record (2,000 in,
0 cached, 100 out, 2 steps) and an unreported tool record of zeros. Text
lines carry a sentinel that must never leave the log.
"""

import json
import os
import shutil
from pathlib import Path

import pytest

from farm.providers import muse_usage

FIXTURE = Path(__file__).parent / "fixtures" / "muse_session_usage.jsonl"
SID = "0f3c2a1e-6b7d-4c8e-9a10-1047aa000001"
SENTINEL = "SENTINEL-"
CMD_1_USAGE = {
    "input_tokens": 8000,
    "output_tokens": 600,
    "cache_read_tokens": 4000,
    "cache_write_tokens": 0,
    "cost_usd": None,
}


def install_session_log(sessions_dir: Path, session_id: str = SID, lines: list[str] | None = None) -> Path:
    """Puts a session log where Muse writes one: <dir>/YYYY/MM/DD/<sid>/session.jsonl."""
    path = sessions_dir / "2026" / "12" / "18" / session_id / "session.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    if lines is None:
        shutil.copyfile(FIXTURE, path)
    else:
        path.write_text("".join(line + "\n" for line in lines))
    return path


def fixture_lines() -> list[str]:
    return FIXTURE.read_text().splitlines()


def edit_record(lines: list[str], run_id: str, owner_type: str, **quantity) -> list[str]:
    """The fixture lines with one usage record's quantity changed."""
    out = []
    for line in lines:
        event = json.loads(line)
        record = event["payload"].get("event", {}).get("record") if isinstance(event["payload"], dict) else None
        if record and record["owner"]["run_id"] == run_id and record["owner"]["owner_type"] == owner_type and record["quantity"]["reported"]:
            record["quantity"].update(quantity)
            line = json.dumps(event)
        out.append(line)
    return out


@pytest.fixture
def sessions_dir(tmp_path, monkeypatch):
    root = tmp_path / "muse-sessions"
    root.mkdir()
    monkeypatch.setenv("FARM_MUSE_SESSIONS_DIR", str(root))
    return root


def test_a_run_sums_every_owner_and_counts_only_main_run_steps(sessions_dir):
    install_session_log(sessions_dir)

    usage, num_turns = muse_usage.usage_for_run(SID, "cmd-1")

    # input 10,000 + 2,000 less 4,000 cached; output 500 + 100; the child's
    # 2 steps are not turns.
    assert usage == CMD_1_USAGE
    assert num_turns == 3


def test_a_resumed_session_counts_only_this_runs_records(sessions_dir):
    install_session_log(sessions_dir)

    assert muse_usage.usage_for_run(SID, "cmd-0") == (
        {"input_tokens": 99999, "output_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0, "cost_usd": None},
        1,
    )
    assert muse_usage.usage_for_run(SID, "cmd-9") == (None, None)


def test_a_cached_figure_over_input_makes_the_run_unknown(sessions_dir):
    install_session_log(sessions_dir, lines=edit_record(fixture_lines(), "cmd-1", "reminder_child", cached_tokens=2001))

    assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)
    # cmd-0's own records are fine.
    assert muse_usage.usage_for_run(SID, "cmd-0")[0]["input_tokens"] == 99999


@pytest.mark.parametrize(
    "quantity",
    [{"output_tokens": -1}, {"input_tokens": "10000"}, {"main_llm_steps": 1.5}, {"unit": "credits"}, {"cached_tokens": True}],
)
def test_a_malformed_record_is_never_a_partial_sum(sessions_dir, quantity):
    install_session_log(sessions_dir, lines=edit_record(fixture_lines(), "cmd-1", "main_root", **quantity))

    assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)


def test_a_missing_log_is_unknown_and_does_not_raise(sessions_dir):
    assert muse_usage.session_log(SID) is None
    assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)


def test_a_missing_sessions_dir_is_unknown(tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_MUSE_SESSIONS_DIR", str(tmp_path / "nowhere"))

    assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads a mode-000 file")
def test_an_unreadable_log_is_unknown_and_does_not_raise(sessions_dir):
    path = install_session_log(sessions_dir)
    path.chmod(0)
    try:
        assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)
    finally:
        path.chmod(0o600)


def test_a_directory_where_the_log_should_be_is_unknown(sessions_dir):
    (sessions_dir / "2026" / "12" / "18" / SID / "session.jsonl").mkdir(parents=True)

    assert muse_usage.usage_for_run(SID, "cmd-1") == (None, None)


@pytest.mark.parametrize("run_id", ["", "  ", None, 42])
def test_an_empty_or_non_string_run_id_is_unknown(sessions_dir, run_id):
    install_session_log(sessions_dir)

    assert muse_usage.usage_for_run(SID, run_id) == (None, None)


@pytest.mark.parametrize("session_id", ["", None, "../..", "*"])
def test_a_session_id_that_is_not_an_id_never_globs(sessions_dir, session_id):
    install_session_log(sessions_dir)

    assert muse_usage.session_log(session_id) is None
    assert muse_usage.usage_for_run(session_id, "cmd-1") == (None, None)


def test_a_text_line_that_only_mentions_the_record_kind_is_ignored(sessions_dir):
    lines = fixture_lines() + ["free text mentioning goal_usage_attribution"]
    install_session_log(sessions_dir, lines=lines)

    assert muse_usage.usage_for_run(SID, "cmd-1") == (CMD_1_USAGE, 3)


def test_a_cache_write_figure_is_passed_through(sessions_dir):
    install_session_log(sessions_dir, lines=edit_record(fixture_lines(), "cmd-1", "main_root", cache_write_tokens=50))

    assert muse_usage.usage_for_run(SID, "cmd-1")[0]["cache_write_tokens"] == 50


def test_usage_by_run_reads_every_run_and_keeps_only_numbers(sessions_dir):
    path = install_session_log(sessions_dir)

    runs = muse_usage.usage_by_run(path)

    assert set(runs) == {"cmd-0", "cmd-1"}
    assert runs["cmd-1"] == (CMD_1_USAGE, 3)
    assert SENTINEL not in json.dumps(runs)


def test_usage_by_run_of_an_unreadable_path_is_empty(tmp_path):
    assert muse_usage.usage_by_run(tmp_path / "missing.jsonl") == {}
