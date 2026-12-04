// HZ-990: applying a Plan's approved change set (HZ-989's plan_change_set),
// step by step, through a ledger (change_set_apply_step) so a retry never
// repeats a step. A set's `edit`, `send_back` and `follow_up` actions are
// applied here; its `new_item` and `unlink` actions are not, and are shown as
// left for later.
//
// Before anything is written the set and its approval are checked: the set
// must be the Plan's latest, its stored content must still hash to its hash
// (and to the URL's), and the caller must hold a live approval of exactly
// that hash (changeSetApproval.js). Any refusal writes nothing.
//
// Then, for each step in order:
//   - a step the ledger already has as done or skipped is passed over
//   - the item is compared with the set's baseline hash. An item edited by
//     hand since the proposal is skipped and named, never overwritten. A
//     send-back or follow-up uses the baseline alone — or, for an item this
//     set edits, the edit's result — and is skipped when its edit was.
//   - edit: GitHub first, then the DB, so a webhook sync can never undo the
//     edit. The issue body is re-read; when it already holds the edit (a
//     retry after the PATCH went through) no PATCH is sent. A section that no
//     longer reads the baseline ('stale_body') is a hand edit: skipped. The
//     GitHub answer is synced with store.upsertFromGithub. An item with no
//     GitHub issue (sl or local) has only its DB copy to write.
//   - send_back: through the one send-back path (app.js gateActions), with a
//     note naming the set. A retry first looks for that note in the item's
//     feedback, so a send-back that went through is never sent twice.
//   - follow_up: filed through spawnItems under the request key
//     change-set:<hash>, whose item_spawn row makes a retry file nothing new.
//   - each applied edit's item gets one event: "Changed by Plan <id> revision
//     <n>, approved by <approver> at <time>", the approver and time from the
//     approval row, whoever runs a retry.
// The first failure stops the apply; the steps after it stay pending for a
// retry, which may come while the approval is live. Once every step is done
// or skipped the approval is consumed.

import { db } from './db.js'
import * as store from './store.js'
import { baselineHash, contentHash, listChangeSets } from './planChangeSet.js'
import * as approvals from './changeSetApproval.js'
import { hasGithubIssue } from './trackerRefs.js'
import { CHANGE_SET_FIELDS } from '../../domain/js/planChangeSet.js'
import { STEPS, stepIndexOf } from '../../domain/js/lifecycle.js'

// The set's actions this module applies, in the set's order.
export const APPLIED_ACTIONS = ['edit', 'send_back', 'follow_up']
export const EDITED_SINCE_PROPOSAL = 'edited_since_proposal'
const FIELD_NAMES = { desc: 'outcome', metric: 'success metric', guardrails: 'guardrails' }

const selectStep = db.prepare('SELECT * FROM change_set_apply_step WHERE plan_id = ? AND set_hash = ? AND step_key = ?')
const selectSteps = db.prepare('SELECT * FROM change_set_apply_step WHERE plan_id = ? AND set_hash = ? ORDER BY id')
const writeStep = db.prepare(`
  INSERT INTO change_set_apply_step (plan_id, set_hash, step_key, approval_id, item_id, action, status, detail, child_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (plan_id, set_hash, step_key) DO UPDATE SET
    approval_id = excluded.approval_id, status = excluded.status, detail = excluded.detail,
    child_id = COALESCE(excluded.child_id, child_id), updated_at = datetime('now')
`)
const selectFeedback = db.prepare('SELECT 1 FROM feedback WHERE item_id = ? AND message = ? LIMIT 1')
const updateFields = db.prepare("UPDATE work_item SET desc = ?, metric = ?, guardrails = ?, updated_at = datetime('now') WHERE id = ?")

// Applies in progress in this process, so two at once never share a step.
const inflight = new Set()

const textOf = (rows, ops) =>
  rows
    .filter((r) => ops.includes(r.op))
    .map((r) => r.text)
    .join('\n')

// An edit's fields as { field: { before, after } }, from its line diffs.
export function editSections(action) {
  const sections = {}
  for (const field of CHANGE_SET_FIELDS) {
    if (Object.hasOwn(action.diffs ?? {}, field)) {
      sections[field] = { before: textOf(action.diffs[field], ['eq', 'del']), after: textOf(action.diffs[field], ['eq', 'add']) }
    }
  }
  return sections
}

const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim()

// Whether the item still stands as the set saw it.
const atBaseline = (item, baseline) => baselineHash(item) === baseline

// Whether the item already holds the edit: every edited field reads its new
// text, and with those fields put back the item is the baseline.
function atTarget(item, baseline, sections) {
  const fields = Object.keys(sections)
  if (!fields.every((f) => same(item[f], sections[f].after))) return false
  const restored = { ...item }
  for (const f of fields) restored[f] = sections[f].before
  return baselineHash(restored) === baseline
}

// The steps of a set, each with its ledger key.
export function stepsOf(content) {
  return content.actions.flatMap((action, index) =>
    APPLIED_ACTIONS.includes(action.type) ? [{ key: `${index}:${action.type}:${action.item}`, index, action }] : [],
  )
}

const utcText = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

// The event line each applied edit's item gets.
export function changedByText({ planId, revision, approver, approvedAtMs, fields }) {
  const named = fields.map((f) => FIELD_NAMES[f]).join(', ')
  return `Changed by Plan ${planId} revision ${revision}, approved by ${approver} at ${utcText(approvedAtMs)}. Fields: ${named}.`
}

// The note a set's send-back carries: deterministic, so a retry can find it.
export function sendBackNote(action, setHash) {
  return `${action.reason} (change set ${setHash.slice(0, 12)})`
}

function followUpSpec(planId, revision, action, member, seq) {
  if (action.proposed) {
    return {
      seq,
      repo: member?.repo || undefined,
      title: `Follow-up to ${action.item}: ${action.proposed.title}`,
      outcome: action.proposed.desc,
      metric: action.proposed.metric,
      guardrails: action.proposed.guardrails,
    }
  }
  return {
    seq,
    repo: member?.repo || undefined,
    title: `Follow-up: Plan ${planId} no longer includes ${action.item}`,
    outcome: `Plan ${planId} revision ${revision} removes ${action.item} (${member?.title ?? 'a shipped item'}), which has shipped. Decide what of it to keep or undo.`,
    metric: `1. What ${action.item} shipped is kept or undone, as the owner decides.`,
    guardrails: `- Nothing ${action.item} shipped changes before the owner decides.`,
  }
}

// The set the request names, checked: { set } or { error }. set_changed when
// it is no longer the Plan's latest, or its stored content no longer hashes
// to its hash.
export function checkSet(planId, setHash) {
  const listed = listChangeSets(planId)
  if (listed.error) return { error: listed.error }
  const set = listed.changeSets.find((s) => s.contentHash === setHash)
  if (!set) return { error: 'not_found' }
  if (contentHash(set.content) !== setHash || listed.changeSets[0].id !== set.id) return { error: 'set_changed' }
  return { set }
}

const stepView = (row) => ({ key: row.step_key, type: row.action, item: row.item_id, status: row.status, detail: row.detail, childId: row.child_id })

// The apply's answer, from the ledger: every step's state plus the applied,
// skipped and failed items, and whether the set is fully applied.
function resultOf(planId, setHash, steps) {
  const rows = new Map(selectSteps.all(planId, setHash).map((r) => [r.step_key, r]))
  const view = steps.map(({ key, action }) =>
    rows.has(key) ? stepView(rows.get(key)) : { key, type: action.type, item: action.item, status: 'pending', detail: null, childId: null },
  )
  return {
    steps: view,
    applied: [...new Set(view.filter((s) => s.status === 'done').map((s) => s.item))],
    skipped: view.filter((s) => s.status === 'skipped').map((s) => ({ itemId: s.item, type: s.type, reason: s.detail })),
    failed: view.filter((s) => s.status === 'failed').map((s) => ({ itemId: s.item, type: s.type, detail: s.detail })),
    done: view.every((s) => s.status === 'done' || s.status === 'skipped'),
  }
}

// What the dialog shows for a set: its lines, flags, which items moved since
// the proposal, and the approval and ledger state. { preview } or { error }.
export function previewChangeSet(planId, setHash, userId) {
  const listed = listChangeSets(planId)
  if (listed.error) return { error: listed.error }
  const set = listed.changeSets.find((s) => s.contentHash === setHash)
  if (!set) return { error: 'not_found' }
  const { content } = set
  const steps = stepsOf(content)
  const titles = {}
  const handEdited = []
  for (const key of Object.keys(content.baselines ?? {})) {
    const item = store.getItem(key)
    titles[key] = item?.title ?? null
    const edit = steps.find((s) => s.action.item === key && s.action.type === 'edit')
    if (item && !atBaseline(item, content.baselines[key]) && !(edit && atTarget(item, content.baselines[key], editSections(edit.action)))) {
      handEdited.push(key)
    }
  }
  const lines = steps.map(({ key, action }) => ({
    key,
    type: action.type,
    item: action.item,
    title: titles[action.item] ?? null,
    fields: action.type === 'edit' ? Object.keys(action.diffs ?? {}) : [],
    target: action.target ? (STEPS[stepIndexOf(action.target)]?.label ?? action.target) : null,
  }))
  const approval = approvals.latestApproval(planId, setHash)
  return {
    preview: {
      planId,
      revision: set.revision,
      setHash,
      createdAt: set.createdAt,
      latest: listed.changeSets[0].id === set.id && contentHash(content) === setHash,
      lines,
      flags: content.flags,
      handEdited,
      leftForLater: content.actions.filter((a) => !APPLIED_ACTIONS.includes(a.type)).length,
      ttlMinutes: approvals.ttlMinutes(),
      approval: approvals.approvalView(approval, userId),
      result: approval || selectSteps.all(planId, setHash).length ? resultOf(planId, setHash, steps) : null,
    },
  }
}

// Applies the set `setHash` of Plan `planId` for user `userId`. `deps` are
// { trackerFor(item), gateActions, spawnItems, proof }: the item's tracker
// adapters, app.js's send-back, spawn.js's filing and the human proof the
// send-back carries. Returns { error } before any write, or the result
// (resultOf) — `done` false when a step failed.
export async function applyChangeSet({ planId, setHash, userId }, deps) {
  const checked = checkSet(planId, setHash)
  if (checked.error) return { error: checked.error }
  const live = approvals.liveApproval(planId, setHash, userId)
  if (live.error) return { error: live.error }
  const lock = `${planId}:${setHash}`
  if (inflight.has(lock)) return { error: 'apply_in_progress' }
  inflight.add(lock)
  try {
    return await runSteps(checked.set, live.approval, deps)
  } finally {
    inflight.delete(lock)
  }
}

async function runSteps(set, approval, deps) {
  const planId = approval.plan_id
  const setHash = approval.set_hash
  const { content } = set
  const steps = stepsOf(content)
  const record = (step, status, detail = null, childId = null) =>
    writeStep.run(planId, setHash, step.key, approval.id, step.action.item, step.action.type, status, detail, childId)
  const statusOf = (key) => selectStep.get(planId, setHash, key)?.status ?? null
  const plan = store.getItem(planId)

  for (const step of steps) {
    const prior = statusOf(step.key)
    if (prior === 'done' || prior === 'skipped') continue
    const { action } = step
    const baseline = content.baselines?.[action.item]
    const item = store.getItem(action.item)
    const edit = steps.find((s) => s.action.item === action.item && s.action.type === 'edit')
    let outcome
    try {
      if (!item || baseline === undefined) outcome = { status: 'skipped', detail: EDITED_SINCE_PROPOSAL }
      else if (action.type === 'edit') outcome = await applyEdit(step, item, baseline, { set, approval, record, deps })
      else if (edit && statusOf(edit.key) === 'skipped') outcome = { status: 'skipped', detail: EDITED_SINCE_PROPOSAL }
      else if (!(edit ? atTarget(item, baseline, editSections(edit.action)) : atBaseline(item, baseline))) {
        outcome = { status: 'skipped', detail: EDITED_SINCE_PROPOSAL }
      } else if (action.type === 'send_back') outcome = await applySendBack(step, item, { setHash, approval, record, deps })
      else outcome = await applyFollowUp(step, item, { plan, set, approval, record, deps })
    } catch (err) {
      outcome = { status: 'failed', detail: String(err?.message || err).slice(0, 500) }
    }
    if (outcome.status !== 'done' || !outcome.recorded) record(step, outcome.status, outcome.detail ?? null, outcome.childId ?? null)
    if (outcome.status === 'failed') break
  }
  const result = resultOf(planId, setHash, steps)
  if (result.done) approvals.consume(approval.id)
  store.notifyChange()
  return result
}

// The DB half of an edit, its ledger row and its event, in one transaction.
function finishEdit(step, sections, { set, approval, record }) {
  db.transaction(() => {
    const item = store.getItem(step.action.item)
    const next = { desc: item.desc, metric: item.metric, guardrails: item.guardrails }
    for (const [field, { after }] of Object.entries(sections)) if (!same(item[field], after)) next[field] = after
    updateFields.run(next.desc, next.metric, next.guardrails, item.id)
    record(step, 'done')
    store.addEvent(item.id, {
      who: `Plan ${approval.plan_id}`,
      text: changedByText({
        planId: approval.plan_id,
        revision: set.revision,
        approver: approval.approver,
        approvedAtMs: approval.approved_at_ms,
        fields: Object.keys(sections),
      }),
      color: '#5E4380',
      initials: 'P',
    })
  })()
  return { status: 'done', recorded: true }
}

async function applyEdit(step, item, baseline, ctx) {
  const sections = editSections(step.action)
  // A webhook may have synced the GitHub half of an earlier try already.
  if (atTarget(item, baseline, sections)) return finishEdit(step, sections, ctx)
  if (!atBaseline(item, baseline)) return { status: 'skipped', detail: EDITED_SINCE_PROPOSAL }
  ctx.record(step, 'running')
  if (hasGithubIssue(item)) {
    const tracker = ctx.deps.trackerFor(item)
    const current = store.parseIssueBody(await tracker.getIssueBody(item))
    const written = Object.entries(sections).every(([field, { after }]) => same(current[field], after))
    if (!written) {
      let issue
      try {
        issue = await tracker.patchIssueBodySections(item, sections)
      } catch (err) {
        if (err?.code === 'stale_body') return { status: 'skipped', detail: EDITED_SINCE_PROPOSAL }
        throw err
      }
      store.upsertFromGithub(issue, item.repo)
    }
  }
  return finishEdit(step, sections, ctx)
}

async function applySendBack(step, item, { setHash, approval, record, deps }) {
  const note = sendBackNote(step.action, setHash)
  // Sent by an earlier try that stopped before its ledger row said so.
  if (selectFeedback.get(item.id, note)) return { status: 'done' }
  record(step, 'running')
  const targetIndex = stepIndexOf(step.action.target)
  // At a gate the item goes back to the set's target; anywhere else its
  // current step re-runs with the note (store.requestChanges).
  const atGate = STEPS[item.cursor]?.kind === 'gate'
  const explicit = atGate && Number.isInteger(targetIndex) && targetIndex < item.cursor ? targetIndex : null
  const result = await deps.gateActions.sendBack(
    item.id,
    { target: explicit == null ? null : STEPS[explicit].label, feedback: note, targetStepIndex: explicit, proof: deps.proof ?? null },
    approval.approver,
  )
  if (!result || result.error) return { status: 'failed', detail: `send-back refused: ${result?.error ?? 'no result'}` }
  return { status: 'done' }
}

async function applyFollowUp(step, item, { plan, set, approval, record, deps }) {
  record(step, 'running')
  const spec = followUpSpec(approval.plan_id, set.revision, step.action, item, step.index)
  const filed = await deps.spawnItems(plan, [spec], {
    requestKey: `change-set:${approval.set_hash}`,
    kind: 'change',
    actor: approval.approver,
    waits: false,
  })
  if (!filed || filed.error) return { status: 'failed', detail: `follow-up not filed: ${filed?.error ?? 'no result'}` }
  return { status: 'done', childId: filed.children?.[0] ?? null }
}
