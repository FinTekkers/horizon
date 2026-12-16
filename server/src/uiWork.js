// HZ-1045: the `ui` flag — "this item changes something a person sees or
// clicks" — mirrored to a `ui` label on the item's issue, and what it does to
// the item's sub-steps.
//
// Who sets it: the person filing (the New item form's box, POST /api/items
// `ui: true`), the PM agent at the outcome step (only ever to true), an
// owner on the item page (POST /api/items/:id/ui) and the label on GitHub
// (store.js upsertFromGithub). Every one goes through applyUiChange, the only
// writer of the flag after intake, so every path gets the same freeze, skip
// and event rules.
//
// - A project matches a sub-step on the flag with `"applies": { "labels":
//   ["ui"] }`. Adding the flag before the first gate appends such sub-steps to
//   the snapshot (store.js attachSubsteps — append only); removing it never
//   takes one out, it skips the design instead, through the existing skip
//   path (a `skip` round, designRounds.js).
// - A ui-only design sub-step (isUiOnly) is decided by the flag when its
//   anchor's run finishes (orchestrator.js completeDesignSubstep), not by the
//   design_needed verdict, which its anchor is then not asked for.
// - After the first gate only work_item.ui changes: no sub-step, round or
//   design_spec row.

import { db } from './db.js'
import { STEPS, firstStepIndex, isAbandoned, isClosed, itemKindOf } from '../../domain/js/lifecycle.js'
import { substepsOf } from '../../domain/js/substeps.js'
import { addEvent, attachSubsteps, beforeFirstGate, getItem, setUiFields } from './store.js'
import { DESIGN_OUTPUT, currentDesignSubstep, latestRound, recordRound } from './designRounds.js'
import { approvedDesign } from './designSpec.js'
import { loadSubsteps, matchSubsteps } from './substeps.js'
import { UI_LABEL } from './uiLabel.js'

export const UI_SOURCES = Object.freeze(['intake', 'agent', 'owner', 'github'])
export const UI_REASON_MAX_CHARS = 200
// Change step 0 and Task step 16, which share one label: the step that
// classifies an unflagged item. Read off the step table, never typed.
export const DEFINE_OUTCOME_LABEL = STEPS[firstStepIndex('change')].label
export const NO_REASON_TEXT = '(no reason given)'
export const NOT_UI_WORK_REASON = 'Not UI work (no ui label)'
// The brief of the skip round a late add records: the anchor's run finished.
export const lateAddBrief = (anchor) => `Marked as UI work after “${STEPS[anchor]?.label}” finished`

const selectProject = db.prepare('SELECT name, definitions_enabled FROM project WHERE id = ?')

// One line, trimmed and cut to 200 characters; null for none.
export function cleanUiReason(reason) {
  if (typeof reason !== 'string') return null
  const line = reason.replace(/\s+/g, ' ').trim().slice(0, UI_REASON_MAX_CHARS)
  return line || null
}

const hasUiLabel = (sub) => (sub?.applies?.labels || []).some((label) => String(label).toLowerCase() === UI_LABEL)

// A sub-step the flag alone brings in: its `applies.labels` has `ui`, and
// nothing else in its `applies` (a repo or a path) matches the item. One
// sub-step matched by both is never skipped by the flag, and its anchor keeps
// the design_needed verdict.
export function isUiOnly(sub, item) {
  if (!hasUiLabel(sub)) return false
  return matchSubsteps([sub], { kind: itemKindOf(item), labels: [], repo: item.repo, desc: item.desc }).length === 0
}

// The sub-steps in the item's project file that apply on the flag, match its
// kind and are not in its snapshot yet. [] with no project, the definitions
// switch off, or a file with errors (loadSubsteps reports them).
export function uiCandidates(item) {
  const project = item?.project_id == null ? null : selectProject.get(item.project_id)
  if (!project?.definitions_enabled) return []
  const { substeps, errors } = loadSubsteps(project.name)
  if (errors.length) return []
  const have = new Set(substepsOf(item).map((s) => s.id))
  return matchSubsteps(substeps, { kind: itemKindOf(item), labels: [UI_LABEL], repo: item.repo, desc: item.desc }).filter(
    (s) => hasUiLabel(s) && !have.has(s.id),
  )
}

// Whether the anchor step's own run has finished: the item is past the
// anchor, or at it inside one of its opening sub-steps (substep_cursor is set
// only once the anchor's run completed). A sub-step not yet in the snapshot
// can never be the substep_cursor itself.
export function anchorRunFinished(item, anchor) {
  return item.cursor > anchor || (item.cursor === anchor && item.substep_cursor != null)
}

// The farm task field that asks the outcome step whether the item is UI
// work, or {} — so every other task body is byte-identical. Only the item's
// own run of that step, only for an item not flagged yet, and only when the
// flag would bring in a sub-step.
export function uiTaskFields(item, stepIndex, substepId) {
  if (substepId != null || STEPS[stepIndex]?.label !== DEFINE_OUTCOME_LABEL || item?.ui) return {}
  return uiCandidates(item).length > 0 ? { ui_verdict: true } : {}
}

const EVENT_STYLE = {
  intake: { color: '#2A2A2E', initials: 'GH' },
  github: { color: '#2A2A2E', initials: 'GH' },
  owner: { color: '#5E4380', initials: 'YOU' },
  agent: { color: '#2E6CB2', initials: 'PM' },
}

function changeText(source, ui, reason) {
  if (source === 'github') return ui ? `${UI_LABEL} label added` : `${UI_LABEL} label removed`
  if (ui) return reason && source === 'agent' ? `marked this item as UI work: ${reason}` : 'marked this item as UI work'
  return reason ? `marked this item as not UI work: ${reason}` : 'marked this item as not UI work'
}

// The one writer of the flag after intake.
// { ok: true, changed, effect } — effect is 'unchanged', 'frozen', 'added'
// or 'removed' — or { error }. The same value again changes nothing and
// writes no event; every change writes exactly one event of its own.
export function applyUiChange(itemId, { ui, source, reason = null, who }) {
  if (typeof ui !== 'boolean') return { error: 'bad_ui' }
  if (!UI_SOURCES.includes(source)) return { error: 'bad_source' }
  const item = getItem(itemId)
  if (!item) return { error: 'not_found' }
  if (!!item.ui === ui) return { ok: true, changed: false, effect: 'unchanged' }
  const why = cleanUiReason(reason)
  const style = { who, ...EVENT_STYLE[source] }
  // An agent's flag waits for its own label write: until a sync sees the
  // label, a sync without it keeps the flag (store.js upsertFromGithub).
  const labelSeen = source === 'agent' ? false : undefined

  // Frozen: only the row follows, so the board matches the issue.
  if (!beforeFirstGate(item) || isClosed(item) || isAbandoned(item)) {
    setUiFields(itemId, { ui, source, reason: why, labelSeen })
    addEvent(itemId, { ...style, text: `${changeText(source, ui, why)} after the first gate; the design is unchanged` })
    return { ok: true, changed: true, effect: 'frozen' }
  }

  if (ui) {
    setUiFields(itemId, { ui: true, source, reason: why, labelSeen })
    const attached = attachSubsteps(itemId, uiCandidates(item))
    const added = attached.added ?? []
    // The anchor's run already finished, so it will not enter the design:
    // a skip round lets "Design it anyway" run it at the first gate.
    for (const sub of added) {
      if (sub.output === DESIGN_OUTPUT && anchorRunFinished(item, sub.anchor)) {
        recordRound(itemId, sub.id, { kind: 'skip', brief: lateAddBrief(sub.anchor), who: 'Horizon' })
      }
    }
    let text = changeText(source, true, why)
    if (source === 'agent') {
      text += added.length ? ` — added ${added.map((s) => `“${s.label}”`).join(', ')}` : ' — no design sub-step in this project'
    }
    addEvent(itemId, { ...style, text })
    return { ok: true, changed: true, effect: 'added' }
  }

  setUiFields(itemId, { ui: false, source, reason: why, labelSeen })
  addEvent(itemId, { ...style, text: changeText(source, false, why) })
  for (const sub of substepsOf(item)) {
    if (sub.output !== DESIGN_OUTPUT || !isUiOnly(sub, item)) continue
    // Before the anchor's run finished, or while a design round runs: the
    // completion decides (orchestrator.js completeDesignSubstep).
    if (!anchorRunFinished(item, sub.anchor) || currentDesignSubstep(item)?.id === sub.id) continue
    // After the round, before the first gate approved it: skip it now, so
    // the gate approves without a canvas.
    const latest = latestRound(itemId, sub.id)
    if (!latest || latest.kind === 'skip' || approvedDesign(itemId)) continue
    const brief = `${UI_LABEL} label removed: ${why ?? NO_REASON_TEXT}`
    recordRound(itemId, sub.id, { kind: 'skip', brief, who: 'Horizon' })
    addEvent(itemId, { who: 'Horizon', text: `Skipped “${sub.label}”: ${brief}`, color: '#5E6A75', initials: 'HZ' })
  }
  return { ok: true, changed: true, effect: 'removed' }
}
