// HZ-1014 metric lines 2 and 3: a FinTekkers/ui-service item takes its
// "Design the screens" sub-step from the committed
// farm/projects/fintekkers/steps.json, on the farm path (completeFarmRun).
//
// - Metric 2: `design_needed: no — <reason>` skips it with no run, and the
//   served item shows the skip reason; `yes` posts the design run.
// - Metric 3: the design task of an item filed by a US-372-shaped Plan carries
//   the Plan as parent_plan, with its exact design link; an item with no
//   parent Plan carries no parent_plan.
//
// Runs against the REAL farm tree (no HORIZON_FARM_DIR override), and items
// are created through upsertFromGithub, so the snapshot comes from the
// committed file. The DB is a temp file and fetch is a stub farm. The harness
// follows design-substep-farm.test.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-hz1014-design-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
process.env.FARM_RECOVERY_POLL_MS = String(60 * 60 * 1000)
delete process.env.HORIZON_FARM_DIR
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
const { requiredStepIndex } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })
const app = buildApp({ logger: false })
const { cookie } = loginFixtureUser(auth, config)
await app.ready()

const METRIC_STEP = requiredStepIndex('Define how we measure success')
const GUARDRAILS = requiredStepIndex('Set guardrails')
const DESIGN_ID = 'design-screens'
const UI_REPO = 'FinTekkers/ui-service'

const fintekkers = store.createProject('FinTekkers')
db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(fintekkers.id, UI_REPO, 'UI')

const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
const runs = (id) => db.prepare('SELECT id, step_index, substep_id, status FROM step_run WHERE item_id = ? ORDER BY id').all(id)
const roundRows = (id) => db.prepare('SELECT * FROM substep_round WHERE item_id = ? ORDER BY round').all(id)
const events = (id) => db.prepare('SELECT text FROM event WHERE item_id = ? ORDER BY id').all(id).map((e) => e.text)
const served = async (id) => (await app.inject({ method: 'GET', url: '/api/items', headers: { cookie } })).json().items.find((it) => it.id === id)
const activeRun = (id) => runs(id).find((r) => r.status === 'active')

async function nextPost(id, count) {
  const deadline = Date.now() + 3000
  const mine = () => posts.filter((p) => p.item.id === id)
  while (mine().length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  const body = mine()[count - 1]
  assert.ok(body, `${id}: post ${count} reached the farm`)
  return body
}

// Creates a ui-service item through the GitHub sync (so its snapshot comes
// from the committed file) and parks it at the metric step. The sync kicks
// the new item's first step; that run is cancelled and its post dropped, so
// nextPost counts from the metric step.
function syncUiItem(number, title) {
  store.upsertFromGithub({ state: 'open', number, title, body: 'Touches `src/app/free/page.tsx`.', labels: [] }, UI_REPO)
  const id = `UI-${number}`
  assert.deepEqual(JSON.parse(row(id).substeps_json).map((s) => s.id), [DESIGN_ID], `${id}: snapshot from the committed file`)
  orchestrator.cancel(id)
  for (let i = posts.length - 1; i >= 0; i--) if (posts[i].item.id === id) posts.splice(i, 1)
  db.prepare("UPDATE work_item SET cursor = ?, metric = '1. m', guardrails = 'Tests pass.' WHERE id = ?").run(METRIC_STEP, id)
  return id
}

// Runs the item's metric step to the given verdict and returns its task.
async function runMetric(id, verdict) {
  orchestrator.kick(id)
  const metricTask = await nextPost(id, 1)
  assert.equal(metricTask.step.index, METRIC_STEP)
  assert.equal(metricTask.design_verdict, true, `${id}: the metric step is asked for the verdict`)
  await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set the metric', artifacts: { artifact_md: `## Metric\n\n- **design_needed:** ${verdict}` } })
  return metricTask
}

test('metric 2: `design_needed: no — <reason>` skips "Design the screens" with no run and serves "Skipped: <reason>"', async () => {
  const id = syncUiItem(20, 'Reword the pricing footer')
  await runMetric(id, 'no — copy-only change')
  assert.equal(runs(id).filter((r) => r.substep_id === DESIGN_ID).length, 0, 'no design run')
  assert.deepEqual(roundRows(id).map((r) => [r.substep_id, r.kind, r.brief, r.run_id]), [[DESIGN_ID, 'skip', 'copy-only change', null]])
  assert.ok(events(id).includes('Skipped “Design the screens”: copy-only change'), events(id).join(' | '))
  assert.equal(row(id).cursor, GUARDRAILS, 'moved on to "Set guardrails"')
  assert.equal(row(id).substep_pending_json, null)
  const sub = (await served(id)).substeps.find((s) => s.id === DESIGN_ID)
  assert.deepEqual(sub.skip, { reason: 'copy-only change' })
  const next = await nextPost(id, 2)
  orchestrator.cancel(id)
  assert.equal(next.step.index, GUARDRAILS)
  assert.equal(Object.hasOwn(next, 'substep'), false)
})

test('metric 2: `design_needed: yes` posts the design-screens run after the metric step and writes no skip', async () => {
  const id = syncUiItem(21, 'Add the /free/btc-vs-spy page')
  await runMetric(id, 'yes — new page')
  const designTask = await nextPost(id, 2)
  orchestrator.cancel(id)
  assert.equal(designTask.step.index, METRIC_STEP)
  assert.equal(designTask.substep.id, DESIGN_ID)
  assert.equal(designTask.substep.output, 'design')
  assert.equal(roundRows(id).filter((r) => r.kind === 'skip').length, 0, 'no skip round')
  assert.equal(runs(id).filter((r) => r.substep_id === DESIGN_ID).length, 1)
})

// A US-372-shaped Plan whose outcome holds the design canvas link.
const CANVAS = 'https://claude.ai/artifact/BSTcCZ9G9A5WJq3d45Eq9g'
const PLAN_TITLE = 'Free BTC vs SPY comparison'
const PLAN_OUTCOME = `A free page comparing BTC with SPY, with a return distribution chart. Design: ${CANVAS}`
db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id, kind, desc) VALUES ('US-372', ?, 'High', 0, ?, 'plan', ?)").run(PLAN_TITLE, fintekkers.id, PLAN_OUTCOME)

test('metric 3: a ui-service item filed by a Plan gets a design task carrying the Plan and its exact design link', async () => {
  const id = syncUiItem(30, 'Add the /free/btc-vs-spy page')
  db.prepare("INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES ('US-372', ?, 0, 'change', '{}', ?, 'filed', 'test')").run(`key-${id}`, id)
  const metricTask = await runMetric(id, 'yes — new page')
  const designTask = await nextPost(id, 2)
  orchestrator.cancel(id)
  assert.equal(designTask.substep.id, DESIGN_ID)
  assert.deepEqual(designTask.parent_plan, { id: 'US-372', title: PLAN_TITLE, outcome: PLAN_OUTCOME })
  assert.ok(designTask.parent_plan.outcome.includes(CANVAS))
  assert.equal(Object.hasOwn(metricTask, 'parent_plan'), false, 'the metric step carries no parent_plan')
})

test('metric 3: a ui-service item with no parent Plan gets a design task with no parent_plan', async () => {
  const id = syncUiItem(31, 'Add the distribution chart')
  await runMetric(id, 'yes — new chart')
  const designTask = await nextPost(id, 2)
  orchestrator.cancel(id)
  assert.equal(designTask.substep.id, DESIGN_ID)
  assert.equal(Object.hasOwn(designTask, 'parent_plan'), false)
})
