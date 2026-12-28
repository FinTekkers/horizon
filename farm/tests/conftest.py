"""Test env for the farm: fake claude binary, throwaway FARM_HOME, fake tmux.

farm.config reads the environment at import time, so these must be set
before any `farm.*` import in any test module — conftest runs first.

HZ-190: the suite is hermetic by force, not by default. A pytest run started
inside a farm agent session inherits production FARM_HOME, HORIZON_URL and
WhatsApp settings; with setdefault those survived, so importing farmd adopted
the real farmd-state.json, its watchdog thread respawned farm-pm-fintekkers /
farm-concierge-fintekkers on the host's tmux against the production server,
and the concierge tests wrote fixture state into the real STATE_DIR. Every
value below that could reach a real system is hard-assigned instead.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parent.parent

# Captured before anything below changes the env: how to reach the HOST's
# tmux server (the leak guard diffs it) and which real farm home to watch.
HOST_ENV = {k: os.environ[k] for k in ("PATH", "HOME", "TMUX", "TMUX_TMPDIR") if k in os.environ}
_INHERITED_FARM_HOME = os.environ.get("FARM_HOME")

# Port 9 is discard: nothing listens on it, so a stray request fails fast
# instead of reaching a real Horizon server.
STUB_HORIZON_URL = "http://127.0.0.1:9"
STUB_WA_BRIDGE_URL = "http://127.0.0.1:9"
STUB_SHARED_SECRET = "farm-shared-secret-for-tests"
# HZ-140: WA_APPROVAL_SECRET has no dev default in config.py on purpose (an
# unset value must refuse approvals, never quietly send an unauthenticated
# one), so the suite supplies its own. Tests for the unconfigured case
# monkeypatch it back to "".
STUB_WA_APPROVAL_SECRET = "wa-approval-secret-for-tests"
# HZ-238: the run, and every process it spawns, makes its temp dirs inside
# one sandbox of its own, so tmp_guard.py can tell this run's leftovers from a
# concurrent run's. pytest's tmp_path root stays under the real temp dir
# (PYTEST_DEBUG_TEMPROOT, read lazily), where pytest.ini's retention applies.
_REAL_TMP = tempfile.gettempdir()
os.environ.setdefault("PYTEST_DEBUG_TEMPROOT", _REAL_TMP)
RUN_TMP = tempfile.mkdtemp(prefix=f"horizon-run-{os.getpid()}-", dir=_REAL_TMP)
os.environ["TMPDIR"] = RUN_TMP
tempfile.tempdir = RUN_TMP
# Rootless Podman keeps its runtime dir in XDG_RUNTIME_DIR, else under
# $TMPDIR — now the sandbox, where every real-podman test (rehearsal, its
# egress proxy, the container runner) would leave podman-run-<uid> and
# containers-user-<uid>. A host with no login session (no /run/user/<uid>)
# gets the dir Podman uses outside the suite: podman-run-<uid> in the real
# temp dir, as test_container_runner.py's _RUNTIME_DIR does.
if not os.environ.get("XDG_RUNTIME_DIR"):
    _user_run = f"/run/user/{os.getuid()}"
    _podman_run = _user_run if os.path.isdir(_user_run) else os.path.join(_REAL_TMP, f"podman-run-{os.getuid()}")
    os.makedirs(_podman_run, mode=0o700, exist_ok=True)
    os.environ["XDG_RUNTIME_DIR"] = _podman_run
TEST_FARM_HOME = tempfile.mkdtemp(prefix="horizon-farm-test-")
# The host's instrumented CLIs (/usr/local/bin/git, sl, hg) cache their
# tracing control file as $TMPDIR/artillery_cli_control.<uid>.json unless this
# names another path. Pointed into TEST_FARM_HOME, removed at session end, so
# a host tool's cache is not reported as this run's leak.
os.environ["ARTILLERY_CONTROL_CACHE_PATH"] = os.path.join(TEST_FARM_HOME, "artillery_cli_control.json")
# HZ-716: tmux session names are shared across a whole tmux server, and the
# host's default server is where the live farm's sessions live. From here on
# every tmux this process or its children start — module and session fixtures
# included, before any per-test fixture runs — gets the suite's own server.
# HOST_ENV above still reaches the host's, for the leak guard's read-only diff.
def socket_dir(prefix: str, socket: str) -> str:
    """A fresh dir whose socket path ($dir/`socket`) fits the ~108-byte Unix
    socket limit. Made in this run's sandbox when it fits. Nested sandboxes
    (a check's own TMPDIR since HZ-1091, then this run's, then an xdist
    worker's or a child pytest's) can push it past the limit ("File name too
    long"), and then it goes straight under /tmp. The caller removes it."""
    path = tempfile.mkdtemp(prefix=prefix)
    if len(os.path.join(path, socket)) <= 100:
        return path
    os.rmdir(path)
    return tempfile.mkdtemp(prefix=prefix, dir="/tmp")


def _tmux_socket_dir(prefix: str) -> str:
    """A fresh TMUX_TMPDIR. _stop_private_tmux removes it."""
    return socket_dir(prefix, f"tmux-{os.getuid()}/default")


SUITE_TMUX_TMPDIR = _tmux_socket_dir("hz-tmux-suite-")
os.environ["TMUX_TMPDIR"] = SUITE_TMUX_TMPDIR
os.environ.pop("TMUX", None)

# The manual real-bridge run (test_e2e_whatsapp.py, FARM_WA_E2E=1) needs the
# vars its docstring tells the operator to set; every other run keeps none.
_E2E_KEEP = (
    {"FARM_WA_ALLOWED_JIDS", "WA_DB_PATH", "WA_BRIDGE_URL", "WA_APPROVAL_SECRET", "HORIZON_URL"}
    if os.environ.get("FARM_WA_E2E") == "1"
    else set()
)
for _name in list(os.environ):
    if _name.startswith(("WA_", "FARM_WA_")) and _name != "FARM_WA_E2E" and _name not in _E2E_KEEP:
        del os.environ[_name]
# Set after the WA_* sweep above, which would otherwise remove them again.
os.environ["FARM_HOME"] = TEST_FARM_HOME
os.environ["FARM_WA_ENABLED"] = "0"
# HZ-1053: farmd launches the project agent on any farm with a project. Its
# session name is not scoped by FARM_HOME, so no test farmd may launch it;
# in-process tests that exercise the launch turn it back on explicitly.
os.environ["FARM_AGENT_DISABLED"] = "1"
os.environ["FARM_SHARED_SECRET"] = STUB_SHARED_SECRET
# HZ-1125: a test farmd binds its tenant listener on FARM_TENANT_PORT. The
# default, 4101, is the live farmd's: a test farmd holding it across a live
# restart would take tenant steps' only farmd port. Hard-assigned, never 4101.
def _free_loopback_port() -> int:
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


os.environ["FARM_TENANT_PORT"] = str(_free_loopback_port())
# HZ-537: the knowledge cache defaults to ~/.horizon/knowledge, the real one.
os.environ["FARM_KNOWLEDGE_DIR"] = os.path.join(TEST_FARM_HOME, "knowledge")
# HZ-1047: Muse's session logs default to ~/.local/share/muse/sessions, the
# real ones; no test may read them.
os.environ["FARM_MUSE_SESSIONS_DIR"] = os.path.join(TEST_FARM_HOME, "muse-sessions")
# HZ-1126: tenant secrets default to /etc/horizon/tenant-secrets, the real
# ones; no test may read them.
os.environ["HORIZON_TENANT_SECRETS_ROOT"] = os.path.join(TEST_FARM_HOME, "tenant-secrets")
if "HORIZON_URL" not in _E2E_KEEP:
    os.environ["HORIZON_URL"] = STUB_HORIZON_URL
# config.py's own default (localhost:8080) is where the real whatsapp-mcp
# bridge listens on the farm host, so an unset value is not safe either.
if "WA_BRIDGE_URL" not in _E2E_KEEP:
    os.environ["WA_BRIDGE_URL"] = STUB_WA_BRIDGE_URL
if "WA_APPROVAL_SECRET" not in _E2E_KEEP or not os.environ.get("WA_APPROVAL_SECRET"):
    os.environ["WA_APPROVAL_SECRET"] = STUB_WA_APPROVAL_SECRET

# The manual e2e run overrides FARM_CLAUDE_BIN on purpose, so these two stay
# defaults rather than hard assignments.
os.environ.setdefault("FARM_CLAUDE_BIN", str(TESTS_DIR / "fake_claude"))
# fake_claude speaks only the `-p` envelope, not the SDK's stream protocol —
# tests that go through run_agent for real (concierge, step agent) must use
# the subprocess path. SDK-path tests opt in with FARM_RUNNER=sdk and mock
# claude_agent_sdk.query directly.
os.environ.setdefault("FARM_RUNNER", "subprocess")
# HZ-571: the memory gate is off for the suite, hard-assigned like FARM_HOME:
# on a loaded host every run_checks() test would otherwise wait on the real
# /proc/meminfo until the ceiling. test_memory_gate.py sets its own.
os.environ["FARM_MIN_MEM_AVAILABLE_PCT"] = "0"
os.environ.pop("FARM_MEMINFO_PATH", None)
# HZ-604: farmd's clean-up loop would sweep the real /tmp and ask the server
# about worktrees at import. Off for the suite; its tests call the tick itself.
os.environ["FARM_CLEANUP_INTERVAL_S"] = "0"
# HZ-416: a Task job runs in a container by default, so the job suites go
# through fake_podman (the confinement tests find a real podman themselves).
# FARM_* names reach a job's tmux session (tmux_mgr.agent_env); TMPDIR does
# not, so the fake's registry is named explicitly, inside this run's sandbox.
os.environ["FARM_PODMAN_BIN"] = str(TESTS_DIR / "fake_podman")
os.environ["FARM_FAKE_PODMAN_DIR"] = os.path.join(RUN_TMP, "fake-podman")
# The host may carry an API key; the HZ-5 subscription guardrail would (by
# design) refuse to import farmd with it set. Tests set it back explicitly
# where the guardrail itself is under test.
os.environ.pop("ANTHROPIC_API_KEY", None)
# HZ-192: the operator's emergency model override would change every model the
# suite asserts. Tests that exercise it set it themselves.
os.environ.pop("FARM_MODEL_OVERRIDE", None)
# HZ-1024: a host unit's provider off-list and chain-skip switch would reroute
# every model-unavailable fallback the suite asserts. Tests set them themselves.
os.environ.pop("HORIZON_PROVIDERS_OFF", None)
os.environ.pop("HORIZON_CHAIN_SKIP_UNAVAILABLE", None)
# HZ-1023: the owner's default-provider switch would move every unlocked and
# locked step the suite runs. Tests that exercise it set it themselves.
os.environ.pop("HORIZON_DEFAULT_PROVIDER", None)
# HZ-569: this suite runs inside a check, which tags it with the check's run
# id (farm/run_reaper.py). A test run_checks() that inherited that tag would
# be a nested run of the outer check, and a timeout in it would reap the
# outer check's processes. Tests that need a tag set their own.
os.environ.pop("HORIZON_RUN_ID", None)
# HO-898: run_checks() adds --junitxml to PYTEST_ADDOPTS for each attempt, so
# this suite, run as a check, inherits the outer report path. pytest has
# already read it by now. A child pytest or a test run_checks() that kept it
# would write over the outer report, or pass it through and lose its own rows.
os.environ.pop("PYTEST_ADDOPTS", None)
os.environ.pop("FARM_CHECK_PYTEST_JUNIT", None)
# HZ-951: this run streams its own lines to the outer report dir
# (report_stream.py). A child pytest or a test run_checks() that kept the
# variable would append its tests to the outer pytest.jsonl.
_REPORT_DIR = os.environ.pop("HORIZON_TEST_REPORT_DIR", None)

sys.path.insert(0, str(REPO_ROOT))

from farm import tmux_mgr  # noqa: E402 — must follow the env block above
from farm.tests import report_stream  # noqa: E402
from farm.tests.leak_guard import LeakGuard, host_farm_sessions, session_attributed_to_tests  # noqa: E402
from farm.tests.tmp_guard import TmpLeakGuard  # noqa: E402


class FakeTmux:
    """In-memory stand-in for tmux_mgr._tmux — the one place tmux_mgr shells out.

    Models exactly the subcommands tmux_mgr sends. Anything else raises, so a
    test that needs a tmux feature this doesn't model fails loudly and has to
    opt into real tmux with @pytest.mark.real_tmux rather than silently
    reaching the host.
    """

    def __init__(self) -> None:
        self.calls: list[tuple[str, ...]] = []
        self.sessions: set[str] = set()
        # session -> pane pids, for `list-panes`; a test registers real pids.
        self.pane_pids: dict[str, list[int]] = {}
        # farmd's watchdog/dispatcher/reconcile threads call in concurrently.
        self._lock = threading.Lock()

    def reset(self) -> None:
        with self._lock:
            self.calls.clear()
            self.sessions.clear()
            self.pane_pids.clear()

    @staticmethod
    def _flag(args: tuple[str, ...], flag: str) -> str:
        try:
            return args[args.index(flag) + 1]
        except (ValueError, IndexError):
            raise AssertionError(f"FakeTmux: {args[0]} without {flag}: {args!r}") from None

    def __call__(self, *args: str) -> subprocess.CompletedProcess:
        with self._lock:
            return self._run(args)

    def _run(self, args: tuple[str, ...]) -> subprocess.CompletedProcess:
        self.calls.append(args)
        cmd = args[0] if args else ""
        out = ""
        code = 0
        if cmd == "has-session":
            code = 0 if self._flag(args, "-t").removeprefix("=") in self.sessions else 1
        elif cmd == "new-session":
            self.sessions.add(self._flag(args, "-s"))
        elif cmd == "kill-session":
            self.sessions.discard(self._flag(args, "-t").removeprefix("="))
        elif cmd == "list-sessions":
            out = "".join(f"{name}\n" for name in sorted(self.sessions))
            code = 0 if self.sessions else 1  # real tmux: "no server running"
        elif cmd in ("pipe-pane", "start-server"):
            pass
        elif cmd == "list-panes":
            target = self._flag(args, "-t").removeprefix("=")
            code = 0 if target in self.sessions else 1
            out = "".join(f"{pid}\n" for pid in self.pane_pids.get(target, [])) if code == 0 else ""
        else:
            raise AssertionError(f"FakeTmux does not model `tmux {' '.join(args)}` — mark the test real_tmux")
        return subprocess.CompletedProcess(["tmux", *args], code, out, "")


# Installed at import, not in a fixture: test modules import farmd during
# collection, and that import already calls tmux_mgr.session_exists
# (_adopt_existing) and starts the watchdog/dispatcher threads, which look
# _tmux up through tmux_mgr's module globals for the rest of the run.
REAL_TMUX = tmux_mgr._tmux
FAKE_TMUX = FakeTmux()
tmux_mgr._tmux = FAKE_TMUX


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "real_tmux: run against real tmux on a private socket (never the host's server) instead of FakeTmux",
    )
    state_dirs = [Path(HOST_ENV.get("HOME", str(Path.home()))) / ".horizon-farm" / "state"]
    if _INHERITED_FARM_HOME and Path(_INHERITED_FARM_HOME) / "state" not in state_dirs:
        state_dirs.append(Path(_INHERITED_FARM_HOME) / "state")
    config.pluginmanager.register(
        LeakGuard(
            list_sessions=lambda: host_farm_sessions(HOST_ENV),
            is_attributed=lambda name: session_attributed_to_tests(
                name, HOST_ENV, TEST_FARM_HOME, STUB_HORIZON_URL
            ),
            state_dirs=state_dirs,
        ),
        "hz190-host-leak-guard",
    )
    config.pluginmanager.register(TmpLeakGuard(Path(_REAL_TMP), Path(RUN_TMP)), "hz238-tmp-leak-guard")
    report_stream.register(config, _REPORT_DIR)


@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish(session, exitstatus):
    """HZ-238: TEST_FARM_HOME is the suite's own dir — remove it before the
    tmp leak guard lists the sandbox it lives in."""
    shutil.rmtree(TEST_FARM_HOME, ignore_errors=True)
    _stop_private_tmux(SUITE_TMUX_TMPDIR)


def _stop_private_tmux(socket_dir: str) -> None:
    """HZ-714/716: stops the tmux server under `socket_dir`, if one started,
    and removes the dir. A farmd's ensure_server() sets exit-empty off, so a
    private server would outlive its last session. Always through its own
    socket path (`-S`), never through TMUX_TMPDIR lookup, so only that server
    can go — never the host's default one."""
    private_socket = Path(socket_dir) / f"tmux-{os.getuid()}" / "default"
    if private_socket.exists() and shutil.which("tmux"):
        subprocess.run(["tmux", "-S", str(private_socket), "kill-server"], capture_output=True, timeout=15)
    shutil.rmtree(socket_dir, ignore_errors=True)


def pytest_unconfigure(config):
    """HZ-238: removes the sandbox only when it is empty (never recursive).
    Anything still in it has been named by the tmp leak guard and stays."""
    try:
        os.rmdir(RUN_TMP)
    except OSError:
        pass


@pytest.fixture
def host_tmux_env():
    """The env that reaches the HOST's tmux server, captured before the
    overrides above — for asserting a test did not touch it."""
    return dict(HOST_ENV)


@pytest.fixture(autouse=True)
def fake_tmux(request, monkeypatch):
    """The FakeTmux every test runs against, emptied first.

    HZ-716: every test — not only real_tmux ones — runs against a throwaway
    tmux server (its own TMUX_TMPDIR, TMUX unset), so even a direct
    `subprocess.run(["tmux", ...])` in a test body, or a script it spawns,
    never touches the host's server. Afterwards that server is stopped and
    its dir removed (_stop_private_tmux).

    A test marked real_tmux gets the real _tmux instead of FakeTmux, and its
    sessions left on that private server are killed by exact name first; it
    never matches a pattern.
    """
    FAKE_TMUX.reset()
    # Short and in the run's sandbox: a tmux socket path
    # ($TMUX_TMPDIR/tmux-<uid>/default) must fit in ~108 bytes, which a pytest
    # tmp_path can exceed.
    socket_dir = _tmux_socket_dir("hz-tmux-")
    monkeypatch.setenv("TMUX_TMPDIR", socket_dir)
    monkeypatch.delenv("TMUX", raising=False)
    real = request.node.get_closest_marker("real_tmux") is not None
    if real:
        monkeypatch.setattr(tmux_mgr, "_tmux", REAL_TMUX)
    try:
        yield None if real else FAKE_TMUX
    finally:
        if real and shutil.which("tmux"):
            for name in REAL_TMUX("list-sessions", "-F", "#{session_name}").stdout.splitlines():
                REAL_TMUX("kill-session", "-t", f"={name}")
        _stop_private_tmux(socket_dir)


@pytest.fixture(autouse=True)
def no_live_farm(monkeypatch):
    """HZ-716: run_checks() notes the host's live farmd before and after
    (farm/live_farm.py). The suite calls run_checks() many times; none of
    those may read the real farmd, so there is none here. Tests of that check
    patch main_pid themselves."""
    from farm import live_farm

    monkeypatch.setattr(live_farm, "main_pid", lambda: None)


@pytest.fixture(autouse=True)
def pause_state(monkeypatch):
    """HZ-194: step_agent.main() installs a SIGTERM handler and keeps pause
    state in farm.pause's module globals. A test that runs main() in-process
    must leave neither behind on the pytest process itself, so every test
    starts on fresh state and the handler is restored afterwards. Returns the
    state dict (outcome_path is None: pause.report() is then a no-op)."""
    import signal

    from farm import pause

    state = {"phase": "idle", "pending": False, "outcome_path": None}
    monkeypatch.setattr(pause, "_state", state)
    saved = signal.getsignal(signal.SIGTERM)
    try:
        yield state
    finally:
        signal.signal(signal.SIGTERM, saved)


MUSE_SMOKE_TEST_PERSONA_AGENT = "eng"

# HZ-1022: muse._resolves as shipped, kept before the autouse patch below
# first replaces it (monkeypatch restores it after every test).
_REAL_MUSE: dict = {}


@pytest.fixture(autouse=True)
def _muse_binary_present(monkeypatch):
    """HZ-1022: run_agent() refuses Muse when FARM_MUSE_BIN does not resolve.
    Many tests fake Muse's subprocess under that name on a host with no Muse
    on PATH, so every test sees it resolve unless it asks for muse_missing
    (or muse_real_lookup). Lazy import, as above."""
    from farm.providers import muse

    _REAL_MUSE.setdefault("resolves", muse._resolves)
    monkeypatch.setattr(muse, "_resolves", lambda: True)


@pytest.fixture
def muse_real_lookup(monkeypatch):
    """HZ-1022: the real FARM_MUSE_BIN lookup, undoing the autouse patch."""
    from farm.providers import muse

    monkeypatch.setattr(muse, "_resolves", _REAL_MUSE["resolves"])


@pytest.fixture
def muse_missing(muse_real_lookup, tmp_path, monkeypatch):
    """HZ-1022: FARM_MUSE_BIN names a binary that does not exist, with the
    real lookup. Returns that path, so a test can assert it never shows."""
    from farm.providers import muse

    missing = tmp_path / "no-such-dir" / "muse-not-installed"
    monkeypatch.setattr(muse, "FARM_MUSE_BIN", str(missing))
    return str(missing)


@pytest.fixture(autouse=True)
def repair_counter(tmp_path, monkeypatch):
    """Repoints agent_runner's repair counter into tmp_path for EVERY test.

    HZ-157: parse_agent_reply() ticks a real file on disk, and the default is
    $FARM_HOME/state/parser-repairs.json. Only repointing it in the tests that
    assert on counts leaves every other test that happens to repair a reply
    ticking the shared counter — so the totals the checked-in script prints on a
    dev box mix in test traffic, and a count assertion reads another test's
    leftovers. Autouse, because the tests that need it are not the ones that
    cause the problem.

    farm.agent_runner is imported lazily: farm.config reads the environment at
    import time, so nothing under farm/ may be imported until the block above
    has run.
    """
    from farm import agent_runner

    path = tmp_path / "repair-counter" / "parser-repairs.json"
    monkeypatch.setattr(agent_runner, "REPAIR_COUNTS_PATH", path)
    return path


@pytest.fixture(autouse=True)
def handoff_dir(tmp_path, monkeypatch):
    """Repoints farm.handoff's note directory into tmp_path for EVERY test.

    HZ-158: build_prompt() reads a handoff note and an exhausted step writes
    one, both under $FARM_HOME/state/handoff by default — so a note one test
    left would surface in another test's prompt. Lazy import, as above."""
    from farm import handoff

    path = tmp_path / "handoff-notes"
    monkeypatch.setattr(handoff, "HANDOFF_DIR", path)
    return path


@pytest.fixture(autouse=True)
def checks_notify(monkeypatch):
    """HZ-458: the implement step tells farmd when its checks start and end.
    FARMD is the host's real farmd port, test tasks carry real-looking run
    ids, and many tests stub httpx.post to capture the one result post — so
    every test records the (run_id, phase) calls here instead. Returns that
    list. Lazy import, as above."""
    from farm import step_agent

    calls: list[tuple] = []
    monkeypatch.setattr(step_agent, "_notify_checks", lambda run_id, phase: calls.append((run_id, phase)))
    return calls


@pytest.fixture
def muse_smoke_test_persona(monkeypatch):
    """Registers a test-only persona mapped to the Muse provider.

    HZ-121: PERSONA_PROVIDERS ships empty — no shipped persona forces a
    non-default provider. The override mechanism (HZ-102) still needs proof
    it works, so tests that need a persona mapped to a non-default provider
    opt into this fixture instead of relying on a shipped fake persona.
    Not autouse: registration is deliberate per test.

    HZ-125: personas are agent-scoped, so the fixture registers into one
    bucket (eng, the only agent whose personas the override-eligible steps
    could ever have carried) and maps the namespaced key. Returns the bare
    persona id; MUSE_SMOKE_TEST_PERSONA_AGENT above names its bucket, so a
    test builds the item's persona map as
    {MUSE_SMOKE_TEST_PERSONA_AGENT: muse_smoke_test_persona}.
    """
    from farm import personas

    monkeypatch.setitem(
        personas.PERSONAS[MUSE_SMOKE_TEST_PERSONA_AGENT],
        "muse_smoke_test",
        str(TESTS_DIR / "fixtures" / "muse_smoke_test_persona.md"),
    )
    monkeypatch.setitem(personas.PERSONA_PROVIDERS, f"{MUSE_SMOKE_TEST_PERSONA_AGENT}.muse_smoke_test", "muse")
    return "muse_smoke_test"


@pytest.fixture
def muse_smoke_test_personas(muse_smoke_test_persona):
    """The item `personas` map carrying the Muse-routed fixture persona — what
    a task payload actually holds since HZ-125."""
    return {MUSE_SMOKE_TEST_PERSONA_AGENT: muse_smoke_test_persona}


class RecordingProviders:
    """HZ-192: stands in for BOTH real providers inside agent_runner, so the
    real run_agent() runs — provider selection, the provider lock and the
    model resolution — and only provider.run() is faked. Each call records
    which provider got it and every keyword it was handed, model included.

    `replies` are handed out in order; the last one repeats once exhausted.
    """

    def __init__(self, replies):
        self.replies = list(replies)
        self.calls: list[dict] = []

    def _provider(self, name):
        import types

        def run(prompt, **kwargs):
            self.calls.append({"provider": name, "prompt": prompt, **kwargs})
            reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
            return {"result": reply, "session_id": "recorded-session"}

        return types.SimpleNamespace(SUPPORTS_RESUME=True, assert_subscription_auth=lambda: None, run=run)

    def models(self):
        return [call["model"] for call in self.calls]


@pytest.fixture
def recording_providers(monkeypatch):
    """Installs RecordingProviders for "claude" and "muse". Call the returned
    function with the replies to hand out; it returns the recorder."""
    from farm import agent_runner

    def install(*replies):
        recorder = RecordingProviders(replies or ('{"summary": "ok"}',))
        for name in ("claude", "muse"):
            monkeypatch.setitem(agent_runner._PROVIDERS, name, recorder._provider(name))
        return recorder

    return install


@pytest.fixture
def run_pm_step(tmp_path, monkeypatch):
    """HZ-371: runs one PM step the way farmd launches it — step_agent.main()
    on a task file — with run_agent and the result post faked. Call it with
    the task and the fake run_agent; it returns the posted result, or None
    when nothing was posted (a paused step)."""
    from farm import step_agent

    def run(task: dict, fake_run_agent) -> dict | None:
        posted: list[dict] = []
        monkeypatch.setattr(step_agent, "run_agent", fake_run_agent)
        monkeypatch.setattr(step_agent, "post_result", posted.append)
        task_file = tmp_path / f"pm-task-{task.get('run_id')}.json"
        task_file.write_text(json.dumps(task))
        monkeypatch.setattr(sys, "argv", ["step_agent", "--task", str(task_file)])
        step_agent.main()
        assert len(posted) <= 1
        return posted[0] if posted else None

    return run
