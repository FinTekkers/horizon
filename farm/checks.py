"""Deterministic guardrail enforcement: the *script* runs the target repo's
own tests/linters after the Eng agent edits and before anything is committed
or pushed — agent claims of "all checks green" don't count.

Detection is intentionally simple and root-level:
  - FARM_CHECK_CMD (env) overrides everything, run via `sh -c`
  - package.json with a real test script  -> npm install (if needed) + npm test
  - package.json with a lint script       -> npm run lint
  - package.json with a test:e2e script   -> npm run test:e2e, IF a Playwright
    Chromium build is already downloaded on this host; otherwise skipped with
    a warning at detection time (a host without Chromium can't run it, and
    installing a browser mid-guardrail is too slow/networked to do silently)
  - pytest.ini / [tool.pytest] in pyproject.toml / tests/test_*.py -> pytest
HZ-304: that detection only builds Admin's suggested commands now
(default_check_slots). run_checks() runs FARM_CHECK_CMD or the commands saved
in Admin, nothing else: a repo with neither fails with "no check commands
configured for <repo>", unless the server sent a checks waiver (CHECKS_WAIVERS).
A check *runner* that isn't installed on the farm host is skipped with a
warning; a run where nothing ran, or a check that runs and fails, raises
CheckFailure and fails the step.

HZ-144 added two things around that, both because this is the one genuinely
CPU-bound part of a step: a cross-process cap on how many check suites run at
once (farm/check_slots.py), and a JSONL record per run (farm/check_metrics.py)
so the cap can be measured. It also gave the subprocess an explicit `env=` —
see _check_env() for the failure that made that necessary.

HZ-327 adds the flake rerun and per-test results: a command that exits
non-zero is rerun once, at once, on the same tree (see _should_rerun()); a
pass on rerun is a flake, recorded and not a failure. Every command gets
HORIZON_TEST_REPORT_DIR, and the JUnit XML written there becomes one row per
test (a command with no report is one row). Recording never changes a
check's result.

HZ-589 narrows the rerun: when every failing test in the JUnit failed on an
assertion, the failure would repeat, so it is not rerun (see _rerun_verdict()).

HZ-948 keeps a timed-out command's results: its group gets SIGTERM a short
grace before the limit (_term_grace()), then SIGKILL, and the XML and
streamed `*.jsonl` rows written by then are stored, plus one failing
`running when stopped: <test>` row for the test it cut off. The check still
fails as timed out.
"""

import contextlib
import functools
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path

from . import (
    check_metrics,
    check_record,
    check_slots,
    config,
    credentials,
    dep_cache,
    live_farm,
    login_env,
    run_reaper,
    screenshot_runner,
    screenshots_config,
    suite_select,
)
from .pause import PauseRequested
from .vcs import git as vcs_git
from .workspaces import default_branch

# HZ-183: how much of a failing command's output a CheckFailure carries. Lines,
# not characters: the failing test names sit at the END of a test run's output
# (pytest's "FAILED ..." summary, node --test's "not ok ..."), and the old
# 400-character cut routinely kept half a stack trace and none of the names.
CHECK_TAIL_LINES = 40


class CheckFailure(RuntimeError):
    """str(exc) is the human-readable message every existing caller logs.

    HZ-183 adds the parts separately so the pre-merge gate can name them:
    `command` (the check that failed, as shown), `tail` (the last
    CHECK_TAIL_LINES of its redacted output) and `reason` — "failed",
    "timed_out", or "none_ran" (nothing was detected or every runner was
    missing).

    `digest` is the redacted failure_digest() of the failing command's
    output — empty when there is no output to digest (a timeout, nothing
    detected). step_agent checkpoints it into the WIP commit body (HZ-184).

    `headline` (HZ-366) is the redacted one-line failure_headline() that
    starts the message — empty when none could be parsed.

    HZ-590, for farm/base_check.py, which re-runs the failing tests on the
    default branch: `failed_tests` is the failing command's raw JUnit rows
    with status "fail" (suite, file, classname, test), from its rerun when
    one ran; `argv` is that command as run, unredacted and in-process only —
    never part of the message, digest or result; `slot` is its Admin slot
    (None for FARM_CHECK_CMD). `argv` and `slot` are set even when
    `failed_tests` is empty: HZ-752's whole-slot base run relies on that.
    Empty for every other failure.

    `failed_suites` (HZ-1084) names every suite that failed in a
    keep_going run (validate.py --full-suite); empty otherwise."""

    def __init__(
        self,
        message: str,
        digest: str = "",
        *,
        command: str | None = None,
        tail: str = "",
        reason: str = "failed",
        headline: str = "",
        failed_tests: list[dict] = (),
        argv: list[str] | None = None,
        slot: str | None = None,
    ):
        super().__init__(message)
        self.digest = digest
        self.headline = headline
        self.command = command
        self.tail = tail
        self.reason = reason
        self.failed_tests = list(failed_tests)
        self.argv = list(argv) if argv is not None else None
        self.slot = slot
        self.failed_suites: list[str] = []


def output_tail(text: str) -> str:
    """The last CHECK_TAIL_LINES lines of `text`, cut on a line boundary and
    marked when anything was dropped (HZ-114: no silent truncation)."""
    lines = text.strip().splitlines()
    if len(lines) <= CHECK_TAIL_LINES:
        return "\n".join(lines)
    kept = lines[-CHECK_TAIL_LINES:]
    return f"[earlier output trimmed — last {CHECK_TAIL_LINES} lines]\n" + "\n".join(kept)


# Bound at import: tests swap `checks.subprocess` for stubs without DEVNULL.
_DEVNULL = subprocess.DEVNULL

# HZ-948: how long a timed-out check's group has between SIGTERM and SIGKILL.
# Taken out of the limit, never added to it; 0 restores the immediate kill.
TERM_GRACE_ENV = "FARM_CHECK_TERM_GRACE_S"
TERM_GRACE_S = 5.0
TERM_GRACE_SHARE = 0.1


def _term_grace(timeout_s: float) -> float:
    """The SIGTERM grace for a `timeout_s` limit: FARM_CHECK_TERM_GRACE_S (a
    bad value is TERM_GRACE_S), at most TERM_GRACE_SHARE of the limit."""
    try:
        grace = float(os.environ.get(TERM_GRACE_ENV, TERM_GRACE_S))
    except ValueError:
        grace = TERM_GRACE_S
    if grace != grace:  # NaN
        grace = TERM_GRACE_S
    return max(0.0, min(grace, timeout_s * TERM_GRACE_SHARE))


def _run_bounded(cmd: list[str], ws: Path, timeout_s: float, env: dict[str, str]) -> subprocess.CompletedProcess:
    """subprocess.run(timeout=...) kills only the direct child: `npm test`'s
    node and vite grandchildren outlive the timeout and keep running (CPU,
    ports, a half-built tree) after the check has already been reported. Run
    each check in its own session and kill the whole group, so a timed-out
    check is actually stopped. Raises TimeoutExpired / FileNotFoundError
    exactly like subprocess.run.

    stdin is /dev/null, never the caller's: inside a step the caller's stdin is
    the agent's tmux pty, and a test runner that sees a TTY assumes a human is
    watching. FinTekkers/ui-service's `npm test` is plain `vitest`, which then
    starts watch mode and never exits, so US-191's check hung until the 600 s
    timeout (2026-10-02).

    HZ-569: a timeout also reaps the run's tagged processes — the serve,
    worker, browsers and Playwright webServers that left the group with a
    session of their own. That reaps the whole run, not just this command:
    a run's commands execute one at a time, so nothing else of it is
    running. Only a run this process leased is reaped here; a nested run's
    inherited tag belongs to the outer run. The reap never changes what is
    raised.

    HZ-948: the group gets SIGTERM _term_grace() seconds before the limit,
    then SIGKILL at it — the total wait is still timeout_s."""
    proc = subprocess.Popen(
        cmd,
        cwd=str(ws),
        stdin=_DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        env=env,
    )
    grace = _term_grace(timeout_s)
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s - grace)
    except subprocess.TimeoutExpired:
        if grace > 0:
            # HZ-948: a short SIGTERM first, so a runner can write its last
            # report lines. Still draining the pipes, still bounded.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGTERM)
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.communicate(timeout=grace)
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        run_id = (env or {}).get(run_reaper.RUN_ENV)
        if run_reaper.owns(run_id):
            try:
                run_reaper.reap_run(run_id)
            except Exception as exc:  # noqa: BLE001 — cleanup never changes the outcome
                print(f"checks: could not reap run {run_id} after the timeout ({type(exc).__name__})", file=sys.stderr)
        # wait(), not communicate(): a descendant that escaped the group could
        # still hold the pipes open, and draining them would hang again.
        proc.wait()
        proc.stdout.close()
        proc.stderr.close()
        raise
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


# ---- failure digest + redaction (HZ-184) ----
# The failure text is stored on the server (step_run.output), pushed to GitHub
# in a checkpoint commit body and shown to the next attempt's agent. A raw
# head or tail of the output is the wrong shape for that: 900 lines of
# passing tests bury the one `not ok`. The digest keeps the lines that say
# what failed, the counts, and the last few lines for context.

# Must leave room for the headline line and the "(<cmd>)" line above it
# under the server's /fail route limit (step_agent.ERROR_MAX_CHARS).
DIGEST_MAX_CHARS = 1800
DIGEST_TAIL_LINES = 40
DIGEST_LINE_MAX_CHARS = 300
_FAIL_LINE = re.compile(r"^\s*not ok\b|FAILED|^\s*✖")
_SUMMARY_LINE = re.compile(
    r"\b\d+ (passed|failed|failing|passing|errors?|skipped)\b"
    r"|^\s*#\s*(tests|suites|pass|fail|cancelled|skipped|todo)\s+\d+"
    r"|^\s*ℹ\s*(tests|suites|pass|fail|cancelled|skipped|todo)\s+\d+"
    r"|^\s*Tests:"
)
_NONZERO_FAILURE = re.compile(r"\b0*[1-9]\d* (failed|failing|errors?)\b|^\s*[#ℹ]\s*(fail|cancelled)\s+0*[1-9]")

# Token shapes that are secrets wherever they appear. A denylist: it can
# miss an unusual shape, which is why redaction runs over everything that
# leaves run_checks (and every job log line), not just the digest.
_TOKEN_SHAPES = re.compile(
    r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_\-]{10,}|AKIA[0-9A-Z]{16}"
)
REDACTED = "[redacted]"
# HZ-378: the shortest value redaction masks. redact() masks every value it
# is given — the job path passes a dict that holds secrets only, so every
# env-file value is a secret there, whatever its name (DATABASE_URL
# included). Values under 4 chars are left alone: masking them would redact
# ordinary words ("a", "to") out of every log line.
REDACT_MIN_LEN = 4
# The checks path instead passes a whole environment (run_checks' secrets is
# os.environ plus the check env), where most values are not secrets at all —
# handing them to redact() unfiltered would redact the check command itself
# (it is the value of FARM_CHECK_CMD) out of every failure. secret_values()
# is the pre-HZ-378 rule for that path: only secret-NAMED values, of at
# least _CHECKS_SECRET_MIN_LEN chars.
_SECRET_NAME = re.compile(r"TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL", re.IGNORECASE)
_CHECKS_SECRET_MIN_LEN = 8
# `NAME=value` for a secret-looking NAME, even one this process's env lacks
# (the farm never holds $GITHUB_WEBHOOK_SECRET, so redact() can't know it).
SECRET_ASSIGNMENT = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)=(\S+)", re.IGNORECASE
)


def secret_values(env) -> dict:
    """The entries of `env` whose names mark them as secrets — what callers
    that hold a whole environment pass to redact(). HZ-1126: plus every
    tenant secret, whatever its name (tenant_secret_values)."""
    return {
        **{
            k: v
            for k, v in env.items()
            if isinstance(v, str)
            and len(v) >= _CHECKS_SECRET_MIN_LEN
            and _SECRET_NAME.search(str(k))
        },
        **tenant_secret_values(env),
    }


def tenant_secret_values(env) -> dict:
    """The tenant project's own secrets in `env`: every name its
    HORIZON_TENANT_SECRET_NAMES lists. Empty outside a tenant session."""
    names = env.get(credentials.TENANT_SECRET_NAMES_VAR) if hasattr(env, "get") else None
    if not isinstance(names, str) or not names:
        return {}
    return {name: env[name] for name in names.split(",") if isinstance(env.get(name), str) and env[name]}


def redact(text: str, env) -> str:
    """Replaces every env value (of at least REDACT_MIN_LEN chars) and every
    known token shape in `text`. Longest values first, so a secret that
    contains another secret is replaced whole. Callers holding a whole
    environment pass secret_values(env), never env itself."""
    values = sorted(
        {v for v in env.values() if v and len(v) >= REDACT_MIN_LEN},
        key=len,
        reverse=True,
    )
    for value in values:
        text = text.replace(value, REDACTED)
    return _TOKEN_SHAPES.sub(REDACTED, text)


def scrub(text: str) -> str:
    """HZ-447: text quoted from a log or a repo, before it is stored: this
    process's secret-named env values, the known token shapes, and every
    secret-named `NAME=value`."""
    return SECRET_ASSIGNMENT.sub(rf"\1={REDACTED}", redact(text, secret_values(os.environ)))


def _zero_failure_summary(line: str) -> bool:
    """A summary-count line that reports no failure: `# fail 0`, `0 failed`,
    or one with no failure term at all (`# pass 4`, `71 passed`)."""
    return bool(_SUMMARY_LINE.search(line)) and not _FAIL_LINE.search(line) and not _NONZERO_FAILURE.search(line)


def failure_digest(output: str, max_chars: int = DIGEST_MAX_CHARS) -> str:
    """Every failure line, then every summary-count line, then the last
    DIGEST_TAIL_LINES lines (newest first), each line kept once. Over
    max_chars, the lower-priority lines are the ones dropped, and a marker
    says how many.

    Kept lines print in their original order, except (HZ-366) that summaries
    reporting 0 failures go last: a compound command's earlier all-pass runs
    (`# pass 4`, `# fail 0`) must not read as the result."""
    lines = [line.rstrip()[:DIGEST_LINE_MAX_CHARS] for line in output.splitlines()]
    failures = [i for i, line in enumerate(lines) if _FAIL_LINE.search(line)]
    summaries = [i for i, line in enumerate(lines) if _SUMMARY_LINE.search(line)]
    tail = [i for i in range(len(lines) - 1, max(-1, len(lines) - 1 - DIGEST_TAIL_LINES), -1) if lines[i].strip()]
    kept: set[int] = set()
    wanted: set[int] = set()
    used = 0
    budget = max_chars - 40  # room for the omitted-lines marker
    for i in failures + summaries + tail:
        if i in wanted:
            continue
        wanted.add(i)
        if used + len(lines[i]) + 1 <= budget:
            kept.add(i)
            used += len(lines[i]) + 1
    digest = "\n".join(lines[i] for i in sorted(kept, key=lambda i: (_zero_failure_summary(lines[i]), i)))
    omitted = len(wanted) - len(kept)
    if omitted:
        digest += f"\n… {omitted} more lines omitted"
    return digest


# ---- failure headline (HZ-366) ----
# The step's event, the pause banner and the Autopilot ping show only the
# start of a failed check's message, so its first line says what failed:
# `<label>: N failed, M passed: file:line "title", :line "title"`.
# HZ-373: when nothing parses, `<label> failed (exit N)` instead, so every
# failed check has one. server/src/checkHeadline.js reads that line back by
# CHECK_HEADLINE_PREFIX, the same text as HEADLINE_PREFIX — keep the two in step.
HEADLINE_PREFIX = "repo checks failed: "
# failFarmRun keeps 200 characters of the error; HEADLINE_PREFIX takes 20.
HEADLINE_MAX_CHARS = 170
HEADLINE_TESTS_MAX = 5
# Titles are cut through these caps before any whole test is dropped.
_HEADLINE_TITLE_CAPS = (None, 60, 40, 24, 12)
# HZ-507: a failed shot's line — its error reason and each name are cut to
# these; step_agent joins summary_notes with SUMMARY_NOTE_SEP.
SCREENSHOT_ERROR_REASON_MAX = 60
SCREENSHOT_FIELD_MAX = 40
SUMMARY_NOTE_SEP = " · "
_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_RUN_TIME = r"(?:\s+\([\d.]+\s*m?s\))?"
# Playwright's list reporter: `  2 failed`, then one `[project] › file:line:col
# › title` line per test; the same location shape heads each failure's detail.
_PW_FAILED = re.compile(r"^\s*(\d+) failed\s*$")
_PW_PASSED = re.compile(r"^\s*(\d+) passed\b")
_PW_LOCATION = re.compile(r"^\s*(?:\d+\)\s+)?(?:\[[^\]]+\]\s+›\s+)?(\S+?):(\d+):\d+\s+›\s+(.+?)[\s─]*$")
_NODE_COUNT = re.compile(r"^\s*[#ℹ]\s*(pass|fail)\s+(\d+)\s*$")
_NODE_NAMES = (
    re.compile(r"^\s*not ok \d+ - (.+?)\s*(?:#.*)?$"),
    re.compile(rf"^\s*✖\s+(?!failing tests:)(.+?){_RUN_TIME}\s*$"),
)
_NODE_RECAP = re.compile(r"^\s*✖\s+failing tests:")
_PYTEST_FAILED = re.compile(r"^FAILED (\S+?)(?:\s+-\s.*)?$")
_PYTEST_SUMMARY = re.compile(r"\b(\d+) failed\b.*\bin [\d.]+s\b")
_PYTEST_PASSED = re.compile(r"\b(\d+) passed\b")
_GRADLE_TEST = re.compile(r"^(\S[^>]*?) > (.+?) FAILED\s*$")
_GRADLE_TASK = re.compile(r"^> Task (\S+) FAILED\s*$")
_GRADLE_COUNT = re.compile(r"\b(\d+) tests? completed, (\d+) failed(?:, (\d+) skipped)?")


def _command_label(shown: str) -> str:
    """The short name the headline starts with: `npm run test:e2e` → e2e,
    `npm test` → test, pytest → pytest, gradlew → gradle, anything else the
    program's name."""
    script = shown[len("sh -c ") :] if shown.startswith("sh -c ") else shown
    script = re.split(r"&&|\|\||[;|\n]", script, maxsplit=1)[0]
    try:
        tokens = shlex.split(script)
    except ValueError:
        tokens = script.split()
    tokens = [t for t in tokens if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", t)]
    if not tokens:
        return "check"
    names = [Path(t).name for t in tokens]
    if names[0] in ("npm", "pnpm", "yarn"):
        args = [t for t in tokens[1:] if not t.startswith("-")]
        if args[:1] == ["run"] and len(args) > 1:
            return args[1].split(":")[-1] or args[1]
        return args[0] if args else names[0]
    if "pytest" in names or "py.test" in names:
        return "pytest"
    if names[0] in ("gradlew", "gradle"):
        return "gradle"
    return names[0] or "check"


def _block(pos: int, failed: int | None, passed: int | None, tests: list[tuple]) -> dict:
    return {"pos": pos, "failed": failed, "passed": passed, "tests": tests}


def _playwright_blocks(lines: list[str]) -> list[dict]:
    blocks = []
    for i, line in enumerate(lines):
        match = _PW_FAILED.match(line)
        if not match:
            continue
        tests, passed = [], None
        j = i + 1
        while j < len(lines) and (loc := _PW_LOCATION.match(lines[j])):
            tests.append((loc.group(1), int(loc.group(2)), loc.group(3).split(" › ")[-1]))
            j += 1
        # `N flaky` / `N skipped` / `N passed` follow, before any next run.
        while j < len(lines) and not _PW_FAILED.match(lines[j]) and j - i < 200:
            if found := _PW_PASSED.match(lines[j]):
                passed = int(found.group(1))
                break
            j += 1
        blocks.append(_block(i, int(match.group(1)), passed, tests))
    return blocks


def _node_blocks(lines: list[str]) -> list[dict]:
    blocks, names, passed, recap = [], [], None, set()
    for i, line in enumerate(lines):
        if count := _NODE_COUNT.match(line):
            if count.group(1) == "pass":
                passed = int(count.group(2))
            else:
                blocks.append(_block(i, int(count.group(2)), passed, [(None, None, n) for n in names]))
                names, passed, recap = [], None, set()
            continue
        if _NODE_RECAP.match(line) and blocks:
            # The spec reporter lists the failures again after the counts.
            recap = {test[2] for test in blocks[-1]["tests"]}
            continue
        for pattern in _NODE_NAMES:
            if (found := pattern.match(line)) and found.group(1).strip() not in {*names, *recap}:
                names.append(found.group(1).strip())
                break
    if names:
        blocks.append(_block(len(lines), None, None, [(None, None, n) for n in names]))
    return blocks


def _pytest_blocks(lines: list[str]) -> list[dict]:
    blocks, tests = [], []
    for i, line in enumerate(lines):
        if found := _PYTEST_FAILED.match(line):
            path, _, test = found.group(1).partition("::")
            tests.append((path, None, test) if test else (None, None, path))
        elif summary := _PYTEST_SUMMARY.search(line):
            passed = _PYTEST_PASSED.search(line)
            blocks.append(_block(i, int(summary.group(1)), int(passed.group(1)) if passed else None, tests))
            tests = []
    if tests:
        blocks.append(_block(len(lines), None, None, tests))
    return blocks


def _gradle_blocks(lines: list[str]) -> list[dict]:
    blocks, tests, tasks = [], [], []
    for i, line in enumerate(lines):
        if found := _GRADLE_TEST.match(line):
            tests.append((found.group(1).strip(), None, found.group(2).strip()))
        elif found := _GRADLE_TASK.match(line):
            tasks.append((None, None, found.group(1)))
        elif count := _GRADLE_COUNT.search(line):
            completed, failed = int(count.group(1)), int(count.group(2))
            passed = completed - failed - int(count.group(3) or 0)
            blocks.append(_block(i, failed, passed if passed >= 0 else None, tests or tasks))
            tests, tasks = [], []
    # A `> Task :x FAILED` after the counts belongs to them; tasks name the
    # failure only when nothing else did.
    if tests or (tasks and not blocks):
        blocks.append(_block(len(lines), None, None, tests or tasks))
    return blocks


def _runner_summary(output: str) -> dict | None:
    """The last block, from any runner, that reports a failure: a failed count
    above 0, or failing names with no count. A compound command (`sh -c` of
    unit then e2e) prints several; their all-pass blocks never qualify."""
    lines = [_ANSI.sub("", line).rstrip() for line in output.splitlines()]
    blocks = [
        block
        for parse in (_playwright_blocks, _node_blocks, _pytest_blocks, _gradle_blocks)
        for block in parse(lines)
        if (block["failed"] or 0) > 0 or (block["failed"] is None and block["tests"])
    ]
    return max(blocks, key=lambda block: block["pos"]) if blocks else None


def _stored_summary(rows: list[dict], output: str) -> dict | None:
    """Counts and names from the stored per-test results (HZ-327). The one
    row _test_rows() writes for a command with no report (no file, no suite)
    is not a test and never counts. A row's line comes only from a Playwright
    location in the output with the same title; none is ever made up."""
    real = [row for row in rows if row.get("file") is not None or row.get("suite") is not None]
    failed = [row for row in real if row.get("status") == "fail"]
    if not failed:
        return None
    where: dict[str, tuple[str, int]] = {}
    for line in output.splitlines():
        if loc := _PW_LOCATION.match(_ANSI.sub("", line)):
            title = loc.group(3)
            for key in (title, title.split(" › ")[-1]):
                where.setdefault(key, (loc.group(1), int(loc.group(2))))
    tests = []
    for row in failed:
        title = str(row.get("test") or "")
        found = where.get(title) or where.get(title.split(" › ")[-1])
        if found:
            tests.append((found[0], found[1], title.split(" › ")[-1]))
        else:
            tests.append((row.get("file"), None, title))
    passed = sum(1 for row in real if row.get("status") == "pass")
    return {"failed": len(failed), "passed": passed, "tests": tests}


def _one_line(text: str, cap: int | None) -> str:
    text = " ".join(str(text).split())
    return text if cap is None or len(text) <= cap else text[: cap - 1] + "…"


def _cap_words(text: str, cap: int) -> str:
    """One line of at most `cap` chars, cut at a word boundary and ending in
    "…" — never mid-word, unless the text has no space to cut at (HZ-373).
    The same rule as capWords() in server/src/checkHeadline.js."""
    text = " ".join(str(text).split())
    if len(text) <= cap:
        return text
    cut = text[: cap - 1]
    space = cut.rfind(" ")
    if space > 0:
        cut = cut[:space]
    return cut.rstrip(" ,;:.-—") + "…"


# HZ-373: the most specific failure line, when no runner summary parsed. A
# spec with nothing passing outranks a failed count, a timed-out line or an
# Error line; within a tier the last line wins. Never the first line as such.
_SPEC_NONE_PASSED = re.compile(r"\b0/\d+ passed\b")
_SPECIFIC_FAILURE = re.compile(r"\b0*[1-9]\d* failed\b|(?i:\btime(?:d ?| )?out\b)|\b\w*Error\b")


def fallback_headline(label: str, output: str, exit_code: int | None, shown: str = "") -> str:
    """`<label> failed (exit N)`, then `: <line>` when a specific failure line
    is found in `output` (already redacted). A leading `<label>: ` on that line
    is dropped, and a line echoing the command itself is never picked."""
    head = f"{label} failed ({'no exit code' if exit_code is None else f'exit {exit_code}'})"
    lines = [" ".join(_ANSI.sub("", line).split()) for line in output.splitlines()]
    lines = [line for line in lines if line and not (shown and shown in line)]
    for pattern in (_SPEC_NONE_PASSED, _SPECIFIC_FAILURE):
        found = [line for line in lines if pattern.search(line)]
        if found:
            line = found[-1]
            if line.startswith(f"{label}: "):
                line = line[len(label) + 2 :]
            return f"{head}: {line}"
    return head


def _render_headline(label: str, summary: dict, count: int, cap: int | None) -> str:
    head = label + ":"
    if summary["failed"] is not None:
        head += f" {summary['failed']} failed"
        if summary["passed"] is not None:
            head += f", {summary['passed']} passed"
    else:
        head += " failed"
    shown, previous = [], None
    for file, line, title in summary["tests"][:count]:
        quoted = f'"{_one_line(title, cap)}"'
        if file and file == previous:
            where = f":{line}" if line is not None else ""
        elif file:
            where = f"{_one_line(file, None)}:{line}" if line is not None else _one_line(file, None)
        else:
            where = ""
        shown.append(f"{where} {quoted}" if where else quoted)
        previous = file
    if len(summary["tests"]) > count:
        shown.append("…")
    return f"{head}: {', '.join(shown)}" if shown else head


def failure_headline(rows: list[dict], output: str, shown: str, label: str | None = None) -> str | None:
    """One line saying what failed, or None — then run_checks uses
    fallback_headline() (HZ-373). From the stored per-test results when any test failed,
    else from the runner's own summary. Counts appear only when parsed, and a
    headline is never built without at least one failure.

    Covers the command that failed — run_checks raises on the first one, so
    any later command never ran. `label` (HZ-373: the check's slot name)
    replaces the name read off the command."""
    summary = _stored_summary(rows, output) or _runner_summary(output)
    if summary is None:
        return None
    label = _one_line(label or _command_label(shown), 40)
    tests = len(summary["tests"])
    for count in range(min(tests, HEADLINE_TESTS_MAX), 0, -1):
        for cap in _HEADLINE_TITLE_CAPS:
            headline = _render_headline(label, summary, count, cap)
            if len(headline) <= HEADLINE_MAX_CHARS:
                return headline
    return _cap_words(_render_headline(label, summary, min(tests, 1), _HEADLINE_TITLE_CAPS[-1]), HEADLINE_MAX_CHARS)


def _screenshot_reason(entry: dict, timeouts: dict[tuple, int]) -> str:
    status = entry.get("status")
    if status == screenshot_runner.TIMEOUT:
        key = (entry.get("screen"), entry.get("viewport"), entry.get("theme"))
        if key in timeouts:
            return f"{screenshot_runner.TIMEOUT} {timeouts[key] / 1000:g}s"
        return screenshot_runner.TIMEOUT
    if status == screenshot_runner.ERROR:
        return _one_line(entry.get("error") or screenshot_runner.ERROR, SCREENSHOT_ERROR_REASON_MAX)
    return _one_line(status, SCREENSHOT_FIELD_MAX)


def screenshots_failure_lines(manifest: dict, shots: list) -> list[str]:
    """HZ-507: one `screenshots: <screen> <viewport>/<theme>: <reason>` line
    per manifest entry that is not ok, in manifest order; [] when all are.
    Built from the HZ-506 manifest only, never from the runner's log. A
    timed-out shot's reason names its configured limit (`timeout 10s`), taken
    from the config Shot with the same (screen, viewport, theme), or plain
    `timeout` when none matches. The lines joined with " · " stay within
    HEADLINE_MAX_CHARS: the ones that do not fit become `screenshots: +N more`."""
    timeouts = {(s.screen, s.viewport, s.theme): s.timeout_ms for s in shots}
    lines = []
    for entry in manifest.get("shots") or []:
        if not isinstance(entry, dict) or entry.get("status") == screenshot_runner.OK:
            continue
        screen, viewport, theme = (
            _one_line(entry.get(field) or "?", SCREENSHOT_FIELD_MAX) for field in ("screen", "viewport", "theme")
        )
        lines.append(f"{SCREENSHOTS_SLOT}: {screen} {viewport}/{theme}: {_screenshot_reason(entry, timeouts)}")
    if not lines:
        return []
    for count in range(len(lines), 0, -1):
        shown = lines[:count] + ([f"{SCREENSHOTS_SLOT}: +{len(lines) - count} more"] if count < len(lines) else [])
        if len(SUMMARY_NOTE_SEP.join(shown)) <= HEADLINE_MAX_CHARS:
            return shown
    # Not even one whole line fits: cut the first at a word.
    more = [f"{SCREENSHOTS_SLOT}: +{len(lines) - 1} more"] if len(lines) > 1 else []
    budget = HEADLINE_MAX_CHARS - sum(len(SUMMARY_NOTE_SEP) + len(m) for m in more)
    return [_cap_words(lines[0], budget), *more]


# ---- flake rerun + per-test results (HZ-327) ----
# FARM_CHECK_RERUN=0 is the rollback switch: fail on the first non-zero exit,
# as before HZ-327. Any other value, or unset, reruns.
RERUN_ENV = "FARM_CHECK_RERUN"
TEST_REPORT_DIR_ENV = "HORIZON_TEST_REPORT_DIR"
# HO-898: a plain pytest writes no report of its own, so each attempt adds
# --junitxml=$HORIZON_TEST_REPORT_DIR/pytest.xml to PYTEST_ADDOPTS. pytest
# expands env vars in that path, so it lands in the attempt's own report dir
# while the value stays the same on every attempt. Only that env value is
# read, never the check command. A command's own --junitxml still wins:
# pytest reads PYTEST_ADDOPTS before the command line. "0" in
# FARM_CHECK_PYTEST_JUNIT is the rollback switch, read at call time.
PYTEST_ADDOPTS_ENV = "PYTEST_ADDOPTS"
PYTEST_JUNIT_ENV = "FARM_CHECK_PYTEST_JUNIT"
PYTEST_REPORT_NAME = "pytest.xml"
PYTEST_REPORT = f"${TEST_REPORT_DIR_ENV}/{PYTEST_REPORT_NAME}"
_JUNIT_FLAGS = ("--junitxml", "--junit-xml")
# HZ-750: last round's failing tests, one `file` or `file:line` per line, for
# an opted-in slot's targeted run (farm/targeted_checks.py). Data for the
# repo's own script, never runner arguments and never in the command line.
# Set only through child_env: config.CHECK_SUBPROCESS_SCRUB drops any
# inherited value, and login_env refuses it as a HORIZON_ name.
FAILED_TESTS_ENV = "HORIZON_FAILED_TESTS"
# Every field is cut below the server's limits (server/src/checkFlakes.js), so
# a long output can never get the step result that carries it refused.
FLAKE_OUTPUT_MAX_CHARS = 4000
FLAKE_TEST_MAX_CHARS = 300
FLAKE_COMMAND_MAX_CHARS = 500
FLAKES_MAX = 20
TEST_NAME_MAX_CHARS = 500
# HZ-605/HZ-950: a failing test's stored failure reason (_failure_message()),
# redacted then cut. The server redacts and cuts it again to the same length
# (FAILURE_MESSAGE_MAX in server/src/testResults.js) — change the two together.
FAILURE_MESSAGE_MAX_CHARS = 300
# HZ-605: the failing-tests list a failed check's message and tail start with.
# At most ~1,650 chars, so the headline, the list and the DIGEST_MAX_CHARS
# digest leave over 500 for the command line under step_agent.ERROR_MAX_CHARS.
FAILING_TESTS_SHOWN = 10
FAILING_TEST_LINE_MAX_CHARS = 160
TEST_ROWS_MAX = 20000
REPORT_FILE_MAX_BYTES = 32 * 1024 * 1024
# The tree snapshot is the only recording step that can take real time; the
# whole recording overhead must stay under 5 s per run.
RECORD_SNAPSHOT_TIMEOUT_S = 3

# A shell script with any of these is more than one simple command: appending
# a flag would land on its last part only, so it reruns unchanged.
_SHELL_SYNTAX = re.compile(r"[;&|<>`$()\n]")


def rerun_command(cmd: list[str]) -> list[str]:
    """The narrower command that reruns only the failing tests, where the
    runner can: pytest --lf, playwright test --last-failed. Anything else —
    a compound script, `npm test`, an unknown runner — reruns unchanged."""
    if len(cmd) == 3 and cmd[:2] == ["sh", "-c"]:
        script = cmd[2].strip()
        if _SHELL_SYNTAX.search(script):
            return list(cmd)
        try:
            tokens = shlex.split(script)
        except ValueError:
            return list(cmd)
        flag = _rerun_flag(tokens)
        return ["sh", "-c", f"{script} {flag}"] if flag else list(cmd)
    flag = _rerun_flag(cmd)
    return [*cmd, flag] if flag else list(cmd)


def _rerun_flag(tokens: list[str]) -> str | None:
    names = [Path(t).name for t in tokens]
    if "pytest" in names or "py.test" in names:
        return None if "--lf" in tokens or "--last-failed" in tokens else "--lf"
    if any(a == "playwright" and b == "test" for a, b in zip(names, names[1:])):
        return None if "--last-failed" in tokens else "--last-failed"
    return None


# The first failing test a runner names, in the shapes seen on this host:
# node --test spec (✖ name (12.3ms)) and TAP (not ok 3 - name), pytest
# (FAILED path::test), Playwright (✘ … › name (1.2s)) and vitest (FAIL file).
_DURATION = r"(?:\s+\([\d.]+\s*m?s\))?"
_FLAKY_NAME_PATTERNS = (
    re.compile(rf"^\s*✖\s+(?!failing tests:)(.+?){_DURATION}\s*$"),
    re.compile(r"^\s*not ok \d+ - (.+?)\s*(?:#.*)?$"),
    re.compile(r"^FAILED (\S+)"),
    re.compile(rf"✘.*›\s+(.+?){_DURATION}\s*$"),
    re.compile(r"^\s*FAIL\s+(.+?)\s*$"),
)


def flaky_test_name(output: str) -> str | None:
    """The first failing test named in `output`, or None."""
    for line in output.splitlines():
        for pattern in _FLAKY_NAME_PATTERNS:
            match = pattern.search(line)
            if match and match.group(1).strip():
                return match.group(1).strip()[:FLAKE_TEST_MAX_CHARS]
    return None


# HZ-589: why one failing <testcase> failed, read from its <failure>/<error>
# text. Only an all-assertion failure skips the rerun; every other kind,
# including one no table matches, still reruns.
FAILURE_ASSERTION = "assertion"
FAILURE_SLOW = "exceeded_time"
FAILURE_CRASH = "crash"
FAILURE_NETWORK = "network"
FAILURE_UNKNOWN = "unknown"
FAILURE_TEXT_MAX_CHARS = 4000
_CRASH_PATTERNS = re.compile(
    r"Target page, context or browser has been closed|Target closed|browser has disconnected"
    r"|Page crashed|Protocol error",
    re.IGNORECASE,
)
_NETWORK_PATTERNS = re.compile(
    r"ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|net::ERR_|fetch failed"
    r"|ConnectionError|ConnectionRefusedError|ConnectionResetError",
    re.IGNORECASE,
)
# Playwright's test and action limits, mocha's, pytest-timeout's, node's.
_SLOW_PATTERNS = re.compile(
    r"Test timeout of \d+ms exceeded|Timeout of \d+ms exceeded|Timeout \d+ms exceeded|TimeoutError"
    r"|Timeout >[\d.]+s|timed out after|test timed out",
    re.IGNORECASE,
)
# Playwright's "Timed out 5000ms waiting for expect(locator)…" is an
# assertion: it carries Expected/Received, and is not a test-timeout.
_ASSERTION_PATTERNS = re.compile(
    r"AssertionError|ERR_ASSERTION|AssertionFailedError|expect\(.*\)\.|expected:<.*> but was:<.*>",
    re.IGNORECASE,
)
_EXPECTED = re.compile(r"Expected[: ]", re.IGNORECASE)
_RECEIVED = re.compile(r"Received[: ]", re.IGNORECASE)
# The order flaky kinds are checked and named in: any of them in a failure
# wins over an assertion in the same failure.
_FLAKY_KINDS = (
    (FAILURE_CRASH, _CRASH_PATTERNS, "a browser or page crash"),
    (FAILURE_NETWORK, _NETWORK_PATTERNS, "a connection or network error"),
    (FAILURE_SLOW, _SLOW_PATTERNS, "a timeout"),
)


def _failure_kind(case: ET.Element) -> str | None:
    """The FAILURE_* kind of a failing <testcase>, or None when it did not
    fail. A failure no table matches, or one with no text, is unknown."""
    failure = next((child for child in case if child.tag in ("failure", "error")), None)
    if failure is None:
        return None
    text = "\n".join(
        part for part in (failure.get("type"), failure.get("message"), (failure.text or "")[:FAILURE_TEXT_MAX_CHARS]) if part
    )
    return _failure_kind_text(text)


def _failure_kind_text(text: str) -> str:
    """The FAILURE_* kind of one failure's text. A failure no table matches,
    or one with no text, is unknown."""
    for kind, pattern, _reason in _FLAKY_KINDS:
        if pattern.search(text):
            return kind
    if _ASSERTION_PATTERNS.search(text) or (_EXPECTED.search(text) and _RECEIVED.search(text)):
        return FAILURE_ASSERTION
    return FAILURE_UNKNOWN


# HZ-950: the lines _failure_message() keeps. The reason line: an assertion,
# an `…Error:` line, or a pytest `assert`. The value lines are labelled,
# capitalised, at the start of a line — Playwright's and our node reporter's
# `Expected: 4242`, or a vitest/jest diff header (`- Expected`, optionally
# with a count) whose value is the first later `- `/`+ ` line. Node's own
# `Expected values to be strictly equal:` heading has no value after its
# colon, so it is never the Expected line.
_ANSI = re.compile(r"\x1b\[[0-9;]*m")
_REASON_LINE = re.compile(r"^\w*Error\b.*:|^(?:E\s+)?assert\b")
_EXPECTED_LABEL = re.compile(r"^(?:-\s*)?Expected\b")
_RECEIVED_LABEL = re.compile(r"^(?:\+\s*)?Received\b")
_DIFF_HEADER = re.compile(r"^([-+])\s*(?:Expected|Received)(?:\s+[-+]\s*\d+)?$")
REASON_JOINER = " · "


def _value_line(lines: list[str], start: int, sign: str) -> str | None:
    """The first line after lines[start] (a bare diff header) that is a
    `sign`-marked diff line, or None."""
    return next(
        (line for line in lines[start + 1 :] if line.startswith(sign + " ") and not _DIFF_HEADER.match(line)),
        None,
    )


def _labelled_line(lines: list[str], label: re.Pattern, skip: int) -> str | None:
    """The first line other than lines[skip] that names its value under
    `label`: `Expected: 4242`, or a diff header's value line."""
    for index, line in enumerate(lines):
        if index == skip or not label.match(line):
            continue
        header = _DIFF_HEADER.match(line)
        if header:
            value = _value_line(lines, index, header.group(1))
            if value:
                return value
        elif not line.endswith(":"):
            return line
    return None


def _failure_message(case: ET.Element) -> str | None:
    """HZ-605/HZ-950: why a failing <testcase> failed, as one line — its
    reason line, then its Expected and Received lines, joined by ` · `. Read
    from the <failure>/<error> `message`, then its text (Playwright puts the
    values in the text, some runners write no message attribute). The reason
    line is the first assertion or error line, else the first non-empty line.
    None when it did not fail or says nothing. Raw: _test_rows() redacts it,
    then cuts it to FAILURE_MESSAGE_MAX_CHARS — in that order, so a cut never
    splits a secret out of redact()'s reach."""
    failure = next((child for child in case if child.tag in ("failure", "error")), None)
    if failure is None:
        return None
    lines = [
        stripped
        for source in (failure.get("message"), (failure.text or "")[:FAILURE_TEXT_MAX_CHARS])
        for line in _ANSI.sub("", source or "").splitlines()
        if (stripped := line.strip())
    ]
    if not lines:
        return None
    reason_index = next(
        (i for i, line in enumerate(lines) if _REASON_LINE.search(line) or _ASSERTION_PATTERNS.search(line)), 0
    )
    reason = lines[reason_index]
    kept = [reason]
    for label in (_EXPECTED_LABEL, _RECEIVED_LABEL):
        line = _labelled_line(lines, label, reason_index)
        if line and line not in reason:
            kept.append(line)
    return REASON_JOINER.join(kept)[:FAILURE_TEXT_MAX_CHARS]


def _first_line(*sources: str | None) -> str | None:
    """The first non-empty line of the first source that has one, cut to
    FAILURE_TEXT_MAX_CHARS, or None."""
    for source in sources:
        line = next((line.strip() for line in (source or "").splitlines() if line.strip()), None)
        if line:
            return line[:FAILURE_TEXT_MAX_CHARS]
    return None


def failing_tests_block(rows: list[dict], *, secrets) -> str:
    """HZ-605: the failing tests a failed check's message and tail list above
    its output — `failing tests (N):`, then one `<suite> › <test> — <first
    failure-message line>` line each (the file when there is no suite; no
    ` — …` without a message), at most FAILING_TESTS_SHOWN, then `+N more`.
    Like _stored_summary(), _test_rows()' row for a command with no report is
    not a test. "" when no test failed: the message is then as before.

    Test names come raw from the report, so each line is redacted — before
    it is cut, so a cut never splits a secret out of redact()'s reach."""
    failed = [
        row
        for row in rows
        if row.get("status") == "fail" and (row.get("file") is not None or row.get("suite") is not None)
    ]
    if not failed:
        return ""
    lines = [f"failing tests ({len(failed)}):"]
    for row in failed[:FAILING_TESTS_SHOWN]:
        entry = f"{row.get('suite') or row.get('file')} › {row.get('test')}"
        if row.get("failure_message"):
            entry += f" — {row['failure_message']}"
        entry = redact(entry, secrets)
        if len(entry) > FAILING_TEST_LINE_MAX_CHARS:
            entry = entry[: FAILING_TEST_LINE_MAX_CHARS - 1] + "…"
        lines.append(entry)
    if len(failed) > FAILING_TESTS_SHOWN:
        lines.append(f"+{len(failed) - FAILING_TESTS_SHOWN} more")
    return "\n".join(lines)


def _tests_word(count: int) -> str:
    return f"{count} test" if count == 1 else f"{count} tests"


def _rerun_verdict(junit: list[dict], name: str) -> tuple[bool, str]:
    """(rerun?, the one log line saying why) for a failed command, from its
    raw JUnit rows — never _test_rows()' synthetic command row, which is no
    per-test evidence. Only when there are failing rows and every one failed
    on an assertion is the rerun skipped."""
    kinds = [row.get("failure_kind") or FAILURE_UNKNOWN for row in junit if row.get("status") == "fail"]
    if not kinds:
        return True, f"checks: {name} failed with no per-test results; re-running it once on the same tree"
    total = len(kinds)
    if all(kind == FAILURE_ASSERTION for kind in kinds):
        return False, f"checks: {name} failed on assertions in {_tests_word(total)}; not re-running"
    for kind, _pattern, reason in _FLAKY_KINDS:
        count = kinds.count(kind)
        if count:
            return True, (
                f"checks: {name} failed with {reason} in {count} of {_tests_word(total)}; "
                "re-running it once on the same tree"
            )
    count = kinds.count(FAILURE_UNKNOWN)
    return True, (
        f"checks: {name} failed with an unclassified failure in {count} of {_tests_word(total)}; "
        "re-running it once on the same tree"
    )


def _cap_tail(text: str, limit: int) -> str:
    """The last `limit` characters, marked when cut (HZ-114)."""
    if len(text) <= limit:
        return text
    marker = "[earlier output trimmed]\n"
    return marker + text[-(limit - len(marker)) :]


# sh's "not executable" and "command not found": the check never ran.
_NEVER_RAN_EXIT_CODES = (126, 127)


def _should_rerun(returncode: int, index: int, install_at: int | None, deadline: float | None) -> bool:
    """Only a test failure is rerun. A command the shell could not find or
    run never ran; a signal kill (classify_failure's `oom`) is host pressure;
    an install failure is not a test; a spent deadline leaves no room.
    Timeouts and a missing `sh` never reach this point."""
    if os.environ.get(RERUN_ENV) == "0" or returncode < 0 or returncode in _NEVER_RAN_EXIT_CODES:
        return False
    if index == install_at:
        return False
    return deadline is None or deadline - time.monotonic() > 0


def _relative_file(path: str | None, ws: Path) -> str | None:
    """A report's file path, relative to the workspace when inside it: every
    item has its own worktree, and an absolute path would split one test's
    history per item."""
    if not path:
        return None
    if not Path(path).is_absolute():
        return path
    try:
        return str(Path(path).resolve().relative_to(ws.resolve()))
    except (ValueError, OSError):
        return path


def _case_status(case: ET.Element) -> str:
    tags = {child.tag for child in case}
    if tags & {"failure", "error"}:
        return "fail"
    return "skip" if "skipped" in tags else "pass"


def _duration_ms(value: str | None) -> int | None:
    try:
        return max(0, round(float(value) * 1000)) if value is not None else None
    except ValueError:
        return None


# HZ-750: a <testcase> line attribute above this is not a source line.
_LINE_MAX = 10**7


def _case_line(value: str | None, file: str | None) -> int | None:
    """The 1-based source line a report gives a test case, or None. pytest's
    is 0-based, so a .py file's line is dropped rather than shifted."""
    if value is None or not file or file.endswith(".py"):
        return None
    try:
        line = int(value)
    except ValueError:
        return None
    return line if 1 <= line <= _LINE_MAX else None


def parse_junit(path: Path, ws: Path) -> list[dict]:
    """One row per <testcase> in a JUnit XML file. Raises ET.ParseError (or
    OSError) for a file that is not a readable report."""
    rows: list[dict] = []

    def walk(element: ET.Element, suite: str | None, file: str | None) -> None:
        for child in element:
            if child.tag in ("testsuites", "testsuite"):
                walk(
                    child,
                    child.get("name") if child.tag == "testsuite" else suite,
                    child.get("file") or child.get("filepath") or file,
                )
            elif child.tag == "testcase":
                case_file = _relative_file(child.get("file") or file, ws)
                # HO-898: pytest files every case under one suite named
                # "pytest", so same-named tests in two modules would share an
                # identity. Its dotted classname names the module instead.
                case_suite = (child.get("classname") or suite) if suite == "pytest" else suite
                rows.append(
                    {
                        "suite": case_suite[:TEST_NAME_MAX_CHARS] if case_suite else None,
                        "file": case_file[:TEST_NAME_MAX_CHARS] if case_file else None,
                        "test": (child.get("name") or "(unnamed test)")[:TEST_NAME_MAX_CHARS],
                        # HZ-590: pytest's default xunit2 report has no file,
                        # only the dotted classname. Stripped like failure_kind.
                        "classname": child.get("classname") or None,
                        # HZ-750: for a targeted run's FAILED_TESTS_ENV only.
                        # Stripped like failure_kind.
                        "line": _case_line(child.get("line"), case_file),
                        "status": _case_status(child),
                        "duration_ms": _duration_ms(child.get("time")),
                        # HZ-589: for _rerun_verdict() only. _test_rows()
                        # strips it, so it is never stored or uploaded.
                        "failure_kind": _failure_kind(child),
                        # HZ-605: raw from the report — _test_rows()
                        # redacts and cuts it before it is stored or shown.
                        "failure_message": _failure_message(child),
                    }
                )

    if path.stat().st_size > REPORT_FILE_MAX_BYTES:
        raise OSError(f"report is over {REPORT_FILE_MAX_BYTES} bytes")
    # Wrapped, so a root <testsuite> or <testcase> is walked like any child.
    wrapper = ET.Element("report")
    wrapper.append(ET.parse(path).getroot())
    walk(wrapper, None, None)
    return rows


def _report_rows(report_dir: Path, ws: Path, log) -> list[dict]:
    """Every test row from the JUnit XML under report_dir. A malformed report
    is logged and skipped; it never changes the check's result."""
    rows: list[dict] = []
    for path in sorted(report_dir.rglob("*.xml")):
        try:
            rows.extend(parse_junit(path, ws))
        except (ET.ParseError, OSError, ValueError) as exc:
            log(
                f"checks: could not read test report {path.name} ({exc}) — "
                "recorded without it; the check's result is unchanged"
            )
    return rows


# HZ-955: a streamed JSON-lines report's events and statuses.
_JSONL_EVENTS = ("started", "finished")
_JSONL_STATUSES = ("pass", "fail", "skip")
# A test runner's report line, never a model reply (agent_runner parses those).
_JSONL_DECODER = json.JSONDecoder()


def _jsonl_line(raw: bytes) -> dict | None:
    """One report line as an object with a non-empty `name` and `file`, a
    known `event` and, when finished, a known `status`; None when bad."""
    try:
        entry = _JSONL_DECODER.decode(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if not isinstance(entry, dict):
        return None
    name, file, event = entry.get("name"), entry.get("file"), entry.get("event")
    if not isinstance(name, str) or not name or not isinstance(file, str) or not file:
        return None
    if event not in _JSONL_EVENTS:
        return None
    if event == "finished" and entry.get("status") not in _JSONL_STATUSES:
        return None
    return entry


def parse_jsonl(path: Path, ws: Path) -> tuple[list[dict], int, tuple[str, str] | None]:
    """HZ-955: (one row per finished test in a JSON-lines report, how many
    lines were bad, HZ-948's cut-off test). Rows have parse_junit()'s keys. A
    `started` line adds no row, so a test that never finished has none; the
    last `finished` line per (file, name) wins. Blank lines are not bad — nor
    is a cut last line, only skipped like any bad one. Raises OSError for a
    file that is too big or unreadable, ValueError when every line is bad.

    The cut-off test is the (file, name), cut like a row's, of the last test
    `started` with no `finished` line after it, or None. With parallel
    workers several can be open; only the last one started is named."""
    if path.stat().st_size > REPORT_FILE_MAX_BYTES:
        raise OSError(f"report is over {REPORT_FILE_MAX_BYTES} bytes")
    found: dict[tuple, dict] = {}
    # Insertion order is start order: a re-started test moves to the end.
    open_tests: dict[tuple, None] = {}
    bad = good = 0
    for raw in path.read_bytes().splitlines():
        if not raw.strip():
            continue
        entry = _jsonl_line(raw)
        if entry is None:
            bad += 1
            continue
        good += 1
        file = _relative_file(entry["file"], ws)[:TEST_NAME_MAX_CHARS]
        test = entry["name"][:TEST_NAME_MAX_CHARS]
        open_tests.pop((file, test), None)
        if entry["event"] != "finished":
            open_tests[(file, test)] = None
            continue
        failed = entry["status"] == "fail"
        failure = entry.get("failure")
        text = failure[:FAILURE_TEXT_MAX_CHARS] if failed and isinstance(failure, str) else ""
        duration = entry.get("duration_ms")
        found[(file, test)] = {
            "suite": None,
            "file": file,
            "test": test,
            "classname": None,
            "line": None,
            "status": entry["status"],
            "duration_ms": duration if type(duration) is int and duration >= 0 else None,
            "failure_kind": _failure_kind_text(text) if failed else None,
            "failure_message": _first_line(text) if failed else None,
        }
    if bad and not good:
        raise ValueError(f"no readable line in {bad} line(s)")
    return list(found.values()), bad, next(reversed(open_tests), None)


def _jsonl_rows(report_dir: Path, ws: Path, log, *, stopped: bool = False) -> list[dict]:
    """HZ-955: every test row from the JSON-lines reports under report_dir —
    only the attempt's own dir, never the workspace. When two files report
    the same (file, test), the first file's row is kept. Bad lines are
    logged and skipped; a file with no readable line is logged like
    _report_rows()' bad report. Neither changes the check's result.

    HZ-948: `stopped` (the command hit its time limit) adds one failing
    `running when stopped: <test>` row for the last file's cut-off test
    (parse_jsonl()), unless some file has that test finished."""
    rows: dict[tuple, dict] = {}
    cut_off = None
    for path in sorted(report_dir.rglob("*.jsonl")):
        try:
            found, bad, open_test = parse_jsonl(path, ws)
        except (OSError, ValueError) as exc:
            log(
                f"checks: could not read test report {path.name} ({exc}) — "
                "recorded without it; the check's result is unchanged"
            )
            continue
        if bad:
            log(
                f"checks: skipped {bad} malformed line(s) in test report {path.name} — "
                "recorded without them; the check's result is unchanged"
            )
        for row in found:
            rows.setdefault((row["file"], row["test"]), row)
        cut_off = open_test or cut_off
    if stopped and cut_off is not None and cut_off not in rows:
        row = _stopped_row(*cut_off)
        rows.setdefault((row["file"], row["test"]), row)
    return list(rows.values())


# HZ-948: the row naming the test a timed-out command was running.
STOPPED_TEST_PREFIX = "running when stopped: "
STOPPED_MESSAGE = "the check command hit its time limit during this test"


def _stopped_row(file: str, test: str) -> dict:
    return {
        "suite": None,
        "file": file,
        "test": f"{STOPPED_TEST_PREFIX}{test}"[:TEST_NAME_MAX_CHARS],
        "classname": None,
        "line": None,
        "status": "fail",
        "duration_ms": None,
        "failure_kind": FAILURE_SLOW,
        "failure_message": STOPPED_MESSAGE,
    }


def _py_module(file: str) -> str | None:
    """The dotted module pytest's xunit2 classname gives a relative .py
    file, e.g. farm/tests/test_x.py → farm.tests.test_x; else None."""
    path = Path(file)
    if path.suffix != ".py" or path.is_absolute():
        return None
    return ".".join(path.with_suffix("").parts)


def _xml_index(rows: list[dict]) -> tuple[set[tuple], dict[str, set[str]]]:
    """The XML rows' (file, test) keys, and each test name's classnames.
    HZ-949: a row with no file (Playwright's junit) is keyed by its suite,
    which is the spec file there; e2e/jsonl-reporter.js writes that as `file`."""
    files = {(row.get("file") or row.get("suite"), row["test"]) for row in rows if row.get("file") or row.get("suite")}
    classnames: dict[str, set[str]] = {}
    for row in rows:
        if row.get("classname"):
            classnames.setdefault(row["test"], set()).add(row["classname"])
    return files, classnames


def _xml_duplicate(row: dict, index: tuple[set[tuple], dict[str, set[str]]]) -> bool:
    """HZ-955: whether an XML row in the same attempt is this JSON-lines
    row's test — XML wins. Matched on (file, test), or for pytest's xunit2
    rows (no file) on the classname the JSON-lines file and name give: a
    `TestY::test_a` name must match `<module>.TestY`; a bare name matches
    `<module>` or any class in it."""
    files, classnames = index
    if (row["file"], row["test"]) in files:
        return True
    module = _py_module(row["file"])
    if module is None:
        return False
    head, bracket, params = row["test"].partition("[")
    classes, _, bare = head.rpartition("::")
    owners = classnames.get(bare + bracket + params, set())
    if classes:
        return ".".join([module, *classes.split("::")]) in owners
    return any(owner == module or owner.startswith(module + ".") for owner in owners)


# HZ-349: the JUnit XML runners write into the workspace on their own —
# Gradle's build/test-results (also per module), Playwright's and vitest's
# usual outputs. Read straight after each command, so the next command (a
# `gradle clean`, the branch's own script) can't wipe them first. Only files
# written since that command started count: older ones are another run's.
WORKSPACE_JUNIT_GLOBS = (
    "build/test-results/**/*.xml",
    "*/build/test-results/**/*.xml",
    "test-results/**/*.xml",
    "*/test-results/**/*.xml",
    "playwright-report/**/*.xml",
    "*/playwright-report/**/*.xml",
    "reports/junit/**/*.xml",
    "*/reports/junit/**/*.xml",
    "junit*.xml",
    "*/junit*.xml",
)


def _workspace_reports(ws: Path, since: float) -> tuple[list[Path], int]:
    """(report files under WORKSPACE_JUNIT_GLOBS written at or after `since`,
    how many older ones are there). node_modules is never read."""
    fresh: set[Path] = set()
    stale: set[Path] = set()
    for pattern in WORKSPACE_JUNIT_GLOBS:
        try:
            matches = list(ws.glob(pattern))
        except OSError:
            continue
        for path in matches:
            if "node_modules" in path.relative_to(ws).parts:
                continue
            try:
                if not path.is_file():
                    continue
                (fresh if path.stat().st_mtime >= since else stale).add(path)
            except OSError:
                continue
    return sorted(fresh), len(stale)


def _workspace_junit(ws: Path, since: float, log) -> list[dict]:
    """Every test row from the workspace's own reports written since `since`.
    A malformed report is logged and skipped, like _report_rows()."""
    rows: list[dict] = []
    for path in _workspace_reports(ws, since)[0]:
        try:
            rows.extend(parse_junit(path, ws))
        except (ET.ParseError, OSError, ValueError) as exc:
            log(
                f"checks: could not read test report {path.name} ({exc}) — "
                "recorded without it; the check's result is unchanged"
            )
    return rows


def _pytest_addopts(inherited: str | None, report: str) -> str | None:
    """HO-898: the PYTEST_ADDOPTS value that also writes a JUnit report to
    `report`, or None to leave the inherited value as it is. Inherited
    options stay in front. None when the switch is off, the inherited value
    already names a report or turns the junitxml plugin off, or it does not
    split (bad quoting is pytest's own error to report)."""
    if os.environ.get(PYTEST_JUNIT_ENV) == "0":
        return None
    try:
        tokens = shlex.split(inherited or "")
    except ValueError:
        return None
    for index, token in enumerate(tokens):
        if token in _JUNIT_FLAGS or token.startswith(tuple(f"{flag}=" for flag in _JUNIT_FLAGS)):
            return None
        if token == "-pno:junitxml" or (token == "-p" and tokens[index + 1 : index + 2] == ["no:junitxml"]):
            return None
    return f"{inherited or ''} --junitxml={shlex.quote(report)}".strip()


def _attempt_env(env: dict[str, str], report_dir: Path) -> dict[str, str]:
    """A new dict for one attempt's command: `env` plus its report dir and,
    when _pytest_addopts() gives one, a PYTEST_ADDOPTS that writes a pytest
    report there (PYTEST_REPORT). `env` itself is never changed."""
    child = {**env, TEST_REPORT_DIR_ENV: str(report_dir)}
    addopts = _pytest_addopts(env.get(PYTEST_ADDOPTS_ENV), PYTEST_REPORT)
    if addopts is not None:
        child[PYTEST_ADDOPTS_ENV] = addopts
    return child


def _attempt(cmd: list[str], ws: Path, timeout_s: float, env: dict[str, str], log):
    """One run of one command with its own HORIZON_TEST_REPORT_DIR, outside
    the workspace and removed afterwards. Returns (proc, junit rows); raises
    TimeoutExpired / FileNotFoundError like _run_bounded.

    HZ-349: the rows also include the workspace's own reports written during
    this run (_workspace_junit). A test in both keeps its report-dir row.

    HO-898: a plain pytest writes its report there too (_attempt_env).

    HZ-955: then the report dir's JSON-lines rows (_jsonl_rows), minus any
    test an XML row above already has (_xml_duplicate). A JSON-lines line
    must name a test with the same file and name as the XML, or it is stored
    twice.

    HZ-948: on a timeout the same rows, plus the `running when stopped:` row,
    are read before the report dir is removed and ride on the re-raised
    TimeoutExpired as `exc.partial_rows`. A reader crash there is logged and
    leaves them empty; the TimeoutExpired is raised either way."""
    report_dir = Path(tempfile.mkdtemp(prefix="horizon-test-report-"))
    since = time.time()
    try:
        proc = _run_bounded(cmd, ws, timeout_s, _attempt_env(env, report_dir))
        return proc, _attempt_rows(report_dir, ws, since, log)
    except subprocess.TimeoutExpired as exc:
        try:
            exc.partial_rows = _attempt_rows(report_dir, ws, since, log, stopped=True)
        except Exception as read_exc:  # noqa: BLE001 — a report never changes the outcome
            exc.partial_rows = []
            log(
                f"checks: could not read the timed-out command's test reports ({type(read_exc).__name__}: "
                f"{read_exc}) — recorded without them; the check's result is unchanged"
            )
        raise
    finally:
        shutil.rmtree(report_dir, ignore_errors=True)


def _attempt_rows(report_dir: Path, ws: Path, since: float, log, *, stopped: bool = False) -> list[dict]:
    """_attempt()'s rows: report-dir XML, then the workspace's, then JSON
    lines; `stopped` as in _jsonl_rows()."""
    rows = _report_rows(report_dir, ws, log)
    reported = {_identity(row) for row in rows}
    rows.extend(row for row in _workspace_junit(ws, since, log) if _identity(row) not in reported)
    index = _xml_index(rows)
    rows.extend(row for row in _jsonl_rows(report_dir, ws, log, stopped=stopped) if not _xml_duplicate(row, index))
    return rows


# parse_junit() keys that are farm-side evidence only, never stored.
_UNSTORED_KEYS = ("failure_kind", "classname", "line")


def _test_rows(
    junit: list[dict], shown: str, returncode: int, duration_s: float, attempt: int, *, secrets
) -> list[dict]:
    """The rows one attempt stores: its JUnit rows, or one row for the
    command itself when it wrote none. A signal-killed command with no report
    stores nothing — host pressure, not a test result.

    HZ-605: `secrets` is required, so no caller can store or show a failure
    message unredacted.

    HZ-946: the command's own row carries no_report: True, so a reader can
    tell it from a test without guessing from its name. Its name and status
    are unchanged; JUnit rows never carry the key.

    HZ-948: a test's name is redacted too, then cut to TEST_NAME_MAX_CHARS."""
    command = shown[:FLAKE_COMMAND_MAX_CHARS]
    if junit:
        return [
            {
                **{k: v for k, v in row.items() if k not in _UNSTORED_KEYS},
                # HZ-948: a streamed name is runner output too.
                "test": redact(row["test"], secrets)[:TEST_NAME_MAX_CHARS],
                "failure_message": (
                    redact(row["failure_message"], secrets)[:FAILURE_MESSAGE_MAX_CHARS] if row.get("failure_message") else None
                ),
                "command": command,
                "attempt": attempt,
            }
            for row in junit
        ]
    if returncode < 0:
        return []
    status = "pass" if returncode == 0 else "fail"
    return [
        {
            "suite": None,
            "file": None,
            "test": command[:TEST_NAME_MAX_CHARS],
            "status": status,
            "duration_ms": round(duration_s * 1000),
            "failure_message": None,
            "command": command,
            "attempt": attempt,
            "no_report": True,
        }
    ]


def _command_entry(shown: str, attempt: int, exit_code: int | None) -> dict:
    """HZ-349: one attempt of one command and how it exited (None: it never
    finished), so a reader can tell a failed command from its passing rows."""
    return {"command": shown[:FLAKE_COMMAND_MAX_CHARS], "attempt": attempt, "exit_code": exit_code}


def _identity(row: dict) -> tuple:
    return (row.get("suite"), row.get("file"), row.get("test"))


def _flake_records(
    first: list[dict], second: list[dict], shown: str, first_output: str, rerun_output: str, fallback_name: str | None
) -> list[dict]:
    """One record per test the report shows failing first and passing on the
    rerun; with no named test, one record named fallback_name (parsed from
    the output) or, failing that, the command."""
    failed = {_identity(r) for r in first if r["status"] == "fail" and r["test"] != r["command"]}
    named = []
    for row in second:
        if row["status"] == "pass" and _identity(row) in failed and _identity(row) not in {_identity(n) for n in named}:
            named.append(row)
    base = {"command": shown[:FLAKE_COMMAND_MAX_CHARS], "first_output": first_output, "rerun_output": rerun_output}
    if named:
        return [
            {**base, "test": row["test"][:FLAKE_TEST_MAX_CHARS], "suite": row["suite"], "file": row["file"]}
            for row in named
        ]
    test = fallback_name or base["command"][:FLAKE_TEST_MAX_CHARS]
    return [{**base, "test": test, "suite": None, "file": None}]


def _playwright_chromium_installed() -> bool:
    """Filesystem-only probe for a downloaded Chromium build — no network,
    no browser launch, so detection itself stays fast and hermetic. This is
    deliberately a different failure mode from "npx/playwright not
    installed": a host can have the package but not the browser binary."""
    browsers_path = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    search_dirs = [Path(browsers_path)] if browsers_path else [Path.home() / ".cache" / "ms-playwright"]
    return any(d.is_dir() and any(d.glob("chromium-*")) for d in search_dirs)


# HZ-304: why a run with no check commands may still go ahead, as the server
# sends it (server/src/store.js CHECKS_WAIVER holds the same two strings).
# "no_checks": the owner marked the repo 'no checks' in Admin, with the PIN.
# "predates_enforcement": the item's implement ran before the repo was
# enforced, so its pre-merge and conflict runs are flagged, not blocked.
WAIVER_NO_CHECKS = "no_checks"
WAIVER_PREDATES_ENFORCEMENT = "predates_enforcement"
CHECKS_WAIVERS = (WAIVER_NO_CHECKS, WAIVER_PREDATES_ENFORCEMENT)
_WAIVER_NOTES = {
    WAIVER_NO_CHECKS: "marked 'no checks' in Admin",
    WAIVER_PREDATES_ENFORCEMENT: "item predates readiness enforcement",
}


def detect_check_commands(ws: Path, log=lambda *_: None) -> list[list[str]]:
    override = os.environ.get("FARM_CHECK_CMD")
    if override:
        return [["sh", "-c", override]]
    return _auto_detect(ws, log)


def _auto_detect(ws: Path, log=lambda *_: None) -> list[list[str]]:
    commands: list[list[str]] = []
    pkg = ws / "package.json"
    scripts: dict = {}
    if pkg.exists():
        try:
            scripts = json.loads(pkg.read_text()).get("scripts") or {}
        except (json.JSONDecodeError, OSError):
            scripts = {}
        test = scripts.get("test") or ""
        if test and "no test specified" not in test:
            if not (ws / "node_modules").exists():
                commands.append(["npm", "install", "--no-audit", "--no-fund"])
            commands.append(["npm", "test", "--silent"])
        if scripts.get("lint"):
            commands.append(["npm", "run", "lint", "--silent"])

    if scripts.get("test:e2e"):
        if not (ws / "e2e" / "package.json").exists():
            log("checks: test:e2e script present but e2e/package.json is missing — skipped")
        elif not shutil.which("npx"):
            log("checks: test:e2e detected but npx is not installed on this host — skipped")
        elif not _playwright_chromium_installed():
            log(
                "checks: test:e2e detected but Playwright's Chromium build isn't downloaded on this host — "
                "run `npx --prefix e2e playwright install chromium` once, then pushes will enforce it — skipped"
            )
        else:
            commands.append(["npm", "run", "test:e2e", "--silent"])

    pyproject = ws / "pyproject.toml"
    has_pytest = (
        (ws / "pytest.ini").exists()
        or (pyproject.exists() and "[tool.pytest" in pyproject.read_text())
        or ((ws / "tests").is_dir() and any((ws / "tests").glob("test_*.py")))
    )
    if has_pytest:
        commands.append([sys.executable, "-m", "pytest", "-q"])

    return commands


# ---- per-repo configured commands (HZ-245) ----
# A human sets a command per slot per repo in Admin; the server stores them
# and sends them with the task (implement, conflicts) or as --check-commands
# (pre-merge). Nothing on the farm writes them: an agent must not be able to
# change the commands that judge its own work. Each one runs exactly as
# stored via `sh -c`, the same trust level as FARM_CHECK_CMD.
# HZ-334: a slot holds one command per line. Each non-blank line is its own
# `sh -c` command with its own FARM_CHECK_TIMEOUT_S, in slot order then line
# order; nothing splits a line further. Only install line 1 is cached
# (HZ-249), so the dependency install belongs on that line.
# HZ-505: `screenshots` comes last, so the other slots keep their order. It
# never counts as "checks configured" on its own (HZ-304). HZ-506: its saved
# lines never run at all — the farm's own runner (farm/screenshot_runner.py)
# captures, so a repo can not swap in a runner of its own.
SCREENSHOTS_SLOT = "screenshots"
CHECK_SLOTS = ("install", "test", "lint", "e2e", SCREENSHOTS_SLOT)


def _configured_slots(configured) -> list[tuple[str, int, int, list[str]]]:
    """(slot, line_no, n_lines, argv) per non-blank line. line_no is the
    physical 1-based line, as the Admin editor shows it; n_lines counts the
    slot's non-blank lines."""
    if not isinstance(configured, dict):
        return []
    out = []
    for slot in CHECK_SLOTS:
        value = configured.get(slot)
        if not isinstance(value, str):
            continue
        lines = [(n, line) for n, line in enumerate(value.splitlines(), 1) if line.strip()]
        out.extend((slot, n, len(lines), ["sh", "-c", line]) for n, line in lines)
    return out


def configured_commands(configured) -> list[list[str]] | None:
    """The configured slots as argvs, in CHECK_SLOTS order, or None when
    nothing is configured. Blank (empty or whitespace-only) and non-string
    slots are skipped — and never back-filled by auto-detection: once any
    slot is set, only the set slots run."""
    commands = [argv for *_, argv in _configured_slots(configured)]
    return commands or None


def _resolve_labelled(
    ws: Path, configured, log
) -> tuple[list[list[str]], int | None, list[tuple[str, int, int] | None]]:
    """_resolve_tagged(), plus a (slot, line_no, n_lines) label per command
    (None for FARM_CHECK_CMD) for run_checks()'s messages and record."""
    override = os.environ.get("FARM_CHECK_CMD")
    if override:
        return [["sh", "-c", override]], None, [None]
    slots = _configured_slots(configured)
    # HZ-505: a screenshots command alone is not a check suite (HZ-304).
    if any(slot != SCREENSHOTS_SLOT for slot, *_ in slots):
        log(f"checks: using the {len(slots)} command(s) configured for this repo in Admin")
        # HZ-334: install line 1 only — the first install entry.
        install_at = next((i for i, (slot, *_) in enumerate(slots) if slot == "install"), None)
        return [argv for *_, argv in slots], install_at, [(slot, n, count) for slot, n, count, _ in slots]
    # HZ-304: no auto-detection here. A guessed command never runs until the
    # owner saves it in Admin; default_check_slots() is the only caller left.
    return [], None, []


def _resolve_tagged(ws: Path, configured, log) -> tuple[list[list[str]], int | None]:
    """resolve_check_commands(), plus the index of the install command in it
    (HZ-249: the only command the dependency cache wraps), or None. Tagged
    where the list is built, so a blank install slot can never make the cache
    wrap the test command. FARM_CHECK_CMD is one opaque command: no install.
    With several install lines, only the first is tagged (HZ-334)."""
    commands, install_at, _ = _resolve_labelled(ws, configured, log)
    return commands, install_at


def resolve_check_commands(ws: Path, configured=None, log=lambda *_: None) -> list[list[str]]:
    """What run_checks() runs: FARM_CHECK_CMD if set, else the repo's
    configured commands, else nothing (HZ-304)."""
    return _resolve_tagged(ws, configured, log)[0]


def default_check_slots(ws: Path) -> dict[str, str | None]:
    """Auto-detection labelled by slot, as Admin suggestions — the only use
    of auto-detection left (HZ-304). Detected on
    the hub clone, so it is a hint: a fresh workspace may differ (e.g. the
    install step depends on node_modules being absent). Two detected test
    commands (npm and pytest) share the test slot, joined by " · "."""
    slots: dict[str, list[str]] = {slot: [] for slot in CHECK_SLOTS}
    for cmd in _auto_detect(ws):
        if cmd[:2] == ["npm", "install"]:
            slots["install"].append(" ".join(cmd))
        elif cmd[:3] == ["npm", "run", "lint"]:
            slots["lint"].append(" ".join(cmd))
        elif cmd[:3] == ["npm", "run", "test:e2e"]:
            slots["e2e"].append(" ".join(cmd))
        elif cmd[1:3] == ["-m", "pytest"]:
            slots["test"].append("python " + " ".join(cmd[1:]))
        else:
            slots["test"].append(" ".join(cmd))
    return {slot: (" · ".join(cmds) or None) for slot, cmds in slots.items()}


# ---- the branch's own check scripts (HZ-349) ----
# HZ-245's commands load the scripts from main (`git show
# origin/main:scripts/checks/test.sh | bash`), so an item that changes one
# never runs its own version. HZ-425: "main" is the repo's default branch
# (workspaces.default_branch) — `origin/master:` on a repo whose default is
# master. When it did change one, run_checks() runs the
# branch's version too: after main's run, in the same slot, workspace and env,
# recorded as a separate "branch" run.
#
# HZ-406: the branch run is a gate too. SH-4 changed test.sh, every attempt
# recorded "branch: test.sh failed (exit 1)", the step still passed and the PR
# merged with failing tests. A failed branch command now fails the check
# after main's result (main's own failure is raised first), with HZ-327's one
# rerun. It fails closed: a timeout, a crash, no time left or a git error
# deciding what changed is a failure, never a pass.
BRANCH_SCRIPTS_DIR = "scripts/checks/"
RUN_LABEL_MAIN = "main"
RUN_LABEL_BRANCH = "branch"
BRANCH_GIT_TIMEOUT_S = 10
_SCRIPT_REF_SHAPE = r"\bgit\s+show\s+origin/{branch}:(scripts/checks/[\w./-]+)"
_SCRIPT_PATH = re.compile(r"scripts/checks/[\w./-]+")


def _main_script_ref(branch: str) -> re.Pattern:
    """`git show origin/<branch>:scripts/checks/<path>`. Tight on purpose: the
    exact shape owners write in Admin, and nothing else."""
    return re.compile(_SCRIPT_REF_SHAPE.format(branch=re.escape(branch)))


def _git_lines(ws: Path, *args: str) -> list[str]:
    return vcs_git.checks_git_lines(ws, *args, timeout=BRANCH_GIT_TIMEOUT_S)


def branch_script_changes(ws: Path, log) -> set[str]:
    """The paths under scripts/checks/ this workspace changed against its
    merge-base with origin/<default branch>: committed, uncommitted (the
    implement step checks unstaged work) and new untracked files. HZ-406: any
    git error raises CheckFailure — "can't tell" fails closed, it is never
    "nothing changed"."""
    default = default_branch(ws)
    try:
        base = _git_lines(ws, "merge-base", f"origin/{default}", "HEAD")[0]
        changed = set(_git_lines(ws, "diff", "--name-only", base, "--", BRANCH_SCRIPTS_DIR))
        changed |= set(_git_lines(ws, "ls-files", "--others", "--exclude-standard", "--", BRANCH_SCRIPTS_DIR))
        return changed
    except Exception as exc:  # noqa: BLE001 — any git error, empty output included, is "can't tell"
        log(f"checks: could not tell whether {BRANCH_SCRIPTS_DIR} changed ({type(exc).__name__}: {exc}) — failing closed")
        headline = f"could not tell whether {BRANCH_SCRIPTS_DIR} changed: {type(exc).__name__}"
        raise CheckFailure(
            f"{HEADLINE_PREFIX}{headline}", command=f"git diff origin/{default} -- {BRANCH_SCRIPTS_DIR}", tail=headline, headline=headline
        ) from exc


def loads_main_scripts(configured, branch: str = "main") -> bool:
    """HZ-406: whether any configured line loads a script with `git show
    origin/<branch>:scripts/checks/<path>` — the only shape branch_commands()
    runs a branch copy of. Without one there is no branch run to gate on, so
    run_checks() never asks git what changed (a repo with no origin/<branch>
    must not fail closed for a check it does not have)."""
    ref = _main_script_ref(branch)
    return any(ref.search(argv[2]) for _slot, _n, _count, argv in _configured_slots(configured))


def branch_commands(configured, changed: set[str], log=lambda *_: None, branch: str = "main"):
    """(commands, unchanged): commands is (slot, line_no, n_lines, argv,
    scripts) per configured line that loads a changed script from the default
    branch `branch`, in CHECK_SLOTS order, with each `git show
    origin/<branch>:<path>` rewritten to `cat <path>` (the worktree's copy) and
    everything else left as written. unchanged names the scripts other lines
    load that this branch did not change; those lines are not run again."""
    ref = _main_script_ref(branch)
    commands = []
    unchanged: list[str] = []
    for slot, line_no, n_lines, argv in _configured_slots(configured):
        line = argv[2]
        scripts = list(dict.fromkeys(_SCRIPT_PATH.findall(line)))
        if not scripts:
            continue
        if not changed.intersection(scripts):
            unchanged.extend(Path(s).name for s in scripts if Path(s).name not in unchanged)
            continue
        rewritten, count = ref.subn(r"cat \1", line)
        if not count:
            log(
                f"checks: the {slot} command names {BRANCH_SCRIPTS_DIR} but not as `git show origin/{branch}:<path>` — "
                "its branch version is not run separately"
            )
            continue
        commands.append((slot, line_no, n_lines, ["sh", "-c", rewritten], [Path(s).name for s in scripts]))
    return commands, unchanged


def _branch_note(scripts: list[str], outcome: str) -> str:
    return f"{RUN_LABEL_BRANCH}: {', '.join(scripts)} {outcome}"


def _budget_left(timeout_s: int, deadline: float | None) -> float:
    budget = float(timeout_s)
    if deadline is not None:
        budget = min(budget, deadline - time.monotonic())
    return budget


def _branch_failure(
    label: str,
    slot: str,
    shown: str,
    *,
    rows: list[dict],
    output: str,
    exit_code: int | None,
    secrets,
    reason: str = "failed",
    headline: str | None = None,
) -> CheckFailure:
    """HZ-406: a branch command's CheckFailure in main's message format — the
    HZ-373 headline, named `branch <script>`, then the command and the
    digest. `command` and `tail` are always set: premerge.py names the
    failing check from them."""
    redacted = redact(output, secrets)
    if headline is None:
        headline = failure_headline(rows, redacted, shown, label) or fallback_headline(label, redacted, exit_code, shown)
    headline = _cap_words(redact(headline, secrets), HEADLINE_MAX_CHARS)
    digest = failure_digest(redacted, DIGEST_MAX_CHARS - len(headline) - 1)
    # HZ-605: the failing tests, above the digest and the tail.
    block = failing_tests_block(rows, secrets=secrets)
    listed = f"{block}\n" if block else ""
    return CheckFailure(
        f"{HEADLINE_PREFIX}{headline}\n({RUN_LABEL_BRANCH} {slot} slot: {shown})\n{listed}{digest}".rstrip(),
        digest=digest,
        command=shown,
        tail=listed + (output_tail(redacted) or headline),
        reason=reason,
        headline=headline,
    )


def _run_branch_command(
    ws: Path,
    slot: str,
    argv: list[str],
    scripts: list[str],
    branch_run: dict,
    *,
    env: dict[str, str],
    timeout_s: int,
    deadline: float | None,
    secrets,
    flakes: list | None,
    log,
) -> tuple[str, CheckFailure | None]:
    """One branch command, recorded into branch_run: (its note's outcome,
    its CheckFailure or None). Never raises for the command's outcome."""
    shown = redact(" ".join(argv), secrets)
    label = f"{RUN_LABEL_BRANCH} {', '.join(scripts)}"

    def keep(rows: list[dict]) -> None:
        room = TEST_ROWS_MAX - len(branch_run["tests"])
        branch_run["tests"].extend(rows[: max(room, 0)])

    def did_not_finish(
        outcome: str, reason: str, duration: float, output: str = "", partial: list[dict] = ()
    ) -> tuple[str, CheckFailure]:
        # Fail closed: a command that did not finish is one failed row and a
        # failure — never a pass, never skipped. HZ-948: a timed-out one's
        # finished and cut-off tests (`partial`) replace that row.
        rows = _test_rows(list(partial), shown, 1, duration, attempt=1, secrets=secrets)
        keep(rows)
        branch_run["commands"].append(_command_entry(shown, 1, None))
        failure = _branch_failure(
            label, slot, shown, rows=rows if partial else [], output=output, exit_code=None, secrets=secrets,
            reason=reason, headline=f"{label} {outcome}",
        )
        return outcome, failure

    budget = _budget_left(timeout_s, deadline)
    if budget <= 0:
        return did_not_finish("failed (no time left in the check budget, not run)", "timed_out", 0.0)
    log(f"checks: running the branch's {slot} script: {shown}")
    since = time.time()
    started = time.monotonic()
    try:
        proc, junit = _attempt(argv, ws, budget, env, log)
    except subprocess.TimeoutExpired as exc:
        return did_not_finish(
            f"failed (timed out after {int(budget)}s)", "timed_out", time.monotonic() - started,
            partial=getattr(exc, "partial_rows", []),
        )
    except Exception as exc:  # noqa: BLE001 — could not run is a failure, never a pass
        detail = f"{type(exc).__name__}: {redact(str(exc), secrets)[:200]}"
        return did_not_finish(f"failed (could not run: {detail})", "failed", time.monotonic() - started, detail)
    duration = time.monotonic() - started
    # Never a silent 0: a signal-killed command with no report is one failed row.
    rows = _test_rows(junit, shown, proc.returncode, duration, attempt=1, secrets=secrets) or _test_rows(
        [], shown, 1, duration, attempt=1, secrets=secrets
    )
    keep(rows)
    branch_run["commands"].append(_command_entry(shown, 1, proc.returncode))
    verdict = "passed" if proc.returncode == 0 else f"failed (exit {proc.returncode})"
    if junit:
        passed = sum(1 for r in junit if r["status"] == "pass")
        outcome = f"{verdict}, {passed}/{len(junit)} tests passed"
    elif _workspace_reports(ws, since)[1]:
        # Gradle's UP-TO-DATE tasks keep main's XML untouched: those
        # results are main's, so they are never counted as the branch's.
        outcome = f"{verdict}, no new test reports — results reused from main's run, not counted here"
    else:
        outcome = f"{verdict}, no per-test reports"
    if proc.returncode == 0:
        return outcome, None

    output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    shown_exit, shown_rows = proc.returncode, rows
    # HZ-327's one rerun, as for main's commands. _should_rerun() takes
    # (index, install_at): passing 0 and 0 means "this is the install command",
    # which is never rerun; None means it is not.
    rerun_now = _should_rerun(proc.returncode, 0, 0 if slot == "install" else None, deadline)
    if rerun_now:
        rerun_now, why = _rerun_verdict(junit, label)
        log(why)
    if rerun_now:
        rerun_budget = _budget_left(timeout_s, deadline)
        rerun_started = time.monotonic()
        try:
            rerun, rerun_junit = _attempt(rerun_command(argv), ws, rerun_budget, env, log)
        except Exception as exc:  # noqa: BLE001 — a rerun that never finished proves nothing
            log(f"checks: the branch rerun of {shown} did not finish ({type(exc).__name__}) — the first failure stands")
        else:
            rerun_duration = time.monotonic() - rerun_started
            rerun_rows = _test_rows(
                rerun_junit, shown, rerun.returncode, rerun_duration, attempt=2, secrets=secrets
            ) or _test_rows([], shown, 1, rerun_duration, attempt=2, secrets=secrets)
            keep(rerun_rows)
            branch_run["commands"].append(_command_entry(shown, 2, rerun.returncode))
            rerun_output = ((rerun.stdout or "") + "\n" + (rerun.stderr or "")).strip()
            if rerun.returncode == 0:
                log(f"checks: {shown} failed then passed on rerun — recorded as flaky")
                if flakes is not None:
                    first_redacted = redact(output, secrets)
                    found = _flake_records(
                        rows,
                        rerun_rows,
                        shown,
                        _cap_tail(output_tail(first_redacted), FLAKE_OUTPUT_MAX_CHARS),
                        _cap_tail(output_tail(redact(rerun_output, secrets)), FLAKE_OUTPUT_MAX_CHARS),
                        flaky_test_name(first_redacted),
                    )
                    where = {key: branch_run[key] for key in ("check_run", "commit_sha", "tree_sha")}
                    flakes.extend({**flake, **where} for flake in found[: max(FLAKES_MAX - len(flakes), 0)])
                return f"{outcome}, then passed on rerun (flaky)", None
            outcome = f"{outcome}, failed again on rerun"
            shown_rows = rerun_rows
            if rerun_output:
                output, shown_exit = rerun_output, rerun.returncode
    failure = _branch_failure(label, slot, shown, rows=shown_rows, output=output, exit_code=shown_exit, secrets=secrets)
    return outcome, failure


def _run_branch_pass(
    ws: Path,
    configured,
    changed: set[str],
    *,
    env: dict[str, str],
    timeout_s: int,
    deadline: float | None,
    commit_sha,
    tree_sha,
    secrets,
    branch_notes: list | None,
    log,
    flakes: list | None = None,
    branch: str = "main",
    login_env_for=None,
    hold=None,
) -> tuple[dict | None, CheckFailure | None]:
    """Runs branch_commands() and returns (their run as a test_runs entry
    labelled "branch" with its own check_run id, or None when no command
    qualifies; the first branch CheckFailure, or None).

    HZ-406: each command passes or fails like one of main's — a non-zero exit
    is rerun once, and a rerun that passes is a flake in `flakes`. A timeout,
    a crash or a spent deadline is a failure. Every command still runs after
    the first failure, for evidence; only the first is returned.

    hold (HZ-574) is run_checks()'s check_slots.SlotHold: each command names
    its slot in the holder record. None names nothing."""
    commands, unchanged = branch_commands(configured, changed, log, branch)
    if not commands:
        return None, None
    branch_run = {
        "check_run": uuid.uuid4().hex,
        "label": RUN_LABEL_BRANCH,
        "commit_sha": commit_sha,
        "tree_sha": tree_sha,
        "tests": [],
        "commands": [],
    }
    notes: list[str] = []
    first_failure = None
    for slot, _line_no, _n_lines, argv, scripts in commands:
        if hold is not None:
            hold.set_label(f"{RUN_LABEL_BRANCH} {slot} slot")
        outcome, failure = _run_branch_command(
            ws,
            slot,
            argv,
            scripts,
            branch_run,
            env=login_env_for(slot) if login_env_for else env,
            timeout_s=timeout_s,
            deadline=deadline,
            secrets=secrets,
            flakes=flakes,
            log=log,
        )
        if first_failure is None:
            first_failure = failure
        notes.append(_branch_note(scripts, outcome))
        log(f"checks: {notes[-1]}")
    if unchanged:
        notes.append(f"{RUN_LABEL_BRANCH}: not re-run, unchanged on this branch: {', '.join(unchanged)}")
    if branch_notes is not None:
        branch_notes.extend(notes)
    return branch_run, first_failure


# HZ-494: the slots whose commands get the repo's test-login values. Not
# install (every dependency's lifecycle script would see them) and not lint.
# HZ-506: screenshots, whose runner sends them on `login: true` shots only.
LOGIN_ENV_SLOTS = frozenset({"test", "e2e", SCREENSHOTS_SLOT})


def _login_env_for(env: dict[str, str], login_values: dict[str, str]):
    """slot -> the env a command in that slot runs under. FARM_CHECK_CMD
    (slot None) is one opaque command standing in for all of them, so it
    gets the values too."""
    with_login = {**env, **login_values}

    def env_for(slot: str | None) -> dict[str, str]:
        return with_login if login_values and (slot is None or slot in LOGIN_ENV_SLOTS) else env

    return env_for


def _venv_bin_dir(executable=None, prefix=None, base_prefix=None):
    """The venv's `bin` dir for the current interpreter, or None when this
    process is not in a venv. A plain symlink to a venv interpreter does
    not count: Python resolves its prefix from the invoked path, so a
    `python` symlink outside the venv resolves to the system prefix and
    misses the venv's packages — the executable must be run by its venv
    path, as farmd itself is."""
    exe = Path(executable or sys.executable)
    if (prefix or sys.prefix) == (base_prefix or sys.base_prefix):
        return None
    bin_dir = exe.parent
    if (bin_dir / "python").exists():
        return bin_dir
    return None


def _check_env() -> dict[str, str]:
    """The environment the check commands run under.

    Until HZ-144 the subprocess had no `env=` at all, so the checked repo's
    own test process inherited everything farmd or the step agent held. The
    checked repo is Horizon itself, and Horizon's suite asserts the farm's
    capacity defaults — so setting FARM_MAX_EPHEMERAL=6 in
    /etc/horizon/farm.env on 30 Sept 2026 failed every implement run's pytest
    on `assert farmd.MAX_EPHEMERAL == 4`. Operational tuning of the farm must
    not reach the tests the farm runs. This is the seam that enforces that,
    and the only one that can: FARM_MAX_CONCURRENT_CHECKS has to survive as
    far as run_checks() itself, which executes inside the agent session.

    FARM_IN_CHECKS is added rather than removed — it marks the child as
    already being inside a capacity slot, which is what makes nested acquisition
    a structural no-op instead of a deadlock (see farm/check_slots.py).
    Everything else is passed through: the inner suite needs FARM_HOME,
    FARM_CLAUDE_BIN and PATH, so this is an explicit denylist, never a
    "drop every FARM_*".
    """
    env = {k: v for k, v in os.environ.items() if k not in config.CHECK_SUBPROCESS_SCRUB}
    # The farm venv's bin first: a check command such as `python -m pytest
    # -q` must resolve `python` to this venv's interpreter, which carries
    # the farm dependencies. The host PATH cannot be relied on for that:
    # on this devvm Chef restores /usr/local/bin/python to a dangling
    # symlink, and a shim in a user's home only exists on that box. The
    # running farmd's own interpreter is the venv's, so its bin dir is
    # the one to prepend here, and only when this process is in a venv.
    venv_bin = _venv_bin_dir()
    if venv_bin is not None:
        parts = env.get("PATH", "").split(os.pathsep) if env.get("PATH") else []
        if str(venv_bin) not in parts:
            env["PATH"] = os.pathsep.join([str(venv_bin), *parts])
    env[check_slots.IN_CHECKS_ENV] = "1"
    # Checks are never interactive. Older test runners decide watch mode from
    # CI alone, not from a TTY: FinTekkers/ui-service's vitest 0.34 hung in
    # watch mode until the 600 s timeout even with stdin on /dev/null (US-191,
    # 2026-10-02). An explicit CI from the environment is kept.
    env.setdefault("CI", "1")
    return env


def _screenshots_preflight(ws: Path, log) -> tuple[dict, str, "screenshots_config.Config | None"]:
    """HZ-505: validate the workspace's own .horizon/screenshots.json before
    anything runs. Returns (the metrics record's entry, the summary line, the
    config or None). A bad file raises CheckFailure with one headline naming
    the bad field. Nothing from the file runs here: validation only reads it."""
    try:
        cfg = screenshots_config.load_config(ws)
    except screenshots_config.ConfigError as exc:
        headline = screenshots_config.headline(exc)
        log(f"checks: {headline} — failing the check; nothing runs")
        raise CheckFailure(
            f"{HEADLINE_PREFIX}{headline}", command=screenshots_config.CONFIG_PATH, tail=headline, headline=headline
        ) from None
    if cfg is None:
        note = f"{SCREENSHOTS_SLOT}: skipped (no {screenshots_config.CONFIG_PATH})"
        log(f"checks: {SCREENSHOTS_SLOT} slot — no {screenshots_config.CONFIG_PATH} — skipped")
        return {"skipped": "no config"}, note, None
    shots = cfg.shots
    note = f"{SCREENSHOTS_SLOT}: {len(shots)} shot(s) in {screenshots_config.CONFIG_PATH}"
    log(f"checks: {SCREENSHOTS_SLOT} slot — {len(shots)} shot(s) in {screenshots_config.CONFIG_PATH}")
    return {"shots": len(shots)}, note, cfg


def _set_screenshots_notes(summary_notes: list | None, notes: list[str]) -> None:
    """The slot's lines in summary_notes: later lines replace earlier ones (a
    fix loop runs the checks again into the same list)."""
    if summary_notes is None:
        return
    summary_notes[:] = [n for n in summary_notes if not n.startswith(f"{SCREENSHOTS_SLOT}: ")]
    summary_notes.extend(notes)


def _capture_screenshots(ws: Path, cfg, *, env, login_values, secrets, deadline, log) -> dict:
    """HZ-506: run the farm's capture runner for the workspace's config.
    Returns the manifest; raises CheckFailure when the run as a whole could
    not capture. A shot that timed out or failed does not fail the check."""
    try:
        why = screenshot_runner.preflight(ws, cfg)
        if why:
            raise screenshot_runner.CaptureFailed(why)
        return screenshot_runner.capture(
            ws, cfg, env=env, login_values=login_values, secrets=secrets, deadline=deadline, log=log
        )
    except screenshot_runner.CaptureFailed as exc:
        headline, tail = redact(f"{SCREENSHOTS_SLOT}: {exc.headline}", secrets), redact(exc.tail, secrets)
    except Exception as exc:  # noqa: BLE001 — fails closed, like the branch run
        headline, tail = f"{SCREENSHOTS_SLOT}: the capture runner crashed ({type(exc).__name__})", ""
    log(f"checks: {headline} — failing the check")
    message = f"{HEADLINE_PREFIX}{headline}" + (f"\n{tail}" if tail else "")
    raise CheckFailure(message, tail, command=SCREENSHOTS_SLOT, tail=tail or headline, headline=headline)


def _holder_label(label) -> str:
    """HZ-574: what the holder record says a command is, from its slot label
    alone: "test slot, line 2" when the slot has several lines, "test slot"
    when it has one, and "FARM_CHECK_CMD" for the env-var command."""
    if not label:
        return "FARM_CHECK_CMD"
    return f"{label[0]} slot, line {label[1]}" if label[2] > 1 else f"{label[0]} slot"


def _select_lines(ws: Path, commands, labels, install_at, base: str | None, log):
    """HZ-1084: drops the check lines the workspace's diff cannot affect
    (farm/suite_select.py). Returns (commands, labels, install_at,
    suites_by_line, selection); suites_by_line holds each kept line's
    HORIZON_SUITES value or None. FARM_CHECK_CMD (label None) always runs, and
    so does every line when the selection would keep none."""
    if os.environ.get(suite_select.KILL_SWITCH_ENV) == "0":
        selection, suite_map = suite_select.Selection(True, f"{suite_select.KILL_SWITCH_ENV}=0"), None
    else:
        selection, suite_map = suite_select.select_for_workspace(ws, base)
    for line in suite_select.log_lines(selection):
        log(line)
    suites_by_line: list[str | None] = [None] * len(commands)
    if suite_map is None:
        return commands, labels, install_at, suites_by_line, selection
    kept = []
    for index, cmd in enumerate(commands):
        if labels[index] is None:
            kept.append(index)
            continue
        keep, suites, why = suite_select.line_plan(suite_map, selection, cmd[2])
        if not selection.full or suite_select.line_key(suite_map, cmd[2]) is None:
            log(f"checks: {_holder_label(labels[index])} {why}")
        if keep:
            kept.append(index)
            suites_by_line[index] = suites
    if not kept:
        log("checks: the selection kept no check line — running every line")
        return commands, labels, install_at, [None] * len(commands), selection
    return (
        [commands[i] for i in kept],
        [labels[i] for i in kept],
        kept.index(install_at) if install_at in kept else None,
        [suites_by_line[i] for i in kept],
        selection,
    )


def _suite_names(ws: Path):
    """The workspace's map for naming failed suites, or None."""
    try:
        return suite_select.load_map(ws)
    except suite_select.MapError:
        return None


def _failed_suites_of(suite_map, cmd: list[str], output: str, label) -> list[str]:
    """HZ-1084: the suites a failing line stands for: run-suites.mjs's
    `Failed suites:` list, else the suites of the line's map key, else its
    slot (or command label)."""
    named = suite_select.failed_suites(output)
    if named:
        return named
    key = suite_select.line_key(suite_map, cmd[-1]) if suite_map is not None else None
    if key is not None:
        return [s.name for s in suite_map.suites.values() if s.line == key]
    return [label[0] if label else _command_label(" ".join(cmd))]


@contextlib.contextmanager
def _check_slot_or_fail(*, log, **kwargs):
    """check_slots.check_slot(), with HZ-571's fail-closed memory wait turned
    into a "timed_out" CheckFailure: nothing ran, and the caller handles it
    like any other check timeout (pre-merge reports timed_out, the step
    checkpoints and retries)."""
    try:
        with check_slots.check_slot(log=log, **kwargs) as slot:
            yield slot
    except check_slots.MemoryWaitExpired as exc:
        message = f"checks did not start: {exc}"
        log(f"checks: {message}")
        # `from exc` (HZ-585): pre-merge tells this wait apart by the cause.
        raise CheckFailure(message, reason="timed_out", headline=message) from exc


def _run_checks_unguarded(
    ws: Path,
    log=print,
    *,
    run_id=None,
    item_id=None,
    caller: str = "step_agent",
    deadline: float | None = None,
    child_env: dict[str, str] | None = None,
    on_slot_event=None,
    configured=None,
    cancel=None,
    repo: str | None = None,
    checks_waiver: str | None = None,
    flakes: list | None = None,
    test_runs: list | None = None,
    branch_notes: list | None = None,
    branch_gate: bool = True,
    test_env_file: str | None = None,
    summary_notes: list | None = None,
    capture_screenshots: bool = False,
    always_rerun: bool = False,
    slot_policy: check_slots.SlotPolicy | None = None,
    only_slot: str | None = None,
    check_scope: str = "full",
    select_suites: bool = False,
    suite_base: str | None = None,
    keep_going: bool = False,
) -> str:
    """Returns a short human-readable note; raises CheckFailure on failure.

    HZ-304: "no green, no push" means an actual green on every path. No
    commands at all raises "no check commands configured for <repo>", and a
    run where every runner was missing raises too, both reason "none_ran".
    (This replaced HZ-154's require_ran, which only some callers set.)

    checks_waiver (HZ-304) is one of CHECKS_WAIVERS, as the server sent it.
    It matters only when there are no commands: the run then returns a
    "checks waived for <repo>: ..." note, runs nothing and records nothing.
    That note is not a pass, so check_record never turns it into evidence.
    Configured commands always run, waiver or not. Any other value is no
    waiver.

    run_id/item_id/caller only label the metrics record (and the waiting
    marker on /farm/status) — they never change what runs.

    deadline (HZ-183) is a time.monotonic() value bounding the WHOLE run.
    FARM_CHECK_TIMEOUT_S bounds each command on its own, so three commands
    could otherwise take three times the caller's budget; with a deadline each
    command gets whatever is left, and a spent budget is a "timed_out"
    CheckFailure rather than a silent overrun.

    child_env (HZ-183) is laid over the check commands' environment only —
    the pre-merge run uses it to give the PR's suites a throwaway FARM_HOME
    while this process (its slot, its metrics record) stays on the real one.

    on_slot_event (HZ-227) is check_slots.check_slot()'s on_event: it hears
    when this run queues for a slot and when it gets one.

    configured (HZ-245) is the repo's {install,test,lint,e2e,screenshots}
    commands as the server sent them; see resolve_check_commands(). None
    means no commands (HZ-304: see checks_waiver above).

    cancel (HZ-256) is passed to check_slots.check_slot(): setting it ends a
    slot wait with check_slots.WaitCancelled. None keeps today's behaviour.

    slot_policy (HZ-585) is a check_slots.SlotPolicy, passed to check_slot()
    for how the wait behaves. Its on_held(hold) is called once the slot is
    held (any mode), and its budget_s, when set, caps `deadline` at budget_s
    from that moment, so queueing never eats the run's budget. A policy that
    does not fail open lets check_slots.SlotWaitExpired out of here. Only the
    pre-merge run passes one; None keeps today's behaviour.

    repo (HZ-249) is the owner/name whose dependency cache the install
    command may restore from and save to (farm/dep_cache.py). None — or
    FARM_DEP_CACHE=0, or a nested run inside a check — runs the install
    exactly as before, with no cache I/O at all.

    flakes and test_runs (HZ-327) are the caller's lists to record into;
    None records nothing. A command that exits non-zero is rerun once (see
    _should_rerun()); when the rerun passes, the check passes and one record
    per flaky test goes into `flakes` (both outputs redacted and capped). A
    failed rerun raises CheckFailure exactly as a first failure did. One dict
    per run goes into `test_runs`: {check_run, commit_sha, tree_sha, tests},
    tests being one row per test from any JUnit XML the commands wrote to
    HORIZON_TEST_REPORT_DIR, or one row per command that wrote none. It is
    appended whether the run passed or failed.

    HZ-349: each entry is labelled "main" and also carries `commands`, one
    {command, attempt, exit_code} per attempt. When the workspace changed a
    file under scripts/checks/, the branch's version of the configured
    commands then runs (_run_branch_pass): after main's run, in this same
    slot, workspace and env, appended to test_runs as a separate "branch"
    entry, with one line per command in `branch_notes`.

    HZ-406: the branch run decides too. Main's CheckFailure is raised first;
    else a failed branch command raises its own CheckFailure, headlined
    `branch <script> ...`, and no pass note is returned (so check_record
    records no pass). It fails closed: a timeout, a crash, no time left or a
    git error deciding what changed all raise. It runs whether or not
    test_runs is given. branch_gate=False skips it: validate.py checks main
    itself, where the branch is main by definition.

    test_env_file (HZ-494) is the host path of the repo's test-login env
    file, as the server sent it. It is read now, before the slot wait; a
    missing, unreadable or malformed file raises a CheckFailure naming the
    path, and nothing runs. Its values reach the test and e2e commands only
    (never install or lint, never os.environ), and every value is redacted
    from every output, whatever its name. None runs exactly as before.

    HZ-505: first of all, on every path (waived and FARM_CHECK_CMD too), the
    workspace's own .horizon/screenshots.json is validated. A bad file raises
    a CheckFailure whose headline names the bad field, and nothing runs. With
    no file the screenshots slot is skipped: its saved lines do not run. Its
    outcome goes into the metrics record under "screenshots", and its line
    into summary_notes (the caller's list; None records nothing), once.

    HZ-506: the screenshots slot's saved lines never run, config or not.
    capture_screenshots=True (the implement step only) runs the farm's own
    runner (farm/screenshot_runner.py) for a valid config, after every main
    command passed, in this slot and under this run's budget. Its counts
    replace the record's "screenshots" entry and its summary line the
    preflight one. A shot that timed out or failed is marked in the manifest
    and does not fail the check; a missing worker or browser, an outputDir
    git does not ignore, or a `serve` that never became ready does.

    HZ-507: when any shot is not ok, its summary line is instead one line per
    such shot (screenshots_failure_lines); the counts stay in the runner log.

    always_rerun=True (HZ-590: farm/base_check.py's run on the default
    branch) reruns a failed command even when HZ-589 would skip it: a test
    that fails there must fail twice before an item pauses on it.

    only_slot (HZ-750: a fix round's targeted run) runs that Admin slot's
    commands alone: no install, no other slot, no branch run and no
    screenshot capture. Install is safe to skip because the workspace keeps
    last round's, and a fix that changed a dependency manifest never gets a
    targeted run (farm/targeted_checks.py). Its failing tests reach the
    commands through child_env's FAILED_TESTS_ENV only. check_scope
    ("full" or "targeted") labels the metrics record, beside the run's
    duration_s and, for a targeted run, targeted_tests.

    select_suites (HZ-1084: the implement step, its fix rounds and
    pre-merge) drops the Admin lines the workspace's diff cannot affect, per
    its checks-map.json (_select_lines, farm/suite_select.py), and gives the
    kept `npm test` line HORIZON_SUITES. It diffs against suite_base, or the
    merge-base with origin/<default branch> when None. Anything it can't
    decide runs every line; the step log names each suite run or skipped and
    why, and the metrics record keeps it under "suites". A targeted run never
    selects. HORIZON_SUITES never reaches a command otherwise.

    keep_going (HZ-1084: validate.py --full-suite) runs every line even after
    one fails or times out, then raises the first failure with
    `failed_suites` naming every failed suite.
    """
    screenshots, screenshots_note, screenshots_cfg = _screenshots_preflight(ws, log)
    _set_screenshots_notes(summary_notes, [screenshots_note])
    if isinstance(configured, dict):
        saved = configured.get(SCREENSHOTS_SLOT)
        if isinstance(saved, str) and saved.strip():
            log(f"checks: {SCREENSHOTS_SLOT} slot — saved command lines are ignored; the farm's runner captures")
        configured = {slot: value for slot, value in configured.items() if slot != SCREENSHOTS_SLOT}
    commands, install_at, labels = _resolve_labelled(ws, configured, log)
    if only_slot is not None:
        kept = [i for i, label in enumerate(labels) if label and label[0] == only_slot]
        if not kept:
            message = f"no {only_slot} slot command to run for a targeted run"
            log(f"checks: {message}")
            raise CheckFailure(message, reason="none_ran")
        commands, labels, install_at = [commands[i] for i in kept], [labels[i] for i in kept], None
        branch_gate, capture_screenshots = False, False
        log(f"checks: targeted run — the {only_slot} slot only, {len(commands)} command(s)")
    suites_by_line: list[str | None] = [None] * len(commands)
    selection = None
    if select_suites and only_slot is None and commands:
        commands, labels, install_at, suites_by_line, selection = _select_lines(
            ws, commands, labels, install_at, suite_base, log
        )
    if not commands:
        shown_repo = repo or "this repo"
        if checks_waiver in CHECKS_WAIVERS:
            note = f"checks waived for {shown_repo}: {_WAIVER_NOTES[checks_waiver]}"
            log(f"checks: {note}")
            return note
        message = f"no check commands configured for {shown_repo}"
        log(f"checks: {message} — set them in Admin, or mark the repo 'no checks'")
        raise CheckFailure(message, reason="none_ran")

    login_values: dict[str, str] = {}
    if test_env_file:
        try:
            login_values = login_env.load_login_env(test_env_file, workspace=ws)
        except login_env.LoginEnvError as exc:
            message = str(exc)
            log(f"checks: {message} — failing the check; logged-in coverage is never skipped")
            raise CheckFailure(
                message, message, command=login_env.COMMAND_LABEL, tail=message, headline=message
            ) from None
        log(f"checks: loaded {len(login_values)} variable(s) from {login_env.COMMAND_LABEL} {test_env_file}")

    # The slot is taken OUTSIDE the timeout read below, which is the whole
    # point: FARM_CHECK_TIMEOUT_S is the budget for *running* the checks, and
    # queueing for a slot must not eat it (HZ-144 guardrail 2). That holds by
    # construction here, not by arithmetic — every clock this function starts
    # begins after the `with`.
    with contextlib.ExitStack() as scope:
        hold = scope.enter_context(
            _check_slot_or_fail(
                log=log,
                run_id=run_id,
                item_id=item_id,
                caller=caller,
                on_event=on_slot_event,
                cancel=cancel,
                policy=slot_policy,
            )
        )
        if slot_policy is not None:
            if slot_policy.budget_s is not None:
                granted_deadline = time.monotonic() + slot_policy.budget_s
                deadline = granted_deadline if deadline is None else min(deadline, granted_deadline)
            if slot_policy.on_held is not None:
                slot_policy.on_held(hold)
        timeout_s = int(os.environ.get("FARM_CHECK_TIMEOUT_S", "600"))
        record = check_metrics.new_record(
            run_id=run_id, item_id=item_id, caller=caller, slot=hold, repo=repo, scope=check_scope
        )
        run_started = time.monotonic()
        record[SCREENSHOTS_SLOT] = screenshots
        if selection is not None:
            record["suites"] = selection.record()
        env = {**_check_env(), **(child_env or {})}
        # HZ-1084: set per selected line below, never inherited.
        env.pop(suite_select.SUITES_ENV, None)
        # A scratch worktree (pre-merge, base check) has no farm/.venv, so
        # the server tests' interpreter resolver fails loud there. Point
        # it at this process's own venv interpreter through its escape
        # hatch, only when the workspace has no venv of its own and no
        # value was already set: a workspace venv still wins.
        if (
            "FARM_TEST_PYTHON" not in env
            and _venv_bin_dir() is not None
            and not (Path(ws) / "farm" / ".venv" / "bin" / "python").exists()
        ):
            env["FARM_TEST_PYTHON"] = sys.executable
        if only_slot is not None:
            record["targeted_tests"] = len(env.get(FAILED_TESTS_ENV, "").splitlines())
        # HZ-569: every process the commands start carries this run's tag and
        # is reaped when the run leaves the slot — pass, fail, timeout or
        # crash. Runs after the outcome is final and never changes it.
        # HZ-1091: the commands' TMPDIR/TMP/TEMP is a dir of this run's own,
        # removed when the run ends. Entered first so it exits last: the
        # run's processes are reaped before their temp dir is deleted.
        run_tmp = scope.enter_context(run_reaper.run_tmp_scope(env, log=log))
        run_tmp.bind(
            scope.enter_context(run_reaper.run_scope(env, item_id=item_id, caller=caller, worktree=ws, prefix="chk", log=log))
        )
        # Host-wide free memory at each command boundary; the minimum is what
        # the record keeps. See farm/check_metrics.py on why this and not
        # ru_maxrss, and on the resolution this sampling rate gives up.
        mem_samples = [check_metrics.mem_available_kb()]
        ran = 0
        recording = flakes is not None or test_runs is not None
        commit_sha, tree_sha = (
            check_record.tested_commit(ws, RECORD_SNAPSHOT_TIMEOUT_S, log) if recording else (None, None)
        )
        check_run = {
            "check_run": uuid.uuid4().hex,
            "label": RUN_LABEL_MAIN,
            "commit_sha": commit_sha,
            "tree_sha": tree_sha,
            "tests": [],
            "commands": [],
        }
        # HZ-494: every login value is a secret, whatever its name.
        secrets = {**secret_values({**os.environ, **env}), **{f"login_env:{k}": v for k, v in login_values.items()}}
        login_env_for = _login_env_for(env, login_values)

        def line_env(index: int, label) -> dict[str, str]:
            line = login_env_for(label[0] if label else None)
            suites = suites_by_line[index]
            return line if suites is None else {**line, suite_select.SUITES_ENV: suites}

        # HZ-1084: keep_going's failures, the first raised after the last line.
        kept_failures: list[CheckFailure] = []
        failed_names: list[str] = []
        names_map = _suite_names(ws) if keep_going else None

        def keep_rows(rows: list[dict]) -> None:
            room = TEST_ROWS_MAX - len(check_run["tests"])
            if len(rows) > room:
                log(f"checks: over {TEST_ROWS_MAX} test results in one run — the rest are not recorded")
            check_run["tests"].extend(rows[: max(room, 0)])

        main_failure = None
        try:
            for index, cmd in enumerate(commands):
                # HZ-494: redacted from the start — a command line may carry
                # a login value, and `shown` reaches the log and every message.
                raw_shown = " ".join(cmd)
                shown = redact(raw_shown, secrets)
                label = labels[index]
                # HZ-334: "test slot, line 2: " only when the slot has several
                # lines, so a single-line slot's messages are as before.
                line_label = f"{label[0]} slot, line {label[1]}: " if label and label[2] > 1 else ""
                entry = {"slot": label[0], "line": label[1]} if label else {}
                # HZ-574: Farm health shows the slot label, never the command
                # line, which may carry a login value.
                hold.set_label(_holder_label(label))
                cache = None
                if index == install_at:
                    if repo and config.dep_cache_enabled() and not os.environ.get(check_slots.IN_CHECKS_ENV):
                        cache = dep_cache.InstallRun(repo, ws, raw_shown, env, log)
                        record["install"] = cache.info
                        # Before the budget below is computed, so restore
                        # time comes out of this command's share.
                        left = float(timeout_s) if deadline is None else min(timeout_s, deadline - time.monotonic())
                        cache.before(left)
                    else:
                        record["install"] = dep_cache.off_info()
                budget = float(timeout_s)
                if deadline is not None:
                    budget = min(budget, deadline - time.monotonic())
                    if budget <= 0:
                        record["outcome"] = "timeout"
                        raise CheckFailure(
                            f"repo checks ran out of time before: {line_label}{shown}", command=shown, reason="timed_out"
                        )
                log(f"checks: running {shown}")
                started = time.monotonic()
                try:
                    proc, junit = _attempt(cmd, ws, budget, line_env(index, label), log)
                except FileNotFoundError:
                    record["commands"].append({"cmd": shown, **entry, "skipped": "runner not installed"})
                    log(f"checks: {cmd[0]} is not installed on the farm host — skipped")
                    continue
                except subprocess.TimeoutExpired as exc:
                    duration = time.monotonic() - started
                    record["commands"].append(
                        {"cmd": shown, **entry, "duration_s": round(duration, 1), "timed_out": True}
                    )
                    safe_shown = redact(shown, secrets)
                    check_run["commands"].append(_command_entry(safe_shown, 1, None))
                    record["outcome"] = "timeout"
                    # HZ-948: the tests that finished before the kill, and the
                    # one it cut off. Signal-killed, so no report stores nothing.
                    partial = getattr(exc, "partial_rows", [])
                    timed_out_rows = _test_rows(partial, safe_shown, -signal.SIGKILL, duration, attempt=1, secrets=secrets)
                    keep_rows(timed_out_rows)
                    block = failing_tests_block(timed_out_rows, secrets=secrets)
                    timed_out = CheckFailure(
                        f"repo checks timed out after {int(budget)}s: {line_label}{shown}" + (f"\n{block}" if block else ""),
                        command=shown,
                        tail=block,
                        reason="timed_out",
                        failed_tests=[row for row in partial if row.get("status") == "fail"],
                    )
                    if keep_going:
                        kept_failures.append(timed_out)
                        failed_names.extend(_failed_suites_of(names_map, cmd, "", label))
                        continue
                    raise timed_out from exc
                finally:
                    mem_samples.append(check_metrics.mem_available_kb())
                duration = time.monotonic() - started
                record["commands"].append(
                    {
                        "cmd": shown,
                        **entry,
                        "duration_s": round(duration, 1),
                        "returncode": proc.returncode,
                    }
                )
                if cache is not None:
                    # Straight after install, before test/lint/e2e can touch
                    # node_modules — see InstallRun.after().
                    cache.after(proc.returncode, duration, deadline)
                elif index == install_at:
                    record["install"]["duration_s"] = round(duration, 1)
                safe_shown = redact(shown, secrets)
                check_run["commands"].append(_command_entry(safe_shown, 1, proc.returncode))
                first_rows = _test_rows(junit, safe_shown, proc.returncode, duration, attempt=1, secrets=secrets)
                keep_rows(first_rows)
                if proc.returncode != 0:
                    output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
                    # HZ-373: the exit code of the run whose output is shown.
                    shown_exit = proc.returncode
                    # classify_failure keeps reading the raw last 400 chars, NOT
                    # the digest: its signatures and the backfilled history were
                    # both built on that input, and a different one would shift
                    # the metrics without any real change behind it.
                    record["outcome"] = check_metrics.classify_failure(output[-400:], proc.returncode)
                    # Set only when a rerun ran and failed too: its results
                    # then name what failed. Else the first run's do.
                    rerun_rows = None
                    rerun_now = _should_rerun(proc.returncode, index, install_at, deadline)
                    if rerun_now and not always_rerun:
                        # HZ-589: an all-assertion failure would repeat.
                        rerun_now, why = _rerun_verdict(junit, label[0] if label else _command_label(safe_shown))
                        log(why)
                        if not rerun_now:
                            record["commands"][-1]["rerun"] = {"skipped": "failed on assertions"}
                    # HZ-590: the raw rows of the attempt whose result stands.
                    final_junit = junit
                    if rerun_now:
                        # HZ-327: straight away, same command (narrowed where
                        # the runner allows), same workspace, same tree —
                        # nothing runs in between.
                        again = rerun_command(cmd)
                        rerun_budget = float(timeout_s)
                        if deadline is not None:
                            rerun_budget = min(rerun_budget, deadline - time.monotonic())
                        rerun_started = time.monotonic()
                        rerun = None
                        try:
                            rerun, rerun_junit = _attempt(again, ws, rerun_budget, line_env(index, label), log)
                        except FileNotFoundError:
                            record["commands"][-1]["rerun"] = {"skipped": "runner not installed"}
                        except subprocess.TimeoutExpired:
                            # Still a real failure: the first run failed, and
                            # a rerun that never finished proves nothing.
                            record["commands"][-1]["rerun"] = {
                                "duration_s": round(time.monotonic() - rerun_started, 1),
                                "timed_out": True,
                            }
                        finally:
                            mem_samples.append(check_metrics.mem_available_kb())
                        if rerun is not None:
                            rerun_duration = time.monotonic() - rerun_started
                            record["commands"][-1]["rerun"] = {
                                "duration_s": round(rerun_duration, 1),
                                "returncode": rerun.returncode,
                            }
                            check_run["commands"].append(_command_entry(safe_shown, 2, rerun.returncode))
                            rerun_rows = _test_rows(
                                rerun_junit, safe_shown, rerun.returncode, rerun_duration, attempt=2, secrets=secrets
                            )
                            keep_rows(rerun_rows)
                            final_junit = rerun_junit
                            rerun_output = ((rerun.stdout or "") + "\n" + (rerun.stderr or "")).strip()
                            if rerun.returncode == 0:
                                record["flake"] = True
                                log(f"checks: {safe_shown} failed then passed on rerun — recorded as flaky")
                                if flakes is not None:
                                    first_redacted = redact(output, secrets)
                                    found = _flake_records(
                                        first_rows,
                                        rerun_rows,
                                        safe_shown,
                                        _cap_tail(output_tail(first_redacted), FLAKE_OUTPUT_MAX_CHARS),
                                        _cap_tail(output_tail(redact(rerun_output, secrets)), FLAKE_OUTPUT_MAX_CHARS),
                                        flaky_test_name(first_redacted),
                                    )
                                    where = {"check_run": check_run["check_run"], "commit_sha": commit_sha, "tree_sha": tree_sha}
                                    flakes.extend({**flake, **where} for flake in found[: max(FLAKES_MAX - len(flakes), 0)])
                                ran += 1
                                continue
                            if rerun_output:
                                output = rerun_output
                                shown_exit = rerun.returncode
                    # Redacted against the farm's own environment too, not just
                    # the scrubbed check env: a test can still print a farm
                    # secret it read some other way.
                    redacted = redact(output, secrets)
                    shown = redact(shown, secrets)
                    # HZ-366: JUnit titles come from the raw report, so the
                    # headline is redacted again on its own. HZ-373: named by
                    # the slot, and never missing — see fallback_headline().
                    slot = label[0] if label else _command_label(shown)
                    shown_rows = rerun_rows if rerun_rows is not None else first_rows
                    headline = failure_headline(shown_rows, redacted, shown, slot) or fallback_headline(
                        slot, redacted, shown_exit, shown
                    )
                    headline = _cap_words(redact(headline, secrets), HEADLINE_MAX_CHARS)
                    # The digest's budget leaves room for the headline line.
                    digest = failure_digest(redacted, DIGEST_MAX_CHARS - len(headline) - 1)
                    # HZ-605: the failing tests, above the digest and the
                    # tail, from the same attempt as the headline.
                    block = failing_tests_block(shown_rows, secrets=secrets)
                    listed = f"{block}\n" if block else ""
                    message = f"{HEADLINE_PREFIX}{headline}\n({line_label}{shown})\n{listed}{digest}"
                    failure = CheckFailure(
                        message,
                        digest=digest,
                        command=shown,
                        tail=listed + output_tail(redacted),
                        headline=headline,
                        failed_tests=[row for row in final_junit if row.get("status") == "fail"],
                        argv=cmd,
                        slot=label[0] if label else None,
                    )
                    if keep_going:
                        kept_failures.append(failure)
                        failed_names.extend(_failed_suites_of(names_map, cmd, output, label))
                        continue
                    raise failure
                ran += 1
            if kept_failures:
                kept_failures[0].failed_suites = list(dict.fromkeys(failed_names))
                raise kept_failures[0]
            if capture_screenshots and screenshots_cfg is not None:
                hold.set_label(f"{SCREENSHOTS_SLOT} slot")
                capture_deadline = time.monotonic() + timeout_s
                if deadline is not None:
                    capture_deadline = min(capture_deadline, deadline)
                try:
                    manifest = _capture_screenshots(
                        ws,
                        screenshots_cfg,
                        env=env,
                        login_values=login_values if SCREENSHOTS_SLOT in LOGIN_ENV_SLOTS else {},
                        secrets=secrets,
                        deadline=capture_deadline,
                        log=log,
                    )
                except CheckFailure:
                    record["outcome"] = "other"
                    raise
                record[SCREENSHOTS_SLOT] = screenshot_runner.counts(manifest)
                failed_shots = screenshots_failure_lines(manifest, screenshots_cfg.shots)
                _set_screenshots_notes(summary_notes, failed_shots or [screenshot_runner.note(manifest)])
            record["outcome"] = "pass"
        except PauseRequested:
            # HZ-194: an operator paused the item mid-check. Not a failure:
            # no CheckFailure, and the metrics record (still written by the
            # finally below) says so. The caller stops the check processes.
            record["outcome"] = "paused"
            raise
        except CheckFailure as exc:
            # HZ-349: raised below, after the branch run — never replaced.
            main_failure = exc
        finally:
            measured = [x for x in mem_samples if x is not None]
            record["mem_available_low_kb"] = min(measured) if measured else None
            record["load_end"] = check_metrics.load_average()
            record["duration_s"] = round(time.monotonic() - run_started, 1)
            check_metrics.append_record(record, log=log)
            if test_runs is not None:
                test_runs.append(check_run)

        # HZ-349: still inside the slot, after main's run is final. Not for
        # FARM_CHECK_CMD (labels [None]): only Admin's commands load scripts.
        # HZ-406: a gate, so it runs whether or not the caller records.
        branch_failure = None
        gated = branch_gate and labels and labels[0] is not None
        default = default_branch(ws) if gated else "main"
        if gated and loads_main_scripts(configured, default):
            runs = test_runs if test_runs is not None else []
            try:
                changed = branch_script_changes(ws, log)
                branch_run = None
                if changed:
                    branch_run, branch_failure = _run_branch_pass(
                        ws,
                        configured,
                        changed,
                        env=env,
                        login_env_for=login_env_for,
                        timeout_s=timeout_s,
                        deadline=deadline,
                        commit_sha=commit_sha,
                        tree_sha=tree_sha,
                        secrets=secrets,
                        branch_notes=branch_notes,
                        flakes=flakes,
                        log=log,
                        branch=default,
                        hold=hold,
                    )
                if branch_run is not None:
                    runs.append(branch_run)
            except CheckFailure as exc:
                branch_failure = exc
            except Exception as exc:  # noqa: BLE001 — fails closed: a crashed branch run is a failed check
                log(f"checks: the branch run crashed ({type(exc).__name__}: {exc}) — failing the check")
                if branch_notes is not None:
                    branch_notes.append(f"{RUN_LABEL_BRANCH}: crashed before finishing ({type(exc).__name__})")
                headline = f"branch run crashed before finishing: {type(exc).__name__}"
                branch_failure = CheckFailure(
                    f"{HEADLINE_PREFIX}{headline}", command=RUN_LABEL_BRANCH, tail=headline, headline=headline
                )
        if main_failure is not None:
            raise main_failure
        if branch_failure is not None:
            raise branch_failure

    if not ran:
        raise CheckFailure(
            "every check runner is missing on this host — no green to push behind", reason="none_ran"
        )
    return f"{ran} repo check(s) passed"


@functools.wraps(_run_checks_unguarded)
def run_checks(ws: Path, log=print, **kwargs) -> str:
    """HZ-716: _run_checks_unguarded(), with the live farmd noted before and
    after (farm/live_farm.py). When the checks killed or replaced it, the run
    fails with live_farm.TOUCHED — also when it failed or timed out anyway, so
    that failure is what the item shows. Skipped in a nested run: the outer
    run is watching."""
    before = None if os.environ.get(check_slots.IN_CHECKS_ENV) else live_farm.identity()
    since = time.time()
    try:
        result = _run_checks_unguarded(ws, log, **kwargs)
    except Exception as exc:
        _raise_if_live_farm_touched(before, since, log, cause=exc)
        raise
    _raise_if_live_farm_touched(before, since, log)
    return result


def _raise_if_live_farm_touched(before, since: float, log, cause: BaseException | None = None) -> None:
    message = live_farm.touched(before, since, log)
    if message is None:
        return
    log(f"checks: {message} — failing the check")
    raise CheckFailure(f"{HEADLINE_PREFIX}{message}", command="live farm", tail=message, headline=message) from cause
