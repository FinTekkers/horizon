"""HZ-992: the project agents' turn inbox — turns that do not come from WhatsApp.

Two sources queue a turn for one project's agent session:
  web      the owner's message from the Agent screen. farmd's
           POST /agent/projects/{pid}/messages queues it; the server's
           /api/project-agents routes read its reply back.
  handoff  a change-set piece another project's agent proposed for this
           project. It is stored `held` by the change-set builder; the turn
           only tells this project's session about it, and runs no action.

The concierge process drains the inbox on every poll tick
(config.FARM_WA_POLL_S), after the WhatsApp messages. One file per turn, at
STATE_DIR/project-agent/<pid>/<turnId>.json, so a turn is only ever found
under its own project: status() for a turn id of another project is None.

A turn is claimed before any action runs, so a crash never replays one. A
turn with no reply PENDING_LIMIT_S after it was queued — the concierge is
not running, or died mid-turn — reads as failed, never pending forever.

HZ-1057: a failed turn stores a stable cause code in `errorCode`, one of
CAUSES, and the fixed sentence CAUSE_TEXT gives that code in `error`. fail()
takes only a code, so no exception text, token or stack trace is ever
stored. Turns written before HZ-1057 have no `errorCode`; they read as None.
"""

import json
import re
import secrets
import time
from pathlib import Path

from .config import STATE_DIR

INBOX_DIR = STATE_DIR / "project-agent"
SOURCES = ("web", "handoff")
PENDING_LIMIT_S = 600
KEEP_PER_PROJECT = 200
TEXT_MAX = 2000
TURN_ID_SHAPE = re.compile(r"^t_[a-z0-9]{6,32}$")

# HZ-1057: why a turn failed. The server's Farm health allowlist
# (server/src/farmHealth.js AGENT_TURN_CAUSES) and the Agent screen's messages
# (ui/src/domain/agentTurnCauses.js) hold the same codes;
# server/test/agent-turn-causes-parity.test.mjs keeps the three in step.
AGENT_NOT_RUNNING = "agent_not_running"
SNAPSHOT_TIMEOUT = "snapshot_timeout"
MODEL_ERROR = "model_error"
INVALID_REPLY = "invalid_reply"
NO_REPLY = "no_reply"
CAUSES = (AGENT_NOT_RUNNING, SNAPSHOT_TIMEOUT, MODEL_ERROR, INVALID_REPLY, NO_REPLY)
CAUSE_TEXT: dict[str, str] = {
    AGENT_NOT_RUNNING: "the project agent is not running; nothing was changed",
    SNAPSHOT_TIMEOUT: "the project snapshot timed out; nothing was changed",
    MODEL_ERROR: "the model returned an error; nothing was changed",
    INVALID_REPLY: "the agent's answer could not be read; nothing was changed",
    NO_REPLY: f"no reply within {PENDING_LIMIT_S} s; nothing was changed",
}


def _dir(project_id: int) -> Path:
    return INBOX_DIR / str(int(project_id))


def _path(project_id: int, turn_id: str) -> Path | None:
    if not isinstance(turn_id, str) or not TURN_ID_SHAPE.fullmatch(turn_id):
        return None
    return _dir(project_id) / f"{turn_id}.json"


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


def enqueue(project_id: int, text: str, source: str) -> str:
    """Queues one turn for the project's session; returns its turn id."""
    if source not in SOURCES:
        raise ValueError(f"unknown turn source {source!r}")
    turn_id = f"t_{secrets.token_hex(6)}"
    _dir(project_id).mkdir(parents=True, exist_ok=True)
    turn = {
        "turnId": turn_id,
        "projectId": int(project_id),
        "source": source,
        "text": text[:TEXT_MAX] if source == "web" else text,
        "status": "pending",
        "queuedAt": time.time(),
        "reply": None,
        "notes": [],
        "changeSetId": None,
        "error": None,
        "errorCode": None,
    }
    _write(_dir(project_id) / f"{turn_id}.json", turn)
    _prune(project_id)
    return turn_id


def _expired(turn: dict) -> bool:
    return time.time() - float(turn.get("queuedAt") or 0) > PENDING_LIMIT_S


def pending() -> list[dict]:
    """Every unclaimed turn still inside its limit, oldest first."""
    turns = []
    for path in INBOX_DIR.glob("*/t_*.json"):
        turn = _read(path)
        if turn and turn.get("status") == "pending" and not _expired(turn):
            turns.append(turn)
    return sorted(turns, key=lambda t: float(t.get("queuedAt") or 0))


def claim(project_id: int, turn_id: str) -> None:
    """Persist BEFORE any action runs: a claimed turn is never run again."""
    _update(project_id, turn_id, status="claimed", claimedAt=time.time())


def finish(project_id: int, turn_id: str, reply: str, notes: list[str], change_set_id: int | None) -> None:
    # A late answer to a turn expire_stale already failed wins: done, no cause.
    _update(project_id, turn_id, status="done", reply=reply, notes=list(notes), changeSetId=change_set_id, error=None, errorCode=None)


def fail(project_id: int, turn_id: str, code: str) -> None:
    """Stores the turn as failed with one of CAUSES and its fixed text."""
    if code not in CAUSE_TEXT:
        raise ValueError(f"unknown turn cause {code!r}")
    _update(project_id, turn_id, status="failed", errorCode=code, error=CAUSE_TEXT[code])


def expire_stale() -> int:
    """Stores every pending or claimed turn past its limit as failed /
    no_reply, so the cause is on file and not only derived on read. Returns
    how many. finish() still overwrites one that answers late: done wins."""
    expired = 0
    for path in INBOX_DIR.glob("*/t_*.json"):
        turn = _read(path)
        if turn and turn.get("status") in ("pending", "claimed") and _expired(turn):
            turn.update(status="failed", errorCode=NO_REPLY, error=CAUSE_TEXT[NO_REPLY])
            _write(path, turn)
            expired += 1
    return expired


def cause_counts() -> dict[str, int]:
    """Stored failed turns by cause code, across every project. Every code
    is present; a file that will not parse, or has no or an unknown code,
    is skipped."""
    counts = dict.fromkeys(CAUSES, 0)
    for path in INBOX_DIR.glob("*/t_*.json"):
        turn = _read(path)
        if turn and turn.get("status") == "failed" and turn.get("errorCode") in counts:
            counts[turn["errorCode"]] += 1
    return counts


def status(project_id: int, turn_id: str) -> dict | None:
    """The turn as the owner sees it, or None for a turn not in this
    project's inbox. A claimed turn reads as pending; one past its limit
    with no reply reads as failed."""
    turn = _read(_path(project_id, turn_id))
    if turn is None or turn.get("projectId") != int(project_id):
        return None
    state = turn.get("status")
    error, code = turn.get("error"), turn.get("errorCode")
    if state in ("pending", "claimed"):
        # Not yet swept (the concierge may be down): derived the same way.
        state, error, code = ("failed", CAUSE_TEXT[NO_REPLY], NO_REPLY) if _expired(turn) else ("pending", None, None)
    return {
        "turnId": turn["turnId"],
        "projectId": turn["projectId"],
        "status": state,
        "reply": turn.get("reply"),
        "notes": turn.get("notes") or [],
        "changeSetId": turn.get("changeSetId"),
        "error": error,
        "errorCode": code,
    }
