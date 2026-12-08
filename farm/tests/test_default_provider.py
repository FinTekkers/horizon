"""HZ-1023: HORIZON_DEFAULT_PROVIDER, on the farm.

- Metric 1, 3, 4 and guardrail 3: domain/fixtures/default-provider-cases.json
  runs against domain/py/providers.py's resolve_default_provider, farm/config.py's
  default_provider() and agent_runner._selected_provider (unlocked, locked,
  code-pinned and bare FARM_PROVIDER calls). server/test/domain-default-provider
  .test.mjs runs the same table against the JS twin.
- Metric 2: with the variable unset, every step in domain/steps.json resolves
  today's provider, with and without FARM_PROVIDER, and providers.json's
  default is still claude.
- Metric 4 and guardrail 4: an unknown value logs one line per process that
  names the variable and never its value.
- Guardrail 2: the env is read at call time, so only steps started after a
  change pick it up.
"""

import json
from pathlib import Path

import pytest

from domain.py import providers as domain_providers
from domain.py import steps as domain_steps
from farm import agent_runner, config
from farm import features as farm_features
from farm.providers import muse
from farm.providers.base import AgentError

DOMAIN = Path(__file__).resolve().parents[2] / "domain"
CASES = json.loads((DOMAIN / "fixtures" / "default-provider-cases.json").read_text())
SENTINEL = CASES["sentinel"]
ENV = domain_providers.DEFAULT_PROVIDER_ENV


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    monkeypatch.delenv("FARM_PROVIDER", raising=False)
    monkeypatch.setattr(config, "_unknown_default_logged", False)


def _apply(monkeypatch, case):
    for name, value in case["env"].items():
        monkeypatch.setenv(name, value)
    states = dict(case["featureStates"])
    monkeypatch.setattr(farm_features, "provider_states", lambda env=None, detects=None: dict(states))


def _expected(case):
    e = case["expect"]
    return domain_providers.DefaultProvider(e["provider"], e["reason"], e["requested"])


@pytest.mark.parametrize("case", CASES["cases"], ids=[c["name"] for c in CASES["cases"]])
def test_the_domain_resolver_answers_each_case(case):
    assert domain_providers.resolve_default_provider(case["env"], case["featureStates"]) == _expected(case)


@pytest.mark.parametrize("case", CASES["cases"], ids=[c["name"] for c in CASES["cases"]])
def test_farm_config_answers_each_case(monkeypatch, case):
    _apply(monkeypatch, case)
    assert config.default_provider() == _expected(case)


DISPATCH = [(c, d) for c in CASES["cases"] for d in c["dispatch"]]


@pytest.mark.parametrize(
    "case,row",
    DISPATCH,
    ids=[f"{c['name']} | locked={d['locked']} explicit={d['explicit']} FARM_PROVIDER={d['farmProvider']}" for c, d in DISPATCH],
)
def test_the_dispatch_chokepoint_runs_each_case(monkeypatch, case, row):
    _apply(monkeypatch, case)
    if row["farmProvider"] is not None:
        monkeypatch.setenv("FARM_PROVIDER", row["farmProvider"])
    if row["expect"] == "refused":
        with pytest.raises(AgentError, match="provider-locked"):
            agent_runner._selected_provider(row["explicit"], provider_locked=row["locked"])
    else:
        name, module = agent_runner._selected_provider(row["explicit"], provider_locked=row["locked"])
        assert name == row["expect"]
        assert module is agent_runner._PROVIDERS[row["expect"]]


def test_muse_off_comes_from_the_feature_registry_detect(monkeypatch):
    """No stub of provider_states: Muse's own registry detect reads off."""
    monkeypatch.setenv(ENV, "muse")
    monkeypatch.setattr(muse, "_resolves", lambda: False)
    assert farm_features.provider_states() == {"muse": "off"}
    assert config.default_provider() == ("claude", domain_providers.REASON_PROVIDER_OFF, "muse")
    monkeypatch.setattr(muse, "_resolves", lambda: True)
    assert config.default_provider() == ("muse", domain_providers.REASON_APPLIED, "muse")


# ---- metric 2: unset changes nothing ----


def test_unset_every_step_resolves_todays_provider_with_and_without_farm_provider(monkeypatch):
    assert domain_providers.DEFAULT_PROVIDER == "claude"
    assert json.loads((DOMAIN / "providers.json").read_text())["default"] == "claude"
    rows = [(kind, s["label"], table) for kind, table in domain_steps.FARM_VIEWS.items() for s in table]
    assert rows, "domain/steps.json has steps"
    assert any(domain_steps.provider_locked_for(table, label) for _, label, table in rows), "some step is providerLocked"
    for farm_provider in (None, "muse"):
        if farm_provider is None:
            monkeypatch.delenv("FARM_PROVIDER", raising=False)
        else:
            monkeypatch.setenv("FARM_PROVIDER", farm_provider)
        for kind, label, table in rows:
            locked = domain_steps.provider_locked_for(table, label)
            if locked and farm_provider is not None:
                with pytest.raises(AgentError, match="provider-locked"):
                    agent_runner._selected_provider(None, provider_locked=True)
                continue
            name, _ = agent_runner._selected_provider(None, provider_locked=locked)
            assert name == (farm_provider or "claude"), (kind, label)


# ---- metric 4: one log line, never the value ----


def test_an_unknown_value_logs_one_line_naming_the_variable_and_never_its_value(monkeypatch, capsys):
    monkeypatch.setenv(ENV, SENTINEL)
    assert config.default_provider().provider == "claude"
    assert config.default_provider().provider == "claude"
    out = capsys.readouterr()
    lines = [line for line in (out.out + out.err).splitlines() if line.startswith("[config]")]
    assert len(lines) == 1
    assert ENV in lines[0] and "not a known provider" in lines[0]
    assert SENTINEL not in out.out + out.err


# ---- guardrail 2: read at call time ----


def test_the_env_is_read_at_call_time_with_no_cache(monkeypatch):
    monkeypatch.setenv(ENV, "muse")
    assert config.default_provider().provider == "muse"
    monkeypatch.delenv(ENV)
    assert config.default_provider().provider == "claude"
    monkeypatch.setenv(ENV, "muse")
    assert agent_runner._selected_provider(None)[0] == "muse"


# ---- boot auth keeps Claude's check for Claude Design ----


def test_boot_auth_still_checks_claude_when_muse_is_the_default(monkeypatch):
    checked = []
    monkeypatch.setattr(agent_runner.claude, "assert_subscription_auth", lambda: checked.append("claude"))
    monkeypatch.setattr(agent_runner.muse, "assert_subscription_auth", lambda: checked.append("muse"))
    agent_runner.assert_provider_auth()
    assert checked == ["claude"]
    checked.clear()
    monkeypatch.setenv(ENV, "muse")
    agent_runner.assert_provider_auth()
    assert checked == ["muse", "claude"]
