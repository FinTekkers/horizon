"""HZ-1060: a project's Agent-screen (web) model session, as files.

Web and hand-off turns resume STATE_DIR/concierge-session-_p<id>-web.txt.
WhatsApp keeps its own concierge-session-_p<id>.txt (concierge_agent's
ConciergeState), so a web reset or rollover never touches it, and each
project's files are its own.

Beside the session file, concierge-session-_p<id>-web.usage.json tracks how
big the session's context is, {"contextTokens": int, "estimated": bool,
"at": float}. Once it reaches config.FARM_AGENT_ROLLOVER_AT the next turn
starts a fresh session.

A web turn that carries Horizon's stored thread (HZ-1061) runs fresh and
uses neither file: Horizon sends only the turns since the owner's latest
"New conversation", and fit_history trims the oldest past the same size.

farmd's "New conversation" route and the concierge both use these helpers,
so the file names are defined here only.
"""

import json
import time
from pathlib import Path

from . import config
from .config import STATE_DIR

# A rough chars-per-token ratio, for a provider that reports no usage (Muse).
CHARS_PER_TOKEN = 4


def web_session_path(project_id: int) -> Path:
    return STATE_DIR / f"concierge-session-_p{int(project_id)}-web.txt"


def web_usage_path(project_id: int) -> Path:
    return STATE_DIR / f"concierge-session-_p{int(project_id)}-web.usage.json"


def reset_web_session(project_id: int) -> None:
    """Forgets the project's web session: deletes its two files, nothing else."""
    web_session_path(project_id).unlink(missing_ok=True)
    web_usage_path(project_id).unlink(missing_ok=True)


def context_tokens(project_id: int) -> int:
    """The tracked context size of the project's web session; 0 when unknown."""
    try:
        size = json.loads(web_usage_path(project_id).read_text()).get("contextTokens")
    except (OSError, ValueError, AttributeError):
        return 0
    return size if isinstance(size, int) and not isinstance(size, bool) and size > 0 else 0


def needs_rollover(project_id: int) -> bool:
    return context_tokens(project_id) >= config.FARM_AGENT_ROLLOVER_AT


def request_tokens(usage: dict | None, num_turns) -> int | None:
    """One call's context size from its usage, or None when usage is unknown.

    The provider's usage is the total for the whole call: a call with several
    internal turns sends the prompt again on each, so the summed input
    overstates the context. This divides by num_turns, giving the average
    request's size — a little under the last request's, which is the
    largest — plus the call's output, which the next turn carries."""
    if not isinstance(usage, dict):
        return None
    try:
        sent = int(usage["input_tokens"]) + int(usage["cache_read_tokens"]) + int(usage["cache_write_tokens"])
        output = int(usage["output_tokens"])
    except (KeyError, TypeError, ValueError):
        return None
    turns = num_turns if isinstance(num_turns, int) and not isinstance(num_turns, bool) and num_turns > 1 else 1
    return sent // turns + output


def record_call(project_id: int, usage: dict | None, num_turns, prompt: str, reply: str) -> None:
    """Updates the tracked size after one call in the project's web session.

    With usage, the size is that call's request size. Without (Muse returns
    none), it is estimated: the prompt and reply, at CHARS_PER_TOKEN, added to
    the size so far — a resumed session keeps every earlier turn."""
    size = request_tokens(usage, num_turns)
    estimated = size is None
    if estimated:
        size = context_tokens(project_id) + (len(prompt) + len(reply or "")) // CHARS_PER_TOKEN
    path = web_usage_path(project_id)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"contextTokens": size, "estimated": estimated, "at": time.time()}))
    tmp.replace(path)


def fit_history(history: list[dict]) -> tuple[list[dict], int]:
    """A web turn's stored thread (HZ-1061), its whole context in a fresh
    session, kept under config.FARM_AGENT_ROLLOVER_AT: the newest turns whose
    text, reply and error fit at CHARS_PER_TOKEN. Returns (kept, how many of
    the oldest were left out)."""
    budget = config.FARM_AGENT_ROLLOVER_AT * CHARS_PER_TOKEN
    used, start = 0, len(history)
    while start > 0:
        entry = history[start - 1]
        size = sum(len(entry.get(k) or "") for k in ("text", "reply", "error"))
        if used + size > budget:
            break
        used += size
        start -= 1
    return history[start:], start
