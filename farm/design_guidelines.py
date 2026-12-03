"""HZ-980: a project's design guidelines, farm/projects/<slug>/design.md.

A project with a web UI can keep a one-screen file of its UI conventions —
Principles, Tokens and Core components — beside its steps.json. The agents
that design, build or review its screens get it in their prompt ("Design the
screens", "Specialist agent implements" and both passes of "Automated review
(code + QA)"); the reviews are also told to check the change against its
Principles. A project without the file gets nothing, so its prompts are
byte-identical to before.

The file is found by the dispatched project's name alone, through slugify,
under PROJECTS_DIR — never a path the item, repo or prompt supplies. A tenant
project never gets one. It is read with the rules files' cap; an oversized
file, or one that carries a credential, is dropped whole and logged, never
truncated.
"""

from pathlib import Path

from .config import slugify
from .credentials import is_tenant_project
from .rules import _read_capped, lint_rules

FILE = "design.md"
PROJECTS_DIR = Path(__file__).parent / "projects"


def _slug(project) -> str:
    name = project.get("name") if isinstance(project, dict) else None
    return slugify(name) if isinstance(name, str) else ""


def path(project, root: Path | None = None) -> Path | None:
    """farm/projects/<slug>/design.md for a task's project ({"name", ...} off
    the dispatch payload), or None: no name, a tenant project, no such file,
    or a path that resolves outside the projects dir."""
    slug = _slug(project)
    if not slug or is_tenant_project(project):
        return None
    base = root or PROJECTS_DIR
    candidate = base / slug / FILE
    try:
        if not candidate.resolve().is_relative_to(base.resolve()):
            return None
    except OSError:
        return None
    return candidate if candidate.is_file() else None


def text(project, root: Path | None = None) -> str:
    """The file's text, or '' when there is none or it is dropped (over the
    cap, not UTF-8, or carrying a credential pattern). Never raises."""
    found = path(project, root)
    if found is None:
        return ""
    body = _read_capped(found)
    leaks = lint_rules(body)
    if leaks:
        print(f"design_guidelines: WARNING {found} matches {', '.join(leaks)} — dropped", flush=True)
        return ""
    return body


def section(project, *, review: bool, root: Path | None = None) -> str:
    """The `## Design guidelines` block a prompt carries, or '' when the
    project has no usable file. With `review`, it ends with the line telling
    the reviewer to check the change against the Principles."""
    body = text(project, root)
    if not body:
        return ""
    slug = _slug(project)
    lines = [
        f"## Design guidelines ({slug})",
        f"The project's UI conventions, from `farm/projects/{slug}/{FILE}`. Follow them for any screen you "
        "design or build, and reuse the tokens and components they list.",
        "",
        body,
    ]
    if review:
        lines += [
            "",
            "Check the change against the **Principles** above. Report each breach the change introduces as a "
            "finding that names the principle. Leave screens the change does not touch alone.",
        ]
    return "\n".join(lines)
