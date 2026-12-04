// HZ-1002 metric 3, the server-to-farm hand-off: a FinTekkers golden_cases
// sub-step is dispatched with `citable_docs` — every registered, indexed doc
// with its id, short name and sections — in exactly the shape committed as
// fixtures/hz-1002-citable-docs.json, the same file
// farm/tests/test_golden_cases_prompt.py renders. A project with no registry
// gets no citable_docs key.
//
// Runs against the REAL farm tree (no HORIZON_FARM_DIR override), so the
// committed quant_resources.json is what is read.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-hz1002-farm-')), 'test.db')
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

const REPO_ROOT = join(import.meta.dirname, '../..')
const REGISTRY = JSON.parse(readFileSync(join(REPO_ROOT, 'farm/projects/fintekkers/quant_resources.json'), 'utf8'))
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/hz-1002-citable-docs.json', import.meta.url), 'utf8'))

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const { knowledgeSlug } = await import('../src/knowledgeDocs.js')
const { requiredStepIndex } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })

const METRIC_STEP = requiredStepIndex('Define how we measure success')
const GOLDEN = {
  id: 'quant-golden-cases',
  label: 'Quant golden cases',
  kind: 'opening',
  anchor: METRIC_STEP,
  persona: 'quant',
  output: 'golden_cases',
  applies: { labels: ['quant'], repos: [], paths: [] },
}
const projectOf = (name) =>
  db.prepare('SELECT id FROM project WHERE name = ?').get(name)?.id ??
  Number(db.prepare('INSERT INTO project (name, enabled, definitions_enabled) VALUES (?, 1, 1)').run(name).lastInsertRowid)
const fintekkers = projectOf('FinTekkers')
const horizon = projectOf('Horizon')
db.prepare('UPDATE project SET definitions_enabled = 1 WHERE id IN (?, ?)').run(fintekkers, horizon)

// Index exactly the fixture's documents, at the registry's repo and path.
const byId = Object.fromEntries(REGISTRY.resources.map((r) => [r.id, r]))
const insertDoc = db.prepare(
  "INSERT INTO knowledge_doc (project_id, slug, repo, path, source_sha, status, sections_json, extracted_at) VALUES (?, ?, ?, ?, 'abc', 'extracted', ?, datetime('now'))",
)
for (const doc of FIXTURE.citable_docs) {
  const { repo, path } = byId[doc.id].library
  insertDoc.run(fintekkers, knowledgeSlug(repo, path), repo, path, JSON.stringify(doc.sections.map((s, i) => ({ ...s, page: i + 1 }))))
}
insertDoc.run(horizon, 'bond-math', 'FinTekkers/docs', 'specs/bond math.pdf', JSON.stringify([{ id: 'accrual', title: '2.1 Accrual', page: 4 }]))

const activeRun = (id) => db.prepare("SELECT id FROM step_run WHERE item_id = ? AND status = 'active' ORDER BY id DESC").get(id)
async function nextPost(id, count) {
  const deadline = Date.now() + 3000
  const mine = () => posts.filter((p) => p.item.id === id)
  while (mine().length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  const body = mine()[count - 1]
  assert.ok(body, `${id}: post ${count} reached the farm`)
  return body
}

// The golden-cases sub-step's /steps/run body for a new item in projectId.
async function goldenTask(id, projectId) {
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, project_id, desc, metric, guardrails, substeps_json) VALUES (?, 'Golden docs', 'Medium', ?, ?, 'Price it.', '1. m', 'Tests pass.', ?)",
  ).run(id, METRIC_STEP, projectId, JSON.stringify([GOLDEN]))
  orchestrator.kick(id)
  const metricTask = await nextPost(id, 1)
  assert.equal(metricTask.substep ?? null, null)
  assert.ok(!('citable_docs' in metricTask), 'the anchor step itself gets no citable_docs')
  await orchestrator.completeFarmRun(activeRun(id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric\n\n1. m' } })
  const body = await nextPost(id, 2)
  assert.equal(body.substep.output, 'golden_cases')
  orchestrator.cancel(id)
  return body
}

test('a FinTekkers golden_cases sub-step is dispatched with citable_docs in the committed fixture’s shape', async () => {
  const body = await goldenTask('VS-HAND', fintekkers)
  assert.deepEqual(body.citable_docs, FIXTURE.citable_docs)
  for (const doc of body.citable_docs) {
    assert.deepEqual(Object.keys(doc), ['id', 'short_name', 'sections'])
    for (const section of doc.sections) assert.deepEqual(Object.keys(section), ['id', 'title'])
  }
})

test('a project with no registry: the golden_cases sub-step body has no citable_docs key', async () => {
  const body = await goldenTask('HO-HAND', horizon)
  assert.ok(!('citable_docs' in body))
})
