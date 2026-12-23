"""HZ-257: name the exact commit a passing repo-check run tested.

The implement step commits the agent's work locally, runs its checks on that
commit and pushes it only if they pass (HZ-438). snapshot_tree() records the
tree the checks are about to see — in a throwaway index, so the real index
and working tree are untouched — and passed_sha() names HEAD only when HEAD's
tree is exactly that snapshot. Any difference (a commit made during the
checks, a git error) means no sha is reported, which only means the next
Accept runs its pre-merge checks. A file a check leaves on disk is never
pushed, so it does not stop the sha being named.

HZ-1129: the throwaway index starts as a copy of the real one, so `add -A`
reuses its file stats instead of re-hashing every tracked file (seconds on a
large repo under load). With no usable copy it starts from `read-tree HEAD`.
The real index is only ever read. An ignored file that is staged but not
committed (or committed but `git rm --cached`) can make the copy's tree differ
from HEAD's; that only means no sha is named, never a wrong one.

The two report keys are read by the server's orchestrator.js
(store.js CHECKS_PASSED_SHA_KEY / CHECKS_FINISHED_AT_KEY), which records them
in its check_pass table. Nothing here ever raises: a record is best-effort
and must not fail or slow the check run.
"""

from __future__ import annotations

import re
import shutil
import subprocess  # noqa: F401 -- tests patch check_record.subprocess.run
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

from .vcs import git as vcs_git

CHECKS_PASSED_SHA_KEY = "checks_passed_sha"
CHECKS_FINISHED_AT_KEY = "checks_finished_at"

# A normal snapshot takes well under a second; this bounds the whole snapshot
# so a wedged git can never hold up the check run it precedes.
SNAPSHOT_TIMEOUT_S = 10


def _git(ws: Path, *args: str, env: dict | None = None, timeout: float = SNAPSHOT_TIMEOUT_S) -> str:
    return vcs_git.check_record_git(ws, *args, env=env, timeout=timeout)


def _seed_index(ws: Path, dest: Path, deadline: float) -> bool:
    """Copy the real index to `dest`; False when there is none or it can't be
    read. Only reads the real index (no write, no index.lock). A timeout
    propagates."""
    try:
        out = _git(ws, "rev-parse", "--git-path", "index", timeout=deadline - time.monotonic())
        real = ws / out  # relative to ws, or absolute for a linked worktree
        if not out or not real.is_file():
            return False
        # copy2 keeps the mtime, which git's racy-entry check compares against.
        shutil.copy2(real, dest)
        return True
    except (OSError, RuntimeError):
        return False


def _snapshot(ws: Path, deadline: float) -> str | None:
    tmpdir = None
    try:
        tmpdir = tempfile.mkdtemp(prefix="horizon-check-snapshot-")
        index = Path(tmpdir) / "index"
        env = {"GIT_INDEX_FILE": str(index)}
        seeded = _seed_index(ws, index, deadline)
        if seeded:
            try:
                _git(ws, "add", "-A", env=env, timeout=deadline - time.monotonic())
            except RuntimeError:  # e.g. a corrupt copy: start again from HEAD
                seeded = False
        if not seeded:
            # A path that does not exist yet: git refuses an empty index file.
            index.unlink(missing_ok=True)
            _git(ws, "read-tree", "HEAD", env=env, timeout=deadline - time.monotonic())
            _git(ws, "add", "-A", env=env, timeout=deadline - time.monotonic())
        return _git(ws, "write-tree", env=env, timeout=deadline - time.monotonic()) or None
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)


def snapshot_tree(ws: Path, log=print) -> str | None:
    """The tree id of the working tree as `git add -A` would commit it, or
    None. Built in a temp index seeded from a copy of the real one; the real
    index is never written."""
    try:
        return _snapshot(ws, time.monotonic() + SNAPSHOT_TIMEOUT_S)
    except Exception as exc:  # best-effort — never blocks the checks
        log(f"check_record: no snapshot of the tree before the checks ({exc}) — no check pass will be reported")
        return None


def tested_commit(ws: Path, timeout_s: float, log=print) -> tuple[str | None, str | None]:
    """HZ-327: (HEAD's sha, the snapshot tree) a check run's test results are
    stored against. The tree is what "the same commit" means for test
    history; in the implement step HEAD is the tested commit itself (HZ-438).
    (None, None) on any error, within timeout_s; never raises."""
    deadline = time.monotonic() + timeout_s
    try:
        head = _git(ws, "rev-parse", "HEAD", timeout=deadline - time.monotonic()) or None
        return head, _snapshot(ws, deadline)
    except Exception as exc:
        log(f"check_record: test results stored without their commit ({exc})")
        return None, None


def passed_sha(ws: Path, tree: str | None, log=print) -> str | None:
    """HEAD's sha when HEAD's tree is exactly `tree` (the snapshot taken
    before the checks), else None. Never raises."""
    if not tree:
        return None
    try:
        head_tree = _git(ws, "rev-parse", "HEAD^{tree}")
        if head_tree != tree:
            log("check_record: the committed tree differs from the one the checks ran on — no check pass reported")
            return None
        return _git(ws, "rev-parse", "HEAD") or None
    except Exception as exc:
        log(f"check_record: could not read HEAD ({exc}) — no check pass reported")
        return None


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


# run_checks()'s note when at least one check command actually ran and passed.
# A waived note (HZ-304: "checks waived for <repo>: ...") is a green with
# nothing behind it, so it must never become a record that lets Accept skip
# the pre-merge run.
_RAN_NOTE = re.compile(r"[1-9][0-9]* repo check\(s\) passed")


def checks_ran(check_note: str) -> bool:
    return isinstance(check_note, str) and _RAN_NOTE.fullmatch(check_note) is not None


def report_fields(ws: Path, tree: str | None, check_note: str, finished_at: str, log=print) -> dict:
    """The two report keys, or {} when no check ran or no exact sha can be
    named."""
    if not checks_ran(check_note):
        return {}
    sha = passed_sha(ws, tree, log)
    return {CHECKS_PASSED_SHA_KEY: sha, CHECKS_FINISHED_AT_KEY: finished_at} if sha else {}
