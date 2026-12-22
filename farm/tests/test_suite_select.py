"""HZ-1084: run only the test suites a change can affect.

farm/suite_select.py picks suites from a branch's diff and the repo's
checks-map.json; farm/checks.py's run_checks(select_suites=True) drops the
check lines nothing selected and hands the `npm test` line HORIZON_SUITES.
Anything unclear runs everything. The fixture map is
farm/tests/fixtures/checks-map.json."""

import json
import shlex
import shutil
import subprocess
from pathlib import Path

import pytest

from farm import check_metrics, check_slots, checks, premerge, step_agent, suite_select, validate, workspaces
from farm.checks import run_checks
from farm.tests.test_workspaces import make_repo_hub

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE_MAP = Path(__file__).resolve().parent / "fixtures" / "checks-map.json"
RUN_SUITES = REPO_ROOT / "scripts" / "run-suites.mjs"
NPM_SUITES = ["server", "ui", "shell", "runner", "checks-map"]
ALL_SUITES = [*NPM_SUITES, "e2e", "pytest"]
REPO = "acme/demo"


@pytest.fixture(autouse=True)
def hermetic(tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv(check_slots.IN_CHECKS_ENV, raising=False)
    monkeypatch.delenv("FARM_CHECK_CMD", raising=False)
    monkeypatch.delenv(suite_select.KILL_SWITCH_ENV, raising=False)
    monkeypatch.delenv(suite_select.SUITES_ENV, raising=False)


@pytest.fixture
def suite_map():
    return suite_select.parse_map(json.loads(FIXTURE_MAP.read_text()))


def git(cwd, *args) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def write(root: Path, files: dict[str, str]) -> None:
    for rel, body in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)


def make_ws(tmp_path: Path, main_files: dict[str, str], *, with_map: bool = True) -> Path:
    """A clone whose origin/main holds main_files (and the fixture map), on
    an item branch with nothing changed yet."""
    seed = tmp_path / "seed"
    seed.mkdir()
    git(seed, "init", "-q", "-b", "main")
    write(seed, main_files)
    if with_map:
        shutil.copy(FIXTURE_MAP, seed / suite_select.MAP_FILE)
    git(seed, "add", "-A")
    git(seed, "commit", "-qm", "main")
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "clone", "-q", "--bare", str(seed), str(origin)], check=True)
    ws = tmp_path / "ws"
    subprocess.run(["git", "clone", "-q", str(origin), str(ws)], check=True)
    git(ws, "checkout", "-q", "-b", "horizon/hz-1084")
    return ws


def commit(ws: Path, files: dict[str, str], message: str = "change") -> None:
    write(ws, files)
    git(ws, "add", "-A")
    git(ws, "commit", "-qm", message)


BASE_FILES = {
    "README.md": "# demo\n",
    "farm/checks.py": "x = 1\n",
    "farm/a.py": "a = 1\n",
    "farm/x.py": "x = 1\n",
    "ui/src/components/Board.jsx": "export default 1\n",
    "server/src/deploy.js": "export default 1\n",
}


# ---- metric 1: the table ----

TABLE = [
    ("farm/checks.py", ["checks-map", "pytest"]),
    ("farm/capture/x.py", ["server", "checks-map", "pytest"]),
    ("ui/src/components/Board.jsx", ["ui", "checks-map", "e2e"]),
    ("server/src/deploy.js", ["server", "checks-map"]),
    ("ui/src/api/serverApi.js", ["server", "ui", "checks-map", "e2e"]),
    ("domain/x.json", ["server", "ui", "checks-map", "e2e"]),
]


@pytest.mark.parametrize("path,expected", TABLE)
def test_metric_1_each_diff_selects_exactly_its_suites_and_logs_the_triggering_path(suite_map, path, expected):
    selection = suite_select.select([path], suite_map)
    assert selection.full is False
    assert list(selection.ran) == expected
    assert sorted(selection.skipped) == sorted(set(ALL_SUITES) - set(expected))
    logged = suite_select.log_lines(selection)
    for name in expected:
        trigger = "always" if name == "checks-map" else path
        assert f"checks: ran {name} — {trigger}" in logged
    for name in set(ALL_SUITES) - set(expected):
        assert any(line.startswith(f"checks: skipped {name} — no path matches") for line in logged)


@pytest.mark.parametrize(
    "line,key",
    [
        # The shapes auto-detection suggests in Admin (checks.default_check_slots).
        ("npm test --silent", "npm-test"),
        ("npm run test:e2e --silent", "e2e"),
        ("python -m pytest -q", "pytest"),
        ("npm install --no-audit --no-fund", None),
        ("npm run lint --silent", None),
        # Two keys on one line: never guessed at.
        ("npm test --silent && python -m pytest -q", None),
    ],
)
def test_metric_1_detected_line_shapes_map_to_one_key_or_none(suite_map, line, key):
    assert suite_select.line_key(suite_map, line) == key


def test_guardrail_1_a_line_matching_two_keys_always_runs(suite_map):
    ui_only = suite_select.select(["ui/src/components/Board.jsx"], suite_map)
    keep, suites, why = suite_select.line_plan(suite_map, ui_only, "npm test --silent && python -m pytest -q")
    assert (keep, suites) == (True, None)
    assert why == "always runs (no single map key)"
    keep, _, why = suite_select.line_plan(suite_map, ui_only, "python -m pytest -q")
    assert keep is False and "pytest not selected" in why


# ---- metric 2 / guardrail 1: everything runs, and the log says why ----


@pytest.mark.parametrize(
    "changed,reason",
    [
        (["package.json"], "package.json matches run_everything **/package.json"),
        (["server/package.json"], "server/package.json matches run_everything **/package.json"),
        (["ui/package-lock.json"], "ui/package-lock.json matches run_everything **/package-lock.json"),
        (["checks-map.json"], "checks-map.json matches run_everything checks-map.json"),
        (["scripts/run-suites.mjs"], "scripts/run-suites.mjs matches run_everything scripts/run-suites.mjs"),
        (["scripts/checks/test.sh"], "scripts/checks/test.sh matches run_everything scripts/checks/**"),
        ([".github/workflows/x.yml"], ".github/workflows/x.yml matches run_everything .github/**"),
        (["README.md"], "no suite claims README.md"),
        (["ui/src/x.jsx", "README.md"], "no suite claims README.md"),
        # run_everything beats the ui suite's own claim on ui/**.
        (["ui/src/x.jsx", "ui/package.json"], "ui/package.json matches run_everything **/package.json"),
        ([], "the diff is empty"),
    ],
)
def test_metric_2_root_files_and_unclaimed_paths_run_every_suite(suite_map, changed, reason):
    selection = suite_select.select(changed, suite_map)
    assert selection.full is True
    assert selection.reason == reason
    assert all(selection.runs(name) for name in ALL_SUITES)
    assert suite_select.log_lines(selection) == [f"checks: running every suite — {reason}"]


def test_metric_2_a_bad_map_runs_every_suite(tmp_path):
    ws = make_ws(tmp_path, BASE_FILES)
    (ws / suite_select.MAP_FILE).write_text('{"version": 1, "lines": {}, "suites": {"x": {}}}')
    commit(ws, {"ui/src/components/Board.jsx": "export default 2\n"})
    selection, suite_map = suite_select.select_for_workspace(ws, None)
    assert suite_map is None
    assert selection.full is True
    assert selection.reason.startswith("checks-map.json is invalid:")
    (ws / suite_select.MAP_FILE).write_text("{not json")
    selection, _ = suite_select.select_for_workspace(ws, None)
    assert selection.full is True and "is invalid" in selection.reason


def test_metric_2_a_missing_origin_main_runs_every_suite(tmp_path):
    ws = tmp_path / "solo"
    ws.mkdir()
    git(ws, "init", "-q", "-b", "main")
    shutil.copy(FIXTURE_MAP, ws / suite_select.MAP_FILE)
    commit(ws, {"ui/src/x.jsx": "1\n"})
    selection, suite_map = suite_select.select_for_workspace(ws, None)
    assert suite_map is None
    assert selection.full is True
    assert selection.reason.startswith("diff failed (")


def test_guardrail_1_a_rename_out_of_farm_and_a_deletion_still_select_pytest(tmp_path):
    ws = make_ws(tmp_path, BASE_FILES)
    (ws / "docs").mkdir(exist_ok=True)
    git(ws, "mv", "farm/a.py", "docs/a.py")
    git(ws, "rm", "-q", "farm/x.py")
    git(ws, "commit", "-qm", "move and delete")
    changed = suite_select.changed_paths(ws)
    assert sorted(changed) == ["docs/a.py", "farm/a.py", "farm/x.py"]
    selection, _ = suite_select.select_for_workspace(ws, None)
    assert selection.full is False
    assert selection.ran["pytest"] == "farm/a.py"
    assert selection.ran["server"] == "docs/a.py"


# ---- guardrail 2: same selection, branch-only paths, re-selected each round ----


def test_guardrail_2_a_stale_branch_selects_only_its_own_files(tmp_path):
    ws = make_ws(tmp_path, BASE_FILES)
    commit(ws, {"farm/checks.py": "x = 2\n"}, "branch change")
    # main moves on after the merge-base, with a UI change the branch lacks.
    seed = tmp_path / "seed"
    commit(seed, {"ui/src/components/Board.jsx": "export default 3\n"}, "main moved")
    git(seed, "push", "-q", str(tmp_path / "origin.git"), "main")
    git(ws, "fetch", "-q", "origin")
    selection, _ = suite_select.select_for_workspace(ws, None)
    assert list(selection.ran) == ["checks-map", "pytest"]


def test_guardrail_2_a_fix_round_commit_is_selected_afresh(tmp_path):
    ws = make_ws(tmp_path, BASE_FILES)
    commit(ws, {"ui/src/components/Board.jsx": "export default 2\n"})
    first, _ = suite_select.select_for_workspace(ws, None)
    assert "pytest" not in first.ran
    commit(ws, {"farm/fix.py": "y = 1\n"}, "fix round")
    second, _ = suite_select.select_for_workspace(ws, None)
    assert second.ran["pytest"] == "farm/fix.py"


def test_guardrail_2_implement_and_premerge_both_select(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(step_agent, "run_checks", lambda ws, log, **kw: seen.append(kw) or "ok")
    step_agent._timed_checks(tmp_path, {"item": {"id": "HZ-1", "repo": REPO}, "run_id": 1})
    assert seen[-1]["select_suites"] is True

    # Pre-merge: a real test-merge, with its run_checks call captured.
    root = tmp_path / "pm"
    root.mkdir()
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", root / "workspaces")
    monkeypatch.setattr(premerge, "WORKSPACES_DIR", root / "workspaces")
    _hub, origin = make_repo_hub(root)
    seed = root / "seed"
    base = git(seed, "rev-parse", "HEAD").strip()
    git(seed, "checkout", "-q", "-b", "horizon/hz-1")
    commit(seed, {"farm/x.py": "1\n"})
    head = git(seed, "rev-parse", "HEAD").strip()
    git(seed, "push", "-q", str(origin), "horizon/hz-1")
    monkeypatch.setattr(premerge, "run_checks", lambda ws, **kw: seen.append(kw) or "ok")
    result = premerge.premerge_check(REPO, "HZ-1", head, base, timeout_s=600, log=lambda *_: None, configured={"test": "true"})
    assert result["ok"] is True, result
    assert seen[-1]["select_suites"] is True
    assert seen[-1]["suite_base"] == base


def test_guardrail_2_premerge_diffs_the_test_merge_against_main(tmp_path):
    """suite_base=main: the test-merge's own changes, not main's."""
    ws = make_ws(tmp_path, BASE_FILES)
    base = git(ws, "rev-parse", "origin/main").strip()
    commit(ws, {"server/src/deploy.js": "export default 2\n"})
    assert suite_select.changed_paths(ws, base) == ["server/src/deploy.js"]


# ---- the journey through run_checks() ----


def configured_lines() -> dict:
    """Admin lines that write what ran to $RAN_FILE (set by ran_to(): a path
    in the line itself would hold "pytest-of-<user>"): the npm test line runs
    the real scripts/run-suites.mjs; each other line names its map key."""
    q = '"$RAN_FILE"'
    suites = " ".join(shlex.quote(f'{name}: echo "{name} ${{HORIZON_SUITES-unset}}" >> {q}') for name in NPM_SUITES)
    return {
        "install": f"echo install >> {q}",
        "test": f'node {shlex.quote(str(RUN_SUITES))} {suites}\necho "ran pytest ${{HORIZON_SUITES-unset}}" >> {q}',
        "e2e": f'echo "ran test:e2e ${{HORIZON_SUITES-unset}}" >> {q}',
    }


def ran_to(monkeypatch, out: Path) -> Path:
    monkeypatch.setenv("RAN_FILE", str(out))
    return out


JOURNEY = [
    ("farm/checks.py", ["install", "checks-map unset", "ran pytest unset"]),
    ("ui/src/components/Board.jsx", ["install", "ui unset", "checks-map unset", "ran test:e2e unset"]),
    ("server/src/deploy.js", ["install", "server unset", "checks-map unset"]),
    ("ui/src/api/serverApi.js", ["install", "server unset", "ui unset", "checks-map unset", "ran test:e2e unset"]),
]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed for scripts/run-suites.mjs")
@pytest.mark.parametrize("path,ran", JOURNEY)
def test_metric_1_journey_run_checks_runs_only_the_selected_lines_and_suites(tmp_path, monkeypatch, path, ran):
    ws = make_ws(tmp_path, BASE_FILES)
    commit(ws, {path: "changed\n"})
    out = ran_to(monkeypatch, tmp_path / "ran.txt")
    logs = []
    run_checks(ws, logs.append, configured=configured_lines(), select_suites=True)
    # Each suite saw no HORIZON_SUITES: run-suites.mjs keeps it to itself.
    assert out.read_text().splitlines() == ran
    selection, _ = suite_select.select_for_workspace(ws, None)
    for name, trigger in selection.ran.items():
        assert f"checks: ran {name} — {trigger}" in logs
    assert "checks: install slot always runs (no single map key)" in logs


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed for scripts/run-suites.mjs")
def test_metric_1_the_npm_test_line_gets_only_its_selected_suites(tmp_path, monkeypatch):
    ws = make_ws(tmp_path, BASE_FILES)
    commit(ws, {"server/src/deploy.js": "2\n"})
    envs = {}
    real = checks._run_bounded

    def spy(cmd, cwd, timeout_s, env):
        envs[cmd[-1].split()[0]] = env.get(suite_select.SUITES_ENV)
        return real(cmd, cwd, timeout_s, env)

    monkeypatch.setattr(checks, "_run_bounded", spy)
    monkeypatch.setenv(suite_select.SUITES_ENV, "inherited")
    ran_to(monkeypatch, tmp_path / "ran.txt")
    run_checks(ws, lambda *_: None, configured=configured_lines(), select_suites=True)
    assert envs == {"echo": None, "node": "server,checks-map"}


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed for scripts/run-suites.mjs")
def test_metric_3_no_map_runs_the_same_lines_with_no_horizon_suites(tmp_path, monkeypatch):
    ws = make_ws(tmp_path, BASE_FILES, with_map=False)
    commit(ws, {"farm/checks.py": "x = 2\n"})
    argvs = {}
    real = checks._run_bounded

    def spy(cmd, cwd, timeout_s, env):
        argvs.setdefault(key, []).append((cmd, env.get(suite_select.SUITES_ENV)))
        return real(cmd, cwd, timeout_s, env)

    monkeypatch.setattr(checks, "_run_bounded", spy)
    logs = []
    for key in ("before", "selected"):
        ran_to(monkeypatch, tmp_path / f"{key}.txt")
        run_checks(ws, logs.append, configured=configured_lines(), select_suites=key == "selected")
    assert [cmd for cmd, _env in argvs["selected"]] == [cmd for cmd, _env in argvs["before"]]
    assert all(env is None for _cmd, env in argvs["selected"])
    assert (tmp_path / "selected.txt").read_text() == (tmp_path / "before.txt").read_text()
    assert "checks: running every suite — no checks-map.json" in logs


# ---- metric 5's data: the metrics record keeps the selection ----


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed for scripts/run-suites.mjs")
def test_metric_5_the_metrics_record_holds_the_selection(tmp_path, monkeypatch):
    ws = make_ws(tmp_path, BASE_FILES)
    ran_to(monkeypatch, tmp_path / "ran.txt")
    commit(ws, {"farm/checks.py": "x = 2\n"})
    run_checks(ws, lambda *_: None, configured=configured_lines(), select_suites=True)
    commit(ws, {"package.json": "{}\n"})
    run_checks(ws, lambda *_: None, configured=configured_lines(), select_suites=True)
    records, _ = check_metrics.read_records(check_metrics.metrics_path())
    assert records[-2]["suites"] == {"full": False, "ran": ["checks-map", "pytest"], "reason": "1 changed path(s)"}
    assert records[-1]["suites"]["full"] is True
    assert records[-1]["suites"]["reason"] == "package.json matches run_everything **/package.json"


# ---- metric 4 / guardrail 4: the daily full run (validate.py) ----


@pytest.fixture
def validate_hub(tmp_path, monkeypatch):
    root = tmp_path / "workspaces"
    monkeypatch.setattr(workspaces, "WORKSPACES_DIR", root)
    monkeypatch.setattr(premerge, "WORKSPACES_DIR", root)
    monkeypatch.setattr(validate, "WORKSPACES_DIR", root)
    _hub, origin = make_repo_hub(tmp_path)
    seed = tmp_path / "seed"
    first = git(seed, "rev-parse", "HEAD").strip()
    shutil.copy(FIXTURE_MAP, seed / suite_select.MAP_FILE)
    commit(seed, {}, "HZ-1: add the map")
    commit(seed, {"farm/x.py": "1\n"}, "HZ-2: a farm-only change")
    tip = git(seed, "rev-parse", "HEAD").strip()
    git(seed, "push", "-q", str(origin), "main")
    return {"first": first, "tip": tip, "seed": seed, "origin": origin}


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed for scripts/run-suites.mjs")
def test_metric_4_full_suite_runs_every_line_past_failures_and_names_the_failed_suites(tmp_path, monkeypatch, validate_hub):
    out = ran_to(monkeypatch, tmp_path / "ran.txt")
    q = '"$RAN_FILE"'
    npm_line = f"node {shlex.quote(str(RUN_SUITES))} " + " ".join(
        shlex.quote(f"{name}: echo {name} >> {q}" + ("; exit 1" if name == "server" else "")) for name in NPM_SUITES
    )
    configured = {
        "test": f'{npm_line}\necho "ran pytest ${{HORIZON_SUITES-unset}}" >> {q}; exit 1',
        "e2e": f'echo "ran test:e2e ${{HORIZON_SUITES-unset}}" >> {q}',
    }
    result = validate.validate_checks(
        REPO, "full-20261220-ab12", validate_hub["tip"], timeout_s=600, configured=configured,
        log=lambda *_: None, full_suite=True, log_since=validate_hub["first"],
    )
    assert result["ok"] is False and result["reason"] == "checks_failed"
    ran = out.read_text().splitlines()
    # Every suite of the narrow (farm-only) diff's repo ran, and e2e after pytest failed.
    for name in NPM_SUITES:
        assert name in ran
    assert "ran pytest unset" in ran and "ran test:e2e unset" in ran
    assert result["failed_suites"] == ["server", "pytest"]
    assert [m["subject"] for m in result["merges"]] == ["HZ-2: a farm-only change", "HZ-1: add the map"]
    assert result["merges"][0]["sha"] == validate_hub["tip"]


def test_metric_4_full_suite_skips_a_repo_with_no_map(tmp_path, monkeypatch):
    root = tmp_path / "workspaces"
    for module in (workspaces, premerge, validate):
        monkeypatch.setattr(module, "WORKSPACES_DIR", root)
    make_repo_hub(tmp_path)
    tip = git(tmp_path / "seed", "rev-parse", "HEAD").strip()
    out = tmp_path / "ran.txt"
    result = validate.validate_checks(
        REPO, "full-20261220-cd34", tip, timeout_s=600, configured={"test": f"echo x >> {shlex.quote(str(out))}"},
        log=lambda *_: None, full_suite=True,
    )
    assert result["reason"] == "no_map"
    assert not out.exists()


def test_guardrail_4_no_wait_with_a_held_slot_runs_nothing_and_leaves_the_holder(tmp_path, validate_hub, monkeypatch):
    monkeypatch.setenv("FARM_MAX_CONCURRENT_CHECKS", "1")
    out = tmp_path / "ran.txt"
    with check_slots.check_slot(run_id=7, item_id="HZ-7", caller="step_agent") as hold:
        assert hold.mode == "held"
        result = validate.validate_checks(
            REPO, "full-20261220-ef56", validate_hub["tip"], timeout_s=600,
            configured={"test": f"echo ran >> {shlex.quote(str(out))}"},
            log=lambda *_: None, full_suite=True, no_wait=True,
        )
        assert result["ok"] is False and result["reason"] == "slot_busy"
        assert not out.exists()
        assert [h["item_id"] for h in check_slots.holders()] == ["HZ-7"]
