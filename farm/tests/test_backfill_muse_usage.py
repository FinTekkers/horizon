"""HZ-1047: the farm half of the Muse usage backfill
(farm/tools/backfill_muse_usage.py) over a temp sessions folder."""

import json

from farm.tests.test_muse_usage import SENTINEL, edit_record, fixture_lines, install_session_log
from farm.tools import backfill_muse_usage

EXPECTED = [
    {"command_id": "cmd-0", "input_tokens": 99999, "output_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0, "num_turns": 1},
    {"command_id": "cmd-1", "input_tokens": 8000, "output_tokens": 600, "cache_read_tokens": 4000, "cache_write_tokens": 0, "num_turns": 3},
    {"command_id": "cmd-7", "input_tokens": 99999, "output_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0, "num_turns": 1},
]


def _sessions(tmp_path):
    root = tmp_path / "muse-sessions"
    good = install_session_log(root)
    # A second session: cmd-7 is fine, its cmd-1 has a cached > input record.
    other = [line.replace('"cmd-0"', '"cmd-7"').replace('"cmd-1"', '"cmd-8"') for line in fixture_lines()]
    bad = install_session_log(root, "1a2b3c4d-0000-4000-8000-1047aa000002", edit_record(other, "cmd-8", "main_root", cached_tokens=10001))
    return root, [good, bad]


def test_writes_one_line_per_known_run_with_no_cost_and_no_text(tmp_path, capsys):
    root, logs = _sessions(tmp_path)
    before = [(p.read_bytes(), p.stat().st_mtime_ns) for p in logs]
    out = tmp_path / "usage.jsonl"

    assert backfill_muse_usage.main(["-o", str(out), "--sessions-dir", str(root)]) == 0

    text = out.read_text()
    lines = [json.loads(line) for line in text.splitlines()]
    assert sorted(lines, key=lambda line: line["command_id"]) == EXPECTED
    assert all("cost_usd" not in line for line in lines)
    assert SENTINEL not in text
    assert json.loads(capsys.readouterr().err) == {"logs": 2, "runs": 3, "skipped": 1}
    # The logs are read-only to the farm.
    assert [(p.read_bytes(), p.stat().st_mtime_ns) for p in logs] == before


def test_reads_the_configured_sessions_folder(tmp_path, monkeypatch, capsys):
    root, _ = _sessions(tmp_path)
    monkeypatch.setenv("FARM_MUSE_SESSIONS_DIR", str(root))
    out = tmp_path / "usage.jsonl"

    backfill_muse_usage.main(["-o", str(out)])

    assert len(out.read_text().splitlines()) == 3


def test_an_empty_sessions_folder_writes_nothing(tmp_path, capsys):
    out = tmp_path / "usage.jsonl"

    backfill_muse_usage.main(["-o", str(out), "--sessions-dir", str(tmp_path / "none")])

    assert out.read_text() == ""
    assert json.loads(capsys.readouterr().err) == {"logs": 0, "runs": 0, "skipped": 0}
