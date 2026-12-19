// HZ-1079: a step waiting in a busy farm queue is not "never picked up".
// When the queue watchdog fires it re-arms a run the farm still reports
// `queued` while its lane keeps starting runs, and fails one whose queue is
// really stuck: the farm unreachable or unpolled, the task file gone, the
// reply unreadable, or no same-lane start for a whole FARM_QUEUE_TIMEOUT_MS.
// "Dispatched" in the success metric is read as the lane's last agent start
// (step_run.agent_started_at, written by POST .../started).
//
// Real timers with a short test-only timeout, so every bound is asserted by
// waiting on a condition with a generous ceiling, never by one fixed sleep:
//   FARM_QUEUE_TIMEOUT_MS   = 600 ms
//   FARM_STEP_TIMEOUT_MS    = 300 ms (the restart cases seed a row past it)
//   FARM_RUN_STATE_POLL_MS  = 100 ms (a reply older than 300 ms is stale)

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A non-UTC zone: SQLite's datetime('now') must still be read as UTC.
process.env.TZ = 'America/New_York'
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-orch-queue-progress-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_QUEUE_TIMEOUT_MS = '600'
process.env.FARM_STEP_TIMEOUT_MS = '300'
process.env.FARM_RUN_STATE_POLL_MS = '100'

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { STEPS } = await import('../../domain/js/lifecycle.js')
const { REASON } = await import('../../domain/js/reasons.js')
const orchestrator = await import('../src/orchestrator.js')

store.purgeDemoItems()

const QUEUE_MS = 600
const POLL_MS = 100
// A runs-lane step (runsIn "farm") and a PM-lane one, from the domain table.
const RUNS_STEP = STEPS.findIndex((s) => s.runsIn === 'farm')
const PM_STEP = STEPS.findIndex((s) => s.runsIn === 'pm')

// The stub farm. `statusReply(runIds)` answers POST /runs/status; every other
// path answers {} (dispatch, cancel). Each call is logged with its time.
const calls = []
let statusReply = () => ({ states: {} })
let lastStates = {}
globalThis.fetch = async (url, opts) => {
  const path = new URL(String(url)).pathname
  calls.push({ path, at: Date.now() })
  if (path === '/runs/status') {
    const reply = statusReply(JSON.parse(opts.body).run_ids)
    if (reply instanceof Error) throw reply
    if (reply?.status) return { ok: false, status: reply.status, json: async () => ({}) }
    lastStates = reply.states
    return { ok: true, json: async () => reply }
  }
  return { ok: true, json: async () => ({}) }
}

// init()'s run-state poll and its store wiring, which these tests do not boot.
store.registerRunStateProvider(() => lastStates)
const poller = setInterval(() => orchestrator.pollRunStates(), POLL_MS)
after(() => clearInterval(poller))

const insertItem = db.prepare('INSERT INTO work_item (id, title, priority, cursor) VALUES (?, ?, ?, ?)')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const stepRun = (runId) => db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
const runsOf = (itemId) => db.prepare('SELECT * FROM step_run WHERE item_id = ? ORDER BY id').all(itemId)
const eventTexts = (itemId) => db.prepare('SELECT text FROM event WHERE item_id = ?').all(itemId).map((r) => r.text)

function activeRunId(itemId) {
  return db.prepare("SELECT id FROM step_run WHERE item_id = ? AND status = 'active'").get(itemId).id
}

// Kick an item at `stepIndex` and return its dispatched run id and dispatch time.
async function dispatchWaiting(itemId, stepIndex = RUNS_STEP) {
  insertItem.run(itemId, `Waiting ${itemId}`, 'Medium', stepIndex)
  const at = Date.now()
  orchestrator.kick(itemId)
  await wait(10)
  return { runId: activeRunId(itemId), at }
}

// Another item's run in `stepIndex`'s lane that the farm just started: the
// row POST .../started leaves behind. Finished, so no re-arm picks it up.
let progressItems = 0
function laneStart(stepIndex = RUNS_STEP, atMs = Date.now(), substepId = null) {
  const itemId = `QP-START-${++progressItems}`
  insertItem.run(itemId, 'A lane start', 'Medium', stepIndex)
  db.prepare(
    `INSERT INTO step_run (item_id, step_index, attempt, agent, status, started_at, agent_started_at, ended_at, substep_id)
     VALUES (?, ?, 1, ?, 'done', ?, ?, datetime('now'), ?)`,
  ).run(itemId, stepIndex, STEPS[stepIndex].agent, new Date(atMs).toISOString(), new Date(atMs).toISOString(), substepId)
}

// The farm's reply for one waiting run; every other id reads running.
function queuedReply(runId, entry = { lane: 'runs', position: 2 }) {
  return (runIds) => ({
    states: Object.fromEntries(
      runIds.map((id) => [id, id === String(runId) ? { state: 'queued', reason: 'waiting for a free agent slot (3/3 in use)', ...entry } : { state: 'running' }]),
    ),
  })
}

// Wait until the run leaves `active`, up to `ceilingMs`; returns ms since `fromMs`.
async function failedWithin(runId, fromMs, ceilingMs) {
  while (Date.now() - fromMs < ceilingMs) {
    if (stepRun(runId).status !== 'active') return Date.now() - fromMs
    await wait(10)
  }
  return null
}

function assertNeverPickedUp(itemId, runId) {
  const run = stepRun(runId)
  assert.equal(run.status, 'cancelled')
  assert.match(run.output, /^FAILED: step was never picked up by the farm/)
  assert.ok(
    eventTexts(itemId).some((t) => t.includes(REASON.NEVER_PICKED_UP)),
    `expected an auto-retry naming ${REASON.NEVER_PICKED_UP}`,
  )
}

function assertStillWaiting(itemId, runId) {
  const run = stepRun(runId)
  assert.equal(run.status, 'active', `run ${runId} was failed while it was only waiting: ${run.output}`)
  assert.equal(run.output, null)
  assert.equal(run.auto_retry_count, 0)
  assert.equal(runsOf(itemId).length, 1, 'no new attempt row for a step that only waited')
  assert.equal(store.getItem(itemId).paused, false)
}

test('a step waiting in a moving queue survives 3+ timeouts with no failure, no retry and no new attempt — and the watchdog makes no farm call of its own', async () => {
  const { runId, at } = await dispatchWaiting('QP-1')
  statusReply = queuedReply(runId)
  const from = calls.length
  // A same-lane start every 300 ms: well inside each 600 ms window.
  while (Date.now() - at < 3.5 * QUEUE_MS) {
    laneStart()
    await wait(300)
  }
  const elapsed = Date.now() - at
  assertStillWaiting('QP-1', runId)

  // No new polling: the only farm call in that time is the existing batched
  // /runs/status poll, at its own cadence; each watchdog fire added none.
  const made = calls.slice(from)
  assert.deepEqual([...new Set(made.map((c) => c.path))], ['/runs/status'])
  assert.ok(made.length <= Math.ceil(elapsed / POLL_MS) + 2, `${made.length} polls in ${elapsed} ms is faster than the poll cadence`)

  // The item page reads its place in the queue (store.withRunState).
  assert.equal(store.listItems().find((it) => it.id === 'QP-1').activeRun.position, 2)
  orchestrator.cancel('QP-1')
})

test('a restart keeps a step queued past its execution and queue budgets alive while its lane moves — no timeout, no retry', async () => {
  insertItem.run('QP-2', 'Queued across a restart', 'Medium', RUNS_STEP)
  // Dispatched 5 s ago: past FARM_STEP_TIMEOUT_MS and FARM_QUEUE_TIMEOUT_MS.
  const runId = db
    .prepare(`INSERT INTO step_run (item_id, step_index, attempt, agent, status, started_at) VALUES (?, ?, 1, ?, 'active', ?)`)
    .run('QP-2', RUNS_STEP, STEPS[RUNS_STEP].agent, new Date(Date.now() - 5000).toISOString()).lastInsertRowid
  statusReply = queuedReply(runId)
  laneStart()

  const at = Date.now()
  orchestrator.rearmFarmRuns()
  // Past the restart grace and two full timeouts, the lane starting a run every 300 ms.
  while (Date.now() - at < 2 * QUEUE_MS + 100) {
    await wait(300)
    laneStart()
  }
  assertStillWaiting('QP-2', runId)
  assert.ok(!eventTexts('QP-2').some((t) => t.includes(REASON.TIMEOUT)), 'a queued step must never fail as timed out')
  orchestrator.cancel('QP-2')
})

test('a restart re-arm stays bounded: a never-started run the farm reports running fails as never picked up within one timeout', async () => {
  insertItem.run('QP-3', 'Restarted, task file gone', 'Medium', RUNS_STEP)
  const runId = db
    .prepare(`INSERT INTO step_run (item_id, step_index, attempt, agent, status, started_at) VALUES (?, ?, 1, ?, 'active', ?)`)
    .run('QP-3', RUNS_STEP, STEPS[RUNS_STEP].agent, new Date(Date.now() - 5000).toISOString()).lastInsertRowid
  statusReply = (runIds) => ({ states: Object.fromEntries(runIds.map((id) => [id, { state: 'running' }])) })
  laneStart()

  const at = Date.now()
  orchestrator.rearmFarmRuns()
  const ms = await failedWithin(runId, at, QUEUE_MS + 400)
  assert.ok(ms != null, 'still active a full timeout after the restart')
  assertNeverPickedUp('QP-3', runId)
  orchestrator.cancel('QP-3')
})

test('farm unreachable: the run fails as never picked up at the timeout, even with recent lane progress', async () => {
  const { runId, at } = await dispatchWaiting('QP-4')
  statusReply = () => new TypeError('fetch failed')
  laneStart()
  await wait(300)
  laneStart()
  const ms = await failedWithin(runId, at, QUEUE_MS + 400)
  assert.ok(ms != null && ms >= QUEUE_MS - 20, `failed at ${ms} ms`)
  assertNeverPickedUp('QP-4', runId)
  statusReply = () => ({ states: {} })
  orchestrator.cancel('QP-4')
})

test('task file missing: a never-started run the farm reports running fails as never picked up at the timeout', async () => {
  const { runId, at } = await dispatchWaiting('QP-5')
  statusReply = (runIds) => ({ states: Object.fromEntries(runIds.map((id) => [id, { state: 'running' }])) })
  laneStart()
  await wait(300)
  laneStart()
  const ms = await failedWithin(runId, at, QUEUE_MS + 400)
  assert.ok(ms != null && ms >= QUEUE_MS - 20, `failed at ${ms} ms`)
  assert.equal(stepRun(runId).agent_started_at, null)
  assertNeverPickedUp('QP-5', runId)
  orchestrator.cancel('QP-5')
})

test('a queue that never moves: the waiting run fails one timeout after dispatch', async () => {
  const { runId, at } = await dispatchWaiting('QP-6')
  statusReply = queuedReply(runId)
  const ms = await failedWithin(runId, at, QUEUE_MS + 300)
  assert.ok(ms != null, 'still active 900 ms after dispatch')
  assert.ok(ms >= QUEUE_MS - 20 && ms <= QUEUE_MS + 300, `failed at ${ms} ms, expected about ${QUEUE_MS}`)
  assertNeverPickedUp('QP-6', runId)
  orchestrator.cancel('QP-6')
})

test('progress, then a stall: the run outlives its first deadline and fails one timeout after the last lane start', async () => {
  const { runId, at } = await dispatchWaiting('QP-7')
  statusReply = queuedReply(runId)
  await wait(200)
  const lastStart = Date.now()
  laneStart(RUNS_STEP, lastStart)

  while (Date.now() - at < QUEUE_MS + 100) await wait(20)
  assert.equal(stepRun(runId).status, 'active', 'failed at the first deadline despite the lane start at ~200 ms')
  const ms = await failedWithin(runId, lastStart, QUEUE_MS + 400)
  assert.ok(ms != null && ms >= QUEUE_MS - 20, `failed ${ms} ms after the last start`)
  assertNeverPickedUp('QP-7', runId)
  orchestrator.cancel('QP-7')
})

test('lane isolation: a PM-lane start never extends a runs-lane wait', async () => {
  const { runId, at } = await dispatchWaiting('QP-8')
  statusReply = queuedReply(runId)
  await wait(200)
  laneStart(PM_STEP)
  await wait(200)
  laneStart(PM_STEP)
  const ms = await failedWithin(runId, at, QUEUE_MS + 300)
  assert.ok(ms != null && ms <= QUEUE_MS + 300, `failed at ${ms} ms`)
  assertNeverPickedUp('QP-8', runId)
  orchestrator.cancel('QP-8')
})

test('lane isolation: a PM step\'s sub-step run starts in the runs lane (HZ-1064), so it never extends a PM-lane wait', async () => {
  const { runId, at } = await dispatchWaiting('QP-11', PM_STEP)
  statusReply = queuedReply(runId, { lane: 'pm', position: 0 })
  await wait(200)
  laneStart(PM_STEP, Date.now(), 'design')
  await wait(200)
  laneStart(PM_STEP, Date.now(), 'design')
  const ms = await failedWithin(runId, at, QUEUE_MS + 300)
  assert.ok(ms != null && ms <= QUEUE_MS + 300, `failed at ${ms} ms`)
  assertNeverPickedUp('QP-11', runId)
  orchestrator.cancel('QP-11')
})

test('an HTTP 5xx from /runs/status fails the run at its next fire — the stale cached `queued` never re-arms it', async () => {
  const { runId, at } = await dispatchWaiting('QP-9')
  statusReply = queuedReply(runId)
  laneStart()
  await wait(250)
  statusReply = () => ({ status: 500 })
  laneStart()
  await wait(100)
  laneStart()
  const ms = await failedWithin(runId, at, QUEUE_MS + 400)
  assert.ok(ms != null && ms >= QUEUE_MS - 20, `failed at ${ms} ms`)
  assertNeverPickedUp('QP-9', runId)
  statusReply = () => ({ states: {} })
  orchestrator.cancel('QP-9')
})

test('an older farm whose queued reply names no lane: the run fails at the timeout', async () => {
  const { runId, at } = await dispatchWaiting('QP-10')
  statusReply = queuedReply(runId, {})
  laneStart()
  await wait(300)
  laneStart()
  const ms = await failedWithin(runId, at, QUEUE_MS + 400)
  assert.ok(ms != null && ms >= QUEUE_MS - 20, `failed at ${ms} ms`)
  assertNeverPickedUp('QP-10', runId)
  orchestrator.cancel('QP-10')
})

// ---- the pure parts, with an injected clock ----

test('step_run times are read as UTC under a non-UTC TZ', () => {
  assert.notEqual(new Date('2026-12-18T10:00:00').getTimezoneOffset(), 0, 'the test needs a non-UTC zone')
  assert.equal(orchestrator.runTimeMs('2026-12-18 10:00:00'), Date.UTC(2026, 11, 18, 10, 0, 0))
  assert.equal(orchestrator.runTimeMs('2026-12-18T10:00:00.250Z'), Date.UTC(2026, 11, 18, 10, 0, 0, 250))
  assert.ok(Number.isNaN(orchestrator.runTimeMs(null)))
})

test('queueWaitVerdict: one deadline formula for the verdict and the re-arm, and null or unreadable input counts as stuck', () => {
  const nowMs = 1_000_000
  const base = { nowMs, dispatchedMs: nowMs - 500, runState: { state: 'queued', lane: 'pm' }, farmUp: true, runStatesAt: nowMs - 10 }
  const verdict = (over, lastStart = null) => orchestrator.queueWaitVerdict({ ...base, ...over, lastLaneStart: () => lastStart })

  assert.deepEqual(verdict({}), { rearmAt: nowMs - 500 + QUEUE_MS }, 'no lane start ever: the clock runs from dispatch')
  assert.deepEqual(verdict({}, nowMs - 100), { rearmAt: nowMs - 100 + QUEUE_MS })
  assert.deepEqual(verdict({}, nowMs - 9000), { rearmAt: nowMs - 500 + QUEUE_MS }, 'a start before dispatch is not progress')
  assert.deepEqual(verdict({ dispatchedMs: nowMs - QUEUE_MS }), { stuck: true })
  assert.deepEqual(verdict({ runStatesAt: nowMs - 3 * POLL_MS - 1 }), { stuck: true }, 'a stale reply')
  assert.deepEqual(verdict({ runStatesAt: undefined }), { stuck: true }, 'no reply since the farm (re)started')
  assert.deepEqual(verdict({ farmUp: false }), { stuck: true })
  assert.deepEqual(verdict({ runState: null }), { stuck: true })
  assert.deepEqual(verdict({ runState: { state: 'queued', lane: 'toString' } }), { stuck: true })
  assert.deepEqual(verdict({ dispatchedMs: NaN }), { stuck: true })
})
