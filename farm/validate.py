"""HZ-248: run a repo's checks on `main` for the 'Validate project' pre-flight.

The server's validation (server/src/projectValidate.js) runs

    python -m farm.validate <owner/repo> <run-id> <main-sha> --timeout-s N
        --forbid PATH [--forbid PATH ...] [--check-commands JSON] [--reap-only]
        [--checks-waiver {no_checks,predates_enforcement}]

which makes a fresh scratch worktree off the repo's farm hub at exactly
<main-sha> and runs farm/checks.py's run_checks() there — under the same
check-slot limiter as every other check run. It reads only: nothing is
committed, pushed or deployed, and no clone URL is written to disk (the
worktree reuses the hub).

The worktree lives at <WORKSPACES_DIR>/<owner>__<repo>__validate/<run-id>.
Every run gets its own run-id, so a run never reuses another's directory.
assert_validate_path() refuses any path under a deployed checkout, the
running checkout, ~/.horizon, or a --forbid root (the server passes every
deploy target's checkout), and every create and every removal checks it
first. The worktree and the run's throwaway FARM_HOME are reaped when the
run ends, whatever the outcome; a run the server had to kill is reaped by a
second `--reap-only` call, and a later run sweeps any leftover whose run
lock nobody holds.

HZ-590: the same root also holds the implement step's base-branch runs
(farm/base_check.py, run ids `base-<item>-<hex>`), made through
scratch_worktree() like this module's own. The leftover sweep reaps both
kinds, and only ever a run whose lock nobody holds.

stdout is ONE JSON line: {ok, reason, detail, tail, workspace, seconds}.

HZ-1084: the server's daily full run (server/src/fullSuiteRun.js) adds
--full-suite, --no-wait and --log-since SHA. --full-suite runs every check
line even after one fails (run_checks keep_going; never a suite selection)
and adds `failed_suites`; a repo with no checks-map.json is not opted in and
returns reason "no_map" without running. --no-wait takes a check slot only if
one is free now and no run is queued for one, else returns reason
"slot_busy" having run nothing, so the run never delays an item's checks.
--log-since adds `merges`, the first-parent commits SHA..main as
{sha, subject}, newest first.
"""

import argparse
import contextlib
import fcntl
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import check_slots, suite_select, workspaces
from .checks import CHECKS_WAIVERS, CheckFailure, run_checks
from .config import WORKSPACES_DIR
from .premerge import DEPLOYED_ROOTS, RESERVE_S, RUNNING_CHECKOUT, _git, _has_commit, _remove_scratch, _within, stderr_event

# Every deploy target keeps its state (last-good-tag, self-deploy.log) here.
HORIZON_STATE_ROOT = Path.home() / ".horizon"
CHECKS_HOME_PREFIX = "horizon-validate-farm-home-"

_REPO_RE = re.compile(r"^[\w.-]+/[\w.-]+$")
_RUN_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
# HZ-1084: --no-wait's slot ceiling — past at the first failed try, so the
# run never queues (a queued marker would put item checks behind it).
NO_WAIT_CEILING_S = 1e-6
MERGES_MAX = 50


class ValidateRefused(RuntimeError):
    pass


class ScratchUnavailable(RuntimeError):
    """scratch_worktree() could not make the worktree. `reason` is the CLI's
    result reason: no_hub, busy or crash."""

    def __init__(self, reason: str, detail: str):
        super().__init__(detail)
        self.reason = reason


def _validate_root(repo_full: str) -> Path:
    return WORKSPACES_DIR / f"{repo_full.replace('/', '__')}__validate"


def validate_path(repo_full: str, run_id: str) -> Path:
    return _validate_root(repo_full) / run_id


def assert_validate_path(ws: Path, forbidden=()) -> None:
    """Raises ValidateRefused unless `ws` is a <repo>__validate/<run-id>
    directory directly under WORKSPACES_DIR and outside every forbidden root.
    Symlinks are resolved first, so a planted link cannot point elsewhere."""
    resolved = Path(ws).resolve()
    root = WORKSPACES_DIR.resolve()
    for deployed in (*DEPLOYED_ROOTS, HORIZON_STATE_ROOT, *(Path(p) for p in forbidden)):
        for candidate in {deployed, deployed.resolve()}:
            if _within(resolved, candidate) or _within(candidate, resolved):
                raise ValidateRefused(f"refusing to validate inside a protected path ({candidate}): {resolved}")
    if _within(resolved, RUNNING_CHECKOUT) or _within(RUNNING_CHECKOUT, resolved):
        raise ValidateRefused(f"refusing to validate in the running checkout: {resolved}")
    if resolved.parent.parent != root or not resolved.parent.name.endswith("__validate") or not _RUN_RE.match(resolved.name):
        raise ValidateRefused(f"validate workspace must be <repo>__validate/<run-id> under {root}: {resolved}")


@contextlib.contextmanager
def _run_lock(repo_full: str, run_id: str, *, unlink: bool = True):
    """Held for the whole life of a run's worktree. The leftover sweep only
    reaps a directory whose lock it can take, so a live run — another
    project on the same repo, an overlapping re-validate — is never swept.
    Yields False when someone else holds it."""
    root = _validate_root(repo_full)
    root.mkdir(parents=True, exist_ok=True)
    lock_path = root / f".{run_id}.lock"
    with open(lock_path, "w") as fh:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            if unlink:
                lock_path.unlink(missing_ok=True)
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def _remove(repo_full: str, hub: Path, ws: Path, forbidden) -> None:
    """Under hub_lock, premerge's one removal sequence, guarded by this
    module's own path check instead of premerge's."""
    with workspaces.hub_lock(repo_full):
        _remove_scratch(hub, ws, guard=lambda path: assert_validate_path(path, forbidden))


def _reap_checks_homes(run_id: str) -> None:
    for home in Path(tempfile.gettempdir()).glob(f"{CHECKS_HOME_PREFIX}{run_id}-*"):
        shutil.rmtree(home, ignore_errors=True)


def reap_leftovers(repo_full: str, hub: Path, forbidden, log=print) -> list[str]:
    """Removes the worktree of every earlier run nobody holds the lock of
    (a run the server killed outright). Returns the run-ids reaped."""
    root = _validate_root(repo_full)
    if not root.is_dir():
        return []
    reaped = []
    for entry in sorted(root.iterdir()):
        if entry.name.startswith(".") or not _RUN_RE.match(entry.name):
            continue
        with _run_lock(repo_full, entry.name) as held:
            if not held:
                continue
            log(f"scratch worktree: reaping leftover run {entry.name}")
            _remove(repo_full, hub, entry, forbidden)
            _reap_checks_homes(entry.name)
            reaped.append(entry.name)
    return reaped


@contextlib.contextmanager
def scratch_worktree(repo_full: str, run_id: str, sha: str, forbidden=(), *, log=print):
    """A detached worktree of the repo's hub at exactly `sha`, at
    validate_path(repo_full, run_id), for the life of the `with`; removed
    afterwards, whatever the outcome. The run lock is held throughout, so the
    leftover sweep (run first, here) never takes a live run's directory.
    Every create and removal checks assert_validate_path(), with `forbidden`
    on top of the built-in protected roots.

    Raises ValidateRefused for a refused path and ScratchUnavailable when
    there is no hub, the run id is taken, or `sha` is missing after a fetch."""
    ws = validate_path(repo_full, run_id)
    assert_validate_path(ws, forbidden)
    hub = workspaces.hub_path(repo_full)
    if not (hub / ".git").exists():
        raise ScratchUnavailable("no_hub", f"no hub checkout for {repo_full} — start the farm so the repo hub exists")
    with _run_lock(repo_full, run_id) as held:
        if not held:
            raise ScratchUnavailable("busy", f"scratch run {run_id} is already in progress")
        try:
            reap_leftovers(repo_full, hub, forbidden, log=log)
            with workspaces.hub_lock(repo_full):
                if not _has_commit(hub, sha):
                    _git(hub, "fetch", "origin", "--prune")
                    if not _has_commit(hub, sha):
                        _git(hub, "fetch", "origin", sha, check=False)
                if not _has_commit(hub, sha):
                    raise ScratchUnavailable("crash", f"main commit not found after fetch: {sha}")
                ws.parent.mkdir(parents=True, exist_ok=True)
                assert_validate_path(ws, forbidden)
                _git(hub, "worktree", "add", "--detach", str(ws), sha)
            yield ws
        finally:
            _remove(repo_full, hub, ws, forbidden)


def reap_only(repo_full: str, run_id: str, forbidden) -> dict:
    """The server's cleanup after it had to kill a run: the worktree, its
    git worktree entry and the run's FARM_HOME. Never raises."""
    out = {"ok": False, "workspace": None}
    if not _REPO_RE.match(repo_full or "") or not _RUN_RE.match(run_id or ""):
        return {**out, "reason": "bad_input", "detail": f"bad repo or run id: {repo_full!r} {run_id!r}"}
    ws = validate_path(repo_full, run_id)
    out["workspace"] = str(ws)
    try:
        assert_validate_path(ws, forbidden)
        hub = workspaces.hub_path(repo_full)
        with _run_lock(repo_full, run_id) as held:
            if not held:
                return {**out, "reason": "busy", "detail": "the run is still alive"}
            if (hub / ".git").exists():
                _remove(repo_full, hub, ws, forbidden)
            elif ws.exists():
                shutil.rmtree(ws, ignore_errors=True)
            _reap_checks_homes(run_id)
    except Exception as exc:  # noqa: BLE001 — stdout must stay one JSON line
        return {**out, "reason": "crash", "detail": f"{type(exc).__name__}: {exc}"}
    return {**out, "ok": True}


def validate_checks(
    repo_full: str,
    run_id: str,
    main_sha: str,
    *,
    timeout_s: float,
    forbidden=(),
    configured=None,
    log=print,
    on_slot_event=None,
    checks_waiver=None,
    full_suite: bool = False,
    no_wait: bool = False,
    log_since: str | None = None,
) -> dict:
    """Never raises for an expected outcome: returns the CLI's result dict."""
    started = time.monotonic()
    deadline = started + max(timeout_s - RESERVE_S, 1)
    out = {"ok": False, "main_sha": main_sha}

    if not _REPO_RE.match(repo_full or "") or not _RUN_RE.match(run_id or ""):
        return {**out, "reason": "bad_input", "detail": f"bad repo or run id: {repo_full!r} {run_id!r}"}
    if not _SHA_RE.match(main_sha or ""):
        return {**out, "reason": "bad_input", "detail": "main must be a full 40-character commit sha"}
    if log_since is not None and not _SHA_RE.match(log_since):
        return {**out, "reason": "bad_input", "detail": "--log-since must be a full 40-character commit sha"}
    if full_suite:
        out["failed_suites"] = []

    ws = validate_path(repo_full, run_id)
    out["workspace"] = str(ws)
    try:
        assert_validate_path(ws, forbidden)
    except ValidateRefused as exc:
        return {**out, "reason": "bad_workspace", "detail": str(exc)}

    checks_home = Path(tempfile.mkdtemp(prefix=f"{CHECKS_HOME_PREFIX}{run_id}-"))
    try:
        with scratch_worktree(repo_full, run_id, main_sha, forbidden, log=log) as ws:
            log(f"validate: running checks on main {main_sha[:12]} in {ws}")
            if log_since is not None:
                out["merges"] = merges_since(ws, log_since, main_sha)
            if full_suite:
                try:
                    opted_in = suite_select.load_map(ws) is not None
                except suite_select.MapError:
                    opted_in = True
                if not opted_in:
                    return {**out, "reason": "no_map", "detail": f"no {suite_select.MAP_FILE} on main — not opted in"}
            policy = check_slots.SlotPolicy(wait_ceiling_s=NO_WAIT_CEILING_S, fail_open=False) if no_wait else None
            try:
                note = run_checks(
                    ws,
                    log=log,
                    deadline=deadline,
                    item_id=run_id,
                    caller="validate",
                    child_env={"FARM_HOME": str(checks_home)},
                    on_slot_event=on_slot_event,
                    configured=configured,
                    checks_waiver=checks_waiver,
                    # HZ-406: this is main itself, so there is no branch copy
                    # to gate on — and the detached worktree may lack origin/main.
                    branch_gate=False,
                    keep_going=full_suite,
                    slot_policy=policy,
                )
            except check_slots.SlotWaitExpired as exc:
                return {**out, "reason": "slot_busy", "detail": str(exc)}
            except CheckFailure as exc:
                if no_wait and isinstance(exc.__cause__, check_slots.MemoryWaitExpired):
                    return {**out, "reason": "slot_busy", "detail": str(exc)}
                if full_suite:
                    out["failed_suites"] = exc.failed_suites
                if exc.reason == "timed_out":
                    return {**out, "reason": "timed_out", "failing_check": exc.command, "detail": str(exc)}
                if exc.reason == "none_ran":
                    return {**out, "reason": "no_checks_detected", "detail": str(exc)}
                return {**out, "reason": "checks_failed", "failing_check": exc.command, "detail": f"{exc.command} failed", "tail": exc.tail}
            return {**out, "ok": True, "detail": note, "seconds": round(time.monotonic() - started)}
    except ScratchUnavailable as exc:
        if exc.reason == "busy":
            return {**out, "reason": "busy", "detail": "this validation run is already in progress"}
        return {**out, "reason": exc.reason, "detail": str(exc)}
    except subprocess.TimeoutExpired as exc:
        return {**out, "reason": "timed_out", "detail": f"git timed out: {exc.cmd}"}
    except Exception as exc:  # noqa: BLE001 — every surprise is a fail-closed "crash"
        return {**out, "reason": "crash", "detail": f"{type(exc).__name__}: {exc}"}
    finally:
        shutil.rmtree(checks_home, ignore_errors=True)


def merges_since(ws: Path, since: str, main_sha: str) -> list[dict] | None:
    """HZ-1084: the first-parent commits since..main_sha, newest first, as
    {sha, subject}; None when git can't say (e.g. `since` is not an ancestor
    the hub has)."""
    proc = _git(ws, "log", "--first-parent", f"-{MERGES_MAX}", "--format=%H%x09%s", f"{since}..{main_sha}", check=False)
    if proc.returncode != 0:
        return None
    merges = []
    for line in proc.stdout.splitlines():
        sha, _, subject = line.partition("\t")
        if sha:
            merges.append({"sha": sha, "subject": subject[:200]})
    return merges


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m farm.validate", description=__doc__.splitlines()[0])
    parser.add_argument("repo")
    parser.add_argument("run_id")
    parser.add_argument("main_sha", nargs="?", default="")
    parser.add_argument("--timeout-s", type=float, default=1500)
    parser.add_argument("--forbid", action="append", default=[], help="a root the run must stay outside of")
    parser.add_argument("--check-commands", default=None, help="JSON {install,test,lint,e2e} configured in Admin")
    parser.add_argument("--reap-only", action="store_true", help="only remove this run's leftovers")
    parser.add_argument(
        "--checks-waiver", choices=CHECKS_WAIVERS, default=None, help="HZ-304: the repo is marked 'no checks' in Admin"
    )
    parser.add_argument("--full-suite", action="store_true", help="HZ-1084: every line, keep going after a failure")
    parser.add_argument("--no-wait", action="store_true", help="HZ-1084: run only if a check slot is free now")
    parser.add_argument("--log-since", default=None, help="HZ-1084: list the merges since this main sha")
    args = parser.parse_args(argv)

    if args.reap_only:
        result = reap_only(args.repo, args.run_id, args.forbid)
        print(json.dumps(result), flush=True)
        return 0 if result.get("ok") is True else 1

    configured = None
    if args.check_commands is not None:
        # Fail closed, as premerge does: never run as "no commands".
        with contextlib.suppress(json.JSONDecodeError):
            configured = json.loads(args.check_commands)
        if not isinstance(configured, dict):
            detail = f"--check-commands is not a JSON object: {args.check_commands[:200]!r}"
            print(json.dumps({"ok": False, "reason": "crash", "detail": detail}), flush=True)
            return 1

    def log(msg):
        print(msg, file=sys.stderr, flush=True)

    try:
        result = validate_checks(
            args.repo,
            args.run_id,
            args.main_sha,
            timeout_s=args.timeout_s,
            forbidden=args.forbid,
            configured=configured,
            log=log,
            on_slot_event=stderr_event,
            checks_waiver=args.checks_waiver,
            full_suite=args.full_suite,
            no_wait=args.no_wait,
            log_since=args.log_since,
        )
    except Exception as exc:  # noqa: BLE001 — stdout must stay one JSON line
        result = {"ok": False, "reason": "crash", "detail": f"{type(exc).__name__}: {exc}"}
    print(json.dumps(result), flush=True)
    return 0 if result.get("ok") is True else 1


if __name__ == "__main__":
    sys.exit(main())
