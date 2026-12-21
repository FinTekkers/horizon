// HZ-1078: farmd holds a check-running run in its queue while the check queue
// is full, and names it with `hold: 'check_capacity'` on /runs/status. The
// server's queue watchdog must never fail such a run as never picked up — a
// held run is never dropped — but stale farm data, a cleared hold or a run
// that already started get today's watchdog.
//
// Real timers with short, distinct budgets, like orchestrator-timeout.test.mjs:
//   FARM_QUEUE_TIMEOUT_MS = 300ms — the queue-wait bound
//   FARM_STEP_TIMEOUT_MS  = 200ms — the execution bound

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-orch-hold-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_QUEUE_TIMEOUT_MS = '300'
process.env.FARM_STEP_TIMEOUT_MS = '200'
// Tests drive pollRunStates() directly; init()'s own poll never fires.
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { STEPS } = await import('../../domain/js/lifecycle.js')
const orchestrator = await import('../src/orchestrator.js')

store.purgeDemoItems()

const HELD_REASON = 'Waiting for check capacity (2 runs waiting for 2 check slots)'
let runsStatusResponse = { states: {} }
globalThis.fetch = async (url) => {
  const body = String(url).endsWith('/runs/status') ? runsStatusResponse : {}
  return { ok: true, json: async () => body }
}

// Wires store's run-state provider onto the orchestrator's poll cache, as
// server.js does at boot (a no-op otherwise on this empty db).
orchestrator.init({ info: () => {}, warn: () => {} })

const insertItem = db.prepare('INSERT INTO work_item (id, title, priority, cursor) VALUES (?, ?, ?, ?)')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const activeRunId = (itemId) => db.prepare("SELECT id FROM step_run WHERE item_id = ? AND status = 'active'").get(itemId).id
const stepRun = (runId) => db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)

function held(runId) {
  orchestrator.setRunStateForTest(runId, 'queued', HELD_REASON, { hold: orchestrator.CHECK_CAPACITY_HOLD })
}

test('a run farmd reports held for check capacity outlives the queue watchdog, and keeps its hold on the item', async () => {
  insertItem.run('H-1', 'Held for check capacity', 'Medium', 4)
  orchestrator.kick('H-1')
  await wait(10)
  const runId = activeRunId('H-1')
  runsStatusResponse = { states: { [runId]: { state: 'queued', reason: HELD_REASON, hold: 'check_capacity' } } }
  await orchestrator.pollRunStates()

  const activeRun = store.listItems().find((it) => it.id === 'H-1').activeRun
  assert.equal(activeRun.hold, orchestrator.CHECK_CAPACITY_HOLD)
  assert.equal(activeRun.reason, HELD_REASON)

  await wait(400) // past one queue timeout
  await orchestrator.pollRunStates()
  await wait(350) // past the re-armed one
  assert.equal(stepRun(runId).status, 'active', 'a held run must never be failed as never picked up')

  assert.deepEqual(orchestrator.markFarmRunStarted(runId), { ok: true, active: true })
  orchestrator.cancel('H-1')
})

test('stale run states never hold a run open: the watchdog fails it as today', async () => {
  insertItem.run('H-2', 'Held, but the farm stopped answering', 'Medium', 4)
  orchestrator.kick('H-2')
  await wait(10)
  const runId = activeRunId('H-2')
  held(runId)
  const realNow = Date.now
  // HZ-1079: a reply older than 3 poll intervals (3h here) is stale.
  Date.now = () => realNow() + 3 * 60 * 60 * 1000 + 1000
  try {
    await wait(400)
  } finally {
    Date.now = realNow
  }
  const run = stepRun(runId)
  assert.equal(run.status, 'cancelled')
  assert.match(run.output, /^FAILED: step was never picked up by the farm/)
  orchestrator.cancel('H-2') // never_picked_up auto-retries; clear the retried run's timer
})

test('a cleared hold stops protecting the run: the next firing fails it while it waits for an agent slot', async () => {
  insertItem.run('H-3', 'Hold cleared, still not started', 'Medium', 4)
  orchestrator.kick('H-3')
  await wait(10)
  const runId = activeRunId('H-3')
  held(runId)
  await wait(400) // the first firing re-arms
  assert.equal(stepRun(runId).status, 'active')

  orchestrator.setRunStateForTest(runId, 'queued', 'waiting for a free agent slot (5/5 in use)')
  await wait(350)
  const run = stepRun(runId)
  assert.equal(run.status, 'cancelled')
  assert.match(run.output, /^FAILED: step was never picked up by the farm/)
  orchestrator.cancel('H-3')
})

function activeStepRunRow(itemId, { agentStartedAt = null, startedAt }) {
  return db
    .prepare(
      `INSERT INTO step_run (item_id, step_index, attempt, agent, status, started_at, agent_started_at)
       VALUES (?, 4, 1, ?, 'active', ?, ?)`,
    )
    .run(itemId, STEPS[4].agent, startedAt, agentStartedAt).lastInsertRowid
}

test('after a server restart, a held queued run is re-armed, not failed; a started run times out as today', async () => {
  insertItem.run('H-4', 'Held across a server restart', 'Medium', 4)
  insertItem.run('H-5', 'Started across a server restart', 'Medium', 4)
  const longAgo = new Date(Date.now() - 5_000).toISOString()
  const queuedId = activeStepRunRow('H-4', { startedAt: longAgo })
  const startedId = activeStepRunRow('H-5', { startedAt: longAgo, agentStartedAt: longAgo })
  held(queuedId)
  held(startedId) // a hold never protects a run the farm already started

  orchestrator.rearmFarmRuns()
  await wait(100)

  assert.equal(stepRun(queuedId).status, 'active', 'its queue budget is spent, but it is held')
  const started = stepRun(startedId)
  assert.equal(started.status, 'cancelled')
  assert.match(started.output, /^FAILED: step timed out/)

  orchestrator.cancel('H-4')
  orchestrator.cancel('H-5')
})
