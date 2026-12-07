"""HZ-1016: a golden_cases sub-step runs as itself, not as its anchor's PM
step. Its prompt is the item, the contract, its persona and the citable-docs
table, under no role; a reply with no usable `golden-cases` block takes one
corrective retry and then fails the run, so it is never done with no set. The
agent is faked at step_agent.run_agent, as in test_design_substep.py."""

import json
import sys
from pathlib import Path

import pytest

from farm import pm_steps, step_agent
from farm.agent_runner import AgentError

REPO = Path(__file__).resolve().parents[2]
CONTRACT = (step_agent.ROLES / step_agent.GOLDEN_CASES_ROLE).read_text().rstrip("\n")
QUANT = (step_agent.ROLES / "personas" / "qa_quant.md").read_text().rstrip("\n")
CITABLE_DOCS = json.loads((REPO / "server" / "test" / "fixtures" / "hz-1002-citable-docs.json").read_text())["citable_docs"]
# The farm outcome server/test/golden-cases-opening-farm.test.mjs feeds through
# completeFarmRun, so the two halves of metric line 3 agree on its shape.
OUTCOME = json.loads((REPO / "server" / "test" / "fixtures" / "hz-1016-golden-cases-outcome.json").read_text())
METRIC_STEP = {"key": "change.define-metric", "index": 1, "label": "Define how we measure success", "agent": "PM"}
CASES = [
    {"id": "accrued-30", "inputs": {"days": 30}, "measure": "accrued", "expected": 4166.67, "tolerance": {"abs": 0.01}, "source": "fk-bond-maths#accrued"},
    {"id": "price-par", "inputs": {"coupon": 0.05}, "measure": "clean_price", "expected": 100, "tolerance": {"rel": 0.0001}, "source": "fk-bond-maths#price"},
    {"id": "yield-par", "inputs": {"price": 100}, "measure": "ytm", "expected": 0.05, "tolerance": {"abs": 1e-6}, "source": "fk-bond-maths#yield"},
]


def _block(body: str) -> str:
    return f"```json golden-cases\n{body}\n```"


VALID = "Three cases from fk-bond-maths.\n\n" + _block(json.dumps({"cases": CASES}))


def _task(**extra) -> dict:
    return {
        "run_id": 12449,
        "attempt": 1,
        "project": "fintekkers",
        "item": {
            "id": "LM-551",
            "title": "Bond accrual",
            "priority": "High",
            "kind": "change",
            "desc": "Accrue it.",
            "metric": "1. m",
            "providerChoices": {"1": "claude"},
        },
        "step": dict(METRIC_STEP),
        "substep": {"id": "quant-golden-cases", "label": "Quant golden cases", "output": "golden_cases", "persona": "quant"},
        "citable_docs": CITABLE_DOCS,
        **extra,
    }


def _reply(summary="wrote 3 golden cases from fk-bond-maths", artifact_md=VALID) -> str:
    return json.dumps({"summary": summary, "artifact_md": artifact_md})


@pytest.fixture
def agent(monkeypatch):
    """step_agent.run_agent recorded, answering each queued reply in turn."""
    replies, seen = [], []

    def fake(prompt, **kwargs):
        seen.append({"prompt": prompt, **kwargs})
        return {"result": replies.pop(0), "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    monkeypatch.setattr(step_agent, "run_agent", fake)
    return replies, seen


# ---- routing ----


def test_execute_routes_a_golden_cases_task_to_its_own_executor(monkeypatch):
    taken = []
    monkeypatch.setattr(step_agent, "_execute_golden_cases", lambda task: taken.append("golden") or {"summary": "g"})
    monkeypatch.setattr(step_agent, "_execute_pm", lambda task: taken.append("pm") or {"summary": "p"})
    step_agent.execute(_task())
    plain = _task()
    del plain["substep"]
    step_agent.execute(plain)
    assert taken == ["golden", "pm"]


# ---- metric line 1: the prompt ----


def test_the_prompt_is_the_contract_persona_and_docs_with_no_metric_step_or_role(agent):
    replies, seen = agent
    replies.append(_reply())
    step_agent._execute_golden_cases(_task())
    prompt = seen[0]["prompt"]
    assert CONTRACT in prompt
    assert QUANT in prompt
    assert "### Documents you can cite" in prompt
    assert step_agent.citable_docs_table(CITABLE_DOCS) in prompt
    assert 'Sub-step to perform now: "Quant golden cases" (attempt 1)' in prompt
    assert "Work item LM-551: Bond accrual" in prompt
    assert "Step to perform now:" not in prompt, "no step line: the metric step's instructions are not sent"
    assert seen[0]["append_system"] is None, "no PM role"
    assert pm_steps.role_prompt_for("change").strip() not in prompt
    metric_prompt = pm_steps.build_prompt(_task())
    assert metric_prompt not in prompt
    assert step_agent.GOLDEN_CASES_REPLY in prompt


def test_the_run_config_is_the_one_execute_pm_uses(agent, monkeypatch):
    replies, seen = agent
    # A quant reader's dirs, whatever this host's registry holds.
    monkeypatch.setattr(step_agent.quant_resources, "step_dirs", lambda project, ids: ["/quant/registry", "/quant/store"] if "quant" in ids else [])
    replies.append(_reply())
    step_agent._execute_golden_cases(_task())

    class Stop(Exception):
        pass

    pm_seen = []

    def stop(prompt, **kwargs):
        pm_seen.append(kwargs)
        raise Stop

    monkeypatch.setattr(step_agent, "run_agent", stop)
    with pytest.raises(Stop):
        step_agent._execute_pm(_task())
    keys = ("agent", "persona", "provider", "model_choice", "overlay", "add_dirs")
    assert {k: seen[0][k] for k in keys} == {k: pm_seen[0][k] for k in keys}
    assert seen[0]["provider"] == "claude"
    assert seen[0]["add_dirs"] == ["/quant/registry", "/quant/store"], "the quant read dirs are kept"
    assert seen[0]["prompt"].endswith(step_agent.quant_resources.prompt_section(seen[0]["add_dirs"]))


def test_a_metric_step_still_gets_the_golden_cases_addendum(monkeypatch):
    seen = []
    monkeypatch.setattr(step_agent, "run_agent", lambda prompt, **kw: seen.append(prompt) or (_ for _ in ()).throw(AgentError("stop")))
    task = _task(golden_cases=True)
    del task["substep"]
    with pytest.raises(AgentError):
        step_agent._execute_pm(task)
    addendum = (step_agent.ROLES / step_agent.GOLDEN_CASES_ADDENDUM).read_text().rstrip("\n")
    assert seen[0].startswith(pm_steps.build_prompt(task))
    assert addendum in seen[0]


# ---- metric line 2 and guardrail 4: a bad reply fails the run ----


@pytest.mark.parametrize(
    "bad",
    [_reply(artifact_md="## Metric\n\n1. Accrual matches the spec."), "I answered the metric step instead."],
    ids=["no-block", "not-json"],
)
def test_two_bad_replies_fail_the_run_after_one_corrective_retry(bad, agent, monkeypatch, tmp_path):
    replies, seen = agent
    replies += [bad, bad]
    task_file = tmp_path / "task.json"
    task_file.write_text(json.dumps(_task()))
    monkeypatch.setattr(sys, "argv", ["step_agent", "--task", str(task_file)])
    posted = []
    monkeypatch.setattr(step_agent.httpx, "post", lambda url, json=None, timeout=None: posted.append(json))

    step_agent.main()

    results = [p for p in posted if isinstance(p, dict) and "ok" in p]
    assert len(results) == 1
    assert results[0]["ok"] is False
    assert "artifacts" not in results[0]
    assert "reason" not in results[0], "no retryable reason: the existing pause, no new retry loop"
    assert len(seen) == 2, "exactly one corrective retry"
    assert seen[1]["prompt"].startswith(seen[0]["prompt"])
    if bad.startswith("{"):
        assert "Your previous reply was invalid: no golden-cases block" in seen[1]["prompt"]


# ---- metric line 3: a valid reply is done with its set ----


def test_a_valid_reply_returns_the_artifact_with_its_cases_and_no_patch(agent):
    replies, seen = agent
    replies.append(_reply())
    out = step_agent._execute_golden_cases(_task())
    assert "patch" not in out, "a golden-cases run never edits the item's metric or guardrails"
    assert out == OUTCOME
    assert len(seen) == 1
    block = step_agent.GOLDEN_CASES_FENCED.findall(out["artifacts"]["artifact_md"])[-1]
    assert len(json.loads(block)["cases"]) == 3


def test_a_corrected_reply_is_accepted_on_the_retry(agent):
    replies, seen = agent
    replies += [_reply(artifact_md="no cases here"), _reply()]
    out = step_agent._execute_golden_cases(_task())
    assert out["artifacts"]["artifact_md"] == VALID
    assert len(seen) == 2


# ---- guardrail 2: the farm reads blocks the way extractGoldenCases does ----

CASE = {"id": "a", "inputs": {}, "measure": "m", "expected": 1, "tolerance": {"abs": 0}, "source": "bond-math#accrual"}


@pytest.mark.parametrize(
    "artifact, problem",
    [
        (None, "no golden-cases block"),
        ("no block at all", "no golden-cases block"),
        ("```json\n{\"cases\": []}\n```", "no golden-cases block"),
        (_block("{not json"), "not valid JSON"),
        (_block("{}"), "has no cases"),
        (_block('{"cases": []}'), "has no cases"),
        (_block('{"cases": {"a": 1}}'), "has no cases"),
        (_block("[1]"), "has no cases"),
        (_block(json.dumps({"cases": [CASE]})) + "\n\n" + _block("{}"), "has no cases"),
    ],
)
def test_a_block_the_server_would_refuse_for_its_shape_is_refused(artifact, problem):
    assert problem in step_agent.golden_cases_block_problem(artifact)


@pytest.mark.parametrize(
    "artifact",
    [
        "## Golden cases\n\n" + _block(json.dumps({"cases": [CASE]})),
        _block("{}") + "\n\n" + _block(json.dumps({"cases": [CASE]})),
        VALID,
    ],
    ids=["valid", "last-wins", "three-cases"],
)
def test_a_valid_block_passes(artifact):
    assert step_agent.golden_cases_block_problem(artifact) is None


def test_the_regex_is_the_js_one():
    source = (REPO / "domain" / "js" / "goldenCases.js").read_text()
    assert "const FENCED = /```json golden-cases\\n([\\s\\S]*?)\\n```/g" in source
    assert step_agent.GOLDEN_CASES_FENCED.pattern == r"```json golden-cases\n([\s\S]*?)\n```"
