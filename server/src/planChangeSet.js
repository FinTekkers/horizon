// HZ-989: a Plan's change sets — the one store for them. After a revision is
// recorded (server/src/planRevision.js createRevision, created: true), one
// set is built against that named revision: the Plan's current drafts
// (planDraft.currentDraft) compared with its members (HZ-987's spawnFields,
// plan_member rows included), by domain/js/planChangeSet.js. A re-draft that
// records no revision builds no set.
//
// Building only proposes. The only write here is the INSERT INTO
// plan_change_set: no item is edited, sent back, unlinked or filed. An apply
// (HZ-990) reads the set and, before acting, compares each touched item's
// baseline hash with the item as it then stands.
//
// The shared contract for HZ-990 and HZ-992: contentHash, baselineHash and
// the content shape buildChangeSetContent returns, plus `baselines`.

import { createHash } from 'node:crypto'
import { db } from './db.js'
import * as store from './store.js'
import { currentDraft } from './planDraft.js'
import { filedMap } from './planFiling.js'
import { buildChangeSetContent, touchedItems } from '../../domain/js/planChangeSet.js'
import { PLAN_DRAFT_STEP_INDEX, STEPS, itemKindOf } from '../../domain/js/lifecycle.js'
import { validatePlanDraft } from '../../domain/js/planDraft.js'
import { REASON } from '../../domain/js/reasons.js'

const PLAN_KIND = STEPS[PLAN_DRAFT_STEP_INDEX].itemKind

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

// JSON with every object's keys sorted, so equal content has one text
// whatever order its keys were built in.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

// The hash of an item's desc, metric and guardrails as they stand: an apply
// compares it with the set's baseline to tell whether the item changed since.
export function baselineHash(item) {
  return sha256(JSON.stringify([item.desc ?? null, item.metric ?? null, item.guardrails ?? null]))
}

// The hash of a set's content (baselines included), key order aside.
export function contentHash(content) {
  return sha256(canonical(content))
}

const loadItem = (itemId) => db.prepare('SELECT id, kind, project_id FROM work_item WHERE id = ?').get(itemId)
const selectMemberItem = db.prepare(
  'SELECT id, title, desc, metric, guardrails, cursor, kind, lane, abandoned_at FROM work_item WHERE id = ?',
)
const selectMemberRow = db.prepare('SELECT id FROM plan_member WHERE plan_id = ? AND item_id = ?')
const selectSet = db.prepare('SELECT * FROM plan_change_set WHERE item_id = ? AND revision = ?')

function planBlock(item) {
  if (!item) return 'not_found'
  if (itemKindOf(item) !== PLAN_KIND) return 'not_a_plan'
  return null
}

// Every member of the Plan — unlinked and abandoned ones too, which the
// builder leaves out — with its plan_member row id (null when it is a member
// through item_spawn alone).
function membersOf(planId) {
  return store.spawnFields(planId).spawned.map((m) => ({
    ...selectMemberItem.get(m.id),
    memberState: m.memberState,
    memberRow: selectMemberRow.get(planId, m.id)?.id ?? null,
  }))
}

const changeSetOf = (row) => ({
  id: row.id,
  revision: row.revision,
  draftVersion: row.draft_version,
  contentHash: row.content_hash,
  createdBy: row.created_by,
  createdAt: row.created_at,
  content: JSON.parse(row.content_json),
})

// Builds and stores the set for the Plan's named revision. A set already
// stored for it is returned as it is. Returns { created: true, id,
// contentHash }, { created: false, id, contentHash } or { error }.
export function buildChangeSet(planId, revision, actor) {
  return db.transaction(() => {
    const plan = loadItem(planId)
    const blocked = planBlock(plan)
    if (blocked) return { error: blocked }
    if (!db.prepare('SELECT 1 FROM plan_revision WHERE item_id = ? AND revision = ?').get(planId, revision)) return { error: 'no_revision' }
    const existing = selectSet.get(planId, revision)
    if (existing) return { created: false, id: existing.id, contentHash: existing.content_hash }

    const draft = currentDraft(planId)
    if (draft && !validatePlanDraft(draft.doc).ok) return { error: REASON.INVALID_PLAN_DRAFT }
    const members = membersOf(planId)
    const filedKeys = {}
    for (const [id, entry] of Object.entries(filedMap(planId))) if (entry.status === 'filed' && entry.key) filedKeys[id] = entry.key
    const repoProjects = new Map(store.listRepos().map((r) => [r.repo.toLowerCase(), r.project_id]))
    const content = buildChangeSetContent({
      planId,
      revision,
      draftVersion: draft?.version ?? null,
      doc: draft?.doc ?? null,
      members,
      filedKeys,
      planProjectId: plan.project_id,
      repoProjects,
    })
    const byId = new Map(members.map((m) => [m.id, m]))
    content.baselines = Object.fromEntries(touchedItems(content).map((key) => [key, baselineHash(byId.get(key))]))
    const hash = contentHash(content)
    const { lastInsertRowid } = db
      .prepare(
        'INSERT INTO plan_change_set (item_id, revision, draft_version, content_json, content_hash, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(planId, revision, content.draftVersion, JSON.stringify(content), hash, actor)
    return { created: true, id: Number(lastInsertRowid), contentHash: hash }
  })()
}

// The Plan's change sets, newest revision first: { changeSets } or { error }.
export function listChangeSets(planId) {
  const blocked = planBlock(loadItem(planId))
  if (blocked) return { error: blocked }
  const rows = db.prepare('SELECT * FROM plan_change_set WHERE item_id = ? ORDER BY revision DESC').all(planId)
  return { changeSets: rows.map(changeSetOf) }
}
