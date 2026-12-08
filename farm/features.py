"""HZ-1021: farmd's half of the feature registry.

Runs each farmd feature's detect() (domain/features.json entries with process
"farmd") in the background and caches the result for GET /farm/features, which
Farm health reads. Startup never waits on it: start_background() only starts a
daemon thread. Each detect runs in its own daemon thread under one shared
deadline, so a detect that raises reads off as raised, and one that hangs reads
off as slow. A hung detect is never started again while its last run is still
alive, so a detect that never returns holds one thread, not one per refresh.

The rows carry each feature's id, state and reason only. A detect's reason is a
fixed sentence, never a switch's value or a probe's own words.
"""

from __future__ import annotations

import os
import threading
import time
from datetime import datetime, timezone
from typing import Callable

from domain.py import features as domain_features
from domain.py import providers as domain_providers

from . import design_backend
from .providers import muse

PROCESS = "farmd"
REFRESH_INTERVAL_S = 60
REASON_NO_DETECT = "no detect() is registered for it on farmd"


def detect_design_backend() -> tuple[bool, str | None]:
    """On when rounds draw with the pinned tool, or (HZ-1033) with the tool
    the waterfall reaches without falling back to a Horizon page, from the
    same status() the Design steps section shows, so the two never disagree.
    Off names why: the pinned tool's reason, or each tool skipped."""
    status = design_backend.status()
    if status["tool"] is not None and status["fallbackFrom"] is None:
        return True, f"drawing with `{status['tool']}`"
    return False, status["reason"]


DETECTS: dict[str, Callable[[], tuple[bool, str | None]]] = {
    "design_backend": detect_design_backend,
    # HZ-1022: a path lookup only, so it never starts Muse.
    "muse": muse.detect,
}

# feature id -> the thread of its last detect run, alive while that run is.
_inflight: dict[str, threading.Thread] = {}
_inflight_lock = threading.Lock()


def run_detection(entries, detects=DETECTS, timeout_s: float = domain_features.DETECT_TIMEOUT_S, inflight=None) -> dict:
    """{id: detection} for `entries`, returned within timeout_s (plus thread
    start-up). Never raises."""
    inflight = _inflight if inflight is None else inflight
    deadline = time.monotonic() + timeout_s
    results: dict[str, dict] = {}
    started: dict[str, tuple[threading.Thread, dict]] = {}
    for entry in entries:
        fid = entry["id"]
        fn = detects.get(fid)
        if fn is None:
            results[fid] = {"ok": False, "reason": REASON_NO_DETECT}
            continue
        with _inflight_lock:
            previous = inflight.get(fid)
            if previous is not None and previous.is_alive():
                results[fid] = {"failed": domain_features.FAILED_SLOW}
                continue
            box: dict = {}

            def run(fn=fn, box=box):
                try:
                    ok, reason = fn()
                    box["result"] = {"ok": ok is True, "reason": reason if isinstance(reason, str) else None}
                except Exception:
                    box["result"] = {"failed": domain_features.FAILED_RAISED}

            thread = threading.Thread(target=run, name=f"feature-detect-{fid}", daemon=True)
            inflight[fid] = thread
            thread.start()
        started[fid] = (thread, box)
    for fid, (thread, box) in started.items():
        thread.join(max(0.0, deadline - time.monotonic()))
        result = box.get("result")
        results[fid] = result if result is not None else {"failed": domain_features.FAILED_SLOW}
    return results


def provider_states(env=None, detects=DETECTS) -> dict[str, str]:
    """HZ-1023: {provider name: "on" | "off"} for each farmd feature whose id
    is a provider in domain/providers.json (Muse), detected now and in this
    thread, for farm/config.py's default_provider(). Each such detect is a
    path lookup, so a step pays nothing for it. Never raises: a detect that
    raises reads off."""
    entries = [e for e in domain_features.entries_for(PROCESS) if e["id"] in domain_providers.PROVIDERS]
    detections: dict[str, dict] = {}
    for entry in entries:
        fn = detects.get(entry["id"])
        if fn is None:
            continue
        try:
            ok, reason = fn()
            detections[entry["id"]] = {"ok": ok is True, "reason": reason if isinstance(reason, str) else None}
        except Exception:
            detections[entry["id"]] = {"failed": domain_features.FAILED_RAISED}
    states = domain_features.evaluate(entries, os.environ if env is None else env, detections)
    return {fid: s["state"] for fid, s in states.items()}


_snapshot: dict = {"features": [], "detectedAt": None}


def refresh(env=None, detects=DETECTS, timeout_s: float = domain_features.DETECT_TIMEOUT_S) -> dict:
    """Detects every farmd feature once and caches {features, detectedAt}."""
    global _snapshot
    entries = domain_features.entries_for(PROCESS)
    detections = run_detection(entries, detects, timeout_s)
    states = domain_features.evaluate(entries, os.environ if env is None else env, detections, round(timeout_s * 1000))
    _snapshot = {
        "features": [{"id": e["id"], **states[e["id"]]} for e in entries],
        "detectedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    return _snapshot


def snapshot() -> dict:
    """GET /farm/features: the last detection. Before the first one finishes,
    features is [] and detectedAt is None."""
    return {"features": [dict(row) for row in _snapshot["features"]], "detectedAt": _snapshot["detectedAt"]}


def _loop(interval_s: float, detects, timeout_s: float) -> None:
    while True:
        try:
            refresh(detects=detects, timeout_s=timeout_s)
        except Exception:
            pass  # the next tick tries again; the last snapshot stays
        time.sleep(interval_s)


def start_background(interval_s: float = REFRESH_INTERVAL_S, detects=DETECTS, timeout_s: float = domain_features.DETECT_TIMEOUT_S) -> threading.Thread:
    """Starts the detection loop in a daemon thread and returns at once."""
    thread = threading.Thread(target=_loop, args=(interval_s, detects, timeout_s), name="feature-detection", daemon=True)
    thread.start()
    return thread
