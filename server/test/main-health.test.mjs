// HZ-1074 metric 1: each new main head is checked once, whether it arrives by
// the poll (a direct push) or the merge webhook. Through the real poll tick
// (github.pollOnce), the real signed webhook route and the real main_check
// rows; only the check run is stubbed, and each call is parked until the test
// answers it. Also: heads arriving mid-run supersede one another, and a run a
// restart left `running` is checked again once, and never holds meanwhile.
// See helpers/autoResolveHarness.mjs for what is faked.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setupAutoResolve, REPO, MAIN_SHA_1, MAIN_SHA_2, MAIN_SHA_3 } from './helpers/autoResolveHarness.mjs'

const h = await setupAutoResolve('main-health')
const { db, github, gh, lifecycle } = h
const mainHealth = await import('../src/mainHealth.js')
const mainChecks = await import('../src/mainChecks.js')

const lines = []
const log = { info: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) }
// Every check run started, in order; each waits for answer().
let calls = []
const check = (repo, { sha }) => new Promise((resolve) => calls.push({ repo, sha, resolve }))
const answer = (i, result) => calls[i].resolve({ sha: calls[i].sha, ...result })
const start = () => mainHealth.startMainHealth(log, { subscribe: github.addMainHeadListener, check })
const rowsOf = () => db.prepare('SELECT sha, state FROM main_check WHERE repo = ? ORDER BY id').all(REPO).map((r) => ({ ...r }))
const RED = { ok: false, reason: 'checks_failed', failingCheck: 'npm test', failedTests: ['board › stale filter'] }
const tick = async () => {
  await github.pollOnce(log)
  await h.autoResolve.whenIdleForTest()
}
async function until(fn, what) {
  for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(fn(), what)
}

beforeEach(async () => {
  for (const c of calls) c.resolve({ ok: true, sha: c.sha })
  await mainHealth.whenIdleForTest()
  mainHealth.resetForTest()
  await h.reset()
  db.prepare('DELETE FROM main_check').run()
  calls = []
  lines.length = 0
  start()
})

test('metric 1 (direct push): one poll tick hands the new head to both autoResolve and mainHealth', async () => {
  h.insertItem('MH-C', { pr: 411 }) // clean probe: auto-resolve logs one `clean` line per scan
  await tick() // first sight: autoResolve only seeds; mainHealth checks the head
  assert.deepEqual(calls.map((c) => c.sha), [MAIN_SHA_1])
  answer(0, { ok: true })
  await mainHealth.whenIdleForTest()

  gh.mainSha = MAIN_SHA_2 // pushed straight to main: no webhook
  gh.commitPrs.set(MAIN_SHA_2, [412])
  await tick()
  assert.deepEqual(h.itemLines('MH-C'), [`auto-resolve ${REPO} [main moved: merged PR #412] MH-C PR #411: clean`], 'autoResolve heard the head')
  assert.deepEqual(calls.map((c) => c.sha), [MAIN_SHA_1, MAIN_SHA_2], 'mainHealth heard the same head on the same tick')
  answer(1, RED)
  await mainHealth.whenIdleForTest()
  assert.equal(mainChecks.mainRedOf(REPO).sha, MAIN_SHA_2)
  assert.deepEqual(mainChecks.mainRedOf(REPO).failingTests, ['board › stale filter'])

  await tick()
  await tick()
  assert.equal(calls.length, 2, 'the same head is never checked twice')
})

test('metric 1 (merge): the webhook and then the poll deliver the same merge commit — one check run', async () => {
  await tick()
  answer(0, { ok: true })
  await mainHealth.whenIdleForTest()

  const res = await h.mergeWebhook(420, { sha: MAIN_SHA_3 })
  assert.equal(res.statusCode, 204)
  await until(() => calls.length === 2, 'the webhook started the check')
  assert.equal(calls[1].sha, MAIN_SHA_3)

  gh.mainSha = MAIN_SHA_3
  await tick() // mid-run
  answer(1, { ok: true })
  await mainHealth.whenIdleForTest()
  await tick() // finished
  await h.mergeWebhook(420, { sha: MAIN_SHA_3 }) // a redelivery
  await mainHealth.whenIdleForTest()
  assert.equal(calls.filter((c) => c.sha === MAIN_SHA_3).length, 1)
  assert.deepEqual(rowsOf(), [
    { sha: MAIN_SHA_1, state: 'green' },
    { sha: MAIN_SHA_3, state: 'green' },
  ])
})

test('metric 1: three heads arriving during a run — only the newest runs next; the ones it replaced are superseded and never run', async () => {
  const [A, B, C, D] = ['1', '2', '3', '4'].map((c) => c.repeat(40))
  mainHealth.noteMainHead(REPO, A)
  assert.equal(calls.length, 1)
  mainHealth.noteMainHead(REPO, B)
  mainHealth.noteMainHead(REPO, C)
  mainHealth.noteMainHead(REPO, D)
  assert.equal(calls.length, 1, 'one run per repo at a time')

  answer(0, RED)
  await until(() => calls.length === 2, 'the newest queued head runs once the first ends')
  assert.equal(calls[1].sha, D)
  answer(1, { ok: true })
  await mainHealth.whenIdleForTest()

  assert.deepEqual(calls.map((c) => c.sha), [A, D])
  assert.deepEqual(rowsOf(), [
    { sha: A, state: 'red' },
    { sha: B, state: 'superseded' },
    { sha: C, state: 'superseded' },
    { sha: D, state: 'green' },
  ])
  assert.equal(mainChecks.mainRedOf(REPO), null, 'the newest finished check is the repo’s state')
  // A superseded head that the poll still sees is never checked.
  mainHealth.noteMainHead(REPO, B)
  assert.equal(calls.length, 2)
})

test('guardrail 2: a run a restart left `running` is deleted at boot, holds nothing, and its head runs once to the end', async () => {
  mainHealth.resetForTest()
  assert.equal(mainChecks.claimMainCheck(REPO, MAIN_SHA_2), true) // the last process's run, cut short
  h.insertItem('MH-BOOT', { cursor: lifecycle.IMPLEMENT_STEP_INDEX })
  assert.equal(mainChecks.mainRedOf(REPO), null)
  assert.equal(h.store.dispatchHold(h.store.getItem('MH-BOOT')), null)

  start() // boot
  assert.deepEqual(rowsOf(), [], 'the unfinished row is gone')
  assert.ok(lines.some((l) => /1 run\(s\) left unfinished by the last restart will run again/.test(l)))

  gh.mainSha = MAIN_SHA_2
  await tick()
  assert.deepEqual(calls.map((c) => c.sha), [MAIN_SHA_2])
  answer(0, RED)
  await mainHealth.whenIdleForTest()
  await tick()
  assert.equal(calls.length, 1, 'checked once, to completion')
  assert.deepEqual(rowsOf(), [{ sha: MAIN_SHA_2, state: 'red' }])
  assert.equal(h.store.dispatchHold(h.store.getItem('MH-BOOT')).kind, 'main_red')
})
