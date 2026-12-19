"""Per-repo git checkouts under ~/.horizon-farm/workspaces/.

Each repo gets one shared "hub" clone (the fetch target, kept on the default
branch — same directory and behavior as the old single shared checkout). Each
work item gets its own `git worktree` off that hub, at
`<hub>__items/<item-id>/` — every workspace-touching step (4/6/7/8/11/12)
reads and writes there, never the hub directly. That is the HZ-50 isolation
fix: two items in the same repo can no longer reset/clean/checkout over each
other's uncommitted work, because they no longer share a working tree.

Worktrees still share the hub's object database and refs, so any git command
that mutates that shared state (fetch, push, worktree add/remove/prune) is
serialized through hub_lock() — otherwise concurrent ref updates from
different item worktrees can race (`cannot lock ref ...`). Per-worktree state
(HEAD, index, working tree) needs no locking — that's the whole point of
`git worktree`.

HZ-1103: no hub's remote URL holds a credential. Every hub is cloned by
ensure_hub() from the bare https URL and authenticates through
HUB_CREDENTIAL_HELPER: the calling process's $GITHUB_TOKEN, else the farm's
token in hub_credential_path() (mode 0600, written from /farm/start's token).
"""

import contextlib
import fcntl
import json
import os
import shlex
import shutil
import subprocess
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .config import FARM_HOME, QUEUE_DIR, WORKSPACES_DIR
from .vcs import git as vcs_git
from .vcs.git import workspaces_git as _git
from .vcs.git import workspaces_git_bytes as _git_bytes

# Bounded pool of live item worktrees per repo. Without a bound, every item
# ever dispatched would keep its own node_modules-sized checkout on disk
# forever — on this host that risks filling the disk and taking down every
# other service (HZ-50 guardrail). Env-overridable like FARM_MAX_EPHEMERAL:
# the right number depends on disk headroom, not a constant.
WORKSPACE_ITEM_POOL_SIZE = int(os.environ.get("FARM_WORKSPACE_POOL_SIZE", "8"))


def hub_path(repo_full: str) -> Path:
    return WORKSPACES_DIR / repo_full.replace("/", "__")


def hub_ready(repo_full: str) -> bool:
    """HZ-1103: whether the hub is a finished clone. Clones land by rename
    (_clone_locked), so a clone in flight leaves no hub dir at all, and a
    bare `.git` that hub_lock() created (holding only its lock file) has no
    HEAD — neither counts."""
    return (hub_path(repo_full) / ".git" / "HEAD").is_file()


def _items_root(repo_full: str) -> Path:
    return WORKSPACES_DIR / f"{repo_full.replace('/', '__')}__items"


def workspace_path(repo_full: str, item_id: str) -> Path:
    """The item's isolated worktree path. Pure — no git calls, no creation;
    use ensure_item_worktree() to actually provision it."""
    return _items_root(repo_full) / item_id.lower()


@contextlib.contextmanager
def hub_lock(repo_full: str):
    """A real flock, not a Python threading.Lock: each step agent runs in
    its own tmux session / OS process, so only a filesystem lock actually
    serializes them."""
    hub = hub_path(repo_full)
    lock_path = hub / ".git" / "horizon-hub.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "w") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


class ItemBusy(RuntimeError):
    """item_lock() could not be taken within its wait — another writer
    (the conflict resolver, or an implement/review step) owns the item."""


def _item_lock_path(repo_full: str, item_id: str) -> Path:
    # Outside every worktree (so `git clean -fd` in one can never delete it)
    # and outside the __items root (so existing_item_ids() never mistakes it
    # for a worktree). Lowercased like workspace_path(): HZ-188 and hz-188
    # are the same worktree, so they must be the same lock.
    return WORKSPACES_DIR / ".item-locks" / f"{repo_full.replace('/', '__')}__{item_id.lower()}.lock"


@contextlib.contextmanager
def item_lock(repo_full: str, item_id: str, *, wait_s: float | None = None, on_wait=None):
    """HZ-188: the one-writer-per-worktree lock. Held by farmd's
    /conflicts/resolve for the whole resolver run and by step_agent around
    every implement/review step, so the resolver and a step can never reset,
    merge or push in the same item worktree at once.

    A real flock like hub_lock(): the kernel drops it when the holding
    process dies, so a crashed or killed run can never leave the item locked.
    flock is per open file description, so two threads in one process (two
    concurrent farmd requests) exclude each other too.

    wait_s=None blocks until free; wait_s=0 tries once; wait_s=N retries
    every second for N seconds. Raises ItemBusy when the wait runs out.
    on_wait, if given, is called once when the first try finds it held.

    Lock order: item_lock OUTSIDE, hub_lock inside — never take item_lock
    while holding hub_lock."""
    lock_path = _item_lock_path(repo_full, item_id)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "a") as fh:
        deadline = None if wait_s is None else time.monotonic() + wait_s
        waited = False
        while True:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if not waited and on_wait is not None:
                    on_wait()
                waited = True
                if deadline is not None and time.monotonic() >= deadline:
                    raise ItemBusy(f"{item_id} is busy: another run holds its workspace") from None
                time.sleep(1 if deadline is None else max(0.0, min(1.0, deadline - time.monotonic())))
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def item_lock_held(repo_full: str, item_id: str) -> bool:
    """True while some run holds item_lock() for this item.

    Read from /proc/locks rather than by trying the lock: a probe that briefly
    takes it would make a concurrent wait_s=0 acquire (farmd's
    /conflicts/resolve) fail with a spurious ItemBusy. The probe is only the
    fallback where /proc/locks can't be read."""
    lock_path = _item_lock_path(repo_full, item_id)
    try:
        st = lock_path.stat()
    except FileNotFoundError:
        return False
    try:
        proc_locks = Path("/proc/locks").read_text()
    except OSError:
        proc_locks = None
    if proc_locks is not None:
        # "1: FLOCK  ADVISORY  WRITE 1234 103:01:5678 0 EOF" — the last
        # field of the device column is the inode. Match on the inode
        # alone: the device prefix as printed by the kernel does not
        # always equal os.major()/os.minor() of the same file (observed
        # on this host: /proc/locks prints 00:1e for a file whose
        # st_dev decodes to 00:1f), so a full device-string match
        # reported a held lock as free.
        return any(
            len(fields) > 5
            and fields[1] == "FLOCK"
            and fields[5].rsplit(":", 1)[-1] == str(st.st_ino)
            for fields in (line.split() for line in proc_locks.splitlines())
        )
    with open(lock_path, "a") as fh:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        return False


SET_HEAD_TIMEOUT_S = 10
_ORIGIN_PREFIX = "refs/remotes/origin/"


def _origin_head(path: Path) -> str:
    head = _git(path, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD", check=False).stdout.strip()
    return head.removeprefix(_ORIGIN_PREFIX) if head.startswith(_ORIGIN_PREFIX) else ""


def default_branch(path: Path) -> str:
    """HZ-425: the repo's real default branch, for the hub or any item
    worktree (they share the hub's refs and config). Read from origin/HEAD;
    when that is unset, ask the remote once with `git remote set-head origin
    --auto`, which also records it in the hub's shared .git so later calls
    stay local. "main" only when the remote can't say either."""
    branch = _origin_head(path)
    if branch:
        return branch
    try:
        _git(path, "remote", "set-head", "origin", "--auto", check=False, timeout=SET_HEAD_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return "main"
    return _origin_head(path) or "main"


def ensure(repo_full: str, token: str | None) -> Path:
    """Farm start: clones a missing hub (ensure_hub), or resets an existing
    one to its remote default branch."""
    path = hub_path(repo_full)
    if not hub_ready(repo_full):
        return ensure_hub(repo_full, token=token)
    if token:
        write_hub_credential(token)
    # HZ-1103: before the fetch, so it already authenticates through the
    # helper. Outside hub_lock: _scrub_origin takes it, and flock is not
    # re-entrant across two opens in one process.
    _scrub_origin(repo_full)
    with hub_lock(repo_full):
        # Farm start = clean slate: fetch AND hard-sync the hub tree to
        # the remote default branch, discarding any leftovers from dead
        # agent runs. (Agents work in per-item worktrees, not the hub, so
        # this reset only ever touches the hub's own tree.)
        _git(path, "fetch", "--all", "--prune")
        default = default_branch(path)
        _git(path, "checkout", "-f", default)
        _git(path, "reset", "--hard", f"origin/{default}")
        _git(path, "clean", "-fd")
    return path


class HubCloneFailed(RuntimeError):
    """HZ-1103: ensure_hub() could not clone a hub. str() names the repo
    only — never git's output, which can echo a credential."""


def hub_credential_path() -> Path:
    """HZ-1103: the farm's GitHub token for its hubs, as `git credential`
    lines, mode 0600. Read at call time so a test's FARM_HOME applies."""
    return FARM_HOME / "hub-credential"


def hub_credential_helper() -> str:
    """HZ-1103: an internal hub's helper. Like TENANT_CREDENTIAL_HELPER it
    holds no value: it prints the calling process's $GITHUB_TOKEN, else the
    farm's token file. farmd and its step sessions carry no $GITHUB_TOKEN on
    this host, so the file is what their fetches and pushes use."""
    path = shlex.quote(str(hub_credential_path()))
    return (
        '!f() { test "$1" = get || exit 0; if test -n "$GITHUB_TOKEN"; then '
        "echo username=x-access-token; printf 'password=%s\\n' \"$GITHUB_TOKEN\"; "
        f"elif test -r {path}; then cat {path}; fi; }}; f"
    )


def write_hub_credential(token: str, username: str = "x-access-token") -> None:
    """Writes the farm's hub token, 0600 from creation, replaced atomically."""
    path = hub_credential_path()
    body = f"username={username}\npassword={token}\n"
    with contextlib.suppress(OSError):
        if path.read_text() == body:
            return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w") as fh:
            fh.write(body)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _hub_helpers(path: Path) -> list[str]:
    result = _git(path, "config", "--local", "--get-all", "credential.helper", check=False)
    return result.stdout.split("\n")[:-1]


def _set_helper(path: Path, helper: str) -> None:
    # An empty entry first drops any helper from ~/.gitconfig: the hub's
    # credential is the farm's, as it was when it sat in the URL.
    _git(path, "config", "--replace-all", "credential.helper", "")
    _git(path, "config", "--add", "credential.helper", helper)


def _scrub_origin(repo_full: str) -> None:
    """HZ-1103: an existing hub whose remote URL carries a credential (the
    old ensure() wrote `x-access-token:<token>@` there) gets the bare URL and
    the helper instead. A config edit only — never a fetch, reset, clean or
    delete. With no farm token file yet, the URL's own credential moves into
    it first, so the hub keeps authenticating. A hub with a bare URL is left
    as it is. Takes hub_lock: never call it while holding that lock."""
    path = hub_path(repo_full)
    if "@" not in _origin_url(path):
        return
    with hub_lock(repo_full):
        url = _origin_url(path)
        if "@" not in url:
            return
        parts = urlsplit(url)
        if parts.password and not hub_credential_path().exists():
            write_hub_credential(unquote(parts.password), unquote(parts.username or "x-access-token"))
        _git(path, "remote", "set-url", "origin", f"https://github.com/{repo_full}.git")
        if _hub_helpers(path) != ["", hub_credential_helper()]:
            _set_helper(path, hub_credential_helper())


def _origin_url(path: Path) -> str:
    return _git(path, "config", "--get", "remote.origin.url", check=False).stdout.strip()


def ensure_hub(repo_full: str, *, token: str | None = None) -> Path:
    """HZ-1103: an internal project repo's hub, cloned if missing — by sync,
    at enqueue, or by a step that needs it. Clone-only: an existing hub is
    never fetched, reset, cleaned or deleted (only _scrub_origin's config
    edit). Held under the repo's provision lock, so concurrent callers in any
    process run one clone and all return once it is done. The URL holds no
    credential; `token`, when given, becomes the farm's token file and the
    clone's $GITHUB_TOKEN, never argv or config. Raises HubCloneFailed."""
    if token:
        write_hub_credential(token)
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", **({"GITHUB_TOKEN": token} if token else {})}

    def failed(_exc: BaseException) -> Exception:
        return HubCloneFailed(f"could not provision a workspace for {repo_full} — clone failed")

    WORKSPACES_DIR.mkdir(parents=True, exist_ok=True)
    path = _clone_locked(repo_full, hub_path(repo_full), _provision_lock_path(repo_full), hub_credential_helper(), env, failed)
    _scrub_origin(repo_full)
    return path


# HZ-758: how a tenant hub authenticates. The text holds no value: git runs
# it on each fetch or push and it prints the calling session's own
# $GITHUB_TOKEN — the run user's, set from its project's token ref. With the
# variable unset or empty it prints nothing, and git (GIT_TERMINAL_PROMPT=0)
# fails. Always set after an empty entry, which drops any helper from the
# run user's ~/.gitconfig or /etc/gitconfig.
TENANT_CREDENTIAL_HELPER = (
    '!f() { test "$1" = get || exit 0; test -n "$GITHUB_TOKEN" || exit 0; '
    "echo username=x-access-token; printf 'password=%s\\n' \"$GITHUB_TOKEN\"; }; f"
)
TENANT_CLONE_TIMEOUT_S = 600


def _provision_lock_path(repo_full: str) -> Path:
    # Beside the hub, not in it: hub_lock() creates hub/.git, which would
    # leave the clone target non-empty.
    return WORKSPACES_DIR / f".{repo_full.replace('/', '__')}.provision.lock"


def _await_provision(repo_full: str) -> None:
    """Blocks while another caller holds the repo's provision lock (a clone
    in flight), then returns. Clones nothing."""
    lock_path = _provision_lock_path(repo_full)
    if not lock_path.exists():
        return
    with open(lock_path, "a") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def ensure_tenant_hub(repo_full: str) -> Path:
    """HZ-758: a tenant step's own hub, cloned by the run user into its own
    FARM_HOME. FARM_HOME and WORKSPACES_DIR are made mode 0700 every call.
    The clone URL holds no credential; the token reaches git only through
    TENANT_CREDENTIAL_HELPER, written to the hub's config so later fetches
    and pushes (step_agent's and the agent's own) use it too. Returns at
    once when the hub exists. On failure the partial hub is removed and a
    RuntimeError names the repo only — never git's output."""
    for directory in (FARM_HOME, WORKSPACES_DIR):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
    return _tenant_clone(repo_full, hub_path(repo_full), _provision_lock_path(repo_full), "hub")


# HZ-772: a tenant Task job's own clone, under the run user's FARM_HOME.
TENANT_TASK_CLONES_DIR = FARM_HOME / "task-clones"


def tenant_task_clone_path(repo_full: str) -> Path:
    return TENANT_TASK_CLONES_DIR / repo_full.replace("/", "__")


def ensure_tenant_task_clone(repo_full: str) -> Path:
    """HZ-772: a tenant Task job's own task clone, cloned by the run user into
    $FARM_HOME/task-clones/<owner>__<repo> the same way as ensure_tenant_hub
    — no credential in the URL. The Execute runner then fast-forwards it
    under clone_lock, as it does an internal target's taskDir. Returns at
    once when the clone exists; RuntimeError names the repo only."""
    for directory in (FARM_HOME, TENANT_TASK_CLONES_DIR):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
    path = tenant_task_clone_path(repo_full)
    return _tenant_clone(repo_full, path, path.with_name(f".{path.name}.provision.lock"), "task clone")


def _tenant_clone(repo_full: str, path: Path, lock_path: Path, what: str) -> Path:
    """Clones repo_full to `path` as the calling run user, holding `lock_path`,
    with TENANT_CREDENTIAL_HELPER as the only helper. On failure the partial
    clone is removed and a RuntimeError names the repo only."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}

    def failed(exc: BaseException) -> Exception:
        return RuntimeError(f"tenant {what} clone of {repo_full} failed ({type(exc).__name__})")

    return _clone_locked(repo_full, path, lock_path, TENANT_CREDENTIAL_HELPER, env, failed)


def _clone_locked(repo_full: str, path: Path, lock_path: Path, helper: str, env: dict, failed) -> Path:
    """Clones repo_full to `path` holding `lock_path`, with `helper` as the
    only credential helper, into a temp dir renamed into place once done —
    so a clone in flight never looks like a hub (hub_ready). Returns at once
    when `path` is already a finished clone; a leftover without HEAD (a
    hub_lock stub, a killed clone) is replaced. On failure the temp dir is
    removed and `failed(exc)` is raised, never git's output."""
    tmp = path.with_name(f".{path.name}.cloning")
    with open(lock_path, "a") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            if (path / ".git" / "HEAD").is_file():
                return path
            try:
                if tmp.exists():
                    shutil.rmtree(tmp)
                vcs_git.workspaces_tenant_clone(repo_full, tmp, helper=helper, timeout=TENANT_CLONE_TIMEOUT_S, env=env)
                _git(tmp, "config", "--replace-all", "credential.helper", "")
                _git(tmp, "config", "--add", "credential.helper", helper)
                if path.exists():
                    shutil.rmtree(path)
                os.rename(tmp, path)
            except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
                shutil.rmtree(tmp, ignore_errors=True)
                raise failed(exc) from None
            return path
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def _active_item_ids(strict: bool = False) -> set[str]:
    """Item ids with a claimed (in-flight) task file — read straight off the
    same directory farmd's dispatcher and /runs/{id}/log resolution use, so
    the eviction pool never reaps a worktree a live run is sitting in.
    strict=True (HZ-670's process sweep) raises on a task file it can't read
    or parse instead of skipping it, so the caller kills nothing."""
    active_dir = QUEUE_DIR / "runs" / "active"
    ids: set[str] = set()
    if not active_dir.exists():
        return ids
    for task_path in active_dir.glob("*.json"):
        try:
            task = json.loads(task_path.read_text())
            item_id = task.get("item", {}).get("id")
        except (json.JSONDecodeError, AttributeError):
            if strict:
                raise
            continue
        if strict and item_id is not None and not isinstance(item_id, str):
            raise ValueError(f"task file {task_path.name} has a non-string item id")
        if item_id:
            ids.add(item_id.lower())
    return ids


def _item_busy(repo_full: str, item_id: str, active: set[str] | None = None) -> str | None:
    """Why the item's worktrees must not be reaped now, or None when idle:
    "active_run" while a claimed task file names it, "item_lock" while some
    run holds its item_lock(). HZ-188: the conflict resolver runs with no task
    file, so the active-run set can't see it — its item_lock is what keeps its
    worktree from being reaped out from under it. `active` lets a caller
    checking many ids read the task files once."""
    if item_id.lower() in (_active_item_ids() if active is None else active):
        return "active_run"
    if item_lock_held(repo_full, item_id):
        return "item_lock"
    return None


def existing_item_ids(repo_full: str) -> list[str]:
    root = _items_root(repo_full)
    if not root.exists():
        return []
    return sorted(p.name for p in root.iterdir() if p.is_dir())


def _evict_lru_if_over_pool(repo_full: str, keep_item_id: str) -> None:
    """Runs before adding a brand-new worktree: if the repo's item pool is
    already at the bound, reap the least-recently-touched worktree that
    isn't part of a live run to make room. If every worktree in the pool is
    currently active, the pool is briefly over-bound rather than reaping
    live work — it settles back down as those runs finish."""
    root = _items_root(repo_full)
    ids = existing_item_ids(repo_full)
    if len(ids) < WORKSPACE_ITEM_POOL_SIZE:
        return
    active = _active_item_ids()
    candidates = [root / i for i in ids if i != keep_item_id.lower() and not _item_busy(repo_full, i, active)]
    if not candidates:
        return
    oldest = min(candidates, key=lambda p: p.stat().st_mtime)
    reap_item_worktree(repo_full, oldest.name)


def ensure_item_worktree(repo_full: str, item_id: str) -> Path:
    """Idempotent: the first dispatch for an item creates its worktree off
    the hub's default branch; later attempts (and step 12 re-visiting the
    same item) reuse it untouched — prepare_branch() does the per-attempt
    scrub, not this function."""
    hub = hub_path(repo_full)
    if not hub_ready(repo_full):
        # HZ-1103: a clone in flight finishes first; this never clones.
        _await_provision(repo_full)
        if not hub_ready(repo_full):
            raise RuntimeError(f"hub workspace not provisioned for {repo_full}")
    item_path = workspace_path(repo_full, item_id)

    with hub_lock(repo_full):
        _git(hub, "worktree", "prune")
        # HZ-452: exact (resolved) path match per `worktree <path>` line — a
        # substring test let `…/ls-110` count as `…/ls-11` already existing.
        porcelain = _git(hub, "worktree", "list", "--porcelain").stdout
        registered = any(
            Path(line[len("worktree "):]).resolve() == item_path.resolve()
            for line in porcelain.splitlines()
            if line.startswith("worktree ")
        )
    if registered:
        return item_path

    # Eviction takes its own hub_lock — must run outside ours (flock isn't
    # reentrant across separate fds/opens within the same process).
    _evict_lru_if_over_pool(repo_full, item_id)

    with hub_lock(repo_full):
        if item_path.exists():
            # A leftover directory that never registered as a worktree (e.g.
            # a killed run mid-`worktree add`, or pre-HZ-50 state) — git
            # worktree add refuses to reuse a non-empty, unregistered path.
            shutil.rmtree(item_path)
        _git(hub, "fetch", "origin", "--prune")
        default = default_branch(hub)
        item_path.parent.mkdir(parents=True, exist_ok=True)
        _git(hub, "worktree", "add", "--detach", str(item_path), f"origin/{default}")
    return item_path


def checkout_detached(repo_full: str, item_id: str, sha: str) -> None:
    """HZ-379: puts the item's worktree on `sha`, detached. A Task's worktree
    is reused untouched between steps (ensure_item_worktree), so without this
    a step that waited for spawned code would run on the old checkout.

    The caller holds item_lock(). hub_lock is taken here only around the
    fetch, inside it — the module's lock order — and never the other way."""
    item_path = workspace_path(repo_full, item_id)
    with hub_lock(repo_full):
        _git(hub_path(repo_full), "fetch", "origin", "--prune")
    _git(item_path, "checkout", "--detach", sha)


def reap_item_worktree(repo_full: str, item_id: str) -> None:
    """Removes one item's worktree — called by the bounded-pool eviction and
    available for external cleanup (an item closing out) — so per-repo disk
    stays bounded to live items, not every item ever dispatched."""
    hub = hub_path(repo_full)
    item_path = workspace_path(repo_full, item_id)
    with hub_lock(repo_full):
        _git(hub, "worktree", "remove", "--force", str(item_path), check=False)
        if item_path.exists():
            shutil.rmtree(item_path, ignore_errors=True)
        _git(hub, "worktree", "prune")


def reap_finished_item(repo_full: str, item_id: str) -> str:
    """HZ-604: removes a closed or abandoned item's worktree unless a run is
    using it. Returns "reaped", "absent", "active_run" or "item_lock".

    item_lock(wait_s=0) is held across the removal, so a run that starts
    between the busy check and the delete either finds the lock taken here
    and waits, or holds it already and this returns "item_lock"."""
    if not workspace_path(repo_full, item_id).exists():
        return "absent"
    busy = _item_busy(repo_full, item_id)
    if busy:
        return busy
    try:
        with item_lock(repo_full, item_id, wait_s=0):
            # Re-read under the lock: a dispatch may have claimed it meanwhile.
            if item_id.lower() in _active_item_ids():
                return "active_run"
            reap_item_worktree(repo_full, item_id)
    except ItemBusy:
        return "item_lock"
    return "reaped"


def repos_with_worktrees() -> dict[str, set[str]]:
    """HZ-604: every repo with a hub clone, mapped to the item ids that have
    a worktree under its <hub>__items/ or <hub>__premerge/. The repo list comes
    from the hub dirs themselves and each root is matched by its exact
    `<hub>__items` / `<hub>__premerge` name, so `acme/my` never claims
    `acme__my_repo__items`. Dot-entries (lock files) are not item ids."""
    found: dict[str, set[str]] = {}
    if not WORKSPACES_DIR.is_dir():
        return found
    for hub in sorted(WORKSPACES_DIR.iterdir()):
        owner, sep, repo = hub.name.partition("__")
        # GitHub owners can't contain "_", so the first "__" splits owner/repo.
        if not sep or hub.name.startswith(".") or not (hub / ".git").exists():
            continue
        ids: set[str] = set()
        for suffix in ("__items", "__premerge"):
            root = WORKSPACES_DIR / f"{hub.name}{suffix}"
            if root.is_dir():
                ids.update(p.name for p in root.iterdir() if p.is_dir() and not p.name.startswith("."))
        if ids:
            found[f"{owner}/{repo}"] = ids
    return found


def prune_worktrees(repo_full: str) -> None:
    """Drops stale worktree metadata left by a killed farmd (registered
    worktrees whose directory is gone) — run at boot, mirrors
    _adopt_existing()'s tmux-session recovery."""
    hub = hub_path(repo_full)
    if not (hub / ".git").exists():
        return
    with hub_lock(repo_full):
        _git(hub, "worktree", "prune")
