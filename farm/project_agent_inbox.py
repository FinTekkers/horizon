"""HZ-992: the project agents' turn inbox — turns that do not come from WhatsApp.

Two sources queue a turn for one project's agent session:
  web      the owner's message from the Agent screen. farmd's
           POST /agent/projects/{pid}/messages queues it; the server's
           /api/project-agents routes read its reply back.
  handoff  a change-set piece another project's agent proposed for this
           project. It is stored `held` by the change-set builder; the turn
           only tells this project's session about it, and runs no action.

HZ-1062: the concierge's dispatcher thread drains the inbox on its own short
tick, apart from the WhatsApp poll, through one lane per project
(concierge_agent.ProjectLanes). One file per turn, at
STATE_DIR/project-agent/<pid>/<turnId>.json, so a turn is only ever found
under its own project: status() for a turn id of another project is None.

A turn is claimed before its model call, so a crash never replays one. The
claim is a <turnId>.claim marker created with O_EXCL: of any number of
workers racing for one turn, exactly one wins. A turn with no reply
PENDING_LIMIT_S after it was queued — the concierge is not running, or died
mid-turn — reads as failed, never pending forever.

HZ-1059: a web turn holds at most TEXT_MAX characters, the same limit the
server's route states (server/src/projectAgent.js MESSAGE_TEXT_MAX). Longer
web text is refused, never cut; a handoff turn is not checked.

HZ-1061: a web turn may carry `history`, the thread so far as Horizon stores
it (oldest first, at most HISTORY_MAX turns). It is kept on the turn file for
the concierge's prompt and never returned by status().
"""

import json
import os
import re
import secrets
import time
from pathlib import Path

from .config import STATE_DIR

INBOX_DIR = STATE_DIR / "project-agent"
SOURCES = ("web", "handoff")
PENDING_LIMIT_S = 600
KEEP_PER_PROJECT = 200
TEXT_MAX = 20000
TURN_ID_SHAPE = re.compile(r"^t_[a-z0-9]{6,32}$")
NO_REPLY_ERROR = f"no reply within {PENDING_LIMIT_S}s — the project agent is not running"
HISTORY_MAX = 200
# Each history entry's reply or error is cut to this, so one body cannot
# carry an unbounded prompt; the owner's text is cut to TEXT_MAX.
HISTORY_REPLY_MAX = 8000
HISTORY_STATUSES = ("done", "failed", "pending")


def _dir(project_id: int) -> Path:
    return INBOX_DIR / str(int(project_id))


def _path(project_id: int, turn_id: str) -> Path | None:
    if not isinstance(turn_id, str) or not TURN_ID_SHAPE.fullmatch(turn_id):
        return None
    return _dir(project_id) / f"{turn_id}.json"


def _claim_marker(path: Path) -> Path:
    return path.with_suffix(".claim")


def _read(path: Path | None) -> dict | None:
    if path is None:
        return None
    try:
        turn = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return turn if isinstance(turn, dict) else None


def _write(path: Path, turn: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(turn))
    tmp.replace(path)


def _update(project_id: int, turn_id: str, **fields) -> None:
    path = _path(project_id, turn_id)
    turn = _read(path)
    if turn is None:
        return
    turn.update(fields)
    _write(path, turn)


def _prune(project_id: int) -> None:
    files = sorted(_dir(project_id).glob("t_*.json"), key=lambda p: p.stat().st_mtime)
    for old in files[:-KEEP_PER_PROJECT]:
        old.unlink(missing_ok=True)
        _claim_marker(old).unlink(missing_ok=True)


def clean_history(history) -> list[dict] | None:
    """The thread a web turn carries, in its order, each entry reduced to
    turnId, text, status, reply and error with long text cut; None when it
    is not a list of at most HISTORY_MAX entries, each with string text."""
    if not isinstance(history, list) or len(history) > HISTORY_MAX:
        return None
    cleaned = []
    for entry in history:
        if not isinstance(entry, dict) or not isinstance(entry.get("text"), str):
            return None
        status = entry.get("status") if entry.get("status") in HISTORY_STATUSES else "pending"
        reply, error = entry.get("reply"), entry.get("error")
        cleaned.append(
            {
                "turnId": str(entry.get("turnId") or ""),
                "text": entry["text"][:TEXT_MAX],
                "status": status,
                "reply": reply[:HISTORY_REPLY_MAX] if isinstance(reply, str) else None,
                "error": error[:HISTORY_REPLY_MAX] if isinstance(error, str) else None,
            }
        )
    return cleaned


def enqueue(project_id: int, text: str, source: str, history: list[dict] | None = None) -> str:
    """Queues one turn for the project's session; returns its turn id.
    `history` (web turns only) is the thread so far, as clean_history
    returns it."""
    if source not in SOURCES:
        raise ValueError(f"unknown turn source {source!r}")
    if source == "web" and len(text) > TEXT_MAX:
        raise ValueError(f"a web turn holds at most {TEXT_MAX} characters, not {len(text)}")
    turn_id = f"t_{secrets.token_hex(6)}"
    _dir(project_id).mkdir(parents=True, exist_ok=True)
    turn = {
        "turnId": turn_id,
        "projectId": int(project_id),
        "source": source,
        "text": text,
        "status": "pending",
        "queuedAt": time.time(),
        "reply": None,
        "notes": [],
        "changeSetId": None,
        "error": None,
    }
    if history is not None:
        turn["history"] = history
    _write(_dir(project_id) / f"{turn_id}.json", turn)
    _prune(project_id)
    return turn_id


def _expired(turn: dict) -> bool:
    return time.time() - float(turn.get("queuedAt") or 0) > PENDING_LIMIT_S


def pending() -> list[dict]:
    """Every unclaimed turn still inside its limit, oldest first. A turn with
    a claim marker is skipped before its file is parsed: a crash between the
    marker and the status write never makes it runnable again."""
    turns = []
    for path in INBOX_DIR.glob("*/t_*.json"):
        if _claim_marker(path).exists():
            continue
        turn = _read(path)
        if turn and turn.get("status") == "pending" and not _expired(turn):
            turns.append(turn)
    return sorted(turns, key=lambda t: float(t.get("queuedAt") or 0))


def claim(project_id: int, turn_id: str) -> bool:
    """Persist BEFORE the model call: a claimed turn is never run again.
    Atomic across threads and processes — True for exactly one caller, False
    when another already holds the turn or it is not in this project."""
    path = _path(project_id, turn_id)
    if path is None or not path.exists():
        return False
    try:
        os.close(os.open(_claim_marker(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY))
    except FileExistsError:
        return False
    _update(project_id, turn_id, status="claimed", claimedAt=time.time())
    return True


def finish(project_id: int, turn_id: str, reply: str, notes: list[str], change_set_id: int | None) -> None:
    _update(project_id, turn_id, status="done", reply=reply, notes=list(notes), changeSetId=change_set_id)


def fail(project_id: int, turn_id: str, error: str) -> None:
    _update(project_id, turn_id, status="failed", error=error)


def status(project_id: int, turn_id: str) -> dict | None:
    """The turn as the owner sees it, or None for a turn not in this
    project's inbox. A claimed turn reads as pending; one past its limit
    with no reply reads as failed."""
    turn = _read(_path(project_id, turn_id))
    if turn is None or turn.get("projectId") != int(project_id):
        return None
    state = turn.get("status")
    error = turn.get("error")
    if state in ("pending", "claimed"):
        state, error = ("failed", NO_REPLY_ERROR) if _expired(turn) else ("pending", None)
    return {
        "turnId": turn["turnId"],
        "projectId": turn["projectId"],
        "status": state,
        "reply": turn.get("reply"),
        "notes": turn.get("notes") or [],
        "changeSetId": turn.get("changeSetId"),
        "error": error,
    }
