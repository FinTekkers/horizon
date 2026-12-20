// HZ-1092: test_result keeps passes 30 days and failures, reruns and flake
// evidence 90, deleting in bounded batches. Its own DB: the prune is global
// and its cursor persists in `setting`, so rows another file left would move
// the counts. Each test starts from an empty table and seeds oldest first, so
// id order matches time order as in production.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-test-retention-')), 'test.db')
delete process.env.GITHUB_WEBHOOK_SECRET

const { db } = await import('../src/db.js')
const testResults = await import('../src/testResults.js')
const checkFlakes = await import('../src/checkFlakes.js')
const { getSetting } = await import('../src/settings.js')
const { IMPLEMENT_STEP_INDEX } = await import('../../domain/js/lifecycle.js')
const { REPO_ROOT, stripComments } = await import('./helpers/repoFiles.mjs')

const { pruneTestHistory, PRUNE_CURSOR_KEY, TEST_RESULT_RETENTION_MS } = testResults
const quiet = { info() {}, warn() {}, error() {} }
const DAY = 24 * 3600 * 1000
const NOW = Date.UTC(2026, 11, 19)
const REPO = 'acme/retention'
const TREE = 'e'.repeat(40)
const OTHER_TREE = 'f'.repeat(40)

db.prepare('INSERT INTO work_item (id, title, priority, cursor, repo) VALUES (?, ?, ?, ?, ?)').run(
  'RT-1',
  'retention',
  'Medium',
  IMPLEMENT_STEP_INDEX,
  REPO,
)

beforeEach(() => {
  db.prepare('DELETE FROM test_result').run()
  db.prepare('DELETE FROM check_flake').run()
  db.prepare('DELETE FROM setting WHERE key = ?').run(PRUNE_CURSOR_KEY)
})

const insert = db.prepare(`
  INSERT INTO test_result (repo, tree_sha, source, check_run, command, suite, file, test, status, attempt, created_at_ms)
  VALUES (@repo, @tree, 'implement', @checkRun, 'npm test', NULL, 'a.test.mjs', @test, @status, @attempt, @at)
`)

// One row `ageDays` before `NOW`. Call oldest first.
function seed(test, status, ageDays, { attempt = 1, tree = OTHER_TREE, checkRun = `cr-${test}` } = {}) {
  insert.run({ repo: REPO, tree, checkRun, test, status, attempt, at: NOW - ageDays * DAY })
}

function flake(test, ageDays, tree = TREE) {
  checkFlakes.storeFlakes({
    repo: REPO,
    itemId: 'RT-1',
    source: 'implement',
    flakes: [{ test, file: 'a.test.mjs', command: 'npm test', tree_sha: tree }],
    nowMs: NOW - ageDays * DAY,
  })
}

const left = () => db.prepare('SELECT test, status, attempt FROM test_result ORDER BY id').all()
const count = () => db.prepare('SELECT COUNT(*) AS n FROM test_result').get().n

function drain(nowMs, opts) {
  for (let i = 0; i < 100; i++) if (pruneTestHistory(nowMs, opts).done) return i + 1
  throw new Error('prune never finished')
}

function record(testRuns, now) {
  return testResults.recordTestRuns({ itemId: 'RT-1', source: 'implement', testRuns, now: () => now, log: quiet, notify: false })
}

const row = (test, status) => ({ suite: null, file: 'a.test.mjs', test, status, duration_ms: 10, command: 'npm test', attempt: 1 })
const run = (checkRun, tests, tree = TREE) => ({ check_run: checkRun, commit_sha: 'c'.repeat(40), tree_sha: tree, tests })

// ---- metric 1: passes 30 days, failures 90 ----

test('a 31-day pass and skip go; a 60-day fail and a 31-day rerun pass stay', () => {
  seed('old-fail', 'fail', 60)
  seed('old-pass', 'pass', 31)
  seed('old-skip', 'skip', 31)
  seed('rerun-pass', 'pass', 31, { attempt: 2 })
  seed('new-pass', 'pass', 29)

  assert.deepEqual(pruneTestHistory(NOW), { removed: 2, done: true })
  assert.deepEqual(left(), [
    { test: 'old-fail', status: 'fail', attempt: 1 },
    { test: 'rerun-pass', status: 'pass', attempt: 2 },
    { test: 'new-pass', status: 'pass', attempt: 1 },
  ])
})

test("a flaked tree's 60- and 95-day rows stay until the flake ages out", () => {
  seed('flaky', 'pass', 95, { tree: TREE })
  seed('flaky', 'pass', 60, { tree: TREE })
  seed('steady', 'pass', 60, { tree: OTHER_TREE })
  flake('flaky', 20)

  pruneTestHistory(NOW)
  assert.deepEqual(left(), [
    { test: 'flaky', status: 'pass', attempt: 1 },
    { test: 'flaky', status: 'pass', attempt: 1 },
  ])

  pruneTestHistory(NOW + TEST_RESULT_RETENTION_MS)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM check_flake').get().n, 0)
  assert.equal(count(), 0)
})

test('a stored check run prunes a 31-day pass on the upload path', async () => {
  await record([run('cr-old', [row('old', 'pass')])], NOW - 31 * DAY)
  await record([run('cr-new', [row('new', 'pass')])], NOW)

  assert.deepEqual(left(), [{ test: 'new', status: 'pass', attempt: 1 }])
})

test('with no row under 30 days old, every prunable pass goes and the cursor is a number', () => {
  for (let i = 0; i < 5; i++) seed(`p${i}`, 'pass', 31)
  seed('kept-fail', 'fail', 31)

  assert.deepEqual(pruneTestHistory(NOW + 31 * DAY), { removed: 5, done: true })
  assert.deepEqual(left(), [{ test: 'kept-fail', status: 'fail', attempt: 1 }])
  const cursor = getSetting(PRUNE_CURSOR_KEY)
  assert.match(cursor, /^\d+$/)
  assert.equal(Number(cursor), db.prepare("SELECT id FROM test_result WHERE test = 'kept-fail'").get().id)
})

// ---- metric 2: bounded batches ----

test('the 30-day rule stops at its cap and resumes from the setting cursor', () => {
  // The fail sits among the passes (by id) so a later window sweeps past it.
  for (let i = 0; i < 20; i++) seed(`p${i}`, 'pass', 31)
  seed('swept-fail', 'fail', 60)
  for (let i = 20; i < 50; i++) seed(`p${i}`, 'pass', 31)
  seed('young', 'pass', 1)

  assert.deepEqual(pruneTestHistory(NOW, { batch: 10, maxBatches: 2 }), { removed: 20, done: false })
  assert.equal(count(), 32)
  const cursor = Number(getSetting(PRUNE_CURSOR_KEY))
  assert.ok(cursor > 0)

  // The next call starts at the cursor, not the oldest row again: its one
  // window holds the fail, which it keeps.
  assert.deepEqual(pruneTestHistory(NOW, { batch: 10, maxBatches: 1 }), { removed: 9, done: false })
  assert.equal(Number(getSetting(PRUNE_CURSOR_KEY)), cursor + 10)

  drain(NOW, { batch: 10, maxBatches: 2 })
  assert.deepEqual(left(), [
    { test: 'swept-fail', status: 'fail', attempt: 1 },
    { test: 'young', status: 'pass', attempt: 1 },
  ])
})

test('the 90-day rule stops at its cap and repeated calls finish', () => {
  for (let i = 0; i < 50; i++) seed(`f${i}`, 'fail', 95)

  assert.deepEqual(pruneTestHistory(NOW, { batch: 10, maxBatches: 2 }), { removed: 20, done: false })
  assert.equal(count(), 30)
  drain(NOW, { batch: 10, maxBatches: 2 })
  assert.equal(count(), 0)
})

test('both rules share one batch budget per call', () => {
  for (let i = 0; i < 30; i++) seed(`f${i}`, 'fail', 95)
  for (let i = 0; i < 30; i++) seed(`p${i}`, 'pass', 31)

  const first = pruneTestHistory(NOW, { batch: 10, maxBatches: 2 })
  assert.ok(first.removed <= 20, `removed ${first.removed}`)
  assert.equal(first.done, false)
  drain(NOW, { batch: 10, maxBatches: 2 })
  assert.equal(count(), 0)
})

// ---- guardrail 1: history and flake detection keep working ----

test('test history still shows a failure and its flake after a prune', () => {
  seed('t', 'fail', 60)
  seed('t', 'pass', 31)
  flake('t', 5, 'a'.repeat(40))
  pruneTestHistory(NOW)
  assert.deepEqual(left(), [{ test: 't', status: 'fail', attempt: 1 }])

  const t = testResults.testHistory(REPO).tests.find((x) => x.test === 't')
  assert.equal(t.failures, 1)
  assert.equal(t.flakes, 1)
})

test('a new run finds a flake through a kept 10-day pass after a prune', async () => {
  await record([run('cr-31', [row('t', 'pass'), row('u', 'fail')])], NOW - 31 * DAY)
  await record([run('cr-10', [row('t', 'pass')])], NOW - 10 * DAY)
  // An upload on another tree prunes the 31-day pass first.
  await record([run('cr-other', [row('v', 'pass')], OTHER_TREE)], NOW)
  assert.deepEqual(
    db.prepare("SELECT check_run, test, status FROM test_result WHERE tree_sha = ? ORDER BY id").all(TREE),
    [
      { check_run: 'cr-31', test: 'u', status: 'fail' },
      { check_run: 'cr-10', test: 't', status: 'pass' },
    ],
  )

  await record([run('cr-now', [row('t', 'fail')])], NOW + 1)
  assert.deepEqual(db.prepare('SELECT tree_sha, test, check_run FROM check_flake').all(), [
    { tree_sha: TREE, test: 't', check_run: 'cr-now' },
  ])
})

// ---- guardrails 2 and 3: no VACUUM, no backup change ----

test('testResults.js never VACUUMs the live DB', () => {
  const src = stripComments(readFileSync(join(REPO_ROOT, 'server/src/testResults.js'), 'utf8'))
  assert.doesNotMatch(src, /\bVACUUM\b/i)
})

// Applies only to the branch that adds this file — HZ-1092's own diff — so it
// never stands in a later item's way.
test('this branch changes no file under infra/host/', (t) => {
  const git = (...args) => execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  let base
  try {
    base = git('merge-base', 'origin/main', 'HEAD').trim()
  } catch {
    return t.skip('no origin/main to diff against')
  }
  const self = 'server/test/test-result-retention.test.mjs'
  if (git('ls-tree', '--name-only', base, '--', self).trim() !== '') return t.skip('not the branch that adds this test')
  assert.deepEqual(git('diff', '--name-only', base, '--', 'infra/host/').split('\n').filter(Boolean), [])
})
