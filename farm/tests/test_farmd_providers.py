"""HZ-1046: GET /farm/providers, Farm health's Agent models section — which
providers farmd can run, by fixed reasons only, and the order a default call
walks after a model-unavailable refusal. Read-only: path lookups and env
reads, no subprocess, no "model unavailable" log line, never a 500.

The no-raise contract is the function's own: provider_overview() answers
{"error": "providers unavailable"} rather than raising, and the route wraps
it once more."""

from pathlib import Path

import pytest

from domain.py import provider_registry
from domain.py import providers as domain_providers

from farm import agent_runner, farmd
from farm.providers import muse

REPO = Path(__file__).resolve().parents[2]
MODELS_JS = REPO / "server" / "src" / "farmHealthModels.js"
REAL_RESOLVES = muse._resolves


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in (
        provider_registry.PROVIDERS_OFF_ENV,
        provider_registry.CHAIN_SKIP_ENV,
        domain_providers.DEFAULT_PROVIDER_ENV,
        "FARM_PROVIDER",
        agent_runner.MODEL_OVERRIDE_ENV,
    ):
        monkeypatch.delenv(name, raising=False)
    # Muse runs here unless a test says otherwise.
    monkeypatch.setattr(muse, "_resolves", lambda: True)


@pytest.fixture
def no_subprocess(monkeypatch):
    calls = []

    def refuse(*args, **kwargs):
        calls.append(args)
        raise AssertionError("/farm/providers must never start a process")

    monkeypatch.setattr("subprocess.run", refuse)
    monkeypatch.setattr("subprocess.Popen", refuse)
    return calls


def _client():
    from fastapi.testclient import TestClient

    return TestClient(farmd.app, client=("127.0.0.1", 50000))


def _hand_walk() -> list[str]:
    """run_agent()'s own recursion after a refusal on every model: the next
    candidate from the model just tried, with tried and skipped folded in."""
    provider = domain_providers.DEFAULT_PROVIDER
    model = agent_runner.resolve_model("eng")
    order, tried = [(provider, model)], frozenset({(provider, model)})
    while True:
        skipped: set = set()
        nxt = agent_runner._next_unavailable_candidate(provider, model, False, tried, skipped=skipped)
        if nxt is None:
            return [f"{p}:{m}" for p, m in order]
        tried = tried | skipped | {nxt}
        order.append(nxt)
        provider, model = nxt


def test_the_route_answers_every_provider_in_catalogue_order(no_subprocess):
    res = _client().get("/farm/providers")
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"chainSkip", "providers", "modelFallback"}
    assert body["chainSkip"] is False
    assert [p["name"] for p in body["providers"]] == list(domain_providers.PROVIDERS)
    claude = body["providers"][0]
    assert claude == {"name": "claude", "state": "on", "reason": None, "enforcesDenyRules": True, "readsAddDirs": True, "readsPluginDirs": True}
    assert body["providers"][1]["readsAddDirs"] is False
    assert no_subprocess == []


def test_a_provider_listed_in_horizon_providers_off_reads_off(monkeypatch, no_subprocess):
    monkeypatch.setenv(provider_registry.PROVIDERS_OFF_ENV, "muse")
    by_name = {p["name"]: p for p in agent_runner.provider_overview()["providers"]}
    assert by_name["muse"]["state"] == "off"
    assert by_name["muse"]["reason"] == provider_registry.REASON_LISTED_OFF
    assert by_name["claude"]["state"] == "on"


def test_an_unresolved_farm_muse_bin_reads_off_with_the_fixed_sentence(monkeypatch, tmp_path, no_subprocess):
    monkeypatch.setattr(muse, "_resolves", REAL_RESOLVES)  # look the binary up for real
    missing = str(tmp_path / "no-such-muse-hz1046")
    monkeypatch.setattr(muse, "FARM_MUSE_BIN", missing)
    body = agent_runner.provider_overview()
    muse_row = next(p for p in body["providers"] if p["name"] == "muse")
    assert muse_row["state"] == "off"
    assert muse_row["reason"] == muse.MUSE_OFF_REASON
    assert missing not in str(body)


def test_the_route_answers_an_error_body_and_never_500s(monkeypatch):
    def boom():
        raise RuntimeError("disk on fire /home/ubuntu")

    monkeypatch.setattr(farmd, "provider_overview", boom)
    res = _client().get("/farm/providers")
    assert res.status_code == 200
    assert res.json() == {"error": "providers unavailable"}


def test_provider_overview_does_not_raise_when_the_default_provider_cannot_be_read(monkeypatch):
    def boom():
        raise RuntimeError("config gone")

    monkeypatch.setattr(agent_runner.config, "default_provider", boom)
    assert agent_runner.provider_overview() == {"error": agent_runner.PROVIDERS_UNAVAILABLE}


@pytest.mark.parametrize("skip", [False, True], ids=["chain-skip-unset", "chain-skip-set"])
@pytest.mark.parametrize("muse_off", [False, True], ids=["muse-on", "muse-listed-off"])
def test_model_fallback_is_the_walk_from_the_default_head(skip, muse_off, monkeypatch, no_subprocess):
    if skip:
        monkeypatch.setenv(provider_registry.CHAIN_SKIP_ENV, "1")
    if muse_off:
        monkeypatch.setenv(provider_registry.PROVIDERS_OFF_ENV, "muse")
    fallback = agent_runner.provider_overview()["modelFallback"]
    assert fallback == _hand_walk()
    # Entry 0 is the head: the default provider and a plain call's model there.
    assert fallback[0] == f"{domain_providers.DEFAULT_PROVIDER}:{agent_runner.resolve_model('eng')}"
    selectable = [f"{name}:{m['id']}" for name, entry in domain_providers.PROVIDERS.items() for m in entry["models"] if m.get("selectable")]
    expected = [c for c in selectable if not (skip and muse_off and c.startswith("muse:"))]
    assert sorted(fallback) == sorted(expected)
    assert no_subprocess == []


def test_model_fallback_is_capped_at_30(monkeypatch):
    count = iter(range(1000))
    monkeypatch.setattr(agent_runner, "_next_unavailable_candidate", lambda *a, **k: ("claude", f"model-{next(count)}"))
    fallback = agent_runner.provider_overview()["modelFallback"]
    assert len(fallback) == agent_runner.MODEL_FALLBACK_CAP == 30


def test_the_walk_logs_no_model_unavailable_line(monkeypatch, capsys):
    monkeypatch.setenv(provider_registry.CHAIN_SKIP_ENV, "1")
    monkeypatch.setenv(provider_registry.PROVIDERS_OFF_ENV, "muse")
    body = agent_runner.provider_overview()
    assert not any(c.startswith("muse:") for c in body["modelFallback"])
    assert "model unavailable" not in capsys.readouterr().out
    # The quiet walk ends with the call: a real refusal still logs.
    agent_runner._next_unavailable_candidate("claude", "claude-opus-5-5", False, frozenset(), skipped=set())
    assert "model unavailable: skipped muse" in capsys.readouterr().out


def test_the_server_knows_the_muse_off_sentence_verbatim():
    # server/src/farmHealthModels.js shows farmd's reason only when it is one
    # of KNOWN_FARM_REASONS; REASON_LISTED_OFF is imported there, Muse's is copied.
    assert f"MUSE_OFF_REASON = '{muse.MUSE_OFF_REASON}'" in MODELS_JS.read_text()
