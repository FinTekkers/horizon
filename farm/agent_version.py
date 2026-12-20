"""HZ-1056: which code each agent process runs, and farmd's request that it stop.

Every deploy restarts farmd, but KillMode=process leaves the agents' tmux
sessions running on the code they loaded: the web project agent
(farm-agent-_shared, HZ-1055) and, with WhatsApp on, the WhatsApp concierge
(farm-concierge-_shared). So each records what it loaded, and farmd compares
that with the checkout when it boots. Each process has its own key (WEB,
WHATSAPP) and its own two files:

  <key>-version.json  written by the agent: {pid, commit, started_at,
                fingerprint, secret_sha256}. The fingerprint maps every repo
                module the agent has imported to the sha256 it loaded.
                secret_sha256 is the web agent's FARM_AGENT_SECRET, hashed —
                never the value — so a farmd that keeps it can still check it.
  <key>-drain   written by farmd: {pid, requested_at}. The agent with that
                pid finishes its current turn, claims no new one, and exits.
                farmd then launches the agent on the new code.

Both live in STATE_DIR/agent-code. This module owns their formats; the
agents and farmd only call it.
"""

import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

from .config import STATE_DIR

AGENT_DIR = STATE_DIR / "agent-code"
REPO_ROOT = Path(__file__).resolve().parent.parent

# The agent's state as /farm/status reports it, and Farm health reads it.
STATE_CURRENT = "current"
STATE_DRAINING = "draining"
STATE_NOT_RUNNING = "not_running"

# Each agent process's key: the web project agent and the WhatsApp concierge.
WEB = "agent"
WHATSAPP = "concierge"

# The hash of a module first imported after its file changed on disk: the
# agent may have loaded code it never started on, so it never matches.
LATE = ""

_SHA = re.compile(r"^[0-9a-f]{40}$")


def _sha256(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return LATE


def _repo_modules(modules) -> list[Path]:
    paths = []
    for module in list(modules.values()):
        name = getattr(module, "__file__", None)
        if not name or not name.endswith(".py"):
            continue
        path = Path(name).resolve()
        if path.is_relative_to(REPO_ROOT) and "site-packages" not in path.parts:
            paths.append(path)
    return paths


def fingerprint(previous: dict | None = None, started_at: float | None = None, modules=None, files=()) -> dict[str, str]:
    """Each repo module this process has imported -> the sha256 it loaded,
    plus `files`: data the process read at import, such as its role prompt.

    The first call (no `previous`), at start-up, hashes every module. On a
    later call a path already in `previous` keeps its hash: it is never
    re-read, since a deploy may have changed the file since it was loaded.
    A module imported since is hashed only if its file is no newer than
    `started_at`; otherwise it may hold code the agent did not start on,
    and is recorded as LATE."""
    fp = dict(previous or {})
    for path in [*_repo_modules(sys.modules if modules is None else modules), *(Path(f).resolve() for f in files)]:
        key = str(path)
        if key in fp:
            continue
        if previous is None:
            fp[key] = _sha256(path)
            continue
        try:
            fresh = started_at is not None and path.stat().st_mtime <= started_at
        except OSError:
            fresh = False
        fp[key] = _sha256(path) if fresh else LATE
    return fp


def rehash(fp: dict) -> dict[str, str]:
    """The same paths, hashed as they are on disk now ("" if gone)."""
    return {path: _sha256(Path(path)) for path in fp}


def changed(fp: dict) -> list[str]:
    """The paths whose code on disk differs from what the agent loaded."""
    now = rehash(fp)
    return sorted(path for path, sha in fp.items() if sha == LATE or now[path] != sha)


def _write_json(path: Path, data: dict) -> None:
    AGENT_DIR.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data))
    os.replace(tmp, path)


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def version_file(key: str) -> Path:
    return AGENT_DIR / f"{key}-version.json"


def drain_file(key: str) -> Path:
    return AGENT_DIR / f"{key}-drain"


def secret_digest(secret: str) -> str | None:
    """sha256 of an agent's credential, so farmd can check it with no copy
    of the value on disk. None for no credential."""
    return hashlib.sha256(secret.encode()).hexdigest() if secret else None


def write_version(key: str, commit: str | None, fp: dict, started_at: float, secret_sha256: str | None = None) -> None:
    _write_json(
        version_file(key),
        {"pid": os.getpid(), "commit": commit, "started_at": started_at, "fingerprint": fp, "secret_sha256": secret_sha256},
    )


def read_version(key: str) -> dict | None:
    """The agent's record, or None if it is missing or malformed."""
    data = _read_json(version_file(key))
    if data is None or not isinstance(data.get("pid"), int) or not isinstance(data.get("fingerprint"), dict):
        return None
    return data


def request_drain(key: str, pid: int | None) -> None:
    """Asks the agent with this pid to finish its turn and exit. An agent
    from before HZ-1056 (pid None) never reads it; farmd's limit ends it."""
    _write_json(drain_file(key), {"pid": pid, "requested_at": time.time()})


def drain_requested(key: str, pid: int) -> bool:
    """True only when the key's drain file names this pid, so an agent
    launched after a drain never exits on a file left behind."""
    data = _read_json(drain_file(key))
    return data is not None and data.get("pid") == pid


def clear_drain(key: str) -> None:
    drain_file(key).unlink(missing_ok=True)


class Loaded:
    """What one agent process loaded: written to its version record at start,
    and again when refresh() finds a module imported since."""

    def __init__(self, key: str, files=(), secret: str = ""):
        self.key = key
        self.started_at = time.time()
        self.commit = repo_head()
        self.secret_sha256 = secret_digest(secret)
        self.fp = fingerprint(files=files)
        self._write()

    def refresh(self) -> None:
        # A path already recorded is never re-read (fingerprint()).
        seen = fingerprint(self.fp, self.started_at)
        if seen != self.fp:
            self.fp = seen
            self._write()

    def _write(self) -> None:
        write_version(self.key, self.commit, self.fp, self.started_at, self.secret_sha256)


def _read_text(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except OSError:
        return None


def repo_head(root: Path = REPO_ROOT) -> str | None:
    """The checkout's commit, or None when it can not be read. Read from the
    .git files, not `git rev-parse`: farmd calls this at boot, and a farm on
    a non-git (sl) project must run no git at all."""
    git = root / ".git"
    if git.is_file():  # a worktree: ".git" names its own git dir
        line = _read_text(git) or ""
        if not line.startswith("gitdir:"):
            return None
        git = (root / line[len("gitdir:") :].strip()).resolve()
    head = _read_text(git / "HEAD")
    if head is None:
        return None
    if head.startswith("ref:"):
        ref = head[len("ref:") :].strip()
        common = _read_text(git / "commondir")
        common_dir = (git / common).resolve() if common else git
        head = _read_text(git / ref) or _read_text(common_dir / ref)
        if head is None:
            for line in (_read_text(common_dir / "packed-refs") or "").splitlines():
                sha, _, name = line.partition(" ")
                if name == ref:
                    head = sha
                    break
    return head if head and _SHA.fullmatch(head) else None
