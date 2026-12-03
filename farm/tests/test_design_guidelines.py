"""HZ-980: a project's design guidelines, farm/projects/<slug>/design.md, go
into the prompts of "Design the screens", "Specialist agent implements" and
both passes of "Automated review (code + QA)"; the reviews are told to check
the change against its Principles. A project without the file gets exactly
the prompts it got before.

The implement and review tasks are the golden /steps/run bodies the server
sends (server/test/fixtures/substep-parity/steps-run.json), project
"Acme Capital", so the loader is tied to the key and name the server really
sends. design_guidelines.PROJECTS_DIR points at tmp_path, except where the
shipped Horizon file is read."""

import copy
import json
import re
import subprocess
from pathlib import Path

import pytest

from farm import design_canvas, design_guidelines, design_review, rules, step_agent
from farm.tests.test_design_substep import FakeStudio
from farm.tests.test_design_substep import _reply as studio_reply
from farm.tests.test_step_agent import make_git_workspace, two_pass_run_agent

REPO = Path(__file__).resolve().parents[2]
GOLDEN_TASKS = REPO / "server" / "test" / "fixtures" / "substep-parity" / "steps-run.json"
HORIZON_FILE = REPO / "farm" / "projects" / "horizon" / "design.md"
ONBOARDING = REPO / "docs" / "project-onboarding.md"
GUIDELINES = "## Principles\n\n- One action menu per item.\n\n## Tokens\n\n- `--primary`\n\n## Core components\n\n- Step card"
HEADER = "## Design guidelines"
CHECK_LINE = "Check the change against the **Principles** above."
CANVAS = "https://blueprint-studio.internalmeta.com/canvas/horizon-p-12-design-screens"


def _golden(index: int) -> dict:
    task = copy.deepcopy(json.loads(GOLDEN_TASKS.read_text())["steps"][str(index)][0])
    assert task["project"]["name"] == "Acme Capital"
    assert "design.md" not in json.dumps(task), "the fixture must not mention the file itself"
    return task


@pytest.fixture
def projects(tmp_path, monkeypatch):
    """An empty projects dir the loader reads instead of farm/projects/."""
    root = tmp_path / "projects"
    root.mkdir()
    monkeypatch.setattr(design_guidelines, "PROJECTS_DIR", root)
    return root


def _write(root: Path, slug: str, body: str = GUIDELINES) -> Path:
    (root / slug).mkdir(parents=True, exist_ok=True)
    path = root / slug / "design.md"
    path.write_text(body)
    return path


def _design_task() -> dict:
    task = _golden(11)
    task["substep"] = {"id": "design-screens", "label": "Design the screens", "output": "design"}
    return task


DESIGN_BUILDERS = {
    "design_prompt": lambda task: step_agent.design_prompt(task, "Build with add_element.", None),
    "design_page_prompt": lambda task: step_agent.design_page_prompt(task, None),
    "design_claude_prompt": lambda task: step_agent.design_claude_prompt(task, None),
}


# ---- the review passes, captured end to end ----


def _review_prompts(tmp_path, monkeypatch, *, canvas: bool) -> list[str]:
    ws, _origin = make_git_workspace(tmp_path)
    subprocess.run(["git", "-C", str(ws), "push", "-q", "-u", "origin", "HEAD:horizon/p-12"], check=True)
    monkeypatch.setattr(step_agent, "ensure_item_worktree", lambda repo, item_id: ws)
    monkeypatch.setattr(step_agent, "reads_add_dirs", lambda override: True)
    monkeypatch.setattr(design_review, "fetch_canvas_image", lambda url, dest, **kw: (None, "the canvas link is not an image (text/html)"))
    calls = []
    verdict = {"summary": "ok", "verdict": "pass", "findings": [], "artifact_md": "## Review\n**pass**"}
    qa = {**verdict, "regression_tests_run": True, "new_code_unit_coverage": True, "e2e_test_present": True}
    monkeypatch.setattr(step_agent, "run_agent", two_pass_run_agent(verdict, qa, calls))
    task = _golden(12)
    task["item"]["repo"] = "acme/demo"
    if canvas:
        task["design_canvas"] = {"canvas_url": CANVAS, "shots_commit": None}
    step_agent.execute(task)
    assert len(calls) == 2, "one code pass and one QA pass"
    return [call["prompt"] for call in calls]


# ---- metric 1: with the file, all four prompts carry it ----


def test_implement_and_review_from_the_real_payload_carry_the_file(projects):
    _write(projects, "acme-capital")
    implement = step_agent.build_prompt(_golden(11))
    review = step_agent.build_prompt(_golden(12))
    for prompt in (implement, review):
        assert f"{HEADER} (acme-capital)" in prompt
        assert GUIDELINES in prompt
    assert CHECK_LINE not in implement
    assert CHECK_LINE in review


@pytest.mark.parametrize("canvas", [False, True], ids=["no-canvas", "design-canvas"])
def test_both_review_passes_carry_the_file_and_the_check_line(tmp_path, monkeypatch, projects, canvas):
    _write(projects, "acme-capital")
    for prompt in _review_prompts(tmp_path, monkeypatch, canvas=canvas):
        assert GUIDELINES in prompt
        assert CHECK_LINE in prompt
        assert ("Approved design canvas" in prompt) is canvas


@pytest.mark.parametrize("builder", sorted(DESIGN_BUILDERS))
def test_every_design_tool_carries_the_file_and_no_check_line(projects, builder):
    _write(projects, "acme-capital")
    prompt = DESIGN_BUILDERS[builder](_design_task())
    assert GUIDELINES in prompt
    assert CHECK_LINE not in prompt


def test_studio_says_the_guidelines_win_on_layout_only_when_there_are_some(projects):
    precedence = "the guidelines win on layout, actions and menus"
    assert precedence not in step_agent.design_prompt(_design_task(), "rules", None)
    _write(projects, "acme-capital")
    assert precedence in step_agent.design_prompt(_design_task(), "rules", None)
    assert precedence not in step_agent.design_page_prompt(_design_task(), None)


def test_a_design_run_hands_the_file_to_the_agent(projects, monkeypatch):
    _write(projects, "acme-capital")
    seen = []

    def fake(prompt, **kwargs):
        seen.append(prompt)
        return {"result": studio_reply(), "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    monkeypatch.delenv("FARM_DESIGN_BACKEND", raising=False)
    monkeypatch.setattr(step_agent, "run_agent", fake)
    monkeypatch.setattr(design_canvas, "run_studio", FakeStudio())
    monkeypatch.setattr(design_canvas, "tool_available", lambda: True)
    task = _design_task()
    task["step"] = {"key": "change.define-metric", "index": 1, "label": "Define how we measure success", "agent": "PM"}
    step_agent._execute_design(task)
    assert len(seen) == 1
    assert GUIDELINES in seen[0]
    assert CHECK_LINE not in seen[0]


# ---- metric 2 and guardrail 1: without the file, nothing changes ----


@pytest.mark.parametrize("steps_json", [False, True], ids=["no-project-dir", "steps-json-only"])
def test_without_the_file_the_four_prompts_name_no_guidelines(tmp_path, monkeypatch, projects, steps_json):
    if steps_json:
        (projects / "acme-capital").mkdir()
        (projects / "acme-capital" / "steps.json").write_text("{}")
    prompts = [step_agent.build_prompt(_golden(11)), step_agent.build_prompt(_golden(12))]
    prompts += [build(_design_task()) for build in DESIGN_BUILDERS.values()]
    prompts += _review_prompts(tmp_path, monkeypatch, canvas=False)
    for prompt in prompts:
        assert HEADER not in prompt
        assert "design.md" not in prompt


@pytest.mark.parametrize("project", ["absent", None, {}], ids=["no-key", "none", "no-name"])
def test_a_task_with_no_usable_project_gets_todays_prompt(projects, project):
    _write(projects, "acme-capital")
    for index in (11, 12):
        before = _golden(index)
        del before["project"]
        expected = step_agent.build_prompt(before)
        task = _golden(index)
        if project == "absent":
            del task["project"]
        else:
            task["project"] = project
        assert step_agent.build_prompt(task) == expected
        assert HEADER not in expected
    design = _design_task()
    design.pop("project")
    assert HEADER not in step_agent.design_page_prompt(design, None)


# ---- metric 3: Horizon's own file ----


def test_horizons_file_is_one_screen_with_the_three_headings_and_clean():
    assert HORIZON_FILE.is_file()
    body = HORIZON_FILE.read_text()
    assert len(body.splitlines()) <= 60
    headings = re.findall(r"^#+\s+(.+?)\s*$", body, re.MULTILINE)
    for name in ("Principles", "Tokens", "Core components"):
        assert name in headings
    assert rules.lint_rules(body) == []
    assert len(body.encode()) <= rules.MAX_RULES_BYTES


def test_horizons_file_reaches_the_prompt_through_the_loader():
    out = design_guidelines.section({"name": "Horizon", "isolation": "internal"}, review=False)
    assert out.startswith(f"{HEADER} (horizon)")
    assert HORIZON_FILE.read_text().strip() in out


# ---- metric 4: the onboarding doc ----


def test_the_onboarding_doc_says_where_the_file_lives_and_its_sections():
    doc = ONBOARDING.read_text()
    assert "farm/projects/<slug>/design.md" in doc
    for name in ("Principles", "Tokens", "Core components"):
        assert f"`{name}`" in doc


# ---- guardrail 3: conventions only ----


@pytest.mark.parametrize(
    "body",
    ["## Principles\n\nGITHUB_TOKEN=ghp_" + "a" * 36 + "\n", "x" * (rules.MAX_RULES_BYTES + 1)],
    ids=["credential", "oversize"],
)
def test_a_file_with_a_credential_or_over_the_cap_is_dropped_and_logged(projects, capsys, body):
    _write(projects, "acme-capital", body)
    assert design_guidelines.section({"name": "Acme Capital"}, review=True) == ""
    assert "WARNING" in capsys.readouterr().out
    assert HEADER not in step_agent.build_prompt(_golden(12))


# ---- guardrail 4: only the item's own project dir ----


@pytest.mark.parametrize("name, slug", [("../x", "x"), ("a/../../b", "a-------b")])
def test_a_project_name_resolves_only_under_the_projects_dir(projects, name, slug):
    _write(projects, slug)
    found = design_guidelines.path({"name": name})
    assert found == projects / slug / "design.md"
    assert found.resolve().is_relative_to(projects.resolve())


def test_a_link_out_of_the_projects_dir_is_refused(projects, tmp_path):
    outside = tmp_path / "outside"
    _write(outside, "x")
    (projects / "acme-capital").symlink_to(outside / "x")
    assert design_guidelines.path({"name": "Acme Capital"}) is None


def test_a_tenant_project_gets_nothing_even_with_a_file(projects):
    _write(projects, "acme-capital")
    tenant = {"name": "Acme Capital", "isolation": "tenant"}
    assert design_guidelines.section(tenant, review=False) == ""
    task = _golden(11)
    task["project"] = tenant
    assert HEADER not in step_agent.build_prompt(task)


@pytest.mark.parametrize("label", [step_agent.ENG_PLAN_LABEL, step_agent.QA_PLAN_LABEL, step_agent.ARCH_REVIEW_LABEL])
def test_other_steps_get_nothing_even_with_a_file(projects, label):
    _write(projects, "acme-capital")
    task = _golden(11)
    task["step"]["label"] = label
    assert HEADER not in step_agent.build_prompt(task)
