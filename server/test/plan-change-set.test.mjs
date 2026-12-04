// HZ-989: a Plan's change set, built against a named revision
// (server/src/planChangeSet.js over domain/js/planChangeSet.js). Each test
// seeds its own Plan with members in a given state and a stored draft, records
// a revision, then builds the set. The route journey is in
// plan-change-set-api.test.mjs.
//
// Metric 1: a shipped member gets only `follow_up`, a not-started one only
// `edit`. Metric 2: an in-flight one gets `edit` + a `send_back` with a real
// target and a reason. Metric 3: a draft matching a member is `duplicate_of`
// it, never a `new_item`. Metric 4: losing a table, a reference value or an
// owner ruling flags the item and field; nothing else does. Metric 5: the
// set's content hash and each touched item's baseline hash. Guardrails: the
// build writes only plan_change_set, diffs are exact and per field, only
// members appear, and a Plan from before this item still builds.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-change-set-')), 'test.db')
delete process.env.GITHUB_WEBHOOK_SECRET
delete process.env.FARM_URL

const { db } = await import('../src/db.js')
const { createRevision } = await import('../src/planRevision.js')
const { baselineHash, buildChangeSet, contentHash, listChangeSets } = await import('../src/planChangeSet.js')
const { filedText, validatePlanDraft } = await import('../../domain/js/planDraft.js')
const { lineDiff } = await import('../../domain/js/planRevision.js')
const { buildChangeSetContent, guardedLosses } = await import('../../domain/js/planChangeSet.js')
const { endIndex, firstStepIndex, stepIndexOf } = await import('../../domain/js/lifecycle.js')

const STEP_KEYS = new Set(JSON.parse(readFileSync(new URL('../../domain/steps.json', import.meta.url), 'utf8')).steps.map((s) => s.key))
const ACTOR = 'Plan Owner'
const REPO = 'FinTekkers/horizon'
const OTHER_REPO = 'FinTekkers/ui-service'

const projectA = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Change sets', 1)").run().lastInsertRowid)
const projectB = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Elsewhere', 1)").run().lastInsertRowid)
db.prepare("INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, 'CS')").run(projectA, REPO)
db.prepare("INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, 'UI')").run(projectB, OTHER_REPO)

// Cursors by progress. Not started: intake. In flight before the anchor
// (Draft implementation plan): Plan options. Past it: Implement.
const NOT_STARTED = firstStepIndex('change')
const BEFORE_ANCHOR = stepIndexOf('change.plan-options')
const PAST_ANCHOR = stepIndexOf('change.implement')
const SHIPPED = endIndex('change')

const insertItem = db.prepare(
  `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id, repo, abandoned_at)
   VALUES (@id, @title, 'High', @desc, @metric, @guardrails, @cursor, @kind, @project, @repo, @abandoned)`,
)
const insertSpawn = db.prepare(
  "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, 'plan-file', ?, 'change', '{}', ?, 'filed', 'test')",
)
const insertMember = db.prepare("INSERT INTO plan_member (plan_id, item_id, state, created_by, updated_by) VALUES (?, ?, ?, 'test', 'test')")

let seq = 0
const SHARED = ['Nothing is applied by building the set.']

// A draft in the stored shape: 3 metric lines, 3 guardrails (4 with the shared one).
function draft(n, title, overrides = {}) {
  return {
    id: `#${n}`,
    repo: REPO,
    title,
    outcome: `${title}: the outcome holds once this ships.`,
    metric: [`${title} metric one.`, `${title} metric two.`, `${title} metric three.`],
    guardrails: [`${title} rule one.`, `${title} rule two.`, `${title} rule three.`],
    depends_on: [],
    must_also_cover: [],
    ...overrides,
  }
}

// A Plan with its own key prefix, members and a stored draft.
function seedPlan() {
  const prefix = `CS${++seq}`
  const plan = `${prefix}-1`
  insertItem.run({ id: plan, title: `Plan ${plan}`, desc: 'Decide what to build.', metric: '1. A metric.', guardrails: '- A rule.', cursor: 0, kind: 'plan', project: projectA, repo: REPO, abandoned: null })
  let n = 1
  return {
    plan,
    // A member filed from `original` (its desc, metric and guardrails are the
    // filed text), joined through item_spawn ('spawn'), a hand link
    // ('linked') or a filed row later unlinked ('unlinked').
    member(original, { cursor = NOT_STARTED, kind = 'change', via = 'spawn', abandoned = false, text = {} } = {}) {
      const id = `${prefix}-${++n}`
      const filed = filedText(original, SHARED, plan)
      insertItem.run({
        id,
        title: original.title,
        desc: text.desc ?? filed.outcome,
        metric: text.metric ?? filed.metric,
        guardrails: text.guardrails ?? filed.guardrails,
        cursor,
        kind,
        project: projectA,
        repo: REPO,
        abandoned: abandoned ? '2026-12-01 00:00:00' : null,
      })
      if (via !== 'linked') insertSpawn.run(plan, Number(original.id.slice(1)), id)
      if (via !== 'spawn') insertMember.run(plan, id, via)
      return id
    },
    store(doc) {
      const { v } = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM plan_draft WHERE item_id = ?').get(plan)
      db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, ?, ?, 'agent', 'PM agent')").run(plan, v, JSON.stringify(doc))
    },
    // Records the next revision (a metric change always makes one) and builds its set.
    build() {
      const { revision } = createRevision(plan, { metric: `1. Revision metric ${Date.now()}-${Math.random()}.` }, ACTOR)
      const built = buildChangeSet(plan, revision, ACTOR)
      assert.ok(built.created, JSON.stringify(built))
      const row = listChangeSets(plan).changeSets.find((s) => s.revision === revision)
      return { revision, built, row, content: row.content }
    },
  }
}

const doc = (items, extra = {}) => ({ items, shared_guardrails: SHARED, open_questions: [], ...extra })
const actionsFor = (content, item) => content.actions.filter((a) => a.item === item)
const typesFor = (content, item) => actionsFor(content, item).map((a) => a.type)

// Every table's rows, as text, for a whole-database snapshot.
function snapshot() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables.map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())]))
}
const changedTables = (before, after) => Object.keys(after).filter((name) => before[name] !== after[name])

test('metric 1: a shipped member gets only follow_up and stays closed; a not-started member gets only edit', () => {
  const p = seedPlan()
  const oldShipped = draft(1, 'Shipped piece')
  const oldFresh = draft(2, 'Fresh piece')
  const shipped = p.member(oldShipped, { cursor: SHIPPED })
  const fresh = p.member(oldFresh, { cursor: NOT_STARTED })
  p.store(
    doc([
      { ...oldShipped, revises: shipped, metric: ['Shipped piece no longer fits.', ...oldShipped.metric.slice(1)] },
      { ...oldFresh, revises: fresh, guardrails: ['A sharper rule.', ...oldFresh.guardrails.slice(1)] },
    ]),
  )
  const rowBefore = db.prepare('SELECT * FROM work_item WHERE id = ?').get(shipped)
  const { content } = p.build()

  assert.deepEqual(typesFor(content, shipped), ['follow_up'])
  const [followUp] = actionsFor(content, shipped)
  assert.equal(followUp.state, 'shipped')
  assert.match(followUp.proposed.metric, /^1\. Shipped piece no longer fits\./)
  // No re-open: the row is untouched — still closed, same cursor and updated_at.
  const rowAfter = db.prepare('SELECT * FROM work_item WHERE id = ?').get(shipped)
  assert.deepEqual(rowAfter, rowBefore)
  assert.ok(rowAfter.cursor >= endIndex('change'))

  assert.deepEqual(typesFor(content, fresh), ['edit'])
  assert.equal(actionsFor(content, fresh)[0].state, 'not_started')
})

test('metric 2: an in-flight member gets edit + send_back with a real target and a reason naming the Plan, revision and fields', () => {
  const p = seedPlan()
  const early = draft(1, 'Early piece')
  const late = draft(2, 'Late piece')
  const job = draft(3, 'Task piece')
  const earlyId = p.member(early, { cursor: BEFORE_ANCHOR })
  const lateId = p.member(late, { cursor: PAST_ANCHOR })
  const taskId = p.member(job, { cursor: stepIndexOf('task.execute'), kind: 'task' })
  p.store(
    doc([
      { ...early, revises: earlyId, outcome: 'Early piece now does less.' },
      { ...late, revises: lateId, metric: ['Late piece metric, sharper.', ...late.metric.slice(1)], guardrails: ['Late rule, sharper.', ...late.guardrails.slice(1)] },
      { ...job, revises: taskId, metric: ['Task piece metric, sharper.', ...job.metric.slice(1)] },
    ]),
  )
  const { content, revision } = p.build()

  for (const id of [earlyId, lateId, taskId]) assert.deepEqual(typesFor(content, id), ['edit', 'send_back'], id)
  const sendBack = (id) => actionsFor(content, id).find((a) => a.type === 'send_back')
  for (const id of [earlyId, lateId, taskId]) {
    const { target, reason } = sendBack(id)
    assert.ok(STEP_KEYS.has(target), `${target} is no step key`)
    assert.ok(reason.includes(p.plan) && reason.includes(`revision ${revision}`), reason)
  }
  // Before the anchor: the item's current step. Past it: the anchor.
  assert.equal(sendBack(earlyId).target, 'change.plan-options')
  assert.equal(sendBack(lateId).target, 'change.draft-plan')
  assert.equal(sendBack(taskId).target, 'task.run-plan')
  assert.match(sendBack(earlyId).reason, /changed desc$/)
  assert.match(sendBack(lateId).reason, /changed metric, guardrails$/)
})

test('metric 2: an in-flight member with no pre-execution gate is skipped and gets no send_back', () => {
  const p = seedPlan()
  const sub = draft(1, 'Sub plan')
  const subId = p.member(sub, { kind: 'plan', cursor: stepIndexOf('plan.inventory') })
  p.store(doc([{ ...sub, revises: subId, outcome: 'Sub plan now answers less.' }]))
  const { content } = p.build()
  assert.deepEqual(actionsFor(content, subId), [])
  assert.deepEqual(content.skipped, [{ draft: '#1', item: subId, reason: 'no_send_back_target' }])
})

test('metric 3: a draft matching a member by title is duplicate_of it, with no new_item', () => {
  const p = seedPlan()
  const kept = draft(1, 'Existing piece')
  const keptId = p.member(kept, { via: 'linked' })
  // A redraft under a fresh id with the same title, no revises.
  p.store(doc([draft(4, 'Existing piece', { outcome: 'Something reworded entirely.' }), draft(5, 'Brand new piece')]))
  const { content } = p.build()
  assert.deepEqual(content.duplicates, [{ draft: '#4', duplicate_of: keptId }])
  const newItems = content.actions.filter((a) => a.type === 'new_item')
  assert.deepEqual(
    newItems.map((a) => a.draft),
    ['#5'],
  )
})

test('metric 3: a match on the outcome paragraph alone, case and punctuation changed, is duplicate_of', () => {
  const p = seedPlan()
  const kept = draft(1, 'Outcome twin', { outcome: 'Owners see every revision, newest first.' })
  const keptId = p.member(kept, { via: 'linked' })
  p.store(doc([draft(6, 'A different title', { outcome: 'OWNERS see every revision; newest first!' })]))
  const { content } = p.build()
  assert.deepEqual(content.duplicates, [{ draft: '#6', duplicate_of: keptId }])
  assert.deepEqual(content.actions, [])
})

test('metric 4: dropping only a table, a backticked value, an Owner ruling: or a **Owner ruling** line flags exactly that kind and field', () => {
  const p = seedPlan()
  const table = draft(1, 'Table piece', { outcome: 'Keep the grid.\n\n| Col | Val |\n| --- | --- |\n| a | 1 |' })
  const ref = draft(2, 'Reference piece', { metric: ['Reads `HZ_TIMEOUT` once.', 'Second metric.', 'Third metric.'] })
  const ruling = draft(3, 'Ruling piece', { guardrails: ['Owner ruling: no new tables.', 'Rule two.', 'Rule three.'] })
  const bold = draft(4, 'Bold ruling piece', { outcome: 'Keep it as it is.\n\n**Owner ruling** — the panel stays.' })
  const ids = [table, ref, ruling, bold].map((d) => p.member(d))
  p.store(
    doc([
      { ...table, revises: ids[0], outcome: 'Keep the grid.' },
      { ...ref, revises: ids[1], metric: ['Reads the timeout once.', 'Second metric.', 'Third metric.'] },
      { ...ruling, revises: ids[2], guardrails: ['No new tables, please.', 'Rule two.', 'Rule three.'] },
      { ...bold, revises: ids[3], outcome: 'Keep it as it is.' },
    ]),
  )
  const { content } = p.build()
  const flagsOf = (id) => content.flags.filter((f) => f.item === id)
  assert.deepEqual(flagsOf(ids[0]), [{ item: ids[0], field: 'desc', kind: 'table' }])
  assert.deepEqual(flagsOf(ids[1]), [{ item: ids[1], field: 'metric', kind: 'reference' }])
  assert.deepEqual(flagsOf(ids[2]), [{ item: ids[2], field: 'guardrails', kind: 'owner_ruling' }])
  assert.deepEqual(flagsOf(ids[3]), [{ item: ids[3], field: 'desc', kind: 'owner_ruling' }])
  assert.equal(content.flags.length, 4)
})

test('metric 4: no flag when a cell changes, a backticked value moves line, or a table is added', () => {
  const p = seedPlan()
  const cell = draft(1, 'Cell piece', { outcome: 'Grid.\n\n| Col | Val |\n| --- | --- |\n| a | 1 |' })
  const moved = draft(2, 'Moved piece', { metric: ['Reads `HZ_TIMEOUT` once.', 'Waits 30 ms.', 'Third metric.'] })
  const added = draft(3, 'Added piece', { outcome: 'No grid yet.' })
  const ids = [cell, moved, added].map((d) => p.member(d))
  p.store(
    doc([
      { ...cell, revises: ids[0], outcome: 'Grid.\n\n| Col | Val |\n| --- | --- |\n| a | 2 |' },
      { ...moved, revises: ids[1], metric: ['Reads it once.', 'Waits 30 ms.', 'Third metric names `HZ_TIMEOUT`.'] },
      { ...added, revises: ids[2], outcome: 'Now a grid.\n\n| Col | Val |\n| --- | --- |\n| a | 1 |' },
    ]),
  )
  const { content } = p.build()
  assert.deepEqual(typesFor(content, ids[0]), ['edit'])
  assert.deepEqual(typesFor(content, ids[1]), ['edit'])
  assert.deepEqual(typesFor(content, ids[2]), ['edit'])
  assert.deepEqual(content.flags, [])
  assert.deepEqual(guardedLosses('a\n`x`', 'a'), ['reference'])
  assert.deepEqual(guardedLosses('waits 30 ms', 'waits a while'), ['reference'])
})

test('metric 5: the content hash ignores key order, changes with the content, and matches the stored row', () => {
  assert.equal(contentHash({ a: 1, b: { c: [1, 2], d: 'x' } }), contentHash({ b: { d: 'x', c: [1, 2] }, a: 1 }))
  assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }))

  const p = seedPlan()
  const piece = draft(1, 'Hashed piece')
  const id = p.member(piece)
  p.store(doc([{ ...piece, revises: id, outcome: 'Hashed piece, first change.' }]))
  const first = p.build()
  assert.equal(first.row.contentHash, contentHash(first.content))
  assert.equal(first.built.contentHash, first.row.contentHash)
  // The same input, its members' keys in another order, gives the same content.
  const members = [{ guardrails: 'g', metric: 'm', desc: 'd', title: 'T', cursor: NOT_STARTED, kind: 'change', id: 'X-1', memberState: 'filed' }]
  const input = { planId: 'X-0', revision: 1, draftVersion: 1, doc: doc([draft(1, 'T')]), members, filedKeys: {}, planProjectId: projectA }
  const reordered = { ...input, members: members.map((m) => Object.fromEntries(Object.entries(m).reverse())) }
  assert.equal(contentHash(buildChangeSetContent(input)), contentHash(buildChangeSetContent(reordered)))

  p.store(doc([{ ...piece, revises: id, outcome: 'Hashed piece, second change.' }]))
  const second = p.build()
  assert.notEqual(second.row.contentHash, first.row.contentHash)
  // A repeat build of a revision returns the stored set, not a second row.
  assert.deepEqual(buildChangeSet(p.plan, second.revision, ACTOR), { created: false, id: second.built.id, contentHash: second.built.contentHash })
})

test('metric 5: every touched item has a baseline equal to the hash of its desc, metric and guardrails at build time', () => {
  const p = seedPlan()
  const a = draft(1, 'Baseline edit')
  const b = draft(2, 'Baseline follow')
  const c = draft(3, 'Baseline unlink')
  const ids = [p.member(a), p.member(b, { cursor: SHIPPED }), p.member(c, { cursor: PAST_ANCHOR })]
  p.store(doc([{ ...a, revises: ids[0], outcome: 'Edited outcome.' }, { ...b, revises: ids[1], outcome: 'Followed up here.' }], { unlink: [ids[2]] }))
  const { content } = p.build()
  const touched = new Set(content.actions.map((x) => x.item))
  assert.deepEqual([...touched].sort(), [...ids].sort())
  for (const id of touched) {
    const row = db.prepare('SELECT desc, metric, guardrails FROM work_item WHERE id = ?').get(id)
    assert.equal(content.baselines[id], baselineHash(row), id)
  }
  assert.deepEqual(Object.keys(content.baselines).sort(), [...touched].sort())
  // Each of the three fields feeds the hash.
  const row = { desc: 'd', metric: 'm', guardrails: 'g' }
  for (const field of ['desc', 'metric', 'guardrails']) assert.notEqual(baselineHash({ ...row, [field]: 'changed' }), baselineHash(row), field)
})

test('guardrail 1: building a set changes no table but plan_change_set', () => {
  const p = seedPlan()
  const a = draft(1, 'Snapshot edit')
  const b = draft(2, 'Snapshot shipped')
  const ids = [p.member(a, { cursor: PAST_ANCHOR }), p.member(b, { cursor: SHIPPED, via: 'unlinked' })]
  const c = draft(3, 'Snapshot unlink')
  const linked = p.member(c, { via: 'linked' })
  p.store(doc([{ ...a, revises: ids[0], outcome: 'Snapshot edit, changed.' }, draft(4, 'Snapshot new')], { unlink: [linked] }))
  const { revision } = createRevision(p.plan, { metric: '1. Snapshot metric.' }, ACTOR)
  const before = snapshot()
  const built = buildChangeSet(p.plan, revision, ACTOR)
  assert.ok(built.created)
  assert.deepEqual(changedTables(before, snapshot()), ['plan_change_set'])
})

test('guardrail 2: each field diff rebuilds the old and new text exactly, and an edit of metric alone diffs only metric', () => {
  const texts = [
    ['a\nb\n\nb\nc\n', 'a\nb\nc\n\nb\n'],
    ['same\nsame\nsame', 'same\nother\nsame\n'],
    ['', 'x'],
    ['line\n', 'line'],
  ]
  for (const [before, after] of texts) {
    const rows = lineDiff(before.split('\n'), after.split('\n'))
    assert.equal(rows.filter((r) => r.op !== 'add').map((r) => r.text).join('\n'), before)
    assert.equal(rows.filter((r) => r.op !== 'del').map((r) => r.text).join('\n'), after)
  }

  const p = seedPlan()
  const piece = draft(1, 'Metric only')
  const id = p.member(piece)
  p.store(doc([{ ...piece, revises: id, metric: ['Only metric moved.', ...piece.metric.slice(1)] }]))
  const { content } = p.build()
  const [edit] = actionsFor(content, id)
  assert.deepEqual(Object.keys(edit.diffs), ['metric'])
  const row = db.prepare('SELECT metric FROM work_item WHERE id = ?').get(id)
  const rows = edit.diffs.metric
  assert.equal(rows.filter((r) => r.op !== 'add').map((r) => r.text).join('\n'), row.metric)
  assert.equal(rows.filter((r) => r.op !== 'del').map((r) => r.text).join('\n'), filedText({ ...piece, metric: ['Only metric moved.', ...piece.metric.slice(1)] }, SHARED, p.plan).metric)

  // A stored desc with blank, repeated lines and a trailing newline diffs exactly too.
  const desc = 'Same.\n\nSame.\n\nSame.\n'
  const q = seedPlan()
  const other = draft(1, 'Desc diff')
  const otherId = q.member(other, { text: { desc } })
  q.store(doc([{ ...other, revises: otherId }]))
  const built = q.build().content
  const descRows = actionsFor(built, otherId)[0].diffs.desc
  assert.equal(descRows.filter((r) => r.op !== 'add').map((r) => r.text).join('\n'), desc)
  assert.equal(descRows.filter((r) => r.op !== 'del').map((r) => r.text).join('\n'), filedText(other, SHARED, q.plan).outcome)
})

test('guardrail 3: a revises naming a non-member, an abandoned member or an unlinked row is skipped and never named', () => {
  const p = seedPlan()
  const stranger = `${p.plan.split('-')[0]}-90`
  insertItem.run({ id: stranger, title: 'Not a member', desc: 'Elsewhere.', metric: '1. x', guardrails: '- y', cursor: NOT_STARTED, kind: 'change', project: projectA, repo: REPO, abandoned: null })
  const gone = draft(1, 'Abandoned piece')
  const left = draft(2, 'Unlinked piece')
  const goneId = p.member(gone, { abandoned: true })
  const leftId = p.member(left, { via: 'unlinked' })
  p.store(
    doc([
      draft(3, 'Points at a stranger', { revises: stranger }),
      { ...gone, revises: goneId, outcome: 'Revived again.' },
      { ...left, revises: leftId, outcome: 'Rejoined again.' },
    ]),
  )
  const { content } = p.build()
  assert.deepEqual(content.skipped, [
    { draft: '#3', reason: 'not_a_member' },
    { draft: '#1', reason: 'not_a_member' },
    { draft: '#2', reason: 'not_a_member' },
  ])
  const text = JSON.stringify(content)
  for (const key of [stranger, goneId, leftId]) assert.ok(!text.includes(key), `${key} is named in the set`)
})

test('guardrail 3: a draft in a repo of another project is held for that project, not dropped', () => {
  const p = seedPlan()
  p.store(doc([draft(1, 'Held piece', { repo: OTHER_REPO }), draft(2, 'Home piece')]))
  const { content } = p.build()
  assert.deepEqual(content.held, [{ draft: '#1', repo: OTHER_REPO, project: projectB }])
  assert.ok(!content.actions.some((a) => a.draft === '#1'))
  assert.deepEqual(
    content.actions.map((a) => [a.type, a.draft]),
    [['new_item', '#2']],
  )
})

test('guardrail 3: an unlink carries its plan_member row id, null for an item_spawn-only member; a shipped one gets only follow_up', () => {
  const p = seedPlan()
  const linked = p.member(draft(1, 'Linked by hand'), { via: 'linked' })
  const spawned = p.member(draft(2, 'Filed only'), { cursor: PAST_ANCHOR })
  const shipped = p.member(draft(3, 'Shipped and gone'), { cursor: SHIPPED })
  p.store(doc([draft(9, 'Keeps the Plan valid')], { unlink: [linked, spawned, shipped] }))
  const { content } = p.build()
  const memberRow = db.prepare('SELECT id FROM plan_member WHERE plan_id = ? AND item_id = ?').get(p.plan, linked).id
  assert.deepEqual(actionsFor(content, linked), [{ type: 'unlink', item: linked, state: 'not_started', memberRow }])
  assert.deepEqual(actionsFor(content, spawned), [{ type: 'unlink', item: spawned, state: 'in_flight', memberRow: null }])
  assert.deepEqual(actionsFor(content, shipped), [{ type: 'follow_up', item: shipped, state: 'shipped', unlink: 2 }])
  // Nothing was unlinked: the plan_member row is still linked.
  assert.equal(db.prepare('SELECT state FROM plan_member WHERE id = ?').get(memberRow).state, 'linked')
})

test('guardrail 4: a stored draft without revises or unlink still validates and builds', () => {
  const p = seedPlan()
  const old = draft(1, 'Old shape piece')
  p.member(old)
  const stored = doc([old, draft(2, 'Old shape new')])
  assert.deepEqual(validatePlanDraft(stored), { ok: true })
  p.store(stored)
  const { content } = p.build()
  assert.deepEqual(
    content.actions.map((a) => [a.type, a.draft]),
    [['new_item', '#2']],
  )
  assert.equal(content.duplicates.length, 1)
})
