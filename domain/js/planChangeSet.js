// HZ-989: a Plan's change set — what one named Plan revision means for the
// Plan's items, worked out from the current drafts (domain/js/planDraft.js)
// and the Plan's members (HZ-987). Pure: no IO and no hashing. The server
// (server/src/planChangeSet.js) loads the inputs, adds the content and
// baseline hashes, and stores the result in `plan_change_set`.
//
// A set is built once per revision, when a revision is recorded
// (server/src/planRevision.js createRevision returns created: true). A
// re-draft that records no revision — only draft body text changed, or a
// `revises` was added — builds no new set, so a set never tracks draft edits
// between revisions.
//
// A set only proposes. For each draft and `unlink` entry, by the member's
// progress (progressStateOf):
//   - a draft that `revises` a not-started member  → `edit`
//   - … an in-flight member                          → `edit` + `send_back`
//   - … a shipped member                             → `follow_up` only
//   - an `unlink` of a not-started or in-flight one  → `unlink` of its
//     plan_member row (`memberRow`, null for an item_spawn-only member)
//   - an `unlink` of a shipped one                   → `follow_up` only
//   - a draft with no `revises` matching a member    → `duplicates`, never
//     a `new_item`
//   - any other draft                                → `new_item`
//   - a draft whose repo is another project's        → `held` for it
// Diffs are exact line diffs field by field (desc, metric, guardrails); an
// edit that loses a table, a reference value or an owner ruling is flagged.
// Only live members of the Plan are ever named: any other key is `skipped`
// with only the draft id or the unlink index recorded.

import { filedText, rewriteLocalRefs } from './planDraft.js'
import { lineDiff } from './planRevision.js'
import {
  STEPS,
  defaultReworkTarget,
  isAbandoned,
  isClosed,
  itemKindOf,
  phaseStepIndexes,
  stepKeyAt,
} from './lifecycle.js'

// The item fields a change set diffs and an apply checks, in order.
export const CHANGE_SET_FIELDS = ['desc', 'metric', 'guardrails']

// The phase a not-started item is still in (intake), and the phase whose
// last gate is a kind's pre-execution gate (Review before execution,
// Approve the run). A kind with no gate there (a Plan) has no send-back
// target.
const INTAKE_PHASE = 0
const PRE_EXECUTION_PHASE = 1

// 'shipped' | 'in_flight' | 'not_started', or null for an abandoned item,
// which a change set leaves out. Not store.js's memberStateOf, which says how
// an item belongs to a Plan, not how far it has got.
export function progressStateOf(item) {
  if (isAbandoned(item)) return null
  if (isClosed(item)) return 'shipped'
  return STEPS[item.cursor].phase === INTAKE_PHASE ? 'not_started' : 'in_flight'
}

function preExecutionGate(kind) {
  const gates = phaseStepIndexes(PRE_EXECUTION_PHASE, kind).filter((i) => STEPS[i].kind === 'gate')
  return gates.length ? gates[gates.length - 1] : null
}

// The step key an in-flight item is sent back to, or null when its kind has
// no pre-execution gate. The anchor is that gate's default send-back (its
// steps.json sendBackTo, lane-aware): an item still before it is sent back
// to its own current step, one past it to the anchor.
export function sendBackTarget(item) {
  const kind = itemKindOf(item)
  const gate = preExecutionGate(kind)
  if (gate === null) return null
  const anchor = defaultReworkTarget(gate, kind, item)
  return stepKeyAt(item.cursor < anchor ? item.cursor : anchor)
}

// ---- guarded elements ----

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/
const BACKTICKED = /`[^`\n]+`/g
const NUMBER_WITH_UNIT = /(?<![\w.])\d+(?:\.\d+)?\s?(?:ms|s|KB|MB|GB|%|bytes|lines)(?![A-Za-z])/g
const OWNER_RULING = /^\s*(?:[-*]\s+|\d+\.\s+)?(?:Owner ruling:|\*\*Owner ruling\*\*)/i

// GFM tables in `text`: a header row with a pipe, followed by a separator row.
function tableCount(text) {
  const lines = String(text ?? '').split('\n')
  let count = 0
  for (let i = 0; i + 1 < lines.length; i++) if (lines[i].includes('|') && lines[i + 1].includes('|') && TABLE_SEPARATOR.test(lines[i + 1])) count++
  return count
}

const referenceValues = (text) => [...String(text ?? '').matchAll(BACKTICKED), ...String(text ?? '').matchAll(NUMBER_WITH_UNIT)].map((m) => m[0])
const ownerRulings = (text) =>
  String(text ?? '')
    .split('\n')
    .filter((line) => OWNER_RULING.test(line))
    .map((line) => line.trim())

// Whether some entry of `before` occurs fewer times in `after`.
function lostFrom(before, after) {
  const left = new Map()
  for (const v of after) left.set(v, (left.get(v) ?? 0) + 1)
  return before.some((v) => {
    const n = left.get(v) ?? 0
    left.set(v, n - 1)
    return n <= 0
  })
}

// The guarded kinds `newText` loses from `oldText`, in a fixed order:
// 'table' when it has fewer tables, 'reference' when a backticked span or a
// number with a unit is gone (wherever it moved to, it still counts), and
// 'owner_ruling' when an `Owner ruling:` / `**Owner ruling**` line is gone or
// reworded.
export function guardedLosses(oldText, newText) {
  const kinds = []
  if (tableCount(newText) < tableCount(oldText)) kinds.push('table')
  if (lostFrom(referenceValues(oldText), referenceValues(newText))) kinds.push('reference')
  if (lostFrom(ownerRulings(oldText), ownerRulings(newText))) kinds.push('owner_ruling')
  return kinds
}

// ---- matching ----

const normalize = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
const firstParagraph = (text) => String(text ?? '').split(/\n\s*\n/)[0]

// The live member a draft with no `revises` duplicates, or null: the member it
// was filed as, else one whose normalized title or outcome paragraph equals
// the draft's.
function duplicateOf(draft, live, filedKeys) {
  const filedAs = Object.hasOwn(filedKeys, draft.id) ? live.get(filedKeys[draft.id]) : undefined
  if (filedAs) return filedAs
  const title = normalize(draft.title)
  const outcome = normalize(firstParagraph(draft.outcome))
  for (const m of live.values()) {
    if (title && normalize(m.title) === title) return m
    if (outcome && normalize(firstParagraph(m.desc)) === outcome) return m
  }
  return null
}

// ---- the set ----

const linesOf = (text) => String(text ?? '').split('\n')

// The fields that differ between a member and its proposed text, each as a
// line diff: {} when none do.
function fieldDiffs(member, proposed) {
  const diffs = {}
  for (const field of CHANGE_SET_FIELDS) {
    const before = member[field] ?? ''
    if (before !== proposed[field]) diffs[field] = lineDiff(linesOf(before), linesOf(proposed[field]))
  }
  return diffs
}

// The change set's content for one revision. Inputs:
//   planId, revision, draftVersion  the Plan and what the set is built against
//   doc            the current plan_draft document, or null before Draft items
//   members        every member row — { id, title, desc, metric, guardrails,
//                  cursor, kind, lane, abandoned_at, memberState, memberRow }
//                  — unlinked and abandoned ones included, never named
//   filedKeys      { '#n': key } for each draft already filed
//   planProjectId  the Plan's project
//   repoProjects   Map of lower-case repo -> its project id
// Returns { plan, revision, draftVersion, actions, duplicates, held, flags,
// skipped, unchanged }; the server adds `baselines`.
export function buildChangeSetContent({ planId, revision, draftVersion, doc, members, filedKeys = {}, planProjectId, repoProjects = new Map() }) {
  const live = new Map()
  for (const m of members) if (m.memberState !== 'unlinked' && progressStateOf(m) !== null) live.set(m.id, m)
  const content = { plan: planId, revision, draftVersion, actions: [], duplicates: [], held: [], flags: [], skipped: [], unchanged: [] }
  if (!doc) return content
  const { actions } = content

  for (const draft of doc.items) {
    const project = repoProjects.get(draft.repo.toLowerCase())
    if (project !== undefined && project !== planProjectId) {
      content.held.push({ draft: draft.id, repo: draft.repo, project })
      continue
    }
    const text = filedText(draft, doc.shared_guardrails, planId)
    const proposed = {
      title: rewriteLocalRefs(text.title, filedKeys),
      desc: rewriteLocalRefs(text.outcome, filedKeys),
      metric: rewriteLocalRefs(text.metric, filedKeys),
      guardrails: rewriteLocalRefs(text.guardrails, filedKeys),
    }
    if (draft.revises === undefined) {
      const dup = duplicateOf(draft, live, filedKeys)
      if (dup) content.duplicates.push({ draft: draft.id, duplicate_of: dup.id })
      else actions.push({ type: 'new_item', draft: draft.id, repo: draft.repo, proposed })
      continue
    }
    const member = live.get(draft.revises)
    if (!member) {
      content.skipped.push({ draft: draft.id, reason: 'not_a_member' })
      continue
    }
    const state = progressStateOf(member)
    const diffs = fieldDiffs(member, proposed)
    const fields = Object.keys(diffs)
    if (!fields.length) {
      content.unchanged.push({ draft: draft.id, item: member.id })
      continue
    }
    if (state === 'shipped') {
      actions.push({ type: 'follow_up', item: member.id, state, draft: draft.id, proposed })
      continue
    }
    const target = state === 'in_flight' ? sendBackTarget(member) : null
    if (state === 'in_flight' && !target) {
      content.skipped.push({ draft: draft.id, item: member.id, reason: 'no_send_back_target' })
      continue
    }
    actions.push({ type: 'edit', item: member.id, state, draft: draft.id, diffs })
    for (const field of fields) {
      for (const kind of guardedLosses(member[field] ?? '', proposed[field])) content.flags.push({ item: member.id, field, kind })
    }
    if (target) actions.push({ type: 'send_back', item: member.id, target, reason: `Plan ${planId} revision ${revision} changed ${fields.join(', ')}` })
  }

  for (const [j, key] of (doc.unlink ?? []).entries()) {
    const member = live.get(key)
    if (!member) {
      content.skipped.push({ unlink: j, reason: 'not_a_member' })
      continue
    }
    const state = progressStateOf(member)
    if (state === 'shipped') actions.push({ type: 'follow_up', item: member.id, state, unlink: j })
    else actions.push({ type: 'unlink', item: member.id, state, memberRow: member.memberRow ?? null })
  }
  return content
}

// The keys of every item the set's actions touch, each once, in order.
export function touchedItems(content) {
  return [...new Set(content.actions.filter((a) => a.item !== undefined).map((a) => a.item))]
}
