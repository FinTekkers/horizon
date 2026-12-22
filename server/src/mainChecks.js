// HZ-1074: the main_check and main_hold_release rows (db.js) — what a repo's
// main last checked as, and the owner's releases of a red commit's hold.
//
// A leaf: it imports only db.js and config.js, so store.js can read it on the
// dispatch path (dispatchHold) without importing mainHealth.js, which imports
// the orchestrator. mainHealth.js writes through it; nothing here spawns,
// fetches or kicks.
//
// A repo is red when its newest finished check (green, red or error — never
// running or superseded) is red. A later green or error clears it: only a
// failing check holds work, and a check that could not run never does.

import { db } from './db.js'
import { MAIN_CHECK_ENABLED } from './config.js'

const selectLatestFinished = db.prepare(`
  SELECT * FROM main_check
   WHERE repo = ? AND state IN ('green','red','error') AND finished_at IS NOT NULL
   ORDER BY finished_at DESC, id DESC LIMIT 1`)
const selectRunning = db.prepare("SELECT * FROM main_check WHERE repo = ? AND state = 'running' ORDER BY id DESC LIMIT 1")
const selectBySha = db.prepare('SELECT * FROM main_check WHERE repo = ? AND sha = ?')
const insertRunning = db.prepare(
  "INSERT INTO main_check (repo, sha, state) VALUES (?, ?, 'running') ON CONFLICT (repo, sha) DO NOTHING",
)
const insertSuperseded = db.prepare(`
  INSERT INTO main_check (repo, sha, state, finished_at)
  VALUES (?, ?, 'superseded', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT (repo, sha) DO NOTHING`)
const updateFinished = db.prepare(`
  UPDATE main_check
     SET state = @state, reason = @reason, detail = @detail, failing_check = @failingCheck,
         failing_tests_json = @failingTests, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE repo = @repo AND sha = @sha AND state = 'running'`)
const deleteRunning = db.prepare("DELETE FROM main_check WHERE state = 'running'")
const selectReleased = db.prepare(
  'SELECT 1 FROM main_hold_release WHERE repo = ? AND sha = ? AND (item_id IS NULL OR item_id = ?) LIMIT 1',
)
const selectRepoReleased = db.prepare('SELECT 1 FROM main_hold_release WHERE repo = ? AND sha = ? AND item_id IS NULL LIMIT 1')
const insertRelease = db.prepare('INSERT INTO main_hold_release (repo, sha, item_id, released_by) VALUES (?, ?, ?, ?)')
const selectRelease = db.prepare('SELECT * FROM main_hold_release WHERE id = ?')

function testsOf(row) {
  if (!row?.failing_tests_json) return []
  try {
    const tests = JSON.parse(row.failing_tests_json)
    return Array.isArray(tests) ? tests.filter((t) => typeof t === 'string') : []
  } catch {
    return []
  }
}

// The repo's red commit as { sha, failingTests, failingCheck, since }, or
// null when its main is green, unchecked, or its last check could not run.
// Null for every repo with MAIN_CHECK_ENABLED off — the rollback lifts every
// hold at once. One indexed read: dispatchHold calls it per row.
export function mainRedOf(repo) {
  if (!MAIN_CHECK_ENABLED || typeof repo !== 'string' || !repo) return null
  const row = selectLatestFinished.get(repo)
  if (row?.state !== 'red') return null
  return { sha: row.sha, failingTests: testsOf(row), failingCheck: row.failing_check ?? null, since: row.finished_at }
}

// Whether the owner released `sha`'s hold for this item or the whole repo.
export function mainHoldReleased(itemId, repo, sha) {
  return !!selectReleased.get(repo, sha, itemId)
}

export function repoHoldReleased(repo, sha) {
  return !!selectRepoReleased.get(repo, sha)
}

// What Farm health shows for one repo: its newest finished check, and the
// commit being checked now. state is 'unchecked' with no finished check.
export function mainStateOf(repo) {
  const last = selectLatestFinished.get(repo)
  const running = selectRunning.get(repo)
  return {
    repo,
    state: MAIN_CHECK_ENABLED && last ? last.state : 'unchecked',
    sha: last?.sha ?? null,
    reason: last?.state === 'error' ? (last.reason ?? null) : null,
    detail: last?.state === 'error' ? (last.detail ?? null) : null,
    failingTests: last?.state === 'red' ? testsOf(last) : [],
    failingCheck: last?.state === 'red' ? (last.failing_check ?? null) : null,
    checkedAt: last?.finished_at ?? null,
    checking: running ? { sha: running.sha, startedAt: running.started_at } : null,
    released: last?.state === 'red' ? repoHoldReleased(repo, last.sha) : false,
  }
}

export function hasMainCheck(repo, sha) {
  return !!selectBySha.get(repo, sha)
}

// Claims `sha` for one run: true only for the caller that wrote the row, so
// a commit delivered twice (poll and webhook) is checked once.
export function claimMainCheck(repo, sha) {
  return insertRunning.run(repo, sha).changes === 1
}

export function supersedeMainCheck(repo, sha) {
  return insertSuperseded.run(repo, sha).changes === 1
}

// state is 'green', 'red' or 'error'. A row no longer running (deleted at
// boot) is left alone.
export function finishMainCheck(repo, sha, { state, reason = null, detail = null, failingCheck = null, failingTests = [] }) {
  if (!['green', 'red', 'error'].includes(state)) throw new Error(`main check: bad finished state ${state}`)
  return (
    updateFinished.run({
      repo,
      sha,
      state,
      reason,
      detail: detail == null ? null : String(detail).slice(0, 2000),
      failingCheck: failingCheck == null ? null : String(failingCheck).slice(0, 500),
      failingTests: state === 'red' ? JSON.stringify(failingTests.slice(0, 20).map((t) => String(t).slice(0, 300))) : null,
    }).changes === 1
  )
}

// Boot: a run the last process started never finished. Its row goes, so the
// poll's first tick queues the same head again and it runs once to the end.
export function clearRunningMainChecks() {
  return deleteRunning.run().changes
}

// Logs the owner's release; itemId null releases the whole repo.
export function recordMainHoldRelease({ repo, sha, itemId = null, by }) {
  const id = insertRelease.run(repo, sha, itemId, by).lastInsertRowid
  const row = selectRelease.get(id)
  return { id: row.id, itemId: row.item_id, repo: row.repo, sha: row.sha, by: row.released_by, at: row.released_at }
}
