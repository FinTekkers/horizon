// HZ-1015: the project agents' light snapshot (GET /api/farm/snapshot
// ?scope=agent) and the per-item detail routes, through the real app.
//
// The fixture is the live DB's size: 1,136 items, 12,400 step runs and 33,700
// events. The light snapshot holds one line per open, unabandoned item of an
// enabled project, is under 1 MB and builds in under 1 s, where scope=enabled
// (unchanged, for its other callers) carries every item with its step
// outputs. Detail for a named item is fenced to its project.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { endIndex, stepsFor } from '../../domain/js/lifecycle.js'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-snapshot-')), 'test.db')
process.env.FARM_SHARED_SECRET = 'agent-snapshot-farm-secret'
for (const key of ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_HOME', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

const { db } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
const app = buildApp({ logger: false })
await app.ready()
after(() => app.close())

const FARM = { 'x-farm-secret': 'agent-snapshot-farm-secret' }
const get = (url, headers = FARM) => app.inject({ method: 'GET', url, headers })
const project = (name, prefix, enabled = 1) => {
  const id = Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, ?)').run(name, enabled).lastInsertRowid)
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(id, `snap-org/${prefix.toLowerCase()}`, prefix)
  return id
}
const A = project('Snap Alpha', 'SNA')
const B = project('Snap Bravo', 'SNB')
const OFF = project('Snap Off', 'SNO', 0)
// With no active project scopeFilter passes every row, a disabled project's
// included; the live farm always has one.
settings.setSetting('active_project_id', String(A))

const insertItem = db.prepare(
  `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id, paused, abandoned_at, pr, pr_url, pr_mergeable, release_tag, release_url)
   VALUES (@id, @title, @priority, @desc, @metric, '- A guardrail.', @cursor, 'change', @project_id, @paused, @abandoned_at, @pr, @pr_url, @pr_mergeable, @release_tag, @release_url)`,
)
const insertRun = db.prepare(
  `INSERT INTO step_run (item_id, step_index, attempt, agent, status, output, artifact, started_at, ended_at)
   VALUES (?, ?, ?, 'eng', ?, ?, ?, ?, ?)`,
)
const insertEvent = db.prepare("INSERT INTO event (item_id, who, text, color, initials) VALUES (?, 'Farm', ?, 'blue', 'FA')")
const item = (fields) =>
  insertItem.run({
    priority: 'High', metric: '- A metric.', paused: 0, abandoned_at: null, pr: null, pr_url: null, pr_mergeable: null, release_tag: null, release_url: null,
    ...fields,
  })

// ---- the live-size fixture ----
const ITEMS = 1136
const RUNS = 12400
const EVENTS = 33700
const CLOSED = endIndex('change')
const OPEN_STEPS = stepsFor('change').map((s) => s.index).filter((i) => i < CLOSED)
const DESC = 'An outcome line that a real item would carry. '.repeat(45) // ~2 KB
const OUTPUT = 'A step summary. '.repeat(15)
const ARTIFACT = '## Artifact\nA paragraph of a real artifact. '.repeat(25) // ~1 KB
const bulkId = (i) => `${i % 12 === 8 ? 'SNO' : i % 2 ? 'SNB' : 'SNA'}-${i + 1}`
const expected = { open: new Set(), closed: new Set(), abandoned: new Set(), disabled: new Set(), paused: new Set() }
db.transaction(() => {
  for (let i = 0; i < ITEMS; i++) {
    const id = bulkId(i)
    const projectId = i % 12 === 8 ? OFF : i % 2 ? B : A
    const open = i % 4 === 0
    const abandoned = open && i % 40 === 0
    const paused = open && !abandoned && i % 20 === 4
    item({
      id, title: `Bulk item ${i}`, desc: DESC, project_id: projectId,
      cursor: open ? OPEN_STEPS[(i / 4) % OPEN_STEPS.length] : CLOSED,
      paused: paused ? 1 : 0, abandoned_at: abandoned ? '2026-12-01 10:00:00' : null,
    })
    if (!open) expected.closed.add(id)
    else if (abandoned) expected.abandoned.add(id)
    else if (projectId === OFF) expected.disabled.add(id)
    else {
      expected.open.add(id)
      if (paused) expected.paused.add(id)
    }
  }
  for (let r = 0; r < RUNS; r++) {
    const id = bulkId(r % ITEMS)
    const active = r >= RUNS - ITEMS && expected.open.has(id) && r % 3 === 0
    insertRun.run(id, r % 20, 1 + Math.floor(r / ITEMS), active ? 'active' : 'done', OUTPUT, active ? null : ARTIFACT, '2026-12-01 09:00:00', active ? null : '2026-12-01 09:30:00')
  }
  for (let e = 0; e < EVENTS; e++) insertEvent.run(bulkId(e % ITEMS), `Event ${e} on this item.`)
})()

// ---- the shape fixture farm/tests reads (fixtures/agent_snapshot_response.json) ----
const SHAPE = JSON.parse(readFileSync(join(import.meta.dirname, '../../farm/tests/fixtures/agent_snapshot_response.json'), 'utf8'))
const shapeGate = stepsFor('change').find((s) => s.kind === 'gate' && s.index > 0)
item({
  id: 'SNA-5001', title: 'Shape item at a gate', desc: 'Shape outcome.', metric: '- Shape metric.', project_id: A, cursor: shapeGate.index,
  pr: 4242, pr_url: 'https://github.com/snap-org/sna/pull/4242', pr_mergeable: 0, release_tag: 'v9.9.9', release_url: 'https://github.com/snap-org/sna/releases/tag/v9.9.9',
})
insertRun.run('SNA-5001', 0, 1, 'done', 'Shape step summary.', '## Shape artifact\nIt carries detail.', '2026-12-02 09:00:00', '2026-12-02 09:10:00')
item({ id: 'SNA-5002', title: 'Shape item running', desc: 'Running outcome.', project_id: A, cursor: OPEN_STEPS[0] })
insertRun.run('SNA-5002', OPEN_STEPS[0], 2, 'active', null, null, '2026-12-02 10:00:00', null)
// HZ-1055: a fixed updated_at, the basis a proposal carries.
db.prepare("UPDATE work_item SET updated_at = '2026-12-02 10:05:00' WHERE id IN ('SNA-5001', 'SNA-5002')").run()
// Unowned (a local item with no project) and abandoned, for the fence and filter cases.
item({ id: 'LOC-1', title: 'Unowned item', desc: 'Unowned outcome.', project_id: null, cursor: OPEN_STEPS[0] })

// ---- metric 1: open items only, no outputs, under 1 MB (scope=enabled is over) ----

test('metric 1: scope=agent holds only open items of enabled projects, with no outputs, under 1 MB; scope=enabled is over 1 MB', async () => {
  const res = await get('/api/farm/snapshot?scope=agent')
  assert.equal(res.statusCode, 200)
  const body = res.json()
  const ids = new Set(body.items.map((it) => it.id))
  for (const id of expected.open) assert.ok(ids.has(id), `${id} is open and should be listed`)
  for (const id of expected.paused) assert.ok(ids.has(id), `${id} is paused and open, so it should be listed`)
  for (const kind of ['closed', 'abandoned', 'disabled']) {
    for (const id of expected[kind]) assert.ok(!ids.has(id), `${id} is ${kind} and should not be listed`)
  }
  assert.equal(body.items.length, expected.open.size + 3) // + SNA-5001, SNA-5002, LOC-1
  for (const it of body.items) {
    for (const heavy of ['stepOutputs', 'desc', 'metric', 'artifact', 'events']) assert.ok(!(heavy in it), `${it.id} carries ${heavy}`)
  }
  assert.deepEqual(body.projects.map((p) => p.id).filter((id) => [A, B, OFF].includes(id)), [A, B, OFF])
  assert.equal(body.activeProjectId, A)
  assert.ok(Buffer.byteLength(res.body) < 1_000_000, `scope=agent is ${Buffer.byteLength(res.body)} bytes`)

  const heavy = await get('/api/farm/snapshot?scope=enabled')
  assert.equal(heavy.statusCode, 200)
  assert.ok(Buffer.byteLength(heavy.body) > 1_000_000, `scope=enabled is only ${Buffer.byteLength(heavy.body)} bytes — the fixture is too light to prove anything`)
})

test('metric 1: the light item and the detail body match the shape farm/tests renders', async () => {
  const body = (await get('/api/farm/snapshot?scope=agent')).json()
  const light = body.items.filter((it) => it.id.startsWith('SNA-500')).map((it) => ({ ...it, project_id: it.project_id === A ? 'A' : it.project_id }))
  assert.deepEqual(light, SHAPE.items)

  const detail = (await get(`/api/farm/projects/${A}/items/SNA-5001`)).json()
  const prompted = {
    id: detail.id, desc: detail.desc, metric: detail.metric, pr: detail.pr, pr_url: detail.pr_url, release_tag: detail.release_tag, release_url: detail.release_url,
    stepOutputs: Object.fromEntries(Object.entries(detail.stepOutputs).map(([k, o]) => [k, { output: o.output, attempt: o.attempt, artifact: o.artifact, label: o.label }])),
  }
  assert.deepEqual(prompted, SHAPE.detail)
})

// ---- metric 3: under 1 s at live size ----

test('metric 3: GET /api/farm/snapshot?scope=agent with JSON.parse takes under 1 s on the live-size fixture', async () => {
  const run = async () => {
    const started = performance.now()
    const res = await get('/api/farm/snapshot?scope=agent')
    JSON.parse(res.body)
    return performance.now() - started
  }
  await run() // warm-up: prepared statements, JIT
  const ms = await run()
  assert.ok(ms < 1000, `scope=agent took ${ms.toFixed(0)} ms`)
})

// ---- guardrail 1: the project fence on the detail routes ----

test("guardrail 1: another project's item is the same 404 as a missing one; unowned items read on both routes", async () => {
  const foreign = await get(`/api/farm/projects/${A}/items/SNB-2`)
  const missing = await get(`/api/farm/projects/${A}/items/SNA-999999`)
  assert.deepEqual([foreign.statusCode, foreign.json()], [404, { error: 'not_found' }])
  assert.deepEqual([missing.statusCode, missing.body], [foreign.statusCode, foreign.body])
  assert.ok(!foreign.body.includes('Bulk item'))

  const own = await get(`/api/farm/projects/${B}/items/SNB-2`)
  assert.equal(own.statusCode, 200)
  assert.equal(own.json().desc, DESC)
  assert.ok(Object.keys(own.json().stepOutputs).length > 0)

  // A closed or abandoned item of the project still reads: a turn may name one.
  for (const id of [[...expected.closed].find((x) => x.startsWith('SNB-')), [...expected.abandoned].find((x) => x.startsWith('SNA-'))]) {
    const res = await get(`/api/farm/projects/${id.startsWith('SNA-') ? A : B}/items/${id}`)
    assert.equal(res.statusCode, 200, id)
    assert.equal(res.json().id, id)
  }

  for (const url of [`/api/farm/projects/${A}/items/LOC-1`, `/api/farm/projects/${B}/items/LOC-1`, '/api/farm/unowned-items/LOC-1']) {
    const res = await get(url)
    assert.equal(res.statusCode, 200, url)
    assert.equal(res.json().desc, 'Unowned outcome.')
  }
  const shared = await get('/api/farm/unowned-items/SNA-5001')
  assert.deepEqual([shared.statusCode, shared.json()], [404, { error: 'not_found' }])

  const offItem = [...expected.disabled][0]
  const disabled = await get(`/api/farm/projects/${OFF}/items/${offItem}`)
  assert.deepEqual([disabled.statusCode, disabled.json()], [409, { error: 'project_disabled' }])
  const unknown = await get('/api/farm/projects/999999/items/SNA-5001')
  assert.deepEqual([unknown.statusCode, unknown.json()], [404, { error: 'project_not_found' }])
  // Outside the enabled scope: a disabled project's item is no unowned item either.
  assert.equal((await get(`/api/farm/unowned-items/${offItem}`)).statusCode, 404)

  for (const url of [`/api/farm/projects/${A}/items/SNA-5001`, '/api/farm/unowned-items/LOC-1']) {
    assert.equal((await get(url, {})).statusCode, 401, url)
  }
})

// ---- guardrail 2: scope=enabled and the default are unchanged ----

test('guardrail 2: scope=enabled and the default still carry stepOutputs and closed items', async () => {
  const closedId = [...expected.closed].find((id) => id.startsWith('SNA-'))
  for (const url of ['/api/farm/snapshot?scope=enabled', '/api/farm/snapshot']) {
    const body = (await get(url)).json()
    const closed = body.items.find((it) => it.id === closedId)
    assert.ok(closed, `${url} lists closed item ${closedId}`)
    assert.equal(closed.currentStep.kind, 'done')
    assert.equal(closed.desc, DESC)
    assert.ok(Object.keys(closed.stepOutputs).length > 0, `${url} carries stepOutputs`)
    assert.ok('farm' in body && 'deployBlock' in body, `${url} keeps the board's top-level fields`)
  }
})
