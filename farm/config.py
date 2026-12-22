"""Farm configuration — all via environment, safe defaults for local dev."""

import json
import os
from pathlib import Path

FARM_PORT = int(os.environ.get("FARM_PORT", "4100"))
# HZ-1125: farmd's second loopback listener, serving only the routes a step
# posts to. A tenant session's FARM_PORT names it; the host firewall
# (infra/host/tenant-firewall.nft) lets hz-tenants reach this port and not 4100.
FARM_TENANT_PORT = int(os.environ.get("FARM_TENANT_PORT", "4101"))
HORIZON_URL = os.environ.get("HORIZON_URL", "http://localhost:3001")
# farmd's credential for /api/farm/* on the Node server. HZ-140: farmd is the
# only farm process that holds it — tmux_mgr.py refuses to forward it into any
# agent session, so a step agent can no longer read it out of its own env.
SHARED_SECRET = os.environ.get("FARM_SHARED_SECRET", "dev-secret")
# HZ-140: the ONLY credential that can approve a gate, and the only one the
# concierge holds. No dev default on purpose — unset means WhatsApp approvals
# refuse (the server answers 503), never silently succeed.
WA_APPROVAL_SECRET = os.environ.get("WA_APPROVAL_SECRET", "")
# HZ-1055: the web project agent's credential for its one write, a change-set
# proposal through farmd. farmd mints it at every boot (never in an env file)
# and tmux_mgr grants it to the farm-agent- session only.
FARM_AGENT_SECRET = os.environ.get("FARM_AGENT_SECRET", "")
# HO-875: the Task driver behind farmd's /api/farm/tasks routes (the sl
# backend's tracker). "stub" is the in-memory driver in task_driver.py;
# "tasks" is the Meta Tasks driver in task_driver_meta.py (HO-883), which runs
# the `meta` CLI under the host identity and holds no credential. Unset (the
# default) means the routes answer 503 task_driver_not_configured.
TASK_DRIVER = os.environ.get("TASK_DRIVER", "").strip().lower()


def farm_home() -> Path:
    """FARM_HOME read at CALL time, unlike the constant below.

    Everything else in this file is import-bound, which is fine for a
    long-lived process that is configured before it starts. The check-slot
    directory (farm/check_slots.py) is the exception: it is a shared path that
    tests must be able to redirect per-test with monkeypatch.setenv, and an
    import-bound value cannot be redirected after the first `farm.*` import.
    The constant is kept so existing callers are untouched; both read the same
    default, so they cannot drift.
    """
    return Path(os.environ.get("FARM_HOME", str(Path.home() / ".horizon-farm")))


FARM_HOME = farm_home()
QUEUE_DIR = FARM_HOME / "queue"
STATE_DIR = FARM_HOME / "state"
# HZ-569: one lease file per check or pre-merge run (farm/run_reaper.py).
RUNS_DIR = STATE_DIR / "runs"
LOGS_DIR = FARM_HOME / "logs"
WORKSPACES_DIR = FARM_HOME / "workspaces"

# Override with a fake binary in tests (farm/tests/fake_claude).
CLAUDE_BIN = os.environ.get("FARM_CLAUDE_BIN", "claude")
# HZ-5: "sdk" streams agent activity live via claude-agent-sdk; "subprocess"
# is the rollback lever restoring the silent `claude -p` path. Only affects
# the claude provider's own internals — unrelated to FARM_PROVIDER below.
FARM_RUNNER = os.environ.get("FARM_RUNNER", "sdk")
# HZ-192: no env var selects a model. Every farm call's model is declared in
# domain/personas.json's `models` block and resolved inside run_agent(). The
# one emergency lever, FARM_MODEL_OVERRIDE (HZ-398: any model id
# domain/providers.json declares, applied to EVERY call on the provider that
# declares it and to no other), is read at call time in farm/agent_runner.py,
# not here.

# HZ-188: how long an implement/review step waits for the item's workspace
# lock (farm/workspaces.py item_lock) while a conflict resolver still holds it
# — e.g. the server timed out a resolve and sent the item back while farmd
# was finishing. Kept short: the wait runs inside the step's own server-side
# execution timer (50 min for implement against a 45 min agent budget), so a
# long wait would just turn into a timeout. Past it the step fails with
# "workspace busy" and never touches the worktree.
ITEM_LOCK_WAIT_S = int(os.environ.get("FARM_ITEM_LOCK_WAIT_S", "300"))
STEP_TIMEOUT_S = int(os.environ.get("FARM_STEP_TIMEOUT_S", "900"))
MAX_TURNS = int(os.environ.get("FARM_MAX_TURNS", "8"))

# ---- HZ-144: farm capacity settings, and the two seams that scrub them ----
#
# Names only here. The VALUES are read at call time in farm/check_slots.py
# (slot_limit(), wait_ceiling_s()) and farm/farmd.py (MAX_EPHEMERAL), so there
# is exactly one reader per setting — a second import-bound copy in this file
# would be the one that drifts.
#
# Why they are scrubbed at all: the repo whose checks the farm runs is Horizon
# itself, and Horizon's own suite asserts these defaults
# (farm/tests/test_farmd.py). On 30 Sept 2026, FARM_MAX_EPHEMERAL=6 in
# /etc/horizon/farm.env was forwarded into every agent session and inherited by
# the pytest that ran inside it, so every implement run's checks failed on
# `assert farmd.MAX_EPHEMERAL == 4`. Operational tuning must not reach a test
# process. An explicit denylist, not "drop every FARM_*": blanket stripping
# would break unrelated things (FARM_HOME, FARM_CLAUDE_BIN) that the inner
# suite genuinely needs.

# Stripped at the tmux seam (farm/tmux_mgr.py). An agent has no use for the
# farm's own agent-concurrency cap.
AGENT_NEVER_NEEDS = frozenset({"FARM_MAX_EPHEMERAL", "FARM_EXPRESS_SLOTS", "FARM_PM_LANE_CAP"})

# Stripped one layer deeper, at the subprocess that runs the checked repo's
# tests (farm/checks.py). FARM_MAX_CONCURRENT_CHECKS deliberately is NOT in
# AGENT_NEVER_NEEDS: run_checks() executes *inside* the agent session and has
# to read the limit, so stripping it at tmux would silently disable the
# limiter. It is stripped here instead — past the reader, before the tests.
CHECK_SUBPROCESS_SCRUB = frozenset(
    {
        "FARM_MAX_EPHEMERAL",
        "FARM_EXPRESS_SLOTS",  # HZ-477: farmd's express slot count
        "FARM_PM_LANE_CAP",  # HZ-1049: farmd's PM-lane cap
        "FARM_MAX_CONCURRENT_CHECKS",
        # HZ-249: the dependency cache's settings, for the same reason — the
        # checked repo's own suite asserts their defaults.
        "FARM_DEP_CACHE",
        "FARM_DEP_CACHE_MAX_ENTRIES",
        "FARM_DEP_CACHE_MAX_GB",
        "FARM_DEP_CACHE_MIN_FREE_GB",
        # HZ-571: the memory gate's threshold, and its test-only meminfo seam.
        # Horizon's own suite asserts the default, and a host rollback to 0
        # must not reach it.
        "FARM_MIN_MEM_AVAILABLE_PCT",
        "FARM_MEMINFO_PATH",
        # HZ-750: checks.FAILED_TESTS_ENV. Only a targeted run's own child_env
        # sets it; a value inherited from an outer targeted run (Horizon's
        # suite calls run_checks) must never narrow an inner run.
        "HORIZON_FAILED_TESTS",
        # HZ-1023: the step agent reads it to pick its provider; the checked
        # repo's own suite asserts the unset default (claude).
        "HORIZON_DEFAULT_PROVIDER",
        # HZ-1062: the farm's model-call cap; the checked repo's own
        # suite asserts PROJECT_AGENT_CAP_DEFAULT.
        "FARM_PROJECT_AGENT_CAP",
    }
)

# HZ-1062: FARM_PROJECT_AGENT_CAP — the most model calls the farm runs at
# once, WhatsApp and Agent-screen turns together: the WhatsApp concierge and
# the web project agent share these slots (concierge_agent.model_slot). Read
# at call time in concierge_agent.agent_cap() only, so there is one reader;
# the default lives here. 3 on the 4 vCPU host: each call is a CLI subprocess
# of a few hundred MB beside 4 + 1 express + 1 PM step agents, on a host that
# has had OOM kills. The concierge's serial WhatsApp thread holds at most one
# slot, which leaves two for web lanes. Not in AGENT_NEVER_NEEDS: both agents
# run in tmux sessions and must read it.
PROJECT_AGENT_CAP_DEFAULT = 3


# ---- HZ-249: per-repo dependency cache (farm/dep_cache.py) ----
# Read at call time, like farm_home(): tests flip them per test, and the off
# switch must take effect on the next check run without a code change.
_GB = 1024**3


def _env_number(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


def dep_cache_enabled() -> bool:
    """FARM_DEP_CACHE=0 turns the cache off; off is exactly the pre-HZ-249 path."""
    return os.environ.get("FARM_DEP_CACHE", "1").strip().lower() not in ("0", "false", "no", "off")


def dep_cache_max_entries() -> int:
    return max(1, int(_env_number("FARM_DEP_CACHE_MAX_ENTRIES", 3)))


def dep_cache_max_bytes() -> int:
    return int(_env_number("FARM_DEP_CACHE_MAX_GB", 5) * _GB)


def dep_cache_min_free_bytes() -> int:
    return int(_env_number("FARM_DEP_CACHE_MIN_FREE_GB", 3) * _GB)

# HZ-101: how often farmd reconciles claimed runs against live tmux sessions
# (session gone -> report the run failed instead of waiting for the server's
# execution timer), and how long a just-claimed run is given before its
# missing session is treated as proof of death rather than "still launching".
RECONCILE_INTERVAL_S = int(os.environ.get("FARM_RECONCILE_INTERVAL_S", "60"))
RECONCILE_GRACE_S = int(os.environ.get("FARM_RECONCILE_GRACE_S", "90"))
# HZ-569: how often farmd sweeps capture workers, browsers and e2e servers
# whose run's owner is gone (farm/run_reaper.py sweep()).
RUN_SWEEP_INTERVAL_S = float(os.environ.get("FARM_RUN_SWEEP_INTERVAL_S", "5"))
# HZ-604: how often farmd reaps closed and abandoned items' worktrees and
# sweeps stale /tmp scratch folders (farmd._cleanup_loop; one tick at boot).
# 0 is the off switch: no loop starts, not even the boot tick.
CLEANUP_INTERVAL_S = float(os.environ.get("FARM_CLEANUP_INTERVAL_S", "3600"))


# HZ-1073: test-only time limits. Only farm tests set these, so they never wait
# through a production limit. Hosts never set them; unset, empty, not a number,
# or not above 0 keeps the production value, and farmd logs a warning at boot
# when any is set (set_test_limits).
def _test_limit(name: str, default: float) -> float:
    value = _env_number(name, default)
    return value if 0 < value < float("inf") else default


# farmd._watchdog's tick (revives the project agent, forwards finished jobs).
TEST_WATCHDOG_INTERVAL_S = _test_limit("FARM_TEST_WATCHDOG_INTERVAL_S", 15)
# farmd._ephemeral_dispatcher's tick (launches queued steps).
TEST_DISPATCH_INTERVAL_S = _test_limit("FARM_TEST_DISPATCH_INTERVAL_S", 3)
# Seconds per run-plan budget minute in farm/task_job.py.
TEST_JOB_BUDGET_UNIT_S = _test_limit("FARM_TEST_JOB_BUDGET_UNIT_S", 60)
# farmd._forward_result's pause between its two tries to reach the server.
TEST_FORWARD_RETRY_S = _test_limit("FARM_TEST_FORWARD_RETRY_S", 2)
TEST_LIMIT_NAMES = (
    "FARM_TEST_WATCHDOG_INTERVAL_S",
    "FARM_TEST_DISPATCH_INTERVAL_S",
    "FARM_TEST_JOB_BUDGET_UNIT_S",
    "FARM_TEST_FORWARD_RETRY_S",
)


def set_test_limits(environ=None) -> list[str]:
    """The HZ-1073 test-only limits set in this environment, for farmd's boot warning."""
    source = os.environ if environ is None else environ
    return [name for name in TEST_LIMIT_NAMES if source.get(name)]


# HZ-537: the knowledge library's cache — extracted PDF text and section
# indexes, one directory per doc slug. Outside every repo, so no document text
# can be committed, and rebuildable from the sources at any time. Read at call
# time like farm_home(), so tests can point it at a temp dir.
def knowledge_dir() -> Path:
    return Path(os.environ.get("FARM_KNOWLEDGE_DIR", str(Path.home() / ".horizon" / "knowledge")))


# How often farmd's knowledge job (farm/knowledge.py sync_once) asks the server
# for sources and re-extracts any whose git sha changed.
KNOWLEDGE_INTERVAL_S = int(os.environ.get("FARM_KNOWLEDGE_INTERVAL_S", "300"))

# HZ-194: how long a pause waits for the step agent to checkpoint its work
# before farmd kills the session anyway. The server sends its own value
# (HZ_PAUSE_CHECKPOINT_TIMEOUT_S in server/src/config.js) with each pause;
# this default applies only when a request carries none.
PAUSE_CHECKPOINT_TIMEOUT_S = int(os.environ.get("HZ_PAUSE_CHECKPOINT_TIMEOUT_S", "30"))

# HZ-130: how long a PM task file must stay unusable before the PM reports it
# to the server instead of retrying it. An unusable file is never deleted
# unreported, and never retried forever — this is the bound between those two.
# Measured from the file's mtime rather than an in-memory poll counter, so a
# PM restart (the watchdog revives it every 15s) cannot reset it to zero.
# Must stay well under the server's own FARM_QUEUE_TIMEOUT_MS (10 minutes,
# server/src/config.js) so the PM's specific report wins the race against a
# generic `never_picked_up`. Raise it to retry-effectively-forever without a
# deploy; the file is kept either way.
PM_MALFORMED_GRACE_S = int(os.environ.get("FARM_PM_MALFORMED_GRACE_S", "30"))

# ---- HZ-154: the scoped merge-conflict path ----
# Caps on what the narrow path will even attempt. Above either, the conflict
# escalates straight to the full implement cycle — a 30-file conflict is not a
# "small merge conflict" and pretending otherwise would put a whole
# re-implementation behind a scoped review that only reads the resolution.
CONFLICT_MAX_FILES = int(os.environ.get("FARM_CONFLICT_MAX_FILES", "5"))
# Counted as every line inside a conflict region, each side separately
# (farm/conflict_hunks.py's Hunk.size) — what a human actually reads.
CONFLICT_MAX_LINES = int(os.environ.get("FARM_CONFLICT_MAX_LINES", "60"))
# Both agent calls happen inside ONE synchronous /conflicts/resolve request,
# so these two plus the repo's own check suite must stay well under the
# server's FARM_CONFLICT_RESOLVE_TIMEOUT_MS (50 min, server/src/config.js):
# 10 + 8 + 10 = 28 min of budget against a 50 min ceiling.
CONFLICT_AGENT_TIMEOUT_S = int(os.environ.get("FARM_CONFLICT_AGENT_TIMEOUT_S", "600"))
CONFLICT_REVIEW_TIMEOUT_S = int(os.environ.get("FARM_CONFLICT_REVIEW_TIMEOUT_S", "480"))
# Rollback lever: 0 restores HZ-92's mechanical-only behaviour exactly, with
# no code change and nothing to unwind (there is no new table or row).
CONFLICT_SCOPED_ENABLED = os.environ.get("FARM_CONFLICT_SCOPED_ENABLED", "1").strip().lower() in ("1", "true", "yes")

# HZ-83: which provider farm/agent_runner.py's run_agent() dispatches to.
# "claude" is the default, keeping today's behaviour completely unchanged
# when nothing is configured. See docs/providers/muse-code.md for "muse".
FARM_PROVIDER = os.environ.get("FARM_PROVIDER", "claude")

# HZ-1023: whether default_provider() has logged an unknown
# HORIZON_DEFAULT_PROVIDER yet in this process. Only the log is once per
# process; the answer itself is never cached.
_unknown_default_logged = False


def default_provider():
    """HZ-1023: the provider a new step runs on when nobody chose one and no
    FARM_PROVIDER is set, as domain/py/providers.py's DefaultProvider
    (provider, reason, requested). Read at CALL time, like farm_home(): each
    step is its own step_agent process, so a changed env reaches only steps
    started after it, and a running step keeps the provider it started on.
    Muse's on/off comes from the feature registry (farm/features.py). An
    unknown value logs one line per process that names the variable, never
    its value."""
    global _unknown_default_logged
    # Lazy: farm.features imports farm modules that import this one.
    from domain.py import providers as domain_providers

    from . import features as farm_features

    resolved = domain_providers.resolve_default_provider(os.environ)
    if resolved.reason == domain_providers.REASON_APPLIED:
        # Only then is the registry asked (HZ-1022: the unset path never looks Muse up).
        resolved = domain_providers.resolve_default_provider(os.environ, farm_features.provider_states())
    if resolved.reason == domain_providers.REASON_UNKNOWN_VALUE and not _unknown_default_logged:
        _unknown_default_logged = True
        print(
            f"[config] {domain_providers.DEFAULT_PROVIDER_ENV} is not a known provider — running {resolved.provider}",
            flush=True,
        )
    return resolved


# The real binary resolves as a bare "muse" under the farm's PATH via the
# /usr/local/bin/muse symlink — see docs/providers/muse-code.md. Most tests
# mock farm/providers/muse.py's _stream (farm/tests/test_providers_muse.py);
# the streaming tests point this at farm/tests/fake_muse, which plays a
# scripted JSONL event stream (HZ-489).
FARM_MUSE_BIN = os.environ.get("FARM_MUSE_BIN", "muse")


# HZ-1047: where the Muse CLI writes its per-session logs, which hold each
# model call's token usage (docs/providers/muse-code.md, "session usage log").
# Read at call time like knowledge_dir(), so tests can point it at a temp dir.
# The farm only ever reads these logs.
def muse_sessions_dir() -> Path:
    override = os.environ.get("FARM_MUSE_SESSIONS_DIR")
    if override:
        return Path(override)
    data_home = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(data_home) / "muse" / "sessions"

# ---- Project agent (HZ-1053, HZ-1055) ----
# farmd launches and supervises the web project agent (the farm-agent-_shared
# session) on every farm with an active project, and the WhatsApp concierge
# (farm-concierge-_shared) only with FARM_WA_ENABLED. Test harnesses set
# FARM_AGENT_DISABLED=1, which keeps both from launching: the session names
# are not scoped by FARM_HOME, so a test farmd on the host tmux would
# otherwise replace the live ones.
FARM_AGENT_DISABLED = os.environ.get("FARM_AGENT_DISABLED", "0").strip().lower() in ("1", "true", "yes")
# HZ-1056: how long farmd waits, after a deploy changed the agent's code,
# for its in-flight turn to finish. Past it, farmd stops the agent, fails
# that turn and relaunches. 0 relaunches at once.
FARM_AGENT_DRAIN_LIMIT_S = max(0, int(os.environ.get("FARM_AGENT_DRAIN_LIMIT_S", "600")))
# HZ-1060: a project's web session rolls over to a fresh one once its tracked
# context size reaches this many tokens. Keep it below the model's context
# limit (200k on the Claude models); lower it on a host with a smaller model.
# Named _AT, not _TOKENS: it is a size, not a credential, and a *TOKEN* name
# would have to sit in tmux_mgr.NEVER_FORWARD (test_tmux_env.py).
FARM_AGENT_ROLLOVER_AT = int(os.environ.get("FARM_AGENT_ROLLOVER_AT", "150000"))
# The most text a rolled-over session is given from the turns before it.
FARM_AGENT_CARRYOVER_CHARS = 2000

# ---- WhatsApp concierge (HZ-7) ----
# Off by default: the concierge only launches with FARM_WA_ENABLED=1, and
# refuses to start on an empty sender allowlist. An empty allowlist means
# deny-all, never allow-all. HZ-1055: the Agent screen's turns do not need it —
# the web project agent runs either way.
FARM_WA_ENABLED = os.environ.get("FARM_WA_ENABLED", "0").strip().lower() in ("1", "true", "yes")
FARM_WA_TRANSPORT = os.environ.get("FARM_WA_TRANSPORT", "mcp_bridge")
FARM_WA_POLL_S = int(os.environ.get("FARM_WA_POLL_S", "5"))
FARM_WA_ALLOWED_JIDS = [j.strip() for j in os.environ.get("FARM_WA_ALLOWED_JIDS", "").split(",") if j.strip()]
# Group chats the concierge serves (comma-separated jids like
# 1203...@g.us). Group messages are only processed when the group is
# listed here AND the sender is allowlisted; the owner's own messages in
# a listed group count as commands too.
FARM_WA_GROUP_JIDS = [j.strip() for j in os.environ.get("FARM_WA_GROUP_JIDS", "").split(",") if j.strip()]
# mcp_bridge transport: the whatsapp-mcp bridge's REST endpoint and SQLite store.
WA_BRIDGE_URL = os.environ.get("WA_BRIDGE_URL", "http://localhost:8080")
WA_DB_PATH = os.environ.get("WA_DB_PATH", "")

# HZ-15: create work items and approve gates from WhatsApp.
# Where the web UI lives — texted back as a deep link (e.g. "HZ-7" ->
# f"{FARM_UI_URL}/hz-7"). Separate from the server's own UI_URL: this is the
# farm's Python process, a different env than the Node server.
FARM_UI_URL = os.environ.get("FARM_UI_URL", "http://localhost:5173").rstrip("/")
# jid -> display name (e.g. {"15551112222": "David"}), so every wizard/gate
# reply can say whose turn it is and never let one sender's answers or
# approvals bleed into another's.
FARM_WA_SENDER_NAMES = json.loads(os.environ.get("FARM_WA_SENDER_NAMES", "{}"))
# Stale conversation state expires instead of hijacking an unrelated later
# message from the same sender.
FARM_WA_WIZARD_TTL_S = int(os.environ.get("FARM_WA_WIZARD_TTL_S", "1800"))
FARM_WA_CHOICE_TTL_S = int(os.environ.get("FARM_WA_CHOICE_TTL_S", "600"))

# HZ-663: a tenant project's test-env file must live under
# TENANT_ENV_ROOT/<project id>/ — keyed by project, not run_user, so two
# projects sharing a run user still cannot read each other's file.
TENANT_ENV_ROOT = Path(os.environ.get("FARM_TENANT_ENV_ROOT", "/etc/horizon/tenants"))
# The one command the farm user may sudo to as a run user. Fixed, never read
# from the environment: infra/host/horizon-tenant.sudoers (HZ-697) names this
# path, run as any member of hz-tenants.
TENANT_ENTRY = "/usr/local/libexec/horizon/tenant-entry"
# HZ-772: a tenant job's state and log, in TENANT_JOBS_DIR/<project id>/ —
# owned by the run user, group the farm user's, mode 2750, so farmd reads them
# and no other tenant can. Fixed like TENANT_ENTRY: tenant-entry and
# infra/host/horizon-provision-run-user name the same path.
TENANT_JOBS_DIR = Path("/var/lib/horizon/tenant-jobs")
# HZ-930: the one pinned copy of Google's Modern Web Guidance plugin, loaded
# with --plugin-dir on a marked repo's Eng implement run only. `current` is a
# symlink to a versioned folder (infra/host/DEPLOY.md). Fixed like
# TENANT_ENTRY, never read from the environment or FARM_HOME, so a tenant run
# user resolves the same root-owned, world-readable path farmd does.
WEB_GUIDANCE_DIR = Path("/usr/local/share/horizon/plugins/modern-web-guidance/current")
# HZ-815: besides the run's checkout (and a container run's own /tmp), the
# only dirs a host Task run's declared `outputs` media may be copied from —
# `:`-separated. Never offered to a tenant or container run.
MEDIA_OUTPUT_ROOTS = tuple(
    os.path.expanduser(p) for p in os.environ.get("MEDIA_OUTPUT_ROOTS", "~/recordings").split(":") if p.strip()
)


def ensure_dirs() -> None:
    for d in (QUEUE_DIR / "pm", STATE_DIR, RUNS_DIR, LOGS_DIR, WORKSPACES_DIR):
        d.mkdir(parents=True, exist_ok=True)


def slugify(name: str) -> str:
    return "".join(c if c.isalnum() else "-" for c in name.lower()).strip("-")
