// Shared status presentation for a work item (board card + tracker header).

import { isClosed, isAbandoned, curStep, awaitingGate, ACCEPT_GATE_INDEX } from '../../../domain/js/lifecycle.js'
import { currentSubstep } from '../../../domain/js/substeps.js'
import { stepAgentToken } from './agentTokens'
import { gateActionOf } from './gateAction'

// A dispatched step whose run the farm currently reports as queued rather
// than running (HZ-54) — distinct from a step merely "not yet reached"
// (stepStatus's 'pending'). item.activeRun.state defaults to 'running' at
// the data layer (store.js) whenever the farm is mock/unreachable/silent on
// the field, so this only ever fires on a real, current signal.
export function isQueued(item) {
  return !!item.activeRun && item.activeRun.step_index === item.cursor && item.activeRun.state === 'queued'
}

// HZ-1078: the `hold` farmd gives a run it has not started because the check
// queue is full (server/src/orchestrator.js CHECK_CAPACITY_HOLD).
export const CHECK_CAPACITY_HOLD = 'check_capacity'

// HZ-1078: the farm's reason for a queued run held for check capacity, shown
// as its own line on the card; null for any other state or hold.
export function checkCapacityHold(item) {
  if (!isQueued(item) || item.activeRun.hold !== CHECK_CAPACITY_HOLD) return null
  return item.activeRun.reason || 'Waiting for check capacity'
}

// HZ-1079: a queued run's label, from its place in the farm's queue
// (activeRun.position: how many runs are ahead). With no position (an older
// farm, or a memory wait) it stays the plain "Queued".
export function queuedLabel(activeRun) {
  const position = activeRun?.position
  if (!Number.isInteger(position) || position < 0) return 'Queued'
  if (position === 0) return 'Queued, next up'
  return `Queued behind ${position} ${position === 1 ? 'run' : 'runs'}`
}

// HZ-335: an item held up by an open dependency, read from the API's
// item.blocked as given (HZ-95: no client-side derivation). Nothing runs for
// it, so it must never look like an agent is working or offer Pause work.
// False once the item is closed, abandoned, rejected or paused — those states
// win — and while a run is actually running at the cursor (a dependency added
// mid-run: real work is happening). A queued run still counts as blocked.
export function isDependencyBlocked(item) {
  if (!item.blocked) return false
  if (isClosed(item) || isAbandoned(item) || item.rejected || item.paused) return false
  const run = item.activeRun
  return !(run && run.step_index === item.cursor && run.state === 'running')
}

// HZ-346: an implement run stopped on a rule with no code changes, read from
// the API's item.ruleBlock as given. Nothing runs for it until a dependency
// it gained closes or a human resumes it. Closed, abandoned, rejected and
// paused win, as for isDependencyBlocked.
export function isRuleBlocked(item) {
  if (!item.ruleBlock) return false
  return !(isClosed(item) || isAbandoned(item) || item.rejected || item.paused)
}

// HZ-365: a rule block's `needs` is a one-line summary, a blank line, then the
// agent's full explanation. The summary is the first non-blank line; text
// with no line break gives its first sentence. hasMore says whether the full
// text says more than the summary.
export function ruleBlockSummary(needs) {
  const text = String(needs ?? '').trim()
  let summary = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? ''
  if (!/[\r\n]/.test(text)) summary = text.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? text
  return { summary, hasMore: summary.length < text.length }
}

// HZ-360: 'HH:MM' in the viewer's own time zone, 24-hour.
export function clockTime(iso) {
  const t = new Date(iso)
  if (Number.isNaN(t.getTime())) return null
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
}

// HZ-360: a gate a Horizon self-deploy holds — today only Accept the code,
// whose merge waits for the deploy. `deployBlock` is the API's top-level
// {blocked, startedAt, latestEnd}; item.acceptWaiting says whose Accept is
// waiting. Returns {text, approvedBy} or null. approvedBy is null when
// nothing waits; "you" is the viewer's own held Approve (`viewerName`
// matches its actor), anyone else is named.
export function queuedToMerge(item, deployBlock, viewerName = null) {
  if (!deployBlock?.blocked || !awaitingGate(item) || item.cursor !== ACCEPT_GATE_INDEX || item.pr == null) return null
  const by = deployBlock.latestEnd ? clockTime(deployBlock.latestEnd) : null
  const text = `Horizon is deploying, merges resume after it${by ? ` (by about ${by})` : ''}`
  const waiting = item.acceptWaiting
  let approvedBy = null
  if (waiting?.source === 'autopilot') approvedBy = 'Approved by Autopilot'
  else if (waiting?.source === 'human') {
    approvedBy = !waiting.actor || waiting.actor === viewerName ? 'Approved by you' : `Approved by ${waiting.actor}`
  }
  return { text, approvedBy }
}

// verbose=true gives the tracker-header phrasing; false gives the compact card one.
// `deployBlock` (HZ-360) is the API's top-level block, for Queued to merge.
export function itemStatus(item, verbose = false, { deployBlock = null } = {}) {
  const closed = isClosed(item)
  const abandoned = isAbandoned(item)
  const rejected = item.rejected && !closed && !abandoned
  const paused = !!item.paused && !closed && !abandoned && !rejected
  const awaiting = awaitingGate(item)
  const cur = curStep(item)

  // Abandoned is its own terminal state, distinct from Closed — reusing
  // cursor >= STEPS.length would make it indistinguishable from delivered
  // work in every count and view (the exact flaw HZ-59 exists to fix).
  // Uses --deep/--accent-bg: the only free token pair that stays distinct
  // from rejected (danger), paused (muted) and closed (success) in both themes.
  if (abandoned) return { label: 'Abandoned', color: 'var(--deep)', bg: 'var(--accent-bg)' }
  if (closed) return { label: 'Closed', color: 'var(--success-ink)', bg: 'var(--success-bg)' }
  if (rejected) return { label: 'Changes requested', color: 'var(--danger-ink)', bg: 'var(--danger-bg)' }
  if (paused) return { label: 'Paused', color: 'var(--muted-strong)', bg: 'var(--chip)' }
  // Precedence (HZ-335): Abandoned > Closed > Changes requested > Paused >
  // Blocked by a rule (HZ-346) > Blocked > Queued to merge (HZ-360) >
  // Awaiting > Queued > At a sub-step (HZ-540) > working.
  // Danger is what "blocked" already means on the board (.dep-pill--blocked,
  // step__icon--blocked).
  if (isRuleBlocked(item)) return { label: 'Blocked by a rule', color: 'var(--danger-ink)', bg: 'var(--danger-bg)' }
  if (isDependencyBlocked(item)) return { label: 'Blocked', color: 'var(--danger-ink)', bg: 'var(--danger-bg)' }
  const queuedMerge = queuedToMerge(item, deployBlock)
  if (queuedMerge) return { label: 'Queued to merge', color: 'var(--primary-ink)', bg: 'var(--primary-bg)', reason: queuedMerge.text }
  if (awaiting) {
    return { label: verbose ? 'Awaiting your approval' : 'Awaiting you', color: 'var(--warning-ink)', bg: 'var(--warning-bg)' }
  }
  // HZ-540: a queued sub-step names the sub-step when the farm gave no reason.
  const sub = currentSubstep(item)
  if (isQueued(item)) {
    return { label: queuedLabel(item.activeRun), color: 'var(--muted-strong)', bg: 'var(--chip)', reason: item.activeRun.reason || sub?.label || undefined }
  }
  if (sub) return { label: 'At a sub-step', color: 'var(--primary-ink)', bg: 'var(--primary-bg)', reason: sub.label }
  const agent = stepAgentToken(cur)
  return { label: verbose ? `${agent.label} working` : agent.label, color: 'var(--primary-ink)', bg: 'var(--primary-bg)' }
}

// HZ-228: a short name for each agent step, so the card's elapsed line fits
// one line at the Board's card width. Keyed by `agent:phase` from
// domain/steps.json, never by label text; a step with no entry shows its own
// label (status.test.js checks every agent step has one). HZ-446: a kind
// whose rows would read wrong under the change keys has its own, prefixed
// with the kind; a step with no agent keys as Horizon.
const STEP_STATE_LABEL = {
  'PM:0': 'Defining the outcome',
  'Architect:0': 'Setting guardrails',
  'Ensemble:1': 'Planning options',
  'Eng:1': 'Drafting the plan',
  'Architect:1': 'Architecture review',
  'QA:1': 'QA review',
  'PM:1': 'Summarizing reviews',
  'Eng:2': 'Implementing',
  'Review:2': 'Automated review',
  'DevOps:3': 'Deploying',
  'plan:PM:0': 'Defining question',
  'plan:Architect:0': 'Setting guardrails',
  'plan:Architect:1': 'Taking inventory',
  'plan:Ensemble:2': 'Designing options',
  'plan:PM:3': 'Drafting items',
  'plan:Architect:3': 'Reviewing coverage',
  'plan:QA:3': 'Reviewing metrics',
  'plan:Horizon:4': 'Filing items',
}

export function stepStateLabel(step) {
  const key = `${step.agent ?? 'Horizon'}:${step.phase}`
  return STEP_STATE_LABEL[`${step.itemKind}:${key}`] ?? STEP_STATE_LABEL[key] ?? step.label
}

// What the card's elapsed line names, e.g. 'Implementing' or 'Waiting on you',
// or null for no timer. Paused rule: a paused card shows no timer — there is
// no pause timestamp to count from, and adding one would be a schema change.
// Closed, abandoned and rejected cards show none either; the server sends
// state_since: null for all four. A dependency-blocked card shows none: the
// API has no blocked-since time (HZ-335). A gate queued behind a Horizon
// deploy (HZ-360) is not waiting on anyone.
export function stateLabel(item, { deployBlock = null } = {}) {
  if (!item.state_since) return null
  if (isClosed(item) || isAbandoned(item) || item.rejected || item.paused) return null
  if (isDependencyBlocked(item) || isRuleBlocked(item)) return null
  const cur = curStep(item)
  if (cur.kind === 'gate') {
    const action = gateActionOf(item)
    if (action?.state === 'running') return action.kind === 'resolve' ? 'Resolving conflicts' : 'Running checks'
    if (queuedToMerge(item, deployBlock)) return 'Queued to merge'
    return 'Waiting on you'
  }
  // HZ-540: at a sub-step, the elapsed line names it.
  return currentSubstep(item)?.label ?? stepStateLabel(cur)
}
