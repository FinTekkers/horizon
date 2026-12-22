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
// and keeps its reply. HZ-1061: Horizon keeps the thread (project_agent_turn,
// per project and channel) and is its only writer — the owner's text once
// farmd queued it, the outcome when it is first read as settled. Each web
// turn carries the thread so far, and that is the agent's whole history.
// No message text is ever logged here.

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

async function farmd(path, init = {}, timeoutMs = 15_000) {
  const res = await fetch(`${FARM_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'x-farm-secret': FARM_SHARED_SECRET },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// Queues one owner message for the project's session, with the thread so far
// (`history`, readHistory's turns). { status, data } with farmd's own status:
// 202 { turnId, projectId, status }, or its refusal.
export function forwardTurn(projectId, text, history) {
  return farmd(`/agent/projects/${projectId}/messages`, { method: 'POST', body: JSON.stringify({ text, history }) })
}

// One turn's state as farmd keeps it: 200 { turnId, projectId, status,
// reply, notes, changeSetId, error, errorCode }, or 404 for a turn of another
// project. HZ-1057: errorCode is a failed turn's stable cause code (null
// otherwise, and absent on a turn stored before it); relayed as-is.
export function fetchTurn(projectId, turnId, timeoutMs) {
  return farmd(`/agent/projects/${projectId}/messages/${encodeURIComponent(turnId)}`, {}, timeoutMs)
}

// ---- HZ-1061: the stored thread ----

// How many turns a read returns, newest kept: the page shows them and the
// agent gets them as its history. Every row is kept; only the read is capped.
export const HISTORY_LIMIT = 200
export const CHANNELS = ['web', 'whatsapp']
const TURN_ID_SHAPE = /^t_[a-z0-9]{6,32}$/
// A read asks farmd for at most this many open turns, each within this time.
const BACKFILL_MAX = 10
const BACKFILL_MS = 3_000
const GONE_ERROR = 'the farm no longer has this reply'
// HZ-1057: the shape of a failed turn's cause code (farm/project_agent_inbox.py
// CAUSES); anything else is stored as no code.
const CAUSE_CODE_SHAPE = /^[a-z_]{1,40}$/

const insertOwnerTurn = db.prepare(
  "INSERT OR IGNORE INTO project_agent_turn (project_id, channel, turn_id, kind, text) VALUES (?, ?, ?, 'owner', ?)",
)
// An outcome only for a turn this project and channel already hold, so a
// turn id of another project records nothing.
const insertOutcome = db.prepare(
  `INSERT OR IGNORE INTO project_agent_turn (project_id, channel, turn_id, kind, text, notes_json, change_set_id, error_code)
   SELECT @projectId, @channel, @turnId, @kind, @text, @notes, @changeSetId, @errorCode
    WHERE EXISTS (SELECT 1 FROM project_agent_turn
                   WHERE project_id = @projectId AND channel = @channel AND turn_id = @turnId AND kind = 'owner')`,
)
const selectThread = db.prepare(
  `SELECT o.turn_id, o.text, o.created_at, r.kind AS outcome, r.text AS outcome_text, r.notes_json, r.change_set_id,
          r.error_code
     FROM (SELECT id, project_id, channel, turn_id, text, created_at FROM project_agent_turn
            WHERE project_id = ? AND channel = ? AND kind = 'owner' AND id > ? ORDER BY id DESC LIMIT ?) o
     LEFT JOIN project_agent_turn r
       ON r.project_id = o.project_id AND r.channel = o.channel AND r.turn_id = o.turn_id AND r.kind <> 'owner'
    ORDER BY o.id`,
)
const selectOpen = db.prepare(
  `SELECT o.turn_id FROM project_agent_turn o
    WHERE o.project_id = ? AND o.channel = ? AND o.kind = 'owner'
      AND NOT EXISTS (SELECT 1 FROM project_agent_turn r
                       WHERE r.project_id = o.project_id AND r.channel = o.channel AND r.turn_id = o.turn_id AND r.kind <> 'owner')
    ORDER BY o.id DESC LIMIT ?`,
)

function toTurn(row) {
  const notes = row.notes_json ? JSON.parse(row.notes_json) : []
  return {
    turnId: row.turn_id,
    text: row.text,
    status: row.outcome === 'reply' ? 'done' : row.outcome === 'failed' ? 'failed' : 'pending',
    reply: row.outcome === 'reply' ? row.outcome_text : null,
    notes: row.outcome === 'reply' ? notes : [],
    changeSetId: row.outcome === 'reply' ? row.change_set_id : null,
    error: row.outcome === 'failed' ? row.outcome_text : null,
    errorCode: row.outcome === 'failed' ? row.error_code : null,
    at: row.created_at,
  }
}

// The newest HISTORY_LIMIT turns of the project and channel, oldest first.
// Reads only: it never asks farmd (see backfillOutcomes).
// HZ-1060: `sinceRow` keeps only turns after that project_agent_turn id.
export function readHistory(projectId, channel = 'web', sinceRow = 0) {
  return selectThread.all(projectId, channel, sinceRow, HISTORY_LIMIT).map(toTurn)
}

// Records a settled turn's outcome once; a pending turn records nothing.
// `turn` is farmd's turn state ({ status, reply, notes, changeSetId, error,
// errorCode }); a failed turn keeps its cause code (HZ-1057).
export function recordOutcome(projectId, channel, turnId, turn) {
  if (turn?.status !== 'done' && turn?.status !== 'failed') return
  const done = turn.status === 'done'
  insertOutcome.run({
    projectId,
    channel,
    turnId,
    kind: done ? 'reply' : 'failed',
    text: String((done ? turn.reply : turn.error) ?? (done ? '' : 'the agent did not answer')),
    notes: JSON.stringify(done && Array.isArray(turn.notes) ? turn.notes.map(String) : []),
    changeSetId: done && Number.isInteger(turn.changeSetId) ? turn.changeSetId : null,
    errorCode: !done && typeof turn.errorCode === 'string' && CAUSE_CODE_SHAPE.test(turn.errorCode) ? turn.errorCode : null,
  })
}

// Fills in the outcome of up to BACKFILL_MAX newest open web turns from
// farmd, all at once and each within BACKFILL_MS — a reply no tab read yet.
// A turn farmd no longer has is recorded failed; a farm error leaves it open.
export async function backfillOutcomes(projectId, channel = 'web') {
  if (channel !== 'web') return
  const open = selectOpen.all(projectId, channel, BACKFILL_MAX).map((r) => r.turn_id)
  await Promise.allSettled(
    open.map(async (turnId) => {
      const { status, data } = await fetchTurn(projectId, turnId, BACKFILL_MS)
      if (status === 200) recordOutcome(projectId, channel, turnId, data)
      else if (status === 404) recordOutcome(projectId, channel, turnId, { status: 'failed', error: GONE_ERROR })
    }),
  )
}

// Sends one owner message with the stored thread as its history (no farmd
// read first, so a slow farm never stalls the send), and stores the owner's
// text only once farmd queued it: a refused send stores nothing.
// { status, data } as forwardTurn.
// HZ-1060: the history is the current conversation only — the turns since
// the owner's latest "New conversation".
export async function sendTurn(projectId, text) {
  const history = readHistory(projectId, 'web', latestReset.get(projectId, 'web')?.after_turn_row ?? 0)
  const result = await forwardTurn(projectId, text, history)
  const turnId = result.data?.turnId
  if (result.status === 202 && typeof turnId === 'string' && TURN_ID_SHAPE.test(turnId)) {
    insertOwnerTurn.run(projectId, 'web', turnId, text)
  }
  return result
}

// ---- HZ-1060: "New conversation" ----

const insertReset = db.prepare(
  `INSERT INTO project_agent_reset (project_id, channel, after_turn_row)
   SELECT ?, ?, COALESCE(MAX(id), 0) FROM project_agent_turn`,
)
const latestReset = db.prepare('SELECT after_turn_row FROM project_agent_reset WHERE project_id = ? AND channel = ? ORDER BY id DESC LIMIT 1')
// Each reset with the turn it follows: the project's newest owner turn at or
// below its after_turn_row, or null when it came before every turn.
const selectResets = db.prepare(
  `SELECT x.created_at,
          (SELECT o.turn_id FROM project_agent_turn o
            WHERE o.project_id = x.project_id AND o.channel = x.channel AND o.kind = 'owner' AND o.id <= x.after_turn_row
            ORDER BY o.id DESC LIMIT 1) AS after_turn_id
     FROM project_agent_reset x
    WHERE x.project_id = ? AND x.channel = ?
    ORDER BY x.id`,
)

// The thread's "New conversation" markers, oldest first: { afterTurnId, at }
// with afterTurnId null for one before every turn. `turns` is readHistory's
// page; a marker before that page is left out, as its turns are.
export function readResets(projectId, channel, turns) {
  const shown = new Set(turns.map((t) => t.turnId))
  const complete = turns.length < HISTORY_LIMIT
  return selectResets
    .all(projectId, channel)
    .filter((r) => (r.after_turn_id === null ? complete : shown.has(r.after_turn_id)))
    .map((r) => ({ afterTurnId: r.after_turn_id, at: r.created_at }))
}

// "New conversation": the project's next web turn starts fresh. farmd
// forgets the project's web session file (hand-offs and an older server
// resume it) and answers 200 { projectId, resetAt }; only then is the marker
// stored, so a refused or failed reset leaves the thread as it was. No Plan,
// change set, item or earlier turn is read or written, nor another project's
// or WhatsApp's session.
export async function resetConversation(projectId) {
  const result = await farmd(`/agent/projects/${projectId}/conversations`, { method: 'POST', body: '{}' })
  if (result.status === 200) insertReset.run(projectId, 'web')
  return result
}
