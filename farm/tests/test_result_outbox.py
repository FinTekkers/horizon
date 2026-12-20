"""HZ-1075: farmd keeps a farm step's result in RESULTS_OUTBOX until the
server takes it, so the step survives a Horizon restart.

Against a stub server (httpx.post replaced): a file a killed farmd left is
delivered once on boot, and its test runs spooled only after the 2xx; a run
whose result is spooled is neither reported dead by reconcile nor called
dead by /runs/alive; a 4xx a retry cannot help drops the file, any other
miss keeps it; a file past RESULT_RETRY_MAX_S is dropped; and the result
handler racing the retry loop posts the result once. The restart itself is
test_step_survives_restart.py."""

import json
import os
import threading
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from domain.py import steps
from farm import farmd

FARM_STEP = steps.by_kind_label("change", "Architecture review")["index"]
PM_STEP = next(e["index"] for e in farmd.LANE_ROWS if e["runsIn"] == "pm")
TEST_RUN = {"check_run": "abc", "commit_sha": "a" * 40, "tree_sha": "b" * 40, "tests": [{"test": "t", "status": "pass"}]}


@pytest.fixture(autouse=True)
def private_dirs(monkeypatch, tmp_path):
    """Both outboxes and the queue in this test's own directory. farmd's
    import-time loops read these globals, so they see the same files."""
    monkeypatch.setattr(farmd, "RESULTS_OUTBOX", tmp_path / "results-outbox")
    monkeypatch.setattr(farmd, "TEST_RUNS_OUTBOX", tmp_path / "test-runs-outbox")
    monkeypatch.setattr(farmd, "QUEUE_DIR", tmp_path / "queue")
    (tmp_path / "queue" / "runs" / "active").mkdir(parents=True)
    monkeypatch.setattr(farmd, "_in_background", lambda fn, *args: fn(*args))


class Server:
    """A stub Horizon server: records each post, answers `status` (an int,
    or an exception to raise) after `delay_s`."""

    def __init__(self, status=200, delay_s=0.0, on_result=None):
        self.status = status
        self.delay_s = delay_s
        self.on_result = on_result
        self.calls = []
        self.lock = threading.Lock()

    def __call__(self, url, json=None, headers=None, timeout=None):
        tail = url.rsplit("/", 2)[-2:]
        with self.lock:
            self.calls.append(tail)
        if tail[1] != "test-runs":
            if self.on_result:
                self.on_result()
            time.sleep(self.delay_s)
            if isinstance(self.status, Exception):
                raise self.status
            status = self.status
        else:
            status = 200

        class Res:
            status_code = status
            text = "{}"

        return Res()

    def results(self):
        return [c for c in self.calls if c[1] != "test-runs"]


def _claim(run_id, index=FARM_STEP, claimed_at=None):
    path = farmd.QUEUE_DIR / "runs" / "active" / f"{run_id}.json"
    task = {"run_id": run_id, "attempt": 1, "item": {"id": "HZ-1"}, "step": {"index": index, "label": "x"}}
    if claimed_at is not None:
        task["claimed_at"] = claimed_at
    path.write_text(json.dumps(task))
    return path


def _spool(run_id, age_s=0.0, **extra):
    farmd.RESULTS_OUTBOX.mkdir(parents=True, exist_ok=True)
    path = farmd.RESULTS_OUTBOX / f"{run_id}.json"
    body = {"run_id": run_id, "ok": True, "summary": "done", **extra}
    path.write_text(json.dumps({"run_id": run_id, "body": body, "spooled_at": time.time() - age_s}))
    old = time.time() - max(age_s, 60)
    os.utime(path, (old, old))
    return path


def _wait_for(what, check, within_s=10):
    deadline = time.monotonic() + within_s
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.05)
    raise AssertionError(f"gave up waiting for {what}")


def test_a_file_a_killed_farmd_left_is_delivered_once_and_test_runs_follow_the_2xx(monkeypatch):
    seen_before_2xx = []
    server = Server(on_result=lambda: seen_before_2xx.append(sorted(p.name for p in farmd.TEST_RUNS_OUTBOX.glob("*.json"))))
    monkeypatch.setattr(farmd.httpx, "post", server)
    path = _spool(41, test_runs=[TEST_RUN])

    # farmd's own boot-started loop finds it, as after a restart.
    _wait_for("the leftover result to be delivered", lambda: not path.exists())
    _wait_for("its test runs to be posted", lambda: ["41", "test-runs"] in server.calls)
    time.sleep(1.5)  # one more loop tick: nothing is posted twice

    assert server.calls == [["41", "complete"], ["41", "test-runs"]]
    assert seen_before_2xx == [[]], "no test runs were spooled before the server took the result"
    assert list(farmd.TEST_RUNS_OUTBOX.glob("*.json")) == []


def test_a_spooled_run_with_no_session_is_not_reported_dead(monkeypatch):
    reported = []
    monkeypatch.setattr(farmd, "_post_result", lambda body: None)  # the loop keeps the file
    monkeypatch.setattr(farmd, "_notify_started", lambda run_id: reported.append(("started", run_id)) or True)
    monkeypatch.setattr(farmd, "_report_run_dead", lambda run_id, name: reported.append(("dead", run_id)) or True)
    monkeypatch.setattr(farmd.tmux_mgr, "session_exists", lambda name: False)
    task_path = _claim(42, claimed_at=time.time() - 3600)
    _spool(42)

    farmd._reconcile_one_claimed_run(task_path)
    assert reported == []
    assert task_path.exists()
    assert farmd._run_alive("42") is True

    # Without the spooled result the same run is dead, as before HZ-1075.
    (farmd.RESULTS_OUTBOX / "42.json").unlink()
    assert farmd._run_alive("42") is False
    farmd._reconcile_one_claimed_run(task_path)
    assert reported == [("started", "42"), ("dead", "42")]


def test_a_file_past_the_retry_window_is_dropped(monkeypatch, capsys):
    monkeypatch.setattr(farmd, "_post_result", lambda body: None)
    path = _spool(43, age_s=farmd.RESULT_RETRY_MAX_S + 5)

    assert farmd._deliver_spooled_result(path) is True
    assert not path.exists()
    assert "ABANDONED" in capsys.readouterr().out


@pytest.mark.parametrize("status", [404, 409, 422])
def test_a_4xx_a_retry_cannot_help_drops_the_file(monkeypatch, capsys, status):
    server = Server(status=status)
    monkeypatch.setattr(farmd.httpx, "post", server)
    path = _spool(44, test_runs=[TEST_RUN])

    assert farmd._deliver_spooled_result(path) is True
    assert not path.exists()
    assert "REJECTED" in capsys.readouterr().out
    assert server.calls == [["44", "complete"]], "a rejected result sends no test runs"


@pytest.mark.parametrize(
    "status",
    [401, 403, 408, 429, 500, 503, httpx.ConnectError("server down")],
    ids=["401", "403", "408", "429", "500", "503", "no-answer"],
)
def test_any_other_miss_keeps_the_file(monkeypatch, status):
    monkeypatch.setattr(farmd.time, "sleep", lambda s: None)  # _post_result's pause between tries
    monkeypatch.setattr(farmd.httpx, "post", Server(status=status))
    path = _spool(45)

    assert farmd._deliver_spooled_result(path) is False
    assert path.exists()


def test_the_handler_and_the_retry_loop_post_a_result_once(monkeypatch):
    # The server answers after the loop's first delay (TEST_RUNS_BACKOFF_S[0])
    # has passed, while the handler still holds the file.
    server = Server(delay_s=farmd.TEST_RUNS_BACKOFF_S[0] + 1.5)
    monkeypatch.setattr(farmd.httpx, "post", server)
    _claim(46)

    res = TestClient(farmd.app).post("/internal/steps/result", json={"run_id": 46, "ok": True, "summary": "done", "test_runs": [TEST_RUN]})

    assert res.status_code == 200, res.text
    assert res.json() == {"ok": True, "forwarded": 200}
    time.sleep(1.5)
    assert server.calls == [["46", "complete"], ["46", "test-runs"]]
    assert list(farmd.RESULTS_OUTBOX.glob("*.json")) == []


def test_a_farm_step_result_is_kept_when_the_server_is_down(monkeypatch):
    monkeypatch.setattr(farmd.time, "sleep", lambda s: None)
    monkeypatch.setattr(farmd.httpx, "post", Server(status=httpx.ConnectError("server down")))
    _claim(47)

    res = TestClient(farmd.app).post("/internal/steps/result", json={"run_id": 47, "ok": True, "summary": "done"})

    assert res.status_code == 200, res.text
    assert res.json() == {"ok": True, "spooled": True, "forwarded": None}
    assert json.loads((farmd.RESULTS_OUTBOX / "47.json").read_text())["body"]["summary"] == "done"


def test_a_pm_step_or_an_unclaimed_run_keeps_the_direct_path(monkeypatch):
    monkeypatch.setattr(farmd.time, "sleep", lambda s: None)
    monkeypatch.setattr(farmd.httpx, "post", Server(status=httpx.ConnectError("server down")))
    _claim(48, index=PM_STEP)

    for run_id in (48, 49):
        res = TestClient(farmd.app).post("/internal/steps/result", json={"run_id": run_id, "ok": True, "summary": "done"})
        assert res.status_code == 502, res.text
    assert not farmd.RESULTS_OUTBOX.exists()
