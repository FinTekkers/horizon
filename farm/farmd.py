"""farmd — the agent-farm daemon.

Owns tmux sessions, workspaces and the task queue. Executes exactly one step
when the Node orchestrator asks; never sequences anything itself. Runs under
systemd (infra/host/horizon-farm.service; `./farm/run.sh fg` by hand) on port
4100, its output in the journal. HZ-1125: a second listener on 4101 serves
tenant steps the few routes they call (tenant_app, below).
"""

import asyncio
import hmac
import json
import os
import pwd
import re
import secrets
import shlex
import signal
import tempfile
import threading
import time
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import quote

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

# HZ-128: the step model lives in domain/, not in farm/ — an absolute import
# off the repo root, which farmd already runs from (`python -m farm.farmd`).
# HZ-132 put the failure-reason vocabulary there under the same rule, so the
# tags this daemon relays are the ones the server classifies, by construction.
from domain.py import reasons, run_plan, steps
from . import ask_review, caretaker_ruling, check_slots, command_checks, conflict_cancel, conflict_resolver, container_runner, credentials, db_changes, job_env, job_media, job_reports, job_start, knowledge, login_env, pause, preflight, premerge, rehearsal, rehearsal_proxy, rules, run_plan_requires, run_reaper, task_job, tmp_sweep, tmux_mgr, vcs, visual_page, workspace_sweep, workspaces
from . import agent_reply_stats, agent_version, check_metrics, design_backend, project_agent_inbox, project_agent_session, task_driver
from . import design_canvas, run_token, screenshot_runner
from . import config as farm_config
from . import features as farm_features
from .checks import CHECK_SLOTS, default_check_slots, redact, scrub
from .task_files import read_launchable_task
from .vcs import sl as sl_vcs
from .agent_runner import AgentError, assert_provider_auth, provider_overview
from .config import (
    FARM_PORT,
    HORIZON_URL,
    LOGS_DIR,
    PM_MALFORMED_GRACE_S,
    QUEUE_DIR,
    SHARED_SECRET,
    STATE_DIR,
    ensure_dirs,
    slugify,
)

import sys
from pathlib import Path

app = FastAPI(title="horizon-farmd")

state = {
    "status": "stopped",  # stopped | starting | running | error
    "project": None,       # {id, name}
    "repos": [],
    "error": None,
    "since": None,
}
_lock = threading.Lock()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# HZ-50: raised from 2 to 4 now that per-item git worktrees (workspaces.py)
# mean concurrent steps on different items no longer share a working tree to
# reset/clean/checkout over each other. Steps mostly wait on the Claude API
# and git network calls rather than burning CPU, so 4-way concurrency is
# reasonable even on this host's 2 vCPUs — the exception is run_checks()
# (the repo's own tests/linters), which is genuinely CPU-bound.
#
# HZ-144 answered that exception directly: FARM_MAX_CONCURRENT_CHECKS
# (farm/check_slots.py) caps how many check suites run at once, independently
# of how many agents are in flight. So the two pressures are now tuned
# separately — raise this for queue throughput, lower that for CPU headroom.
# The code default stays 4 deliberately: the cap this host runs is set in
# /etc/horizon/farm.env (see infra/host/DEPLOY.md), and raising the default
# instead would silently re-raise the cap on every other host too.
MAX_EPHEMERAL = int(__import__("os").environ.get("FARM_MAX_EPHEMERAL", "4"))

# HZ-477: extra runs-lane slots, next to the MAX_EPHEMERAL general ones, that
# only a short step (SHORT_STEPS: planning and review steps) may use. On
# 14 Oct a 1-minute planning step waited 27 minutes behind four 40-minute
# implements. Slots are counted, not pinned: a short step takes a general slot
# while one is free, and a long step starts only while fewer than MAX_EPHEMERAL
# long steps run. 0 restores the pre-HZ-477 slot behaviour (the queue keeps its
# stage order). Read once at import, like MAX_EPHEMERAL.
FARM_EXPRESS_SLOTS = max(0, int(__import__("os").environ.get("FARM_EXPRESS_SLOTS", "1")))

# HZ-212: PM steps (0/1/2/9) run as their own farm-run-* sessions, in a lane
# of their own. They do not use MAX_EPHEMERAL slots, so a PM step never waits
# behind implement backlog or vice versa. HZ-1049: FARM_PM_LANE_CAP sets how
# many run at once (unset ⇒ 1, the old serial behaviour). Read once at import,
# like MAX_EPHEMERAL, but a bad value never stops farmd: it warns on one line
# and falls back to 1.
def _pm_lane_cap(raw: str | None) -> int:
    if raw is None:
        return 1
    try:
        cap = int(raw.strip())
    except ValueError:
        cap = 0
    if cap >= 1:
        return cap
    print(f"farmd: FARM_PM_LANE_CAP={raw[:40]!r} is not a positive integer; using 1", file=sys.stderr)
    return 1


PM_LANE_CAP = _pm_lane_cap(os.environ.get("FARM_PM_LANE_CAP"))

# The retired long-lived PM session (HZ-212). farmd kills any it finds at
# boot; it never launches one.
LEGACY_PM_SESSION_PREFIX = "farm-pm-"

# HZ-209: the one WhatsApp concierge, whatever the active project. It keeps
# the farm-concierge- prefix, which tmux_mgr's WA_APPROVAL_SECRET grant and
# teardown key on; "_" is never in a slugify()'d name, so no per-project
# farm-concierge-<slug> can be this session.
CONCIERGE_SESSION_PREFIX = "farm-concierge-"
CONCIERGE_SESSION = "farm-concierge-_shared"
# HZ-1055: the web project agent — the Agent screen's turns, with or without
# WhatsApp. Its farm-agent- prefix is what tmux_mgr's FARM_AGENT_SECRET grant
# keys on; WA_APPROVAL_SECRET is never in its environment.
AGENT_SESSION = "farm-agent-_shared"

# HZ-1055: the web agent's change-set credential, minted once per farmd boot
# and never written to an env file. Set in os.environ so tmux_mgr forwards it
# to AGENT_SESSION alone. A boot relaunches that session unless HZ-1056 keeps
# it on unchanged code; then farmd checks the older boot's value it holds
# against the hash it recorded (_agent_secret_matches), until its relaunch.
farm_config.FARM_AGENT_SECRET = os.environ["FARM_AGENT_SECRET"] = secrets.token_urlsafe(32)

# run_id -> tmux session name for launched ephemeral runs (so cancel can kill).
RUN_SESSIONS: dict = {}

# HZ-378: run_id -> tmux session name for detached shell-command jobs. One
# active job per item; jobs never use MAX_EPHEMERAL slots and get no agent
# timer — the run plan's own budget_minutes bounds them instead.
JOB_SESSIONS: dict = {}


def _jobs_enabled() -> bool:
    """Kill switch: FARM_JOBS_ENABLED=0 refuses every new job dispatch with
    409, while in-flight jobs finish untouched."""
    return os.environ.get("FARM_JOBS_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")

# Farm state survives farmd restarts: on boot we ADOPT live agent sessions
# instead of requiring a /farm/start (whose teardown would kill them).
STATE_FILE = STATE_DIR / "farmd-state.json"


def _persist_state() -> None:
    STATE_FILE.write_text(json.dumps({"project": state["project"], "repos": state["repos"]}))


def _pid_farm_home(pid: int) -> Path | None:
    """The FARM_HOME process `pid` runs under (config.py's default when it
    has none), or None if its environment cannot be read. An empty environ
    is unreadable too, not "no FARM_HOME": a process still inside execve,
    before its new env block is mapped, reads as zero bytes."""
    try:
        raw = Path(f"/proc/{pid}/environ").read_bytes()
    except OSError:
        return None
    if not raw:
        return None
    for entry in raw.split(b"\0"):
        if entry.startswith(b"FARM_HOME=") and len(entry) > len(b"FARM_HOME="):
            return Path(entry[len(b"FARM_HOME=") :].decode(errors="replace"))
    return Path.home() / ".horizon-farm"


def _session_in_this_farm(name: str) -> bool:
    """Whether a pane of session `name` runs under this farmd's FARM_HOME.
    Every farm on the host shares one tmux server — a test farmd started on
    a temp FARM_HOME must never retire the real farm's session."""
    ours = farm_config.FARM_HOME.resolve()
    for pid in tmux_mgr.pane_pids(name):
        home = _pid_farm_home(pid)
        if home is not None and home.resolve() == ours:
            return True
    return False


def _retire_legacy_pm_sessions() -> list[str]:
    """HZ-212 cutover: kills any long-lived farm-pm-* session left by an older
    farmd on this FARM_HOME, so it cannot keep polling queue/pm alongside the
    dispatcher. A farm-pm-* of another FARM_HOME is left alone.

    Its in-flight step (if any) has no farm record left, so /runs/alive
    reports it dead and the server fails it once with a retryable reason
    (its own timer or the HZ-100 sweep). Queued queue/pm files are untouched; the
    dispatcher claims them.

    Deletes nothing on disk: the old session-id files and PM logs are only
    listed for the operator to archive."""
    killed = []
    for name in tmux_mgr.list_farm_sessions():
        if not name.startswith(LEGACY_PM_SESSION_PREFIX):
            continue
        if not _session_in_this_farm(name):
            print(f"farmd: leaving legacy PM session {name} alone — not running under {farm_config.FARM_HOME}", flush=True)
            continue
        tmux_mgr.kill_session(name)
        killed.append(name)
    if killed:
        print(f"farmd: retired legacy PM session(s) {killed} — PM steps now run as farm-run-* sessions", flush=True)
    stale = sorted([*STATE_DIR.glob("pm-session-*.txt"), *LOGS_DIR.glob("pm-*.log")])
    if stale:
        print(
            "farmd: legacy PM files, no longer read (kept; the operator may archive them): "
            + ", ".join(str(path) for path in stale),
            flush=True,
        )
    return killed


def _adopt_existing() -> None:
    # Before any early return: a farm-pm-* session can outlive a missing or
    # corrupt state file, and would otherwise race the dispatcher on queue/pm.
    _retire_legacy_pm_sessions()
    if not STATE_FILE.exists():
        return
    try:
        saved = json.loads(STATE_FILE.read_text())
    except json.JSONDecodeError:
        return
    if not saved.get("project"):
        return
    state.update(status="running", project=saved["project"], repos=saved.get("repos", []), since=_now())
    # Rebuild the run->session map from claimed task files so cancel still works.
    for task_path in (QUEUE_DIR / "runs" / "active").glob("*.json"):
        try:
            task = json.loads(task_path.read_text())
            name = _run_session_name(task)
            if tmux_mgr.session_exists(name):
                RUN_SESSIONS[str(task["run_id"])] = name
        except (json.JSONDecodeError, KeyError):
            continue
    print(
        f"farmd: adopted running farm for '{saved['project'].get('name')}' "
        f"({len(RUN_SESSIONS)} in-flight run(s))",
        flush=True,
    )


def _job_session_name(item_id: str) -> str:
    """One place derives the tmux session name for a job — launch_job creates
    it, /jobs/stop kills it, _adopt_jobs re-adopts it."""
    return f"{tmux_mgr.JOB_SESSION_PREFIX}{str(item_id).lower()}"


def _adopt_jobs() -> None:
    """Rebuilds the run->session map for jobs from claimed task files, so a
    farmd restarted mid-job keeps reporting it. A farm-job-* session with no
    task file is left alone: its runner finishes and its state file stays for
    the server to read, but no report is sent twice.

    HZ-416: then every farm-job-* container with no live farm-job-* tmux
    session of the same name — what a killed runner or a reboot left — is
    removed. A container whose runner is still up keeps running."""
    for task_path in (QUEUE_DIR / "jobs" / "active").glob("*.json"):
        if task_path.name.endswith(".env.json"):
            continue
        try:
            task = json.loads(task_path.read_text())
            name = _job_session_name(task["item"]["id"])
            if tmux_mgr.session_exists(name):
                JOB_SESSIONS[str(task["run_id"])] = name
        except (json.JSONDecodeError, KeyError):
            continue
    if JOB_SESSIONS:
        print(f"farmd: adopted {len(JOB_SESSIONS)} in-flight job(s)", flush=True)
    reaped = container_runner.reap_orphans(tmux_mgr.session_exists) if container_runner.available() else []
    if reaped:
        print(f"farmd: removed {len(reaped)} orphaned job container(s): {', '.join(reaped)}", flush=True)
    # HO-840: a rehearsal's egress proxy and networks live inside farmd's own
    # run, so at boot any left over are a killed farmd's.
    if container_runner.available():
        egress = rehearsal_proxy.reap_orphans()
        if egress:
            print(f"farmd: removed {len(egress)} orphaned rehearsal egress container(s)/network(s): {', '.join(egress)}", flush=True)
        for gap in rehearsal_proxy.host_gaps():
            print(f"farmd: rehearsal egress proxy unavailable on this host: {gap}", flush=True)


# HZ-772: the bodies live in farm/job_env.py, shared with a tenant job's
# runner. These names stay farmd's, and each call passes _read_dotenv as it
# is bound now, so the readers go through this module's own name.
_read_dotenv = job_env.read_dotenv
_host_redact_values = job_env.host_redact_values


def _resolve_job_env(cwd: str, env_refs: dict, login: dict | None = None) -> dict:
    """See job_env.resolve_job_env."""
    return job_env.resolve_job_env(cwd, env_refs, login, read_dotenv=_read_dotenv)


def _job_redact_values(cwd: str | None, login: dict | None = None) -> dict:
    """See job_env.job_redact_values."""
    return job_env.job_redact_values(cwd, login, read_dotenv=_read_dotenv, host_values=_host_redact_values)


def _teardown() -> None:
    killed = tmux_mgr.kill_all_farm_sessions()
    RUN_SESSIONS.clear()
    JOB_SESSIONS.clear()
    for sub in ("pm", "runs", "runs/active", "jobs", "jobs/active"):
        # HZ-130: `*.json*`, not `*.json` — a farmd killed between
        # _write_task_atomic's temp write and its rename() leaves a
        # `<run_id>.<suffix>.json.tmp` behind, which a `*.json` glob would
        # never reach and nothing else ever cleans.
        for f in (QUEUE_DIR / sub).glob("*.json*"):
            f.unlink(missing_ok=True)
    # HZ-194: a step agent's pid and pause-outcome files (see _pause_in_flight);
    # HZ-321: and the stop-reason a deploy stop leaves for it.
    # HZ-1124: and every tenant run's token hash (their sessions are gone).
    for pattern in ("*.pid", "*.paused*", "*.stop-reason", f"*{run_token.SUFFIX}"):
        for f in (QUEUE_DIR / "runs" / "active").glob(pattern):
            f.unlink(missing_ok=True)
    # HZ-378: a job's 0600 env file is unlinked by the runner at start; a
    # teardown removes any a killed runner left behind.
    for f in (QUEUE_DIR / "jobs" / "active").glob("*.env.json"):
        f.unlink(missing_ok=True)
    if killed:
        print(f"farmd: tore down sessions {killed}", flush=True)


def _ephemeral_sessions() -> list[str]:
    return [s for s in tmux_mgr.list_farm_sessions() if s.startswith("farm-run-")]


# HZ-1064: a sub-step run's session name ends with this, so lane accounting
# (_session_lane) sees it as a runs-lane run. A suffix, not a "-sub" infix:
# _session_step_index splits on the last "-s", and backfill_check_metrics'
# ITEM_RE needs "-s<n>-a<n>" unbroken.
SUBSTEP_SESSION_SUFFIX = "-round"


def _run_session_name(task: dict) -> str:
    """One place derives the tmux session name for an ephemeral run — the
    dispatcher creates it, /steps/cancel kills it, _adopt_existing re-adopts it."""
    name = f"farm-run-{task['item']['id'].lower()}-s{task['step']['index']}-a{task.get('attempt', 1)}"
    return name + SUBSTEP_SESSION_SUFFIX if task.get("substep") else name


def _session_step_index(name: str) -> int | None:
    """The step index in a farm-run-<item>-s<idx>-a<n> name, or None.
    rsplit, because an item id may itself contain "-s"."""
    head, sep, tail = name.rpartition("-s")
    if not head or not sep:
        return None
    index = tail.split("-a", 1)[0]
    return int(index) if index.isdigit() else None


def _session_lane(name: str) -> str:
    """The lane a live farm-run-* session counts against: "runs" for a
    sub-step run (HZ-1064) or an unparseable name, else its step's lane."""
    if name.endswith(SUBSTEP_SESSION_SUFFIX):
        return "runs"
    index = _session_step_index(name)
    return "pm" if index is not None and lane_for_index(LANE_ROWS, index) == "pm" else "runs"


def _lane_busy(sessions: list[str]) -> dict[str, int]:
    """Live farm-run-* sessions per lane. An unparseable name counts as
    "runs", so it can only ever hold back implement-lane work, never PM."""
    busy = {"pm": 0, "runs": 0}
    for name in sessions:
        busy[_session_lane(name)] += 1
    return busy


def _runs_lane_slots(sessions: list[str]) -> tuple[int, int]:
    """HZ-477: (free runs-lane slots, how many of them a long step may use).
    Every runs-lane step counts against MAX_EPHEMERAL + FARM_EXPRESS_SLOTS; a
    long step (any not in SHORT_STEPS, an unparseable name included)
    also counts against MAX_EPHEMERAL alone, so the express slot never runs
    one. Reads both caps at call time, so a test can patch them."""
    runs = long_runs = 0
    for name in sessions:
        if _session_lane(name) == "pm":
            continue
        runs += 1
        long_runs += _session_step_index(name) not in SHORT_STEPS
    return MAX_EPHEMERAL + FARM_EXPRESS_SLOTS - runs, MAX_EPHEMERAL - long_runs


def _by_stage(task_paths: list[Path]) -> list[Path]:
    """HZ-477: queued runs-lane tasks, furthest along their own kind's flow
    first (stage_for_index). The sort is stable and the input is oldest
    first, so equal stages keep oldest first. A task whose file cannot be read
    or names no known step ranks last, but stays in the list and still runs."""
    def stage(task_path: Path) -> int:
        try:
            task = json.loads(task_path.read_text())
        except (json.JSONDecodeError, OSError):
            return -1
        step = task.get("step") if isinstance(task, dict) else None
        return stage_for_index(step.get("index") if isinstance(step, dict) else None)

    return sorted(task_paths, key=lambda task_path: -stage(task_path))


# Workspace-mutating steps: implement and the automated review, both of
# which call prepare_branch() (reset --hard / clean -fd) on the item's own
# worktree. Since HZ-50 gave every item its own git worktree, different
# items no longer share a tree and can run these fully in parallel — only
# two runs against the SAME item still need to be serialized, or one's scrub
# could clobber the other's in-flight edits.
#
# HZ-117: derived from steps.STEPS's workspaceMutating field, not a
# hand-maintained tuple of indices — an inserted or reordered step carries
# its own flag with it.
def workspace_mutating_indexes(step_table: list[dict]) -> set[int]:
    return {entry["index"] for entry in step_table if entry.get("workspaceMutating")}


# Lane routing: which queue and cap handle a dispatched step — the PM lane
# ("pm": queue/pm, capped at PM_LANE_CAP), the ephemeral lane ("runs":
# queue/runs, MAX_EPHEMERAL) or the job lane ("job": queue/jobs, one active
# job per item). Since HZ-212 both agent lanes run as per-task farm-run-*
# sessions; since HZ-371 both launch farm.step_agent. runsIn keeps its name.
# HZ-117: derived from steps.STEPS's runsIn field. An index absent
# from the table (e.g. a gate, which is never dispatched here at all) falls
# back to `default` — preserves the pre-HZ-117 behavior for an unrecognized
# index.
def lane_for_index(step_table: list[dict], index, default: str = "runs") -> str:
    entry = next((e for e in step_table if e["index"] == index), None)
    if entry is None:
        return default
    if entry["runsIn"] == "pm":
        return "pm"
    if entry["runsIn"] == "job":
        return "job"
    return default


def lane_for_task(step_table: list[dict], task: dict) -> str:
    """HZ-1064: a task's lane. A sub-step run (a design round, golden cases)
    of a PM-lane step goes to the runs lane, so its minutes-long round never
    holds the PM lane's single slot; every other task keeps its step's lane."""
    lane = lane_for_index(step_table, task["step"].get("index", 99))
    return "runs" if lane == "pm" and task.get("substep") else lane


# HZ-413: every kind's farm rows, for lane accounting by a session's step
# index alone (_lane_busy, the deploy pause). An index is global across kinds,
# so no two rows share one, and a Task's PM step counts against the PM lane
# rather than falling back to "runs" as an index absent from steps.STEPS would.
LANE_ROWS = [entry for view in steps.FARM_VIEWS.values() for entry in view]

# HZ-477: the step indexes the express slot may take (`"short": true` in
# domain/steps.json), and each row's stage: its position within its own item
# kind's rows, never the raw global index, so a Task or Plan step never
# outranks a change step just by sitting later in the table.
SHORT_STEPS = frozenset(
    row["index"] for kind in steps.FARM_VIEWS for row in steps.steps_for(kind) if row.get("short") is True
)
# HZ-1078: the step indexes that run the repo's checks (`"runsChecks": true`
# in domain/steps.json). The dispatcher holds their start while the check
# queue is full, so it never starts more runs than the check slots can serve.
CHECK_RUNNING_STEPS = frozenset(
    row["index"] for kind in steps.FARM_VIEWS for row in steps.steps_for(kind) if row.get("runsChecks") is True
)
# HZ-1078: the `hold` /runs/status names a run held for check capacity with;
# server/src/orchestrator.js spares such a run from its queue watchdog.
CHECK_CAPACITY_HOLD = "check_capacity"
STAGE_BY_INDEX = {
    row["index"]: row["index"] - steps.first_step_index(kind) for kind in steps.FARM_VIEWS for row in steps.steps_for(kind)
}


def stage_for_index(index) -> int:
    """A step index's stage, or -1 for a non-int or an index no row has: such
    a task ranks last."""
    if not isinstance(index, int) or isinstance(index, bool):
        return -1
    return STAGE_BY_INDEX.get(index, -1)


# HZ-383: whether a dispatched task's step belongs to its item's kind. A
# server that sends item.kind is held to the full check — the row at
# step.index must be that kind's row with that label. A payload with no kind
# comes from a server that predates item kinds, so it is a change step, and
# is refused only if its index is another kind's row.
def step_kind_mismatch(item: dict, step: dict) -> bool:
    kind = item.get("kind")
    index = step.get("index")
    if kind is None:
        return any(entry["index"] == index for k, view in steps.FARM_VIEWS.items() if k != "change" for entry in view)
    try:
        steps.entry_for_dispatch(index, kind, step.get("label"))
    except KeyError:
        return True
    return False


# HZ-709: a dispatched step is named by its permanent key. The server sends
# `step.key` beside `step.index`; the key wins, so a task never runs as the
# wrong step after one was inserted. Returns the step with its index taken
# from the key, the step unchanged when it carries no key (a task queued by a
# server from before keys), or None for a key this table does not have.
def step_by_key(step: dict) -> dict | None:
    key = step.get("key")
    if key is None:
        return step
    index = steps.step_index_of(key)
    if index is None:
        return None
    return {**step, "index": index}


WORKSPACE_MUTATING_STEPS = frozenset(workspace_mutating_indexes(steps.STEPS))
_WORKSPACE_MUTATING_STEP_STRS = frozenset(str(i) for i in WORKSPACE_MUTATING_STEPS)


def _item_worktree_busy(item_id: str, sessions: list[str]) -> bool:
    prefix = f"farm-run-{item_id.lower()}-s"
    for s in sessions:
        rest = s[len(prefix):] if s.startswith(prefix) else None
        if rest is not None and rest.split("-", 1)[0] in _WORKSPACE_MUTATING_STEP_STRS:
            return True
    return False


def _write_task_atomic(path: Path, body: dict) -> None:
    """HZ-130: no poller may ever observe a half-written task file.

    The plain `write_text` this replaces let a poller read a truncated payload
    mid-write; on the PM lane that turned into silent data loss (an
    unparseable file was deleted and nobody was told). Writing to a temp file
    and rename()-ing it means the final path only ever holds a complete
    payload — the file appears whole or not at all.

    Three properties the temp name has to carry, each load-bearing:

    * same directory as the target — rename() cannot cross filesystems;
    * a `.json.tmp` suffix — every reader here globs `*.json`, which must
      never match a partial file (_adopt_existing, _select_dispatchable,
      _session_for_run, _reconcile_claimed_runs, _run_state, and the PM
      agent's own poll);
    * unique per call, via mkstemp — a fixed `<run_id>.json.tmp` would let two
      writes for the same run interleave into one temp file, which is the very
      race this function exists to close.

    On any failure the temp file is removed and the exception propagates: the
    caller must see a failed enqueue, and the final path is never left holding
    a partial payload (it is not written at all until the rename).
    """
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f"{path.stem}.", suffix=".json.tmp")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(body, indent=2))
        # mkstemp is 0600; these files are only ever read by this user's own
        # agents, but keep the permissions the write_text this replaces
        # produced rather than quietly tightening them.
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _check_start_budget() -> int | None:
    """HZ-1078: how many check-running steps may start now — the check slot
    limit less the runs already waiting for a slot. The threshold is the slot
    limit itself; there is no setting of its own. None means no gate: the
    limiter is off (FARM_MAX_CONCURRENT_CHECKS <= 0), or the markers could not
    be read, which must never hold runs forever."""
    try:
        limit = check_slots.slot_limit()
        if limit <= 0:
            return None
        return max(0, limit - check_slots.slot_waiting_count())
    except Exception as exc:
        print(f"farmd: check queue unreadable, not holding check-running steps: {exc}", flush=True)
        return None


def _select_dispatchable(
    task_paths: list, sessions: list[str], slots: int, long_slots: int | None = None, check_budget: int | None = None
) -> list:
    """Pure selection logic, factored out of the dispatcher loop so it's
    testable without tmux/threads: given queued task files (oldest first),
    the currently live ephemeral session names, and free slots, returns
    which task files to launch this tick. HZ-477: `long_slots`, when given,
    caps how many of them may be long steps; a long step past it is skipped,
    not stopped at, so a short step behind it can still take the express slot.
    HZ-1078: `check_budget`, when given, caps how many check-running steps
    may start; one past it is skipped the same way, and stays queued."""
    selected = []
    long_selected = 0
    checks_selected = 0
    busy = list(sessions)
    for task_path in task_paths:
        if len(selected) >= slots:
            break
        try:
            task = json.loads(task_path.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        step_idx = task.get("step", {}).get("index")
        item_id = task.get("item", {}).get("id") or ""
        if step_idx in WORKSPACE_MUTATING_STEPS and _item_worktree_busy(item_id, busy):
            continue
        # HZ-1064: two rounds of one item's step and attempt share a session
        # name, and tmux_mgr.new_session kills a live one of that name. The
        # PM lane's single slot kept them apart; here the second waits.
        if task.get("substep") and _run_session_name(task) in busy:
            continue
        if _provisioning(task.get("item", {}).get("repo")):
            continue  # HZ-207: its hub is still cloning; stays queued
        is_long = step_idx not in SHORT_STEPS
        if is_long and long_slots is not None and long_selected >= long_slots:
            continue  # HZ-477: general slots full; only a short step may start
        runs_checks = step_idx in CHECK_RUNNING_STEPS
        if runs_checks and check_budget is not None and checks_selected >= check_budget:
            continue  # HZ-1078: the check queue is full; it waits in the queue
        selected.append(task_path)
        long_selected += is_long
        checks_selected += runs_checks
        if step_idx in WORKSPACE_MUTATING_STEPS or task.get("substep"):
            busy.append(_run_session_name(task))
    return selected


# The global index of each item kind's first step (domain/steps.json). A PM
# step at any other index continues an item that has already started.
_FIRST_STEP_INDEXES = frozenset(steps.first_step_index(kind) for kind in steps.FARM_VIEWS)


def _select_pm_dispatchable(task_paths: list, sessions: list[str], now: float | None = None) -> tuple[list, list]:
    """Pure selection for the PM lane, like _select_dispatchable: returns
    (launch, unusable). `launch` holds at most PM_LANE_CAP minus the live PM
    sessions, and only files read_launchable_task accepts. `unusable` holds
    (path, why) for rejected files older than PM_MALFORMED_GRACE_S — walked
    past, never blocking newer tasks (HZ-130).

    Depth-first (owner, 2 Dec): a step that continues an item already started
    (any index but a kind's first) goes before every item's first step, oldest
    first within each group. So in a burst of new items each one finishes its
    definition steps before the next one starts, instead of every item's first
    step running before anyone's second."""
    now = time.time() if now is None else now
    slots = PM_LANE_CAP - _lane_busy(sessions)["pm"]
    launchable, unusable = [], []
    for task_path in task_paths:
        task, why = read_launchable_task(task_path)
        if task is not None:
            launchable.append((task["step"]["index"] in _FIRST_STEP_INDEXES, len(launchable), task_path))
            continue
        try:
            age = now - task_path.stat().st_mtime
        except OSError:
            continue  # vanished under us (a cancel): nothing to report
        if age >= PM_MALFORMED_GRACE_S:
            unusable.append((task_path, why))
    launch = [task_path for _first, _order, task_path in sorted(launchable)[: max(slots, 0)]]
    return launch, unusable


def _forward_result(body: dict, *, upload_test_runs: bool = True) -> int | None:
    """Relays an agent's result to the Node server's /complete, /blocked or
    /fail. Returns the server's status code, or None if it could not be
    reached. upload_test_runs=False (HZ-1075's outbox) leaves the test-runs
    upload to the caller."""
    run_id = body.get("run_id")
    path = "complete" if body.get("ok") else "fail"
    if body.get("ok") and isinstance(body.get("blocked"), dict):
        # HZ-346: an implement run stopped by a rule with no code changes —
        # recorded as blocked server-side, never as a completion or failure.
        path = "blocked"
        payload = {"rule": body["blocked"].get("rule", ""), "needs": body["blocked"].get("needs", "")}
    elif body.get("ok"):
        payload = {"summary": body.get("summary", ""), "patch": body.get("patch") or {}, "artifacts": body.get("artifacts") or {}}
        # HZ-570: the rows the test-runs post will carry, so the server holds
        # the deploy drain and review for them until they are stored.
        if isinstance(body.get("test_runs"), list):
            payload["test_runs_expected"] = sum(
                len(run["tests"]) for run in body["test_runs"] if isinstance(run, dict) and isinstance(run.get("tests"), list)
            )
    else:
        payload = {"error": body.get("error", "unknown agent failure")}
        # HZ-76: only a small, explicit set of reasons (e.g. "turn_cap") is
        # ever auto-retried server-side — anything absent here just pauses
        # for a human, same as before this existed.
        if body.get("reason"):
            payload["reason"] = body["reason"]
        # HZ-422: a usage limit names what hit it and when it lifts, so the
        # server can fall back to the next model or wait for the reset.
        for key in ("reset_at", "provider", "model"):
            if isinstance(body.get(key), str) and body[key]:
                payload[key] = body[key][:100]
    # HZ-327: the check run's flakes ride on the result itself, either way.
    if isinstance(body.get("flakes"), list) and body["flakes"]:
        payload["flakes"] = body["flakes"]
    # HZ-407: a job's final view rides on its result, so the server closes the
    # run and stores the view in one write — a late nudge can't be lost to it.
    if isinstance(body.get("job_view"), dict) and path in ("complete", "fail"):
        payload["job_view"] = body["job_view"]
    # HZ-709: the result names the step it ran by key, on every path.
    if isinstance(body.get("step_key"), str) and body["step_key"]:
        payload["step_key"] = body["step_key"][:80]
    url = f"{HORIZON_URL}/api/farm/steps/{run_id}/{path}"
    status = None
    for attempt in (1, 2):
        try:
            res = httpx.post(url, json=payload, headers={"x-farm-secret": SHARED_SECRET}, timeout=15)
            print(f"farmd: forwarded run {run_id} {path} -> {res.status_code}", flush=True)
        except Exception as exc:
            print(f"farmd: forward attempt {attempt} for run {run_id} failed: {exc}", flush=True)
            time.sleep(farm_config.TEST_FORWARD_RETRY_S)
            continue
        if not 200 <= res.status_code < 300:
            print(f"farmd: server REJECTED run {run_id} {path} ({res.status_code}): {res.text[:300]}", flush=True)
        status = res.status_code
        break
    if upload_test_runs and status is not None and isinstance(body.get("test_runs"), list) and body["test_runs"]:
        _in_background(_forward_test_runs, run_id, body["test_runs"])
    return status


def _post_result(body: dict) -> int | None:
    """_forward_result's post alone, without the test-runs upload after it."""
    return _forward_result(body, upload_test_runs=False)


def _in_background(fn, *args) -> None:
    """Off the result's request: the step agent is waiting on it (30 s), and
    a slow test-runs post must never make it retry the result."""
    threading.Thread(target=fn, args=args, daemon=True).start()


# HZ-570: test-runs posts not yet confirmed stored, one file per run, kept
# across a server restart (and a farmd one) until the server confirms them.
TEST_RUNS_OUTBOX = STATE_DIR / "test-runs-outbox"
# How long a spooled upload is retried before it is abandoned; the server's
# STORED_RESULTS_RETRY_WINDOW_S holds review for the same span.
TEST_RUNS_RETRY_MAX_S = float(os.environ.get("FARM_TEST_RUNS_RETRY_MAX_S", "900"))
# Seconds between tries of one file: 2, 4, 8, 16, then every 30.
TEST_RUNS_BACKOFF_S = (2, 4, 8, 16, 30)
_outbox_lock = threading.Lock()
_outbox_busy: set[str] = set()


def _forward_test_runs(run_id, test_runs: list) -> None:
    """HZ-327: the per-test results, after the result itself so the server
    already holds this run's rerun flakes. Separate from /complete because a
    whole suite's rows can outgrow that route's body limit.

    HZ-570: no longer one try. The rows are spooled to TEST_RUNS_OUTBOX first
    and the file is kept until the server answers 2xx (stored: a retry
    replaces the run's rows, so it never adds a copy) or 4xx (rejected: a
    retry cannot help). On a 5xx or no answer — a deploy restarting the
    server — _test_runs_outbox_loop tries again."""
    path = _spool_test_runs(run_id, test_runs)
    if path is None:
        _post_test_runs(run_id, test_runs)
        return
    _drain_outbox_file(path)


def _spool_test_runs(run_id, test_runs: list) -> Path | None:
    """Writes the run's TEST_RUNS_OUTBOX file. None when it could not be
    written: the caller then posts once."""
    path = TEST_RUNS_OUTBOX / f"{run_id}.json"
    try:
        TEST_RUNS_OUTBOX.mkdir(parents=True, exist_ok=True)
        _write_task_atomic(path, {"run_id": run_id, "test_runs": test_runs, "spooled_at": time.time()})
    except OSError as exc:
        print(f"farmd: could not spool test results for run {run_id} ({exc}); one try only", flush=True)
        return None
    return path


def _post_test_runs(run_id, test_runs) -> str | None:
    """One post. "stored" on a 2xx, "rejected" on a 4xx, None to retry."""
    try:
        res = httpx.post(
            f"{HORIZON_URL}/api/farm/steps/{run_id}/test-runs",
            json={"test_runs": test_runs},
            headers={"x-farm-secret": SHARED_SECRET},
            timeout=15,
        )
    except Exception as exc:
        print(f"farmd: test results for run {run_id} not stored yet: {exc}", flush=True)
        return None
    print(f"farmd: forwarded run {run_id} test-runs -> {res.status_code}", flush=True)
    if 200 <= res.status_code < 300:
        return "stored"
    if 400 <= res.status_code < 500:
        return "rejected"
    return None


def _abandon_test_runs(run_id, why: str) -> None:
    """Tells the server farmd stopped retrying, so review stops waiting. One
    try: a lost call leaves review waiting out its own window."""
    try:
        httpx.post(
            f"{HORIZON_URL}/api/farm/steps/{run_id}/test-runs/abandon",
            json={"why": why},
            headers={"x-farm-secret": SHARED_SECRET},
            timeout=15,
        )
    except Exception as exc:
        print(f"farmd: could not tell the server run {run_id}'s test results were abandoned: {exc}", flush=True)


def _drain_outbox_file(path: Path) -> bool:
    """Posts one spooled upload. True when the file is gone (stored, rejected,
    abandoned or unreadable), False when it stays for a retry. A file another
    thread is already posting is left to it."""
    with _outbox_lock:
        if path.name in _outbox_busy:
            return False
        _outbox_busy.add(path.name)
    try:
        try:
            body = json.loads(path.read_text())
        except FileNotFoundError:
            return True
        except (OSError, json.JSONDecodeError) as exc:
            print(f"farmd: unreadable test-results spool {path.name} dropped: {exc}", flush=True)
            path.unlink(missing_ok=True)
            return True
        run_id = body.get("run_id")
        outcome = _post_test_runs(run_id, body.get("test_runs"))
        if outcome is not None:
            path.unlink(missing_ok=True)
            if outcome == "rejected":
                _abandon_test_runs(run_id, "rejected")
            return True
        spooled_at = body.get("spooled_at")
        age = time.time() - (spooled_at if isinstance(spooled_at, (int, float)) else path.stat().st_mtime)
        if age >= TEST_RUNS_RETRY_MAX_S:
            print(f"farmd: test results for run {run_id} abandoned after {int(age)}s", flush=True)
            path.unlink(missing_ok=True)
            _abandon_test_runs(run_id, "gave_up")
            return True
        return False
    finally:
        with _outbox_lock:
            _outbox_busy.discard(path.name)


def _test_runs_outbox_loop(poll_s: float = 1.0) -> None:
    """HZ-570: retries spooled test-runs posts with TEST_RUNS_BACKOFF_S, and
    picks up the files a killed farmd left behind (tried at once)."""
    tries: dict[str, int] = {}
    next_at: dict[str, float] = {}
    while True:
        time.sleep(poll_s)
        try:
            now = time.time()
            present = {p.name: p for p in TEST_RUNS_OUTBOX.glob("*.json")}
            for name in list(tries):
                if name not in present:
                    tries.pop(name, None)
                    next_at.pop(name, None)
            for name, path in sorted(present.items()):
                if name not in next_at:
                    # A file spooled moments ago is still on its first post.
                    try:
                        next_at[name] = path.stat().st_mtime + TEST_RUNS_BACKOFF_S[0]
                    except OSError:
                        continue
                if now < next_at[name]:
                    continue
                if _drain_outbox_file(path):
                    tries.pop(name, None)
                    next_at.pop(name, None)
                    continue
                n = tries.get(name, 0) + 1
                tries[name] = n
                next_at[name] = time.time() + TEST_RUNS_BACKOFF_S[min(n, len(TEST_RUNS_BACKOFF_S) - 1)]
        except Exception as exc:
            print(f"farmd: test-results outbox error: {exc}", flush=True)


# HZ-1075: a farm step's result not yet taken by the server, one file per run,
# kept across a server restart (and a farmd one) the way HZ-570 keeps test
# runs. So a deploy no longer has to wait for, or stop, a running farm step.
# PM-lane steps and jobs are not spooled: PM results go straight through as
# before, and jobs keep their own poll (HZ-408).
RESULTS_OUTBOX = STATE_DIR / "results-outbox"
# How long a spooled result is retried, longer than a deploy's 25-minute
# drain. Past it the run falls back to reconcile and the server's watchdog.
RESULT_RETRY_MAX_S = float(os.environ.get("FARM_RESULT_RETRY_MAX_S", "1800"))
# A 4xx that a retry can still get past (a secret mismatch while the server
# restarts, a timeout, a rate limit): the file is kept, not dropped.
RESULT_RETRY_STATUSES = frozenset({401, 403, 408, 429})
_results_lock = threading.Lock()
_results_busy: set[str] = set()


def _result_outbox_path(run_id) -> Path:
    return RESULTS_OUTBOX / f"{run_id}.json"


def _result_spools(run_id) -> bool:
    """Whether this run's result goes through RESULTS_OUTBOX: a run farmd
    claimed (queue/runs/active) whose step is a `farm` row."""
    if isinstance(run_id, bool) or not str(run_id).isdigit():
        return False
    try:
        task = json.loads((QUEUE_DIR / "runs" / "active" / f"{run_id}.json").read_text())
        index = task["step"]["index"]
    except (OSError, json.JSONDecodeError, KeyError, TypeError):
        return False
    row = next((e for e in LANE_ROWS if e["index"] == index), None)
    return row is not None and row["runsIn"] == "farm"


def _claim_result(name: str) -> bool:
    with _results_lock:
        if name in _results_busy:
            return False
        _results_busy.add(name)
        return True


def _release_result(name: str) -> None:
    with _results_lock:
        _results_busy.discard(name)


def _spool_result(body: dict) -> Path | None:
    """Writes the result's RESULTS_OUTBOX file. None when it could not be
    written: the caller then forwards it once, as before HZ-1075."""
    run_id = body.get("run_id")
    path = _result_outbox_path(run_id)
    try:
        RESULTS_OUTBOX.mkdir(parents=True, exist_ok=True)
        _write_task_atomic(path, {"run_id": run_id, "body": body, "spooled_at": time.time()})
    except OSError as exc:
        print(f"farmd: could not spool the result for run {run_id} ({exc}); one try only", flush=True)
        return None
    return path


def _deliver_claimed_result(path: Path) -> tuple[bool, int | None]:
    """Posts one spooled result the caller holds the claim on. Returns (gone,
    status): gone is True once the file is removed (taken, rejected,
    abandoned or unreadable), status the server's answer or None.

    On a 2xx the test runs are spooled before the result file goes, so a
    crash in between only replays the result, which the server answers
    stale, and rewrites the same test-runs file."""
    try:
        spooled = json.loads(path.read_text())
        body = spooled["body"]
        if not isinstance(body, dict):
            raise TypeError("body is not an object")
    except FileNotFoundError:
        return True, None
    except (OSError, json.JSONDecodeError, KeyError, TypeError) as exc:
        print(f"farmd: unreadable result spool {path.name} dropped: {exc}", flush=True)
        path.unlink(missing_ok=True)
        return True, None
    run_id = body.get("run_id")
    status = _post_result(body)
    if status is not None and 200 <= status < 300:
        test_runs = body.get("test_runs")
        if isinstance(test_runs, list) and test_runs:
            spool = _spool_test_runs(run_id, test_runs)
            path.unlink(missing_ok=True)
            if spool is None:
                _in_background(_post_test_runs, run_id, test_runs)
            else:
                _in_background(_drain_outbox_file, spool)
        else:
            path.unlink(missing_ok=True)
        return True, status
    if status is not None and 400 <= status < 500 and status not in RESULT_RETRY_STATUSES:
        # HZ-184: a retry cannot help; _post_result logged it as REJECTED.
        path.unlink(missing_ok=True)
        return True, status
    spooled_at = spooled.get("spooled_at")
    age = time.time() - (spooled_at if isinstance(spooled_at, (int, float)) else path.stat().st_mtime)
    if age >= RESULT_RETRY_MAX_S:
        print(f"farmd: server never took run {run_id}'s result: ABANDONED after {int(age)}s", flush=True)
        path.unlink(missing_ok=True)
        return True, status
    return False, status


def _deliver_spooled_result(path: Path) -> bool:
    """One try at a spooled result. True when the file is gone, False when it
    stays for a retry. A file another thread is already posting is left to
    it."""
    if not _claim_result(path.name):
        return False
    try:
        return _deliver_claimed_result(path)[0]
    finally:
        _release_result(path.name)


def _results_outbox_loop(poll_s: float = 1.0) -> None:
    """HZ-1075: retries spooled results with TEST_RUNS_BACKOFF_S, and picks up
    the files a killed farmd left behind (tried at once)."""
    tries: dict[str, int] = {}
    next_at: dict[str, float] = {}
    while True:
        time.sleep(poll_s)
        try:
            now = time.time()
            present = {p.name: p for p in RESULTS_OUTBOX.glob("*.json")}
            for name in list(tries):
                if name not in present:
                    tries.pop(name, None)
                    next_at.pop(name, None)
            for name, path in sorted(present.items()):
                if name not in next_at:
                    # A file spooled moments ago is still on its first post.
                    try:
                        next_at[name] = path.stat().st_mtime + TEST_RUNS_BACKOFF_S[0]
                    except OSError:
                        continue
                if now < next_at[name]:
                    continue
                if _deliver_spooled_result(path):
                    tries.pop(name, None)
                    next_at.pop(name, None)
                    continue
                n = tries.get(name, 0) + 1
                tries[name] = n
                next_at[name] = time.time() + TEST_RUNS_BACKOFF_S[min(n, len(TEST_RUNS_BACKOFF_S) - 1)]
        except Exception as exc:
            print(f"farmd: results outbox error: {exc}", flush=True)


def _report_unusable_task(path: Path, why: str) -> bool:
    """HZ-130, moved here with the PM inbox (HZ-212): a queue/pm file that
    can never be launched is reported once, under the same retryable reason
    the old PM runner used, and released only once the server took it (or no
    longer knows the run). Otherwise it stays for the next tick."""
    run_id = path.stem
    error = f"farmd: PM task file {path.name} was unusable: {why}"
    print(f"farmd: run {run_id}: {error}", flush=True)
    status = _forward_result({"run_id": run_id, "ok": False, "error": error[:300], "reason": reasons.REASON["UNREACHABLE"]})
    if status is None or not (200 <= status < 300 or status == 404):
        return False
    path.unlink(missing_ok=True)
    return True


def _notify_started(run_id) -> bool:
    """Tells the Node server this run's agent actually launched — flips its
    watchdog from the queue-wait timer to the execution timer (HZ-57).
    Returns whether the run is still active server-side; a run cancelled
    while queued (its own queue watchdog fired, or a human acted) reports
    back False and must NOT be launched.

    Fails OPEN on any farmd/network problem (unreachable server, non-2xx):
    this call is an optimization, not the safety backstop — the server's own
    queue and execution timers are what actually bound a run that goes
    silent, so a failed notify here must not strand a legitimate task in the
    queue forever.
    """
    url = f"{HORIZON_URL}/api/farm/steps/{run_id}/started"
    for attempt in (1, 2):
        try:
            res = httpx.post(url, headers={"x-farm-secret": SHARED_SECRET}, timeout=15)
            if res.status_code == 200:
                return bool(res.json().get("active", True))
            print(f"farmd: started notify for run {run_id} -> {res.status_code}", flush=True)
            return True
        except Exception as exc:
            print(f"farmd: started notify attempt {attempt} for run {run_id} failed: {exc}", flush=True)
            time.sleep(2)
    return True


def _fetch_rules_override(task) -> dict | None:
    """HZ-246: the rules the server serves right now for this task's project
    and repo ({"project": str|None, "repo": str|None}; None means "use the
    file"), or None if the server can't be asked. One short attempt: a miss
    keeps the dispatch-time rules already in the task."""
    project = task.get("project") if isinstance(task.get("project"), dict) else {}
    item = task.get("item") if isinstance(task.get("item"), dict) else {}
    params = {k: v for k, v in (("project", project.get("name")), ("repo", item.get("repo"))) if isinstance(v, str)}
    try:
        res = httpx.get(
            f"{HORIZON_URL}/api/farm/rules", params=params, headers={"x-farm-secret": SHARED_SECRET}, timeout=5
        )
        if res.status_code != 200:
            print(f"farmd: rules refresh for run {task.get('run_id')} -> {res.status_code}", flush=True)
            return None
        data = res.json()
        return data if isinstance(data, dict) else None
    except Exception as exc:
        print(f"farmd: rules refresh for run {task.get('run_id')} failed: {exc}", flush=True)
        return None


def _refresh_rules(task) -> bool:
    """Re-resolves task["rules"] from the server's current DB rules, so a save
    made while the task was queued reaches this step. Returns whether it did;
    on a failed fetch the dispatch-time rules stand (never the bare file when
    a DB version was stamped)."""
    fresh = _fetch_rules_override(task)
    if fresh is None:
        return False
    project = task.get("project") if isinstance(task.get("project"), dict) else {}
    item = task.get("item") if isinstance(task.get("item"), dict) else {}
    task["rules_override"] = {k: v for k, v in fresh.items() if k in ("project", "repo") and isinstance(v, str)}
    task["rules"] = rules.resolve_rules(project.get("name"), item.get("repo"), task["rules_override"])
    return True


def _report_run_dead(run_id, name: str) -> bool:
    """HZ-101: reports a claimed run whose session is gone — the farm side of
    reconciliation. No retry loop here (unlike _notify_started/steps_result):
    a failed attempt must NOT remove the task file, so the next reconcile
    pass (RECONCILE_INTERVAL_S later) is the retry, not an inline sleep."""
    url = f"{HORIZON_URL}/api/farm/steps/{run_id}/fail"
    payload = {
        "error": f"farmd: session '{name}' is gone for run {run_id} (reconciliation)",
        # Already declared retryable in domain/reasons.json, which is where
        # the server's AUTO_RETRY_REASONS is derived from too (HZ-132) —
        # HZ-76's default-safe rule stands, no new reason is introduced.
        "reason": reasons.REASON["UNREACHABLE"],
    }
    try:
        res = httpx.post(url, json=payload, headers={"x-farm-secret": SHARED_SECRET}, timeout=15)
        print(f"farmd: reconcile reported run {run_id} dead -> {res.status_code}", flush=True)
        return res.status_code == 200
    except Exception as exc:
        print(f"farmd: reconcile could not report run {run_id} dead: {exc}", flush=True)
        return False


def _reconcile_one_claimed_run(task_path: Path) -> None:
    try:
        task = json.loads(task_path.read_text())
        run_id = str(task["run_id"])
        name = _run_session_name(task)
        claimed_at = task.get("claimed_at")
    except (json.JSONDecodeError, KeyError, OSError):
        return
    if claimed_at is None:
        # Claimed by a farmd build that predates HZ-101's stamp (or a
        # corrupt/edited file) — we cannot prove how long it's been claimed,
        # so we cannot tell "still launching" from "dead". Guardrail: when
        # the check can't be performed, do nothing.
        return
    if time.time() - claimed_at < farm_config.RECONCILE_GRACE_S:
        return  # _claim_and_launch has renamed the file but may not have
        # finished creating the tmux session yet.
    if tmux_mgr.session_exists(name):
        return  # alive — never touch it, never report it, never remove it
    if _result_outbox_path(run_id).exists():
        return  # HZ-1075: its result is spooled for the server, not lost
    if not _notify_started(run_id):
        # The server no longer considers this run active (a cancel whose
        # /steps/cancel callback to farmd was dropped, or a prior reconcile
        # pass's /fail already landed and this is a retry of the
        # not-yet-removed file). Release our own bookkeeping only — no kill
        # (nothing to kill, the session is already gone) and no /fail
        # report, which would double-report an already-resolved run.
        print(f"farmd: reconcile releasing run {run_id} — server no longer active", flush=True)
        task_path.unlink(missing_ok=True)
        _tenant_spool_path(run_id).unlink(missing_ok=True)
        run_token.discard(run_id, _run_token_dir())
        RUN_SESSIONS.pop(run_id, None)
        return
    if _report_run_dead(run_id, name):
        task_path.unlink(missing_ok=True)
        _tenant_spool_path(run_id).unlink(missing_ok=True)
        run_token.discard(run_id, _run_token_dir())
        RUN_SESSIONS.pop(run_id, None)
    # else: server unreachable or non-2xx — leave the file in place, the next
    # reconcile pass retries; an unreachable server is not evidence the run
    # is dead.


def _reconcile_claimed_runs() -> None:
    """HZ-101: farmd holds the truth about whether a claimed run's agent is
    alive — this closes the gap where a dead session was only discovered when
    the server's own execution timer expired (up to STEP_TIMEOUT_S later).
    Runs once at boot (after _adopt_existing) and on a loop while farmd is up
    (see _reconcile_loop).

    Proof of death is the absence of a session, nothing weaker: a live
    session is never touched, killed, or reported, and its task file is
    never removed — checked first, unconditionally, in
    _reconcile_one_claimed_run. Only once a session is confirmed gone do we
    ask the server whether it still considers the run active, to choose
    between reporting it dead and quietly releasing a run the server (e.g. a
    cancel) already gave up on.

    Each claimed run is isolated in its own try/except: one corrupt task
    file, or a crash unlinking one run's file (report already sent, disk
    error before removal), must not abort reconciliation of the rest of the
    batch — and must not crash the daemon, since this also runs inline at
    module import (farmd boot).
    """
    for task_path in sorted((QUEUE_DIR / "runs" / "active").glob("*.json")):
        if task_path.name.endswith(TENANT_SPOOL_SUFFIX):
            continue
        try:
            _reconcile_one_claimed_run(task_path)
        except Exception as exc:
            print(f"farmd: reconcile error for {task_path.name}: {exc}", flush=True)
    _sweep_orphan_tenant_spools()


# HZ-663: a tenant launch's 0600 spool, <run_id>.tenant.json beside the
# claimed task file. farm.tenant_launch unlinks it the moment it starts; one
# still here is a launch that never ran, and it holds the project's token.
TENANT_SPOOL_SUFFIX = ".tenant.json"


def _tenant_spool_path(run_id) -> Path:
    return QUEUE_DIR / "runs" / "active" / f"{run_id}{TENANT_SPOOL_SUFFIX}"


def _run_token_dir() -> Path:
    """HZ-1124: where run_token keeps each tenant run's token hash."""
    return QUEUE_DIR / "runs" / "active"


def _claimed(run_id: str) -> bool:
    return (QUEUE_DIR / "runs" / "active" / f"{run_id}.json").exists() or (QUEUE_DIR / "jobs" / "active" / f"{run_id}.json").exists()


def _sweep_orphan_tenant_spools() -> None:
    """Removes every tenant spool whose claimed task file is gone: no launch
    can still need it. HZ-772: a job's claimed task file is in jobs/active.
    HZ-1124: the same for a run's token hash — no run can still use it."""
    for spool in (QUEUE_DIR / "runs" / "active").glob(f"*{TENANT_SPOOL_SUFFIX}"):
        run_id = spool.name[: -len(TENANT_SPOOL_SUFFIX)]
        if not _claimed(run_id):
            spool.unlink(missing_ok=True)
    for run_id in run_token.run_ids(_run_token_dir()):
        if not _claimed(run_id):
            run_token.discard(run_id, _run_token_dir())


def _reconcile_loop() -> None:
    while True:
        time.sleep(farm_config.RECONCILE_INTERVAL_S)
        try:
            _reconcile_claimed_runs()
        except Exception as exc:
            print(f"farmd: reconcile error: {exc}", flush=True)


def _sweep_runs() -> None:
    """HZ-569: kill the capture workers, browsers and e2e servers whose run's
    owner is gone — a step killed by Stop or a crash, a pre-merge run past its
    cap, a check this farmd ran before it restarted. A run whose owner is
    still alive, in tmux or anywhere else, is never touched (run_reaper.sweep).
    Each kill is logged with its run, item and worktree.

    HZ-963: then the same kinds left untagged, or whose lease is gone, in an
    item or pre-merge workspace no run holds (workspace_sweep.sweep_check_orphans).

    HZ-1091: then the check runs' own temp dirs whose run is over
    (run_reaper.sweep_run_tmp). No pass failing ever stops another."""
    def log(line: str) -> None:
        print(f"farmd: {line}", flush=True)

    try:
        run_reaper.sweep(log=log)
    except Exception as exc:
        print(f"farmd: run sweep error: {type(exc).__name__}: {exc}", flush=True)
    try:
        workspace_sweep.sweep_check_orphans(log=log)
    except Exception as exc:
        print(f"farmd: orphan sweep error: {type(exc).__name__}: {exc}", flush=True)
    try:
        run_reaper.sweep_run_tmp(log=log)
    except Exception as exc:
        print(f"farmd: run temp sweep error: {type(exc).__name__}: {exc}", flush=True)


def _run_sweep_loop(stop: threading.Event | None = None) -> None:
    """Sweeps every RUN_SWEEP_INTERVAL_S (read each tick) until `stop` is set."""
    stop = stop or threading.Event()
    while not stop.wait(farm_config.RUN_SWEEP_INTERVAL_S):
        _sweep_runs()


# HZ-604: the most ids POST /api/farm/items/finished takes per call (its schema).
FINISHED_BATCH = 1000

# HZ-670: the cleanup tick's last count of defunct processes by parent, for
# /farm/status. None until a tick has run — and always with cleanup off.
_zombies: dict | None = None


def _fetch_finished(ids: list[str]) -> dict[str, str]:
    """HZ-604: POST /api/farm/items/finished — the subset of `ids` the server
    says is closed or abandoned, as lowercased id -> state. Raises on any
    failure (a 404 from an older server included), so the caller reaps
    nothing rather than guessing."""
    finished: dict[str, str] = {}
    for start in range(0, len(ids), FINISHED_BATCH):
        res = httpx.post(
            f"{HORIZON_URL}/api/farm/items/finished",
            json={"ids": ids[start : start + FINISHED_BATCH]},
            headers={"x-farm-secret": SHARED_SECRET},
            timeout=15,
        )
        res.raise_for_status()
        items = res.json().get("items")
        if not isinstance(items, list):
            raise ValueError("items/finished: no items list in the reply")
        for item in items:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                continue
            if item.get("state") in ("closed", "abandoned"):
                # The server answers "HZ-604"; worktree dirs are lowercased.
                finished[item["id"].lower()] = item["state"]
    return finished


def _reap_finished_items() -> None:
    """HZ-604: removes the item and pre-merge worktrees of every item the
    server reports closed or abandoned. An id it leaves out, or any failure
    asking, reaps nothing; a worktree in use is skipped until a later tick.
    Each outcome is logged with its repo and id.

    HZ-670: first kills the processes left running in those items' workspaces
    (farm/workspace_sweep.py) — including ones whose worktree an earlier tick
    already removed, so their ids join the one finished-items lookup."""
    held = workspaces.repos_with_worktrees()
    try:
        orphans = workspace_sweep.scan()
    except Exception as exc:
        orphans = []
        print(f"farmd: workspace sweep error: {type(exc).__name__}", flush=True)
    ids = sorted(
        {i for repo_ids in held.values() for i in repo_ids if len(i) <= 64 and premerge._ITEM_RE.match(i)}
        | {orphan.item_id for orphan in orphans}
    )
    if not ids:
        return
    try:
        finished = _fetch_finished(ids)
    except Exception as exc:
        print(f"farmd: reap skipped, finished-items lookup failed: {type(exc).__name__}: {exc}", flush=True)
        return
    try:
        workspace_sweep.kill(orphans, set(finished), log=lambda line: print(f"farmd: {line}", flush=True))
    except Exception as exc:
        print(f"farmd: workspace sweep error: {type(exc).__name__}", flush=True)
    for repo_full, repo_ids in sorted(held.items()):
        for item_id in sorted(repo_ids & finished.keys()):
            for worktree, reap in (("item", workspaces.reap_finished_item), ("premerge", premerge.reap_if_idle)):
                try:
                    outcome = reap(repo_full, item_id)
                except Exception as exc:
                    outcome = f"error {type(exc).__name__}: {exc}"
                if outcome != "absent":
                    print(f"farmd: reap {repo_full} {item_id} {worktree} {outcome} ({finished[item_id]})", flush=True)


def _cleanup_tick() -> None:
    """HZ-604: one clean-up pass. The /tmp sweep runs even when the reap
    could not ask the server. HZ-670: the zombie count goes first, so it is
    taken even when the reap fails."""
    global _zombies
    try:
        _zombies = workspace_sweep.count_zombies()
    except Exception as exc:
        print(f"farmd: zombie count error: {type(exc).__name__}: {exc}", flush=True)
    try:
        _reap_finished_items()
    except Exception as exc:
        print(f"farmd: reap error: {type(exc).__name__}: {exc}", flush=True)
    try:
        tmp_sweep.sweep(log=lambda line: print(f"farmd: {line}", flush=True))
    except Exception as exc:
        print(f"farmd: tmp sweep error: {type(exc).__name__}: {exc}", flush=True)


def _cleanup_loop(stop: threading.Event | None = None) -> None:
    """Ticks once straight away, then every CLEANUP_INTERVAL_S (read each
    tick) until `stop` is set. CLEANUP_INTERVAL_S <= 0 is off: no tick at all."""
    stop = stop or threading.Event()
    if farm_config.CLEANUP_INTERVAL_S <= 0:
        return
    _cleanup_tick()
    while farm_config.CLEANUP_INTERVAL_S > 0 and not stop.wait(farm_config.CLEANUP_INTERVAL_S):
        _cleanup_tick()


def _knowledge_sources() -> list[dict]:
    """HZ-537: GET /api/farm/knowledge/sources for farm/knowledge.py.
    HZ-758: only sources the server marks `internal` — farmd clones and
    fetches hubs as the farm user with $GITHUB_TOKEN, which must never touch
    a tenant repo. A source with no or another isolation is dropped."""
    res = httpx.get(
        f"{HORIZON_URL}/api/farm/knowledge/sources", headers={"x-farm-secret": SHARED_SECRET}, timeout=10
    )
    res.raise_for_status()
    sources = res.json().get("sources")
    if not isinstance(sources, list):
        return []
    return [s for s in sources if isinstance(s, dict) and s.get("isolation") == "internal"]


def _report_knowledge_doc(project_id: int, slug: str, body: dict) -> None:
    """HZ-537: PUT one knowledge_doc row for farm/knowledge.py."""
    res = httpx.put(
        f"{HORIZON_URL}/api/farm/knowledge/docs/{project_id}/{slug}",
        json=body,
        headers={"x-farm-secret": SHARED_SECRET},
        timeout=10,
    )
    res.raise_for_status()


def _knowledge_loop() -> None:
    """HZ-537: re-extracts project knowledge PDFs whose git sha changed
    (farm/knowledge.py). Inert while no project with its definitions switch on
    names a source: the server then lists none."""
    while True:
        time.sleep(farm_config.KNOWLEDGE_INTERVAL_S)
        try:
            knowledge.sync_once(_knowledge_sources, _report_knowledge_doc, provision=_provision_hub)
        except Exception as exc:
            print(f"farmd: knowledge sync error: {exc}", flush=True)


# HZ-662: a project's isolation, as the server sends it in the task's
# `project` dict. The same rule as server/src/projectIsolation.js; both run
# domain/fixtures/isolation-cases.json, so the two cannot drift.
ISOLATIONS = ("internal", "tenant")
# HZ-697: either a $NAME or a tenant's own `file:` ref (projectIsolation.js).
TOKEN_REF_RE = re.compile(r"^(\$[A-Z_][A-Z0-9_]*|file:/etc/horizon/tenant-tokens/[1-9][0-9]{0,9})$")
RUN_USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")


def _isolation_refusal(project) -> str | None:
    """Why the farm must not run this project's task, or None. Fails closed:
    an unknown isolation, or a tenant missing a valid github_token_ref or
    run_user, is refused. The reason names fields only — never the ref, and
    never a value.

    Named exception: a project dict with NO `isolation` key reads as
    internal. Tasks queued before HZ-662 carry no key, and every project
    that existed then is internal. A present but empty value (None, "",
    "TENANT") is still refused.
    TODO(HZ-663): make the key required once those tasks have drained."""
    if not isinstance(project, dict):
        return None  # no project: steps_run refuses it as `missing project`
    isolation = project.get("isolation", "internal")
    if isolation not in ISOLATIONS:
        return "unknown isolation: the farm will not run this project's items"
    if isolation == "internal":
        return None
    ref, run_user = project.get("githubTokenRef"), project.get("runUser")
    missing = [
        name
        for name, ok in (
            ("github_token_ref", isinstance(ref, str) and TOKEN_REF_RE.match(ref)),
            ("run_user", isinstance(run_user, str) and RUN_USER_RE.match(run_user)),
        )
        if not ok
    ]
    if not missing:
        return None
    return f"tenant project needs {' and '.join(missing)} before the farm runs it"


def _log_isolation_refusal(run_id, project: dict, reason: str) -> None:
    """The farm log line for a refused tenant task. It names the $NAME or
    `file:` reference only — never the value it resolves to, and never a ref
    of neither form (which could be a pasted token)."""
    ref = project.get("githubTokenRef") if isinstance(project, dict) else None
    shown = ref if isinstance(ref, str) and TOKEN_REF_RE.match(ref) else ("invalid" if ref else "none")
    print(f"farmd: refused run {run_id}: {reason} (token ref {shown})", flush=True)


def _is_tenant(task: dict) -> bool:
    return credentials.is_tenant_project(task.get("project"))


# HZ-772: a tenant job runs as its run user on the host; rootless containers
# for a nologin run user are not supported yet.
TENANT_JOB_HOST_ONLY = job_start.TENANT_HOST_ONLY


def _tenant_launch_refusal(task: dict) -> str | None:
    """Why a tenant task that passed _isolation_refusal still must not launch,
    or None (always None for an internal task). Fails closed: the token ref
    must resolve in farmd's env (never falling back to $GITHUB_TOKEN) and the
    test-env file, when one is named, must sit under the project's own
    directory (HZ-758: none is allowed). The reason names fields only. Kept
    apart from _isolation_refusal, whose rule is the table shared with
    server/src/projectIsolation.js."""
    if not _is_tenant(task):
        return None
    project = task["project"]
    try:
        credentials.resolve_token_ref(project.get("githubTokenRef"), project_id=project.get("id"))
    except credentials.TenantEnvError:
        return "tenant project needs a resolvable github_token_ref"
    try:
        login_env.tenant_env_path(task.get("test_env_file"), project.get("id"))
    except login_env.LoginEnvError:
        return "tenant test_env_file must live under the project's own directory"
    return None


def _run_user_home(run_user: str) -> str:
    try:
        return pwd.getpwnam(run_user).pw_dir
    except KeyError:
        raise credentials.TenantEnvError("run_user has no account on this host") from None


def _run_user_uid(run_user: str) -> int:
    try:
        return pwd.getpwnam(run_user).pw_uid
    except KeyError:
        raise credentials.TenantEnvError("run_user has no account on this host") from None


def _stamp_job_context(task: dict) -> None:
    """HZ-769: stamps a Run plan task with the env names Execute will resolve
    from and the uid it runs as — names only, never a value. An internal
    Execute is farmd's (its env, its uid). A tenant Execute (farm/tenant_job.py)
    resolves from its tenant session env and runs as the run user, so a
    tenant task gets those; when they cannot be built nothing is stamped, and
    the launch itself fails on the same error."""
    if not _is_tenant(task):
        task["job_env_names"] = job_env.host_env_names()
        task["job_uid"] = os.geteuid()
        return
    run_user = task["project"]["runUser"]
    try:
        env = credentials.tenant_session_env(task["project"], home=_run_user_home(run_user))
        uid = _run_user_uid(run_user)
    except credentials.TenantEnvError:
        return
    task["job_env_names"] = sorted(name for name, value in env.items() if value)
    task["job_uid"] = uid


def _stamp_preflight_context(task: dict) -> None:
    """HO-837: what a Preflight task needs from farmd — Execute's env names
    and uid (_stamp_job_context), whether job runs are on, and whether the
    repo's deploy target's deploy.lock is held now (None when it could not be
    read, which Preflight counts as a running deploy). Names and flags only;
    nothing is written and no lock is taken."""
    _stamp_job_context(task)
    task["jobs_enabled"] = _jobs_enabled()
    if task.get("deploy_state_key"):
        try:
            task["deploy_lock_held"] = preflight.deploy_lock_held(task["deploy_state_key"])
        except OSError:
            task["deploy_lock_held"] = None


def _tenant_spool(task: dict, entry: str = "agent") -> Path:
    """Writes the tenant session's whole env, its task and its test-env path
    to <run_id>.tenant.json, mode 0600, for farm.tenant_launch to hand to the
    run user over stdin. Raises TenantEnvError / LoginEnvError (fields only)
    with nothing written. HZ-772: `entry` tells tenant-entry what to exec —
    "agent" (farm.step_agent) or "job" (farm.tenant_job). A job's task rides
    under "job", not "task", so a tenant-entry from before HZ-772 (which
    ignores `entry`) refuses it rather than running it as an agent step.

    HZ-1124: the task copy here, and only here, carries the run's token
    (run_token): tenant-entry hands it over on stdin, the run pops it before
    anything else runs. The claimed task file never holds it."""
    project = task["project"]
    test_env_file = login_env.tenant_env_path(task.get("test_env_file"), project.get("id"))
    env = credentials.tenant_session_env(project, home=_run_user_home(project["runUser"]))
    path = _tenant_spool_path(task["run_id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f"{task['run_id']}.tenant.", suffix=".json.tmp")
    try:
        token = run_token.mint(task["run_id"], _run_token_dir())
        spooled = {**task, run_token.TASK_KEY: token}
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps({"entry": entry, "env": env, "job" if entry == "job" else "task": spooled, "test_env_file": test_env_file}))
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        run_token.discard(task["run_id"], _run_token_dir())
        raise
    return path


def _launch_tenant_session(name: str, task: dict, repo_root: Path, *, entry: str = "agent") -> None:
    """Launches a tenant run as its project's run_user: spool first, then a
    tmux line holding only the spool path and the user name — never a value.
    The spool is removed again if the session could not be created. A job
    session has no pipe-pane: its runner owns the only log."""
    run_user = task["project"]["runUser"]
    spool = _tenant_spool(task, entry)
    try:
        tmux_mgr.new_session(
            name,
            f"{sys.executable} -m {tmux_mgr.TENANT_LAUNCH_MODULE} --spool {shlex.quote(str(spool))} --run-user {run_user}",
            cwd=str(repo_root),
            log_file=None if entry == "job" else str(LOGS_DIR / f"{name}.log"),
            run_user=run_user,
        )
    except BaseException:
        spool.unlink(missing_ok=True)
        run_token.discard(task["run_id"], _run_token_dir())
        raise


def _claim_and_launch(task_path, runs_dir: Path, repo_root: Path) -> str | None:
    """Claims one queued task file (rename into runs/active) and launches its
    ephemeral tmux session — unless the server reports the run is no longer
    active, in which case the claimed file is dropped and nothing launches
    (HZ-57: a task must not run after the server has already given up on
    it, e.g. its queue watchdog already fired). Factored out of the
    dispatcher loop so it's testable without tmux/threads, same as
    _select_dispatchable above. Returns the launched session name, or None
    if the run was stale.

    HZ-662: a task whose project fails _isolation_refusal is refused before
    the claim and before _notify_started. The server is told why (the run
    fails with that reason) and the queue file is released once the server
    took it; otherwise it stays for the next tick's report."""
    task = json.loads(task_path.read_text())
    refusal = _isolation_refusal(task.get("project")) or _tenant_launch_refusal(task)
    if refusal:
        _log_isolation_refusal(task.get("run_id"), task.get("project"), refusal)
        status = _forward_result({"run_id": task.get("run_id"), "ok": False, "error": f"the farm refused this tenant item: {refusal}"})
        if status is not None and (200 <= status < 300 or status == 404):
            task_path.unlink(missing_ok=True)
        return None
    active = runs_dir / "active"
    active.mkdir(exist_ok=True)
    claimed = active / task_path.name
    task_path.rename(claimed)
    # HZ-101: stamped as its own write because rename() does not update
    # mtime — the reconciler needs a true "time since claimed" to tell a run
    # still mid-launch (session not created yet) from one whose session is
    # actually gone, and stat().st_mtime here would still read the original
    # enqueue time, not this claim.
    task["claimed_at"] = time.time()
    # HZ-130: atomic, same as the enqueue in steps_run —
    # _reconcile_one_claimed_run and _session_for_run both read this file
    # live, concurrently with this write. Behaviour is unchanged; only the
    # partial-read window is gone.
    _write_task_atomic(claimed, task)
    if not _notify_started(task["run_id"]):
        print(f"farmd: run {task['run_id']} no longer active server-side — not launching", flush=True)
        claimed.unlink(missing_ok=True)
        return None
    # HZ-246: the prompt is built from this file moments from now — read the
    # rules fresh here rather than trusting the enqueue-time stamp.
    if _refresh_rules(task):
        _write_task_atomic(claimed, task)
    # HZ-769: Run plan checks a plan against Execute's env and user — not
    # the step session's (tmux). Names only, never a value.
    if task.get("step", {}).get("label") == run_plan_requires.RUN_PLAN_LABEL:
        _stamp_job_context(task)
        _write_task_atomic(claimed, task)
    # HO-837: Preflight (a code-run step) checks the same env and user, plus
    # what only farmd can see: its job switch and the target's deploy.lock.
    elif steps.is_code_run((task.get("item") or {}).get("kind") or "change", task.get("step", {}).get("label")):
        _stamp_preflight_context(task)
        _write_task_atomic(claimed, task)
    name = _run_session_name(task)
    # HZ-212: same session naming, same per-run log, fresh interpreter and
    # env on every step. HZ-371: one runner for both lanes — the lane only
    # decides the queue and the cap. HZ-663: a tenant run launches as its
    # run_user instead, and (HZ-758) clones its own hub as that user.
    if _is_tenant(task):
        _launch_tenant_session(name, task, repo_root)
    else:
        tmux_mgr.new_session(
            name,
            f"{sys.executable} -m farm.step_agent --task {claimed}",
            cwd=str(repo_root),
            log_file=str(LOGS_DIR / f"{name}.log"),
        )
    RUN_SESSIONS[str(task["run_id"])] = name
    print(f"farmd: launched {name}", flush=True)
    return name


def _job_login_env(task: dict) -> dict[str, str]:
    """HZ-553: the Task repo's test-login file (job_env.login_values)."""
    return job_env.login_values(task.get("test_env_file"), task.get("repo_dir"))


def launch_job(task: dict) -> str:
    """Launches one job's detached runner in farm-job-<item>. The task holds
    the plan artifact and the approved hash — never secret values. Resolves
    the job's env farm-side into a 0600 file the runner unlinks at start, then
    launches with no pipe-pane (the runner owns the only log). Returns the
    tmux session name.

    HZ-415: the plan's cwd is resolved inside the task's repo_dir (the Task
    repo's deploy-target checkout) before anything else, and the job's .env
    is read from there — never from Horizon's own checkout. Raises
    run_plan.CwdRefused, with no file written and no session started, when it
    does not resolve; the runner checks again on its own start.

    HZ-440: with `task_clone`, repo_dir is the target's separate task clone;
    the runner fast-forwards it after this check, so a cwd or .env that
    exists only on the new origin/main is not seen here.

    HZ-553: the repo's test-login file is read after the cwd resolves and
    before anything is written; a LoginEnvError propagates with no file
    written and no session started. Its values go only into the 0600 env
    file — never os.environ."""
    from farm.config import LOGS_DIR as _LOGS, STATE_DIR as _STATE

    run_id = task["run_id"]
    item_id = task["item"]["id"]
    artifact = task.get("plan_artifact") or ""
    block = run_plan.extract(artifact)
    # HZ-431: a venv outside the checkout is refused here too (a CwdRefused).
    # HZ-416: only a host run uses the venv; a container run ignores it.
    # HZ-491: the server's effective runner, never the block's own field.
    # HO-837: the same check Preflight makes before Approve the run.
    cwd, _ = job_start.resolve_dirs(
        task.get("repo_dir"), block["cwd"], runner=task["runner"], venv_dir=task.get("venv_dir"), forbid=str(task_job.HORIZON_ROOT)
    )
    login = _job_login_env(task)
    env_values = _resolve_job_env(cwd, block.get("env", {}), login)
    active = QUEUE_DIR / "jobs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    env_path = active / f"{run_id}.env.json"
    fd, tmp_name = tempfile.mkstemp(dir=str(active), prefix=f"{run_id}.env.", suffix=".json.tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps({"env": env_values, "redact": _job_redact_values(cwd, login)}))
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, env_path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise
    task["env_file"] = str(env_path)
    task["claimed_at"] = time.time()
    # HO-838: what the runner's prerequisite re-check needs from farmd.
    _stamp_preflight_context(task)
    claimed = active / f"{run_id}.json"
    _write_task_atomic(claimed, task)
    name = _job_session_name(item_id)
    # The runner itself starts in Horizon's checkout; only its commands move.
    tmux_mgr.new_session(name, f"{sys.executable} -m farm.task_job --task {claimed}", cwd=str(task_job.HORIZON_ROOT))
    JOB_SESSIONS[str(run_id)] = name
    (_STATE / "jobs").mkdir(parents=True, exist_ok=True)
    _LOGS.mkdir(parents=True, exist_ok=True)
    print(f"farmd: launched {name} for run {run_id}", flush=True)
    return name


def _tenant_job_results_dir(task: dict) -> Path:
    """HZ-772: where a tenant job's runner writes its state and log —
    TENANT_JOBS_DIR/<project id>, which the run user owns and farmd reads."""
    return Path(farm_config.TENANT_JOBS_DIR) / str(task["project"]["id"])


def launch_tenant_job(task: dict) -> str:
    """HZ-772: launches a tenant job's runner as its project's run_user, in
    farm-job-<item>. farmd writes only its own claimed task file — no env
    file, and no repo_dir, venv or task clone of the server's: the run user
    clones, resolves and reads its own (farm/tenant_job.py). The runner
    writes its state and log to the project's results dir. Raises
    credentials.TenantEnvError or login_env.LoginEnvError (fields only) with
    no file left and no session started."""
    refusal = _tenant_launch_refusal(task)
    if refusal:
        raise credentials.TenantEnvError(refusal)
    if task.get("runner") != "host":
        raise credentials.TenantEnvError(TENANT_JOB_HOST_ONLY)
    project_id = task["project"].get("id")
    if isinstance(project_id, bool) or not str(project_id).isdigit():
        raise credentials.TenantEnvError("tenant project needs a numeric id")
    run_id = task["run_id"]
    item_id = task["item"]["id"]
    for key in ("repo_dir", "venv_dir", "task_clone", "env_file"):
        task.pop(key, None)
    task["results_dir"] = str(_tenant_job_results_dir(task))
    task["claimed_at"] = time.time()
    # HO-838: the run user's env names and uid, the jobs switch and the
    # deploy lock, for the tenant runner's prerequisite re-check.
    _stamp_preflight_context(task)
    active = QUEUE_DIR / "jobs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    claimed = active / f"{run_id}.json"
    _write_task_atomic(claimed, task)
    name = _job_session_name(item_id)
    try:
        # The runner starts in Horizon's checkout, as an internal one does.
        _launch_tenant_session(name, task, task_job.HORIZON_ROOT, entry="job")
    except BaseException:
        claimed.unlink(missing_ok=True)
        raise
    JOB_SESSIONS[str(run_id)] = name
    print(f"farmd: launched {name} for run {run_id} as {task['project']['runUser']}", flush=True)
    return name


def _job_paths(run_id, task: dict) -> tuple[Path, Path]:
    """(state file, log) of a job. HZ-772: a tenant job's are in its
    project's results dir, never in farmd's own STATE_DIR or LOGS_DIR."""
    item_id = task["item"]["id"]
    if _is_tenant(task):
        return task_job.tenant_result_paths(_tenant_job_results_dir(task), item_id)
    from farm.config import STATE_DIR as _STATE

    return _STATE / "jobs" / f"{item_id}.json", _job_log_path(run_id, item_id)


# HZ-378: an Execute artifact's own ceiling — the runner's summary plus its
# full redacted log. Mirrors server/src/orchestrator.js's JOB_LOG_MAX_CHARS:
# farmd caps before the POST (the route's body limit is 1 MB) and the server
# caps again on receipt, so the two can never disagree about the marker.
JOB_LOG_MAX_CHARS = 512 * 1024
JOB_LOG_TRUNCATED_MARKER = "\n\n[...truncated: job log exceeded 512 KB; showing the first 512 KB]"


def cap_job_artifact(text: str) -> str:
    content = text or ""
    if len(content) > JOB_LOG_MAX_CHARS:
        return content[:JOB_LOG_MAX_CHARS] + JOB_LOG_TRUNCATED_MARKER
    return content


def job_artifact_md(
    summary_text: str,
    log_text: str,
    *,
    commands: list[str] | None = None,
    reports_md: str = "",
    full_log: str = "",
    db_changes_md: str = "",
    outputs_md: str = "",
) -> str:
    """The Execute step's artifact: the one-line summary plus the runner's
    redacted log, capped with a marker. Pure, so tests cover it without
    tmux or threads.

    HZ-434: with `commands` it is this attempt's evidence — each command's
    outcome, the plan's report files, then only this attempt's log. The
    server's digest keeps sections head-first, so the reports come before
    the log and the `Full log:` pointer sits in the first section.

    HZ-814: `db_changes_md`, the `## Database changes` table, comes before
    the reports, so the digest keeps it ahead of a long report or log.

    HZ-815: `outputs_md`, the `## Outputs` list of the plan's media, follows
    it; "" (no `outputs`) leaves the artifact exactly as before."""
    if commands is None:
        return cap_job_artifact(f"## Commands\n{summary_text}\n\n## Log\n{log_text or '(no output)'}\n")
    head = "\n".join([summary_text, *commands] + ([f"\n{full_log}"] if full_log else []))
    reports = f"{reports_md}\n" if reports_md else ""
    changes = f"{db_changes_md}\n" if db_changes_md else ""
    media = f"{outputs_md}\n" if outputs_md else ""
    return cap_job_artifact(
        f"{job_reports.COMMANDS_HEADING}\n{head}\n\n{changes}{media}{reports}{job_reports.ATTEMPT_LOG_HEADING}\n{log_text or '(no output)'}\n"
    )


def _command_lines(entries, secrets: dict) -> list[str]:
    """One line per state command: its outcome, then its redacted text."""
    lines = []
    for c in entries or []:
        if not isinstance(c, dict):
            continue
        command = redact(str(c.get("command", "")), secrets)
        if c.get("status") == "done" and c.get("exit_code") is not None:
            outcome = f"exit {c['exit_code']}"
        else:
            outcome = "not run" if c.get("status") == "pending" else str(c.get("status") or "not run")
        earlier = " (passed in an earlier attempt)" if c.get("resumed") else ""
        # HZ-416: e.g. the container's memory limit killed it.
        why = f" — {c['failure_reason']}" if isinstance(c.get("failure_reason"), str) else ""
        lines.append(f"- {outcome} — `{command}`{earlier}{why}")
    return lines


def _read_attempt_log(log_path: Path, offset) -> tuple[str, int, int]:
    """(text, start, end): the log from byte `offset` on, decoded. An offset
    past the end (a log replaced since) reads from the start. Reads no more
    than the artifact cap can hold."""
    try:
        with log_path.open("rb") as f:
            end = os.fstat(f.fileno()).st_size
            start = offset if isinstance(offset, int) and not isinstance(offset, bool) and 0 <= offset <= end else 0
            f.seek(start)
            data = f.read(JOB_LOG_MAX_CHARS * 4 + 1)
    except OSError:
        return "", 0, 0
    return data.decode("utf-8", "replace"), start, end


def _poll_jobs() -> None:
    """Forwards finished jobs to the server once, then releases their task
    files. Called from _watchdog (no third loop thread) and directly by
    tests. Each job isolated: one corrupt file never aborts the rest.

    HZ-408: a task file is released only once the server answered 2xx or 4xx.
    No answer or a 5xx (the server restarting in a deploy) keeps it for the
    next poll, so a result is never lost; a resend after a crash between the
    server's ack and the unlink is answered stale, so the run ends once."""
    for task_path in sorted((QUEUE_DIR / "jobs" / "active").glob("*.json")):
        if task_path.name.endswith(".env.json") or task_path.name.endswith(".json.tmp"):
            continue
        try:
            task = json.loads(task_path.read_text())
            run_id = str(task["run_id"])
            item_id = task["item"]["id"]
            state_file, log_path = _job_paths(run_id, task)
            try:
                state = json.loads(state_file.read_text())
            except (OSError, json.JSONDecodeError):
                state = None
            # A previous run's state (before a Resume or re-dispatch) stays on
            # disk until the new runner overwrites it: never report it as this run's.
            if state and str(state.get("run_id")) != run_id:
                state = None
            if not state or state.get("status") == "running":
                name = JOB_SESSIONS.get(run_id) or _job_session_name(item_id)
                if tmux_mgr.session_exists(name):
                    continue
                # Session gone with no terminal state: report it dead once.
                if _report_run_dead(run_id, name):
                    task_path.unlink(missing_ok=True)
                    JOB_SESSIONS.pop(run_id, None)
                continue
            status = state.get("status")
            summary = state.get("summary") or {}
            if status == "finished":
                run_n = summary.get("run", 0)
                passed = summary.get("passed", 0)
                failed = summary.get("failed", 0)
                failing = ", ".join(summary.get("failing") or [])
                text = f"{run_n} command(s) run, {passed} passed, {failed} failed"
                if failing:
                    text += f": {failing}"
                if "log_offset" in state:
                    # HZ-434: this attempt's slice of the append-only log.
                    log_text, start, end = _read_attempt_log(log_path, state.get("log_offset"))
                    artifact_md = job_artifact_md(
                        text,
                        log_text,
                        commands=_command_lines(state.get("commands"), _job_secrets(task)),
                        reports_md=job_reports.reports_md(state.get("reports") or []),
                        db_changes_md=db_changes.changes_md(state.get("db_changes")),
                        outputs_md=job_media.outputs_md(state.get("media")),
                        full_log=(
                            f"Full log: `{log_path}` (this attempt is bytes {start:,}–{end:,}); "
                            f"also `GET /api/items/{item_id}/job/log?format=text`."
                        ),
                    )
                else:
                    # A runner from before HZ-434 wrote no offset: today's shape.
                    try:
                        log_text = log_path.read_text()
                    except OSError:
                        log_text = ""
                    artifact_md = job_artifact_md(text, log_text)
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": True,
                        "summary": text[:600],
                        "artifacts": {"artifact_md": artifact_md},
                        "job_view": _job_view(run_id, task),
                    }
                )
            elif status == "budget_exceeded":
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": False,
                        "error": "the job ran past the run plan's time budget and was stopped",
                        "reason": reasons.REASON["JOB_BUDGET_EXCEEDED"],
                        "job_view": _job_view(run_id, task),
                    }
                )
            elif status == "hash_mismatch":
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": False,
                        "error": "the run plan changed since it was approved — send it back to Run plan and approve it again",
                        "reason": reasons.REASON["PLAN_CHANGED_SINCE_APPROVAL"],
                    }
                )
            elif status == "cwd_refused":
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": False,
                        "error": f"Execute refused: {state.get('refusal') or 'cwd refused'}"[:300],
                        "reason": reasons.REASON["JOB_CWD_REFUSED"],
                        "job_view": _job_view(run_id, task),
                    }
                )
            elif status == "prereq_refused":
                # HO-838: the runner's prerequisite re-check refused before
                # any command. The same tag as the server's dispatch re-check.
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": False,
                        "error": preflight.drift_text(state.get("unmet") or [])[:PREREQ_DRIFT_ERROR_MAX],
                        "reason": reasons.REASON["PREREQ_DRIFT"],
                        "job_view": _job_view(run_id, task),
                    }
                )
            elif status == "container_unavailable":
                code = _forward_result(
                    {
                        "run_id": task["run_id"],
                        "ok": False,
                        "error": f"Execute refused: {state.get('refusal') or 'no container to run in'}"[:300],
                        "reason": reasons.REASON["JOB_CONTAINER_UNAVAILABLE"],
                        "job_view": _job_view(run_id, task),
                    }
                )
            else:
                continue
            if code is None or code >= 500:
                print(f"farmd: job result for run {run_id} not delivered ({code}) — kept for the next poll", flush=True)
                continue
            if code >= 400:
                print(f"farmd: job result for run {run_id} refused ({code}) — task file released, result not recorded", flush=True)
            task_path.unlink(missing_ok=True)
            (task_path.parent / f"{task['run_id']}.env.json").unlink(missing_ok=True)
            run_token.discard(run_id, _run_token_dir())
            JOB_SESSIONS.pop(run_id, None)
        except Exception as exc:
            print(f"farmd: job poll error for {task_path.name}: {exc}", flush=True)


def _queued(queue: Path) -> list[Path]:
    """Queued task files, oldest first; a file cancelled between the glob
    and the stat sorts out of this batch."""
    dated = []
    for path in queue.glob("*.json"):
        try:
            dated.append((path.stat().st_mtime, path))
        except OSError:
            continue
    return [path for _mtime, path in sorted(dated, key=lambda pair: pair[0])]


def _dispatch_pm_lane(runs_dir: Path, repo_root: Path) -> None:
    launch, unusable = _select_pm_dispatchable(_queued(QUEUE_DIR / "pm"), _ephemeral_sessions())
    # One report per tick, as the old PM poll did: a report can block on the
    # server for up to two timeouts, and this thread also feeds the runs lane.
    for task_path, why in unusable[:1]:
        _report_unusable_task(task_path, why)
    for task_path in launch:
        _claim_and_launch(task_path, runs_dir, repo_root)


def _dispatch_runs_lane(runs_dir: Path, repo_root: Path) -> None:
    sessions = _ephemeral_sessions()
    slots, long_slots = _runs_lane_slots(sessions)
    if slots <= 0:
        return
    queued = _by_stage(_queued(runs_dir))
    if not queued:
        return
    check_budget = _check_start_budget()
    for task_path in _select_dispatchable(queued, sessions, slots, long_slots, check_budget):
        _claim_and_launch(task_path, runs_dir, repo_root)


def _dispatch_tick() -> None:
    """One dispatcher pass. Each lane has its own try, so an error in one
    can never starve the other."""
    runs_dir = QUEUE_DIR / "runs"
    repo_root = Path(__file__).resolve().parent.parent
    for lane, dispatch in (("pm", _dispatch_pm_lane), ("runs", _dispatch_runs_lane)):
        try:
            dispatch(runs_dir, repo_root)
        except Exception as exc:
            print(f"farmd: dispatcher error ({lane} lane): {exc}", flush=True)


def _ephemeral_dispatcher() -> None:
    """Launches queued steps: PM steps at most PM_LANE_CAP at once, every
    other step at most MAX_EPHEMERAL at once, plus FARM_EXPRESS_SLOTS more
    for short steps only (HZ-477), furthest-along stage first."""
    while True:
        time.sleep(farm_config.TEST_DISPATCH_INTERVAL_S)
        if state["status"] != "running":
            continue
        _dispatch_tick()


def _concierge_session_name() -> str:
    return CONCIERGE_SESSION if state["project"] else ""


def _retire_legacy_concierge_sessions() -> list[str]:
    """HZ-209: kills any per-project farm-concierge-<slug> session on this
    FARM_HOME — an older farmd's, or one left from before the active project
    changed — so exactly one concierge ever polls WhatsApp. Never kills
    CONCIERGE_SESSION, and leaves another FARM_HOME's sessions alone. Its
    state files stay; the shared concierge copies them once on start."""
    killed = []
    for name in tmux_mgr.list_farm_sessions():
        if not name.startswith(CONCIERGE_SESSION_PREFIX) or name == CONCIERGE_SESSION:
            continue
        if not _session_in_this_farm(name):
            print(f"farmd: leaving concierge session {name} alone — not running under {farm_config.FARM_HOME}", flush=True)
            continue
        tmux_mgr.kill_session(name)
        killed.append(name)
    if killed:
        print(f"farmd: retired per-project concierge session(s) {killed} — one {CONCIERGE_SESSION} serves them all", flush=True)
    return killed


def _maybe_launch_concierge(after_drain: bool = False) -> bool:
    """WhatsApp concierge (HZ-7) — launches only with FARM_WA_ENABLED=1.
    HZ-1055: it serves WhatsApp only; the Agent screen's turns are
    AGENT_SESSION's. FARM_AGENT_DISABLED (test harnesses only) keeps it from
    launching.

    HZ-209: one session, CONCIERGE_SESSION, for every enabled project. Every
    launch (boot and the watchdog's revive) retires per-project sessions
    first, so a second concierge can never run alongside it.

    HZ-1056: no launch while it drains for a code update — new_session would
    kill it mid-message. Only the drain thread, once it ends, passes
    after_drain."""
    if not farm_config.FARM_WA_ENABLED or farm_config.FARM_AGENT_DISABLED or not state["project"]:
        return False
    if not _launch_allowed(CONCIERGE_SESSION, after_drain):
        return False
    _retire_legacy_concierge_sessions()
    slug = slugify(state["project"]["name"])
    repo_root = Path(__file__).resolve().parent.parent
    tmux_mgr.new_session(
        CONCIERGE_SESSION,
        f"{sys.executable} -m farm.concierge_agent --project '{state['project']['name']}' --legacy-slug {slug}",
        cwd=str(repo_root),
        log_file=str(LOGS_DIR / "concierge-_shared.log"),
    )
    return True


def _maybe_launch_agent(after_drain: bool = False) -> bool:
    """HZ-1055: the web project agent — launches whenever the farm has a
    project, whatever FARM_WA_ENABLED says. FARM_AGENT_DISABLED (test
    harnesses only) keeps it from launching. new_session kills a running
    AGENT_SESSION first, so exactly one process drains the inbox — which is
    why, HZ-1056, no launch replaces it while it drains."""
    if farm_config.FARM_AGENT_DISABLED or not state["project"]:
        return False
    if not _launch_allowed(AGENT_SESSION, after_drain):
        return False
    tmux_mgr.new_session(
        AGENT_SESSION,
        f"{sys.executable} -m farm.project_agent",
        cwd=str(Path(__file__).resolve().parent.parent),
        log_file=str(LOGS_DIR / "agent-_shared.log"),
    )
    return True


def _retire_concierge_with_whatsapp_off() -> bool:
    """HZ-1055: with WhatsApp off no concierge runs. One an older farmd left
    (HZ-1053 ran it with WhatsApp off, draining the inbox) is killed, so
    AGENT_SESSION alone drains it. Never under FARM_AGENT_DISABLED (a test
    farmd), and never another FARM_HOME's session."""
    if farm_config.FARM_WA_ENABLED or farm_config.FARM_AGENT_DISABLED:
        return False
    if not tmux_mgr.session_exists(CONCIERGE_SESSION) or not _session_in_this_farm(CONCIERGE_SESSION):
        return False
    tmux_mgr.kill_session(CONCIERGE_SESSION)
    print(f"farmd: retired {CONCIERGE_SESSION} — WhatsApp is off, and {AGENT_SESSION} serves the Agent screen", flush=True)
    return True


def _launch_project_agents() -> None:
    """HZ-1055: at every boot — /farm/start and the adopt path alike — the
    web agent and (WhatsApp on) the concierge are brought up. HZ-1056: one
    still running from before the restart is kept if the code it loaded is
    unchanged, and drained and relaunched if not (_reconcile_agent_code)."""
    with _lock:
        _agent_code["deployed_commit"] = agent_version.repo_head()
    _reconcile_agent_code(AGENT_SESSION)
    if farm_config.FARM_WA_ENABLED:
        _reconcile_agent_code(CONCIERGE_SESSION)
    else:
        _retire_concierge_with_whatsapp_off()


# ---- HZ-1056: relaunch an agent after a deploy changed its code ----
# Every deploy restarts farmd, but KillMode=process keeps the agents' sessions
# alive on the code they loaded. At boot farmd compares what each loaded
# (agent_version's version record) with the checkout: unchanged, it keeps
# running; changed, farmd asks it to drain and relaunches it. Only
# AGENT_SESSION and CONCIERGE_SESSION are ever stopped — never farmd or any
# other session. Both follow the one rule.
_agent_code = {"deployed_commit": None}  # the checkout's HEAD, read at boot
_agents = {
    session: {
        "key": key,
        "confirmed_pid": None,  # the process farmd found running unchanged code
        "state": agent_version.STATE_CURRENT,  # or STATE_DRAINING
        "drain_started_at": None,
        # The kept web agent's FARM_AGENT_SECRET, hashed: an older boot
        # minted it, and that process holds it until it is relaunched.
        "kept_secret_sha256": None,
    }
    for session, key in ((AGENT_SESSION, agent_version.WEB), (CONCIERGE_SESSION, agent_version.WHATSAPP))
}
DRAIN_KILLED_ERROR = "No reply: the agent restarted for a deploy before this turn finished"
_SHA256 = re.compile(r"[0-9a-f]{64}")


def _agent_launchers() -> dict:
    return {AGENT_SESSION: _maybe_launch_agent, CONCIERGE_SESSION: _maybe_launch_concierge}


def _launch_allowed(session: str, after_drain: bool) -> bool:
    """Every launch of `session` comes through here: none while it drains.
    A launch starts a fresh process, so the record is reset for it."""
    with _lock:
        record = _agents[session]
        if record["state"] == agent_version.STATE_DRAINING and not after_drain:
            print(f"farmd: launch of {session} held — it is draining for a code update", flush=True)
            return False
        record.update(state=agent_version.STATE_CURRENT, confirmed_pid=None, drain_started_at=None, kept_secret_sha256=None)
    agent_version.clear_drain(record["key"])
    return True


def _agent_draining(session: str) -> bool:
    with _lock:
        record = _agents.get(session)
        return record is not None and record["state"] == agent_version.STATE_DRAINING


def _agent_secret_matches(supplied: str) -> bool:
    """FARM_AGENT_SECRET from this boot, or the one a web agent kept on
    unchanged code — or still draining — holds from the boot that launched it."""
    if _secret_matches(supplied, farm_config.FARM_AGENT_SECRET):
        return True
    with _lock:
        kept = _agents[AGENT_SESSION]["kept_secret_sha256"]
    return bool(kept and supplied) and hmac.compare_digest(agent_version.secret_digest(supplied), kept)


def _running_agent_pid(session: str, version: dict | None) -> int | None:
    """The pid the version record names, if that process is alive in
    `session`: a pane pid or one of its descendants."""
    pid = (version or {}).get("pid")
    if not isinstance(pid, int) or not Path(f"/proc/{pid}").exists():
        return None
    for pane in tmux_mgr.pane_pids(session):
        if pid == pane or pid in pause.descendants(pane):
            return pid
    return None


def _reconcile_agent_code(session: str) -> None:
    """The session survived the restart: keep it if its code is unchanged,
    drain it if not. With no session, launch it now."""
    if farm_config.FARM_AGENT_DISABLED or _agent_draining(session):
        return
    launch = _agent_launchers()[session]
    if not tmux_mgr.session_exists(session):
        if launch():
            print(f"farmd: {session} launched", flush=True)
        return
    if not _session_in_this_farm(session):
        print(f"farmd: leaving {session} alone — not running under {farm_config.FARM_HOME}", flush=True)
        return
    record = _agents[session]
    version = agent_version.read_version(record["key"])
    pid = _running_agent_pid(session, version)
    if pid is None:
        print(f"farmd: {session} left no version record (it predates HZ-1056) — relaunching it", flush=True)
    elif session == AGENT_SESSION and not _SHA256.fullmatch(str(version.get("secret_sha256") or "")):
        print(f"farmd: {session} pid {pid} recorded no credential — relaunching it", flush=True)
    else:
        stale = agent_version.changed(version["fingerprint"])
        if not stale:
            with _lock:
                record.update(confirmed_pid=pid, kept_secret_sha256=version.get("secret_sha256") if session == AGENT_SESSION else None)
            print(f"farmd: {session} pid {pid} runs unchanged code — kept on {_agent_code['deployed_commit']}", flush=True)
            return
        print(f"farmd: a deploy changed {session}'s code ({len(stale)} file(s), e.g. {stale[0]}) — draining pid {pid}", flush=True)
        if session == AGENT_SESSION:
            # The turn it finishes may propose a change set with the older
            # boot's credential, so farmd accepts that until the drain ends.
            _start_drain(session, pid, farm_config.FARM_AGENT_DRAIN_LIMIT_S, version["secret_sha256"])
            return
    _start_drain(session, pid, farm_config.FARM_AGENT_DRAIN_LIMIT_S)


def _start_drain(session: str, pid: int | None, limit_s: int, secret_sha256: str | None = None) -> None:
    record = _agents[session]
    with _lock:
        record.update(state=agent_version.STATE_DRAINING, confirmed_pid=None, drain_started_at=_now(), kept_secret_sha256=secret_sha256)
    agent_version.request_drain(record["key"], pid)
    threading.Thread(target=_drain_agent, args=(session, pid, limit_s), name=f"farmd-drain-{record['key']}", daemon=True).start()


def _drain_agent(session: str, pid: int | None, limit_s: int) -> None:
    """Waits up to limit_s for the agent to finish its turn and exit, then
    relaunches it. Past the limit it stops the agent (_force_stop_agent)."""
    deadline = time.monotonic() + limit_s
    while time.monotonic() < deadline and tmux_mgr.session_exists(session):
        time.sleep(1)
    if tmux_mgr.session_exists(session):
        print(f"farmd: {session} still busy after the {limit_s}s drain limit — stopping it", flush=True)
        _force_stop_agent(session, pid)
    else:
        print(f"farmd: {session} drained", flush=True)
    try:
        if _agent_launchers()[session](after_drain=True):
            print(f"farmd: {session} relaunched on the deployed code", flush=True)
    except Exception as exc:
        print(f"farmd: {session} relaunch failed: {exc}", flush=True)
    finally:
        with _lock:
            if _agents[session]["state"] == agent_version.STATE_DRAINING:
                _agents[session].update(state=agent_version.STATE_CURRENT, drain_started_at=None, kept_secret_sha256=None)


def _force_stop_agent(session: str, pid: int | None) -> None:
    """Kills the session's whole process tree — the model it spawned too,
    which tmux's SIGHUP may not reach — then the session. The pane
    processes die first, never frozen (tmux wakes a frozen pane); then the
    rest of the tree is frozen and killed. Fails only the turns this
    agent claimed (or one with no claimedBy, from an agent older than
    HZ-1056); pending() never returns a failed turn, so none runs again."""
    # The whole tree is read before the first signal: killing the panes
    # reparents their children to init, so a later lookup would miss them.
    panes = tmux_mgr.pane_pids(session)
    tree = set(panes)
    for pane in panes:
        tree.update(pause.descendants(pane))
    rest = tree - set(panes)
    # The pane processes first, and dead, never frozen: tmux wakes a frozen
    # pane with SIGCONT, so the agent could see its model die and record a
    # failure of its own. With the panes gone, the rest is frozen before
    # the final kill so nothing else observes the teardown either.
    for victim in panes:
        try:
            os.kill(victim, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    for sig in (signal.SIGSTOP, signal.SIGKILL):
        for victim in rest:
            try:
                os.kill(victim, sig)
            except (ProcessLookupError, PermissionError):
                pass
    tmux_mgr.kill_session(session)
    killed = tree | ({pid} if pid is not None else set())
    for turn in project_agent_inbox.claimed():
        by = turn.get("claimedBy")
        if isinstance(by, dict) and by.get("pid") not in killed:
            continue
        if not isinstance(by, dict) and session != AGENT_SESSION:
            continue  # an unattributed turn is the web agent's to fail
        # HZ-1057: an agent stopped for a deploy is an agent that is not running.
        project_agent_inbox.fail(turn["projectId"], turn["turnId"], project_agent_inbox.AGENT_NOT_RUNNING, DRAIN_KILLED_ERROR)
        print(f"farmd: turn {turn['turnId']} failed — the agent was stopped mid-turn for a deploy", flush=True)


def _process_status(session: str) -> dict:
    """One agent process: `commit` is the effective commit — the deployed
    one once farmd confirmed the code it loaded is unchanged, else the one it
    started on. `match` is false while it drains. Never raises."""
    with _lock:
        snap = dict(_agents[session])
        deployed = _agent_code["deployed_commit"]
    out = {
        "state": agent_version.STATE_NOT_RUNNING,
        "pid": None,
        "commit": None,
        "started_commit": None,
        "deployed_commit": deployed,
        "match": False,
        "drain_started_at": snap["drain_started_at"],
    }
    try:
        version = agent_version.read_version(snap["key"])
        pid = _running_agent_pid(session, version)
    except Exception:
        pid = None
    if pid is not None:
        started = version.get("commit") if isinstance(version.get("commit"), str) else None
        commit = deployed if pid == snap["confirmed_pid"] else started
        out.update(pid=pid, commit=commit, started_commit=started, state=agent_version.STATE_CURRENT)
    if snap["state"] == agent_version.STATE_DRAINING:
        out["state"] = agent_version.STATE_DRAINING
    out["match"] = out["state"] == agent_version.STATE_CURRENT and out["commit"] is not None and out["commit"] == deployed
    return out


def _agent_status() -> dict:
    """/farm/status's agent block: the web project agent, with the WhatsApp
    concierge's own process under `whatsapp` (None when WhatsApp is off)."""
    out = _process_status(AGENT_SESSION)
    out["drain_limit_s"] = farm_config.FARM_AGENT_DRAIN_LIMIT_S
    out["whatsapp"] = _process_status(CONCIERGE_SESSION) if farm_config.FARM_WA_ENABLED else None
    return out


def _watchdog() -> None:
    """The web project agent or the WhatsApp concierge dies (a stray Ctrl-C
    in an attached pane, a crash) — revive it (HZ-1055: the agent with or
    without WhatsApp). PM steps have no long-lived session to revive (HZ-212): a dead
    farm-run-* session is reconcile's job. Finished jobs are forwarded here
    too (HZ-378) — no third loop thread.

    HZ-1133: an error in one pass is logged and the next pass runs — the
    thread must never end, or finished jobs stop being forwarded. A failed
    session check (e.g. a tmux timeout) is not "session gone": no revive."""
    while True:
        time.sleep(farm_config.TEST_WATCHDOG_INTERVAL_S)
        try:
            with _lock:
                if state["status"] != "running" or not state["project"]:
                    continue
                wanted = [] if farm_config.FARM_AGENT_DISABLED else [(AGENT_SESSION, _maybe_launch_agent)]
                if wanted and farm_config.FARM_WA_ENABLED:
                    wanted.append((_concierge_session_name(), _maybe_launch_concierge))
            for name, launch in wanted:
                try:
                    # HZ-1056: a draining session is its drain thread's to relaunch.
                    if tmux_mgr.session_exists(name) or _agent_draining(name):
                        continue
                except Exception as exc:
                    print(f"farmd: watchdog session check failed for {name}: {exc}", flush=True)
                    continue
                print(f"farmd: watchdog reviving dead session {name}", flush=True)
                try:
                    launch()
                except Exception as exc:
                    print(f"farmd: watchdog revive failed: {exc}", flush=True)
            try:
                _poll_jobs()
            except Exception as exc:
                print(f"farmd: job poll failed: {exc}", flush=True)
        except Exception as exc:
            print(f"farmd: watchdog pass failed: {exc}", flush=True)


def _non_empty_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


# HZ-207: /farm/start provisions hubs only for the farm project's repos, so a
# task from any other enabled project may name a repo with no hub yet. Its
# clone runs in the background; the runs lane holds the repo's tasks queued
# while it does. A failed clone just leaves the set — the task then launches
# and step_agent fails it visibly ("workspace not provisioned"), not silently.
_PROVISIONING: set[str] = set()
# The token from the last /farm/start, in memory only: never written to a
# task file, the state file or a log line.
_hub_auth = {"token": None}


def _hub_token() -> str | None:
    return _hub_auth["token"] or os.environ.get("GITHUB_TOKEN") or None


def _provisioning(repo) -> bool:
    with _lock:
        return repo in _PROVISIONING


def _provision_hub(repo: str) -> bool:
    """Starts cloning `repo`'s hub unless a clone is already in flight.
    Returns whether this call started one."""
    with _lock:
        if repo in _PROVISIONING:
            return False
        _PROVISIONING.add(repo)
    threading.Thread(target=_clone_hub, args=(repo,), daemon=True).start()
    return True


def _clone_hub(repo: str) -> None:
    # HZ-1103: clone-only — an existing hub is never fetched or reset here.
    token = _hub_token()
    try:
        workspaces.ensure_hub(repo, token=token)
        print(f"farmd: workspace ready for {repo}", flush=True)
    except Exception as exc:
        detail = scrub(str(exc))
        if token:
            detail = detail.replace(token, "***")
        print(f"farmd: WARNING workspace for {repo} failed: {detail}", flush=True)
    finally:
        with _lock:
            _PROVISIONING.discard(repo)


def _start_async(project: dict, repos: list, token: str | None) -> None:
    try:
        # HZ-758: a tenant project's hubs are its run user's own (step_agent's
        # ensure_tenant_hub) — the farm user never clones or prunes them.
        for entry in [] if credentials.is_tenant_project(project) else repos:
            try:
                workspaces.ensure(entry["repo"], token)
                # Drops worktree metadata for item worktrees whose directory
                # a prior farmd's teardown removed but the hub still thinks
                # are registered — a farm crashed mid-run leaves this behind.
                workspaces.prune_worktrees(entry["repo"])
                print(f"farmd: workspace ready for {entry['repo']}", flush=True)
            except Exception as exc:  # workspaces are not needed until phase 3
                print(f"farmd: WARNING workspace for {entry['repo']} failed: {scrub(str(exc))}", flush=True)

        _launch_project_agents()
        with _lock:
            state.update(status="running", error=None, since=_now())
            _persist_state()
        print(f"farmd: farm running for project '{project['name']}'", flush=True)
    except Exception as exc:
        with _lock:
            state.update(status="error", error=str(exc)[:300], since=_now())
        print(f"farmd: start FAILED: {scrub(str(exc))}", flush=True)


@app.get("/")
def root():
    return {"service": "horizon-farmd"}


@app.get("/farm/status")
def farm_status():
    # `agents` / `checks` / `pm_agents` are additive (HZ-144, HZ-212): the
    # Node server's waitForFarmRunning reads only `status` and `error` from
    # this route, so new keys can't break it. `agents.busy` counts the runs
    # lane only, the slots MAX_EPHEMERAL bounds; `express` (HZ-477) counts the
    # runs beyond them, in the FARM_EXPRESS_SLOTS only short steps may use.
    # They exist because the check limiter is otherwise invisible — a run blocked on a capacity slot looks identical to
    # a run that is simply slow, and "who is waiting" was the one thing the
    # file-lock design gave up versus a farmd-brokered lease.
    busy = _lane_busy(_ephemeral_sessions())
    return {
        **state,
        "sessions": tmux_mgr.list_farm_sessions(),
        "agents": {"limit": MAX_EPHEMERAL, "busy": min(busy["runs"], MAX_EPHEMERAL)},
        "express": {"limit": FARM_EXPRESS_SLOTS, "busy": max(0, busy["runs"] - MAX_EPHEMERAL)},
        "pm_agents": {"limit": PM_LANE_CAP, "busy": busy["pm"]},
        # HZ-1078: unthrottled_24h counts check rounds that ran with no slot
        # after the wait ceiling; None if the metrics file is unreadable.
        "checks": {**check_slots.status(), "unthrottled_24h": check_metrics.unthrottled_since(time.time() - 86400)},
        # HZ-571: free memory and how many runs wait on it to start.
        "memory": check_slots.memory_status(),
        # HZ-670: {count, parents: [{ppid, count}], at} from the cleanup tick.
        "zombies": _zombies,
        # HZ-1023: the default provider a new step starts on here, and why.
        "default_provider": _default_provider_status(),
        # HZ-1057: stored failed Agent-screen turns by cause code.
        "agent_turn_causes": project_agent_inbox.cause_counts(),
        # HZ-1058: the project agent's reply counts; None until a turn ran.
        "agent_replies": agent_reply_stats.read(),
        # HZ-1056: the agent's effective commit and whether it is the deployed one.
        "agent": _agent_status(),
        # HZ-1125: whether the step-only tenant listener is bound; tenant
        # steps cannot report a result while it is false.
        "tenantListener": _tenant_listener["up"],
    }


def _default_provider_status() -> dict | None:
    """HZ-1023: {provider, reason, requested} from farmd's own env, resolved
    now, for Farm health's notes and its farmd/server mismatch check.
    `requested` is a declared provider name or None, never the env value.
    None if resolving fails, so /farm/status never 500s on it."""
    try:
        resolved = farm_config.default_provider()
    except Exception:
        return None
    return {"provider": resolved.provider, "reason": resolved.reason, "requested": resolved.requested}


@app.get("/farm/design")
def farm_design():
    # HZ-969: Farm health's Design steps section, read in farmd's own env —
    # the one design rounds are spawned from. Read-only, and never a 500: a
    # failure here must only blank that section.
    try:
        # HZ-1046: only this read refreshes the cached Studio liveness answer.
        return design_backend.status(liveness=True)
    except Exception:
        return {"error": "design status unavailable"}


@app.get("/farm/providers")
def farm_providers():
    # HZ-1046: Farm health's Agent models section — which providers farmd can
    # run, by fixed reasons only, and its model-unavailable fallback order.
    # Path lookups and env reads only; read-only, and never a 500.
    try:
        return provider_overview()
    except Exception:
        return {"error": "providers unavailable"}


@app.get("/farm/features")
def farm_features_route():
    # HZ-1021: Farm health's Features rows for farmd's own features, from the
    # background detection's cache (ids, states and reasons; never a switch's
    # value). Read-only, and never a 500.
    try:
        return farm_features.snapshot()
    except Exception:
        return {"error": "features unavailable"}


@app.post("/farm/start")
async def farm_start(request: Request):
    body = await request.json()
    project, repos = body.get("project"), body.get("repos", [])
    if not project or not project.get("name"):
        return JSONResponse({"error": "project required"}, status_code=400)
    # HZ-5 cost guardrail: refuse to bring agents up on metered API billing.
    try:
        assert_provider_auth()
    except AgentError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)
    with _lock:
        if state["status"] == "running" and state["project"] and state["project"].get("id") == project.get("id"):
            # Same project: nothing to recover — PM steps have no long-lived
            # session since HZ-212, and the queue is untouched.
            return {"ok": True, "already": True}
        _teardown()
        ensure_dirs()
        state.update(status="starting", project=project, repos=repos, error=None, since=_now())
        _hub_auth["token"] = body.get("token")
    threading.Thread(target=_start_async, args=(project, repos, body.get("token")), daemon=True).start()
    return {"ok": True, "starting": True}


# HZ-1103: owner/name, as plan_bundle reads a scope repo.
_HUB_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")


def _hub_sync_repos(body) -> tuple[list[str], int] | str:
    """(every internal project's repos, in order, deduped; how many tenant
    projects were skipped), or the 400 error text. Validated whole before any
    clone starts."""
    projects = body.get("projects") if isinstance(body, dict) else None
    if not isinstance(projects, list) or not all(isinstance(entry, dict) for entry in projects):
        return "projects must be a list"
    repos, skipped_tenant = [], 0
    for entry in projects:
        listed = entry.get("repos")
        if not isinstance(listed, list):
            return "repos must be a list"
        names = [r.get("repo") if isinstance(r, dict) else None for r in listed]
        if not all(isinstance(name, str) and _HUB_REPO.match(name) for name in names):
            return "invalid repo"
        # HZ-758: a tenant project's hubs are its run user's own.
        if credentials.is_tenant_project(entry.get("project")):
            skipped_tenant += 1
            continue
        repos += names
    return list(dict.fromkeys(repos)), skipped_tenant


@app.post("/farm/hubs/sync")
async def farm_hubs_sync(request: Request):
    """HZ-1103: the server's project sync. Starts a background clone for each
    internal project repo with no hub and returns at once. Clone-only: it
    never restarts farmd, stops a run, or touches an existing hub."""
    if not _secret_matches(request.headers.get("x-farm-secret", ""), SHARED_SECRET):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    try:
        body = await request.json()
    except ValueError:
        body = None
    wanted = _hub_sync_repos(body)
    if isinstance(wanted, str):
        return JSONResponse({"error": wanted}, status_code=400)
    repos, skipped_tenant = wanted
    started, in_flight, present = [], [], 0
    for repo in repos:
        if workspaces.hub_ready(repo):
            present += 1
        elif _provision_hub(repo):
            started.append(repo)
        else:
            in_flight.append(repo)
    if started:
        print(f"farmd: hub sync cloning {', '.join(started)}", flush=True)
    return {"ok": True, "started": started, "in_flight": in_flight, "present": present, "skipped_tenant": skipped_tenant}


@app.post("/farm/stop")
def farm_stop():
    with _lock:
        _teardown()
        STATE_FILE.unlink(missing_ok=True)
        state.update(status="stopped", project=None, repos=[], error=None, since=_now())
    return {"ok": True}


def _run_state(
    run_id: str,
    pm_queue: list,
    runs_queue: list,
    busy: int,
    general_full: bool = False,
    memory_waits: frozenset = frozenset(),
    memory_note: str | None = None,
    checks_note: str | None = None,
) -> dict:
    """A run's semantic state, never its tmux session name (HZ-54): queued
    while its task file sits in the PM or ephemeral-runs queue, running once
    the dispatcher has claimed it (moved it into runs/active — matched by
    neither glob here, so it falls through to "running"). HZ-477: with every
    general slot held by a long step, a queued long step names that wait, not
    a free express slot it can never use. HZ-571: a claimed run whose checks
    are held by the memory gate (memory_waits, from check_slots' waiting
    markers) is queued again, named with the current figure (memory_note).
    HZ-1078: while the check queue is full (checks_note set), a queued
    check-running step is held for check capacity, and says so in `hold`.

    HZ-1079: a queued task file also names its `lane` ("pm" or "runs") and
    its `position`: how many same-lane tasks sit ahead of it. Both queues come
    in dispatch order (runs_status), so the position is the index. It follows
    _by_stage's order and ignores the express slot, so a short step can still
    pass a long one: an approximation for display. The server reads `lane` to
    tell a waiting step from a stuck one. A memory wait is a claimed run, so
    it gets neither field."""
    for position, p in enumerate(pm_queue):
        if p.stem == run_id:
            return {"state": "queued", "reason": "waiting for the PM agent", "lane": "pm", "position": position}
    for position, p in enumerate(runs_queue):
        if p.stem != run_id:
            continue
        where = {"lane": "runs", "position": position}
        if checks_note and _queued_runs_checks(p):
            return {"state": "queued", "reason": f"Waiting for check capacity ({checks_note})", "hold": CHECK_CAPACITY_HOLD, **where}
        if general_full and not _queued_short(p):
            return {
                "state": "queued",
                "reason": f"waiting for a free general agent slot ({MAX_EPHEMERAL}/{MAX_EPHEMERAL} running long steps; the express slot takes short steps only)",
                **where,
            }
        return {"state": "queued", "reason": f"waiting for a free agent slot ({busy}/{MAX_EPHEMERAL + FARM_EXPRESS_SLOTS} in use)", **where}
    if run_id in memory_waits:
        return {"state": "queued", "reason": f"waiting for memory ({memory_note})" if memory_note else "waiting for memory"}
    return {"state": "running"}


def _queued_step_index(task_path: Path) -> int | None:
    """A queued task file's step index, or None if unreadable or unknown."""
    try:
        task = json.loads(task_path.read_text())
    except (json.JSONDecodeError, OSError):
        return None
    step = task.get("step") if isinstance(task, dict) else None
    index = step.get("index") if isinstance(step, dict) else None
    return index if isinstance(index, int) else None


def _queued_short(task_path: Path) -> bool:
    """HZ-477: whether a queued task file is a short step. An unreadable file
    or one with no known index counts as long, as the dispatcher treats it."""
    return _queued_step_index(task_path) in SHORT_STEPS


def _queued_runs_checks(task_path: Path) -> bool:
    """HZ-1078: whether a queued task file is a check-running step. An
    unreadable file is not, as the dispatcher treats it."""
    return _queued_step_index(task_path) in CHECK_RUNNING_STEPS


def _checks_full_note() -> str | None:
    """HZ-1078: "N runs waiting for N check slots" while the check queue is
    full (no check-running step may start, as _check_start_budget() reads
    it), else None."""
    try:
        limit = check_slots.slot_limit()
        waiting = check_slots.slot_waiting_count() if limit > 0 else 0
    except Exception:
        return None
    if limit <= 0 or waiting < limit:
        return None
    return f"{waiting} {'run' if waiting == 1 else 'runs'} waiting for {limit} check {'slot' if limit == 1 else 'slots'}"


@app.post("/runs/status")
async def runs_status(request: Request):
    """Batched queued/running lookup for the Node poller (HZ-54): the UI must
    never see a tmux session name, only this small state vocabulary."""
    body = await request.json()
    run_ids = [str(r) for r in body.get("run_ids", [])]
    # HZ-1079: in the dispatcher's own order, so a run's index is its position.
    pm_queue = _queued(QUEUE_DIR / "pm")
    runs_queue = _by_stage(_queued(QUEUE_DIR / "runs"))
    sessions = _ephemeral_sessions()
    busy = _lane_busy(sessions)["runs"]
    general_full = _runs_lane_slots(sessions)[1] <= 0
    memory_waits = frozenset(
        str(w["run_id"]) for w in check_slots.waiting_runs() if w.get("waiting_on") == "memory" and w.get("run_id")
    )
    reading = check_slots.memory_reading() if memory_waits else None
    memory_note = reading.describe() if reading else None
    checks_note = _checks_full_note() if runs_queue else None
    return {
        "states": {
            rid: _run_state(rid, pm_queue, runs_queue, busy, general_full, memory_waits, memory_note, checks_note)
            for rid in run_ids
        }
    }


def _run_alive(run_id: str) -> bool:
    """HZ-100: proof-of-life for the Node reconciliation sweep — deliberately
    stricter than /runs/status above (which defaults an unknown run_id to
    "running" for the UI's fail-soft display, HZ-54). Here an unknown run_id
    must resolve to False: the sweep only ever calls this for a run whose own
    server-side watchdog has already gone missing, so a false positive here
    (reporting alive when the farm has genuinely lost the run) would let a
    truly stranded run sit forever.

    HZ-1075: a run whose result waits in RESULTS_OUTBOX is alive: it has
    finished, and farmd delivers the result once the server takes it."""
    if _result_outbox_path(run_id).exists():
        return True
    active_path = QUEUE_DIR / "runs" / "active" / f"{run_id}.json"
    if active_path.exists():
        try:
            task = json.loads(active_path.read_text())
        except (json.JSONDecodeError, OSError):
            return False
        return tmux_mgr.session_exists(_run_session_name(task))
    if (QUEUE_DIR / "runs" / f"{run_id}.json").exists():
        return True  # still queued for a free ephemeral slot
    if (QUEUE_DIR / "pm" / f"{run_id}.json").exists():
        return True  # still queued for the PM lane
    job_path = QUEUE_DIR / "jobs" / "active" / f"{run_id}.json"
    if job_path.exists():
        try:
            task = json.loads(job_path.read_text())
        except (json.JSONDecodeError, OSError):
            return False
        return tmux_mgr.session_exists(_job_session_name(task["item"]["id"]))
    session = RUN_SESSIONS.get(run_id) or JOB_SESSIONS.get(run_id)
    return bool(session and tmux_mgr.session_exists(session))


@app.post("/runs/alive")
async def runs_alive(request: Request):
    """HZ-100: the one place the server asks whether a run is alive — never
    inspects tmux sessions itself, so orchestrator.js stays free of farm
    implementation details. Alive means the farm still holds a queued/claimed
    task file for the run, or has a live tmux session tracking it."""
    body = await request.json()
    run_ids = [str(r) for r in body.get("run_ids", [])]
    return {"alive": {rid: _run_alive(rid) for rid in run_ids}}


@app.post("/steps/run")
async def steps_run(request: Request):
    body = await request.json()
    if state["status"] != "running":
        return JSONResponse({"error": f"farm_not_running (status={state['status']})"}, status_code=409)
    for key in ("run_id", "item", "step"):
        if key not in body:
            return JSONResponse({"error": f"missing {key}"}, status_code=400)
    # HO-874: an optional vcs backend, `git` when absent. Checked before
    # anything is provisioned or queued, so an unknown one spawns nothing.
    # HO-876: only a backend that can run steps; `sl` is reached through
    # /vcs/* instead, and a step request for it would clone a git hub.
    try:
        vcs.step_backend(body.get("backend"))
    except vcs.UnknownBackend as exc:
        error = "vcs_backend_has_no_steps" if isinstance(exc, vcs.NoStepRuns) else "unknown_vcs_backend"
        return JSONResponse({"error": error, "backend": exc.backend, "known": sorted(vcs.STEP_BACKENDS)}, status_code=400)
    # HZ-207: every task carries its own project and repo, and a task without
    # them is refused — never filled in from the farm's own state["project"],
    # which would hand one project's rules to another project's item.
    project = body.get("project")
    if not isinstance(project, dict) or project.get("id") is None or not _non_empty_str(project.get("name")):
        return JSONResponse({"error": "missing project"}, status_code=400)
    # HZ-662: a tenant project missing its credential reference or run user,
    # or an unknown isolation, is never enqueued or launched — either lane.
    refusal = _isolation_refusal(project)
    if refusal:
        _log_isolation_refusal(body["run_id"], project, refusal)
        return JSONResponse({"error": "isolation_refused", "reason": refusal}, status_code=400)
    # HZ-663: a complete tenant task whose token or test-env file cannot be
    # used is refused the same way.
    refusal = _tenant_launch_refusal(body)
    if refusal:
        _log_isolation_refusal(body["run_id"], project, refusal)
        return JSONResponse({"error": "tenant_launch_refused", "reason": refusal}, status_code=400)
    item_repo = body["item"].get("repo") if isinstance(body["item"], dict) else None
    if not _non_empty_str(item_repo):
        return JSONResponse({"error": "missing item.repo"}, status_code=400)
    if not isinstance(body["step"], dict):
        return JSONResponse({"error": "step kind mismatch"}, status_code=400)
    # HZ-709: found by key; the index beside it is only a fallback.
    keyed_step = step_by_key(body["step"])
    if keyed_step is None:
        return JSONResponse({"error": "unknown step key"}, status_code=400)
    body["step"] = keyed_step
    if step_kind_mismatch(body["item"], body["step"]):
        return JSONResponse({"error": "step kind mismatch"}, status_code=400)
    # HZ-758: never for a tenant task — its run user clones its own hub.
    if not _is_tenant(body) and not workspaces.hub_ready(item_repo):
        _provision_hub(item_repo)
    # Plan/review-summary steps go to the PM lane (one at a time); everything
    # else to the ephemeral lane (bounded by FARM_MAX_EPHEMERAL). Both launch
    # farm.step_agent (HZ-371). The dispatcher launches both (HZ-212). HZ-117: which is which
    # comes from steps.STEPS's runsIn field, not a hardcoded index tuple.
    # HZ-1064: a sub-step run of a PM step goes to the ephemeral lane
    # (lane_for_task).
    #
    # Project/repo rules are stamped into the task at enqueue (HZ-9) as a
    # list of unrendered parts — render_rules_section() (farm/rules.py) does
    # the actual whole-part-drop-with-note decision later, at prompt-build
    # time, so this queued payload is the *inputs* to that render, not the
    # rendered prompt text itself.
    # HZ-246: rules_override is what the server's DB serves for this project
    # and repo at dispatch; _claim_and_launch refreshes it at claim time.
    body["rules"] = rules.resolve_rules(project["name"], item_repo, body.get("rules_override"))
    # HZ-383: in the item kind's own rows — checked above, so the kind is known.
    view = steps.FARM_VIEWS[body["item"].get("kind") or "change"]
    queue = lane_for_task(view, body)
    if queue == "job":
        if not _jobs_enabled():
            return JSONResponse({"error": "jobs_disabled"}, status_code=409)
        item_id = body["item"].get("id") or ""
        for existing in (QUEUE_DIR / "jobs" / "active").glob("*.json"):
            if existing.name.endswith(".env.json"):
                continue
            try:
                if json.loads(existing.read_text())["item"].get("id") == item_id:
                    return JSONResponse({"error": "job_already_running"}, status_code=409)
            except (json.JSONDecodeError, KeyError, OSError):
                continue
        if not body.get("plan_artifact") or not body.get("approved_hash"):
            return JSONResponse({"error": "missing plan_artifact or approved_hash"}, status_code=400)
        # HZ-491: the server works out where the job runs and sends it; the
        # farm applies no default, so a job naming no runner is refused.
        if job_start.runner_refusal(body.get("runner")):
            return JSONResponse({"error": "job_runner_missing"}, status_code=400)
        # HO-843: per-command hashes, when sent, are one sha256 hex per
        # command, and the carry marker a command index; anything else is
        # refused before anything runs.
        if _job_command_fields_bad(body):
            return JSONResponse({"error": "job_command_hashes_bad"}, status_code=400)
        # HZ-772: a tenant job runs as its run user (launch_tenant_job). One
        # it cannot run that way is refused before the server hears started.
        tenant = _is_tenant(body)
        if tenant:
            try:
                if body["runner"] != "host":
                    raise credentials.TenantEnvError(TENANT_JOB_HOST_ONLY)
                _run_user_home(project["runUser"])
            except credentials.TenantEnvError as exc:
                _log_isolation_refusal(body["run_id"], project, str(exc))
                return JSONResponse({"error": "tenant_launch_refused", "reason": str(exc)}, status_code=400)
        # The server armed a queue watchdog at dispatch; a job that never
        # reports started would be failed as never_picked_up mid-run. This
        # flips it to the execution budget, which markFarmRunStarted leaves
        # unarmed for the job lane — so no agent timer ever bounds a job. A
        # run the server already gave up on is not launched at all, the same
        # rule _claim_and_launch applies to agent runs. Fails open when the
        # server cannot be reached.
        if not _notify_started(body["run_id"]):
            print(f"farmd: run {body['run_id']} no longer active server-side — not launching", flush=True)
            return {"ok": True, "queued": queue, "stale": True}
        try:
            name = launch_tenant_job(body) if tenant else launch_job(body)
        except credentials.TenantEnvError as exc:
            # Fields only, never a value (HZ-663).
            _log_isolation_refusal(body["run_id"], project, str(exc))
            return JSONResponse({"error": "tenant_launch_refused", "reason": str(exc)}, status_code=400)
        except run_plan.CwdRefused as exc:
            return JSONResponse({"error": f"cwd refused: {exc}"}, status_code=400)
        except login_env.LoginEnvError as exc:
            # HZ-553: str(exc) is the path and the cause, never a value.
            return JSONResponse({"error": f"login_env_refused: {exc}"}, status_code=400)
        except ValueError as exc:
            return JSONResponse({"error": f"invalid run plan: {exc}"}, status_code=400)
        return {"ok": True, "queued": queue, "session": name}
    (QUEUE_DIR / queue).mkdir(parents=True, exist_ok=True)
    task_path = QUEUE_DIR / queue / f"{body['run_id']}.json"
    # HZ-130: the enqueue write. A poller globbing this directory used to be
    # able to read this file mid-write and get truncated JSON.
    _write_task_atomic(task_path, body)
    return {"ok": True, "queued": queue}


_HASH_HEX = re.compile(r"^[0-9a-f]{64}$")


def _job_command_fields_bad(body: dict) -> bool:
    """HO-843: True when a job's `approved_command_hashes` is present but not
    a list of 64-hex strings, or its `carry_through` is present but not a
    whole number, or comes without the hashes."""
    hashes = body.get("approved_command_hashes")
    if "approved_command_hashes" in body and not (
        isinstance(hashes, list) and hashes and all(isinstance(h, str) and _HASH_HEX.match(h) for h in hashes)
    ):
        return True
    if "carry_through" in body:
        k = body.get("carry_through")
        if not isinstance(k, int) or isinstance(k, bool) or k < 0 or "approved_command_hashes" not in body:
            return True
    return False


@app.post("/conflicts/resolve")
async def conflicts_resolve(request: Request):
    """HZ-92: merge-conflict resolution with no tmux session, no queue file
    and no run row. Runs inline (off the event loop thread so a slow git/test
    run doesn't stall other requests) and returns the outcome directly; the
    Node orchestrator decides what an escalation means (send back to the full
    implement step).

    HZ-154: a plain `git merge` is still the first thing tried and still the
    only thing most calls do. When it conflicts, the resolver may now dispatch
    up to two bounded agent calls inline — one to resolve the conflicted hunks,
    one to review only what that resolution changed — so this handler is no
    longer LLM-free. The request and response contracts are unchanged; a
    scoped success just carries three extra keys (mode/resolution/review) that
    this route already passes straight through.

    HZ-188: one run per item. item_lock is tried once, before the thread
    starts; if a resolver or an implement/review step already owns the item's
    worktree this answers 409 resolve_in_progress and starts nothing. The
    lock is released when the thread returns (or raises), and by the kernel
    if farmd itself dies.

    HZ-256: a run stopped by /conflicts/cancel answers 409 cancelled — nothing
    was pushed, and the Node side neither escalates nor sends the item back."""
    body = await request.json()
    if state["status"] != "running":
        return JSONResponse({"error": f"farm_not_running (status={state['status']})"}, status_code=409)
    item = body.get("item") or {}
    item_id, repo = item.get("id"), item.get("repo")
    if not item_id or not repo:
        return JSONResponse({"error": "item.id and item.repo are required"}, status_code=400)
    try:
        with workspaces.item_lock(repo, item_id, wait_s=0):
            # HZ-245: the repo's Admin-configured check commands, when the
            # server sent any. HZ-304: absent means no commands — the checks
            # fail by name unless the server also sent a checks_waiver.
            extra = {"configured": body["check_commands"]} if body.get("check_commands") else {}
            if body.get("checks_waiver"):
                extra["checks_waiver"] = body["checks_waiver"]
            # HZ-494: the repo's test-login env file — a path; read at check time.
            if isinstance(body.get("test_env_file"), str) and body["test_env_file"]:
                extra["test_env_file"] = body["test_env_file"]
            result = await asyncio.to_thread(
                conflict_resolver.resolve, repo, item_id, body.get("branch"), body.get("base_branch"), **extra
            )
    except workspaces.ItemBusy:
        return JSONResponse({"error": "resolve_in_progress"}, status_code=409)
    except conflict_resolver.Cancelled:
        print(f"farmd: conflict resolution for {item_id} was cancelled — nothing pushed", flush=True)
        return JSONResponse({"error": "cancelled"}, status_code=409)
    except Exception as exc:
        print(f"farmd: conflict resolution for {item_id} failed: {scrub(str(exc))}", flush=True)
        return JSONResponse({"error": str(exc)[:300]}, status_code=500)
    return {"ok": True, **result}


@app.post("/caretaker/ruling")
async def caretaker_ruling_route(request: Request):
    """HZ-273: one bounded agent call proposing an operator ruling, returned
    directly — no tmux session, queue file or run row. The proposal is only a
    proposal: the Node server checks it in code and is the only side that
    edits the issue. 400 for a missing key, 503 when the provider is not
    authenticated; an unusable model reply is a 200 {"unsure": true}."""
    body = await request.json()
    if not isinstance(body, dict):
        return JSONResponse({"error": "a JSON object is required"}, status_code=400)
    for key in caretaker_ruling.REQUIRED_KEYS:
        if not isinstance(body.get(key), str):
            return JSONResponse({"error": f"missing {key}"}, status_code=400)
    try:
        assert_provider_auth()
    except Exception as exc:
        return JSONResponse({"error": f"provider not authenticated: {exc}"[:300]}, status_code=503)
    return await asyncio.to_thread(
        caretaker_ruling.propose, body["item_id"], body["request"], body["metric"], body["guardrails"]
    )


@app.post("/ask/review")
async def ask_review_route(request: Request):
    """HZ-729: one bounded agent call reviewing one ask, on the provider the
    server names — never the ask author's — returned directly, with no tmux
    session, queue file or run row. 400 for a missing key; 503 when that
    provider is not authenticated or hits a usage limit, so the server keeps
    the ask awaiting review. An unusable model reply is a 200 escalate marked
    "unusable"."""
    body = await request.json()
    if not isinstance(body, dict):
        return JSONResponse({"error": "a JSON object is required"}, status_code=400)
    for key in ask_review.REQUIRED_KEYS:
        value = body.get(key)
        wanted = dict if key == "draft" else int if key == "ask_id" else str
        if not isinstance(value, wanted) or isinstance(value, bool) or (wanted is str and not value.strip()):
            return JSONResponse({"error": f"missing {key}"}, status_code=400)
    try:
        assert_provider_auth(body["provider"])
    except Exception as exc:
        return JSONResponse({"error": f"provider not authenticated: {exc}"[:300]}, status_code=503)
    try:
        return await asyncio.to_thread(ask_review.review, body)
    except ask_review.ReviewUnavailable as exc:
        return JSONResponse({"error": str(exc)[:300]}, status_code=503)


# HZ-256: the only farmd route that checks its caller itself. farmd binds to
# 127.0.0.1 anyway; this route can stop a run, so it does not rely on that.
LOOPBACK_HOSTS = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
RUN_TOKEN_REQUIRED = "run token required"
# HZ-1126: a live run's token sent for another run's run_id (one reason, used
# by tenant_design_page and _run_token_refusal alike).
RUN_TOKEN_MISMATCH = "run token does not match this run"


def _run_token_refusal(request: Request, run_id) -> JSONResponse | None:
    """HZ-1126: on the tenant listener, require_run_token has set the token's
    own run (request.state.run_id); a call naming any other run_id, or none,
    is 401 before anything is forwarded. The main listener never sets it, so
    there this is always None."""
    owner = getattr(request.state, "run_id", None)
    if owner is None or (run_id is not None and not isinstance(run_id, bool) and str(run_id) == owner):
        return None
    return JSONResponse({"error": RUN_TOKEN_MISMATCH}, status_code=401)


CONFLICT_CANCEL_POLL_S = 0.2


def _conflict_cancel_wait_s() -> float:
    try:
        return max(0.0, float(os.environ.get("FARM_CONFLICT_CANCEL_WAIT_S", "30")))
    except ValueError:
        return 30.0


def _fence_pushes(repo: str) -> None:
    # A push already inside hub_lock finishes; none can start after this,
    # because _push_guarded() re-checks the cancel event under the same lock.
    with workspaces.hub_lock(repo):
        pass


@app.post("/conflicts/cancel")
async def conflicts_cancel(request: Request):
    """HZ-256: stop one item's running conflict resolver, for a self-deploy
    (server/src/deployDrain.js is the only caller). Sets the resolver's cancel
    event, fences off any push, then kills the processes running in the item's
    worktree — again on every poll, so one started after a sweep dies too —
    until the resolver has unwound and released the item's lock, or
    FARM_CONFLICT_CANCEL_WAIT_S runs out.

    Only the named item: no other item's run, lock or worktree is touched. No
    resolver running for it answers 200 and changes nothing. Works whatever
    the farm's status, so a pausing farm can still be drained."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    try:
        body = await request.json()
    except ValueError:
        body = None
    item_id = body.get("item") if isinstance(body, dict) else None
    repo = body.get("repo") if isinstance(body, dict) else None
    if not _non_empty_str(item_id) or not _non_empty_str(repo):
        return JSONResponse({"error": "item and repo are required"}, status_code=400)
    if not conflict_resolver.request_cancel(repo, item_id):
        return {"ok": True, "cancelled": False, "killed": 0, "lock_released": not workspaces.item_lock_held(repo, item_id)}

    deadline = time.monotonic() + _conflict_cancel_wait_s()
    ws = workspaces.workspace_path(repo, item_id)
    # Fence before the first sweep: killing a push's helper processes mid-
    # transfer could move the remote branch yet report nothing pushed.
    try:
        await asyncio.wait_for(asyncio.to_thread(_fence_pushes, repo), timeout=max(0.0, deadline - time.monotonic()))
    except asyncio.TimeoutError:
        pass
    killed = await asyncio.to_thread(conflict_cancel.sweep_worktree, ws)
    while conflict_resolver.is_active(repo, item_id) or workspaces.item_lock_held(repo, item_id):
        if time.monotonic() >= deadline:
            break
        killed += await asyncio.to_thread(conflict_cancel.sweep_worktree, ws)
        await asyncio.sleep(CONFLICT_CANCEL_POLL_S)
    released = not conflict_resolver.is_active(repo, item_id) and not workspaces.item_lock_held(repo, item_id)
    print(
        f"farmd: cancelled conflict resolution for {item_id} — {killed} process(es) stopped, "
        f"lock {'released' if released else 'still held'}",
        flush=True,
    )
    return {"ok": True, "cancelled": True, "killed": killed, "lock_released": released}


# HO-876: the `sl` backend's submit, review status and land. Each route is
# loopback only (submit publishes a diff, land pushes to master), needs the
# farm running, names backend "sl" (GitHub items keep the PR flow), and runs
# in the item's existing sl checkout under its sl item lock, tried once.
# Nothing here reaches git, gh or a token: see farm/vcs/sl.py.


async def _vcs_request(request: Request) -> tuple[dict, str, dict] | JSONResponse:
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "not_loopback"}, status_code=403)
    if state["status"] != "running":
        return JSONResponse({"error": f"farm_not_running (status={state['status']})"}, status_code=409)
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return JSONResponse({"error": "bad_input", "detail": "a JSON object is required"}, status_code=400)
    if body.get("backend") != "sl":
        return JSONResponse({"error": "unsupported_backend", "backend": body.get("backend"), "known": ["sl"]}, status_code=400)
    repo, item = body.get("repo"), body.get("item")
    if not isinstance(repo, str) or not sl_vcs.REPO_RE.fullmatch(repo):
        return JSONResponse({"error": "bad_input", "detail": "repo must be a bare sl repo name"}, status_code=400)
    if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not sl_vcs.ITEM_RE.fullmatch(item["id"]):
        return JSONResponse({"error": "bad_input", "detail": "item.id is required"}, status_code=400)
    for key in ("summary", "test_plan", "checks_waiver", "test_env_file"):
        if body.get(key) is not None and not isinstance(body[key], str):
            return JSONResponse({"error": "bad_input", "detail": f"{key} must be a string"}, status_code=400)
    if body.get("check_commands") is not None and not isinstance(body["check_commands"], dict):
        return JSONResponse({"error": "bad_input", "detail": "check_commands must be an object"}, status_code=400)
    return body, repo, item


# HO-877: the diff the server pinned at submit (work_item.diff_id).
_PINNED_DIFF_RE = re.compile(r"^D\d+$")


def _pinned_diff(body: dict) -> str | None | JSONResponse:
    """HO-877: the optional `diff` a review-status or land request names. The
    server always sends it; a request without it behaves as in HO-876."""
    diff = body.get("diff")
    if diff is None:
        return None
    if not isinstance(diff, str) or not _PINNED_DIFF_RE.fullmatch(diff):
        return JSONResponse({"error": "bad_diff", "detail": "diff must be D<number>"}, status_code=400)
    return diff


def _vcs_locked(repo: str, item_id: str, action):
    """action(ws) in the item's sl checkout, under its sl lock. An expected
    sl failure answers its own code; anything else is a 500 crash."""
    try:
        with sl_vcs.item_lock(repo, item_id, wait_s=0):
            return action(sl_vcs.existing_checkout(repo, item_id))
    except workspaces.ItemBusy:
        return JSONResponse({"error": "item_busy"}, status_code=409)
    except sl_vcs.SlError as exc:
        print(f"farmd: /vcs for {item_id} refused: {exc.error}: {scrub(str(exc))[:300]}", flush=True)
        return JSONResponse(exc.payload(), status_code=exc.http)
    except Exception as exc:  # noqa: BLE001 — every surprise is a 500, scrubbed
        print(f"farmd: /vcs for {item_id} crashed: {scrub(str(exc))}", flush=True)
        return JSONResponse({"error": "crash", "detail": scrub(f"{type(exc).__name__}: {exc}")[:300]}, status_code=500)


@app.post("/vcs/submit")
async def vcs_submit(request: Request):
    """HO-876: commit or amend the item's one draft commit and `jf submit` it.
    200 {ok, diff, commit, updated}: a resubmit updates the same diff."""
    parsed = await _vcs_request(request)
    if isinstance(parsed, JSONResponse):
        return parsed
    body, repo, item = parsed

    def action(ws):
        return {"ok": True, **sl_vcs.submit(ws, item, body.get("summary") or "", body.get("test_plan") or "")}

    return await asyncio.to_thread(_vcs_locked, repo, item["id"], action)


@app.post("/vcs/review-status")
async def vcs_review_status(request: Request):
    """HO-876: 200 {diff, status, landed_commit} for the item's diff."""
    parsed = await _vcs_request(request)
    if isinstance(parsed, JSONResponse):
        return parsed
    body, repo, item = parsed
    diff = _pinned_diff(body)
    if isinstance(diff, JSONResponse):
        return diff
    return await asyncio.to_thread(_vcs_locked, repo, item["id"], lambda ws: sl_vcs.review_status(ws, expected_diff=diff))


@app.post("/vcs/land")
async def vcs_land(request: Request):
    """HO-876: land the item's diff on master. Already there: 200 with that
    commit and already_landed, nothing pushed. Not Accepted: 409
    not_accepted, nothing pushed. Else jf sync, the test rebase and
    `sl push --to master`; 200 {ok, diff, commit, already_landed, note}.
    HO-877: a `diff` other than the checkout's is 409 diff_mismatch, nothing
    pushed."""
    parsed = await _vcs_request(request)
    if isinstance(parsed, JSONResponse):
        return parsed
    body, repo, item = parsed
    diff = _pinned_diff(body)
    if isinstance(diff, JSONResponse):
        return diff
    timeout_s = body.get("timeout_s")
    if timeout_s is None:
        timeout_s = sl_vcs.DEFAULT_LAND_TIMEOUT_S
    # NaN fails the range check too.
    if isinstance(timeout_s, bool) or not isinstance(timeout_s, (int, float)) or not 0 < timeout_s <= 86400:
        return JSONResponse({"error": "bad_input", "detail": "timeout_s must be a number of seconds, up to 86400"}, status_code=400)

    def action(ws):
        result = sl_vcs.land(
            ws,
            repo,
            item,
            timeout_s=timeout_s,
            configured=body.get("check_commands"),
            checks_waiver=body.get("checks_waiver"),
            test_env_file=body.get("test_env_file"),
            log=lambda msg: print(f"farmd: /vcs/land {item['id']}: {msg}", flush=True),
            expected_diff=diff,
        )
        return {"ok": True, **result}

    return await asyncio.to_thread(_vcs_locked, repo, item["id"], action)


def _job_task_for_run(run_id: str) -> tuple[Path | None, dict | None]:
    for task_path in (QUEUE_DIR / "jobs" / "active").glob("*.json"):
        if task_path.name.endswith(".env.json"):
            continue
        try:
            task = json.loads(task_path.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        if str(task.get("run_id")) == str(run_id):
            return task_path, task
    return None, None


# HZ-407: how many of the log's last lines ride in a job view.
JOB_LOG_TAIL_LINES = 20
# An item id as it may name a log file: no `/`, no `..`.
_JOB_ITEM_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")


def _job_secrets(task: dict) -> dict:
    """Every value a job's log is scrubbed of — the plan's resolved env values
    plus the redact set — so command text in a view is scrubbed the same way.
    HZ-415: the .env is the one in the resolved repo cwd; a cwd that does not
    resolve gets the host credentials only, and no .env is read.

    HZ-772: a tenant job's .env and test-env file are the run user's, which
    farmd cannot read; its runner scrubbed its own log with them. A view of
    it is scrubbed of that project's token and the host credentials."""
    if _is_tenant(task):
        try:
            project = task["project"]
            token = {"tenant:GITHUB_TOKEN": credentials.resolve_token_ref(project.get("githubTokenRef"), project_id=project.get("id"))}
        except credentials.TenantEnvError:
            token = {}
        return {**_host_redact_values(), **token}
    try:
        block = run_plan.extract(task.get("plan_artifact") or "")
    except ValueError:
        return {}
    try:
        cwd = run_plan.resolve_cwd(task.get("repo_dir"), block["cwd"], forbid=str(task_job.HORIZON_ROOT))
    except run_plan.CwdRefused:
        return _job_redact_values(None)
    # HZ-553: the test-login file is read again for each view. If it broke
    # since launch, the view falls back to today's set ({}): the runner's own
    # log was already scrubbed with the launch-time values.
    try:
        login = _job_login_env(task)
    except login_env.LoginEnvError:
        login = {}
    return {**_job_redact_values(cwd, login), **_resolve_job_env(cwd, block.get("env", {}), login)}


def _job_log_path(run_id, item_id: str) -> Path:
    from farm.config import LOGS_DIR as _LOGS

    name = JOB_SESSIONS.get(str(run_id)) or _job_session_name(item_id)
    return _LOGS / f"{name}.log"


def _job_log_tail(run_id, item_id: str, lines: int = JOB_LOG_TAIL_LINES, *, log_path: Path | None = None) -> list[str]:
    """The last lines of the runner's own log file, already redacted."""
    try:
        with (log_path or _job_log_path(run_id, item_id)).open("rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 16 * 1024))
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return []
    return text.splitlines()[-lines:]


def _job_view(run_id: str, task: dict) -> dict:
    """The job's current status for the server's GET /api/items/:id/job and
    the Execute card (HZ-407): each command (text redacted) with its status,
    elapsed seconds against the budget, and the log's last redacted lines."""
    item_id = task["item"]["id"]
    name = JOB_SESSIONS.get(str(run_id)) or _job_session_name(item_id)
    state_path, log_path = _job_paths(run_id, task)
    try:
        state = json.loads(state_path.read_text())
    except (OSError, json.JSONDecodeError):
        state = None
    # A previous run's state (before a Resume's runner writes) is not this run's.
    if state and str(state.get("run_id")) != str(run_id):
        state = None
    secrets = _job_secrets(task)
    commands = [
        {
            "command": redact(str(c.get("command", "")), secrets),
            "status": c.get("status"),
            "exit_code": c.get("exit_code"),
            "started_at": c.get("started_at"),
            "ended_at": c.get("ended_at"),
        }
        for c in (state.get("commands", []) if state else [])
        if isinstance(c, dict)
    ]
    budget_s = state.get("budget_s", 0) if state else 0
    started_at = state.get("started_at") if state else None
    ended_at = state.get("ended_at") if state else None
    try:
        until = datetime.fromisoformat(ended_at).timestamp() if ended_at else time.time()
        elapsed = max(0, int(until - datetime.fromisoformat(started_at).timestamp())) if started_at else 0
    except (ValueError, TypeError, OSError):
        elapsed = 0
    status = state.get("status", "running") if state else "running"
    if status == "running" and not tmux_mgr.session_exists(name):
        status = "unknown"
    view = {
        "status": status,
        "elapsedS": elapsed,
        "budgetS": budget_s,
        "startedAt": started_at,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "commands": commands,
        "logTail": [redact(line, secrets) for line in _job_log_tail(run_id, item_id, log_path=log_path)],
    }
    # HZ-814: the declared tables' counts, only once the after snapshot ran
    # and only for a plan with a `db_changes` block — names and integers.
    if state and isinstance(state.get("db_changes"), dict):
        view["dbChanges"] = state["db_changes"]
    # HZ-815: the plan's declared media, stored or not, once the run copied
    # them — only for a plan with `outputs`. The server whitelists the fields.
    if state and isinstance(state.get("media"), list):
        view["media"] = state["media"]
    return view


def _forward_progress(run_id, view: dict) -> None:
    """HZ-407: the job's latest view to the server, which stores it on the run
    and pushes it down the item's stream. One try: the next nudge resends the
    whole view."""
    try:
        res = httpx.post(
            f"{HORIZON_URL}/api/farm/steps/{run_id}/progress",
            json=view,
            headers={"x-farm-secret": SHARED_SECRET},
            timeout=5,
        )
        if not 200 <= res.status_code < 300:
            print(f"farmd: job progress for run {run_id} -> {res.status_code}", flush=True)
    except Exception as exc:
        print(f"farmd: job progress for run {run_id} not delivered: {exc}", flush=True)


@app.post("/jobs/{run_id}/progress")
def jobs_progress(run_id: str, request: Request):
    """Loopback only: the runner's nudge that its state or log moved. The
    runner sends no body and holds no farm secret; the view is built here."""
    refusal = _run_token_refusal(request, run_id)
    if refusal is not None:
        return refusal
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    _task_path, task = _job_task_for_run(run_id)
    if not task:
        return JSONResponse({"error": "unknown job"}, status_code=404)
    _in_background(_forward_progress, task["run_id"], _job_view(run_id, task))
    return {"ok": True}


def _mark_job_stopped(run_id, item_id: str) -> None:
    """HZ-407: after Stop killed the runner, its command's process group
    (which outlives the tmux session) is killed too, and the command that was
    running is recorded `stopped` — never left `running`, never `done`.

    HZ-416: a container run's container is then killed and removed — after
    the process group, since rootless conmon outlives its client — and its
    scratch and /tmp dirs are wiped, as the runner itself would have."""
    from farm.config import STATE_DIR as _STATE

    state_path = _STATE / "jobs" / f"{item_id}.json"
    state = task_job.load_state(state_path)
    if not state or str(state.get("run_id")) != str(run_id):
        return
    now = datetime.now(timezone.utc).isoformat()
    for entry in state.get("commands", []):
        if not isinstance(entry, dict) or entry.get("status") != "running":
            continue
        pgid = entry.pop("pgid", None)
        if isinstance(pgid, int) and pgid > 1:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass
        entry["status"] = "stopped"
        entry["ended_at"] = now
        entry["exit_code"] = None
    if state.get("runner") == "container":
        container_runner.stop_and_remove(container_runner.container_name(item_id))
        task_job.wipe_throwaway(state_path, _job_log_path(run_id, item_id))
    if state.get("status") == "running":
        state["status"] = "stopped"
        state["ended_at"] = now
    task_job.save_state(state_path, state)
    try:
        with _job_log_path(run_id, item_id).open("a", encoding="utf-8") as log:
            log.write("stopped by the owner\n")
    except OSError:
        pass


def _stop_db_changes(run_id, task: dict) -> None:
    """HZ-814: Stop's after snapshot. The killed runner took none, so farmd
    counts the plan's `db_changes` tables itself — the env resolved as at
    launch, on its own read-only connection, capped at STOP_PHASE_CAP_S to
    fit the server's Stop request — and stores the summary in the state
    file. Nothing for a plan with no block. Never raises: Stop still ends
    the run `stopped`."""
    try:
        state_path, log_path = _job_paths(run_id, task)
        state = task_job.load_state(state_path)
        if not state or str(state.get("run_id")) != str(run_id) or "db_changes" in state:
            return
        block = run_plan.extract(task.get("plan_artifact") or "")
        db_block = block.get("db_changes")
        if not db_block:
            return
        cwd = run_plan.resolve_cwd(task.get("repo_dir"), block["cwd"], forbid=str(task_job.HORIZON_ROOT))
        env_values = _resolve_job_env(cwd, block.get("env", {}), _job_login_env(task))
        secrets = _job_secrets(task)

        def log_line(line: str) -> None:
            with log_path.open("a", encoding="utf-8") as log:
                log.write(redact(f"{line}\n", secrets))

        task_job._finish_db_changes(state, db_block, env_values, log_line, cap_s=db_changes.STOP_PHASE_CAP_S)
        task_job.save_state(state_path, state)
    except Exception as exc:
        print(f"farmd: job {run_id} stop snapshot skipped ({type(exc).__name__})", flush=True)


# HZ-772: how long Stop waits for a tenant runner to record its own stop.
TENANT_STOP_WAIT_S = 5.0


def _await_tenant_job_stop(run_id, task: dict) -> None:
    """HZ-772: a tenant job's command group and state belong to its run user,
    so farmd neither kills the group nor writes the state. Killing the
    session sends SIGHUP through sudo to the runner, which marks the running
    command `stopped` itself (task_job.mark_stopped). This waits, bounded,
    for that so the returned view shows it."""
    state_path, _log_path = _job_paths(run_id, task)
    deadline = time.monotonic() + TENANT_STOP_WAIT_S
    while True:
        state = task_job.load_state(state_path)
        if not state or str(state.get("run_id")) != str(run_id) or state.get("status") != "running":
            return
        if time.monotonic() >= deadline:
            print(f"farmd: tenant job {run_id} has not recorded its stop yet", flush=True)
            return
        time.sleep(0.1)


@app.post("/jobs/stop")
async def jobs_stop(request: Request):
    """Loopback only: the server's Stop run button. Kills the job's tmux
    session (its runner and its current command group die together); the
    runner's state file keeps every passed command done so Resume skips them."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    body = await request.json()
    run_id = str(body.get("run_id") or "")
    task_path, task = _job_task_for_run(run_id)
    if not task_path or not task:
        return JSONResponse({"error": "unknown job"}, status_code=404)
    name = JOB_SESSIONS.get(run_id) or _job_session_name(task["item"]["id"])
    if not tmux_mgr.session_exists(name):
        return JSONResponse({"error": "job not running"}, status_code=409)
    tmux_mgr.kill_session(name)
    if _is_tenant(task):
        await asyncio.to_thread(_await_tenant_job_stop, run_id, task)
    else:
        _mark_job_stopped(run_id, task["item"]["id"])
        await asyncio.to_thread(_stop_db_changes, run_id, task)
    # Built before the session is forgotten, so the log path still resolves.
    view = _job_view(run_id, task)
    JOB_SESSIONS.pop(run_id, None)
    task_path.unlink(missing_ok=True)
    (task_path.parent / f"{task['run_id']}.env.json").unlink(missing_ok=True)
    run_token.discard(run_id, _run_token_dir())
    done = sum(1 for c in view["commands"] if c.get("status") == "done" and c.get("exit_code") == 0)
    print(f"farmd: stopped job {run_id} (killed {name})", flush=True)
    return {"ok": True, "killed": True, "commandsDone": done, "view": view}


@app.get("/jobs/{run_id}")
def jobs_status(run_id: str, request: Request):
    """Loopback only: the server polls (and proxies) one job's status."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    _task_path, task = _job_task_for_run(run_id)
    if not task:
        return JSONResponse({"error": "unknown job"}, status_code=404)
    return _job_view(run_id, task)


@app.get("/jobs/{run_id}/log")
def jobs_log(run_id: str, request: Request, offset: int = 0, item_id: str | None = None):
    """Loopback only: pages the runner's own redacted log file, the same
    shape as /runs/{run_id}/log so the server proxies it verbatim. HZ-407:
    once Stop released the task file, `item_id` still finds the log."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    _task_path, task = _job_task_for_run(run_id)
    if task:
        item_id = task["item"]["id"]
    elif not item_id or not _JOB_ITEM_ID_RE.match(item_id):
        return JSONResponse({"error": "unknown job"}, status_code=404)
    name = JOB_SESSIONS.get(str(run_id)) or _job_session_name(item_id)
    log_path = _job_paths(run_id, task)[1] if task else _job_log_path(run_id, item_id)
    offset = max(0, offset)
    content = b""
    if log_path.exists():
        with log_path.open("rb") as f:
            f.seek(offset)
            content = f.read(LOG_READ_CAP)
    return {
        "content": content.decode("utf-8", "replace"),
        "next_offset": offset + len(content),
        "active": tmux_mgr.session_exists(name),
    }


# HZ-815: a project id as the server sends it, and the one Range form served.
_MEDIA_PROJECT_ID_RE = re.compile(r"^[0-9]{1,12}$")
_MEDIA_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
MEDIA_CHUNK_BYTES = 64 * 1024


def _media_dirs(item_id: str, project_id: str | None) -> list[Path]:
    """Where an item's media may be: a tenant project's results dir (only for
    a project id the server sent), then the farm's own state dir."""
    from farm.config import STATE_DIR as _STATE

    dirs = []
    if project_id and _MEDIA_PROJECT_ID_RE.match(project_id):
        dirs.append(job_media.media_dir_for(Path(farm_config.TENANT_JOBS_DIR) / project_id / f"{item_id}.json", item_id))
    dirs.append(job_media.media_dir_for(_STATE / "jobs" / f"{item_id}.json", item_id))
    return dirs


def media_byte_range(header: str | None, size: int) -> tuple[int, int] | None | bool:
    """The inclusive (start, end) a single `bytes=` Range asks for; None to
    send the whole file (no header, or a form not served, such as several
    ranges); False when it cannot be satisfied."""
    found = _MEDIA_RANGE_RE.match((header or "").strip())
    if not found or found.group(1) == found.group(2) == "":
        return None
    first, last = found.group(1), found.group(2)
    if first == "":
        suffix = int(last)
        if suffix == 0 or size == 0:
            return False
        return max(0, size - suffix), size - 1
    start = int(first)
    end = size - 1 if last == "" else min(int(last), size - 1)
    if start >= size or start > end:
        return False
    return start, end


def _media_chunks(path: Path, start: int, length: int):
    with path.open("rb") as f:
        f.seek(start)
        left = length
        while left > 0:
            chunk = f.read(min(MEDIA_CHUNK_BYTES, left))
            if not chunk:
                break
            left -= len(chunk)
            yield chunk


@app.get("/media/{item_id}/{name}")
def media_file(item_id: str, name: str, request: Request, project_id: str | None = None):
    """HZ-815, loopback only: one stored media file of an item, for the
    server's member-only GET /api/items/:id/media/:name. Only a name the
    item's manifest records `stored`, whose realpath is inside its media dir
    (job_media.stored_file); never a listing. A single Range is served as
    206 (phones need it to play video), an unsatisfiable one as 416."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    real = None
    if _JOB_ITEM_ID_RE.match(item_id):
        real = next((f for d in _media_dirs(item_id, project_id) if (f := job_media.stored_file(d, name))), None)
    if real is None:
        return JSONResponse({"error": "unknown media"}, status_code=404)
    try:
        size = real.stat().st_size
    except OSError:
        return JSONResponse({"error": "unknown media"}, status_code=404)
    media_type = job_media.MEDIA_TYPES.get(real.suffix.lower(), {}).get("mime", "application/octet-stream")
    headers = {"Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff"}
    span = media_byte_range(request.headers.get("range"), size)
    if span is False:
        return JSONResponse({"error": "range not satisfiable"}, status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
    start, end = span or (0, size - 1)
    length = max(0, end - start + 1)
    headers["Content-Length"] = str(length)
    if span:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return StreamingResponse(_media_chunks(real, start, length), status_code=206 if span else 200, media_type=media_type, headers=headers)


@app.get("/pages/{item_id}/{name}")
def page_file(item_id: str, name: str, request: Request):
    """HO-862, loopback only: an item's web-page visual — page.html (the
    latest round) or one round's recorded PNG — for the server's member-only
    GET /api/items/:id/page routes. Only what visual_page.stored_file allows:
    a recorded name whose realpath is a regular file inside the item's pages
    dir; never a listing. No tenant dir: the server never turns pages on for
    a tenant project."""
    return _page_slot_file(item_id, name, request, visual_page.VISUAL_SLOT)


@app.get("/design-pages/{item_id}/{name}")
def design_page_file(item_id: str, name: str, request: Request):
    """HZ-938, loopback only: the same, from the item's design page slot — the
    Horizon page a design sub-step drew — for the server's member-only GET
    /api/items/:id/design-page routes."""
    return _page_slot_file(item_id, name, request, visual_page.DESIGN_SLOT)


# HZ-1119: a capture's whole budget — the worker's launch plus each viewport.
TENANT_DESIGN_CAPTURE_S = screenshot_runner.WORKER_LAUNCH_S + visual_page.SHOT_TIMEOUT_S * len(visual_page.VIEWPORTS)


def _active_tenant_design_task(run_id: int) -> dict | None:
    """The claimed task of an active design sub-step run of a project that is
    not plainly internal, as the server sent it; None for any other run."""
    try:
        task = json.loads((QUEUE_DIR / "runs" / "active" / f"{run_id}.json").read_text())
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(task, dict) or task.get("run_id") != run_id or credentials.is_internal_project(task.get("project")):
        return None
    if (task.get("substep") or {}).get("output") != design_canvas.DESIGN_OUTPUT:
        return None
    return task


@app.post("/internal/design-pages/{run_id}")
async def tenant_design_page(run_id: int, request: Request):
    """HZ-1119, loopback only: a tenant design round's page. The round runs
    as its run user, who has no capture browser and whose files farmd cannot
    read, so it posts its checked HTML here and farmd — the farm user —
    checks it again, captures it and stores it as the item's next design
    round, where /design-pages serves it. Only for an active tenant design
    run, and only into that run's own item. Answers `artifacts.design_page`,
    or 422 naming why nothing was stored.

    HZ-1124: on both listeners, on top of the loopback check, only the run's
    own token (X-Horizon-Run-Token) stores a page; any other caller gets 401."""
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    token = request.headers.get(run_token.HEADER)
    if not run_token.verify(run_id, token, _run_token_dir()):
        mismatch = run_token.owner(token, _run_token_dir()) is not None
        return JSONResponse({"error": RUN_TOKEN_MISMATCH if mismatch else RUN_TOKEN_REQUIRED}, status_code=401)
    task = _active_tenant_design_task(run_id)
    if task is None:
        return JSONResponse({"error": "no active tenant design run"}, status_code=404)
    try:
        body = await request.json()
    except ValueError:
        body = None
    html = body.get("html") if isinstance(body, dict) else None
    if problems := visual_page.static_problems(html):
        return JSONResponse({"error": "; ".join(problems)}, status_code=422)
    try:
        page = await asyncio.to_thread(
            visual_page.publish,
            str(task["item"]["id"]),
            html,
            deadline=time.monotonic() + TENANT_DESIGN_CAPTURE_S,
            log=lambda msg: print(f"farmd: run {run_id}: {msg}", flush=True),
            slot=visual_page.DESIGN_SLOT,
        )
    except (visual_page.VisualPageError, ValueError, KeyError, TypeError) as exc:
        return JSONResponse({"error": str(exc) or type(exc).__name__}, status_code=422)
    return {"design_page": page}


def _page_slot_file(item_id: str, name: str, request: Request, slot: str):
    host = request.client.host if request.client else None
    if host not in LOOPBACK_HOSTS:
        return JSONResponse({"error": "loopback only"}, status_code=403)
    real = visual_page.stored_file(item_id, name, slot) if _JOB_ITEM_ID_RE.match(item_id) else None
    if real is None:
        return JSONResponse({"error": "unknown page file"}, status_code=404)
    media_type = "text/html; charset=utf-8" if name == visual_page.PAGE_NAME else "image/png"
    try:
        body = real.read_bytes()
    except OSError:
        return JSONResponse({"error": "unknown page file"}, status_code=404)
    return Response(body, media_type=media_type, headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})


# HZ-245: `owner/name`, each part starting with an alphanumeric — so no
# `.`/`..` segment and no extra `/` can reach hub_path().
_REPO_NAME_RE = re.compile(r"^[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*$")


@app.post("/repos/check-defaults")
async def repos_check_defaults(request: Request):
    """HZ-245: what auto-detection would run for a repo, labelled by slot
    (install/test/lint/e2e) — Admin shows it as placeholders. Read-only: no
    git, no lock, no writes. Detected on the hub clone, so it is a hint; a
    missing hub gives all nulls."""
    body = await request.json()
    repo = body.get("repo") if isinstance(body, dict) else None
    if not isinstance(repo, str) or not _REPO_NAME_RE.match(repo):
        return JSONResponse({"error": "repo must be owner/name"}, status_code=400)
    hub = workspaces.hub_path(repo)
    if not (hub / ".git").exists():
        return {"repo": repo, "defaults": {slot: None for slot in CHECK_SLOTS}}
    return {"repo": repo, "defaults": await asyncio.to_thread(default_check_slots, hub)}


# HO-838: the dispatch re-check's own cap, inside the server's 30 s wait.
PREREQ_RECHECK_S = 25
# The server's /fail `error` limit (orchestrator.js FAILED_OUTPUT_MAX_CHARS).
PREREQ_DRIFT_ERROR_MAX = 4000
# What a tenant's dispatch re-check leaves to the re-check in its job.
PREREQ_TENANT_DEFERRED = ["cwd", "login_env", "requires"]


@app.post("/preflight")
async def preflight_recheck(request: Request):
    """HO-838: Execute's dispatch re-check — the Preflight step's checks
    (farm/preflight.py, the one engine) run again on the approved plan, as
    the server is about to hand it to the job lane. The body is the job's own
    (server/src/orchestrator.js jobRequest); farmd stamps Execute's env names
    and uid, its jobs switch and the deploy lock, as for a Preflight task.

    Read-only, like /repos/check-defaults: no git, no clone_lock, no flock,
    no file written. A task clone a fast-forward is moving may be read
    mid-move; the job's own re-check runs after its fast-forward. A tenant
    task's clone is the run user's, so its cwd, login env and requires are
    left to the tenant job's re-check (`deferred`). Answers names and
    reasons only, never a value: {ok, failed, unmet, deferred, elapsed_ms}."""
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict) or not all(isinstance(body.get(key), str) and body.get(key) for key in ("plan_artifact", "approved_hash", "runner")):
        return JSONResponse({"error": "plan_artifact, approved_hash and runner are required"}, status_code=400)
    task = dict(body)
    task["plan_hash"] = body["approved_hash"]
    tenant = _is_tenant(task)
    started = time.monotonic()
    try:
        _stamp_preflight_context(task)
        result = await asyncio.to_thread(preflight.run, task, deadline=started + PREREQ_RECHECK_S, tree=not tenant, cap_s=PREREQ_RECHECK_S)
    except Exception as exc:  # noqa: BLE001 — the server refuses on it, never skips
        return JSONResponse({"error": f"preflight unavailable: {type(exc).__name__}"}, status_code=503)
    raw_unmet = list(result.get("unmet") or [])
    # HO-838: the plan hash was already checked by refuseUnapprovedRun moments
    # earlier; a mismatch here would be tagged prereq_drift instead of
    # plan_changed. Drop it from this route — the server gate owns the hash.
    unmet = [u for u in raw_unmet if (u.get("kind") if isinstance(u, dict) else None) != "plan"]
    return {
        "ok": not unmet,
        "failed": preflight.drift_names(unmet),
        "unmet": unmet,
        "deferred": PREREQ_TENANT_DEFERRED if tenant else [],
        "elapsed_ms": int((time.monotonic() - started) * 1000),
    }


# Each pipe-pane read is capped; the UI pages with `offset`.
LOG_READ_CAP = 64 * 1024


def _session_for_run(run_id: str) -> str | None:
    """Resolve a run to its ephemeral tmux session: the in-memory map first,
    then the claimed task files (covers a farmd restarted mid-run). PM steps
    (0/1/2/9) resolve the same way since HZ-212, each to its own log."""
    name = RUN_SESSIONS.get(run_id)
    if name:
        return name
    for task_path in (QUEUE_DIR / "runs" / "active").glob("*.json"):
        try:
            task = json.loads(task_path.read_text())
            if str(task.get("run_id")) == run_id:
                return _run_session_name(task)
        except (json.JSONDecodeError, KeyError):
            continue
    return None


@app.get("/runs/{run_id}/log")
def run_log(run_id: str, offset: int = 0, tail: int = 0):
    """Tail the run's pipe-pane log (HZ-5): the same stream shown in the tmux
    pane, paged by byte offset for the UI's Live activity panel.

    HZ-1063: `tail` > 0 reads the log's last `tail` bytes (at most
    LOG_READ_CAP) instead, for the project agent's log-tail read, and says
    where that read started in `start` — the server drops the first line
    when it starts mid-file. Without it the answer is unchanged."""
    name = _session_for_run(str(run_id))
    if not name:
        return JSONResponse({"error": "unknown run"}, status_code=404)
    log_path = LOGS_DIR / f"{name}.log"
    offset = max(0, offset)
    content = b""
    if log_path.exists():
        with log_path.open("rb") as f:
            if tail > 0:
                offset = max(0, log_path.stat().st_size - min(tail, LOG_READ_CAP))
            f.seek(offset)
            content = f.read(LOG_READ_CAP)
    body = {
        "content": content.decode("utf-8", "replace"),
        "next_offset": offset + len(content),
        "active": tmux_mgr.session_exists(name),
    }
    if tail > 0:
        body["start"] = offset
    return body


PAUSE_POLL_S = 0.2
PAUSE_TIMEOUT_MAX_S = 300


def _pause_timeout(raw) -> float:
    """The pause's checkpoint bound from the request body. A pause must never
    be refused, so a missing, non-numeric or non-positive value falls back to
    the default and anything else is clamped to 1..PAUSE_TIMEOUT_MAX_S."""
    try:
        value = float(raw) if not isinstance(raw, bool) else None
    except (TypeError, ValueError):
        value = None
    if value is None or value != value or value <= 0:  # value != value: NaN
        value = farm_config.PAUSE_CHECKPOINT_TIMEOUT_S
    return min(max(value, 1), PAUSE_TIMEOUT_MAX_S)


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


async def _pause_in_flight(run_id: str, name: str, timeout_s: float) -> dict:
    """HZ-194: asks a running step agent to save its work before its session
    is killed. SIGTERM goes to the agent's pid (step_agent.main writes it);
    the agent stops its children, pushes a WIP checkpoint and writes
    `<run_id>.paused`. The session stays alive while it does, so the
    dispatcher's per-item mutex (_item_worktree_busy) holds back a resumed
    attempt until the save is over. Returns {outcome, detail}; the caller
    kills the session afterwards whatever happened, so the pause itself is
    never blocked for longer than timeout_s."""
    active = QUEUE_DIR / "runs" / "active"
    outcome_path = active / f"{run_id}.paused"
    try:
        pid = int((active / f"{run_id}.pid").read_text().strip())
    except (OSError, ValueError):
        return {"outcome": "failed", "detail": "the step agent's pid is unknown, so it could not be asked to save"}
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError as exc:
        return {"outcome": "failed", "detail": f"could not signal the step agent: {exc}"}
    print(f"farmd: pausing run {run_id} — asked {name} to checkpoint (up to {timeout_s:g}s)", flush=True)
    deadline = time.monotonic() + timeout_s
    while True:
        found = pause.read_outcome(outcome_path)
        if found is not None:
            return {"outcome": found["outcome"], "detail": str(found.get("detail") or "")}
        if not _pid_alive(pid):
            found = pause.read_outcome(outcome_path)
            if found is not None:
                return {"outcome": found["outcome"], "detail": str(found.get("detail") or "")}
            return {"outcome": "failed", "detail": "the step agent exited without saying whether it saved"}
        if time.monotonic() >= deadline:
            return {"outcome": "timed_out", "detail": f"the checkpoint did not finish within {timeout_s:g}s"}
        await asyncio.sleep(PAUSE_POLL_S)


@app.post("/steps/cancel")
async def steps_cancel(request: Request):
    """Cancel a run wherever it is: still queued (drop the task file) or
    already in flight (kill its tmux session so it can't keep pushing to the
    item's branch while a superseding attempt starts).

    HZ-194: `reason: "pause"` (sent only when an operator pauses the item)
    first lets an in-flight run checkpoint its work — see _pause_in_flight —
    and the response then carries `checkpoint: {outcome, detail}`. Every
    other cancel (reject, supersede, abandon) still kills at once.

    HZ-321: `reason: "deploy"` (a self-deploy's drain ran out of time) is a
    pause too. `<run_id>.stop-reason` tells the step agent why before the
    SIGTERM, so it saves a deploy checkpoint (step_agent._deploy_checkpoint)
    instead of a pause one."""
    body = await request.json()
    run_id = str(body.get("run_id"))
    reason = body.get("reason")
    pausing = reason in ("pause", "deploy")
    checkpoint = None
    removed = False
    killed = None
    for sub in ("pm", "runs", "runs/active", "jobs/active"):
        task_path = QUEUE_DIR / sub / f"{run_id}.json"
        if not task_path.exists():
            continue
        if sub == "jobs/active":
            try:
                task = json.loads(task_path.read_text())
                name = _job_session_name(task["item"]["id"])
                if tmux_mgr.session_exists(name):
                    tmux_mgr.kill_session(name)
                    killed = name
                    print(f"farmd: cancelled job {run_id} (killed {name})", flush=True)
            except Exception as exc:
                print(f"farmd: cancel of job {run_id} could not kill its session: {exc}", flush=True)
            (QUEUE_DIR / sub / f"{run_id}.env.json").unlink(missing_ok=True)
            run_token.discard(run_id, _run_token_dir())
            JOB_SESSIONS.pop(run_id, None)
        if sub == "runs/active":
            try:
                task = json.loads(task_path.read_text())
                name = _run_session_name(task)
                if pausing and tmux_mgr.session_exists(name):
                    if reason == "deploy" and lane_for_index(LANE_ROWS, task["step"]["index"]) == "pm":
                        # A PM step keeps nothing in a workspace: no agent to ask.
                        checkpoint = {"outcome": "nothing", "detail": "a PM step keeps no work to save"}
                    else:
                        if reason == "deploy":
                            (QUEUE_DIR / sub / f"{run_id}.stop-reason").write_text("deploy")
                        checkpoint = await _pause_in_flight(run_id, name, _pause_timeout(body.get("checkpoint_timeout_s")))
                    print(f"farmd: {reason} of run {run_id}: checkpoint {checkpoint['outcome']}", flush=True)
                if tmux_mgr.session_exists(name):
                    tmux_mgr.kill_session(name)
                    killed = name
                    print(f"farmd: cancelled in-flight run {run_id} (killed {name})", flush=True)
            except Exception as exc:
                print(f"farmd: cancel of run {run_id} could not kill its session: {exc}", flush=True)
            for leftover in (f"{run_id}.pid", f"{run_id}.paused", f"{run_id}.stop-reason", f"{run_id}{TENANT_SPOOL_SUFFIX}", f"{run_id}{run_token.SUFFIX}"):
                (QUEUE_DIR / sub / leftover).unlink(missing_ok=True)
        task_path.unlink(missing_ok=True)
        removed = True
    # Fallback: the in-memory map (covers an active task file already consumed).
    session = RUN_SESSIONS.pop(run_id, None) or JOB_SESSIONS.pop(run_id, None)
    if killed is None and session and tmux_mgr.session_exists(session):
        tmux_mgr.kill_session(session)
        killed = session
        removed = True
        print(f"farmd: cancelled run {run_id}, killed {session}", flush=True)
    response = {"ok": True, "removed": removed, "killed": killed}
    if pausing:
        # Queued (or already gone): no agent ran, so there is nothing to save.
        response["checkpoint"] = checkpoint or {"outcome": "not_running", "detail": "no agent was running"}
    return response


@app.get("/internal/snapshot")
def internal_snapshot(scope: Literal["enabled", "agent"] = "enabled"):
    """The concierge's read path (HZ-140).

    farmd holds FARM_SHARED_SECRET; no agent session does any more, including
    the concierge's own. So the concierge reads the work-item snapshot the
    same way the PM agent reports results: over loopback, through farmd, with
    no credential of its own.

    Exposure, decided explicitly rather than left implicit: /internal/* is
    unauthenticated on 127.0.0.1, so any local agent with Bash can now read
    this snapshot. That is accepted — every step agent is already handed its
    item's full contents in its prompt, farmd binds to loopback only, and this
    route grants no write capability whatsoever. It cannot approve a gate,
    which is the capability HZ-140 exists to take away.

    HZ-209 widens it, also on purpose: the snapshot is scope=enabled, the
    items of EVERY enabled project, because one concierge serves them all.
    A step agent working on one project can therefore read every enabled
    project's items through here. Still read-only; a disabled project's
    items are never in it.

    HZ-1015: the concierge asks for scope=agent, the light snapshot — one
    status line per open item, no step outputs. scope=enabled had grown to
    58 MB and up to 31 s, past the concierge's 15 s timeout. The default
    stays enabled for every other caller.
    """
    try:
        res = httpx.get(
            f"{HORIZON_URL}/api/farm/snapshot",
            params={"scope": scope},
            headers={"x-farm-secret": SHARED_SECRET},
            timeout=15,
        )
        if res.status_code != 200:
            # Upstream status/body are not passed through: a 401 here is a
            # farmd misconfiguration, not something the concierge can act on.
            print(f"farmd: snapshot fetch -> {res.status_code}", flush=True)
            return JSONResponse({"error": "could not reach horizon server"}, status_code=502)
        return res.json()
    except Exception as exc:
        print(f"farmd: snapshot fetch failed: {exc}", flush=True)
        return JSONResponse({"error": "could not reach horizon server"}, status_code=502)


# ---- HZ-992: the project agents ----
# The web project agent (HZ-1055; WhatsApp turns: the concierge) runs one
# model session per project. Its project-scoped reads and its one write go
# through farmd, which holds the farm
# secret, to the server's /api/farm/projects/:id/* routes; the server refuses
# another project's item with the same 404 as a missing one. Status and body
# pass through.
#
# The read is unauthenticated on loopback, like /internal/snapshot, and
# narrower than it. The write is not: a stored change set does nothing
# without the owner's PIN, but no other local process may propose one, so it
# must carry the proposing process's own credential — WA_APPROVAL_SECRET from
# the WhatsApp concierge, FARM_AGENT_SECRET from the web project agent
# (HZ-1055). farmd holds both; tmux_mgr grants each to its one session and
# keeps both from every step agent.
#
# HZ-1055: a web turn writes nothing else. Its set_priority, feedback and gate
# offers come back on the turn as proposals; only the owner's click acts, on
# the item's own owner route.
#
# The server's /api/project-agents routes reach the owner's conversation
# through /agent/projects/*, which need x-farm-secret, so no agent can queue
# a turn. HZ-1053: the agent runs with or without WhatsApp. A message is
# refused 503 agent_unavailable only when farmd will not run the agent at all
# (the farm is not running, has no project, or the agent is disabled). A
# session that died between watchdog passes is not refused: the turn waits in
# the file-backed inbox for the revived agent, and PENDING_LIMIT_S fails it
# if none ever comes.


def _agent_expected() -> bool:
    with _lock:
        return state["status"] == "running" and bool(state["project"]) and not farm_config.FARM_AGENT_DISABLED


def _relay_to_server(method: str, path: str, body: dict | None = None):
    try:
        res = httpx.request(method, f"{HORIZON_URL}{path}", json=body, headers={"x-farm-secret": SHARED_SECRET}, timeout=30)
    except Exception as exc:
        print(f"farmd: project agent relay {path} failed: {exc}", flush=True)
        return JSONResponse({"error": "could not reach horizon server"}, status_code=502)
    try:
        data = res.json()
    except ValueError:
        data = {"error": f"horizon server answered {res.status_code}"}
    return JSONResponse(data, status_code=res.status_code)


def _secret_matches(supplied: str, expected: str) -> bool:
    return bool(expected) and hmac.compare_digest(supplied.encode(), expected.encode())


@app.get("/internal/projects/{project_id}/items/{item_id}/plan")
def internal_project_plan(project_id: int, item_id: str):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/items/{quote(item_id, safe='')}/plan")


# HZ-1015: one named item's detail for a turn — a project's session reads its
# own and unowned items, the shared session unowned items only.
@app.get("/internal/projects/{project_id}/items/{item_id}")
def internal_project_item(project_id: int, item_id: str):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/items/{quote(item_id, safe='')}")


@app.get("/internal/unowned-items/{item_id}")
def internal_unowned_item(item_id: str):
    return _relay_to_server("GET", f"/api/farm/unowned-items/{quote(item_id, safe='')}")


# HZ-1063: the project agent's read-only reads (concierge_agent.run_reads).
# The server scopes each by the URL's project, as for /plan above.
@app.get("/internal/projects/{project_id}/items/{item_id}/attempts")
def internal_project_item_attempts(project_id: int, item_id: str):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/items/{quote(item_id, safe='')}/attempts")


@app.get("/internal/projects/{project_id}/items/{item_id}/checks")
def internal_project_item_checks(project_id: int, item_id: str):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/items/{quote(item_id, safe='')}/checks")


@app.get("/internal/projects/{project_id}/items/{item_id}/events")
def internal_project_item_events(project_id: int, item_id: str):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/items/{quote(item_id, safe='')}/events")


@app.get("/internal/projects/{project_id}/runs/{run_id}/log-tail")
def internal_project_run_log_tail(project_id: int, run_id: int):
    return _relay_to_server("GET", f"/api/farm/projects/{project_id}/runs/{run_id}/log-tail")


@app.post("/internal/projects/{project_id}/change-sets")
async def internal_project_change_set(project_id: int, request: Request):
    headers = request.headers
    if not (
        _secret_matches(headers.get("x-wa-approval-secret", ""), farm_config.WA_APPROVAL_SECRET)
        or _agent_secret_matches(headers.get("x-farm-agent-secret", ""))
    ):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    body = await _tasks_body(request)
    return await asyncio.to_thread(_relay_to_server, "POST", f"/api/farm/projects/{project_id}/change-sets", body)


@app.post("/agent/projects/{project_id}/messages")
async def agent_project_message(project_id: int, request: Request):
    if not _secret_matches(request.headers.get("x-farm-secret", ""), SHARED_SECRET):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    if not _agent_expected():
        return JSONResponse({"error": "agent_unavailable"}, status_code=503)
    body = await _tasks_body(request)
    text = body.get("text")
    if not _non_empty_str(text):
        return JSONResponse({"error": "invalid_body"}, status_code=400)
    if len(text) > project_agent_inbox.TEXT_MAX:
        return JSONResponse({"error": "message_too_long", "limit": project_agent_inbox.TEXT_MAX}, status_code=400)
    # HZ-1061: the server's stored thread so far, the agent's whole history
    # for this turn. Absent (an older server) keeps the resumed session. A
    # malformed one is refused; the refusal logs no text of the body.
    history = body.get("history")
    if history is not None:
        history = project_agent_inbox.clean_history(history)
        if history is None:
            return JSONResponse({"error": "invalid_body"}, status_code=400)
    turn_id = project_agent_inbox.enqueue(project_id, text, "web", history=history)
    return JSONResponse({"turnId": turn_id, "projectId": project_id, "status": "pending"}, status_code=202)


@app.get("/agent/projects/{project_id}/messages/{turn_id}")
def agent_project_turn(project_id: int, turn_id: str, request: Request):
    if not _secret_matches(request.headers.get("x-farm-secret", ""), SHARED_SECRET):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    turn = project_agent_inbox.status(project_id, turn_id)
    if turn is None:
        return JSONResponse({"error": "turn_not_found"}, status_code=404)
    return turn


# HZ-1060: the Agent screen's "New conversation". It forgets only this
# project's web session file and size sidecar, and records when, so a turn
# already in flight does not save the old session back. WhatsApp's session,
# other projects' sessions and every turn file are left alone. No running
# agent is needed — deleting a file is enough — so it is never refused 503.
@app.post("/agent/projects/{project_id}/conversations")
def agent_project_conversation(project_id: int, request: Request):
    if not _secret_matches(request.headers.get("x-farm-secret", ""), SHARED_SECRET):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    reset_at = project_agent_inbox.record_reset(project_id)
    project_agent_session.reset_web_session(project_id)
    return {"projectId": project_id, "resetAt": reset_at}


def _notify_checks(run_id, phase: str) -> None:
    """HZ-458: relays an implement run's "checks started/ended" to the server,
    which pauses the run's step clock in between. Fails OPEN like
    _notify_started: a lost call leaves the server's clock running, which is
    how a run was timed before."""
    url = f"{HORIZON_URL}/api/farm/steps/{run_id}/checks"
    for attempt in (1, 2):
        try:
            res = httpx.post(url, json={"phase": phase}, headers={"x-farm-secret": SHARED_SECRET}, timeout=15)
            if res.status_code != 200:
                print(f"farmd: checks {phase} notify for run {run_id} -> {res.status_code}", flush=True)
            return
        except Exception as exc:
            print(f"farmd: checks {phase} notify attempt {attempt} for run {run_id} failed: {exc}", flush=True)
            time.sleep(2)


# ---- HO-839: rehearsal and image pre-pull ----
# The Preflight step asks for its plan's rehearsal here once preflight
# passes: farmd is the farm user (the only one with rootless Podman) and holds
# Execute's env sources, so the step — a tenant one running as its run user
# too — never resolves a secret or starts a container itself. One rehearsal
# per run at a time.
_REHEARSING: set = set()
_PULLING: set = set()
_SANDBOX_LOCK = threading.Lock()
# The longest image reference /images/pull takes (server/src/deployTargets.js).
IMAGE_REF_MAX = 500


def _active_preflight_task(run_id) -> dict | None:
    """The claimed task of an active Preflight run, as the server sent it —
    never a plan the caller supplies. None when there is no such run."""
    if not isinstance(run_id, int) or isinstance(run_id, bool):
        return None
    try:
        task = json.loads((QUEUE_DIR / "runs" / "active" / f"{run_id}.json").read_text())
    except (OSError, json.JSONDecodeError):
        return None
    if task.get("run_id") != run_id or (task.get("step") or {}).get("label") != preflight.PREFLIGHT_LABEL:
        return None
    return task


def _rehearse(task: dict) -> dict:
    """The rehearsal of the task's plan (farm/rehearsal.py). A tenant Task's
    clone is its run user's, unreadable here: it rehearses proofs on samples
    only, with nothing of the tenant's mounted and no value resolved. Any
    other resolves the plan's `ro_env` names — only those — from Execute's
    sources. Raises ValueError (a plan that is not the one on record, a cwd
    refused) or container_runner.Unavailable."""
    artifact = task.get("plan_artifact") or ""
    block = run_plan.extract(artifact)
    if not task.get("plan_hash") or task_job.plan_hash_of(artifact) != task.get("plan_hash"):
        raise ValueError("the plan is not the plan on record")
    runner = task.get("runner")
    item_id = str((task.get("item") or {}).get("id") or "item")
    if _is_tenant(task):
        return rehearsal.run(
            block, plan_hash=task["plan_hash"], scope="samples", repo_dir=None, cwd=None, runner="host",
            image=rehearsal.image_for("host", None), item_id=item_id,
        )
    cwd, venv = job_start.resolve_dirs(
        task.get("repo_dir"), block["cwd"], runner=runner, venv_dir=task.get("venv_dir"), forbid=str(task_job.HORIZON_ROOT)
    )
    ro_env = (block.get("rehearsal") or {}).get("ro_env") or []
    ro_values = _resolve_job_env(cwd, {name: f"${name}" for name in ro_env}, _job_login_env(task))
    return rehearsal.run(
        block,
        plan_hash=task["plan_hash"],
        scope="full",
        repo_dir=task.get("repo_dir"),
        cwd=cwd,
        runner=runner,
        image=rehearsal.image_for(runner, task.get("container_image")),
        venv_dir=venv,
        ro_values=ro_values,
        item_id=item_id,
        pg_socket=rehearsal.pg_socket_dir(),
        # HO-840: a plan with `rehearsal.services` reads them through a
        # GET/HEAD egress proxy; any other keeps `--network=none`.
        hooks=rehearsal_proxy.hooks_for(block, item_id=item_id),
    )


@app.post("/internal/rehearsal")
async def internal_rehearsal(request: Request):
    """HO-839: {"run_id"} of an active Preflight run -> {"rehearsal": result}.
    503 sandbox_unavailable when the sandbox cannot start (the step fails;
    nothing runs unsandboxed), 400 rehearsal_refused, 404 unknown_run, 409
    rehearsal_in_progress. Reasons name a field or the sandbox, never a value."""
    try:
        body = await request.json()
    except ValueError:
        body = {}
    run_id = body.get("run_id") if isinstance(body, dict) else None
    refusal = _run_token_refusal(request, run_id)
    if refusal is not None:
        return refusal
    task = _active_preflight_task(run_id)
    if task is None:
        return JSONResponse({"error": "unknown_run"}, status_code=404)
    with _SANDBOX_LOCK:
        if run_id in _REHEARSING:
            return JSONResponse({"error": "rehearsal_in_progress"}, status_code=409)
        _REHEARSING.add(run_id)
    try:
        result = await asyncio.to_thread(_rehearse, task)
    except container_runner.Unavailable as exc:
        return JSONResponse({"error": "sandbox_unavailable", "reason": str(exc).splitlines()[0][:200] if str(exc) else "unavailable"}, status_code=503)
    except run_plan.CwdRefused as exc:
        return JSONResponse({"error": "rehearsal_refused", "reason": str(exc).splitlines()[0][:200] if str(exc) else "cwd refused"}, status_code=400)
    except ValueError:
        return JSONResponse({"error": "rehearsal_refused", "reason": "the run plan could not be read"}, status_code=400)
    finally:
        with _SANDBOX_LOCK:
            _REHEARSING.discard(run_id)
    print(f"farmd: rehearsal for run {run_id}: {rehearsal.summary(result)}", flush=True)
    return {"rehearsal": result}


# ---- HO-845: the per-command checks of a one-command patch ----
# The server hands each stage (contract audit, preflight, rehearsal) of an
# owner-patched command here as its own job, one at a time and in order, and
# times each out itself. The stage runs in the background (farm/
# command_checks.py) and its result — names, flags and reason ids only — is
# posted back to /api/farm/command-checks/<check_id>/result. Never a value.


def _command_check_bad(body) -> bool:
    return (
        not isinstance(body, dict)
        or body.get("stage") not in command_checks.STAGES
        or not isinstance(body.get("check_id"), int)
        or isinstance(body.get("check_id"), bool)
        or not isinstance(body.get("command_index"), int)
        or isinstance(body.get("command_index"), bool)
        or not isinstance(body.get("command_hash"), str)
        or not _HASH_HEX.match(body["command_hash"])
        or not isinstance(body.get("plan_artifact"), str)
        or not isinstance(body.get("plan_hash"), str)
    )


def _post_command_check(check_id: int, result: dict) -> None:
    """The stage's result to the server, a few tries. A lost one leaves the
    stage pending, and the server's own timeout fails it — never a pass."""
    url = f"{HORIZON_URL}/api/farm/command-checks/{check_id}/result"
    for attempt in (1, 2, 3):
        try:
            res = httpx.post(url, json=result, headers={"x-farm-secret": SHARED_SECRET}, timeout=15)
            if res.status_code != 200:
                print(f"farmd: command check {check_id} result -> {res.status_code}", flush=True)
            return
        except Exception as exc:  # noqa: BLE001 — retried, then the server times it out
            print(f"farmd: command check {check_id} result attempt {attempt} failed ({type(exc).__name__})", flush=True)
            time.sleep(2)


def _run_command_check(task: dict) -> None:
    result = command_checks.run_stage(task["stage"], task, rehearse=_rehearse)
    reason = f" ({result['reason']})" if result.get("reason") else ""
    print(f"farmd: command check {task['check_id']} {task['stage']}: {result['status']}{reason}", flush=True)
    _post_command_check(task["check_id"], result)


@app.post("/commands/check")
async def commands_check(request: Request):
    """HO-845: one stage of an owner-patched command's checks. 202 accepted
    (the result is posted back later), 400 bad_request, 409
    sandbox_unavailable for a rehearsal with no sandbox to run in — the
    server fails the stage; nothing runs unsandboxed."""
    try:
        body = await request.json()
    except ValueError:
        body = None
    if _command_check_bad(body):
        return JSONResponse({"error": "bad_request"}, status_code=400)
    if body["stage"] == "rehearsal" and not container_runner.available():
        return JSONResponse({"error": "sandbox_unavailable"}, status_code=409)
    task = dict(body)
    if task["stage"] == "preflight":
        _stamp_preflight_context(task)
    threading.Thread(target=_run_command_check, args=(task,), name="command-check", daemon=True).start()
    return JSONResponse({"accepted": True}, status_code=202)


def _valid_image_ref(image) -> bool:
    return isinstance(image, str) and 0 < len(image) <= IMAGE_REF_MAX and not any(ch.isspace() for ch in image)


def _pull_image(image: str) -> None:
    """A pre-pull, under the pull's own cap. Logs a reason id only."""
    try:
        container_runner.ensure_image(image, timeout_s=rehearsal.PULL_CAP_S)
        print("farmd: image pre-pull done", flush=True)
    except container_runner.Unavailable:
        print("farmd: image pre-pull failed (image_pull_failed)", flush=True)
    finally:
        with _SANDBOX_LOCK:
            _PULLING.discard(image)


@app.post("/images/pull")
async def images_pull(request: Request):
    """HO-839: the server's pre-pull when a deploy target's container image
    changes, so a rehearsal or Execute rarely waits on a pull. 202 queued,
    200 pull_in_progress, 400 bad_image. The pull runs in the background; a
    failed one is pulled again by the rehearsal under its own cap."""
    try:
        body = await request.json()
    except ValueError:
        body = {}
    image = body.get("image") if isinstance(body, dict) else None
    if not _valid_image_ref(image):
        return JSONResponse({"error": "bad_image"}, status_code=400)
    with _SANDBOX_LOCK:
        if image in _PULLING:
            return JSONResponse({"queued": False, "reason": "pull_in_progress"}, status_code=200)
        _PULLING.add(image)
    threading.Thread(target=_pull_image, args=(image,), name="image-pull", daemon=True).start()
    return JSONResponse({"queued": True}, status_code=202)


# ---- HO-875: the sl backend's Tasks ----
# Served by farmd, not by the Node server: the server's own /api/farm/* routes
# are farmd's way IN to the server, while these five are the server's sl
# Tracker adapter (server/src/backends/slTracker.js) calling OUT to farmd. The
# request and response shapes are pinned by
# farm/tests/fixtures/farm_tasks_contract.json, which the server's tests serve
# from a stub too, so the two sides cannot drift.
#
# Every call needs the x-farm-secret header. Loopback alone is not enough:
# agent sessions run on this host and must not file or close Tasks. The
# secret is compared, never logged or echoed. The driver is TASK_DRIVER's
# (task_driver.driver_for); with none configured every route answers 503
# task_driver_not_configured.
TASK_DRIVER = task_driver.driver_for(farm_config.TASK_DRIVER)
TASK_TEXT_MAX = 256 * 1024  # a step comment carries up to 60k of artifact text


def _tasks_refusal(request: Request):
    supplied = request.headers.get("x-farm-secret", "")
    if not hmac.compare_digest(supplied.encode(), SHARED_SECRET.encode()):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    if TASK_DRIVER is None:
        return JSONResponse({"error": "task_driver_not_configured"}, status_code=503)
    return None


async def _tasks_body(request: Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _task_text(value, *, required: bool) -> bool:
    if not isinstance(value, str) or len(value) > TASK_TEXT_MAX:
        return False
    return bool(value.strip()) or not required


def _task_repo(value) -> bool:
    return _non_empty_str(value) and len(value) <= 200 and "/" in value


@app.post("/api/farm/tasks")
async def tasks_create(request: Request):
    refused = _tasks_refusal(request)
    if refused:
        return refused
    body = await _tasks_body(request)
    repo, title, text = body.get("repo"), body.get("title"), body.get("body", "")
    labels, key = body.get("labels", []), body.get("idempotency_key")
    if not _task_repo(repo):
        return JSONResponse({"error": "repo_required"}, status_code=400)
    if not _task_text(title, required=True) or len(title) > 1000:
        return JSONResponse({"error": "title_required"}, status_code=400)
    if not _task_text(text, required=False):
        return JSONResponse({"error": "body_invalid"}, status_code=400)
    if not isinstance(labels, list) or len(labels) > 20 or not all(_non_empty_str(x) and len(x) <= 100 for x in labels):
        return JSONResponse({"error": "labels_invalid"}, status_code=400)
    if not _non_empty_str(key) or len(key) > 200:
        return JSONResponse({"error": "idempotency_key_required"}, status_code=400)
    task, created = await asyncio.to_thread(TASK_DRIVER.create, repo, title, text, labels, key)
    print(f"farmd: Task {task['number']} {'filed' if created else 'already filed'} for {repo}", flush=True)
    return JSONResponse({**task, "created": created}, status_code=201 if created else 200)


@app.get("/api/farm/tasks")
async def tasks_list(request: Request):
    refused = _tasks_refusal(request)
    if refused:
        return refused
    repo = request.query_params.get("repo", "")
    after = request.query_params.get("after_comment", "0")
    if not _task_repo(repo):
        return JSONResponse({"error": "repo_required"}, status_code=400)
    if not after.isdigit():
        return JSONResponse({"error": "after_comment_invalid"}, status_code=400)
    tasks, comments = await asyncio.to_thread(TASK_DRIVER.list, repo, int(after))
    return {"tasks": tasks, "comments": comments}


@app.post("/api/farm/tasks/{number}/comments")
async def tasks_comment(number: int, request: Request):
    refused = _tasks_refusal(request)
    if refused:
        return refused
    body = await _tasks_body(request)
    repo, text = body.get("repo"), body.get("body")
    if not _task_repo(repo):
        return JSONResponse({"error": "repo_required"}, status_code=400)
    if not _task_text(text, required=True):
        return JSONResponse({"error": "body_required"}, status_code=400)
    try:
        comment = await asyncio.to_thread(TASK_DRIVER.comment, repo, number, text)
    except task_driver.TaskNotFound:
        return JSONResponse({"error": "task_not_found"}, status_code=404)
    return JSONResponse(comment, status_code=201)


@app.post("/api/farm/tasks/{number}/close")
async def tasks_close(number: int, request: Request):
    refused = _tasks_refusal(request)
    if refused:
        return refused
    body = await _tasks_body(request)
    repo, summary, reason = body.get("repo"), body.get("summary"), body.get("reason")
    if not _task_repo(repo):
        return JSONResponse({"error": "repo_required"}, status_code=400)
    if not _task_text(summary, required=True):
        return JSONResponse({"error": "summary_required"}, status_code=400)
    if reason not in task_driver.CLOSE_REASONS:
        return JSONResponse({"error": "reason_invalid"}, status_code=400)
    try:
        task, already = await asyncio.to_thread(TASK_DRIVER.close, repo, number, summary, reason)
    except task_driver.TaskNotFound:
        return JSONResponse({"error": "task_not_found"}, status_code=404)
    print(f"farmd: Task {number} on {repo} {'was already closed' if already else f'closed ({reason})'}", flush=True)
    return {"number": task["number"], "state": task["state"], "reason": reason, "already_closed": already}


@app.post("/api/farm/tasks/{number}/title")
async def tasks_retitle(number: int, request: Request):
    """HZ-1066: set a Task's title, and only its title."""
    refused = _tasks_refusal(request)
    if refused:
        return refused
    body = await _tasks_body(request)
    repo, title = body.get("repo"), body.get("title")
    if not _task_repo(repo):
        return JSONResponse({"error": "repo_required"}, status_code=400)
    if not _task_text(title, required=True) or len(title) > 1000:
        return JSONResponse({"error": "title_required"}, status_code=400)
    try:
        task = await asyncio.to_thread(TASK_DRIVER.retitle, repo, number, title)
    except task_driver.TaskNotFound:
        return JSONResponse({"error": "task_not_found"}, status_code=404)
    print(f"farmd: Task {number} on {repo} retitled", flush=True)
    return task


@app.post("/internal/steps/checks")
async def steps_checks(request: Request):
    """The implement step reports its checks starting and ending here; we
    forward to the Node server with the secret. Always ok: see _notify_checks."""
    body = await request.json()
    run_id, phase = body.get("run_id"), body.get("phase")
    refusal = _run_token_refusal(request, run_id)
    if refusal is not None:
        return refusal
    if isinstance(run_id, int) and phase in ("start", "end"):
        await asyncio.to_thread(_notify_checks, run_id, phase)
    return {"ok": True}


@app.post("/internal/steps/result")
async def steps_result(request: Request):
    """Agents report here; we forward to the Node server with the secret.

    HZ-1075: a farm step's result is spooled to RESULTS_OUTBOX first. If the
    server cannot take it now (down for a deploy), the agent still gets a 200
    and ends; _results_outbox_loop delivers it later. The delivery runs off
    the event loop, so a down server stalls no other route."""
    body = await request.json()
    run_id = body.get("run_id") if isinstance(body, dict) else None
    refusal = _run_token_refusal(request, run_id)
    if refusal is not None:
        return refusal
    if _result_spools(run_id):
        name = _result_outbox_path(run_id).name
        if not _claim_result(name):
            # An agent's retry while its first post is still being delivered.
            return {"ok": True, "spooled": True, "forwarded": None}
        try:
            path = await asyncio.to_thread(_spool_result, body)
            if path is None:
                status = await asyncio.to_thread(_forward_result, body)
            else:
                gone, status = await asyncio.to_thread(_deliver_claimed_result, path)
                if not gone:
                    run_token.discard(run_id, _run_token_dir())
                    return {"ok": True, "spooled": True, "forwarded": status}
        finally:
            _release_result(name)
    else:
        status = _forward_result(body)
    if status is None:
        return JSONResponse({"error": "could not reach horizon server"}, status_code=502)
    # HZ-184: a rejected report (e.g. a 400 over the route's length limit)
    # is a lost result — the run would sit active until the server's
    # watchdog called it a timeout. Never report that as delivered.
    if not 200 <= status < 300:
        return JSONResponse({"error": "horizon server rejected the result", "forwarded": status}, status_code=502)
    # HZ-1124: a delivered result is the run's last call to farmd, so its
    # token stops working here.
    run_token.discard(run_id, _run_token_dir())
    return {"ok": True, "forwarded": status}


# HZ-1125: a tenant step runs as an hz-p<id> run user, and the host firewall
# (infra/host/tenant-firewall.nft) refuses that user every loopback port but
# this listener's. It serves only the routes a step calls — the same
# handlers as `app`, no copied logic (HZ-1119's two design-page routes are a
# tenant design round's). Every other path, /steps/run,
# /steps/cancel and the docs included, answers 404: those routes take calls
# with no secret. A new step_agent or task_job call to farmd needs its route
# here too (test_tenant_listener.py's drift guard fails until it has one).
# HZ-1124: before any of that, a call without a live tenant run's own token
# is 401 (require_run_token).
tenant_app = FastAPI(title="horizon-farmd-tenant", docs_url=None, redoc_url=None, openapi_url=None)
tenant_app.add_api_route("/internal/steps/result", steps_result, methods=["POST"])
tenant_app.add_api_route("/internal/steps/checks", steps_checks, methods=["POST"])
tenant_app.add_api_route("/internal/rehearsal", internal_rehearsal, methods=["POST"])
tenant_app.add_api_route("/jobs/{run_id}/progress", jobs_progress, methods=["POST"])
tenant_app.add_api_route("/design-pages/{item_id}/{name}", design_page_file, methods=["GET"])
tenant_app.add_api_route("/internal/design-pages/{run_id}", tenant_design_page, methods=["POST"])

_ALL_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


@tenant_app.middleware("http")
async def require_run_token(request: Request, call_next):
    """HZ-1124: every path on the tenant listener needs a live tenant run's
    own token (X-Horizon-Run-Token, minted by _tenant_spool). Without one it
    is 401 before any handler runs. The token is never logged or echoed."""
    owner = run_token.owner(request.headers.get(run_token.HEADER), _run_token_dir())
    if owner is None:
        return JSONResponse({"error": RUN_TOKEN_REQUIRED}, status_code=401)
    request.state.run_id = owner
    return await call_next(request)


@tenant_app.api_route("/{path:path}", methods=_ALL_METHODS, include_in_schema=False)
def tenant_not_found(path: str):
    return JSONResponse({"error": "not found"}, status_code=404)


# Set by _serve() while the tenant listener is bound; /farm/status reports it.
_tenant_listener = {"up": False}


async def _serve() -> None:
    """Both listeners on one event loop: `app` on FARM_PORT and `tenant_app`
    on FARM_TENANT_PORT, both on 127.0.0.1.

    uvicorn's own signal capture is off for both servers. With two servers
    each would swap in its handler, then re-raise the signal on exit, and
    farmd would die by SIGTERM with its shutdown skipped. Here one handler
    stops both, and farmd exits 0. A tenant port that will not bind is
    logged and leaves farmd serving its own port (tenantListener: false); a
    main port that will not bind ends farmd as before."""
    import contextlib

    import uvicorn

    class _Server(uvicorn.Server):
        @contextlib.contextmanager
        def capture_signals(self):
            yield

    main = _Server(uvicorn.Config(app, host="127.0.0.1", port=FARM_PORT))
    tenant = _Server(uvicorn.Config(tenant_app, host="127.0.0.1", port=farm_config.FARM_TENANT_PORT))

    def _stop(sig, _frame):
        for server in (main, tenant):
            if server.should_exit and sig == signal.SIGINT:
                server.force_exit = True
            server.should_exit = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, _stop)

    async def run_main():
        try:
            await main.serve()
        finally:
            tenant.should_exit = True

    async def run_tenant():
        async def mark_up():
            while not tenant.started and not tenant.should_exit:
                await asyncio.sleep(0.05)
            _tenant_listener["up"] = tenant.started

        watcher = asyncio.create_task(mark_up())
        try:
            await tenant.serve()
        except SystemExit:
            print(
                f"farmd: ERROR tenant listener on 127.0.0.1:{farm_config.FARM_TENANT_PORT} failed to start",
                flush=True,
            )
        finally:
            _tenant_listener["up"] = False
            watcher.cancel()

    await asyncio.gather(run_main(), run_tenant())


ensure_dirs()
(QUEUE_DIR / "runs" / "active").mkdir(parents=True, exist_ok=True)
(QUEUE_DIR / "jobs" / "active").mkdir(parents=True, exist_ok=True)
# HZ-5 cost guardrail at boot: covers the adopt path too, which never goes
# through /farm/start — a farm on API billing must not come up at all.
assert_provider_auth()
# HZ-714: before any agent session, so the tmux server's argv holds no value.
tmux_mgr.ensure_server()
_adopt_existing()
# HZ-1055: an adopted farm never goes through /farm/start, so its agents are
# relaunched here; a tmux fault must not keep farmd's API down. HZ-1056:
# before the watchdog starts, so it never races a drain, and an agent on
# unchanged code is kept.
if state["status"] == "running":
    try:
        _launch_project_agents()
    except Exception as exc:
        print(f"farmd: WARNING project agent launch failed: {scrub(str(exc))}", flush=True)
_adopt_jobs()
_reconcile_claimed_runs()
# HZ-569: a check this farmd ran before a restart left its processes with no
# owner; they go now, not on the first tick.
_sweep_runs()
# HZ-1073: a test-only limit on a real host would shorten real waits and budgets.
_test_limits = farm_config.set_test_limits()
if _test_limits:
    print(f"farmd: WARNING test-only time limits set: {', '.join(_test_limits)} — hosts must not set these", flush=True)
threading.Thread(target=_watchdog, daemon=True).start()
threading.Thread(target=_ephemeral_dispatcher, daemon=True).start()
threading.Thread(target=_reconcile_loop, daemon=True).start()
threading.Thread(target=_test_runs_outbox_loop, daemon=True).start()
threading.Thread(target=_results_outbox_loop, daemon=True).start()
threading.Thread(target=_run_sweep_loop, daemon=True).start()
threading.Thread(target=_knowledge_loop, daemon=True).start()
# HZ-1021: feature detection in the background; boot never waits on a detect.
farm_features.start_background()
# HZ-604: in a thread, not inline — the boot tick may reap many worktrees.
if farm_config.CLEANUP_INTERVAL_S > 0:
    threading.Thread(target=_cleanup_loop, name="farmd-cleanup", daemon=True).start()

if __name__ == "__main__":
    asyncio.run(_serve())
