"""HZ-1074: run a repo's checks once on a new `main` commit.

Twice in one week main went red by direct push, which skips the pre-merge
check, and every item then failed its checks on the same tests. The server
(server/src/mainHealth.js, through premerge.js runMainCheck) now runs

    python -m farm.main_check <owner/repo> <main-sha> --timeout-s N --json
        [--queue-timeout-s Q]
        [--check-commands <JSON object: the repo's install/test/lint/e2e commands>]
        [--test-env-file <host path of the repo's test-login env file>]

on each new head of a repo's default branch, and holds new implement
dispatches on that repo while the result is red.

The worktree is validate.scratch_worktree()'s (<repo>__validate/<run-id>,
same path guard, run lock and reaping as the Validate project run), at exactly
<main-sha>. Nothing merges, commits or pushes. The checks run with a
throwaway FARM_HOME, as the pre-merge run's do, under the same check-slot
limiter (pre-merge's SlotPolicy: never fails open).

A failing command is rerun once whatever its kind (always_rerun, narrowed to
the failing tests where the runner allows), so a test that fails once and then
passes leaves main green: one flake never holds a whole repo.

stdout is ONE JSON line. "ok": true only when every check ran green.
reason "checks_failed" is the one result that means main is red; it adds
`failing_check` and `failed_tests` (display names). Every other reason — a
timeout, a slot or memory wait that expired, no hub, no commands, a crash —
is a check that could not run, and the server never holds work on it.
"""

import argparse
import contextlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import uuid
from pathlib import Path

from . import check_slots, run_reaper, validate
from .base_check import display_name
from .checks import CheckFailure, run_checks
from .premerge import DEFAULT_QUEUE_TIMEOUT_S, RESERVE_S, slot_policy, stderr_event

CALLER = "main_check"
# How many failing test names ride on the result; the server stores them.
FAILED_TESTS_MAX = 20
# The `command` farm/checks.py names on the CheckFailure it raises when the
# checks touched the live farm (_raise_if_live_farm_touched).
LIVE_FARM_COMMAND = "live farm"

_REPO_RE = re.compile(r"^[\w.-]+/[\w.-]+$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def _run_id(sha: str) -> str:
    """validate._RUN_RE: lowercase, at most 64 characters, unique per run."""
    return f"main-{sha[:12]}-{uuid.uuid4().hex[:8]}"


def failed_test_names(exc: CheckFailure) -> list[str]:
    return list(dict.fromkeys(display_name(row) for row in exc.failed_tests))[:FAILED_TESTS_MAX]


def main_check(
    repo_full: str,
    sha: str,
    *,
    timeout_s: float,
    queue_timeout_s: float = DEFAULT_QUEUE_TIMEOUT_S,
    log=print,
    on_slot_event=None,
    configured=None,
    test_env_file=None,
) -> dict:
    """Never raises for an expected outcome: returns the CLI's result dict."""
    started = time.monotonic()
    queue_deadline = started + max(queue_timeout_s - RESERVE_S, 1)
    out = {"ok": False, "sha": sha}
    if not _REPO_RE.match(repo_full or ""):
        return {**out, "reason": "bad_input", "detail": f"bad repo: {repo_full!r}"}
    if not _SHA_RE.match(sha or ""):
        return {**out, "reason": "bad_input", "detail": "the main commit must be a full 40-character sha"}

    run_id = _run_id(sha)
    checks_home = Path(tempfile.mkdtemp(prefix=f"{validate.CHECKS_HOME_PREFIX}{run_id}-"))
    recorded = {"flakes": [], "test_runs": []}
    try:
        with validate.scratch_worktree(repo_full, run_id, sha, log=log) as ws:
            out["workspace"] = str(ws)
            log(f"main check: running {repo_full}'s checks on {sha[:12]} in {ws}")
            try:
                note = run_checks(
                    ws,
                    log=log,
                    item_id="main",
                    caller=CALLER,
                    child_env={"FARM_HOME": str(checks_home)},
                    on_slot_event=on_slot_event,
                    configured=configured,
                    repo=repo_full,
                    flakes=recorded["flakes"],
                    test_runs=recorded["test_runs"],
                    branch_gate=False,
                    test_env_file=test_env_file,
                    always_rerun=True,
                    slot_policy=slot_policy(timeout_s, queue_deadline - time.monotonic(), on_slot_event),
                )
            except check_slots.SlotWaitExpired as exc:
                return {**out, "reason": "slot_wait_expired", "waited_s": round(exc.waited_s), "detail": str(exc)}
            except CheckFailure as exc:
                if isinstance(exc.__cause__, check_slots.MemoryWaitExpired):
                    return {**out, "reason": "memory_wait_expired", "detail": str(exc)}
                if exc.reason == "timed_out":
                    return {**out, "reason": "timed_out", "failing_check": exc.command, "detail": str(exc)}
                if exc.reason == "none_ran":
                    return {**out, "reason": "no_checks_detected", "detail": str(exc)}
                if exc.command == LIVE_FARM_COMMAND:
                    # farm/checks.py: the live farmd was replaced mid-run — the
                    # host, not main's code.
                    return {**out, "reason": "crash", "detail": exc.tail or str(exc)}
                return {
                    **out,
                    "reason": "checks_failed",
                    "failing_check": exc.command,
                    "failed_tests": failed_test_names(exc),
                    "tail": exc.tail,
                }
            finally:
                out.update({key: value for key, value in recorded.items() if value})
            return {**out, "ok": True, "note": note, "seconds": round(time.monotonic() - started)}
    except validate.ScratchUnavailable as exc:
        return {**out, "reason": exc.reason, "detail": str(exc)}
    except Exception as exc:  # noqa: BLE001 — every surprise is a "crash", never red
        return {**out, "reason": "crash", "detail": f"{type(exc).__name__}: {exc}"}
    finally:
        shutil.rmtree(checks_home, ignore_errors=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m farm.main_check", description=__doc__.splitlines()[0])
    parser.add_argument("repo")
    parser.add_argument("sha")
    parser.add_argument("--timeout-s", type=float, default=1200, help="the checks' budget, from the slot grant")
    parser.add_argument("--queue-timeout-s", type=float, default=DEFAULT_QUEUE_TIMEOUT_S)
    parser.add_argument("--json", action="store_true", help="accepted for clarity; output is always JSON")
    parser.add_argument("--check-commands", default=None, help="JSON {install,test,lint,e2e} configured in Admin")
    parser.add_argument("--test-env-file", default=None, help="host path of the repo's test-login env file")
    args = parser.parse_args(argv)

    configured = None
    if args.check_commands is not None:
        with contextlib.suppress(json.JSONDecodeError):
            configured = json.loads(args.check_commands)
        if not isinstance(configured, dict):
            detail = f"--check-commands is not a JSON object: {args.check_commands[:200]!r}"
            print(json.dumps({"ok": False, "sha": args.sha, "reason": "crash", "detail": detail}), flush=True)
            return 1

    def log(msg):
        print(msg, file=sys.stderr, flush=True)

    # As farm/premerge.py: the server's run id is leased to this process, and
    # os.environ is put back afterwards for an in-process caller.
    given = os.environ.get(run_reaper.RUN_ENV)
    try:
        with run_reaper.run_scope(os.environ, item_id="main", caller=CALLER, adopt=True, prefix="main", log=log):
            try:
                result = main_check(
                    args.repo,
                    args.sha,
                    timeout_s=args.timeout_s,
                    queue_timeout_s=args.queue_timeout_s,
                    log=log,
                    on_slot_event=stderr_event,
                    configured=configured,
                    test_env_file=args.test_env_file,
                )
            except Exception as exc:  # noqa: BLE001 — stdout must stay one JSON line
                result = {"ok": False, "sha": args.sha, "reason": "crash", "detail": f"{type(exc).__name__}: {exc}"}
    finally:
        if given is None:
            os.environ.pop(run_reaper.RUN_ENV, None)
        else:
            os.environ[run_reaper.RUN_ENV] = given
    print(json.dumps(result), flush=True)
    return 0 if result.get("ok") is True else 1


if __name__ == "__main__":
    sys.exit(main())
