// HZ-1075 guardrail 1: farmd now retries a farm step's spooled result until
// the server answers, so a result is applied at most once and only to a run
// the server still records as active. A replay, or a result for a cancelled,
// requeued or reassigned run, is answered `200 {ok, stale}` and writes
// nothing: no event, no check_flake row, no cursor move. The farmd side is
// farm/tests/test_result_outbox.py.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-result-replay-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_QUEUE_TIMEOUT_MS = '600000' // real timers must never fire here
process.env.FARM_STEP_TIMEOUT_MS = '600000'
delete process.env.GITHUB_TOKEN
delete process.env.GITHUB_WEBHOOK_SECRET

const { db } = await import('../src/db.js')
const { buildApp } = await import('../src/app.js')
const config = await import('../src/config.js')
const store = await import('../src/store.js')
const { STEPS } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
globalThis.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => '' })

const orchestrator = await import('../src/orchestrator.js')
after(() => {
  for (const { id } of db.prepare('SELECT id FROM work_item').all()) orchestrator.cancel(id)
})

const app = buildApp({ logger: false })
after(() => app.close())

// A planning farm step: its /complete opens no PR.
const INDEX = STEPS.findIndex((s) => s.label === 'Architecture review')
const KEY = STEPS[INDEX].key
const OTHER_KEY = STEPS[INDEX + 1].key

function item(id) {
  db.prepare('INSERT INTO work_item (id, title, priority, cursor, repo) VALUES (?, ?, ?, ?, ?)').run(id, id, 'Medium', INDEX, 'acme/replay')
}

function run(itemId, { attempt = 1, status = 'active' } = {}) {
  return Number(
    db
      .prepare('INSERT INTO step_run (item_id, step_index, attempt, agent, status) VALUES (?, ?, ?, ?, ?)')
      .run(itemId, INDEX, attempt, STEPS[INDEX].agent, status).lastInsertRowid,
  )
}

const flake = { test: 'replayed flake', command: 'sh -c npm test', first_output: 'not ok 1', rerun_output: 'ok 1' }

const post = (runId, path, payload) =>
  app.inject({ method: 'POST', url: `/api/farm/steps/${runId}/${path}`, headers: { 'x-farm-secret': config.FARM_SHARED_SECRET }, payload })

const counts = (itemId) => ({
  events: db.prepare('SELECT COUNT(*) AS n FROM event WHERE item_id = ?').get(itemId).n,
  flakes: db.prepare('SELECT COUNT(*) AS n FROM check_flake WHERE item_id = ?').get(itemId).n,
  cursor: db.prepare('SELECT cursor FROM work_item WHERE id = ?').get(itemId).cursor,
})
const statusOf = (runId) => db.prepare('SELECT status FROM step_run WHERE id = ?').get(runId).status

test('a second /complete for a run already closed is stale and writes nothing', async () => {
  item('RP-1')
  const runId = run('RP-1')
  const first = await post(runId, 'complete', { summary: 'done', flakes: [flake], step_key: KEY })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().stale, undefined)
  assert.equal(statusOf(runId), 'done')
  const after1 = counts('RP-1')
  assert.equal(after1.flakes, 1)
  assert.ok(after1.cursor > INDEX, 'the item moved past the step')

  const replay = await post(runId, 'complete', { summary: 'done', flakes: [flake], step_key: KEY })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(replay.json(), { ok: true, stale: true })
  assert.deepEqual(counts('RP-1'), after1, 'no event, no check_flake row, no cursor move')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_run WHERE item_id = ? AND step_index = ?').get('RP-1', INDEX).n, 1, 'one attempt row')
})

for (const path of ['complete', 'fail', 'blocked']) {
  test(`a spooled /${path} for a cancelled run is stale and writes nothing`, async () => {
    const id = `RP-C-${path}`
    item(id)
    const runId = run(id, { status: 'cancelled' })
    const before = counts(id)
    const payload = { complete: { summary: 'done' }, fail: { error: 'boom' }, blocked: { rule: 'a rule', needs: 'a release' } }[path]
    const res = await post(runId, path, { ...payload, flakes: [flake], step_key: KEY })
    assert.equal(res.statusCode, 200, res.body)
    assert.deepEqual(res.json(), { ok: true, stale: true })
    assert.deepEqual(counts(id), before)
    assert.equal(statusOf(runId), 'cancelled')
  })
}

test("a requeued run's old result is stale: the new run stays active and the cursor stays", async () => {
  item('RP-2')
  const oldRun = run('RP-2', { status: 'cancelled' })
  const newRun = run('RP-2', { attempt: 2 })
  const before = counts('RP-2')
  const res = await post(oldRun, 'complete', { summary: 'done', flakes: [flake], step_key: KEY })
  assert.deepEqual(res.json(), { ok: true, stale: true })
  assert.deepEqual(counts('RP-2'), before)
  assert.equal(statusOf(newRun), 'active')
})

test('a result naming another step (a reassigned run) is stale and writes no event', async () => {
  item('RP-3')
  const runId = run('RP-3')
  const before = counts('RP-3')
  const res = await post(runId, 'complete', { summary: 'done', step_key: OTHER_KEY })
  assert.deepEqual(res.json(), { ok: true, stale: true })
  assert.deepEqual(counts('RP-3'), before)
  assert.equal(statusOf(runId), 'active')
})

test('a result that reaches a booting server waits (503) instead of superseding its run, then applies once', async () => {
  item('RP-4')
  const runId = run('RP-4')
  // The farm restarting, as in init() after a deploy: /farm/start is pending.
  db.prepare("INSERT OR REPLACE INTO setting (key, value) VALUES ('farm_project_id', '1')").run()
  let release
  const started = new Promise((resolve) => (release = resolve))
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/farm/start')) await started
    return { ok: true, json: async () => ({ status: 'running' }), text: async () => '' }
  }
  try {
    orchestrator.ensureFarm()
    assert.equal(orchestrator.getFarmState().status, 'restarting')
    const before = counts('RP-4')
    const early = await post(runId, 'complete', { summary: 'done', flakes: [flake], step_key: KEY })
    assert.equal(early.statusCode, 503, early.body)
    assert.equal(statusOf(runId), 'active', 'the run is not superseded')
    assert.deepEqual(counts('RP-4'), before, 'no event, no check_flake row, no cursor move')

    release()
    for (let i = 0; i < 100 && orchestrator.getFarmState().status !== 'running'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(orchestrator.getFarmState().status, 'running')
    const retry = await post(runId, 'complete', { summary: 'done', flakes: [flake], step_key: KEY })
    assert.equal(retry.statusCode, 200, retry.body)
    assert.equal(retry.json().stale, undefined)
    assert.equal(statusOf(runId), 'done')
    const after = counts('RP-4')
    assert.equal(after.flakes, 1)
    assert.ok(after.cursor > INDEX, 'the item moved past the step')
  } finally {
    globalThis.fetch = realFetch
  }
})
