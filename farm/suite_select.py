"""HZ-1084: run only the test suites a change can affect.

A repo opts in with a `checks-map.json` at its root:

    {
      "version": 1,
      "run_everything": ["**/package.json", "checks-map.json", ...],
      "contract": ["domain/**", "ui/src/api/**", ...],
      "contract_suites": ["server", "ui", "e2e"],
      "lines": {"npm-test": "^npm (run )?test( |$)", "pytest": "\\bpytest\\b", ...},
      "suites": {
        "server": {"line": "npm-test", "paths": ["server/**", ...]},
        "pytest": {"line": "pytest", "paths": ["farm/**"]},
        "checks-map": {"line": "npm-test", "always": true}
      }
    }

farm/checks.py's run_checks(select_suites=True) — the implement step, its fix
rounds and pre-merge alike — asks select_for_workspace() which suites the
diff against the default branch can affect, then:

  - drops each Admin check line whose map key (`lines`, a regex searched in
    the line) has no selected suite. A line that matches no key, or more than
    one, always runs: install and lint never match, and an ambiguous line is
    never guessed at.
  - gives a kept line whose key several suites share (the `npm test` line,
    scripts/run-suites.mjs) HORIZON_SUITES, the selected suites of that key.

Fail open, always to running more: no map, a bad map, a git error, an empty
diff, a path matching `run_everything` and a path no suite claims each select
every suite, and the step log says why. Globs: `*` and `?` stay inside one
path segment, `**` crosses them (`**/x` matches `x` at any depth).
"""

import functools
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .vcs import git as vcs_git
from .workspaces import default_branch

MAP_FILE = "checks-map.json"
SUITES_ENV = "HORIZON_SUITES"
# Set to 0 in the farm's env to make every check run every suite.
KILL_SWITCH_ENV = "FARM_SUITE_SELECT"
GIT_TIMEOUT_S = 20
_SUITE_NAME = re.compile(r"^[\w.-]+$")
_FAILED_BLOCK = "Failed suites:"


class MapError(ValueError):
    """checks-map.json is unreadable or not the shape above."""


@dataclass(frozen=True)
class Suite:
    name: str
    line: str
    paths: tuple[str, ...]
    always: bool = False


@dataclass(frozen=True)
class SuiteMap:
    run_everything: tuple[str, ...]
    contract: tuple[str, ...]
    contract_suites: tuple[str, ...]
    lines: dict[str, re.Pattern]
    suites: dict[str, Suite]


@dataclass
class Selection:
    """full: every suite runs, for `reason`. Otherwise `ran` maps each
    selected suite to the path that triggered it ("always" for an always
    suite) and `skipped` each other suite to why."""

    full: bool
    reason: str
    ran: dict[str, str] = field(default_factory=dict)
    skipped: dict[str, str] = field(default_factory=dict)

    def runs(self, suite: str) -> bool:
        return self.full or suite in self.ran

    def record(self) -> dict:
        """What the check-metrics record keeps, for the manual metric."""
        return {"full": self.full, "ran": sorted(self.ran), "reason": self.reason}


@functools.lru_cache(maxsize=1024)
def glob_re(pattern) -> re.Pattern:
    if not isinstance(pattern, str) or not pattern or pattern.startswith("/"):
        raise MapError(f"bad glob {pattern!r}: a non-empty repo-relative path is expected")
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:[^/]+/)*")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("".join(out))


def _globs(raw, where: str) -> tuple[str, ...]:
    if not isinstance(raw, list):
        raise MapError(f"{where} must be a list of globs")
    for pattern in raw:
        glob_re(pattern)
    return tuple(raw)


def parse_map(data) -> SuiteMap:
    if not isinstance(data, dict) or data.get("version") != 1:
        raise MapError("expected an object with \"version\": 1")
    lines_raw = data.get("lines")
    suites_raw = data.get("suites")
    if not isinstance(lines_raw, dict) or not isinstance(suites_raw, dict) or not suites_raw:
        raise MapError("\"lines\" and \"suites\" must be non-empty objects")
    lines = {}
    for key, pattern in lines_raw.items():
        if not isinstance(pattern, str) or not pattern:
            raise MapError(f"lines.{key} must be a regex string")
        try:
            lines[key] = re.compile(pattern)
        except re.error as exc:
            raise MapError(f"lines.{key} is not a valid regex: {exc}") from None
    suites = {}
    for name, raw in suites_raw.items():
        if not _SUITE_NAME.match(name):
            raise MapError(f"bad suite name {name!r}")
        if not isinstance(raw, dict) or not isinstance(raw.get("line"), str) or raw["line"] not in lines:
            raise MapError(f"suites.{name}.line must name a key of \"lines\"")
        always = raw.get("always", False)
        if not isinstance(always, bool):
            raise MapError(f"suites.{name}.always must be true or false")
        paths = _globs(raw.get("paths", []), f"suites.{name}.paths")
        if not paths and not always:
            raise MapError(f"suites.{name} needs \"paths\" or \"always\": true")
        suites[name] = Suite(name, raw["line"], paths, always)
    contract_suites = data.get("contract_suites", [])
    if not isinstance(contract_suites, list) or any(not isinstance(s, str) or s not in suites for s in contract_suites):
        raise MapError("\"contract_suites\" must list suite names")
    return SuiteMap(
        run_everything=_globs(data.get("run_everything", []), "run_everything"),
        contract=_globs(data.get("contract", []), "contract"),
        contract_suites=tuple(contract_suites),
        lines=lines,
        suites=suites,
    )


def load_map(ws: Path) -> SuiteMap | None:
    """The workspace's map, None when it has none; MapError when it is bad."""
    path = Path(ws) / MAP_FILE
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MapError(f"{MAP_FILE} is unreadable: {exc}") from None
    return parse_map(data)


def changed_paths(ws: Path, base: str | None = None) -> list[str]:
    """Every path the workspace changed against `base` (default: its
    merge-base with origin/<default branch>): committed, uncommitted and
    untracked, deletions included. --no-renames lists a rename as its old and
    new path both, so a file moved out of a suite's tree still triggers it.
    Any git error raises."""
    if base is None:
        base = vcs_git.checks_git_lines(ws, "merge-base", f"origin/{default_branch(ws)}", "HEAD", timeout=GIT_TIMEOUT_S)[0]
    changed = vcs_git.checks_git_lines(ws, "diff", "--name-only", "--no-renames", base, "--", timeout=GIT_TIMEOUT_S)
    changed += vcs_git.checks_git_lines(ws, "ls-files", "--others", "--exclude-standard", timeout=GIT_TIMEOUT_S)
    return list(dict.fromkeys(changed))


def _first_match(globs, path: str) -> str | None:
    return next((g for g in globs if glob_re(g).fullmatch(path)), None)


def select(changed: list[str], suite_map: SuiteMap) -> Selection:
    """Which suites `changed` can affect. Precedence, first match wins:

    1. no changed path: everything runs (nothing to go on).
    2. any path matching `run_everything`: everything runs.
    3. each path is claimed by every suite whose `paths` match it, plus every
       `contract_suites` suite when it matches `contract` — contract adds to
       the suites' own claims, it never replaces them. A path nobody claims
       makes everything run.
    4. otherwise exactly the claiming suites run, with every `always` suite.
    """
    if not changed:
        return Selection(True, "the diff is empty")
    for path in changed:
        hit = _first_match(suite_map.run_everything, path)
        if hit is not None:
            return Selection(True, f"{path} matches run_everything {hit}")
    ran: dict[str, str] = {}
    for path in changed:
        claimed = [s.name for s in suite_map.suites.values() if _first_match(s.paths, path) is not None]
        if _first_match(suite_map.contract, path) is not None:
            claimed += [name for name in suite_map.contract_suites if name not in claimed]
        if not claimed:
            return Selection(True, f"no suite claims {path}")
        for name in claimed:
            ran.setdefault(name, path)
    for suite in suite_map.suites.values():
        if suite.always:
            ran.setdefault(suite.name, "always")
    skipped = {
        s.name: f"no path matches {', '.join(s.paths)}" for s in suite_map.suites.values() if s.name not in ran
    }
    ordered = {name: ran[name] for name in suite_map.suites if name in ran}
    return Selection(False, f"{len(changed)} changed path(s)", ordered, skipped)


def select_for_workspace(ws: Path, base: str | None) -> tuple[Selection, SuiteMap | None]:
    """select() on the workspace's own map and diff, failing open to a full
    run on anything it can't decide. Never raises."""
    try:
        suite_map = load_map(ws)
    except MapError as exc:
        return Selection(True, f"{MAP_FILE} is invalid: {exc}"), None
    if suite_map is None:
        return Selection(True, f"no {MAP_FILE}"), None
    try:
        changed = changed_paths(ws, base)
    except Exception as exc:  # noqa: BLE001 — any git failure is "can't tell", which runs everything
        return Selection(True, f"diff failed ({type(exc).__name__}: {str(exc).strip()[:200]})"), None
    return select(changed, suite_map), suite_map


def line_key(suite_map: SuiteMap, line: str) -> str | None:
    """The one `lines` key whose regex is found in `line`, else None (no key,
    or more than one)."""
    keys = [key for key, pattern in suite_map.lines.items() if pattern.search(line)]
    return keys[0] if len(keys) == 1 else None


def line_plan(suite_map: SuiteMap, selection: Selection, line: str) -> tuple[bool, str | None, str]:
    """(keep, HORIZON_SUITES value or None, why) for one check line."""
    key = line_key(suite_map, line)
    if key is None:
        return True, None, "always runs (no single map key)"
    names = [s.name for s in suite_map.suites.values() if s.line == key]
    chosen = [name for name in names if selection.runs(name)]
    if not chosen:
        return False, None, f"skipped — map key {key}: {', '.join(names)} not selected"
    shared = len(names) > 1 and not selection.full
    return True, (",".join(chosen) if shared else None), f"map key {key}"


def log_lines(selection: Selection) -> list[str]:
    if selection.full:
        return [f"checks: running every suite — {selection.reason}"]
    out = [f"checks: ran {name} — {path}" for name, path in selection.ran.items()]
    out += [f"checks: skipped {name} — {why}" for name, why in selection.skipped.items()]
    return out


def failed_suites(output: str) -> list[str]:
    """The names under scripts/run-suites.mjs's `Failed suites:` block."""
    lines = (output or "").splitlines()
    try:
        at = max(i for i, line in enumerate(lines) if line.strip() == _FAILED_BLOCK)
    except ValueError:
        return []
    names = []
    for line in lines[at + 1 :]:
        match = re.match(r"^\s+- (\S+)\s*$", line)
        if not match:
            break
        names.append(match.group(1))
    return names
