"""Model-unavailable fallback in run_agent: a model that does not exist on
this box must fall back to the next candidate instead of pausing the item.

Fake modules are registered under the REAL provider names, so _model_for
and the real catalogue drive the candidate order — the test proves the
dispatcher, not a fabricated catalogue.
"""

import types

import pytest

from farm import agent_runner
from farm.providers.base import AgentError, AgentModelUnavailableError


def _fake_provider(run):
    def assert_subscription_auth():
        pass

    return types.SimpleNamespace(
        SUPPORTS_RESUME=True,
        assert_subscription_auth=assert_subscription_auth,
        run=run,
    )


def test_model_unavailable_falls_back_to_next_provider(monkeypatch):
    calls = []

    def fail_muse(prompt, **kwargs):
        calls.append(("muse", kwargs.get("model")))
        raise AgentModelUnavailableError("model 'muse-spark-1.3-contributor' does not exist or you lack access")

    def succeed_claude(prompt, **kwargs):
        calls.append(("claude", kwargs.get("model")))
        return {"result": "ok", "session_id": "new-session"}

    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(fail_muse))
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(succeed_claude))
    monkeypatch.setenv("FARM_PROVIDER", "muse")

    reply = agent_runner.run_agent("prompt", agent="eng", provider="muse")

    # Muse's other declared models fail the same way in the fake, so the
    # retry walks them before reaching Claude; the reply must come from
    # Claude, with Claude's model, after at least one Muse attempt.
    assert reply["result"] == "ok"
    assert reply["provider"] == "claude"
    assert reply["model"] == "claude-opus-5-5"
    assert calls[0][0] == "muse"
    assert calls[-1] == ("claude", "claude-opus-5-5")


def test_model_unavailable_locked_step_stays_on_same_provider(monkeypatch):
    calls = []

    def run_claude(prompt, **kwargs):
        calls.append(kwargs.get("model"))
        if kwargs.get("model") == "claude-opus-5-5":
            raise AgentModelUnavailableError("model 'claude-opus-5-5' not found")
        return {"result": "ok", "session_id": "new-session"}

    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(run_claude))
    monkeypatch.setenv("FARM_PROVIDER", "claude")

    reply = agent_runner.run_agent("prompt", agent="eng", provider="claude", provider_locked=True)

    assert reply["result"] == "ok"
    assert reply["provider"] == "claude"
    # The second Claude model in the catalogue, never a different provider.
    assert reply["model"] == "claude-sonnet-5-5"
    assert calls == ["claude-opus-5-5", "claude-sonnet-5-5"]


def test_generic_error_does_not_fall_back(monkeypatch):
    calls = []

    def fail(prompt, **kwargs):
        calls.append(1)
        raise AgentError("boom")

    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(fail))
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(lambda p, **k: {"result": "ok"}))
    monkeypatch.setenv("FARM_PROVIDER", "muse")

    with pytest.raises(AgentError, match="boom"):
        agent_runner.run_agent("prompt", agent="eng", provider="muse")

    assert len(calls) == 1


def test_all_candidates_unavailable_raises_the_last_error(monkeypatch):
    def fail(prompt, **kwargs):
        raise AgentModelUnavailableError("model does not exist")

    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(fail))
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(fail))
    monkeypatch.setenv("FARM_PROVIDER", "muse")

    with pytest.raises(AgentModelUnavailableError, match="does not exist"):
        agent_runner.run_agent("prompt", agent="eng", provider="muse")


# ---- HZ-1024: skip providers the box can't run ----

SKIP_LINE = "[agent_runner] model unavailable: skipped "


def _skip_lines(capsys) -> list[str]:
    return [line for line in capsys.readouterr().out.splitlines() if line.startswith(SKIP_LINE)]


def _refusing(calls, provider, ok_models=()):
    def run(prompt, **kwargs):
        calls.append((provider, kwargs.get("model")))
        if kwargs.get("model") in ok_models:
            return {"result": "ok", "session_id": "new-session"}
        raise AgentModelUnavailableError(f"model {kwargs.get('model')!r} does not exist")

    return run


def test_flag_set_muse_off_never_invokes_muse_and_logs_one_skip(monkeypatch, capsys):
    monkeypatch.setenv("HORIZON_CHAIN_SKIP_UNAVAILABLE", "1")
    monkeypatch.setenv("HORIZON_PROVIDERS_OFF", "muse")
    calls = []
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(_refusing(calls, "claude", {"claude-haiku-4-5-20251001"})))
    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(_refusing(calls, "muse")))

    reply = agent_runner.run_agent("prompt", agent="eng", provider="claude", model_choice="claude-opus-5-5")

    # The next candidate that is on, each time: Claude's own models in order.
    assert reply["provider"] == "claude"
    assert reply["model"] == "claude-haiku-4-5-20251001"
    assert calls == [("claude", "claude-opus-5-5"), ("claude", "claude-sonnet-5-5"), ("claude", "claude-haiku-4-5-20251001")]
    assert _skip_lines(capsys) == [SKIP_LINE + "muse (listed in HORIZON_PROVIDERS_OFF)"], "one line per provider, not per model or retry"


def test_flag_set_muse_off_exhausted_claude_reraises_instead_of_trying_muse(monkeypatch, capsys):
    calls = []
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(_refusing(calls, "claude")))
    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(_refusing(calls, "muse")))

    # Unset: today's walk reaches Muse once Claude's models are spent.
    with pytest.raises(AgentModelUnavailableError):
        agent_runner.run_agent("prompt", agent="eng", provider="claude", model_choice="claude-opus-5-5")
    assert any(p == "muse" for p, _ in calls)
    assert _skip_lines(capsys) == []

    calls.clear()
    monkeypatch.setenv("HORIZON_CHAIN_SKIP_UNAVAILABLE", "1")
    monkeypatch.setenv("HORIZON_PROVIDERS_OFF", "muse")
    with pytest.raises(AgentModelUnavailableError, match="claude-haiku"):
        agent_runner.run_agent("prompt", agent="eng", provider="claude", model_choice="claude-opus-5-5")
    assert [p for p, _ in calls] == ["claude"] * 3
    assert _skip_lines(capsys) == [SKIP_LINE + "muse (listed in HORIZON_PROVIDERS_OFF)"]


def test_flag_set_locked_step_whose_provider_is_off_reraises_the_original_error(monkeypatch, capsys):
    monkeypatch.setenv("HORIZON_CHAIN_SKIP_UNAVAILABLE", "1")
    monkeypatch.setenv("HORIZON_PROVIDERS_OFF", "claude")
    calls = []
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(_refusing(calls, "claude")))
    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(_refusing(calls, "muse", {"muse-spark-1.3"})))

    with pytest.raises(AgentModelUnavailableError, match="claude-opus-5-5"):
        agent_runner.run_agent("prompt", agent="eng", provider="claude", model_choice="claude-opus-5-5", provider_locked=True)

    assert calls == [("claude", "claude-opus-5-5")], "no other model, and never another provider"
    assert _skip_lines(capsys) == [SKIP_LINE + "claude (listed in HORIZON_PROVIDERS_OFF)"]


def _walk(head_provider, head_model, provider_locked):
    """Every candidate _next_unavailable_candidate hands out, in order, as
    run_agent's retries would see them."""
    tried = frozenset({(head_provider, head_model)})
    order = []
    while (nxt := agent_runner._next_unavailable_candidate(head_provider, head_model, provider_locked, tried)) is not None:
        order.append(nxt)
        tried |= {nxt}
    return order


@pytest.mark.parametrize("head", [("claude", "claude-opus-5-5"), ("muse", "muse-spark-1.3")])
@pytest.mark.parametrize("locked", [False, True])
def test_flag_unset_off_list_changes_nothing(monkeypatch, capsys, head, locked):
    baseline = _walk(*head, locked)
    monkeypatch.setenv("HORIZON_PROVIDERS_OFF", "muse")
    assert _walk(*head, locked) == baseline
    assert _skip_lines(capsys) == []


def test_skip_lines_name_env_variables_never_values_or_paths(monkeypatch, capsys):
    monkeypatch.setenv("FARM_MUSE_BIN", "/tmp/hz1024-secret-bin")
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_hz1024dummytoken")
    monkeypatch.setenv("HORIZON_CHAIN_SKIP_UNAVAILABLE", "1")
    monkeypatch.setenv("HORIZON_PROVIDERS_OFF", "muse")
    calls = []
    monkeypatch.setitem(agent_runner._PROVIDERS, "claude", _fake_provider(_refusing(calls, "claude")))
    monkeypatch.setitem(agent_runner._PROVIDERS, "muse", _fake_provider(_refusing(calls, "muse")))

    with pytest.raises(AgentModelUnavailableError):
        agent_runner.run_agent("prompt", agent="eng", provider="claude", model_choice="claude-opus-5-5")

    lines = _skip_lines(capsys)
    assert lines
    for line in lines:
        assert "hz1024-secret-bin" not in line
        assert "ghp_hz1024dummytoken" not in line
        assert "/" not in line
        assert "HORIZON_PROVIDERS_OFF" in line
