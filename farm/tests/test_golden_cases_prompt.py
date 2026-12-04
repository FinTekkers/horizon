"""HZ-541: the golden-cases prompt text. A golden_cases sub-step gets the
producer contract; the metric steps and Eng plan of an item with golden cases
get the addendum, whose metric-line token is the one the first-gate table
links to. A task without the flag gets exactly the prompt it got before."""

import copy
import json
import re
from pathlib import Path

import pytest

from farm import step_agent

REPO = Path(__file__).resolve().parents[2]


def _task(label: str, **extra) -> dict:
    return {
        "item": {"id": "HZ-1", "title": "T", "priority": "Medium", "metric": "1. m"},
        "step": {"index": 0, "label": label, "agent": "Eng"},
        **extra,
    }


def _marker() -> str:
    source = (REPO / "domain" / "js" / "goldenCases.js").read_text()
    return re.search(r"export const GOLDEN_CASES_MARKER = '([^']+)'", source).group(1)


ADDENDUM = (step_agent.ROLES / step_agent.GOLDEN_CASES_ADDENDUM).read_text().rstrip("\n")
CONTRACT = (step_agent.ROLES / step_agent.GOLDEN_CASES_ROLE).read_text().rstrip("\n")


@pytest.mark.parametrize("label", ["Define how we measure success", "How we'll verify", step_agent.ENG_PLAN_LABEL])
def test_the_metric_steps_and_eng_plan_get_the_addendum(label):
    assert step_agent.golden_cases_section(_task(label, golden_cases=True)) == ADDENDUM


def test_eng_plan_prompt_ends_with_the_addendum_and_is_unchanged_without_the_flag():
    off = step_agent.build_prompt(_task(step_agent.ENG_PLAN_LABEL))
    on = step_agent.build_prompt(_task(step_agent.ENG_PLAN_LABEL, golden_cases=True))
    assert ADDENDUM not in off
    assert on == f"{off}\n\n{ADDENDUM}"


@pytest.mark.parametrize("label", [step_agent.IMPLEMENT_LABEL, step_agent.REVIEW_LABEL, step_agent.OPTIONS_LABEL])
def test_other_steps_get_nothing_even_with_the_flag(label):
    task = _task(label, golden_cases=True)
    assert step_agent.golden_cases_section(task) is None
    plain = copy.deepcopy(task)
    del plain["golden_cases"]
    assert step_agent.build_prompt(task) == step_agent.build_prompt(plain)


def test_the_addendum_asks_for_the_marker_the_gate_table_matches():
    assert f"`{_marker()}`" in ADDENDUM


def test_a_golden_cases_substep_gets_the_producer_contract():
    task = _task("Define how we measure success", substep={"id": "golden-cases", "output": "golden_cases"})
    assert step_agent.golden_cases_section(task) == CONTRACT
    assert step_agent.build_prompt(task).endswith(CONTRACT)
    assert "Never read, run or search the" in CONTRACT
    assert "```json golden-cases" in CONTRACT


def test_another_substep_output_gets_nothing():
    task = _task(step_agent.IMPLEMENT_LABEL, substep={"id": "audit", "output": "findings"})
    assert step_agent.golden_cases_section(task) is None


QUANT = (step_agent.ROLES / "personas" / "qa_quant.md").read_text().rstrip("\n")
QA_DEFAULT = (step_agent.ROLES / "personas" / "qa_e2e_journey.md").read_text().rstrip("\n")


def test_a_substep_naming_a_persona_gets_that_persona_once_under_the_contract():
    # HZ-972: the key the server's substepTaskField sends (server/test/substeps-fintekkers.test.mjs).
    task = _task(
        "Define how we measure success",
        substep={"id": "quant-golden-cases", "label": "Quant golden cases", "output": "golden_cases", "persona": "quant"},
    )
    section = step_agent.golden_cases_section(task)
    assert section == f"{CONTRACT}\n\n## Your specialization\n{QUANT}"
    assert section.count(QUANT) == 1
    assert QA_DEFAULT not in section, "the qa default persona is not stacked on top"
    assert step_agent.build_prompt(task).endswith(section)


def test_a_substep_with_no_persona_gets_the_contract_byte_for_byte():
    for substep in ({"id": "golden-cases", "output": "golden_cases"}, {"id": "golden-cases", "output": "golden_cases", "persona": None}):
        task = _task("Define how we measure success", substep=substep)
        assert step_agent.golden_cases_section(task) == CONTRACT


# HZ-1002: the citable_docs a FinTekkers golden_cases sub-step is dispatched
# with, in the exact shape server/test/golden-cases-citable-docs-farm.test.mjs
# captures from the /steps/run body.
CITABLE_DOCS = json.loads((REPO / "server" / "test" / "fixtures" / "hz-1002-citable-docs.json").read_text())["citable_docs"]


def test_a_golden_cases_substep_lists_every_citable_doc_with_its_id_short_name_and_sections():
    task = _task(
        "Define how we measure success",
        substep={"id": "quant-golden-cases", "label": "Quant golden cases", "output": "golden_cases", "persona": "quant"},
        citable_docs=CITABLE_DOCS,
    )
    section = step_agent.golden_cases_section(task)
    table = step_agent.citable_docs_table(CITABLE_DOCS)
    assert section == f"{CONTRACT}\n\n{table}\n\n## Your specialization\n{QUANT}"
    assert step_agent.build_prompt(task).endswith(section)
    assert "### Documents you can cite" in table
    for doc in CITABLE_DOCS:
        sections = ", ".join(f"`{s['id']}`" for s in doc["sections"])
        assert f"| `{doc['id']}` | `{doc['short_name']}` | {sections} |" in table
    assert "| `fk-day-counts` | `day-counts` | `terms`, " in table


def test_without_citable_docs_the_contract_is_unchanged():
    for docs in (None, []):
        extra = {} if docs is None else {"citable_docs": docs}
        task = _task("Define how we measure success", substep={"id": "golden-cases", "output": "golden_cases"}, **extra)
        assert step_agent.golden_cases_section(task) == CONTRACT


def test_citable_docs_only_reach_a_golden_cases_substep():
    task = _task(step_agent.ENG_PLAN_LABEL, golden_cases=True, citable_docs=CITABLE_DOCS)
    assert step_agent.golden_cases_section(task) == ADDENDUM


def test_the_contract_tells_agents_to_cite_the_registry_id():
    registry = json.loads((REPO / "farm" / "projects" / "fintekkers" / "quant_resources.json").read_text())
    assert "fk-day-counts" in {r["id"] for r in registry["resources"]}
    assert "`<registry id>#<section>`" in CONTRACT
    assert '"source": "fk-day-counts#terms"' in CONTRACT
    assert "bond-math#accrual" not in CONTRACT
