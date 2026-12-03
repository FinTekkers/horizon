"""HZ-996: the "Design the screens" brief of an item filed by a Plan carries a
Parent Plan section — the Plan's id, title and outcome (cut to
MAX_PROMPT_ARTIFACT_CHARS), each design link the outcome names listed once,
and one follow-the-design line. A task without a well-formed `parent_plan`
gets exactly the brief it got before."""

import pytest

from farm import step_agent

ARTIFACT = "https://claude.ai/artifact/NNf6NK7bpLGoGesSL5pnrG"
CONTEXT = step_agent.PARENT_PLAN_CONTEXT_LINE
INSTRUCTION = step_agent.PARENT_DESIGN_INSTRUCTION
CAP = step_agent.MAX_PROMPT_ARTIFACT_CHARS


def _design_task(**extra) -> dict:
    # No "project": design_guidelines.section stays out of the baseline.
    return {
        "item": {"id": "HZ-987", "title": "Plan item list", "priority": "Medium", "desc": "Show the list.", "metric": "1. m", "guardrails": "- g"},
        "step": {"index": 1, "label": "Define how we measure success", "agent": "PM"},
        "attempt": 1,
        "substep": {"id": "design-screens", "label": "Design the screens", "output": "design"},
        "design_round": {"n": 1, "brief": "first"},
        **extra,
    }


def _plan(outcome: str) -> dict:
    # Exactly the keys server/test/design-substep-farm.test.mjs asserts on the
    # design run's task: id, title, outcome.
    return {"id": "HZ-981", "title": "Plan revisions", "outcome": outcome}


# Today's brief for _design_task(), frozen: a task without parent_plan must
# keep it line for line.
BASELINE = [
    "Work item HZ-987: Plan item list",
    "  repo: (none)   issue: #-   priority: Medium",
    "  outcome: Show the list.",
    "  success metric: 1. m",
    "  guardrails: - g",
    "",
    'Sub-step to perform now: "Design the screens" (attempt 1)',
]


def test_no_parent_field_keeps_todays_brief():
    assert step_agent._design_brief_lines(_design_task()) == BASELINE


@pytest.mark.parametrize("parent_plan", [None, "HZ-981", []])
def test_a_malformed_parent_keeps_todays_brief(parent_plan):
    assert step_agent._design_brief_lines(_design_task(parent_plan=parent_plan)) == BASELINE


def test_parent_plan_section_lists_each_design_link_once():
    outcome = f"Build the revisions page. Canvas: {ARTIFACT}. Approved as {ARTIFACT} (see above)."
    lines = step_agent._design_brief_lines(_design_task(parent_plan=_plan(outcome)))
    assert "## Parent Plan (context only)" in lines
    assert "Plan HZ-981: Plan revisions" in lines
    assert f"  outcome: {outcome}" in lines
    listed = [line for line in lines if line.startswith("- https://")]
    assert listed == [f"- {ARTIFACT}"]
    assert lines.count(CONTEXT) == 1


def test_the_plan_outcome_is_cut_to_the_cap():
    tail = "Z" * 500
    outcome = "a" * CAP + tail
    lines = step_agent._design_brief_lines(_design_task(parent_plan=_plan(outcome)))
    outcome_line = next(line for line in lines if line.startswith("  outcome: a"))
    assert outcome_line == f"  outcome: {'a' * CAP}"
    assert tail not in "\n".join(lines)


def test_parent_plan_without_a_link_has_no_list_and_no_instruction():
    lines = step_agent._design_brief_lines(_design_task(parent_plan=_plan("Plan revisions, see https://github.com/FinTekkers/horizon.")))
    assert "## Parent Plan (context only)" in lines
    assert "Plan HZ-981: Plan revisions" in lines
    assert lines.count(CONTEXT) == 1
    assert "Design links the Plan names:" not in lines
    assert not any(line.startswith("- https://") for line in lines)
    assert INSTRUCTION not in lines


def test_a_design_link_adds_the_follow_the_design_line():
    lines = step_agent._design_brief_lines(_design_task(parent_plan=_plan(f"Canvas: {ARTIFACT}")))
    assert [line for line in lines if line == INSTRUCTION] == [INSTRUCTION]
    assert "never edit" in INSTRUCTION


def test_the_section_sits_between_the_items_guardrails_and_the_sub_step():
    lines = step_agent._design_brief_lines(_design_task(parent_plan=_plan(f"Canvas: {ARTIFACT}")))
    guardrails = next(i for i, line in enumerate(lines) if line.startswith("  guardrails:"))
    section = lines.index("## Parent Plan (context only)")
    sub_step = next(i for i, line in enumerate(lines) if line.startswith("Sub-step to perform now"))
    assert guardrails < section < sub_step
    assert lines[: guardrails + 1] == BASELINE[:5]
