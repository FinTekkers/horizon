"""HZ-992: the project agents' turn inbox — turns that do not come from WhatsApp.

Two sources queue a turn for one project's agent session:
  web      the owner's message from the Agent screen. farmd's
           POST /agent/projects/{pid}/messages queues it; the server's
           /api/project-agents routes read its reply back.
  handoff  a change-set piece another project's agent proposed for this
           project. It is stored `held` by the change-set builder; the turn
           only tells this project's session about it, and runs no action.

The web project agent (farm/project_agent.py, HZ-1055) drains the inbox.
HZ-1062: its dispatcher thread reads it every concierge_agent.DISPATCH_TICK_S
into one lane per project (concierge_agent.ProjectLanes). One file per turn,
at STATE_DIR/project-agent/<pid>/<turnId>.json, so a turn is only ever found
under its own project: status() for a turn id of another project is None.

A turn is claimed before its model call, so a crash never replays one. The
claim is a <turnId>.claim marker created with O_EXCL: of any number of
workers racing for one turn, exactly one wins. A turn with no reply
PENDING_LIMIT_S after it was queued — the agent is not running, or died
mid-turn — reads as failed, never pending forever.

HZ-1057: a failed turn stores a stable cause code in `errorCode`, one of
CAUSES, and the fixed sentence CAUSE_TEXT gives that code in `error`. fail()
takes only a code, so no exception text, token or stack trace is ever
stored. Turns written before HZ-1057 have no `errorCode`; they read as None.

HZ-1059: a web turn holds at most TEXT_MAX characters, the same limit the
server's route states (server/src/projectAgent.js MESSAGE_TEXT_MAX). Longer
web text is refused, never cut; a handoff turn is not checked.

HZ-1061: a web turn may carry `history`, the thread so far as Horizon stores
it (oldest first, at most HISTORY_MAX turns). It is kept on the turn file for
the agent's prompt and never returned by status().

HZ-1055: a done turn also carries `proposals`, the actions the agent offers
the owner (concierge_agent.build_proposals). They are data: only the owner's
click on the Agent screen acts on one, through the item's own owner route.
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
        "proposals": [],
        "error": None,
        "errorCode": None,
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


def claim(project_id: int, turn_id: str, agent: dict | None = None) -> bool:
    """Persist BEFORE the model call: a claimed turn is never run again.
    Atomic across threads and processes — True for exactly one caller, False
    when another already holds the turn or it is not in this project.
    HZ-1056: `agent` ({pid, commit}) records which agent process ran it."""
    path = _path(project_id, turn_id)
    if path is None or not path.exists():
        return False
    try:
        os.close(os.open(_claim_marker(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY))
    except FileExistsError:
        return False
    fields = {"claimedBy": agent} if agent is not None else {}
    _update(project_id, turn_id, status="claimed", claimedAt=time.time(), **fields)
    return True


def claimed() -> list[dict]:
    """HZ-1056: every turn an agent claimed and has not finished, so farmd
    can fail the ones a forced relaunch cut off."""
    turns = []
    for path in INBOX_DIR.glob("*/t_*.json"):
        turn = _read(path)
        if turn and turn.get("status") == "claimed":
            turns.append(turn)
    return turns


def finish(
    project_id: int,
    turn_id: str,
    reply: str,
    notes: list[str],
    change_set_id: int | None,
    rolled_over_at: float | None = None,
    proposals: list[dict] | None = None,
) -> None:
    """rolled_over_at (HZ-1060): when the turn's session was rolled over to a
    fresh one before it ran, else None. proposals (HZ-1055): the actions the
    agent offers the owner. A late answer to a turn expire_stale already
    failed wins (HZ-1057): done, no cause."""
    _update(
        project_id,
        turn_id,
        status="done",
        reply=reply,
        notes=list(notes),
        changeSetId=change_set_id,
        rolledOverAt=rolled_over_at,
        proposals=list(proposals or []),
        error=None,
        errorCode=None,
    )


def fail(project_id: int, turn_id: str, code: str, text: str | None = None) -> None:
    """Stores the turn as failed with one of CAUSES and its fixed text. A
    caller may pass its own fixed sentence as `text` (farmd's deploy drain),
    never exception text."""
    if code not in CAUSE_TEXT:
        raise ValueError(f"unknown turn cause {code!r}")
    _update(project_id, turn_id, status="failed", errorCode=code, error=CAUSE_TEXT[code] if text is None else text)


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
        "proposals": turn.get("proposals") or [],
        "error": error,
        "errorCode": code,
        "rolledOverAt": turn.get("rolledOverAt"),
    }


# ---- HZ-1060: "New conversation" ----
#
# The owner's reset is recorded as STATE_DIR/project-agent/<pid>/reset.json.
# pending() and _prune() read t_*.json only, so it is never taken for a turn.


def _reset_path(project_id: int) -> Path:
    return _dir(project_id) / "reset.json"


def record_reset(project_id: int) -> float:
    """Records that the owner started a new conversation; returns when."""
    _dir(project_id).mkdir(parents=True, exist_ok=True)
    reset_at = time.time()
    _write(_reset_path(project_id), {"projectId": int(project_id), "resetAt": reset_at})
    return reset_at


def last_reset_at(project_id: int) -> float:
    """When the owner last started a new conversation; 0.0 if never."""
    record = _read(_reset_path(project_id))
    value = record.get("resetAt") if record else None
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def recent_done(project_id: int, since: float, limit: int = 3) -> list[dict]:
    """The last `limit` answered web turns queued after `since`, oldest first."""
    turns = []
    for path in _dir(project_id).glob("t_*.json"):
        turn = _read(path)
        if turn and turn.get("source") == "web" and turn.get("status") == "done" and float(turn.get("queuedAt") or 0) > since:
            turns.append(turn)
    turns.sort(key=lambda t: float(t.get("queuedAt") or 0))
    return turns[-limit:] if limit > 0 else []
