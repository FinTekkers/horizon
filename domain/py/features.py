"""The farm's one view of "which optional features does this box have, and why
is each on or off" (HZ-1021).

This module READS domain/features.json at import. domain/js/features.js is its
JS twin, and domain/fixtures/features-cases.json drives both
(farm/tests/test_features_fixtures.py and
server/test/domain-features-cases.test.mjs), so a rule or a reason string
cannot drift between farmd and the server.

evaluate() takes the env as an argument and only asks whether a switch is set:
a switch's VALUE never enters a state or a reason. read_switch() is the one
place in domain/py that reads the process env, and only for code that needs
the value to act on it (farm/design_backend.py's chosen()); it never feeds a
Farm health row.

_SOURCE_PATH is derived from __file__, never from the process's cwd: farm agents
run inside workspace clones, not from the repo root
(farm/tests/test_domain_import.py asserts that).
"""

import json
import os
import re
from pathlib import Path

_SOURCE_PATH = Path(__file__).resolve().parent.parent / "features.json"

_SWITCH_SHAPE = re.compile(r"^[A-Z][A-Z0-9_]*$")
_PROCESSES = ("farmd", "server")


def _validate_source(data: object, source: str) -> dict:
    """The rules a Draft-07 subset cannot express, kept in step with
    domain/js/features.js's assertFeaturesShape."""
    if not isinstance(data, dict) or not isinstance(data.get("features"), list):
        raise RuntimeError(f"domain/py/features.py: {source} must be a JSON object with a features array")
    homes = data.get("homes") or {}
    ids, switches = set(), set()
    for i, f in enumerate(data["features"]):
        switch = f.get("switch") if isinstance(f, dict) else None
        if not isinstance(switch, str) or not _SWITCH_SHAPE.match(switch):
            raise RuntimeError(f"domain/py/features.py: {source}: features[{i}].switch must match /{_SWITCH_SHAPE.pattern}/")
        if f.get("process") not in _PROCESSES or f.get("home") != homes.get(f.get("process")):
            raise RuntimeError(f"domain/py/features.py: {source}: features[{i}].home must be its process's home")
        if f.get("id") in ids:
            raise RuntimeError(f"domain/py/features.py: {source}: duplicate feature id {json.dumps(f.get('id'))}")
        if switch in switches:
            raise RuntimeError(f"domain/py/features.py: {source}: duplicate switch {json.dumps(switch)}")
        ids.add(f.get("id"))
        switches.add(switch)
    return data


def _load_source(path: Path) -> dict:
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"domain/py/features.py: could not load {path} ({exc})") from exc
    return _validate_source(data, str(path))


_SOURCE: dict = _load_source(_SOURCE_PATH)

FEATURES: tuple[dict, ...] = tuple(dict(f) for f in _SOURCE["features"])
DETECT_TIMEOUT_MS: int = _SOURCE["detectTimeoutMs"]
DETECT_TIMEOUT_S: float = DETECT_TIMEOUT_MS / 1000
FEATURE_HOMES: dict = dict(_SOURCE["homes"])

# A detection's failure kinds, as both runners report them.
FAILED_RAISED = "raised"
FAILED_SLOW = "slow"

STATE_ON = "on"
STATE_OFF = "off"

REASON_MAX_CHARS = 200
REASON_PENDING = "detection has not finished"
REASON_DETECTED = "detected on this box"
REASON_UNAVAILABLE = "not available on this box"
REASON_RAISED = "detect() raised an error"


def reason_switch_unset(feature: dict) -> str:
    return f"`{feature['switch']}` is not set"


def reason_slow(timeout_ms: int = DETECT_TIMEOUT_MS) -> str:
    # :g gives "2" for 2000 ms and "1.5" for 1500, as JS's String(ms / 1000) does.
    return f"detect() took longer than {timeout_ms / 1000:g} s"


def entries_for(process: str, features=FEATURES) -> list[dict]:
    return [f for f in features if f["process"] == process]


def feature_by_id(feature_id: str, features=FEATURES) -> dict:
    for f in features:
        if f["id"] == feature_id:
            return f
    raise KeyError(f"no feature {feature_id!r} in domain/features.json")


def read_switch(feature_id: str, env=os.environ, features=FEATURES) -> str:
    """The feature's switch value, stripped; "" when unset. For code that acts
    on the value. Never shown."""
    return (env.get(feature_by_id(feature_id, features)["switch"]) or "").strip()


def _capped(text, fallback: str) -> str:
    return (text.strip() if isinstance(text, str) and text.strip() else fallback)[:REASON_MAX_CHARS]


def _state_of(feature: dict, env, detection, timeout_ms: int) -> dict:
    value = env.get(feature["switch"]) if env is not None else None
    if feature["requiresSwitch"] and not (isinstance(value, str) and value.strip()):
        return {"state": STATE_OFF, "reason": _capped(reason_switch_unset(feature), "")}
    if not isinstance(detection, dict):
        return {"state": STATE_OFF, "reason": REASON_PENDING}
    if detection.get("failed") == FAILED_RAISED:
        return {"state": STATE_OFF, "reason": REASON_RAISED}
    if detection.get("failed") == FAILED_SLOW:
        return {"state": STATE_OFF, "reason": _capped(reason_slow(timeout_ms), "")}
    if detection.get("ok") is True:
        return {"state": STATE_ON, "reason": _capped(detection.get("reason"), REASON_DETECTED)}
    return {"state": STATE_OFF, "reason": _capped(detection.get("reason"), REASON_UNAVAILABLE)}


def evaluate(features, env, detections, timeout_ms: int = DETECT_TIMEOUT_MS) -> dict:
    """{id: {state, reason}} for each of `features`. `detections` is keyed by
    id: {ok, reason} from a detect, {failed: FAILED_RAISED | FAILED_SLOW} from
    the runner, or missing while detection is still running. A detection for
    an id not in `features` is ignored."""
    detections = detections if isinstance(detections, dict) else {}
    return {f["id"]: _state_of(f, env, detections.get(f["id"]), timeout_ms) for f in features}
