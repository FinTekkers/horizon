// HO-851 metric lines 1 and 3 on the farm path (completeFarmRun), beside the
// mock path in design-substep.test.mjs: the metric step of an item with a
// design sub-step is asked for its verdict; a `no` verdict skips the sub-step
// with no run; a design-only send-back's run is told its round and brief, and
// comes straight back to the gate without "Set guardrails". A task for an
// item without a design carries none of these fields.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-design-farm-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
process.env.FARM_RECOVERY_POLL_MS = String(60 * 60 * 1000)
for (const key of ['FARM_STEP_INDEXES', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'HORIZON_REPO']) delete process.env[key]

const posts = []
globalThis.fetch = async (url, opts) => {
  const body = opts?.body ? JSON.parse(opts.body) : null
  if (String(url).includes('/steps/run')) posts.push(body)
  return { ok: true, status: 200, json: async () => ({}) }
}

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { requiredStepIndex, stepKeyAt } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })
const app = buildApp({ logger: false })
const { cookie, pin } = loginFixtureUser(auth, config)
await app.ready()

const METRIC_STEP = requiredStepIndex('Define how we measure success')
const GUARDRAILS = requiredStepIndex('Set guardrails')
const FIRST_GATE = requiredStepIndex('Approve & prioritize this work')
const DESIGN = { id: 'design-screens', label: 'Design the screens', kind: 'opening', anchor: METRIC_STEP, persona: null, output: 'design', applies: { labels: ['design'], repos: [], paths: [] } }
const projectId = Number(db.prepare("INSERT INTO project (name, enabled, definitions_enabled) VALUES ('Design farm', 1, 1)").run().lastInsertRowid)

const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
const runs = (id) => db.prepare('SELECT id, step_index, substep_id, status FROM step_run WHERE item_id = ? ORDER BY id').all(id)
const roundRows = (id) => db.prepare('SELECT * FROM substep_round WHERE item_id = ? ORDER BY round').all(id)
const DESIGN_KEYS = ['design_verdict', 'design_round', 'parent_plan']

async function nextPost(id, count) {
  const deadline = Date.now() + 3000
  const mine = () => posts.filter((p) => p.item.id === id)
  while (mine().length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  const body = mine()[count - 1]
  assert.ok(body, `${id}: post ${count} reached the farm`)
  return body
}
const activeRun = (id) => runs(id).find((r) => r.status === 'active')

test('farm path: a `no` verdict skips with no run, and a design-only send-back returns straight to the gate', async () => {
  const id = 'DF-FARM'
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, project_id, desc, metric, guardrails, substeps_json) VALUES (?, 'Farm design', 'Medium', ?, ?, 'Ship it.', '1. m', 'Tests pass.', ?)",
  ).run(id, METRIC_STEP, projectId, JSON.stringify([DESIGN]))

  orchestrator.kick(id)
  const metricTask = await nextPost(id, 1)
  assert.equal(metricTask.design_verdict, true, 'the metric step is asked for the verdict')
  assert.equal(Object.hasOwn(metricTask, 'design_round'), false)
  await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric\n\n- **design_needed:** no — backend only' } })

  assert.equal(row(id).cursor, GUARDRAILS, 'the item moved on')
  assert.equal(runs(id).filter((r) => r.substep_id === DESIGN.id).length, 0, 'a farm-path skip writes no run')
  assert.deepEqual(roundRows(id).map((r) => [r.kind, r.brief]), [['skip', 'backend only']])

  const guardrailsTask = await nextPost(id, 2)
  for (const key of DESIGN_KEYS) assert.equal(Object.hasOwn(guardrailsTask, key), false, `"Set guardrails" carries no ${key}`)
  await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set guardrails', artifacts: {} })
  assert.equal(row(id).cursor, FIRST_GATE)

  const res = await app.inject({
    method: 'POST',
    url: `/api/items/${id}/move`,
    headers: { cookie, 'x-human-key': pin },
    payload: { stepKey: `${stepKeyAt(METRIC_STEP)}#${DESIGN.id}`, from: stepKeyAt(FIRST_GATE), note: 'Draw the board after all.' },
  })
  assert.equal(res.statusCode, 200, res.body)
  const designTask = await nextPost(id, 3)
  assert.equal(designTask.substep.output, 'design')
  assert.deepEqual(designTask.design_round, { n: 2, brief: 'Draw the board after all.' })
  assert.equal(Object.hasOwn(designTask, 'design_verdict'), false)
  const before = runs(id).length
  await orchestrator.completeFarmRun(activeRun(id).id, {
    summary: 'drew the board',
    artifacts: { artifact_md: 'New canvas.\n\nwhat_changed: drew the board and its filters' },
  })

  const it = row(id)
  assert.deepEqual([it.cursor, it.substep_cursor, it.substep_pending_json], [FIRST_GATE, null, null], 'straight back to the gate')
  assert.equal(runs(id).length, before, 'no other run started')
  assert.equal(runs(id).filter((r) => r.step_index === GUARDRAILS).length, 1, 'the "Set guardrails" run count is unchanged')
  assert.equal(posts.filter((p) => p.item.id === id).length, 3)
  assert.deepEqual(
    roundRows(id).map((r) => [r.round, r.kind, r.brief, r.what_changed]),
    [
      [1, 'skip', 'backend only', null],
      [2, 'run', 'Draw the board after all.', 'drew the board and its filters'],
    ],
  )
})

// HZ-1045: a design sub-step the `ui` label alone brings in. Its anchor is
// not asked for the verdict — the flag is the classification — and the round
// runs on the flag with the flag's reason as its brief; with the flag off it
// is skipped as not UI work.
const UI_ONLY = { ...DESIGN, applies: { labels: ['ui'], repos: [], paths: [] } }
test('farm path: a ui-only design runs on the flag with its reason, and is skipped without it, with no verdict asked', async () => {
  for (const [id, ui, reason] of [
    ['DF-UI-ON', 1, 'adds a filter to the Board'],
    ['DF-UI-OFF', 0, null],
  ]) {
    db.prepare(
      "INSERT INTO work_item (id, title, priority, cursor, project_id, desc, metric, guardrails, substeps_json, ui, ui_source, ui_reason) VALUES (?, 'UI only', 'Medium', ?, ?, 'Ship it.', '1. m', 'Tests pass.', ?, ?, 'agent', ?)",
    ).run(id, METRIC_STEP, projectId, JSON.stringify([UI_ONLY]), ui, reason)
    orchestrator.kick(id)
    const metricTask = await nextPost(id, 1)
    assert.equal(Object.hasOwn(metricTask, 'design_verdict'), false, `${id}: no verdict asked`)
    // A verdict in the artifact is ignored: the flag decides.
    await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set the metric', artifacts: { artifact_md: `design_needed: ${ui ? 'no' : 'yes'} — ignored` } })
    if (ui) {
      assert.deepEqual([row(id).cursor, row(id).substep_cursor], [METRIC_STEP, DESIGN.id])
      assert.equal((await nextPost(id, 2)).design_round.brief, 'Marked as UI work: adds a filter to the Board')
    } else {
      assert.equal(row(id).cursor, GUARDRAILS)
      assert.deepEqual(roundRows(id).map((r) => [r.kind, r.brief]), [['skip', 'Not UI work (no ui label)']])
    }
    orchestrator.cancel(id)
  }
})

test('farm path: an item without a design sub-step gets no design field on its metric step', async () => {
  const id = 'DF-PLAIN'
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id, metric) VALUES (?, 'Plain', 'Medium', ?, ?, '1. m')").run(id, METRIC_STEP, projectId)
  orchestrator.kick(id)
  const body = await nextPost(id, 1)
  orchestrator.cancel(id)
  for (const key of DESIGN_KEYS) assert.equal(Object.hasOwn(body, key), false)
})

// HZ-996: a "Design the screens" run of an item filed by a Plan carries the
// Plan as parent_plan { id, title, outcome } — the keys the farm's
// farm/tests/test_design_parent_plan.py fixture renders. No filed parent, or a
// parent that is not a Plan, gives no key; no other step's task carries it;
// and the run writes nothing to the Plan or its spawn row.
const PLAN_OUTCOME = 'Plan revisions. Design: https://claude.ai/artifact/NNf6NK7bpLGoGesSL5pnrG'
db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id, kind, desc) VALUES ('DF-PLAN', 'Plan revisions', 'Medium', 0, ?, 'plan', ?)").run(projectId, PLAN_OUTCOME)
db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id, kind, desc) VALUES ('DF-TASK', 'A task', 'Medium', 0, ?, 'task', 'Task text.')").run(projectId)
const fileUnder = (parentId, childId) =>
  db
    .prepare("INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, ?, 0, 'change', '{}', ?, 'filed', 'test')")
    .run(parentId, `key-${childId}`, childId)
const planRow = () => db.prepare("SELECT title, desc, updated_at FROM work_item WHERE id = 'DF-PLAN'").get()
const spawnRow = (childId) => db.prepare('SELECT status, updated_at FROM item_spawn WHERE child_id = ?').get(childId)

// Inserts an item with a design sub-step, filed under parentId when given.
function insertChild(id, parentId) {
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, project_id, desc, metric, guardrails, substeps_json) VALUES (?, 'Child', 'Medium', ?, ?, 'Ship it.', '1. m', 'Tests pass.', ?)",
  ).run(id, METRIC_STEP, projectId, JSON.stringify([DESIGN]))
  if (parentId) fileUnder(parentId, id)
}
// Runs the item's metric step (the design_verdict post) to a `yes` verdict
// and returns both posts: [metric task, design task].
async function runToDesign(id) {
  orchestrator.kick(id)
  const metricTask = await nextPost(id, 1)
  await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric\n\n- **design_needed:** yes — new board' } })
  const designTask = await nextPost(id, 2)
  orchestrator.cancel(id)
  return [metricTask, designTask]
}

test('farm path: a design run of an item filed by a Plan carries the Plan, read only', async () => {
  insertChild('DF-CHILD', 'DF-PLAN')
  const planBefore = planRow()
  const spawnBefore = spawnRow('DF-CHILD')
  const [metricTask, designTask] = await runToDesign('DF-CHILD')
  assert.equal(designTask.substep.output, 'design')
  assert.deepEqual(designTask.parent_plan, { id: 'DF-PLAN', title: 'Plan revisions', outcome: PLAN_OUTCOME })
  assert.equal(metricTask.design_verdict, true, 'the metric post is the design_verdict post')
  assert.equal(Object.hasOwn(metricTask, 'parent_plan'), false, 'the metric step carries no parent_plan')
  assert.deepEqual(planRow(), planBefore, 'the Plan row is unchanged')
  assert.deepEqual(spawnRow('DF-CHILD'), spawnBefore, 'the spawn row is unchanged')
  assert.equal(spawnBefore.status, 'filed')
})

test('farm path: a design run with no filed parent, or a Task parent, carries no parent_plan', async () => {
  insertChild('DF-ORPHAN', null)
  insertChild('DF-TASKCHILD', 'DF-TASK')
  for (const id of ['DF-ORPHAN', 'DF-TASKCHILD']) {
    const [metricTask, designTask] = await runToDesign(id)
    assert.equal(designTask.substep.output, 'design', id)
    assert.ok(designTask.design_round, id)
    assert.equal(Object.hasOwn(designTask, 'parent_plan'), false, `${id}: no parent_plan`)
    assert.equal(Object.hasOwn(metricTask, 'parent_plan'), false, id)
  }
})
