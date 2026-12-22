"""HZ-938: which tool draws a design sub-step's round on this box.

Three tools:

- `claude`: a Claude Design project, made and updated by the agent through
  its existing Claude login (the DesignSync tool). Never ANTHROPIC_API_KEY.
  On only once `python -m farm.design_backend probe-claude` has passed on
  this box, within PROBE_MAX_AGE_S.
- `studio`: Meta Studio, farm/design_canvas.py, exactly as HO-850 built it.
- `html`: a self-contained HTML mock the farm checks, captures and stores in
  the item's design page slot (farm/visual_page.py, slot "design"); the
  server serves it sandboxed at /api/items/<id>/design-page.

resolve() is the one place a round's tool is picked. HZ-1033: with
FARM_DESIGN_BACKEND unset, a round walks WATERFALL — Claude Design, then
Studio, then a Horizon page — and uses the first tool that can run on this
box. Each tool passed over is recorded in order with a fixed skip code and
its reason (SKIP_CODES; domain/js/designCanvas.js SKIP_TEXT holds the card's
words for each code). FARM_DESIGN_BACKEND may still pin one tool: a pinned
tool that cannot run on this box (no `meta`, no fresh Claude probe) falls
back to `html`, and the round records which tool it fell back from. Only
"cannot run on this box" moves a round on: every other tool error still
fails the round. An unknown FARM_DESIGN_BACKEND is a config error, never a
fallback. resolve() only reads the stored probe: it never runs one.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from typing import NamedTuple

from domain.py import features as domain_features

from . import config, design_canvas, screenshot_runner
from .checks import scrub

ENV = "FARM_DESIGN_BACKEND"
STUDIO, CLAUDE, HTML = "studio", "claude", "html"
TOOLS = (STUDIO, CLAUDE, HTML)
# HZ-1033: the order a round tries the tools in when FARM_DESIGN_BACKEND is
# unset (domain/js/designCanvas.js DESIGN_WATERFALL).
WATERFALL = (CLAUDE, STUDIO, HTML)
CHOSEN_WATERFALL = "waterfall"
# The design system each tool draws in, recorded on every round so the owner
# can compare boxes (server/src/designRounds.js design_system).
SYSTEMS = {STUDIO: design_canvas.DESIGN_SYSTEM, CLAUDE: "claude-design", HTML: "horizon-production"}

# Each tool's first artifact line: domain/js/designCanvas.js holds the same
# constants (farm/tests/test_design_backend.py pins them equal). Studio's is
# design_canvas.format_canvas_line.
PAGE_MARKER = "**Design page:**"
PAGE_LINK_TEXT = "Open the design page"
CLAUDE_MARKER = "**Claude Design:**"
CLAUDE_LINK_TEXT = "Open the Claude Design project"
CLAUDE_HOST = "claude.ai"
CLAUDE_PROJECT_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
CLAUDE_PROJECT_RE = re.compile(CLAUDE_PROJECT_PATTERN)
CLAUDE_URL_RE = re.compile(rf"https://{re.escape(CLAUDE_HOST)}/design/p/({CLAUDE_PROJECT_PATTERN})")

PROBE_FILE = "design-claude-probe.json"
# A passing probe older than this no longer turns `claude` on: the login it
# proved may have expired since.
PROBE_MAX_AGE_S = 7 * 24 * 3600
PROBE_REASON_MAX_CHARS = 300

# HZ-1033: why the waterfall passed a tool over, by fixed code -> the tool it
# skips. domain/js/designCanvas.js SKIP_TEXT has the same codes (pinned by
# farm/tests/test_design_backend.py); the server stores and shows only codes.
SKIP_PROBE_MISSING = "claude_probe_missing"
SKIP_PROBE_UNREADABLE = "claude_probe_unreadable"
SKIP_PROBE_FAILED = "claude_probe_failed"
SKIP_PROBE_STALE = "claude_probe_stale"
SKIP_STUDIO_NOT_INSTALLED = "studio_not_installed"
SKIP_CODES = {
    SKIP_PROBE_MISSING: CLAUDE,
    SKIP_PROBE_UNREADABLE: CLAUDE,
    SKIP_PROBE_FAILED: CLAUDE,
    SKIP_PROBE_STALE: CLAUDE,
    SKIP_STUDIO_NOT_INSTALLED: STUDIO,
}
STUDIO_MISSING_REASON = "Meta Studio (`meta`) is not installed on this box"


class Resolved(NamedTuple):
    tool: str
    system: str
    # The tool the box chose when it could not run here, else None. Under the
    # waterfall: the first tool skipped, only when the round draws a Horizon
    # page.
    fallback_from: str | None
    # Why the chosen tool could not run, for the log and the artifact.
    reason: str | None
    # HZ-1033: each tool the waterfall passed over, in order: (tool, code, reason).
    skipped: tuple[tuple[str, str, str], ...] = ()
    # True when FARM_DESIGN_BACKEND is unset and the round walked WATERFALL.
    waterfall: bool = False

    def provenance(self) -> dict:
        """The result's `artifacts.design`. A pinned round's is exactly as
        before HZ-1033; a waterfall round's adds `skipped`."""
        out = {"tool": self.tool, "system": self.system, "fallback_from": self.fallback_from}
        if self.waterfall:
            out["skipped"] = [{"tool": tool, "code": code, "reason": reason} for tool, code, reason in self.skipped]
        return out


class ConfigError(ValueError):
    """FARM_DESIGN_BACKEND names no tool."""


def design_page_url(item_id: str) -> str:
    return f"/api/items/{item_id}/design-page"


def format_page_line(item_id: str, round_no: int) -> str:
    return f"{PAGE_MARKER} [{PAGE_LINK_TEXT}]({design_page_url(item_id)}) · round {round_no}"


def claude_project_url(project_id: str) -> str:
    return f"https://{CLAUDE_HOST}/design/p/{project_id}"


def claude_project_from_url(url) -> str | None:
    """The project id of a Claude Design link, or None for anything else."""
    match = CLAUDE_URL_RE.fullmatch(url) if isinstance(url, str) else None
    return match.group(1) if match else None


def format_claude_line(project_id: str, round_no: int) -> str:
    return f"{CLAUDE_MARKER} [{CLAUDE_LINK_TEXT}]({claude_project_url(project_id)}) · project `{project_id}` · round {round_no}"


def chosen() -> str | None:
    """The tool the box pins, read at call time through the feature registry
    (HZ-1021), or None when unset (the waterfall). Raises ConfigError for a
    value that is not one of TOOLS."""
    raw = domain_features.read_switch("design_backend").lower()
    if not raw:
        return None
    if raw not in TOOLS:
        raise ConfigError(f"{ENV}={raw[:40]!r} is not one of {', '.join(TOOLS)}")
    return raw


def probe_path():
    return config.farm_home() / "state" / PROBE_FILE


def read_probe() -> dict | None:
    try:
        data = json.loads(probe_path().read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _age_s(checked_at, now: datetime) -> float | None:
    if not isinstance(checked_at, str):
        return None
    try:
        at = datetime.strptime(checked_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return (now - at).total_seconds()


def claude_availability(now: datetime | None = None) -> tuple[bool, str | None]:
    """A pinned `claude`'s check (as before HZ-1033); the waterfall uses
    claude_skip()."""
    record = read_probe()
    if record is None:
        return False, "no Claude Design probe has passed on this box (run `python -m farm.design_backend probe-claude`)"
    if record.get("ok") is not True:
        reason = str(record.get("reason") or "no reason recorded")[:PROBE_REASON_MAX_CHARS]
        return False, f"the Claude Design probe failed on this box: {reason}"
    age = _age_s(record.get("checkedAt"), now or datetime.now(timezone.utc))
    if age is None or age < 0 or age > PROBE_MAX_AGE_S:
        return False, "the Claude Design probe on this box is out of date; run it again"
    return True, None


def html_availability() -> tuple[bool, str | None]:
    """A Horizon page needs the capture worker for its screenshots."""
    if not shutil.which(screenshot_runner.WORKER_CMD[0]) or not screenshot_runner.worker_installed():
        return False, f"the farm capture worker is not installed ({screenshot_runner.INSTALL_HINT})"
    return True, None


def availability(tool: str) -> tuple[bool, str | None]:
    """(whether `tool` can run on this box, why not)."""
    if tool == STUDIO:
        return (True, None) if design_canvas.tool_available() else (False, STUDIO_MISSING_REASON)
    if tool == CLAUDE:
        return claude_availability()
    if tool == HTML:
        return html_availability()
    raise ConfigError(f"unknown design tool {tool!r}")


def fallback(from_tool: str, reason: str) -> Resolved:
    return Resolved(HTML, SYSTEMS[HTML], from_tool, reason)


def skips_text(skipped) -> str:
    """The skips as one line, for the log, the artifact and Farm health."""
    return "; ".join(f"`{tool}` skipped: {reason}" for tool, _code, reason in skipped)


def _waterfall(tool: str, skipped) -> Resolved:
    skipped = tuple(skipped)
    # fallback_from keeps its HZ-938 meaning (substep_round's CHECK, the
    # server's FALLBACK_TEXT): set only for a round that ends on `html`.
    from_tool = skipped[0][0] if tool == HTML and skipped else None
    return Resolved(tool, SYSTEMS[tool], from_tool, skips_text(skipped) or None, skipped, True)


def skip_entry(tool: str, code: str, reason: str) -> tuple[str, str, str]:
    if SKIP_CODES.get(code) != tool:
        raise ValueError(f"skip code {code!r} is not one for {tool!r}")
    return (tool, code, reason)


def after_studio_missing(resolved: Resolved, reason: str) -> Resolved:
    """`meta` went missing partway into a Studio round: the round draws a
    Horizon page. A waterfall round adds Studio to its skips with the fixed
    reason (the error's own text can hold a path); a pinned one falls back as
    before."""
    if resolved.waterfall:
        return _waterfall(HTML, (*resolved.skipped, skip_entry(STUDIO, SKIP_STUDIO_NOT_INSTALLED, STUDIO_MISSING_REASON)))
    return fallback(STUDIO, reason)


def _waterfall_skip(tool: str, now: datetime | None) -> tuple[str, str] | None:
    if tool == CLAUDE:
        return claude_skip(now)
    if tool == STUDIO:
        return None if design_canvas.tool_available() else (SKIP_STUDIO_NOT_INSTALLED, STUDIO_MISSING_REASON)
    # `html` is the last step, returned even with no capture worker, as a
    # pinned `html` is: the round then fails naming why.
    return None


# HZ-1119: a tenant's round always draws a Horizon page with an agent given no
# tools: Studio and Claude Design run as the box's owner with tools.
TENANT_REASON = "tenant projects draw a Horizon page with no tools"


def tenant() -> Resolved:
    """A tenant round's tool: always `html`. Never reads FARM_DESIGN_BACKEND,
    the probe or the waterfall."""
    return Resolved(HTML, SYSTEMS[HTML], None, TENANT_REASON)


def resolve(now: datetime | None = None) -> Resolved:
    """The tool this round draws with. Raises ConfigError for a bad
    FARM_DESIGN_BACKEND. `html` that cannot run is returned as is: the round
    then fails naming why, rather than pretend. Reads only the stored probe:
    never runs one, starts `meta` or spends tokens."""
    tool = chosen()
    if tool is None:
        skipped = []
        for step in WATERFALL:
            skip = _waterfall_skip(step, now)
            if skip is None:
                return _waterfall(step, skipped)
            skipped.append((step, *skip))
        raise AssertionError("the waterfall ends on html, which never skips")
    if tool == CLAUDE:
        ok, reason = claude_availability(now)
    else:
        ok, reason = availability(tool) if tool != HTML else (True, None)
    if ok:
        return Resolved(tool, SYSTEMS[tool], None, None)
    return fallback(tool, reason or "it cannot run on this box")


# ---- HZ-969: what Farm health shows (read-only) ----

# The probe record's states, as GET /farm/design reports them.
PROBE_NONE, PROBE_PASSED, PROBE_FAILED, PROBE_UNREADABLE = "none", "passed", "failed", "unreadable"
CHOSEN_INVALID = "invalid"
INVALID_REASON = f"{ENV} is not one of {', '.join(TOOLS)}"

# A probe's reason can hold an org or account name, and scrub() only catches
# tokens, so the page only ever sees one of these fixed labels.
LABEL_LOGIN = "needs `/design-login`"
LABEL_ORG_CONFIRM = "needs an org-visibility confirmation a headless run can't give"
LABEL_API_KEY = "`ANTHROPIC_API_KEY` is set; Claude Design runs only on the farm's Claude login"
LABEL_OTHER = "failed for another reason; see the probe file on the box"
_LABELS = (
    (("authoriz",), LABEL_LOGIN),
    (("visible to your whole org", "create_project"), LABEL_ORG_CONFIRM),
    (("ANTHROPIC_API_KEY",), LABEL_API_KEY),
)


def probe_label(reason) -> str:
    """The fixed label for a probe failure's reason. Never the reason itself."""
    text = reason if isinstance(reason, str) else ""
    lowered = text.lower()
    for needles, label in _LABELS:
        if any(needle.lower() in lowered for needle in needles):
            return label
    return LABEL_OTHER


def _probe_status(now: datetime) -> dict:
    if not probe_path().exists():
        return {"state": PROBE_NONE, "checkedAt": None, "label": None, "fresh": None}
    record = read_probe()
    if record is None:
        return {"state": PROBE_UNREADABLE, "checkedAt": None, "label": None, "fresh": None}
    age = _age_s(record.get("checkedAt"), now)
    passed = record.get("ok") is True
    return {
        "state": PROBE_PASSED if passed else PROBE_FAILED,
        # Only a timestamp in the probe's own format is echoed.
        "checkedAt": record["checkedAt"] if age is not None else None,
        "label": None if passed else probe_label(record.get("reason")),
        "fresh": None if age is None else 0 <= age <= PROBE_MAX_AGE_S,
    }


def _claude_reason(probe: dict) -> str:
    """Why `claude` fell back, from the probe's state, never its raw text."""
    if probe["state"] == PROBE_NONE:
        return "no Claude Design probe has run on this box"
    if probe["state"] == PROBE_UNREADABLE:
        return "the Claude Design probe record on this box can't be read"
    if probe["state"] == PROBE_FAILED:
        return f"the Claude Design probe failed on this box: {probe['label']}"
    return "the Claude Design probe on this box is out of date; run it again"


_PROBE_SKIP_CODES = {PROBE_NONE: SKIP_PROBE_MISSING, PROBE_UNREADABLE: SKIP_PROBE_UNREADABLE, PROBE_FAILED: SKIP_PROBE_FAILED}


def claude_skip(now: datetime | None = None) -> tuple[str, str] | None:
    """HZ-1033: (skip code, reason) when the waterfall must pass Claude Design
    over, or None when the stored probe passed within PROBE_MAX_AGE_S. The
    reason is _claude_reason()'s, never the probe's own words. A passed probe
    whose time can't be read, or lies in the future, counts as out of date."""
    probe = _probe_status(now or datetime.now(timezone.utc))
    if probe["state"] == PROBE_PASSED and probe["fresh"] is True:
        return None
    return _PROBE_SKIP_CODES.get(probe["state"], SKIP_PROBE_STALE), _claude_reason(probe)


# ---- HZ-1046: every tool's availability, and whether Studio answers ----

# The cached Studio liveness answer's states (domain/js/designCanvas.js
# STUDIO_LIVENESS_TEXT has one key per state, pinned by
# farm/tests/test_design_backend.py).
STUDIO_ANSWERS = "answers"
STUDIO_REFUSED = "refused"
STUDIO_TIMED_OUT = "timeout"
STUDIO_NOT_INSTALLED = "not_installed"
STUDIO_UNCHECKED = "unchecked"
STUDIO_STATES = (STUDIO_ANSWERS, STUDIO_REFUSED, STUDIO_TIMED_OUT, STUDIO_NOT_INSTALLED, STUDIO_UNCHECKED)
STUDIO_LIVENESS_TTL_S = 300
STUDIO_LIVENESS_TIMEOUT_S = 10
LIVENESS_LOG_MAX_CHARS = 300

# {"state", "checkedAt", "at"}: the last refresh's answer, or None before one.
_liveness: dict | None = None
_liveness_lock = threading.Lock()
_liveness_thread: threading.Thread | None = None


def tool_states(now: datetime | None = None, html_ready: bool | None = None) -> list[dict]:
    """Every WATERFALL tool, in order, with whether it can run on this box
    whatever the waterfall reached, and its SKIP_CODES code when it can't.
    `html` has no code: htmlReason already says why."""
    out = []
    for tool in WATERFALL:
        if tool == HTML:
            ready = html_availability()[0] if html_ready is None else html_ready
            out.append({"tool": HTML, "available": ready, "code": None})
            continue
        skip = _waterfall_skip(tool, now)
        out.append({"tool": tool, "available": skip is None, "code": skip[0] if skip else None})
    return out


def _refresh_liveness() -> str:
    """One `meta studio.system rules` read under STUDIO_LIVENESS_TIMEOUT_S: a
    read of build rules, never a canvas write. Studio's own words go to the
    farm log only, scrubbed; the answer is one of STUDIO_STATES."""
    try:
        design_canvas.system_rules(timeout_s=STUDIO_LIVENESS_TIMEOUT_S)
        return STUDIO_ANSWERS
    except design_canvas.StudioMissing as exc:
        state, error = STUDIO_NOT_INSTALLED, exc
    except design_canvas.StudioError as exc:
        state, error = (STUDIO_TIMED_OUT if "timed out" in str(exc) else STUDIO_REFUSED), exc
    except Exception as exc:  # whatever went wrong, Studio did not answer
        state, error = STUDIO_REFUSED, exc
    print(f"[design_backend] Studio liveness: {state}: {scrub(str(error))[:LIVENESS_LOG_MAX_CHARS]}", flush=True)
    return state


def _run_liveness(refresh, clock) -> None:
    global _liveness
    try:
        state = refresh()
    except Exception:
        state = STUDIO_REFUSED
    if state not in STUDIO_STATES:
        state = STUDIO_REFUSED
    with _liveness_lock:
        _liveness = {"state": state, "checkedAt": _now(), "at": clock()}


def studio_liveness(*, start: bool = True, clock=time.time, refresh=None) -> dict:
    """{"state", "checkedAt"}: the cached answer to whether Studio answers a
    read, for Farm health only (resolve() still picks Studio on
    design_canvas.tool_available() alone). Never waits: when the cache is
    missing or older than STUDIO_LIVENESS_TTL_S, and `start` is set, it starts
    one daemon thread to refresh it — never a second while one runs — and
    answers the old value, or `unchecked`. With no `meta` on the PATH it
    answers `not_installed` and starts nothing."""
    global _liveness_thread
    if not design_canvas.tool_available():
        return {"state": STUDIO_NOT_INSTALLED, "checkedAt": None}
    with _liveness_lock:
        cached = _liveness
        stale = cached is None or clock() - cached["at"] >= STUDIO_LIVENESS_TTL_S
        running = _liveness_thread is not None and _liveness_thread.is_alive()
        if start and stale and not running:
            _liveness_thread = threading.Thread(
                target=_run_liveness, args=(refresh or _refresh_liveness, clock), name="studio-liveness", daemon=True
            )
            _liveness_thread.start()
    if cached is None:
        return {"state": STUDIO_UNCHECKED, "checkedAt": None}
    return {"state": cached["state"], "checkedAt": cached["checkedAt"]}


def status(now: datetime | None = None, *, liveness: bool = False) -> dict:
    """GET /farm/design: the pinned tool (or "waterfall"), the tool rounds use
    and each tool skipped before it (resolve() itself, so the page can't
    disagree with a round), the probe record and whether a Horizon page could
    be drawn. HZ-1046: plus every tool's availability (`tools`) and the
    cached Studio liveness answer (`studio`). Reads only: never runs the
    probe or writes a file. Only with `liveness` (the /farm/design route) may
    it start the one background `meta studio.system rules` read that
    refreshes `studio`; it never waits for it."""
    probe = _probe_status(now or datetime.now(timezone.utc))
    html_ready, html_reason = html_availability()
    body = {
        "probe": probe,
        "maxAgeS": PROBE_MAX_AGE_S,
        "htmlReady": html_ready,
        "htmlReason": html_reason,
        "tools": tool_states(now, html_ready),
        "studio": studio_liveness(start=liveness),
    }
    try:
        picked = chosen()
        resolved = resolve() if now is None else resolve(now)
    except ConfigError:
        # The raw value is never echoed.
        return {"chosen": CHOSEN_INVALID, "tool": None, "fallbackFrom": None, "skipped": [], "reason": INVALID_REASON, **body}
    reason = resolved.reason
    if resolved.fallback_from == CLAUDE and not resolved.waterfall:
        reason = _claude_reason(probe)
    skipped = [{"tool": tool, "code": code, "reason": why} for tool, code, why in resolved.skipped]
    return {
        "chosen": picked or CHOSEN_WATERFALL,
        "tool": resolved.tool,
        "fallbackFrom": resolved.fallback_from,
        "skipped": skipped,
        "reason": reason,
        **body,
    }


# ---- the Claude Design probe (run by hand on a box) ----

PROBE_PROMPT = """You are checking whether this headless session can make and update a Claude Design project.
Use only the DesignSync tool, in this order, and stop at the first step that fails:
1. list_projects.
2. create_project with the name "Horizon design probe {stamp}".
3. finalize_plan on that project with writes ["probe/index.html"] and no deletes.
4. write_files: probe/index.html with inline data "<!doctype html><html><body><p>round 1</p></body></html>".
5. finalize_plan again with the same writes, then write_files the same path with "<p>round 2</p>" in place of "<p>round 1</p>".
6. get_file probe/index.html and check it holds "round 2".
Reply with JSON only: {{"ok": true|false, "project_id": "<uuid or null>", "reason": "<the step that failed and why, or null>"}}"""


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_probe(record: dict) -> None:
    path = probe_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record, indent=2) + "\n")


def probe_claude(run=None) -> dict:
    """Asks one headless agent run, on the box's own Claude login, to make and
    update a Claude Design project, and records {ok, reason, checkedAt}
    (plus projectId on a pass) at FARM_HOME/state/design-claude-probe.json.
    Refuses with ANTHROPIC_API_KEY set, before any agent runs."""
    if os.environ.get("ANTHROPIC_API_KEY", "").strip():
        record = {"ok": False, "reason": "ANTHROPIC_API_KEY is set; Claude Design runs only on the farm's Claude login", "checkedAt": _now()}
        write_probe(record)
        return record
    from .agent_runner import parse_agent_reply

    if run is None:
        from .agent_runner import run_agent as run
    stamp = _now()
    try:
        with tempfile.TemporaryDirectory(prefix="design-claude-probe-") as cwd:
            reply = run(
                PROBE_PROMPT.format(stamp=stamp),
                agent="eng",
                step="Design the screens (probe)",
                cwd=cwd,
                max_turns=20,
                timeout_s=600,
                allowed_tools="DesignSync",
                provider="claude",
                provider_locked=True,
            )
        parsed, notes = parse_agent_reply(str((reply or {}).get("result") or ""))
    except Exception as exc:  # the probe records why, whatever it was
        parsed, notes = {"ok": False, "reason": f"{type(exc).__name__}: {exc}"}, []
    if not isinstance(parsed, dict):
        parsed = {"ok": False, "reason": "the agent answered no JSON"}
    ok = parsed.get("ok") is True and isinstance(parsed.get("project_id"), str) and bool(parsed["project_id"].strip())
    reason = None if ok else str(parsed.get("reason") or "the agent did not report a project it made and updated")
    record = {"ok": ok, "reason": None if reason is None else scrub(reason)[:PROBE_REASON_MAX_CHARS], "checkedAt": _now()}
    if ok:
        record["projectId"] = parsed["project_id"].strip()[:100]
    if notes:
        record["notes"] = [scrub(str(note))[:PROBE_REASON_MAX_CHARS] for note in notes]
    write_probe(record)
    return record


def main(argv: list[str]) -> int:
    if argv[:1] != ["probe-claude"]:
        print("usage: python -m farm.design_backend probe-claude", file=sys.stderr)
        return 2
    record = probe_claude()
    print(json.dumps(record, indent=2))
    return 0 if record["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
