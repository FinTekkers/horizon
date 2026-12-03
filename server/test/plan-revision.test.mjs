// HZ-988 metrics 1 and 2: revision 1 records a Plan's outcome, changes list,
// metric and guardrails as they stand, and leaves the Plan's stored rows
// byte-identical. Each later save that changes a field records revision n+1
// holding exactly the changed fields, old and new, against revision n; a save
// that changes nothing records nothing. "Save" is createRevision — the POST
// /api/items/:id/plan-revisions — not a draft save or a GitHub sync.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-revision-')), 'test.db')
delete process.env.GITHUB_WEBHOOK_SECRET
delete process.env.FARM_URL

const { db } = await import('../src/db.js')
const { createRevision, currentPlanFields, listRevisions } = await import('../src/planRevision.js')
const { PLAN_REVISION_FIELDS } = await import('../../domain/js/planRevision.js')

const ACTOR = 'Plan Owner'
const DRAFT_TITLES = ['Plan revision table', 'Revisions list']

let seq = 0
function seedPlan({ draft = true } = {}) {
  const id = `PR-${++seq}`
  db.prepare(
    `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind)
     VALUES (?, ?, 'High', ?, ?, ?, 0, 'plan')`,
  ).run(id, `Plan ${id}`, 'Answer what we decided, and when.', '1. Revision 1 stores the fields.', '- Append-only.')
  if (draft) {
    const doc = { items: DRAFT_TITLES.map((title) => ({ title })) }
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(
      id,
      JSON.stringify(doc),
    )
  }
  return id
}

// Every stored row the Plan owns outside plan_revision, as text.
const planRows = (id) =>
  JSON.stringify({
    workItem: db.prepare('SELECT * FROM work_item WHERE id = ?').all(id),
    spawns: db.prepare('SELECT * FROM item_spawn WHERE parent_id = ? ORDER BY id').all(id),
    drafts: db.prepare('SELECT * FROM plan_draft WHERE item_id = ? ORDER BY id').all(id),
  })
const revisionCount = (id) => db.prepare('SELECT COUNT(*) AS n FROM plan_revision WHERE item_id = ?').get(id).n
const latest = (id) => listRevisions(id).revisions[0]

test('revision 1 stores the Plan’s current fields, and the Plan’s rows are byte-identical before and after', () => {
  const id = seedPlan()
  const before = planRows(id)
  assert.deepEqual(createRevision(id, {}, ACTOR), { created: true, revision: 1 })
  assert.equal(planRows(id), before)
  const rev = latest(id)
  assert.deepEqual(
    { outcome: rev.outcome, changes: rev.changes, metric: rev.metric, guardrails: rev.guardrails },
    currentPlanFields(id),
  )
  assert.deepEqual(rev.changes, DRAFT_TITLES)
  assert.deepEqual(rev.diff, {})
  assert.equal(rev.createdBy, ACTOR)
  assert.equal(rev.revision, 1)
})

test('a Plan with no draft records an empty changes list', () => {
  const id = seedPlan({ draft: false })
  assert.deepEqual(createRevision(id, {}, ACTOR), { created: true, revision: 1 })
  assert.deepEqual(latest(id).changes, [])
})

const CHANGED = {
  outcome: 'Answer what we decided, when, and who decided.',
  changes: ['Plan revision table', 'Revisions list', 'Revision line in the header'],
  metric: '1. Revision 1 stores the fields.\n2. Each save stores a diff.',
  guardrails: '- Append-only.\n- No writes to work_item.',
}

for (const field of PLAN_REVISION_FIELDS) {
  test(`changing only ${field} records revision 2 whose diff is exactly ${field}, old and new`, () => {
    const id = seedPlan()
    createRevision(id, {}, ACTOR)
    const old = latest(id)[field]
    assert.deepEqual(createRevision(id, { [field]: CHANGED[field] }, ACTOR), { created: true, revision: 2 })
    assert.deepEqual(latest(id).diff, { [field]: { old, new: CHANGED[field] } })
    assert.deepEqual(latest(id)[field], CHANGED[field])
  })
}

test('reordering the changes list alone is a change', () => {
  const id = seedPlan()
  createRevision(id, {}, ACTOR)
  const reordered = [...DRAFT_TITLES].reverse()
  assert.deepEqual(createRevision(id, { changes: reordered }, ACTOR), { created: true, revision: 2 })
  assert.deepEqual(latest(id).diff, { changes: { old: DRAFT_TITLES, new: reordered } })
})

test('revision 3 diffs against revision 2, not revision 1', () => {
  const id = seedPlan()
  createRevision(id, {}, ACTOR)
  createRevision(id, { metric: 'B' }, ACTOR)
  assert.deepEqual(createRevision(id, { metric: 'C' }, ACTOR), { created: true, revision: 3 })
  assert.deepEqual(latest(id).diff, { metric: { old: 'B', new: 'C' } })
})

test('repeating the last save records nothing and returns created: false', () => {
  const id = seedPlan()
  createRevision(id, {}, ACTOR)
  createRevision(id, { metric: 'B' }, ACTOR)
  assert.equal(revisionCount(id), 2)
  assert.deepEqual(createRevision(id, { metric: 'B' }, ACTOR), { created: false, revision: 2 })
  assert.equal(revisionCount(id), 2)
})

test('an unknown item or one that is not a Plan has no revisions', () => {
  db.prepare("INSERT INTO work_item (id, title, priority, cursor) VALUES ('PR-CHG', 'A change', 'High', 0)").run()
  assert.deepEqual(createRevision('PR-CHG', {}, ACTOR), { error: 'not_a_plan' })
  assert.deepEqual(listRevisions('PR-CHG'), { error: 'not_a_plan' })
  assert.deepEqual(createRevision('PR-NOPE', {}, ACTOR), { error: 'not_found' })
  assert.equal(currentPlanFields('PR-CHG'), null)
})
