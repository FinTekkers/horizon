"""HZ-1021 metric 5, the Python half: domain/fixtures/features-cases.json
drives domain/py/features.py here and domain/js/features.js in
server/test/domain-features-cases.test.mjs, so both readers give identical
feature -> {state, reason} maps for every env set and detection listed."""

import json
from pathlib import Path

import pytest

from domain.py import features

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
CASES = json.loads((REPO_ROOT / "domain" / "fixtures" / "features-cases.json").read_text())["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["case"] for c in CASES])
def test_fixture_case(case):
    timeout_ms = case.get("timeoutMs", features.DETECT_TIMEOUT_MS)
    assert features.evaluate(case["features"], case["env"], case["detections"], timeout_ms) == case["expect"]


def test_the_slow_reason_comes_from_the_manifest_timeout():
    assert features.reason_slow() == f"detect() took longer than {features.DETECT_TIMEOUT_MS / 1000:g} s"


def test_read_switch_strips_and_never_defaults():
    feature = features.feature_by_id("design_backend")
    assert features.read_switch("design_backend", env={feature["switch"]: "  HTML "}) == "HTML"
    assert features.read_switch("design_backend", env={}) == ""
    with pytest.raises(KeyError):
        features.read_switch("no_such_feature", env={})
