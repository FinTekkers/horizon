"""HZ-1126: a tenant project's own secrets reach that project's runs only.

The server writes each secret to HORIZON_TENANT_SECRETS_ROOT/<id>/<NAME>
(0600, the farm user's); credentials.tenant_session_env merges them into the
tenant session env before every farm-set name, so a farm-set value always
wins. Here: the env per project, the real spool -> tenant-entry -> child
delivery, an internal launch's env, the spool's cleanup, the reserved names
(and their one declaration, domain/tenantSecrets.json), and the scrub of a
secret out of the prompt, the item log, a result and a smoke line."""

import importlib.machinery
import importlib.util
import io
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

from domain.py import steps
from farm import checks, credentials, farmd, step_agent, tenant_launch
from farm.config import QUEUE_DIR

REPO_ROOT = Path(__file__).resolve().parents[2]
NAME = "FINTEKKERS_API_KEY"
SENTINEL = "fk-sentinel-value-hz1126-farm-5d1e"
PLAIN = "CUSTOMER_ID"
PLAIN_VALUE = "cust-sentinel-hz1126-0042"
TOKEN = "tenant-own-token-hz1126-0001"
IMPLEMENT = steps.by_kind_label("change", "Specialist agent implements")["index"]


@pytest.fixture
def secrets_root(tmp_path, monkeypatch):
    root = tmp_path / "tenant-secrets"
    root.mkdir(mode=0o700)
    monkeypatch.setenv("HORIZON_TENANT_SECRETS_ROOT", str(root))
    return root


def put_secret(root: Path, project_id: int, name: str, value: str, mode: int = 0o600) -> Path:
    directory = root / str(project_id)
    directory.mkdir(mode=0o700, exist_ok=True)
    path = directory / name
    path.write_text(value)
    os.chmod(path, mode)
    return path


def project(project_id: int) -> dict:
    return {"id": project_id, "name": f"P{project_id}", "isolation": "tenant", "githubTokenRef": "$HZ1126_TOKEN", "runUser": f"hz-p{project_id}"}


def session_env(project_id: int, home: str = "/home/x") -> dict:
    return credentials.tenant_session_env(project(project_id), home=home, environ={**os.environ, "HZ1126_TOKEN": TOKEN})


# ---- metric 1: project 5's env has its secret, project 4's does not ----


def test_project_5s_env_has_its_secret_and_project_4s_does_not(secrets_root):
    put_secret(secrets_root, 5, NAME, SENTINEL)
    five = session_env(5)
    assert five[NAME] == SENTINEL
    assert five[credentials.TENANT_SECRET_NAMES_VAR] == NAME
    four = session_env(4)
    assert NAME not in four and SENTINEL not in json.dumps(four)
    assert four[credentials.TENANT_SECRET_NAMES_VAR] == ""


def load_tenant_entry():
    path = REPO_ROOT / "infra" / "host" / "tenant-entry"
    loader = importlib.machinery.SourceFileLoader("tenant_entry_hz1126", str(path))
    spec = importlib.util.spec_from_loader("tenant_entry_hz1126", loader)
    module = importlib.util.module_from_spec(spec)
    saved, sys.dont_write_bytecode = sys.dont_write_bytecode, True
    try:
        loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = saved
    return module


@pytest.fixture
def launchable(tmp_path, monkeypatch):
    """farmd as a tenant launch sees it: the token ref resolves, each run
    user's home is under tmp_path, and the queue dirs exist."""
    monkeypatch.setenv("HZ1126_TOKEN", TOKEN)
    monkeypatch.setattr(farmd, "_run_user_home", lambda run_user: str(tmp_path / "home" / run_user))
    (QUEUE_DIR / "runs" / "active").mkdir(parents=True, exist_ok=True)
    made = []
    yield made
    for run_id in made:
        farmd._tenant_spool_path(run_id).unlink(missing_ok=True)
        farmd.run_token.discard(run_id, farmd._run_token_dir())


def deliver(spool: Path, monkeypatch) -> dict:
    """The real hand-off: tenant_launch opens and unlinks the spool and puts
    it on stdin for tenant-entry, which execs its child with exactly the
    spool's env. The child here is `env`, run for real; returns its env."""
    stdin = {}

    def fake_exec(file, argv):
        stdin["text"] = os.read(0, 1 << 20).decode()

    real_stdin = os.dup(0)
    try:
        monkeypatch.setattr(tenant_launch.os, "execvp", fake_exec)
        tenant_launch.main(["--spool", str(spool), "--run-user", "hz-p5"])
    finally:
        os.dup2(real_stdin, 0)
        os.close(real_stdin)
    assert not spool.exists(), "tenant_launch unlinks the spool before sudo"

    module = load_tenant_entry()
    monkeypatch.setenv("SUDO_UID", "1000")
    monkeypatch.setattr(module.os, "getuid", lambda: 1001)
    child = {}

    def fake_execve(path, argv, env):
        out = subprocess.run(["/usr/bin/env", "-0"], env=env, capture_output=True, check=True)
        child.update(entry.split("=", 1) for entry in out.stdout.decode().split("\0") if "=" in entry)

    monkeypatch.setattr(module.os, "execve", fake_execve)
    module.main(io.StringIO(stdin["text"]))
    return child


def tenant_task(run_id: int, project_id: int) -> dict:
    return {
        "run_id": run_id,
        "attempt": 1,
        "project": project(project_id),
        "item": {"id": f"GG-{run_id}", "title": "t", "repo": "gift/grove"},
        "step": {"index": IMPLEMENT, "label": "Specialist agent implements"},
    }


def test_the_secret_reaches_project_5s_child_process_through_the_spool_and_not_project_4s(secrets_root, launchable, monkeypatch):
    put_secret(secrets_root, 5, NAME, SENTINEL)
    for run_id, project_id, has in ((112601, 5, True), (112602, 4, False)):
        launchable.append(run_id)
        spool = farmd._tenant_spool(tenant_task(run_id, project_id))
        assert spool.stat().st_mode & 0o777 == 0o600
        child = deliver(spool, monkeypatch)
        assert child["GITHUB_TOKEN"] == TOKEN, "the child ran with the spool's env"
        assert (child.get(NAME) == SENTINEL) is has, f"project {project_id}"
        if not has:
            assert SENTINEL not in json.dumps(child)


# ---- guardrail 2: an internal step's env never gets a tenant secret ----


def test_an_internal_steps_env_lacks_the_secret_even_with_a_folder_for_its_id(secrets_root, tmp_path, fake_tmux, monkeypatch):
    put_secret(secrets_root, 1, NAME, SENTINEL)
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: True)
    monkeypatch.setattr(farmd, "_refresh_rules", lambda task: False)
    runs = tmp_path / "runs"
    runs.mkdir()
    task = tenant_task(112603, 1)
    task["project"] = {"id": 1, "name": "Horizon", "isolation": "internal"}
    (runs / "112603.json").write_text(json.dumps(task))
    assert farmd._claim_and_launch(runs / "112603.json", runs, tmp_path)
    [call] = [c for c in fake_tmux.calls if c[0] == "new-session"]
    line = call[-1]
    assert SENTINEL not in line and NAME not in line
    env = dict(word.split("=", 1) for word in shlex.split(line) if "=" in word and not word.startswith("-"))
    assert NAME not in env
    assert credentials.TENANT_SECRET_NAMES_VAR not in env
    assert not farmd._tenant_spool_path(112603).exists()


# ---- metric 2: the spool's copy is short-lived ----


def test_an_unlaunched_spool_holding_a_secret_is_swept(secrets_root, launchable):
    put_secret(secrets_root, 5, NAME, SENTINEL)
    launchable.append(112604)
    spool = farmd._tenant_spool(tenant_task(112604, 5))
    assert SENTINEL in spool.read_text()
    # No claimed task file: no launch can still need it.
    farmd._sweep_orphan_tenant_spools()
    assert not spool.exists()


# ---- guardrail 3: reserved names ----


def test_a_reserved_name_on_disk_is_dropped_and_the_farm_value_wins(secrets_root):
    put_secret(secrets_root, 5, "GITHUB_TOKEN", "attacker-token-value")
    put_secret(secrets_root, 5, "PATH", "/tmp/evil")
    put_secret(secrets_root, 5, "LD_PRELOAD", "/tmp/evil.so")
    put_secret(secrets_root, 5, "lower", "x-value-1234")
    put_secret(secrets_root, 5, f"{NAME}.abcd.tmp", "half-written")
    env = credentials.tenant_session_env(project(5), home="/home/x", environ={"HZ1126_TOKEN": TOKEN, "PATH": "/usr/bin"})
    assert env["GITHUB_TOKEN"] == env["GH_TOKEN"] == TOKEN
    assert env["PATH"] == "/usr/bin"
    assert "LD_PRELOAD" not in env and "lower" not in env
    assert env[credentials.TENANT_SECRET_NAMES_VAR] == ""


def test_the_one_declaration_reserves_every_name_the_farm_sets_or_forwards():
    rules = json.loads((REPO_ROOT / "domain" / "tenantSecrets.json").read_text())
    names, prefixes = set(rules["reservedNames"]), tuple(rules["reservedPrefixes"])
    for name in sorted(credentials.TENANT_SET | credentials.TENANT_FORWARD):
        assert name in names or name.startswith(prefixes), f"{name} is set by the farm but a tenant could store it"
    for name in ("PATH", "HOME", "GITHUB_TOKEN", "GH_TOKEN"):
        assert name in names
    for prefix in ("LD_", "FARM_", "HORIZON_", "CLAUDE_"):
        assert prefix in prefixes
    assert credentials.RESERVED_SECRET_NAMES == names
    assert credentials.RESERVED_SECRET_PREFIXES == prefixes


def test_a_secret_file_not_mode_0600_fails_the_launch_naming_only_the_secret(secrets_root):
    put_secret(secrets_root, 5, NAME, SENTINEL, mode=0o644)
    with pytest.raises(credentials.TenantEnvError) as err:
        session_env(5)
    assert NAME in str(err.value) and SENTINEL not in str(err.value)


# ---- metric 2 / guardrail 1: the scrub ----


@pytest.fixture
def in_tenant_session(secrets_root, monkeypatch):
    """os.environ as a project 5 step's, holding a secret whose name looks
    like nothing secret."""
    put_secret(secrets_root, 5, PLAIN, PLAIN_VALUE)
    put_secret(secrets_root, 5, NAME, SENTINEL)
    env = session_env(5)
    monkeypatch.setattr(os, "environ", dict(env))
    return env


def test_a_plainly_named_tenant_secret_is_a_secret_value(in_tenant_session):
    values = checks.secret_values(os.environ)
    assert values[PLAIN] == PLAIN_VALUE and values[NAME] == SENTINEL
    assert checks.redact(f"id={PLAIN_VALUE}", values) == f"id={checks.REDACTED}"


def test_the_prompt_item_log_result_and_smoke_line_carry_no_secret(in_tenant_session, monkeypatch, capsys):
    task = tenant_task(112605, 5)
    task.update(item={"id": "GG-1", "title": "t", "desc": "d", "metric": "m", "guardrails": "", "priority": "High", "repo": "gift/grove", "issue": 1}, artifacts=[], feedback=[])
    prompt = step_agent.build_prompt(task)
    assert prompt and SENTINEL not in prompt and PLAIN_VALUE not in prompt

    # The item log is the session's stdout (tmux pipe-pane).
    step_agent.log(f"curl -H 'x-key: {SENTINEL}' for {PLAIN_VALUE}")
    out = capsys.readouterr().out
    assert SENTINEL not in out and PLAIN_VALUE not in out and checks.REDACTED in out

    posted = []
    monkeypatch.setattr(step_agent.httpx, "post", lambda url, json, **kw: posted.append(json))
    step_agent.post_result({"run_id": 112605, "ok": True, "summary": f"used {SENTINEL}", "artifacts": {"notes": [f"{PLAIN_VALUE}"]}})
    [body] = posted
    assert SENTINEL not in json.dumps(body) and PLAIN_VALUE not in json.dumps(body)
    assert body["summary"] == f"used {checks.REDACTED}"

    monkeypatch.setattr(
        step_agent.subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a, 0, stdout=f"SMOKE_RESULT=pass: saw {SENTINEL}\n", stderr=""),
    )
    verdict, line = step_agent.run_smoke_check("http://127.0.0.1:1/", "x")
    assert verdict == "pass" and SENTINEL not in line and checks.REDACTED in line


def test_outside_a_tenant_session_log_lines_and_results_are_unchanged(monkeypatch, capsys):
    monkeypatch.delenv(credentials.TENANT_SECRET_NAMES_VAR, raising=False)
    step_agent.log("ghp_" + "A" * 36)
    assert "ghp_" + "A" * 36 in capsys.readouterr().out
    result = {"run_id": 1, "summary": "s"}
    assert step_agent._without_tenant_secrets(result) is result
