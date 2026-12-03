// HZ-988: a Plan's revisions — the one store for them. Each records a change
// of direction: the Plan's outcome, changes list, metric and guardrails as
// decided, and the fields changed since the revision before
// (domain/js/planRevision.js), stored with it. The `plan_revision` table is
// append-only (server/src/db.js's triggers).
//
// A revision records a decision; it never edits one. The only write here is
// the INSERT INTO plan_revision: nothing touches work_item, item_spawn or
// plan_draft. Only an approved change set edits items. Revisions are kept
// apart from plan_draft's versions, which version the drafts only.
//
// The outcome is work_item.desc; the changes list is the titles of the
// Plan's current drafts (server/src/planDraft.js), [] before Draft items.

import { db } from './db.js'
import { currentDraft } from './planDraft.js'
import { diffPlanFields } from '../../domain/js/planRevision.js'
import { PLAN_DRAFT_STEP_INDEX, STEPS, itemKindOf } from '../../domain/js/lifecycle.js'

const PLAN_KIND = STEPS[PLAN_DRAFT_STEP_INDEX].itemKind

const loadItem = (itemId) => db.prepare('SELECT id, kind, desc, metric, guardrails FROM work_item WHERE id = ?').get(itemId)

// Why the item has no revisions to read or record, or null.
function planBlock(item) {
  if (!item) return 'not_found'
  if (itemKindOf(item) !== PLAN_KIND) return 'not_a_plan'
  return null
}

function fieldsOf(item) {
  const draft = currentDraft(item.id)
  return {
    outcome: item.desc,
    changes: draft ? draft.doc.items.map((d) => d.title) : [],
    metric: item.metric,
    guardrails: item.guardrails,
  }
}

const revisionOf = (row) => ({
  revision: row.revision,
  outcome: row.outcome,
  changes: JSON.parse(row.changes_json),
  metric: row.metric,
  guardrails: row.guardrails,
  diff: JSON.parse(row.diff_json),
  createdBy: row.created_by,
  createdAt: row.created_at,
})

const latestRow = (itemId) => db.prepare('SELECT * FROM plan_revision WHERE item_id = ? ORDER BY revision DESC LIMIT 1').get(itemId)

// The Plan's fields as they stand: { outcome, changes, metric, guardrails },
// or null for an unknown item or one that is not a Plan. Read-only.
export function currentPlanFields(itemId) {
  const item = loadItem(itemId)
  return planBlock(item) ? null : fieldsOf(item)
}

// The Plan's revisions, newest first: { revisions }, or { error }.
export function listRevisions(itemId) {
  const blocked = planBlock(loadItem(itemId))
  if (blocked) return { error: blocked }
  const rows = db.prepare('SELECT * FROM plan_revision WHERE item_id = ? ORDER BY revision DESC').all(itemId)
  return { revisions: rows.map(revisionOf) }
}

// Records the next revision. A field missing from `fields` is the Plan's
// current value, so {} snapshots the Plan as it stands. The first revision
// stores the full snapshot with diff {}; a later one stores its diff against
// the latest, and an empty diff writes nothing.
// Returns { created: true, revision }, { created: false, revision } or { error }.
export function createRevision(itemId, fields, actor) {
  return db.transaction(() => {
    const item = loadItem(itemId)
    const blocked = planBlock(item)
    if (blocked) return { error: blocked }
    const current = fieldsOf(item)
    const next = {}
    for (const field of Object.keys(current)) next[field] = Object.hasOwn(fields, field) ? fields[field] : current[field]
    const latest = latestRow(itemId)
    const diff = latest ? diffPlanFields(revisionOf(latest), next) : {}
    if (latest && Object.keys(diff).length === 0) return { created: false, revision: latest.revision }
    const revision = latest ? latest.revision + 1 : 1
    db.prepare(
      `INSERT INTO plan_revision (item_id, revision, outcome, changes_json, metric, guardrails, diff_json, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(itemId, revision, next.outcome, JSON.stringify(next.changes), next.metric, next.guardrails, JSON.stringify(diff), actor)
    return { created: true, revision }
  })()
}
