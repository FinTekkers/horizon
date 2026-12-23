"""HZ-257: farm/check_record.py names the exact commit a passing check run
tested — or nothing, on any doubt. Real git in a temp repo, no mocks except
where a git failure or timeout is the point."""

import hashlib
import os
import subprocess

import pytest

from farm import check_record, checks
from farm.checks import CHECKS_WAIVERS, run_checks


def git(ws, *args):
    return subprocess.run(["git", "-C", str(ws), *args], capture_output=True, text=True, check=True).stdout


@pytest.fixture
def repo(tmp_path):
    ws = tmp_path / "repo"
    ws.mkdir()
    git(ws, "init", "-q", "-b", "main")
    git(ws, "config", "user.email", "t@example.com")
    git(ws, "config", "user.name", "T")
    (ws / ".gitignore").write_text("ignored/\n")
    (ws / "a.txt").write_text("one\n")
    git(ws, "add", "-A")
    git(ws, "commit", "-qm", "initial")
    return ws


def commit_all(ws):
    git(ws, "add", "-A")
    git(ws, "commit", "-qm", "work")
    return git(ws, "rev-parse", "HEAD").strip()


def quiet(*_):
    pass


def test_the_commit_of_exactly_the_snapshot_tree_is_the_passed_sha(repo):
    (repo / "a.txt").write_text("two\n")
    (repo / "new.txt").write_text("added\n")
    (repo / "ignored").mkdir()
    (repo / "ignored" / "build.out").write_text("artifact\n")  # ignored: not part of the tree either way
    tree = check_record.snapshot_tree(repo, quiet)
    sha = commit_all(repo)
    assert check_record.passed_sha(repo, tree, quiet) == sha


def test_a_tracked_edit_after_the_snapshot_reports_nothing(repo):
    (repo / "a.txt").write_text("two\n")
    tree = check_record.snapshot_tree(repo, quiet)
    (repo / "a.txt").write_text("rewritten by a formatter during the checks\n")
    commit_all(repo)
    assert check_record.passed_sha(repo, tree, quiet) is None


def test_a_new_untracked_file_after_the_snapshot_reports_nothing(repo):
    (repo / "a.txt").write_text("two\n")
    tree = check_record.snapshot_tree(repo, quiet)
    (repo / "left-behind.log").write_text("a check wrote this\n")
    commit_all(repo)
    assert check_record.passed_sha(repo, tree, quiet) is None


def test_the_snapshot_leaves_the_real_index_and_status_byte_identical(repo):
    (repo / "a.txt").write_text("staged change\n")
    git(repo, "add", "a.txt")
    (repo / "a.txt").write_text("staged change\nplus an unstaged one\n")
    (repo / "untracked.txt").write_text("untracked\n")
    status_before = git(repo, "status", "--porcelain")
    cached_before = git(repo, "diff", "--cached")
    assert check_record.snapshot_tree(repo, quiet)
    assert git(repo, "status", "--porcelain") == status_before
    assert git(repo, "diff", "--cached") == cached_before


def test_a_git_error_means_no_snapshot_and_no_sha(tmp_path):
    not_a_repo = tmp_path / "plain"
    not_a_repo.mkdir()
    assert check_record.snapshot_tree(not_a_repo, quiet) is None
    assert check_record.passed_sha(not_a_repo, "f" * 40, quiet) is None
    assert check_record.passed_sha(not_a_repo, None, quiet) is None


def test_a_git_timeout_means_no_snapshot_and_the_bound_is_at_most_10s(repo, monkeypatch):
    seen = []

    def hung(cmd, *, timeout=None, **_kwargs):
        seen.extend([timeout])
        raise subprocess.TimeoutExpired(cmd, timeout)

    monkeypatch.setattr(check_record.subprocess, "run", hung)
    assert check_record.snapshot_tree(repo, quiet) is None
    assert check_record.SNAPSHOT_TIMEOUT_S <= 10
    assert seen and all(t <= 10 for t in seen)


def test_the_snapshot_temp_index_is_removed(repo, tmp_path, monkeypatch):
    monkeypatch.setattr(check_record.tempfile, "tempdir", str(tmp_path / "tmp"))
    (tmp_path / "tmp").mkdir()
    check_record.snapshot_tree(repo, quiet)
    assert list((tmp_path / "tmp").iterdir()) == []


# ---- HZ-1129: the throwaway index is seeded from a copy of the real one ----


def read_tree_plus_add_all(ws, tmp_path):
    """Today's tree, built by hand: read-tree HEAD + add -A in a temp index."""
    env = {**os.environ, "GIT_INDEX_FILE": str(tmp_path / "expected-index")}
    for args in (("read-tree", "HEAD"), ("add", "-A")):
        subprocess.run(["git", "-C", str(ws), *args], check=True, capture_output=True, env=env)
    return subprocess.run(
        ["git", "-C", str(ws), "write-tree"], check=True, capture_output=True, text=True, env=env
    ).stdout.strip()


def record_git_calls(monkeypatch):
    """Pass every check_record git call through, recording (argv, env)."""
    calls = []
    real_run = subprocess.run

    def recording(cmd, *args, **kwargs):
        calls.append((list(cmd), kwargs.get("env")))
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(check_record.subprocess, "run", recording)
    return calls


def ran(calls, sub):
    return [argv for argv, _env in calls if sub in argv]


def dirty(ws):
    (ws / "b.txt").write_text("bee\n")
    commit_all(ws)
    (ws / "a.txt").write_text("modified\n")
    (ws / "new.txt").write_text("untracked\n")
    (ws / "b.txt").unlink()
    (ws / "ignored").mkdir()
    (ws / "ignored" / "x").write_text("ignored\n")


def worktree_digest(ws):
    return {
        str(p.relative_to(ws)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(ws.rglob("*"))
        if p.is_file() and ".git" not in p.relative_to(ws).parts
    }


def test_a_seeded_snapshot_matches_read_tree_plus_add_all(repo, tmp_path):
    dirty(repo)
    expected = read_tree_plus_add_all(repo, tmp_path)
    assert check_record.snapshot_tree(repo, quiet) == expected
    assert expected != git(repo, "rev-parse", "HEAD^{tree}").strip()


def test_a_file_staged_then_edited_again_matches_read_tree_plus_add_all(repo, tmp_path):
    (repo / "a.txt").write_text("staged\n")
    git(repo, "add", "a.txt")
    (repo / "a.txt").write_text("staged\nthen edited again\n")
    expected = read_tree_plus_add_all(repo, tmp_path)
    assert check_record.snapshot_tree(repo, quiet) == expected


def test_a_real_index_seeds_the_copy_and_read_tree_never_runs(repo, monkeypatch):
    dirty(repo)
    calls = record_git_calls(monkeypatch)
    assert check_record.snapshot_tree(repo, quiet)
    assert ran(calls, "read-tree") == []
    seeds = [(argv, env) for argv, env in calls if argv[-3:] == ["rev-parse", "--git-path", "index"]]
    assert len(seeds) == 1
    _argv, env = seeds[0]
    assert env is None or env.get("GIT_INDEX_FILE") == os.environ.get("GIT_INDEX_FILE")


def test_the_seeded_snapshot_leaves_the_real_index_bytes_and_worktree_unchanged(repo):
    dirty(repo)
    index = repo / ".git" / "index"
    bytes_before, mtime_before = index.read_bytes(), index.stat().st_mtime_ns
    tree_before = worktree_digest(repo)
    assert check_record.snapshot_tree(repo, quiet)
    assert index.read_bytes() == bytes_before
    assert index.stat().st_mtime_ns == mtime_before
    assert worktree_digest(repo) == tree_before
    assert not (repo / ".git" / "index.lock").exists()


def test_no_index_file_falls_back_to_read_tree(repo, tmp_path, monkeypatch):
    dirty(repo)
    (repo / ".git" / "index").unlink()
    expected = read_tree_plus_add_all(repo, tmp_path)
    calls = record_git_calls(monkeypatch)
    tree = check_record.snapshot_tree(repo, quiet)
    assert tree is not None
    assert tree == expected
    assert ran(calls, "read-tree")
    assert not (repo / ".git" / "index").exists()


def test_a_corrupt_real_index_falls_back_to_read_tree(repo, tmp_path, monkeypatch):
    dirty(repo)
    expected = read_tree_plus_add_all(repo, tmp_path)
    index = repo / ".git" / "index"
    index.write_bytes(b"not an index at all\n" * 8)
    calls = record_git_calls(monkeypatch)
    tree = check_record.snapshot_tree(repo, quiet)
    assert tree is not None
    assert tree == expected
    add_then_read_tree = [argv[3] for argv, _env in calls if argv[3] in ("add", "read-tree")]
    assert add_then_read_tree[:2] == ["add", "read-tree"]
    assert index.read_bytes() == b"not an index at all\n" * 8


def test_an_index_copy_that_raises_falls_back_to_read_tree(repo, tmp_path, monkeypatch):
    dirty(repo)
    expected = read_tree_plus_add_all(repo, tmp_path)

    def denied(*_args, **_kwargs):
        raise PermissionError("index unreadable")

    monkeypatch.setattr(check_record.shutil, "copy2", denied)
    calls = record_git_calls(monkeypatch)
    assert check_record.snapshot_tree(repo, quiet) == expected
    assert ran(calls, "read-tree")


def test_a_timeout_after_seeding_removes_the_copy_and_does_not_retry(repo, tmp_path, monkeypatch):
    tmp = tmp_path / "tmp"
    tmp.mkdir()
    monkeypatch.setattr(check_record.tempfile, "tempdir", str(tmp))
    dirty(repo)
    calls, copy_existed = [], []
    real_run = subprocess.run

    def add_hangs(cmd, *args, timeout=None, **kwargs):
        calls.append(list(cmd))
        if "add" in cmd:
            copy_existed.extend(p.name for d in tmp.iterdir() for p in d.iterdir())
            raise subprocess.TimeoutExpired(cmd, timeout)
        return real_run(cmd, *args, timeout=timeout, **kwargs)

    monkeypatch.setattr(check_record.subprocess, "run", add_hangs)
    assert check_record.snapshot_tree(repo, quiet) is None
    assert copy_existed == ["index"]
    assert list(tmp.iterdir()) == []
    assert not [argv for argv in calls if "read-tree" in argv]


def test_tested_commit_names_head_within_the_record_budget(repo):
    (repo / "a.txt").write_text("two\n")
    sha = commit_all(repo)
    lines = []
    head, tree = check_record.tested_commit(repo, checks.RECORD_SNAPSHOT_TIMEOUT_S, lines.append)
    assert head == sha
    assert tree == git(repo, "rev-parse", "HEAD^{tree}").strip()
    assert not [line for line in lines if "stored without their commit" in line]


def test_the_snapshot_budgets_are_unchanged():
    assert checks.RECORD_SNAPSHOT_TIMEOUT_S == 3
    assert check_record.SNAPSHOT_TIMEOUT_S == 10


# ---- only a run where checks actually ran counts ----


def test_checks_ran_only_for_a_run_that_ran_at_least_one_check():
    assert check_record.checks_ran("1 repo check(s) passed")
    assert check_record.checks_ran("12 repo check(s) passed")
    assert not check_record.checks_ran("0 repo check(s) passed")
    assert not check_record.checks_ran("no repo checks detected")
    assert not check_record.checks_ran("check runners unavailable — skipped")
    assert not check_record.checks_ran(None)


def test_checks_ran_matches_run_checks_own_notes(repo, tmp_path, monkeypatch):
    """Pins the coupling to run_checks()'s note text: a real green run is
    recognised, a waived run with nothing to run (either waiver) is not."""
    monkeypatch.setenv("FARM_HOME", str(tmp_path / "farm-home"))
    monkeypatch.setenv("FARM_CHECK_CMD", "true")
    passed = run_checks(repo, log=quiet)
    assert passed == "1 repo check(s) passed"
    assert check_record.checks_ran(passed)
    monkeypatch.delenv("FARM_CHECK_CMD")
    for waiver in CHECKS_WAIVERS:
        waived = run_checks(repo, log=quiet, checks_waiver=waiver)
        assert waived.startswith("checks waived for ")
        assert not check_record.checks_ran(waived)


def test_report_fields_carries_both_keys_only_when_checks_ran_and_the_tree_matches(repo):
    (repo / "a.txt").write_text("two\n")
    tree = check_record.snapshot_tree(repo, quiet)
    sha = commit_all(repo)
    assert check_record.report_fields(repo, tree, "2 repo check(s) passed", "2026-10-02T10:00:00Z", quiet) == {
        "checks_passed_sha": sha,
        "checks_finished_at": "2026-10-02T10:00:00Z",
    }
    assert check_record.report_fields(repo, tree, "no repo checks detected", "2026-10-02T10:00:00Z", quiet) == {}
    assert check_record.report_fields(repo, None, "2 repo check(s) passed", "2026-10-02T10:00:00Z", quiet) == {}
