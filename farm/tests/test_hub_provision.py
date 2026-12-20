"""HZ-1103: a repo added to a project gets its hub without a farmd restart.

The server's project sync (POST /farm/hubs/sync) and any step that finds a
hub missing clone it through workspaces.ensure_hub: clone-only, under a
provision lock, into a temp dir renamed into place, with no credential in
the remote URL. "https://github.com/<repo>.git" is a local bare origin here,
through a GIT_CONFIG_GLOBAL `insteadOf`; the auth tests serve the origin over
HTTP behind Basic auth instead. No test sets $GITHUB_TOKEN unless it says so:
farmd and its step sessions run without it on the host."""

import base64
import json
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from farm import config, farmd, knowledge, plan_bundle, step_agent, workspaces
from farm.agent_runner import AgentError
from farm.tests.test_plan_kind import INVENTORY, plan_task, stub
from farm.tests.test_step_agent import NO_CHECKS, make_task

SCOPE = ["acme/api", "acme/web", "acme/data"]
NEW = "acme/data"
FARM_TOKEN = "ghs_farm-start-token-hz1103-0001"
OLD_URL_TOKEN = "ghs_old-url-token-hz1103-0002"
REPO_ROOT = Path(__file__).resolve().parents[2]
REAL_GIT = shutil.which("git")  # before any fixture puts a stub git on PATH
client = TestClient(farmd.app)
SECRET = {"x-farm-secret": farmd.SHARED_SECRET}
INTERNAL = {"id": 3, "name": "Fintekkers", "isolation": "internal"}


def _git(path, *args, env=None):
    return subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True, text=True, env=env).stdout


def wait_for(condition, timeout=60.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.05)
    return condition()


@pytest.fixture
def farm(tmp_path, monkeypatch):
    """A farm home of its own, a bare origin per repo with one commit
    (`src/<name>.py`), and a global gitconfig mapping each github URL to it."""
    for key, value in (("GIT_AUTHOR_NAME", "t"), ("GIT_AUTHOR_EMAIL", "t@t"), ("GIT_COMMITTER_NAME", "t"), ("GIT_COMMITTER_EMAIL", "t@t")):
        monkeypatch.setenv(key, value)
    for name in ("GITHUB_TOKEN", "GH_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"):
        monkeypatch.delenv(name, raising=False)
    farm_home = tmp_path / "farm-home"
    monkeypatch.setattr(workspaces, "FARM_HOME", farm_home)
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", farm_home / "workspaces")
    monkeypatch.setattr(plan_bundle, "BUNDLE_ROOT", tmp_path / "bundles")
    monkeypatch.setattr(farmd, "_PROVISIONING", set())
    monkeypatch.setitem(farmd._hub_auth, "token", None)
    origins = {}
    gitconfig = tmp_path / "gitconfig"
    lines = ["[user]\n\temail = farm@example.com\n\tname = Horizon Farm\n"]
    for repo in [*SCOPE, "acme/other"]:
        name = repo.split("/")[1]
        origin, seed = tmp_path / "origins" / f"{name}.git", tmp_path / "seed" / name
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", str(seed)], check=True)
        (seed / "src").mkdir()
        (seed / "src" / f"{name}.py").write_text(f"# {name} service\nSTORE = '{name}.db'\n")
        _git(seed, "add", "-A")
        _git(seed, "commit", "-qm", "seed")
        _git(seed, "push", "-q", str(origin), "main")
        origins[repo] = origin
        lines.append(f'[url "file://{origin}"]\n\tinsteadOf = https://github.com/{repo}.git\n')
    gitconfig.write_text("".join(lines))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(gitconfig))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    return {"home": farm_home, "origins": origins, "gitconfig": gitconfig}


def hub_by_hand(repo):
    """An existing hub, cloned the way the farm's older code left them."""
    hub = workspaces.hub_path(repo)
    hub.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([REAL_GIT, "clone", "-q", f"https://github.com/{repo}.git", str(hub)], check=True, capture_output=True)
    return hub


def origin_url(hub):
    return _git(hub, "config", "--get", "remote.origin.url").strip()


@pytest.fixture
def gated_git(tmp_path, monkeypatch):
    """A `git` whose clone logs itself, marks that it started, then waits for
    the gate file; fetches are logged too. The gate opens in the test."""
    bin_dir = tmp_path / "gated-bin"
    bin_dir.mkdir()
    real_git = shutil.which("git")
    log, started, gate = tmp_path / "git.log", tmp_path / "clone-started", tmp_path / "gate"
    script = bin_dir / "git"
    script.write_text(
        "#!/bin/sh\n"
        'case " $* " in\n'
        f'  *" clone "*) echo clone >> "{log}"; touch "{started}"; i=0\n'
        f'    while [ ! -e "{gate}" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done;;\n'
        f'  *" fetch "*) echo fetch >> "{log}";;\n'
        "esac\n"
        f'exec {real_git} "$@"\n'
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")

    class Gate:
        path = gate

        @staticmethod
        def calls(kind):
            return log.read_text().split().count(kind) if log.exists() else 0

        @staticmethod
        def wait_started():
            assert wait_for(started.exists), "the clone never started"

        @staticmethod
        def open():
            gate.touch()

    return Gate


@pytest.fixture
def failing_git(tmp_path, monkeypatch):
    """A `git` that, for clone only, leaves a partial target and prints the
    token and a credentialed URL to stderr before failing."""
    bin_dir = tmp_path / "failing-bin"
    bin_dir.mkdir()
    real_git = shutil.which("git")
    script = bin_dir / "git"
    script.write_text(
        "#!/bin/sh\n"
        'for a in "$@"; do last="$a"; done\n'
        'case " $* " in *" clone "*)\n'
        '  mkdir -p "$last/.git" && touch "$last/.git/partial"\n'
        f'  echo "fatal: could not read from https://x-access-token:$GITHUB_TOKEN@github.com/{NEW}.git" >&2\n'
        "  exit 128;;\n"
        "esac\n"
        f'exec {real_git} "$@"\n'
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    return bin_dir


def sync(*projects):
    return client.post("/farm/hubs/sync", json={"projects": list(projects)}, headers=SECRET)


def project(*repos, meta=INTERNAL):
    return {"project": meta, "repos": [{"repo": repo} for repo in repos]}


@pytest.fixture
def no_restart(monkeypatch):
    """farmd's state as it was, and a teardown that fails the test if run."""
    monkeypatch.setattr(farmd, "_teardown", lambda *a, **k: pytest.fail("a hub sync must never tear the farm down"))
    return json.dumps(farmd.state, sort_keys=True, default=str)


# ---- metric 1: the project sync provisions a new repo, no restart ----


def test_a_sync_clones_a_newly_added_repo_and_leaves_the_farm_running(farm, no_restart):
    hub_by_hand("acme/api")
    farmd._hub_auth["token"] = FARM_TOKEN
    res = sync(project("acme/api", NEW))
    assert res.status_code == 200, res.text
    assert res.json() == {"ok": True, "started": [NEW], "in_flight": [], "present": 1, "skipped_tenant": 0}
    assert wait_for(lambda: workspaces.hub_ready(NEW) and NEW not in farmd._PROVISIONING)
    assert (workspaces.hub_path(NEW) / "src" / "data.py").is_file()
    assert json.dumps(farmd.state, sort_keys=True, default=str) == no_restart


def test_a_lock_only_hub_dir_is_cloned_not_counted_present(farm):
    for repo in (NEW, "acme/web"):
        with workspaces.hub_lock(repo):
            pass
        assert (workspaces.hub_path(repo) / ".git" / "horizon-hub.lock").exists()
        assert not workspaces.hub_ready(repo)

    res = sync(project(NEW))
    assert res.json()["started"] == [NEW] and res.json()["present"] == 0
    assert wait_for(lambda: workspaces.hub_ready(NEW))

    assert workspaces.ensure_hub("acme/web") == workspaces.hub_path("acme/web")
    assert workspaces.hub_ready("acme/web")
    assert (workspaces.hub_path("acme/web") / "src" / "web.py").is_file()


# ---- metric 2: a step with a missing hub provisions it and goes on ----


def test_a_bundle_step_clones_a_missing_scope_hub_and_reads_it(farm, gated_git, monkeypatch, capsys):
    gated_git.open()
    for repo in SCOPE[:2]:
        hub_by_hand(repo)
    clones = gated_git.calls("clone")  # the two by-hand hubs
    calls = stub(monkeypatch, lambda cwd: {"summary": "took stock", "artifact_md": "## State", "inventory": inventory(cwd)})
    seen = {}
    monkeypatch.setattr(plan_bundle, "_make_read_only", lambda root, real=plan_bundle._make_read_only: (seen.update(read(root)), real(root))[1])

    result = step_agent.execute(plan_task(INVENTORY, scope=SCOPE))

    assert result["summary"].startswith("took stock")
    assert len(calls) == 1
    assert seen["acme__data"] == "STORE = 'data.db'"
    assert gated_git.calls("clone") == clones + 1
    assert workspaces.hub_ready(NEW)
    assert "has no workspace on this farm" not in capsys.readouterr().out


def read(root):
    return {folder.name: (folder / "src" / f"{folder.name.split('__')[1]}.py").read_text().splitlines()[1] for folder in root.iterdir() if "__" in folder.name}


def inventory(cwd):
    rows = []
    for repo in SCOPE:
        folder, name = repo.replace("/", "__"), repo.split("/")[1]
        line = (cwd / folder / "src" / f"{name}.py").read_text().splitlines()[1]
        rows.append({"repo": repo, "has": [line], "gaps": [], "evidence": [{"kind": "file", "ref": f"src/{name}.py:2", "note": line}]})
    return {"repos": rows, "key_facts": []}


def test_an_implement_step_clones_its_missing_hub_then_gets_a_worktree(farm):
    result = step_agent.execute(make_task(11, step_agent.IMPLEMENT_LABEL, repo=NEW, checks_waiver=NO_CHECKS))

    assert workspaces.hub_ready(NEW)
    assert workspaces.workspace_path(NEW, "T-1").is_dir()
    assert result["artifacts"]["branch"] == "horizon/t-1"
    shown = subprocess.run(
        ["git", "--git-dir", str(farm["origins"][NEW]), "show", "horizon/t-1:fake_implementation.txt"], capture_output=True, text=True, check=True
    ).stdout
    assert "fake implementation" in shown


# ---- metric 3: one clone, however many ask at once ----


def test_two_processes_asking_for_the_same_missing_hub_run_one_clone(farm, gated_git):
    env = {k: v for k, v in os.environ.items() if k != "FARM_HOME"}
    env["FARM_HOME"] = str(farm["home"])
    code = f"from farm import workspaces; print(workspaces.ensure_hub({NEW!r}))"

    def spawn():
        return subprocess.Popen([sys.executable, "-c", code], cwd=REPO_ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    first = spawn()
    gated_git.wait_started()
    second = spawn()
    gated_git.open()
    outs = [proc.communicate(timeout=120) for proc in (first, second)]
    assert [proc.returncode for proc in (first, second)] == [0, 0], outs
    assert [out.strip() for out, _ in outs] == [str(workspaces.hub_path(NEW))] * 2
    assert gated_git.calls("clone") == 1


def test_a_step_arriving_mid_clone_waits_for_it_and_never_reads_a_half_built_hub(farm, gated_git):
    errors, results = [], {}

    def run(name, fn):
        try:
            results[name] = fn()
        except Exception as exc:  # noqa: BLE001 — surfaced below
            errors.append((name, exc))

    scope = {"repos": [{"repo": NEW, "default_branch": "main"}], "out_of_scope": []}
    first = threading.Thread(target=run, args=("first", lambda: workspaces.ensure_hub(NEW)))
    first.start()
    gated_git.wait_started()
    assert not workspaces.hub_path(NEW).exists(), "a clone in flight leaves no hub dir"
    late = [
        threading.Thread(target=run, args=("bundle", lambda: plan_bundle.build("P-1103", scope, provision=workspaces.ensure_hub))),
        threading.Thread(target=run, args=("worktree", lambda: workspaces.ensure_item_worktree(NEW, "T-1103"))),
    ]
    for thread in late:
        thread.start()
    for thread in late:
        thread.join(timeout=1)
    assert all(thread.is_alive() for thread in late), "both wait while the clone runs"
    assert gated_git.calls("fetch") == 0 and results == {}

    gated_git.open()
    for thread in (first, *late):
        thread.join(timeout=120)
    assert errors == []
    assert gated_git.calls("clone") == 1
    assert (results["bundle"].root / "acme__data" / "src" / "data.py").is_file()
    assert results["worktree"] == workspaces.workspace_path(NEW, "T-1103") and results["worktree"].is_dir()
    plan_bundle.remove(results["bundle"])


def test_a_second_sync_while_the_clone_runs_reports_it_in_flight(farm, gated_git):
    assert sync(project(NEW)).json()["started"] == [NEW]
    gated_git.wait_started()
    again = sync(project(NEW)).json()
    assert again["started"] == [] and again["in_flight"] == [NEW] and again["present"] == 0
    gated_git.open()
    assert wait_for(lambda: workspaces.hub_ready(NEW) and NEW not in farmd._PROVISIONING)
    assert gated_git.calls("clone") == 1


# ---- metric 4: a failed clone fails the step, naming the repo ----

FAILED = f"could not provision a workspace for {NEW} — clone failed"


def test_a_failed_on_demand_clone_fails_the_step_with_the_repo_named(farm, failing_git, monkeypatch, capsys):
    monkeypatch.setenv("GITHUB_TOKEN", FARM_TOKEN)
    for repo in SCOPE[:2]:
        hub_by_hand(repo)
    stub(monkeypatch, lambda cwd: pytest.fail("no agent runs without its repos"))

    with pytest.raises(AgentError) as raised:
        step_agent.execute(plan_task(INVENTORY, scope=SCOPE))
    assert str(raised.value) == FAILED
    with pytest.raises(workspaces.HubCloneFailed) as worktree:
        step_agent.execute(make_task(11, step_agent.IMPLEMENT_LABEL, repo=NEW, checks_waiver=NO_CHECKS))
    assert str(worktree.value) == FAILED

    out = capsys.readouterr()
    for text in (str(raised.value), out.out, out.err):
        assert "restart the farm" not in text and "has no workspace on this farm" not in text
        assert FARM_TOKEN not in text and "fatal" not in text
    assert not workspaces.hub_path(NEW).exists()
    assert not list(workspaces.WORKSPACES_DIR.glob(".*.cloning")), "the partial clone is removed"


# ---- metric 5: no hub's remote URL holds a credential ----


def _via_ensure():
    workspaces.ensure(NEW, FARM_TOKEN)


def _via_clone_hub():
    farmd._hub_auth["token"] = FARM_TOKEN
    farmd._clone_hub(NEW)


def _via_sync():
    farmd._hub_auth["token"] = FARM_TOKEN
    assert sync(project(NEW)).json()["started"] == [NEW]
    assert wait_for(lambda: workspaces.hub_ready(NEW) and NEW not in farmd._PROVISIONING)


def _via_on_demand():
    workspaces.write_hub_credential(FARM_TOKEN)
    scope = {"repos": [{"repo": NEW, "default_branch": "main"}], "out_of_scope": []}
    plan_bundle.remove(plan_bundle.build("P-1103", scope, provision=step_agent._hub_provider({"project": INTERNAL})))


def _via_knowledge():
    farmd._hub_auth["token"] = FARM_TOKEN
    source = {"projectId": 3, "slug": "acme-data__spec-0123456789", "repo": NEW, "path": "spec.pdf", "lastSha": None, "status": None}
    knowledge.sync_once(lambda: [source], lambda *a: pytest.fail("nothing to report"), provision=farmd._provision_hub)
    assert wait_for(lambda: workspaces.hub_ready(NEW) and NEW not in farmd._PROVISIONING)


@pytest.mark.parametrize(
    "create", [_via_ensure, _via_clone_hub, _via_sync, _via_on_demand, _via_knowledge], ids=["ensure", "clone-hub", "sync-route", "on-demand", "knowledge"]
)
def test_every_path_that_creates_a_hub_leaves_a_bare_remote_url(farm, create, capsys):
    create()
    hub = workspaces.hub_path(NEW)
    assert origin_url(hub) == f"https://github.com/{NEW}.git"
    config_text = (hub / ".git" / "config").read_text()
    assert FARM_TOKEN not in config_text and "x-access-token:" not in config_text
    assert _git(hub, "config", "--local", "--get-all", "credential.helper").split("\n")[:-1] == ["", workspaces.hub_credential_helper()]
    credential = workspaces.hub_credential_path()
    assert stat.S_IMODE(credential.stat().st_mode) == 0o600
    assert f"password={FARM_TOKEN}" in credential.read_text().splitlines()
    out = capsys.readouterr()
    assert FARM_TOKEN not in out.out + out.err


def token_url_hub(repo, token=OLD_URL_TOKEN):
    hub = hub_by_hand(repo)
    _git(hub, "remote", "set-url", "origin", f"https://x-access-token:{token}@github.com/{repo}.git")
    return hub


def test_an_existing_token_url_hub_is_scrubbed_on_demand_with_its_tree_untouched(farm):
    hub = token_url_hub("acme/api")
    _git(hub, "commit", "-q", "--allow-empty", "-m", "local work")
    (hub / "untracked.txt").write_text("keep me")
    head, status = _git(hub, "rev-parse", "HEAD"), _git(hub, "status", "--porcelain")

    assert workspaces.ensure_hub("acme/api") == hub

    assert origin_url(hub) == "https://github.com/acme/api.git"
    assert OLD_URL_TOKEN not in (hub / ".git" / "config").read_text()
    assert f"password={OLD_URL_TOKEN}" in workspaces.hub_credential_path().read_text().splitlines(), "the URL's credential moved to the token file"
    assert _git(hub, "rev-parse", "HEAD") == head
    assert _git(hub, "status", "--porcelain") == status
    assert (hub / "untracked.txt").read_text() == "keep me"


def test_farm_start_on_a_token_url_hub_scrubs_it_without_deadlocking(farm):
    hub = token_url_hub("acme/api")
    done = []
    thread = threading.Thread(target=lambda: done.append(workspaces.ensure("acme/api", None)), daemon=True)
    thread.start()
    thread.join(timeout=60)
    assert not thread.is_alive(), "ensure() deadlocked on its own hub_lock"
    assert done == [hub]
    assert origin_url(hub) == "https://github.com/acme/api.git"


# ---- metric 5: a scrubbed hub still authenticates, for farmd and steps ----


class _AuthGit(BaseHTTPRequestHandler):
    """git's smart HTTP over `git http-backend`, refusing any request without
    Basic x-access-token:<FARM_TOKEN>."""

    root: Path
    refused: list

    def _serve(self):
        expected = "Basic " + base64.b64encode(f"x-access-token:{FARM_TOKEN}".encode()).decode()
        if self.headers.get("Authorization") != expected:
            self.refused.append(self.path)
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="stub"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path, _, query = self.path.partition("?")
        env = {
            "PATH": os.environ["PATH"], "GIT_PROJECT_ROOT": str(self.root), "GIT_HTTP_EXPORT_ALL": "1",
            "PATH_INFO": path, "QUERY_STRING": query, "REQUEST_METHOD": self.command, "REMOTE_USER": "x-access-token",
            "REMOTE_ADDR": "127.0.0.1", "CONTENT_TYPE": self.headers.get("Content-Type", ""), "CONTENT_LENGTH": str(len(body)),
            "HTTP_CONTENT_ENCODING": self.headers.get("Content-Encoding", ""), "GIT_PROTOCOL": self.headers.get("Git-Protocol", ""),
        }
        out = subprocess.run(["git", "http-backend"], input=body, env=env, capture_output=True, timeout=60).stdout
        sep = b"\r\n\r\n" if b"\r\n\r\n" in out else b"\n\n"
        head, _, payload = out.partition(sep)
        status, headers = 200, []
        for line in head.decode().splitlines():
            key, _, value = line.partition(":")
            if key.lower() == "status":
                status = int(value.split()[0])
            elif key:
                headers.append((key, value.strip()))
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_POST = _serve

    def log_message(self, *args):
        pass


@pytest.fixture
def auth_origin(farm, tmp_path):
    """acme/api served over HTTP, behind auth; the github URL maps to it."""
    handler = type("Handler", (_AuthGit,), {"root": tmp_path / "origins", "refused": []})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    subprocess.run(["git", "--git-dir", str(farm["origins"]["acme/api"]), "config", "http.receivepack", "true"], check=True)
    url = f"http://127.0.0.1:{server.server_address[1]}/api.git"
    hub = token_url_hub("acme/api", FARM_TOKEN)  # cloned over file:// before the remap
    text = farm["gitconfig"].read_text()
    file_map = f'[url "file://{farm["origins"]["acme/api"]}"]'
    assert file_map in text
    farm["gitconfig"].write_text(text.replace(file_map, f'[url "{url}"]'))
    yield hub, handler.refused
    server.shutdown()


def test_after_the_scrub_farmd_fetches_and_a_worktree_push_authenticate(auth_origin, farm):
    hub, refused = auth_origin
    advanced = farm["home"].parent / "advance"
    subprocess.run(["git", "clone", "-q", str(farm["origins"]["acme/api"]), str(advanced)], check=True)
    _git(advanced, "commit", "-q", "--allow-empty", "-m", "moved on")
    _git(advanced, "push", "-q", "origin", "main")
    tip = _git(advanced, "rev-parse", "HEAD").strip()

    # farmd's startup path: scrub, then `fetch --all` over the auth origin.
    workspaces.ensure("acme/api", FARM_TOKEN)
    assert origin_url(hub) == "https://github.com/acme/api.git"
    assert _git(hub, "rev-parse", "origin/main").strip() == tip
    # farmd's knowledge fetch.
    _git(advanced, "commit", "-q", "--allow-empty", "-m", "again")
    _git(advanced, "push", "-q", "origin", "main")
    assert knowledge.refresh_hub("acme/api") == "main"
    assert _git(hub, "rev-parse", "origin/main").strip() == _git(advanced, "rev-parse", "HEAD").strip()
    # A step session's push from its item worktree, no $GITHUB_TOKEN set.
    worktree = workspaces.ensure_item_worktree("acme/api", "T-7")
    _git(worktree, "commit", "-q", "--allow-empty", "-m", "item work")
    env = {k: v for k, v in os.environ.items() if k != "GITHUB_TOKEN"}
    _git(worktree, "push", "-q", "origin", "HEAD:refs/heads/horizon/t-7", env=env)
    assert _git(farm["origins"]["acme/api"], "rev-parse", "horizon/t-7").strip() == _git(worktree, "rev-parse", "HEAD").strip()
    assert refused, "the stub did demand auth"

    # Control: with no token file and no $GITHUB_TOKEN the stub refuses it.
    workspaces.hub_credential_path().unlink()
    failed = subprocess.run(["git", "-C", str(hub), "fetch", "origin"], capture_output=True, text=True, env={**env, "GIT_TERMINAL_PROMPT": "0"})
    assert failed.returncode != 0


# ---- guardrails ----


def test_a_sync_during_a_live_run_leaves_the_run_and_its_process_alone(farm, no_restart):
    active = config.QUEUE_DIR / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    task_file = active / "run-hz1103-live.json"
    task_file.write_text(json.dumps({"run_id": 1103, "item": {"id": "LS-225", "repo": "acme/api"}}))
    before = task_file.read_bytes()
    child = subprocess.Popen(["sleep", "120"])
    try:
        assert sync(project(NEW)).json()["started"] == [NEW]
        assert wait_for(lambda: workspaces.hub_ready(NEW) and NEW not in farmd._PROVISIONING)
        assert child.poll() is None, "the run's process is still alive"
        assert task_file.read_bytes() == before
        assert json.dumps(farmd.state, sort_keys=True, default=str) == no_restart
    finally:
        child.kill()
        child.wait(timeout=10)
        task_file.unlink(missing_ok=True)


def test_a_sync_of_a_tenant_project_clones_nothing(farm, monkeypatch):
    monkeypatch.setattr(farmd, "_provision_hub", lambda repo: pytest.fail(f"cloned tenant repo {repo}"))
    tenant = {"id": 9, "name": "Acme", "isolation": "tenant"}
    res = sync(project(NEW, "acme/other", meta=tenant))
    assert res.json() == {"ok": True, "started": [], "in_flight": [], "present": 0, "skipped_tenant": 1}
    assert not workspaces.hub_path(NEW).exists() and not workspaces.hub_path("acme/other").exists()


def test_a_hub_with_local_work_keeps_its_head_through_sync_and_on_demand(farm, gated_git):
    gated_git.open()
    hub = hub_by_hand("acme/api")
    _git(hub, "commit", "-q", "--allow-empty", "-m", "local work")
    head = _git(hub, "rev-parse", "HEAD")
    clones = gated_git.calls("clone")

    assert sync(project("acme/api")).json() == {"ok": True, "started": [], "in_flight": [], "present": 1, "skipped_tenant": 0}
    scope = {"repos": [{"repo": "acme/api", "default_branch": "main"}], "out_of_scope": []}
    plan_bundle.remove(plan_bundle.build("P-1103", scope, provision=workspaces.ensure_hub))
    assert workspaces.ensure_hub("acme/api") == hub

    assert _git(hub, "rev-parse", "HEAD") == head
    assert gated_git.calls("clone") == clones


def test_a_failed_farmd_clone_logs_the_repo_and_never_the_token(farm, failing_git, monkeypatch, capsys):
    monkeypatch.setenv("GITHUB_TOKEN", FARM_TOKEN)
    farmd._hub_auth["token"] = FARM_TOKEN
    farmd._clone_hub(NEW)
    out = capsys.readouterr().out
    assert f"workspace for {NEW} failed: {FAILED}" in out
    assert FARM_TOKEN not in out and "fatal" not in out
    assert FARM_TOKEN not in "".join(p.read_text() for p in workspaces.WORKSPACES_DIR.rglob("config") if p.is_file())
