"""HZ-1045: the ui-verdict prompt. The outcome step (the first step) of an
item the server asks about (`ui_verdict: true`) ends with the addendum asking
for `ui_change` and `ui_reason`; the reply keeps `ui_change` only as a real
boolean. A task without the field gets exactly the prompt it got before."""

import copy
import json

import pytest

from domain.py import steps as domain_steps
from farm import step_agent

ADDENDUM = (step_agent.ROLES / step_agent.UI_VERDICT_ADDENDUM).read_text().rstrip("\n")
# Read off domain/steps.json, never typed (domain-one-declaration.test.mjs).
OUTCOME = domain_steps.STEPS[0]["label"]
METRIC = domain_steps.STEPS[1]["label"]


def _task(label: str = OUTCOME, **extra) -> dict:
    return {
        "item": {"id": "HZ-9", "title": "Board filters", "priority": "High", "desc": "Filter the board.", "kind": "change"},
        "step": {"index": 0, "label": label, "agent": "PM"},
        **extra,
    }


def _reply(**keys):
    def fake(prompt, **kwargs):
        fake.prompts.append(prompt)
        reply = {"summary": "refined the outcome", "patch": {"desc": "Filter the board by owner."}, **keys}
        return {"result": json.dumps(reply), "session_id": "s", "provider": "claude", "model": "m", "command_id": None}

    fake.prompts = []
    return fake


def test_the_outcome_step_gets_the_addendum_only_with_the_flag():
    assert step_agent.ui_verdict_section(_task(ui_verdict=True)) == ADDENDUM
    assert step_agent.ui_verdict_section(_task()) is None
    assert step_agent.ui_verdict_section(_task(ui_verdict="true")) is None


@pytest.mark.parametrize("label", [METRIC, step_agent.IMPLEMENT_LABEL, "Set guardrails"])
def test_other_steps_get_nothing_even_with_the_flag(label):
    task = _task(label, ui_verdict=True)
    assert step_agent.ui_verdict_section(task) is None
    plain = copy.deepcopy(task)
    del plain["ui_verdict"]
    assert step_agent.build_prompt(task) == step_agent.build_prompt(plain)


def test_the_pm_runner_appends_the_addendum_only_with_the_flag(monkeypatch):
    fake = _reply(ui_change=True, ui_reason="adds a filter to the Board")
    monkeypatch.setattr(step_agent, "run_agent", fake)
    asked = step_agent._execute_pm(_task(ui_verdict=True))
    plain = step_agent._execute_pm(_task())
    assert fake.prompts[0] == f"{fake.prompts[1]}\n\n{ADDENDUM}"
    assert asked["artifacts"]["ui_change"] is True
    assert asked["artifacts"]["ui_reason"] == "adds a filter to the Board"
    # Not asked: the same reply's keys never ride through.
    assert "ui_change" not in plain.get("artifacts", {})
    assert "ui_reason" not in plain.get("artifacts", {})


def test_the_addendum_asks_for_both_keys_as_json():
    assert '"ui_change": true' in ADDENDUM
    assert '"ui_change": false' in ADDENDUM
    assert '"ui_reason"' in ADDENDUM


@pytest.mark.parametrize(
    "parsed, expected",
    [
        ({"ui_change": True, "ui_reason": "adds a page"}, {"ui_change": True, "ui_reason": "adds a page"}),
        ({"ui_change": False, "ui_reason": "server only"}, {"ui_change": False, "ui_reason": "server only"}),
        ({"ui_change": True}, {"ui_change": True}),
        ({"ui_change": True, "ui_reason": 7}, {"ui_change": True}),
        ({"ui_change": "yes", "ui_reason": "x"}, {}),
        ({"ui_change": 1, "ui_reason": "x"}, {}),
        ({"ui_reason": "x"}, {}),
        ("not a dict", {}),
    ],
)
def test_reply_ui_change_keeps_only_a_real_boolean(parsed, expected):
    assert step_agent.reply_ui_change(_task(ui_verdict=True), parsed) == expected


def test_reply_ui_change_is_empty_for_a_task_that_did_not_ask():
    assert step_agent.reply_ui_change(_task(), {"ui_change": True, "ui_reason": "x"}) == {}


def test_reply_ui_change_cuts_the_reason_to_one_line_of_200_characters():
    out = step_agent.reply_ui_change(_task(ui_verdict=True), {"ui_change": True, "ui_reason": "a\nb " + "x" * 300})
    assert out["ui_reason"].startswith("a b ")
    assert len(out["ui_reason"]) == 200

