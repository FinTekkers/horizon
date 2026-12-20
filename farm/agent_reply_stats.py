"""HZ-1058: how often the project agent's replies broke the reply schema.

concierge_agent.py records one line per answered turn — its channel, and when
a reply could not be used, why (a fixed code) and whether the one retry fixed
it. farmd reads the totals for /farm/status, and Farm health shows them.

A file rather than a process counter for the reason parser-repairs.json is
one: the concierge and farmd are separate processes. It holds counts, fixed
codes, a project name and times — never any reply text.

Only the concierge process writes it, one turn at a time, so there is no
lock. Like the parser-repair counter it is a measurement: a write that fails
is logged and dropped, and never fails a turn.
"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import STATE_DIR

STATS_PATH = STATE_DIR / "agent-replies.json"
WINDOW_DAYS = 7
KEEP_EVENTS = 5
CHANNELS = ("web", "whatsapp")
# Why a reply could not be used: no structured output came back (the CLI gave
# up on the schema), the text was not plain JSON, or it had no `reply`.
WHYS = ("empty", "not_json", "reply_missing")
OUTCOMES = ("retry_valid", "turn_failed")


def _iso(at: datetime) -> str:
    return at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_count(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _load(target: Path) -> dict | None:
    """The file as written, or None when it is missing, unreadable or not
    this shape. A field a later version adds is kept."""
    try:
        raw = json.loads(target.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or not _is_count(raw.get("count")):
        return None
    if not isinstance(raw.get("days"), dict) or not isinstance(raw.get("events"), list):
        return None
    return raw


def record_turn(
    channel: str,
    *,
    project: str | None = None,
    why: str | None = None,
    retry_why: str | None = None,
    failed: bool = False,
    later_invalid: int = 0,
    path: Path | None = None,
    now: datetime | None = None,
) -> None:
    """Counts one turn that reached the model and got a reply. `why` is set
    when the first reply took the retry; `retry_why` when the retried reply
    broke too; `later_invalid` counts the replies of the turn's later read
    rounds (HZ-1063) that took their own retry. Each one is one invalid reply.
    `failed`: the turn answered with an error. Never raises."""
    target = Path(path) if path is not None else STATS_PATH
    at = now or datetime.now(timezone.utc)
    invalid = int(why is not None) + int(retry_why is not None) + later_invalid
    tmp = target.with_name(target.name + ".tmp")
    try:
        data = _load(target) or {"count": 0, "last_at": None, "days": {}, "events": []}
        day = at.astimezone(timezone.utc).date()
        days = data["days"]
        row = days.get(day.isoformat())
        if not isinstance(row, dict):
            row = days[day.isoformat()] = {}
        for key, add in ((channel, 1), ("invalid", invalid), ("failed", int(failed))):
            row[key] = (row.get(key) if _is_count(row.get(key)) else 0) + add
        oldest = (day - timedelta(days=WINDOW_DAYS)).isoformat()
        for key in [k for k in days if k < oldest]:
            del days[key]
        if invalid:
            data["count"] += invalid
            data["last_at"] = _iso(at)
            event = {
                "at": _iso(at),
                "project": project[:100] if isinstance(project, str) else None,
                "channel": channel,
                "why": why,
                "retry_why": retry_why,
                "outcome": "turn_failed" if failed else "retry_valid",
            }
            data["events"] = [event, *data["events"]][:KEEP_EVENTS]
        data["updated_at"] = _iso(at)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")
        os.replace(tmp, target)
    except Exception as exc:
        print(f"agent reply count not recorded: {type(exc).__name__}", flush=True)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def read(path: Path | None = None, now: datetime | None = None) -> dict | None:
    """The totals for /farm/status: the all-time invalid count, and the turns,
    invalid replies, failed turns and last events of the last WINDOW_DAYS
    days. None when nothing was recorded yet or the file is malformed, so the
    route never fails on it."""
    target = Path(path) if path is not None else STATS_PATH
    data = _load(target)
    if data is None or not isinstance(data.get("updated_at"), str):
        return None
    if data.get("last_at") is not None and not isinstance(data.get("last_at"), str):
        return None
    today = (now or datetime.now(timezone.utc)).astimezone(timezone.utc).date()
    since = (today - timedelta(days=WINDOW_DAYS - 1)).isoformat()
    totals = {"web": 0, "whatsapp": 0, "invalid": 0, "failed": 0}
    for day, row in data["days"].items():
        if not isinstance(day, str) or day < since or not isinstance(row, dict):
            continue
        for key in totals:
            if _is_count(row.get(key)):
                totals[key] += row[key]
    events = [
        {key: e.get(key) for key in ("at", "project", "channel", "why", "retry_why", "outcome")}
        for e in data["events"]
        if isinstance(e, dict) and isinstance(e.get("at"), str) and e["at"][:10] >= since
    ]
    return {
        "count": data["count"],
        "last_at": data.get("last_at"),
        "updated_at": data["updated_at"],
        "window_days": WINDOW_DAYS,
        "turns": {"web": totals["web"], "whatsapp": totals["whatsapp"]},
        "invalid": totals["invalid"],
        "failed": totals["failed"],
        "events": events[:KEEP_EVENTS],
    }
