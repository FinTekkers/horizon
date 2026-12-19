"""HZ-1047: a Muse run's token usage and turns, read from the Muse CLI's own
session log.

`muse exec --json` prints no usage on stdout, but Muse writes one usage record
per model call into the session's log (docs/providers/muse-code.md, "session
usage log", is the spec for every field read here). Muse publishes no price,
so cost_usd is always None.

The log also holds prompt and reply text. This module opens it read-only,
decodes only the lines that can hold a usage record, and hands back numbers
only. Nothing here raises: any doubt is unknown usage, (None, None), never a
partial sum.
"""

import json
import re
from pathlib import Path

from .. import config

# The cheap substring test a line must pass before it is decoded.
_USAGE_MARK = "goal_usage_attribution"
# A session id is a UUID; anything else never reaches the glob below.
_SESSION_ID_RE = re.compile(r"[0-9A-Za-z-]{1,64}")
_MAIN_OWNER = "main_root"
_UNKNOWN = (None, None)


class _Malformed(ValueError):
    pass


def session_log(session_id) -> Path | None:
    """The log for one session, or None if there is none. Layout:
    <sessions dir>/<YYYY>/<MM>/<DD>/<session id>/session.jsonl."""
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
        return None
    try:
        for path in config.muse_sessions_dir().glob(f"*/*/*/{session_id}/session.jsonl"):
            if path.is_file():
                return path
    except Exception:  # noqa: BLE001 - a metering read never raises
        return None
    return None


def usage_for_run(session_id, run_id) -> tuple[dict | None, int | None]:
    """(usage, num_turns) for one run of one session. Only records whose run
    id is `run_id` count, so a resumed session's earlier runs never count
    twice. (None, None) when there is no log, no record for the run, or any
    record that could be this run's is malformed. Never raises."""
    if not isinstance(run_id, str) or not run_id.strip():
        return _UNKNOWN
    try:
        path = session_log(session_id)
        if path is None:
            return _UNKNOWN
        return _tally(path).get(run_id, _UNKNOWN)
    except Exception:  # noqa: BLE001 - a metering read never raises
        return _UNKNOWN


def usage_by_run(path: Path) -> dict[str, tuple[dict | None, int | None]]:
    """Every run in one log, for the backfill: {run_id: (usage, num_turns)}.
    A run with a malformed record maps to (None, None). An unreadable log
    gives {}. The file is read once. Never raises."""
    try:
        return _tally(path)
    except Exception:  # noqa: BLE001
        return {}


def _tally(path: Path) -> dict[str, tuple[dict | None, int | None]]:
    """Sums each run's records. A malformed record whose run id can't be read
    could be any run's, so it makes every run in the log unknown."""
    sums: dict[str, dict] = {}
    bad: set[str] = set()
    unattributed = False
    for run_id, call in _records(path):
        if call is None:
            if run_id is None:
                unattributed = True
            else:
                bad.add(run_id)
            continue
        total = sums.setdefault(run_id, {"input": 0, "cached": 0, "cache_write": 0, "output": 0, "steps": None})
        total["input"] += call["input"]
        total["cached"] += call["cached"]
        total["cache_write"] += call["cache_write"]
        total["output"] += call["output"]
        if call["main"]:
            # num_turns: the main run's model steps only — what
            # --max-model-steps caps. A child's calls count as tokens only.
            total["steps"] = (total["steps"] or 0) + call["steps"]
    runs: dict[str, tuple[dict | None, int | None]] = {}
    for run_id in sums.keys() | bad:
        total = sums.get(run_id)
        if unattributed or run_id in bad or total is None:
            runs[run_id] = _UNKNOWN
            continue
        usage = {
            "input_tokens": total["input"] - total["cached"],
            "output_tokens": total["output"],
            "cache_read_tokens": total["cached"],
            "cache_write_tokens": total["cache_write"],
            "cost_usd": None,
        }
        runs[run_id] = (usage, total["steps"])
    return runs


def _records(path: Path):
    """(run_id, call) for each usage record in the log, line by line. call is
    None when the record is malformed; run_id is None when even that can't be
    read. Lines that aren't usage records are never kept."""
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if _USAGE_MARK not in line:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                # A text line that only mentions the word is not a record;
                # a usage record cut mid-line can't be told apart, so only a
                # line that starts like an event counts as malformed.
                if line.lstrip().startswith('{"') and '"payload_type"' in line:
                    yield None, None
                continue
            record = _usage_record(event)
            if record is None:
                continue
            owner = record.get("owner")
            run_id = owner.get("run_id") if isinstance(owner, dict) else None
            if not isinstance(run_id, str) or not run_id:
                yield None, None
                continue
            try:
                yield run_id, _call(record, owner)
            except _Malformed:
                yield run_id, None


def _usage_record(event) -> dict | None:
    """The usage record an event carries, or None if it isn't one."""
    if not isinstance(event, dict) or event.get("payload_type") != "runtime.session":
        return None
    payload = event.get("payload")
    inner = payload.get("event") if isinstance(payload, dict) else None
    if not isinstance(inner, dict) or inner.get("kind") != _USAGE_MARK:
        return None
    record = inner.get("record")
    return record if isinstance(record, dict) else {}


def _count(quantity: dict, key: str, default=None) -> int:
    value = quantity.get(key, default)
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise _Malformed(key)
    return value


def _call(record: dict, owner: dict) -> dict:
    quantity = record.get("quantity")
    if not isinstance(quantity, dict) or quantity.get("unit") != "tokens":
        raise _Malformed("quantity")
    call = {
        "input": _count(quantity, "input_tokens"),
        "cached": _count(quantity, "cached_tokens"),
        "cache_write": _count(quantity, "cache_write_tokens", 0),
        "output": _count(quantity, "output_tokens"),
        "steps": _count(quantity, "main_llm_steps"),
        "main": owner.get("owner_type") == _MAIN_OWNER,
    }
    if call["cached"] > call["input"]:
        raise _Malformed("cached_tokens")
    return call
