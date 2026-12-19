// HZ-992: the server half of the project agent — one Claude session per
// project, run by the farm's concierge process (farm/concierge_agent.py).
//
// Every read and the one write the agent has are scoped here, by project id,
// not by its prompt: an item of another project answers not_found, the same
// body as an item that does not exist, so a session cannot learn another
// project's keys from the refusal.
//
// The one write is proposeChangeSet. It records the Plan's next revision
// (planRevision.createRevision) and builds that revision's change set with
// the HZ-989 builder (planChangeSet.buildChangeSet). Nothing else is
// written: no work_item, item_spawn or plan_draft row, and never an approval
// or an apply — only the owner's PIN (HZ-990) applies a set. A draft whose
// repo is another project's is stored by the builder under `held`, for that
// project; the farm hands it to that project's session.
//
// The owner's conversation with a session goes through farmd
// (forwardTurn / fetchTurn): farmd queues the turn for the concierge process
// and keeps its reply.

import { db } from './db.js'
import { FARM_SHARED_SECRET, FARM_URL } from './config.js'
import { currentDraft } from './planDraft.js'
import { createRevision, currentPlanFields } from './planRevision.js'
import { buildChangeSet } from './planChangeSet.js'

// HZ-1059: the most characters one owner message may hold. The route schema
// states it, so OpenAPI does; farmd's inbox holds the same limit
// (farm/project_agent_inbox.py TEXT_MAX).
export const MESSAGE_TEXT_MAX = 20000

// Who a proposal is recorded as (plan_revision.created_by and
// plan_change_set.created_by): the source kind, then the project and turn.
export const PROJECT_AGENT_SOURCE = 'project-agent'

const selectProject = db.prepare('SELECT id, enabled FROM project WHERE id = ?')
const selectItemProject = db.prepare('SELECT project_id FROM work_item WHERE id = ?')
const selectSetContent = db.prepare('SELECT content_json FROM plan_change_set WHERE id = ?')
const selectHeld = db.prepare(
  `SELECT s.id AS change_set_id, s.item_id, s.revision, w.project_id AS from_project, h.value AS held
     FROM plan_change_set s
     JOIN work_item w ON w.id = s.item_id
     JOIN json_each(s.content_json, '$.held') h
    WHERE json_extract(h.value, '$.project') = ?
    ORDER BY s.id, h.key`,
)

// Why the project cannot be talked to, or null.
export function projectBlock(projectId) {
  const row = selectProject.get(projectId)
  if (!row) return 'project_not_found'
  if (!row.enabled) return 'project_disabled'
  return null
}

export function itemInProject(itemId, projectId) {
  const row = selectItemProject.get(itemId)
  return row != null && row.project_id === projectId
}

// A Plan of the project as it stands: its fields (planRevision's reader) and
// its current drafts. { error: 'not_found' } for an item of another project
// or none; { error: 'not_a_plan' } for an item of this one that is no Plan.
export function planFor(projectId, itemId) {
  if (!itemInProject(itemId, projectId)) return { error: 'not_found' }
  const plan = currentPlanFields(itemId)
  if (!plan) return { error: 'not_a_plan' }
  return { itemId, plan, draft: currentDraft(itemId) }
}

const REVISION_FIELDS = ['outcome', 'metric', 'guardrails']

// Proposes one change set for a Plan of the project. `fields` may override
// the revision's outcome, metric or guardrails; the rest is the Plan as it
// stands. A proposal that changes nothing records no new revision and
// returns the set already built for the latest one, so a replayed proposal
// stores no second set. Returns { changeSetId, contentHash, revision,
// created, held } or { error }.
export function proposeChangeSet(projectId, { plan, ...fields }, { turnId = '' } = {}) {
  const blocked = projectBlock(projectId)
  if (blocked) return { error: blocked }
  if (!itemInProject(plan, projectId)) return { error: 'not_found' }
  const overrides = {}
  for (const name of REVISION_FIELDS) if (Object.hasOwn(fields, name)) overrides[name] = fields[name]
  const actor = `${PROJECT_AGENT_SOURCE} project ${projectId}${turnId ? ` turn ${turnId}` : ''}`
  const revision = createRevision(plan, overrides, actor)
  if (revision.error) return { error: revision.error }
  const built = buildChangeSet(plan, revision.revision, actor)
  if (built.error) return { error: built.error }
  const content = JSON.parse(selectSetContent.get(built.id).content_json)
  return {
    changeSetId: built.id,
    contentHash: built.contentHash,
    revision: revision.revision,
    created: built.created,
    held: content.held ?? [],
  }
}

// The drafts other projects' change sets hold for this one, oldest set first.
export function heldPiecesFor(projectId) {
  return selectHeld.all(projectId).map((row) => {
    const held = JSON.parse(row.held)
    return {
      changeSetId: row.change_set_id,
      planId: row.item_id,
      revision: row.revision,
      fromProjectId: row.from_project,
      draft: held.draft,
      repo: held.repo,
    }
  })
}

// ---- the owner's conversation, through farmd ----

async function farmd(path, init = {}) {
  const res = await fetch(`${FARM_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'x-farm-secret': FARM_SHARED_SECRET },
    signal: AbortSignal.timeout(15_000),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// Queues one owner message for the project's session. { status, data } with
// farmd's own status: 202 { turnId, projectId, status }, or its refusal.
export function forwardTurn(projectId, text) {
  return farmd(`/agent/projects/${projectId}/messages`, { method: 'POST', body: JSON.stringify({ text }) })
}

// One turn's state as farmd keeps it: 200 { turnId, projectId, status,
// reply, notes, changeSetId }, or 404 for a turn of another project.
export function fetchTurn(projectId, turnId) {
  return farmd(`/agent/projects/${projectId}/messages/${encodeURIComponent(turnId)}`)
}

// HZ-1060: "New conversation" — the project's next web turn starts a fresh
// model session. farmd answers 200 { projectId, resetAt }. It changes only
// the farm's session files: no table is read or written here.
export function resetConversation(projectId) {
  return farmd(`/agent/projects/${projectId}/conversations`, { method: 'POST', body: '{}' })
}
