"""HZ-1125: farmd's step-only tenant listener.

A tenant step runs as an hz-p<id> run user, and the host firewall
(infra/host/tenant-firewall.nft) refuses that user every loopback port but
FARM_TENANT_PORT. So farmd serves `tenant_app` there: the routes a step
calls (four, plus HZ-1119's two design-page routes), through the very
handlers `app` uses, and 404 on every other path.

In-process (TestClient): the routes reach their handlers; every other farmd
route, the docs and the OpenAPI document answer 404; every farmd path
step_agent.py and task_job.py call is a tenant route (the drift guard); and the port in
the .nft file is FARM_TENANT_PORT's default.

Against a real `python -m farm.farmd` (one per test, its own FARM_HOME, its
HORIZON_URL a dead port): a step_agent result posted with a tenant session's
env lands on the tenant port and is spooled; /steps/run and /steps/cancel
there are 404 and change nothing; SIGTERM closes both ports and exits 0; and a
tenant port that will not bind leaves farmd serving its own port, reporting
tenantListener false.

HZ-1124: every path on the tenant app needs a live tenant run's own token
(X-Horizon-Run-Token); without one it is 401 before any handler runs, and
the token is neither echoed nor logged. A delivered result ends the token."""

import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from domain.py import steps
from farm import config as farm_config
from farm import credentials, farmd, run_token

REPO_ROOT = Path(__file__).resolve().parents[2]
NFT_FILE = REPO_ROOT / "infra" / "host" / "tenant-firewall.nft"
FARM_STEP = steps.by_kind_label("change", "Architecture review")["index"]
CATCH_ALL = {"error": "not found"}
TENANT_ROUTES = {
    ("POST", "/internal/steps/result"),
    ("POST", "/internal/steps/checks"),
    ("POST", "/internal/rehearsal"),
    ("POST", "/jobs/{run_id}/progress"),
    # HZ-1119: a tenant design round reads the current page and posts the new one.
    ("GET", "/design-pages/{item_id}/{name}"),
    ("POST", "/internal/design-pages/{run_id}"),
}


LIVE_RUN = 11241
REFUSED = {"error": "run token required"}


@pytest.fixture
def auth():
    """X-Horizon-Run-Token headers of a live tenant run's token."""
    token = run_token.mint(LIVE_RUN, farmd._run_token_dir())
    try:
        yield {run_token.HEADER: token}
    finally:
        run_token.discard(LIVE_RUN, farmd._run_token_dir())


def _routes(fastapi_app) -> dict:
    """{(method, path): endpoint} for every non-catch-all route."""
    out = {}
    for route in fastapi_app.routes:
        if getattr(route, "path", "") == "/{path:path}":
            continue
        for method in getattr(route, "methods", None) or ():
            out[(method, route.path)] = route.endpoint
    return out


# ---- in-process: the route allowlist ----


def test_the_tenant_app_serves_exactly_the_step_routes_through_farmds_own_handlers():
    tenant = _routes(farmd.tenant_app)
    assert set(tenant) == TENANT_ROUTES
    main = _routes(farmd.app)
    for key, endpoint in tenant.items():
        assert main[key] is endpoint, f"{key} is not farmd's own handler"


def test_each_step_route_reaches_its_handler(auth):
    # HZ-1126: each call names the token's own run, as a step's does.
    client = TestClient(farmd.tenant_app, headers=auth)
    res = client.post("/internal/steps/checks", json={"run_id": LIVE_RUN})
    assert res.status_code == 200 and res.json() == {"ok": True}
    # Not a claimed run: farmd forwards it once, to the suite's dead server.
    res = client.post("/internal/steps/result", json={"run_id": LIVE_RUN})
    assert res.status_code == 502 and res.json() != CATCH_ALL
    res = client.post("/internal/rehearsal", json={"run_id": LIVE_RUN})
    assert res.status_code == 404 and res.json() != CATCH_ALL
    # The handler's own loopback check: TestClient is not a loopback caller.
    res = client.post(f"/jobs/{LIVE_RUN}/progress")
    assert res.status_code == 403 and res.json() != CATCH_ALL
    res = client.post("/internal/design-pages/1", json={"html": "<p>x</p>"})
    assert res.status_code == 403 and res.json() != CATCH_ALL
    res = client.get("/design-pages/HZ-1/index.html")
    assert res.status_code == 403 and res.json() != CATCH_ALL


@pytest.mark.parametrize(
    "method,path",
    [
        ("POST", "/steps/run"),
        ("POST", "/steps/cancel"),
        ("GET", "/jobs/1/progress"),
        ("POST", "/jobs/1/cancel"),
        ("GET", "/jobs/x/log"),
        ("GET", "/internal/snapshot"),
        ("POST", "/design-pages/x/y"),
        ("GET", "/internal/design-pages/1"),
        ("GET", "/farm/status"),
        ("POST", "/farm/start"),
        ("GET", "/"),
        ("GET", "/docs"),
        ("GET", "/redoc"),
        ("GET", "/openapi.json"),
        ("DELETE", "/internal/steps/result"),
    ],
)
def test_every_other_farmd_route_is_404_on_the_tenant_app(method, path, auth):
    res = TestClient(farmd.tenant_app, headers=auth).request(method, path)
    assert res.status_code == 404
    assert res.json() == CATCH_ALL


# ---- HZ-1124: every path needs a live run's own token ----


def _concrete(path: str) -> str:
    return path.replace("{run_id}", str(LIVE_RUN)).replace("{item_id}", "HZ-1").replace("{name}", "index.html")


SENTINEL = "not-a-run-token-sentinel-112401"


@pytest.mark.parametrize(
    "method,path",
    sorted((m, _concrete(p)) for m, p in TENANT_ROUTES) + [("POST", "/steps/run"), ("GET", "/openapi.json")],
)
@pytest.mark.parametrize("sent", ["none", "unknown", "ended"])
def test_every_tenant_path_without_a_live_runs_token_is_401(method, path, sent, capsys):
    loopback = TestClient(farmd.tenant_app, client=("127.0.0.1", 50000))
    if sent == "ended":
        token = run_token.mint(LIVE_RUN, farmd._run_token_dir())
        run_token.discard(LIVE_RUN, farmd._run_token_dir())
    else:
        token = None if sent == "none" else SENTINEL
    headers = {run_token.HEADER: token} if token else {}
    res = loopback.request(method, path, headers=headers, json={"run_id": LIVE_RUN} if method == "POST" else None)
    assert (res.status_code, res.json()) == (401, REFUSED)
    if token:
        out = capsys.readouterr()
        assert token not in res.text + str(res.headers) + out.out + out.err


# ---- HZ-1126: a run's token works only for that run's own run_id ----

OTHER_RUN = 11242
MISMATCH = {"error": farmd.RUN_TOKEN_MISMATCH}


@pytest.fixture
def forwards(monkeypatch):
    """Every way the four routes hand a call on, recorded instead of run."""
    calls = []
    monkeypatch.setattr(farmd, "_forward_result", lambda body: calls.append(("result", body)) or 200)
    monkeypatch.setattr(farmd, "_spool_result", lambda body: calls.append(("spool", body)))
    monkeypatch.setattr(farmd, "_notify_checks", lambda run_id, phase: calls.append(("checks", run_id)))
    monkeypatch.setattr(farmd, "_active_preflight_task", lambda run_id: calls.append(("rehearsal", run_id)))
    monkeypatch.setattr(farmd, "_job_task_for_run", lambda run_id: calls.append(("job", run_id)) or (None, None))
    monkeypatch.setattr(farmd, "_forward_progress", lambda *a: calls.append(("progress", a)))
    return calls


def _bound_call(client, route: str, run_id):
    """`route`'s call naming `run_id` (None: no run_id at all)."""
    if route == "progress":
        return client.post(f"/jobs/{run_id}/progress")
    body = {} if run_id is None else {"run_id": run_id}
    if route == "checks":
        body["phase"] = "start"
    return client.post({"result": "/internal/steps/result", "checks": "/internal/steps/checks", "rehearsal": "/internal/rehearsal"}[route], json=body)


BOUND_ROUTES = ["result", "checks", "rehearsal", "progress"]


# A progress path always names a run, so it has no "missing" case.
@pytest.mark.parametrize(
    "route,sent", [(r, "other") for r in BOUND_ROUTES] + [(r, "missing") for r in BOUND_ROUTES if r != "progress"]
)
def test_a_runs_token_for_another_or_no_run_id_is_401_and_nothing_is_forwarded(route, sent, auth, forwards):
    loopback = TestClient(farmd.tenant_app, client=("127.0.0.1", 50000), headers=auth)
    res = _bound_call(loopback, route, OTHER_RUN if sent == "other" else None)
    assert (res.status_code, res.json()) == (401, MISMATCH)
    assert forwards == []


@pytest.mark.parametrize("route", BOUND_ROUTES)
def test_a_runs_token_for_its_own_run_id_still_reaches_the_handler(route, auth, forwards):
    loopback = TestClient(farmd.tenant_app, client=("127.0.0.1", 50000), headers=auth)
    res = _bound_call(loopback, route, LIVE_RUN)
    assert res.status_code != 401, res.text
    assert forwards, "the handler ran"


@pytest.mark.parametrize("route", BOUND_ROUTES)
def test_the_main_listener_has_no_run_binding(route, forwards):
    res = _bound_call(TestClient(farmd.app, client=("127.0.0.1", 50000)), route, OTHER_RUN)
    assert res.status_code != 401, res.text
    assert forwards


def test_the_design_page_route_refuses_another_run_with_the_same_reason(auth):
    loopback = TestClient(farmd.tenant_app, client=("127.0.0.1", 50000), headers=auth)
    res = loopback.post(f"/internal/design-pages/{OTHER_RUN}", json={"html": "<p>x</p>"})
    assert (res.status_code, res.json()) == (401, MISMATCH)


def _called_farmd_paths() -> set[str]:
    """Every farmd path step_agent.py calls through FARMD, and task_job.py
    posts to 127.0.0.1:{port}, with each {placeholder} kept as written."""
    step_agent = (REPO_ROOT / "farm" / "step_agent.py").read_text()
    task_job = (REPO_ROOT / "farm" / "task_job.py").read_text()
    paths = set(re.findall(r"\{FARMD\}(/[^\"'?\s]*)", step_agent))
    paths |= set(re.findall(r"127\.0\.0\.1:\{port\}(/[^\"'?\s]*)", task_job))
    return paths


def _shape(path: str) -> str:
    return re.sub(r"\{[^}]*\}", "{}", path)


def test_every_farmd_path_a_step_calls_is_a_tenant_route():
    posted = _called_farmd_paths()
    # Not vacuous: the scan finds the calls known today.
    assert {"/internal/steps/result", "/internal/steps/checks", "/internal/rehearsal"} <= posted
    assert any(_shape(p) == "/jobs/{}/progress" for p in posted)
    served = {_shape(path) for _method, path in _routes(farmd.tenant_app)}
    missing = sorted(p for p in posted if _shape(p) not in served)
    assert missing == [], f"a step calls {missing}, which tenant steps get a 404 for: add it to farmd.tenant_app"


def test_the_firewall_opens_the_tenant_ports_default():
    text = NFT_FILE.read_text()
    accepted = re.findall(r"ip daddr 127\.0\.0\.1 tcp dport (\d+) accept", text)
    assert accepted == ["4101"]
    assert re.search(r'FARM_TENANT_PORT", "(\d+)"', (REPO_ROOT / "farm" / "config.py").read_text()).group(1) == "4101"


def test_the_suite_never_binds_the_live_tenant_port():
    assert os.environ["FARM_TENANT_PORT"] != "4101"
    assert farm_config.FARM_TENANT_PORT != 4101


# ---- a real farmd ----


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _connects(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            return True
    except OSError:
        return False


class Farmd:
    def __init__(self, tmp_path: Path, tenant_port: int):
        self.home = tmp_path / "farm-home"
        (self.home / "state").mkdir(parents=True)
        self.port = _free_port()
        self.tenant_port = tenant_port
        self.out = tmp_path / "farmd.out"
        env = {k: v for k, v in os.environ.items() if k not in ("FARM_HOME", "TMUX")}
        env.update(
            FARM_HOME=str(self.home),
            FARM_PORT=str(self.port),
            FARM_TENANT_PORT=str(tenant_port),
            HORIZON_URL=f"http://127.0.0.1:{_free_port()}",
            PYTHONPATH=str(REPO_ROOT),
            PYTHONUNBUFFERED="1",
        )
        with self.out.open("w") as out:
            self.proc = subprocess.Popen(
                [sys.executable, "-m", "farm.farmd"], cwd=str(REPO_ROOT), env=env, stdout=out, stderr=subprocess.STDOUT
            )

    def status(self) -> dict | None:
        try:
            res = httpx.get(f"http://127.0.0.1:{self.port}/farm/status", timeout=2)
        except httpx.HTTPError:
            return None
        return res.json() if res.status_code == 200 else None

    def wait_up(self, tenant_up: bool) -> dict:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise AssertionError(f"farmd exited at boot: {self.log()[-2000:]}")
            status = self.status()
            if status is not None and status.get("tenantListener") is tenant_up:
                return status
            time.sleep(0.2)
        raise AssertionError(f"farmd never came up with tenantListener {tenant_up}: {self.log()[-2000:]}")

    def log(self) -> str:
        return self.out.read_text()

    def terminate(self) -> int:
        self.proc.send_signal(signal.SIGTERM)
        return self.proc.wait(20)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(10)


@pytest.fixture
def boot(tmp_path):
    started = []

    def _boot(tenant_port=None) -> Farmd:
        f = Farmd(tmp_path, tenant_port or _free_port())
        started.append(f)
        return f

    yield _boot
    for f in started:
        f.close()


def _claim(f: Farmd, run_id: int) -> None:
    active = f.home / "queue" / "runs" / "active"
    active.mkdir(parents=True, exist_ok=True)
    task = {"run_id": run_id, "attempt": 1, "item": {"id": "HZ-1"}, "step": {"index": FARM_STEP, "label": "x"}}
    (active / f"{run_id}.json").write_text(json.dumps(task))


def _post_result(env: dict, run_id: int, token: str | None = None) -> subprocess.CompletedProcess:
    """step_agent's own post_result, in a process with `env` (one attempt)
    holding `token` as main() would: prints the FARMD url it used. The tenant
    env's HOME hides a user-site install, so httpx's own site dir rides on
    PYTHONPATH, as the farm venv would give it."""
    script = (
        "from farm import step_agent\n"
        "step_agent.RESULT_POST_ATTEMPTS = 1\n"
        f"step_agent._RUN_TOKEN = {token!r}\n"
        "print(step_agent.FARMD, flush=True)\n"
        f"step_agent.post_result({{'run_id': {run_id}, 'ok': True, 'summary': 'done'}})\n"
    )
    site = str(Path(httpx.__file__).resolve().parents[1])
    full = {**env, "PYTHONPATH": os.pathsep.join([str(REPO_ROOT), site]), "TMPDIR": os.environ["TMPDIR"]}
    home = Path(env["HOME"])
    home.mkdir(parents=True, exist_ok=True)
    return subprocess.run([sys.executable, "-c", script], cwd=str(REPO_ROOT), env=full, capture_output=True, text=True, timeout=60)


def _tenant_env(f: Farmd, tmp_path: Path) -> dict:
    """A tenant session's env, as farmd would build it with these ports."""
    source = {**os.environ, "FARM_PORT": str(f.port), "HZ1125_TOKEN": "tenant-token-hz1125"}
    project = {"id": 5, "isolation": "tenant", "githubTokenRef": "$HZ1125_TOKEN", "runUser": "hz-p5"}
    env = credentials.tenant_session_env(project, home=str(tmp_path / "hz-p5"), environ=source)
    # This process's FARM_TENANT_PORT is the suite's; the farmd under test has its own.
    assert env["FARM_PORT"] == str(farm_config.FARM_TENANT_PORT)
    env["FARM_PORT"] = str(f.tenant_port)
    return env


def test_a_tenant_steps_result_lands_on_the_tenant_port_and_steps_routes_do_nothing(boot, tmp_path, monkeypatch):
    tenant_port = _free_port()
    monkeypatch.setattr(farm_config, "FARM_TENANT_PORT", tenant_port)
    f = boot(tenant_port)
    f.wait_up(tenant_up=True)
    _claim(f, 812)

    source = {**os.environ, "FARM_PORT": str(f.port), "HZ1125_TOKEN": "tenant-token-hz1125"}
    project = {"id": 5, "isolation": "tenant", "githubTokenRef": "$HZ1125_TOKEN", "runUser": "hz-p5"}
    env = credentials.tenant_session_env(project, home=str(tmp_path / "hz-p5"), environ=source)
    assert env["FARM_PORT"] == str(tenant_port) != str(f.port)

    active = f.home / "queue" / "runs" / "active"
    # HZ-1124: without the run's token the post is refused and nothing spooled.
    assert _post_result(env, 812).returncode == 0
    spooled = f.home / "state" / "results-outbox" / "812.json"
    assert not spooled.exists()
    token = run_token.mint(812, active)
    done = _post_result(env, 812, token)
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip() == f"http://127.0.0.1:{tenant_port}"
    deadline = time.monotonic() + 10
    while not spooled.exists() and time.monotonic() < deadline:
        time.sleep(0.1)
    assert json.loads(spooled.read_text())["body"]["summary"] == "done"
    # The delivered result was the run's last call: its token is over.
    assert not (active / f"812{run_token.SUFFIX}").exists()
    base = f"http://127.0.0.1:{tenant_port}"
    assert httpx.post(f"{base}/internal/steps/checks", json={}, headers={run_token.HEADER: token}, timeout=5).status_code == 401

    live = {run_token.HEADER: run_token.mint(813, active)}
    runs = f.home / "queue" / "runs"
    before = sorted(str(p.relative_to(runs)) for p in runs.rglob("*"))
    task = {"run_id": 813, "attempt": 1, "item": {"id": "HZ-1"}, "step": {"index": FARM_STEP, "label": "x"}}
    for headers in ({}, live):
        status = 404 if headers else 401
        assert httpx.post(f"{base}/steps/run", json=task, headers=headers, timeout=5).status_code == status
        assert httpx.post(f"{base}/steps/cancel", json={"run_id": 812}, headers=headers, timeout=5).status_code == status
    assert sorted(str(p.relative_to(runs)) for p in runs.rglob("*")) == before
    assert token not in f.log() and live[run_token.HEADER] not in f.log()

    assert f.terminate() == 0
    assert not _connects(f.port) and not _connects(tenant_port)


def test_a_tenant_port_that_will_not_bind_leaves_farmd_on_its_own_port(boot, tmp_path):
    with socket.socket() as taken:
        # Bound, never listening: uvicorn cannot bind it, and a connect is refused.
        taken.bind(("127.0.0.1", 0))
        tenant_port = taken.getsockname()[1]
        f = boot(tenant_port)
        status = f.wait_up(tenant_up=False)
        assert status["status"] is not None
        deadline = time.monotonic() + 10
        while "tenant listener on" not in f.log() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert f"farmd: ERROR tenant listener on 127.0.0.1:{tenant_port} failed to start" in f.log()
        _claim(f, 914)

        # The env, not a fallback, picks the port: the tenant env's post fails,
        # an internal step's (FARM_PORT = farmd's own) is spooled.
        tenant = _tenant_env(f, tmp_path)
        assert _post_result(tenant, 914).returncode != 0
        internal = {**tenant, "FARM_PORT": str(f.port)}
        done = _post_result(internal, 914)
        assert done.returncode == 0, done.stderr[-2000:]
        spooled = f.home / "state" / "results-outbox" / "914.json"
        deadline = time.monotonic() + 10
        while not spooled.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert spooled.exists()

        assert f.terminate() == 0
        assert not _connects(f.port)
