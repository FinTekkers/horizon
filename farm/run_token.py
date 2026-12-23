"""HZ-1124: a tenant run's own secret for farmd's tenant listener.

farmd mints one per tenant launch (farmd._tenant_spool) and hands it to the
run user only inside the spool's task, on stdin. The step (or job runner)
pops it before anything else runs, keeps it in memory and sends it as
X-Horizon-Run-Token on every call to farmd. It is never in an env, a prompt,
a log line or an artifact.

farmd keeps only its SHA-256, at queue/runs/active/<run_id>.run-token, mode
0600, so a restarted farmd still knows a run that survived the restart. The
suffix matches none of farmd's `*.json` task globs. The file goes when the
run ends (discard); a token whose file is gone is refused."""

import contextlib
import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
from pathlib import Path

from .config import QUEUE_DIR

HEADER = "X-Horizon-Run-Token"
SUFFIX = ".run-token"
# The key a tenant spool's task carries the token under.
TASK_KEY = "run_token"
# tenant-entry's RUN_ID_RE: a run id names one file in the dir, never a path.
_RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _dir(active: Path | None) -> Path:
    """farmd's runs/active dir; farmd passes its own (tests move QUEUE_DIR)."""
    return QUEUE_DIR / "runs" / "active" if active is None else active


def _path(run_id, active: Path | None) -> Path | None:
    return _dir(active) / f"{run_id}{SUFFIX}" if _RUN_ID.match(str(run_id)) else None


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def mint(run_id, active: Path | None = None) -> str:
    """A fresh token for `run_id`; only its hash is written."""
    token = secrets.token_urlsafe(32)
    path = _path(run_id, active)
    if path is None:
        raise ValueError("run id cannot name a run token file")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f"{run_id}.", suffix=f"{SUFFIX}.tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(digest(token))
        os.replace(tmp_name, path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise
    return token


def _stored(path: Path | None) -> str | None:
    if path is None:
        return None
    try:
        return path.read_text().strip()
    except OSError:
        return None


def verify(run_id, token, active: Path | None = None) -> bool:
    """True only for `run_id`'s own live token."""
    if not isinstance(token, str) or not token:
        return False
    stored = _stored(_path(run_id, active))
    return stored is not None and hmac.compare_digest(stored, digest(token))


def owner(token, active: Path | None = None) -> str | None:
    """The live run `token` belongs to, or None."""
    if not isinstance(token, str) or not token:
        return None
    wanted = digest(token)
    for path in _dir(active).glob(f"*{SUFFIX}"):
        stored = _stored(path)
        if stored is not None and hmac.compare_digest(stored, wanted):
            return path.name[: -len(SUFFIX)]
    return None


def discard(run_id, active: Path | None = None) -> None:
    path = _path(run_id, active)
    if path is not None:
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)


def run_ids(active: Path | None = None) -> list[str]:
    """Every run with a live token."""
    return [path.name[: -len(SUFFIX)] for path in _dir(active).glob(f"*{SUFFIX}")]


def take(task: dict, task_path: Path) -> str | None:
    """The run's side: pops the token out of `task` and rewrites its task
    file without it (atomic, 0600), before anything else in the run reads
    the file. None for a task with no token (an internal run's)."""
    if TASK_KEY not in task:
        return None
    token = task.pop(TASK_KEY)
    fd, tmp_name = tempfile.mkstemp(dir=str(task_path.parent), prefix=f"{task_path.stem}.", suffix=".json.tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(task))
        os.replace(tmp_name, task_path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise
    return token if isinstance(token, str) and token else None


def headers(token: str | None) -> dict:
    """httpx/urllib keyword arguments carrying `token`; none without one, so
    an internal run's calls are exactly as before."""
    return {"headers": {HEADER: token}} if token else {}
