"""HZ-1124: each run user's Plan bundles sit in their own root,
BUNDLE_BASE/horizon-plan-<euid>, mode 0700. build() refuses a root that is a
symlink, not a directory, another user's or open to others; the sweep and
the leak check work on the caller's own root. BUNDLE_BASE is tmp_path here.

A test cannot chown, so "another user" is plan_bundle._euid patched to a
different uid: the root this process made is then not that user's."""

import json
import os
import stat
import time

import pytest

from farm import plan_bundle, step_agent
from farm.agent_runner import AgentError
from farm.tests.test_plan_kind import INVENTORY, hubs, inventory_body, plan_task, stub  # noqa: F401 (hubs is a fixture)

SCOPE = {"repos": [{"repo": "acme/api", "default_branch": "main", "last_check": {"status": "none"}}], "out_of_scope": ["acme/secret"]}


@pytest.fixture
def base(tmp_path, monkeypatch):
    monkeypatch.setattr(plan_bundle, "BUNDLE_BASE", tmp_path)
    return tmp_path


def _mode(path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


def _bundle(root, item="p-1"):
    return plan_bundle.Bundle(root / item, {}, (), {}, {})


# ---- metric 1: one root per run user ----


def test_two_users_resolve_to_two_roots(base):
    assert plan_bundle.bundle_root(1001) != plan_bundle.bundle_root(1002)
    assert plan_bundle.bundle_root(1001) == base / "horizon-plan-1001"
    assert plan_bundle.bundle_root() == base / f"horizon-plan-{os.geteuid()}"


# ---- metric 2: made 0700; a symlinked, foreign or open root is refused ----


def test_build_makes_the_root_0700(hubs):
    bundle = plan_bundle.build("p-1", SCOPE)
    try:
        assert bundle.root.parent == plan_bundle.bundle_root()
        assert _mode(bundle.root.parent) == 0o700
    finally:
        plan_bundle.remove(bundle)


def test_a_symlinked_root_is_refused(base):
    elsewhere = base / "elsewhere"
    elsewhere.mkdir(mode=0o700)
    plan_bundle.bundle_root().symlink_to(elsewhere)
    with pytest.raises(AgentError, match=r"not private \(it is not a real directory\)"):
        plan_bundle.build("p-1", SCOPE)
    assert list(elsewhere.iterdir()) == []


def test_a_root_owned_by_another_user_is_refused(base, monkeypatch):
    other = os.geteuid() + 1
    monkeypatch.setattr(plan_bundle, "_euid", lambda: other)
    # Already there, made by this process's real user: not `other`'s.
    os.mkdir(plan_bundle.bundle_root(), 0o700)
    with pytest.raises(AgentError, match=r"not private \(it is owned by another user\)") as exc:
        plan_bundle.build("p-1", SCOPE)
    assert str(os.geteuid()) not in str(exc.value)
    assert list(plan_bundle.bundle_root().iterdir()) == []


@pytest.mark.parametrize("mode", [0o755, 0o710])
def test_a_root_others_can_open_is_refused(base, mode):
    root = plan_bundle.bundle_root()
    root.mkdir()
    os.chmod(root, mode)
    with pytest.raises(AgentError, match=r"not private \(other users can open it\)"):
        plan_bundle.build("p-1", SCOPE)


def test_a_root_that_is_a_file_is_refused(base):
    plan_bundle.bundle_root().write_text("x")
    with pytest.raises(AgentError, match="not a real directory"):
        plan_bundle.build("p-1", SCOPE)


# ---- metric 3: the leak check ----


def test_the_leak_check_flags_another_items_bundle_and_any_other_users_root(base):
    own_root = plan_bundle.bundle_root()
    bundle = _bundle(own_root)
    other = plan_bundle.bundle_root(os.geteuid() + 1)
    flagged = {
        f"see {own_root}/p-2/acme__api/x.py": ["another item's bundle"],
        f"see {other}/p-1/acme__api": ["another user's bundle root"],
        f"see {other}": ["another user's bundle root"],
        f"see {base}/horizon-plan/ggs-1": ["another user's bundle root"],
    }
    for text, kinds in flagged.items():
        assert plan_bundle.leaked_paths(text, bundle) == kinds, text
    clean = (
        f"read {own_root}/p-1/acme__api/src/api.py and {own_root}/p-1/_refs/acme__api",
        f"the db sits at {base}/horizon-plan-change-set-ab12/test.db",
        f"and {base}/horizon-plan-1001x/y",
    )
    for text in clean:
        assert plan_bundle.leaked_paths(text, bundle) == [], text


# ---- guardrail 1: a day-old bundle is still swept, in the caller's root only ----


def test_a_day_old_bundle_is_swept_from_the_callers_root_only(hubs):
    own_root = plan_bundle.bundle_root()
    own_root.mkdir(mode=0o700)
    stale, fresh = own_root / "p-old", own_root / "p-new"
    other_stale = plan_bundle.bundle_root(os.geteuid() + 1) / "p-old"
    for path in (stale, fresh, other_stale):
        path.mkdir(parents=True)
    day_ago = time.time() - plan_bundle.BUNDLE_MAX_AGE_S - 60
    for path in (stale, other_stale):
        os.utime(path, (day_ago, day_ago))
    bundle = plan_bundle.build("p-1", SCOPE)
    plan_bundle.remove(bundle)
    assert not stale.exists()
    assert fresh.exists() and other_stale.exists()


# ---- metric 5 (automated stand-in): Inventory runs past a legacy shared root ----


def test_inventory_finishes_with_a_legacy_root_present_and_after_tmp_is_cleaned(hubs, monkeypatch):
    legacy = hubs / "horizon-plan" / "p-447"
    legacy.mkdir(parents=True)
    os.chmod(legacy, 0o500)
    os.chmod(legacy.parent, 0o500)
    try:
        for _ in range(2):
            calls = stub(monkeypatch, inventory_body)
            result = step_agent.execute(plan_task(INVENTORY))
            assert json.loads(json.dumps(result))["summary"]
            assert calls[0]["cwd"] == str(plan_bundle.bundle_root() / "p-447")
            assert _mode(plan_bundle.bundle_root()) == 0o700
            assert legacy.is_dir() and _mode(legacy) == 0o500
            # /tmp cleaned between runs: the next build makes the root again.
            os.rmdir(plan_bundle.bundle_root())
    finally:
        os.chmod(legacy.parent, 0o700)
        os.chmod(legacy, 0o700)
