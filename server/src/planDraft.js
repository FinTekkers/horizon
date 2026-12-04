// HZ-448: a Plan's item drafts — the one store for them. The Draft items
// step's `plan_draft` reply is ingested here (orchestrator.completeFarmRun),
// and an owner's edit is saved here (PUT /api/items/:id/plan-draft). Each is
// a new version of the whole document in the `plan_draft` table; the highest
// version is the current draft.
//
// Every write goes through domain/js/planDraft.js's validatePlanDraft with the
// server's own context — the repos the Plan's project connects and the items
// that exist — so neither the farm's check nor the browser's is trusted.
//
// Nothing here files anything: no GitHub call, and no write to work_item,
// work_item_dependency or item_spawn. Filing is Approve & file's (HZ-449),
// which reads its input through currentDraft() below and adds no store: its
// `#n` -> key map is the Plan's item_spawn rows under PLAN_FILE_KEY, and once
// any draft is filed the draft is never editable again.

import { db } from './db.js'
import { PLAN_FILE_KEY, spawnFields } from './store.js'
import { validatePlanDraft } from '../../domain/js/planDraft.js'
import { REASON } from '../../domain/js/reasons.js'
import { APPROVE_FILE_GATE_INDEX, PLAN_DRAFT_STEP_INDEX, isAbandoned, isClosed } from '../../domain/js/lifecycle.js'

const loadItem = (itemId) =>
  db.prepare('SELECT id, kind, repo, project_id, cursor, abandoned_at FROM work_item WHERE id = ?').get(itemId)
const latestRow = (itemId) =>
  db.prepare('SELECT * FROM plan_draft WHERE item_id = ? ORDER BY version DESC LIMIT 1').get(itemId)

// HZ-989: the Plan's live members — filed or linked, never unlinked or
// abandoned — the only keys a draft's `revises` or the `unlink` list may name.
const liveMemberIds = (planId) =>
  new Set(spawnFields(planId).spawned.filter((m) => m.memberState !== 'unlinked' && !m.abandoned).map((m) => m.id))

// The server's context for the real-key, repo and member rules. A Plan may
// name any connected repo, plus its own; a real key counts in free text only
// if its prefix is a connected repo's. HZ-991: a draft in another project's
// repo is kept, not refused — filing holds it for that project and never
// files it here (planFiling.js). HZ-463's review reads the same context
// (server/src/planReview.js).
export function draftKeyContext(item) {
  const connected = db.prepare('SELECT repo FROM project_repo').all().map((r) => r.repo)
  const exists = db.prepare('SELECT 1 FROM work_item WHERE id = ?')
  return {
    knownRepos: [...connected, ...(item.repo ? [item.repo] : [])],
    keyPrefixes: db.prepare('SELECT prefix FROM project_repo').all().map((r) => r.prefix),
    keyExists: (key) => !!exists.get(key),
    memberIds: liveMemberIds(item.id),
  }
}

function insertVersion(itemId, doc, source, stepRunId, createdBy) {
  const { n } = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS n FROM plan_draft WHERE item_id = ?').get(itemId)
  db.prepare(
    'INSERT INTO plan_draft (item_id, version, doc_json, source, step_run_id, created_by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(itemId, n, JSON.stringify(doc), source, stepRunId, createdBy)
  return n
}

// HZ-449: the request key a Plan's filing rows carry in item_spawn
// (server/src/planFiling.js). HZ-991: declared in store.js, whose hold reads
// join it.
export { PLAN_FILE_KEY }

// Why an owner may not edit the item's draft now, or null. The window runs
// from just after Draft items up to and including the Approve & file gate,
// and closes for good once any draft is filed (HZ-449) — even if a send-back
// moves the cursor back into it.
function editBlock(item) {
  if (isClosed(item) || isAbandoned(item)) return 'not_editable'
  if (item.cursor <= PLAN_DRAFT_STEP_INDEX || item.cursor > APPROVE_FILE_GATE_INDEX) return 'not_editable'
  if (db.prepare("SELECT 1 FROM item_spawn WHERE parent_id = ? AND request_key = ? AND status = 'filed'").get(item.id, PLAN_FILE_KEY)) {
    return 'not_editable'
  }
  if (isRunActive(item.id)) return 'run_active'
  return null
}

// Whether a step run is active on the item. HZ-991: File held waits for it.
export function isRunActive(itemId) {
  return !!db.prepare("SELECT 1 FROM step_run WHERE item_id = ? AND status = 'active'").get(itemId)
}

// The current draft: { version, source, createdBy, createdAt, doc }, or null
// when Draft items has not produced one. HZ-449's filing input — stable.
export function currentDraft(itemId) {
  const row = latestRow(itemId)
  if (!row) return null
  return { version: row.version, source: row.source, createdBy: row.created_by, createdAt: row.created_at, doc: JSON.parse(row.doc_json) }
}

// Whether an owner may edit the item's draft now: a draft exists, the item is
// inside the edit window, and no step run is active on it.
export function isEditable(item) {
  return !!latestRow(item.id) && editBlock(item) === null
}

// Records the Draft items step's reply as the next 'agent' version — the
// current draft, even over an owner's earlier edits. A missing or invalid
// draft writes nothing: { error: REASON.INVALID_PLAN_DRAFT, errors } — the
// same id the failed run is tagged with.
export function ingestDraft(item, runId, doc, actor) {
  if (doc === undefined || doc === null) {
    const message = 'invalid_shape: the reply carries no plan_draft'
    return { error: REASON.INVALID_PLAN_DRAFT, errors: [{ path: 'plan_draft', code: 'invalid_shape', message }] }
  }
  const checked = validatePlanDraft(doc, draftKeyContext(item))
  if (!checked.ok) return { error: REASON.INVALID_PLAN_DRAFT, errors: checked.errors }
  return { ok: true, version: db.transaction(() => insertVersion(item.id, doc, 'agent', runId, actor))() }
}

// Saves an owner's edit of the whole document as the next 'owner' version,
// after re-validating all of it. `baseVersion` is the version the edit was
// made on; any other current version is a stale edit.
export function saveOwnerEdit(itemId, { baseVersion, doc, actor }) {
  return db.transaction(() => {
    const item = loadItem(itemId)
    if (!item) return { error: 'not_found' }
    const current = latestRow(itemId)
    if (!current) return { error: 'no_plan_draft' }
    const blocked = editBlock(item)
    if (blocked) return { error: blocked }
    if (baseVersion !== current.version) return { error: 'stale_version', currentVersion: current.version }
    const checked = validatePlanDraft(doc, draftKeyContext(item))
    if (!checked.ok) return { error: REASON.INVALID_PLAN_DRAFT, errors: checked.errors }
    return { ok: true, version: insertVersion(itemId, doc, 'owner', null, actor), doc }
  })()
}
