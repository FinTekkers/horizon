"""HZ-1021 metric 3 and guardrails 2 and 4, on farmd: farm/features.py.

- A detect that raises and one that hangs past the timeout both read off with
  a reason, and run_detection returns within the timeout plus 1 s.
- start_background() returns at once with a detect that never returns, so
  farmd's boot never waits on detection.
- A hung detect is never started again while its last run is alive: two
  refresh cycles leave one live thread, and the second still reads slow.
- GET /farm/features never shows a switch's value, and never 500s.
"""

import threading
import time

import pytest

from domain.py import features as domain_features
from farm import design_backend, farmd
from farm import features as farm_features

TIMEOUT_S = 1.0
SENTINEL = "LEAKCHECK_9f3"


@pytest.fixture
def release():
    """An Event a hanging detect waits on, set in teardown so no thread lingers."""
    event = threading.Event()
    yield event
    event.set()


def _client():
    from fastapi.testclient import TestClient

    return TestClient(farmd.app, client=("127.0.0.1", 50000))


def _boom():
    raise RuntimeError("probe record unreadable")


def test_a_raising_and_a_hanging_detect_read_off_within_the_timeout(release):
    entries = [{"id": "raises", "switch": "RAISES", "requiresSwitch": False}, {"id": "sleeps", "switch": "SLEEPS", "requiresSwitch": False}]
    detects = {"raises": _boom, "sleeps": lambda: release.wait(TIMEOUT_S + 5) and (True, None)}
    started = time.monotonic()
    detections = farm_features.run_detection(entries, detects, TIMEOUT_S, inflight={})
    assert time.monotonic() - started < TIMEOUT_S + 1
    assert detections == {"raises": {"failed": domain_features.FAILED_RAISED}, "sleeps": {"failed": domain_features.FAILED_SLOW}}
    states = domain_features.evaluate(entries, {}, detections, int(TIMEOUT_S * 1000))
    assert states["raises"] == {"state": "off", "reason": domain_features.REASON_RAISED}
    assert states["sleeps"] == {"state": "off", "reason": domain_features.reason_slow(int(TIMEOUT_S * 1000))}


def test_start_background_returns_at_once_with_a_never_ending_detect(release, monkeypatch):
    monkeypatch.setattr(farm_features, "_snapshot", {"features": [], "detectedAt": None})
    monkeypatch.setattr(farm_features, "_inflight", {})
    started = time.monotonic()
    thread = farm_features.start_background(interval_s=3600, detects={"design_backend": lambda: release.wait()}, timeout_s=TIMEOUT_S)
    assert time.monotonic() - started < 0.1
    assert thread.daemon
    # Before the first detection finishes, farmd says so rather than guessing.
    assert farm_features.snapshot() == {"features": [], "detectedAt": None}


def test_a_hung_detect_is_not_started_again_and_still_reads_slow(release):
    calls = []

    def hangs():
        calls.append(1)
        release.wait()
        return True, None

    entries = [{"id": "hangs"}]
    inflight = {}
    first = farm_features.run_detection(entries, {"hangs": hangs}, 0.2, inflight=inflight)
    second = farm_features.run_detection(entries, {"hangs": hangs}, 0.2, inflight=inflight)
    assert first == second == {"hangs": {"failed": domain_features.FAILED_SLOW}}
    assert len(calls) == 1
    live = [t for t in threading.enumerate() if t.name == "feature-detect-hangs" and t.is_alive()]
    assert len(live) == 1


def test_the_manifest_names_design_backends_own_switch():
    assert domain_features.feature_by_id("design_backend")["switch"] == design_backend.ENV


@pytest.mark.parametrize("value", [SENTINEL, "studio"])
def test_farm_features_never_shows_a_switch_value(value, tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.setenv(design_backend.ENV, value)
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    monkeypatch.setattr(farm_features, "_inflight", {})
    monkeypatch.setattr(farm_features, "_snapshot", {"features": [], "detectedAt": None})
    farm_features.refresh()
    res = _client().get("/farm/features")
    assert res.status_code == 200
    body = res.json()
    [row] = [r for r in body["features"] if r["id"] == "design_backend"]
    assert set(row) == {"id", "state", "reason"}
    assert row["reason"]
    assert SENTINEL not in res.text
    assert "/home/" not in res.text and "FARM_HOME" not in res.text
    if value == SENTINEL:
        assert row["state"] == "off"
    elif row["state"] == "on":
        # "studio" may appear only inside the fixed sentence.
        assert row["reason"] == "drawing with `studio`"
    else:
        assert "studio" not in res.text.replace("Meta Studio", "")


def test_a_waterfall_ending_on_horizon_pages_reads_off_naming_each_skip(tmp_path, monkeypatch):
    """HZ-1033: the feature row keeps a reason when the waterfall falls through."""
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv(design_backend.ENV, raising=False)
    monkeypatch.setattr(design_backend, "html_availability", lambda: (True, None))
    monkeypatch.setattr(design_backend.design_canvas, "tool_available", lambda: False)
    ok, reason = farm_features.detect_design_backend()
    assert ok is False
    assert reason == (
        "`claude` skipped: no Claude Design probe has run on this box; "
        "`studio` skipped: Meta Studio (`meta`) is not installed on this box"
    )


def test_a_waterfall_drawing_with_studio_reads_on(tmp_path, monkeypatch):
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.delenv(design_backend.ENV, raising=False)
    monkeypatch.setattr(design_backend.design_canvas, "tool_available", lambda: True)
    assert farm_features.detect_design_backend() == (True, "drawing with `studio`")


def test_the_route_never_500s(monkeypatch):
    def boom():
        raise RuntimeError("disk on fire")

    monkeypatch.setattr(farm_features, "snapshot", boom)
    res = _client().get("/farm/features")
    assert res.status_code == 200
    assert res.json() == {"error": "features unavailable"}
