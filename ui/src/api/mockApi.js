// Mock data layer for the Lifecycle Tracker.
//
// This module is the seam for the real backend: it exposes the same operations
// as the suggested API in ui/design-system/HANDOFF.md. To go live, replace the
// in-memory mutations with fetch calls and drive updates from a poll/websocket
// instead of the runAgents() timer simulation. Components only ever consume
// { subscribe, getItems } + the action functions, so nothing else changes.
//
//   GET  /items                                → getItems()
//   POST /items/:id/move (approve)             → approveGate(id), forwardToAccept(id)
//   POST /items/:id/move (return, retry)       → moveItem(id, { stepKey, note })
//   POST /items/:id/pause                      → setPaused(id, paused), releaseRuleBlock(id)
//   POST /items/:id/usage-wait/release         → releaseUsageWait(id)
//   GET  /main-health                          → getMainHealth()
//   POST /items/:id/main-hold/release          → releaseMainHoldItem(id)
//   POST /items/:id/feedback                   → sendFeedback(id, target, message)

import { STEPS, isClosed, firstStepIndex, stepIndexOf } from '../../../domain/js/lifecycle.js'
import { DEFAULT_PRIORITY } from '../../../domain/js/priorities.js'
import { PERSONAS, isPersona } from '../domain/personas'
import PRODUCTIVITY_FIXTURE from '../../../domain/fixtures/productivity.json'
import { PROVIDERS } from '../../../domain/js/providers.js'

// HZ-711: each seed item's `moves` as the server would send it at its seed
// step (server/src/moveItem.js movesView) — written out, never worked out
// here. A mock item that has moved since offers none: the mock has no move
// rules. Each target is listed with its action and label; `served` lays them
// out as the snapshot does.
const target = (action, stepKey, label, redo, { reapprovals = [], isDefault = false, stopsRunning = false } = {}) => ({ action, stepKey, label, redo, reapprovals, isDefault, stopsRunning })
function served({ gate = null, targets }) {
  return {
    targets: targets.map(({ stepKey, isDefault, redo, reapprovals, stopsRunning }) => ({ stepKey, isDefault, redo, reapprovals, stopsRunning })),
    actions: Object.fromEntries(targets.map((t) => [t.stepKey, t.action])),
    labels: Object.fromEntries([...targets.map((t) => [t.stepKey, t.label]), ...(gate ? [[gate.key, gate.label]] : [])]),
    approveKey: gate?.key ?? null,
    canAbandon: true,
    amendKey: null,
  }
}
// The first step's label by its key, so this file holds no copy of a step
// label (domain-one-declaration.test.mjs) — a display name, not a move rule.
const OUTCOME = STEPS[stepIndexOf('change.define-outcome')].label
const SEED_MOVES = {
  'BF-145': served({
    targets: [
      target('retry', 'change.define-success', 'Define how we measure success', 'Redoes “Define how we measure success”', { isDefault: true, stopsRunning: true }),
      target('return', 'change.define-outcome', OUTCOME, `Redoes “${OUTCOME}” and 1 later step`, { stopsRunning: true }),
    ],
  }),
  'BF-128': served({
    gate: { key: 'change.approve-prioritize', label: 'Approve & prioritize this work' },
    targets: [
      target('return', 'change.define-outcome', OUTCOME, `Redoes “${OUTCOME}” and 3 later steps`, { isDefault: true }),
      target('return', 'change.define-success', 'Define how we measure success', 'Redoes “Define how we measure success” and 2 later steps'),
      target('return', 'change.set-guardrails', 'Set guardrails', 'Redoes “Set guardrails” and 1 later step'),
    ],
  }),
  'BF-119': served({
    targets: [
      target('retry', 'change.arch-review', 'Architecture review', 'Redoes “Architecture review”', { isDefault: true, stopsRunning: true }),
      target('return', 'change.approve-design', 'Approve the high-level design', 'Redoes “Approve the high-level design” and 2 later steps', { reapprovals: ['change.approve-design'], stopsRunning: true }),
      target('return', 'change.draft-plan', 'Draft implementation plan', 'Redoes “Draft implementation plan” and 1 later step', { stopsRunning: true }),
    ],
  }),
  'BF-140': served({
    gate: { key: 'change.review-before-exec', label: 'Review before execution' },
    targets: [
      target('return', 'change.draft-plan', 'Draft implementation plan', 'Redoes “Draft implementation plan” and 4 later steps', { isDefault: true }),
      target('return', 'change.summarize-reviews', 'Summarize reviews & recommend', 'Redoes “Summarize reviews & recommend” and 1 later step'),
    ],
  }),
  'BF-097': served({
    gate: { key: 'change.accept-code', label: 'Accept the code' },
    targets: [
      target('return', 'change.review-before-exec', 'Review before execution', 'Redoes “Review before execution” and 3 later steps', { reapprovals: ['change.review-before-exec'] }),
      target('return', 'change.implement', 'Specialist agent implements', 'Redoes “Specialist agent implements” and 2 later steps', { isDefault: true }),
    ],
  }),
}

const SEED_ITEMS = [
  { id: 'BF-145', title: 'Risk-limit breach dashboard', priority: 'Low', cursor: 1, issue: 412, desc: 'Give risk managers a live view of limit utilization across every desk.', metric: 'Limit breaches acknowledged in < 2 min (from 14 min).', guardrails: 'Read-only — no position mutation. No PII in telemetry.' },
  { id: 'BF-128', title: 'Real-time P&L attribution service', priority: 'High', cursor: 3, issue: 398, desc: 'Attribute intraday P&L to factors, trades and fees in real time.', metric: 'Attribution available < 5s after fill; 99.9% coverage.', guardrails: 'No client identifiers in logs. Must reconcile to EOD books.', dependents: [{ id: 'BF-131', title: 'Margin-call alerting v2', abandoned: false }] },
  { id: 'BF-131', title: 'Margin-call alerting v2', priority: 'High', cursor: 5, issue: 401, desc: 'Replace batch margin alerts with streaming, tiered escalation.', metric: 'False-positive rate < 3%; median alert latency < 10s.', guardrails: 'Cannot auto-liquidate. Human in the loop for every call.', blocked: true, blockedBy: [{ id: 'BF-128', title: 'Real-time P&L attribution service', abandoned: false }], dependents: [{ id: 'BF-140', title: 'Backtesting data-lake migration', abandoned: false }] },
  { id: 'BF-119', title: 'Order-router latency fix', priority: 'Critical', cursor: 7, issue: 377, desc: 'Cut tail latency in the smart order router under burst load.', metric: 'p99 routing latency < 800µs at 5× peak volume.', guardrails: 'No change to fill-priority logic. Zero-downtime rollout.' },
  { id: 'BF-140', title: 'Backtesting data-lake migration', priority: 'Medium', cursor: 10, issue: 405, desc: 'Move backtest datasets onto the new lakehouse with full lineage.', metric: 'Backtest run cost −40%; lineage on every dataset.', guardrails: 'Dual-write during cutover. No silent schema drift.', blocked: true, blockedBy: [{ id: 'BF-131', title: 'Margin-call alerting v2', abandoned: false }] },
  { id: 'BF-102', title: 'FIX gateway refactor', priority: 'High', cursor: 12, issue: 366, desc: 'Modularize the FIX gateway and isolate venue adapters.', metric: 'New-venue onboarding < 2 days (from 3 weeks).', guardrails: 'Wire-compatible. Conformance suite stays green.' },
  { id: 'BF-097', title: 'Compliance audit export', priority: 'Medium', cursor: 13, issue: 352, desc: 'One-click immutable export of the full audit trail for regulators.', metric: 'Export any quarter in < 60s; tamper-evident hashes.', guardrails: 'Immutable store only. Every access is logged.' },
  { id: 'BF-090', title: 'Trader-console dark mode', priority: 'Low', cursor: 15, issue: 331, desc: 'Ship an accessible dark theme for the trader console.', metric: 'WCAG AA on all surfaces; opt-in persistence.', guardrails: 'No layout regressions in light mode.' },
]

export function artifactUrl() {
  return '#'
}

export function outputUrl() {
  return '#'
}

export function runLogViewUrl() {
  return '#'
}

export function jobLogUrl() {
  return '#'
}

export function mediaUrl() {
  return '#'
}

export function pageUrl() {
  return '#'
}

export function pageShotUrl() {
  return '#'
}

export function designPageUrl() {
  return '#'
}

export function designPageShotUrl() {
  return '#'
}

// HO-879: links come from the server, and the mock has none — like the
// other links here, a demo item's issue link goes nowhere.
export function issueUrl() {
  return '#'
}

export function issueLabel(item) {
  return `#${item.issue}`
}

// ---- store ----

// last_activity_at mirrors the server's store.js: every SEED_ITEMS row starts
// "just touched" so mock mode's stale filter (HZ-80) doesn't diverge from a
// fresh server-backed board.
let items = SEED_ITEMS.map((it) => ({
  blocked: false,
  blockedByAbandoned: false,
  blockedBy: [],
  dependents: [],
  // HZ-1048: mock mode has no GitHub PR, so no GitHub review.
  pr_review: null,
  ...it,
  currentStepKey: STEPS[it.cursor].key,
  moves: SEED_MOVES[it.id] ?? null,
  paused: false,
  events: [],
  last_activity_at: new Date().toISOString(),
}))
const listeners = new Set()
const timers = {}

function emit() {
  listeners.forEach((fn) => fn())
}

// Every mutation re-stamps last_activity_at — the mock mirror of the
// server's `touch` const in store.js, which every UPDATE statement includes.
// HZ-711: an item whose step changed drops its seed `moves`, and names the
// step it is at by key, as the server's snapshot does.
function update(id, fn) {
  const next = (it) => {
    const changed = fn(it)
    const moved = changed.cursor !== it.cursor ? { moves: null, currentStepKey: STEPS[changed.cursor]?.key ?? null } : {}
    return { ...changed, ...moved, last_activity_at: new Date().toISOString() }
  }
  items = items.map((it) => (it.id === id ? next(it) : it))
  emit()
}

function pushEvent(id, event) {
  update(id, (it) => ({ ...it, events: [event, ...it.events] }))
}

export function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getItems() {
  return items
}

// HZ-318's per-item step outputs stream. Mock items carry no recorded outputs.
export function subscribeStepOutputs(id, onOutputs) {
  const timer = setTimeout(() => onOutputs(items.find((it) => it.id === id)?.stepOutputs ?? {}), 0)
  return () => clearTimeout(timer)
}

// GitHub sync is a server feature; the mock reports "unavailable" so the UI
// hides the connect affordances.
export function getSync() {
  return null
}

// ---- auth (HZ-21) ----
// Mock mode (VITE_MOCK=1) skips the login screen entirely — a fixed demo
// user is "already logged in", same as before this ticket's TopBar showed a
// literal "AP".

const MOCK_USER = { id: 'mock-user', email: 'demo@example.com', name: 'Alex Porter', initials: 'AP', authMethod: 'password', isAdmin: true }

export async function getCurrentUser() {
  return MOCK_USER
}

export async function login() {
  return { ok: true, user: MOCK_USER }
}

export async function logout() {
  return { ok: true }
}

export function googleLoginUrl() {
  return '#'
}

export async function regenerateGatePin() {
  return { ok: true, pin: '000000' }
}

export async function setGatePin() {
  return { ok: true }
}

// HZ-773: the mock user is the owner, never a fresh sign-up.
export async function revealFirstGatePin() {
  const err = new Error('pin_already_shown')
  err.code = 'pin_already_shown'
  throw err
}

// HZ-704: mock mode has no server session to lock, and never asks for a PIN.
export async function lockPinSession() {
  return { ok: true }
}

export function getPinVerifiedUntil() {
  return null
}

export function setPinRequester() {}

// ---- personal API tokens (HZ-179) ----
// In-memory only; the mock raw token is a fixed-shape placeholder.

let mockApiTokens = []
let mockApiTokenSeq = 0

export async function listApiTokens() {
  return { tokens: mockApiTokens.map((t) => ({ ...t })) }
}

export async function createApiToken({ name, expiresInDays = 90 }) {
  const token = `hz_mock${String(Date.now()).padStart(40, '0')}`
  const createdAt = new Date().toISOString()
  const expiresAt = new Date(Date.now() + expiresInDays * 86_400_000).toISOString()
  mockApiTokenSeq += 1
  const entry = { id: `tok_mock_${mockApiTokenSeq}`, name, last4: token.slice(-4), createdAt, lastUsedAt: null, expiresAt }
  mockApiTokens = [entry, ...mockApiTokens]
  return { ...entry, token }
}

export async function revokeApiToken(id) {
  mockApiTokens = mockApiTokens.filter((t) => t.id !== id)
  return { ok: true }
}

export function getProjects() {
  return []
}

export function getActiveProjectId() {
  return null
}

// The mock board is local, so it is always loaded (HZ-661).
export function hasSnapshot() {
  return true
}

export function getFarm() {
  return { status: 'running' }
}

// No history in mock mode: cards show elapsed time only.
export function getDurationEstimates() {
  return null
}

// No self-deploys in mock mode (HZ-360).
export function getDeployBlock() {
  return null
}

// No filed items in mock mode (HZ-547).
export function getPlanProgress() {
  return []
}

export async function setProjectEnabled() {
  throw new Error('Projects are not available in mock mode')
}

export async function setProjectAutopilot() {
  throw new Error('Projects are not available in mock mode')
}

export async function setProjectDefinitionsEnabled() {
  throw new Error('Projects are not available in mock mode')
}

export async function setProjectVisualPagesEnabled() {
  throw new Error('Projects are not available in mock mode')
}

// Mirrors store.setProjectStepProvider's eligibility rule, read from
// domain/steps.json; projects themselves need the server.
export async function setProjectStepProvider(projectId, stepIndex) {
  if (STEPS[stepIndex]?.kind !== 'agent' || !STEPS[stepIndex].providerOverrideEligible) {
    throw new Error('provider_not_eligible')
  }
  throw new Error('Projects are not available in mock mode')
}

// HZ-1035: mirrors store.setProjectRunsOn's eligibility rule, like
// setProjectStepProvider above; projects themselves need the server.
export async function setProjectRunsOn(projectId, changes) {
  for (const { target } of changes) {
    if (target !== 'default' && (STEPS[target]?.kind !== 'agent' || !STEPS[target].providerOverrideEligible)) {
      throw new Error('provider_not_eligible')
    }
  }
  throw new Error('Projects are not available in mock mode')
}

export async function saveToken() {
  throw new Error('GitHub sync is not available in mock mode')
}

export async function createProject() {
  throw new Error('Projects are not available in mock mode')
}

export async function addRepoToProject() {
  throw new Error('Projects are not available in mock mode')
}

// HZ-703: a member's own repository and check commands need the server.
export async function connectTenantRepo() {
  throw new Error('Projects are not available in mock mode')
}

export async function getTenantChecks() {
  throw new Error('Projects are not available in mock mode')
}

export async function saveTenantChecks() {
  throw new Error('Projects are not available in mock mode')
}

// HZ-1126: a member's own project secrets need the server.
export async function listTenantSecrets() {
  throw new Error('Projects are not available in mock mode')
}

export async function setTenantSecret() {
  throw new Error('Projects are not available in mock mode')
}

export async function removeTenantSecret() {
  throw new Error('Projects are not available in mock mode')
}

export async function listProjects() {
  return { projects: [] }
}

export async function disconnectRepo() {
  throw new Error('Projects are not available in mock mode')
}

export async function setRepoBackend() {
  throw new Error('Projects are not available in mock mode')
}

export async function saveRepoChecks() {
  throw new Error('Projects are not available in mock mode')
}

export async function saveRepoMarks() {
  throw new Error('Projects are not available in mock mode')
}

export async function saveRepoTestEnvFile() {
  throw new Error('Projects are not available in mock mode')
}

export async function getRepoCheckDefaults() {
  return { available: false, defaults: { install: null, test: null, lint: null, e2e: null, screenshots: null } }
}

export async function getRepoWebhooks() {
  throw new Error('Projects are not available in mock mode')
}

export async function fixRepoWebhook() {
  throw new Error('Projects are not available in mock mode')
}

let localSeq = 0

// The default mirrors POST /api/items' (HZ-135) rather than restating it, so the
// offline mock cannot start answering differently from the real route.
export async function createItem({ title, outcome, metric, guardrails, priority = DEFAULT_PRIORITY, kind = 'change', ui = false }) {
  const id = `LOC-${++localSeq}`
  items = [
    {
      id,
      title,
      priority,
      kind,
      cursor: firstStepIndex(kind),
      issue: null,
      desc: outcome,
      metric,
      guardrails: guardrails || '',
      ui: !!ui,
      uiSource: ui ? 'intake' : null,
      uiReason: null,
      blocked: false,
      blockedByAbandoned: false,
      blockedBy: [],
      dependents: [],
      pr_review: null,
      paused: false,
      events: [{ who: 'You', text: 'created this work item', color: '#5E4380', initials: 'YOU' }],
      last_activity_at: new Date().toISOString(),
    },
    ...items,
  ]
  emit()
  runAgents(id)
  return { ok: true, id }
}

// ---- agent simulation (mock only — replaced by real agent progress later) ----

const AGENT_STEP_MS = 1150

function runAgents(id) {
  const it = items.find((x) => x.id === id)
  if (!it || isClosed(it) || it.paused) return
  if (STEPS[it.cursor].kind !== 'agent') return
  clearTimeout(timers[id])
  timers[id] = setTimeout(() => {
    const cur = items.find((x) => x.id === id)
    if (cur && !isClosed(cur) && !cur.paused && STEPS[cur.cursor].kind === 'agent') {
      update(id, (x) => ({ ...x, cursor: x.cursor + 1 }))
      runAgents(id)
    }
  }, AGENT_STEP_MS)
}

// ---- actions ----

// HZ-642: the Approve & file Autopilot choice is accepted like serverApi's;
// demo items carry no autopilot-off label, so it changes nothing here.
export async function approveGate(id, notes, options = {}) {
  const it = items.find((x) => x.id === id)
  if (!it || isClosed(it) || STEPS[it.cursor].kind !== 'gate') return { ok: false }
  // HO-853: mirrors the server's "Approve without design" — a blank reason is refused.
  const skipReason = typeof options?.designSkipReason === 'string' ? options.designSkipReason.trim() : null
  if (skipReason === '') return { ok: false, error: 'design_skip_reason_empty' }
  const label = STEPS[it.cursor].label.toLowerCase()
  update(id, (x) => ({
    ...x,
    cursor: x.cursor + 1,
    ...(skipReason && x.designSpec ? { designSpec: { ...x.designSpec, approved: true, skipReason, approvedBy: 'You' } } : {}),
  }))
  if (notes) {
    pushEvent(id, { who: 'You', text: `approved: ${label} — ${notes}`, color: '#5E4380', initials: '✓' })
  }
  if (skipReason) pushEvent(id, { who: 'You', text: `approved without a design: ${skipReason}`, color: '#5E4380', initials: '✓' })
  runAgents(id)
  const updated = items.find((x) => x.id === id)
  return { ok: true, closed: isClosed(updated) }
}

// HZ-711: mirrors serverApi.moveItem — a Return to or Retry the item's
// `moves` offers (HZ-920: or Move to…'s Close, a skip to the final gate),
// else the server's refusal. HZ-389: answers { ok, item, restart } and numbers
// the restarted attempt the way the server does: one more than the runs the
// step already had (here, one run per visit, since mock steps record none).
const mockAttempts = new Map() // `${id}:${stepKey}` -> the last attempt started
const restartsSent = new Map()

export async function moveItem(id, { stepKey, note = '' }) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  if (isClosed(it)) throw new Error('closed')
  const listed = (it.moves?.targets ?? []).some((t) => t.stepKey === stepKey)
  const action = listed && Object.hasOwn(it.moves.actions, stepKey) ? it.moves.actions[stepKey] : null
  if (!listed || (action !== 'return' && action !== 'retry' && action !== 'skip')) throw Object.assign(new Error('invalid_target'), { status: 400 })
  const label = it.moves.labels[stepKey]
  const to = stepKey.split('#')[0]
  clearTimeout(timers[id])
  update(id, (x) => ({ ...x, cursor: stepIndexOf(to), paused: false, moves: null }))
  const text =
    action === 'retry'
      ? `retried “${label}”`
      : action === 'skip'
        ? `moved this item to “${STEPS[stepIndexOf(to)].label}”`
        : `moved this item back to “${label}”`
  pushEvent(id, { who: 'You', text: `${text}${note ? ': ' + note : ''}`, color: '#DFA200', initials: 'YOU' })
  runAgents(id)
  const item = items.find((x) => x.id === id)
  if (STEPS[item.cursor].kind !== 'agent') return { ok: true, item }
  const key = `${id}:${to}`
  const restart = { stepKey: to, attempt: (mockAttempts.get(key) ?? 1) + 1 }
  mockAttempts.set(key, restart.attempt)
  restartsSent.set(id, restart)
  emit()
  return { ok: true, item, restart }
}

// Mirrors serverApi.getRestartSent.
export function getRestartSent(id) {
  return restartsSent.get(id) ?? null
}

// HZ-92: mock mode never sets pr_mergeable === false (no real GitHub PR to
// check), so the "resolve conflicts" button never renders here — this stub
// exists only for interface parity with serverApi.js.
export async function resolveConflicts(id) {
  const it = items.find((x) => x.id === id)
  if (!it) return { ok: false, error: 'not_found' }
  return { ok: true, resolved: true }
}

// HZ-185: mock mode's review never rejects (no `reviewRejected` item), so the
// "Forward to Accept the code" button never renders here — this stub exists
// only for interface parity with serverApi.js.
export async function forwardToAccept(id) {
  const it = items.find((x) => x.id === id)
  if (!it) return { ok: false, error: 'not_found' }
  return { error: 'review_not_rejected' }
}

// HO-851: mirrors serverApi.forceSubstep — refused without a reason or unless
// the design sub-step's latest round is a skip; then the item goes to the
// sub-step with a forced round, which the demo finishes at once.
export async function forceSubstep(id, substepId, reason) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  const why = typeof reason === 'string' ? reason.trim() : ''
  if (!why) throw Object.assign(new Error('reason_required'), { status: 400 })
  const sub = (it.substeps ?? []).find((s) => s.id === substepId)
  if (!sub) throw Object.assign(new Error('unknown_substep'), { status: 404 })
  if (!sub.skip) throw Object.assign(new Error('not_skipped'), { status: 409 })
  const rounds = [...(sub.rounds ?? [])]
  rounds.push({ round: rounds.length + 1, kind: 'forced', brief: why, whatChanged: 'Not stated', overrideReason: why, runId: null, createdBy: 'You', createdAt: new Date().toISOString() })
  update(id, (x) => ({ ...x, substeps: x.substeps.map((s) => (s.id === substepId ? { ...s, rounds, skip: null } : s)) }))
  pushEvent(id, { who: 'You', text: `Design it anyway: ${why}`, color: '#9C333E', initials: 'YOU' })
  return { ok: true, item: items.find((x) => x.id === id) }
}

// HO-844: mirrors serverApi.acceptWithExceptions — refused unless the item's
// own offer lists exactly these lines, each with a non-blank reason; then the
// item closes with them as its exceptions.
export async function acceptWithExceptions(id, exceptions, linesHash) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  const offer = it.acceptWithExceptions
  if (!offer || isClosed(it)) throw Object.assign(new Error('not_at_gate'), { status: 409 })
  if (linesHash !== offer.linesHash) throw Object.assign(new Error('open_lines_changed'), { status: 409 })
  const byId = new Map(exceptions.map((e) => [e.lineId, e.reason]))
  if (byId.size !== exceptions.length || exceptions.length !== offer.openLines.length || offer.openLines.some((l) => !byId.has(l.id))) {
    throw Object.assign(new Error('exceptions_mismatch'), { status: 400 })
  }
  if (exceptions.some((e) => typeof e.reason !== 'string' || !e.reason.trim())) throw Object.assign(new Error('reason_blank'), { status: 400 })
  const createdAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const recorded = offer.openLines.map((line, i) => ({
    id: i + 1,
    decisionId: 1,
    lineId: line.id,
    metricLine: line.text,
    reason: byId.get(line.id).trim(),
    decidedBy: 'You',
    createdAt,
  }))
  clearTimeout(timers[id])
  update(id, (x) => ({ ...x, cursor: x.cursor + 1, acceptWithExceptions: undefined, exceptions: recorded }))
  pushEvent(id, { who: 'You', text: `accepted with ${recorded.length} exception${recorded.length === 1 ? '' : 's'}`, color: '#5E4380', initials: '✓' })
  const item = items.find((x) => x.id === id)
  return { ok: true, closed: isClosed(item), item }
}

// Mirrors serverApi.setPaused: the explicit state, {ok, paused, item} back, and a
// rejection the button can show.
// HZ-544: the mock has no GitHub issue to label; it flips the item's copy.
export async function setAutopilotOff(id, off) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  update(id, (x) => ({ ...x, autopilotOff: off }))
  return { ok: true, autopilotOff: off, item: items.find((x) => x.id === id) }
}

// HZ-1045: the mock has no issue to label either; it flips the item's copy.
export async function setItemUi(id, ui, reason) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  update(id, (x) => ({ ...x, ui, uiSource: 'owner', uiReason: ui ? null : (reason ?? null) }))
  pushEvent(id, {
    who: 'You',
    text: ui ? 'marked this item as UI work' : `marked this item as not UI work: ${reason}`,
    color: '#5E4380',
    initials: 'YOU',
  })
  return { ok: true, ui, item: items.find((x) => x.id === id) }
}

export async function setPaused(id, paused) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  // HZ-346/HZ-580: Resume also clears a rule block, as the server does.
  update(id, (x) => ({ ...x, paused, ...(paused ? {} : { ruleBlock: null }) }))
  pushEvent(id, {
    who: 'You',
    text: paused ? 'paused agent work on this item' : 'resumed work',
    color: '#5E4380',
    initials: 'YOU',
  })
  if (paused) clearTimeout(timers[id])
  else runAgents(id)
  return { ok: true, paused, item: items.find((x) => x.id === id) }
}

// HZ-713: mirrors serverApi.releaseRuleBlock. The mock has no gate PIN, so
// releasing is the resume that clears the block.
export async function releaseRuleBlock(id) {
  return setPaused(id, false)
}

// HZ-713: mirrors serverApi.releaseUsageWait. The mock never limits a model;
// it clears the wait and runs the step again.
export async function releaseUsageWait(id) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  if (!it.usageWait) throw new Error('not_waiting')
  update(id, (x) => ({ ...x, usageWait: null }))
  pushEvent(id, { who: 'You', text: 'released the usage wait', color: '#5E4380', initials: 'YOU' })
  runAgents(id)
  return { ok: true, released: true, cursor: it.cursor, clearedModels: [], item: items.find((x) => x.id === id) }
}

// HZ-1074: mirrors serverApi.getMainHealth. The mock checks no main, so
// every repo is green, and nothing is ever held by a red main.
export async function getMainHealth() {
  return { repos: [] }
}

export async function releaseMainHoldItem(id) {
  throw new Error(items.some((x) => x.id === id) ? 'not_held_by_main' : 'not_found')
}

export async function releaseMainHoldRepo() {
  throw new Error('main_not_red')
}

// HZ-407: mock items run no Execute job, so there is never one to stop or
// resume — the same refusals the server gives then.
export async function stopJob(id) {
  throw new Error(items.some((x) => x.id === id) ? 'no_job' : 'not_found')
}

export async function resumeJob(id) {
  throw new Error(items.some((x) => x.id === id) ? 'nothing_to_resume' : 'not_found')
}

// HO-842: mirrors serverApi.recheckAndRun. Mock items never reach Execute's
// dispatch re-check, so there is never a refusal to re-run.
export async function recheckAndRun(id) {
  throw new Error(items.some((x) => x.id === id) ? 'nothing_to_resume' : 'not_found')
}

// HO-843: mirrors serverApi.patchRunPlan. Mock items have no approved run
// plan, so there is never one to patch — the refusal the server gives then.
export async function patchRunPlan(id) {
  throw new Error(items.some((x) => x.id === id) ? 'not_patchable' : 'not_found')
}

// Mirrors store.removeDependency: drop the edge on both sides, log it, and
// re-kick the item. Mock blockedBy already lists only open blockers, so the
// flags recompute from what remains.
export async function removeDependency(id, dependsOnId) {
  const it = items.find((x) => x.id === id)
  if (!it || !(it.blockedBy || []).some((b) => b.id === dependsOnId)) throw new Error('not_found')
  update(id, (x) => {
    const blockedBy = x.blockedBy.filter((b) => b.id !== dependsOnId)
    return { ...x, blockedBy, blocked: blockedBy.length > 0, blockedByAbandoned: blockedBy.some((b) => b.abandoned) }
  })
  update(dependsOnId, (x) => ({ ...x, dependents: (x.dependents || []).filter((d) => d.id !== id) }))
  pushEvent(id, { who: 'You', text: `removed the dependency on ${dependsOnId}`, color: '#5E4380', initials: 'YOU' })
  if (!items.find((x) => x.id === id).blocked) runAgents(id)
  return { ok: true }
}

// Mirrors store.addDependency: add the edge on both sides and log it. An
// open blocker holds the item; a closed one releases a rule block at once,
// as store.releaseRuleBlockIfSatisfied does.
export async function addDependency(id, dependsOnId) {
  const it = items.find((x) => x.id === id)
  const dep = items.find((x) => x.id === dependsOnId)
  if (!it || !dep) throw new Error('not_found')
  if (id === dependsOnId || (it.blockedBy || []).some((b) => b.id === dependsOnId)) throw new Error('conflict')
  if (isClosed(dep)) {
    update(id, (x) => ({ ...x, ruleBlock: null }))
  } else {
    const entry = { id: dep.id, title: dep.title, abandoned: !!dep.abandoned_at }
    update(id, (x) => ({ ...x, blockedBy: [...(x.blockedBy || []), entry], blocked: true }))
    update(dependsOnId, (x) => ({ ...x, dependents: [...(x.dependents || []), { id: it.id, title: it.title, abandoned: false }] }))
  }
  pushEvent(id, { who: 'You', text: `added a dependency on ${dependsOnId}`, color: '#5E4380', initials: 'YOU' })
  if (!items.find((x) => x.id === id).blocked) runAgents(id)
  return { ok: true }
}

export function setPersona(id, agent, persona) {
  if (!isPersona(agent, persona)) return
  update(id, (it) => ({ ...it, personas: { ...it.personas, [agent]: persona } }))
  pushEvent(id, {
    who: 'You',
    text: `set the ${agent} specialist persona to ${PERSONAS[agent][persona].label}`,
    color: '#5E4380',
    initials: 'YOU',
  })
}

// Mirrors store.setStepProvider: only a step domain/steps.json marks
// providerOverrideEligible takes a choice; 'default' clears it.
export async function setStepProvider(id, stepIndex, provider) {
  const it = items.find((x) => x.id === id)
  if (!it) throw new Error('not_found')
  if (STEPS[stepIndex]?.kind !== 'agent' || !STEPS[stepIndex].providerOverrideEligible) {
    throw new Error('provider_not_eligible')
  }
  const on = { default: 'the default provider', claude: 'Claude', muse: 'Muse' }
  if (!Object.hasOwn(on, provider)) throw new Error('bad_provider')
  update(id, (x) => {
    const providerChoices = { ...x.providerChoices }
    if (provider === 'default') delete providerChoices[stepIndex]
    else providerChoices[stepIndex] = provider
    return { ...x, providerChoices }
  })
  pushEvent(id, { who: 'You', text: `set ${STEPS[stepIndex].label} to run on ${on[provider]}`, color: '#5E4380', initials: 'YOU' })
  return { ok: true }
}

// ---- agent definitions (HZ-9) ----
// Demo mode shows the hierarchy read-only; edits need the server (each save
// is a git commit there).

const MOCK_DEFINITIONS = {
  global: [
    { kind: 'role', name: 'eng_implement', bytes: 1420 },
    { kind: 'role', name: 'qa', bytes: 980 },
    { kind: 'persona', name: 'eng_fullstack', bytes: 812 },
    { kind: 'persona', name: 'eng_python', bytes: 764 },
    { kind: 'persona', name: 'eng_ui', bytes: 790 },
    { kind: 'persona', name: 'eng_performance', bytes: 800 },
    { kind: 'persona', name: 'qa_api_contract', bytes: 1120 },
    { kind: 'persona', name: 'qa_e2e_journey', bytes: 1080 },
    { kind: 'persona', name: 'qa_data_integrity', bytes: 1060 },
    { kind: 'persona', name: 'architect_data_modelling', bytes: 1140 },
    { kind: 'persona', name: 'architect_distributed_systems', bytes: 1250 },
    { kind: 'persona', name: 'pm_roadmap', bytes: 1000 },
    { kind: 'persona', name: 'pm_feature_development', bytes: 1100 },
  ],
  projects: [{ kind: 'project', name: 'fintekkers', bytes: 1500 }],
  repos: [
    { kind: 'repo', name: 'FinTekkers__ui-service', bytes: 2100 },
    { kind: 'repo', name: 'FinTekkers__ledger-models', bytes: 1800 },
  ],
}

export async function listDefinitions() {
  return MOCK_DEFINITIONS
}

// ---- flaky tests (HZ-327, read-only) ----

export async function getCheckFlakes() {
  return { repos: [] }
}

// HZ-946: no stored test history in the demo.
export async function getTestHistory(repo) {
  return { repo, tests: [], commands: [] }
}

// ---- productivity (HZ-549, read-only) ----
// The same checked-in fixture the server serves until HZ-550.

export async function getProductivity({ range = '14d', project = 'all' } = {}) {
  return { ...structuredClone(PRODUCTIVITY_FIXTURE), range, project }
}

// HO-848: a fixed Verify report in the shape GET /api/admin/productivity/verify
// returns (domain/productivityVerify.schema.json), echoing since and n.
export async function getVerifyReport({ since, n = 50 }) {
  return {
    since,
    n,
    project: 'all',
    returned: 20,
    tasks: [{ id: 'HO-830', closedAt: '2026-11-02 09:14:00', verdict: 'work_failed', executeCause: 'prereq' }],
    totals: {
      verdicts: { pass: 14, work_failed: 4, done_proof_incomplete: 1, none: 1 },
      executeCauses: { prereq: 1, unforeseeable: 3 },
    },
    prereqShare: 0.25,
    firstPassYield: 0.7,
  }
}

// HZ-563: a fixed amber Farm health reading, the shape GET /api/admin/farm-health returns.
const catalogueModels = (name) => PROVIDERS.find((p) => p.name === name)?.models ?? []
const MOCK_CLAUDE = catalogueModels('claude')
const MOCK_MUSE = catalogueModels('muse')

export async function getFarmHealth() {
  const now = Date.now()
  const ago = (s) => new Date(now - s * 1000).toISOString()
  const slot = (busy, limit, waiting = 0) => ({ busy, limit, waiting })
  const service = (name, detail = null) => ({ name, unit: name, detail, state: 'active', up: true, installed: true })
  return {
    state: 'amber',
    reason: '1 step is waiting for a slot',
    collectedAt: ago(0),
    farm: { status: 'running', since: ago(3600) },
    // HZ-574: HZ-103 waits for a capacity slot while holding its agent slot, so
    // Running now (2) plus that waiter (1) is the 3 agents busy.
    capacity: { agents: slot(3, 4, 0), express: slot(0, 1), pm: slot(0, 1), checks: { ...slot(2, 2, 1), unthrottled24h: 0 } },
    waitingCount: 1,
    running: [
      { itemId: 'HZ-101', step: 'Specialist agent implements', slot: 'agent', startedAt: ago(372), holdsAgentSlot: false },
      { itemId: 'HZ-102', step: 'QA reviews the test plan', slot: 'agent', startedAt: ago(329), holdsAgentSlot: false },
    ],
    waiting: [
      {
        itemId: 'HZ-103',
        step: 'Specialist agent implements',
        slot: 'check',
        startedAt: ago(130),
        holdsAgentSlot: true,
        reason: 'waiting for a capacity slot to run checks',
      },
    ],
    checkHolders: [
      { slot: 0, itemId: 'HZ-101', runId: '901', caller: 'implement', label: 'test slot, line 2', startedAt: ago(250) },
      { slot: 1, itemId: 'HZ-102', runId: '902', caller: 'pre-merge', label: 'e2e slot', startedAt: ago(95) },
    ],
    // HZ-670: defunct processes by the parent pid holding them.
    zombies: {
      count: 3,
      parents: [
        { ppid: 1234, count: 2 },
        { ppid: 88, count: 1 },
      ],
      at: ago(600),
    },
    // HZ-1058: the project agent's reply counts over the last 7 days.
    agentReplies: {
      count: 2,
      lastAt: ago(5400),
      updatedAt: ago(300),
      windowDays: 7,
      turns: { web: 98, whatsapp: 43 },
      invalid: 2,
      failed: 0,
      events: [
        { at: ago(5400), project: 'Horizon', channel: 'web', why: 'reply_missing', retryWhy: null, outcome: 'retry_valid' },
        { at: ago(260000), project: 'Sample Shop', channel: 'whatsapp', why: 'empty', retryWhy: null, outcome: 'retry_valid' },
      ],
    },
    box: {
      load: [2.1, 1.8, 1.5],
      vcpus: 4,
      machine: null,
      memTotalBytes: 16e9,
      memAvailableBytes: 8e9,
      memAvailablePct: 50,
      diskTotalBytes: 145e9,
      diskAvailBytes: 57e9,
      diskUsedPct: 61,
      swapTotalBytes: 1e9,
      swapUsedPct: 3,
      uptimeS: 15 * 86400,
    },
    services: ['horizon-server', 'horizon-farm', 'nginx'].map((n) => service(n)),
    recent: [{ kind: 'deploy', target: 'horizon', tag: 'b220', at: ago(3600) }],
    // HZ-969: Studio chosen with no `meta`, so rounds draw Horizon pages.
    design: {
      status: 'ok',
      chosen: 'studio',
      tool: 'html',
      fallbackFrom: 'studio',
      reason: 'Meta Studio (`meta`) is not installed on this box',
      htmlReady: true,
      htmlReason: null,
      probe: { state: 'failed', checkedAt: ago(7200).slice(0, 19) + 'Z', label: "needs an org-visibility confirmation a headless run can't give", fresh: true },
      maxAgeS: 7 * 86400,
      // HZ-1046: every tool's availability, and the cached Studio check.
      tools: [
        { tool: 'claude', available: false, code: 'claude_probe_failed' },
        { tool: 'studio', available: false, code: 'studio_not_installed' },
        { tool: 'html', available: true, code: null },
      ],
      studio: { state: 'not_installed', checkedAt: null },
      projectsStatus: 'ok',
      projects: [
        {
          name: 'Horizon',
          file: 'farm/projects/horizon/steps.json',
          definitions: 'on',
          design: 'on',
          label: 'Design the screens',
          repos: ['FinTekkers/horizon'],
          labels: [],
          paths: [],
        },
        { name: 'UI Service', file: null, definitions: 'on', design: 'off', label: null, repos: [], labels: [], paths: [] },
      ],
      roundsStatus: 'ok',
      rounds: [
        { itemId: 'HZ-969', round: 1, kind: 'run', tool: 'html', fallbackFrom: 'studio', why: 'Design needed: adds a new section', at: ago(1800) },
        { itemId: 'US-327', round: 1, kind: 'skip', tool: null, fallbackFrom: null, why: 'No UI change', at: ago(5400) },
      ],
    },
    // HZ-1021: one row per feature registry entry; the same fallback as above.
    features: [
      {
        id: 'design_backend',
        name: 'Design rounds tool',
        process: 'farmd',
        state: 'off',
        reason: 'Meta Studio (`meta`) is not installed on this box',
        switch: 'FARM_DESIGN_BACKEND',
        home: '/etc/horizon/farm.env',
        offState: 'fallback',
        whenOff: 'Design rounds draw Horizon pages',
      },
    ],
    // HZ-1023: no default-provider notes with HORIZON_DEFAULT_PROVIDER unset.
    provider: { notes: [] },
    // HZ-1056: the agent kept on unchanged code through the last deploy.
    agent: {
      state: 'current',
      commit: '7f3d1b0c2e4a6b8d0f1e3c5a7b9d2f4e6a8c0b1d',
      startedCommit: 'a41c9e2d4f6b8a0c2e4d6f8b0a2c4e6d8f0b2a4c',
      deployedCommit: '7f3d1b0c2e4a6b8d0f1e3c5a7b9d2f4e6a8c0b1d',
      match: true,
      whatsapp: null,
      drainStartedAt: null,
      drainLimitS: 600,
    },
    // HZ-1046: Muse off on farmd only; chain skip unset on both. Model ids
    // come from the catalogue (they live in domain/ only).
    models: {
      status: 'ok',
      chainSkip: { server: false, farm: false },
      providers: [
        {
          name: 'claude',
          label: 'Claude',
          farm: { state: 'on', reason: null },
          server: { state: 'on', reason: null },
          models: [
            { id: MOCK_CLAUDE[0].id, label: MOCK_CLAUDE[0].label, selectable: true, default: true, limitedUntil: null, lastRanAt: ago(600) },
            { id: MOCK_CLAUDE[1].id, label: MOCK_CLAUDE[1].label, selectable: true, default: false, limitedUntil: ago(-3 * 3600), lastRanAt: ago(9000) },
          ],
        },
        {
          name: 'muse',
          label: 'Muse',
          farm: { state: 'off', reason: 'Muse is off: FARM_MUSE_BIN does not resolve to a runnable binary' },
          server: { state: 'on', reason: null },
          models: [{ id: MOCK_MUSE[0].id, label: MOCK_MUSE[0].label, selectable: true, default: false, limitedUntil: null, lastRanAt: null }],
        },
      ],
      dispatchChain: [
        { provider: 'claude', model: MOCK_CLAUDE[0].id, label: `Claude · ${MOCK_CLAUDE[0].label}`, state: 'ready', reason: null, until: null, usedNow: true },
        { provider: 'muse', model: MOCK_MUSE[0].id, label: `Muse · ${MOCK_MUSE[0].label}`, state: 'farm-off', reason: 'Muse is off: FARM_MUSE_BIN does not resolve to a runnable binary', until: null, usedNow: false },
        { provider: 'claude', model: MOCK_CLAUDE[1].id, label: `Claude · ${MOCK_CLAUDE[1].label}`, state: 'limited', reason: null, until: ago(-3 * 3600), usedNow: false },
      ],
      modelFallback: [
        { provider: 'claude', model: MOCK_CLAUDE[0].id, label: `Claude · ${MOCK_CLAUDE[0].label}`, state: 'ready' },
        { provider: 'claude', model: MOCK_CLAUDE[1].id, label: `Claude · ${MOCK_CLAUDE[1].label}`, state: 'ready' },
        { provider: 'muse', model: MOCK_MUSE[0].id, label: `Muse · ${MOCK_MUSE[0].label}`, state: 'farm-off' },
      ],
    },
  }
}

// ---- deploy targets (HZ-41, read-only) ----

export async function getDeployTargets() {
  return {
    targets: [
      {
        key: 'horizon',
        repo: 'FinTekkers/horizon',
        service: 'horizon-server',
        lastTag: 'refs/tags/v42',
        lastCommit: 'abc1234',
        lastResult: 'ok',
        lastAt: '2026-09-14T03:22:10Z',
      },
      {
        key: 'ui-service',
        repo: 'FinTekkers/ui-service',
        service: 'fintekkers-ui',
        lastTag: null,
        lastCommit: null,
        lastResult: 'never',
        lastAt: null,
      },
    ],
  }
}

// HZ-258: canned Dry run — five checks, one failing, so the panel shows both.
export async function dryRunDeployTarget(key) {
  return {
    key,
    ranAt: new Date().toISOString(),
    results: [
      { check: 'script', pass: true, reason: 'script found in infra/host and executable' },
      { check: 'repo dir', pass: true, reason: 'git work tree, origin is FinTekkers/horizon' },
      { check: 'service', pass: true, reason: 'horizon-server, horizon-farm active' },
      { check: 'sudo', pass: false, reason: 'sudo would prompt or is denied (exit 1)' },
      { check: 'health', pass: true, reason: 'health responded 200, ok: true' },
    ],
  }
}

// ---- deploy target overrides (HZ-259) — in-memory, so VITE_MOCK=1 works ----

const mockDeployTargetConfig = [
  {
    key: 'horizon',
    repo: 'FinTekkers/horizon',
    script: 'deploy-horizon.sh',
    service: 'horizon-server',
    repoDir: '/opt/horizon',
    stateKey: 'horizon',
    healthUrl: 'http://127.0.0.1:3001/api/health',
    healthCheckType: 'json-health',
    extraServices: ['horizon-farm'],
  },
  {
    key: 'ui-service',
    repo: 'FinTekkers/ui-service',
    script: 'deploy-ui-service.sh',
    service: 'fintekkers-ui',
    repoDir: '/opt/fintekkers/ui-service',
    stateKey: 'ui-service',
    healthUrl: 'https://www.fintekkers.org/',
    healthCheckType: 'ssr-asset-check',
  },
]

export async function getDeployTargetConfig() {
  return { targets: mockDeployTargetConfig.map((t) => ({ ...t })) }
}

export async function createDeployTarget(target) {
  mockDeployTargetConfig.push({ ...target })
  return { ok: true, target: { ...target } }
}

export async function updateDeployTarget(key, fields) {
  const index = mockDeployTargetConfig.findIndex((t) => t.key === key)
  if (index < 0) throw Object.assign(new Error('deploy_target_not_found'), { status: 404, code: 'deploy_target_not_found' })
  mockDeployTargetConfig[index] = { key, ...fields }
  return { ok: true, target: { ...mockDeployTargetConfig[index] } }
}

export async function deleteDeployTarget(key) {
  const index = mockDeployTargetConfig.findIndex((t) => t.key === key)
  if (index >= 0) mockDeployTargetConfig.splice(index, 1)
  return { ok: true }
}

export async function getDefinition(kind, name) {
  const content = `# ${name}\n\nDemo content — connect the Horizon server to view and edit the real ${kind} definition.`
  return { kind, name, content, path: `farm/…/${name}.md`, bytes: content.length }
}

export async function saveDefinition() {
  throw new Error('Definitions are read-only in mock mode — run the server to edit them')
}

export async function effectivePrompt() {
  return { prompt: '(the effective-prompt preview requires the server)' }
}

// HZ-246: rules versions live in the server's DB — read-only here too.
export async function listRuleTargets() {
  const target = (scope) => (def) => ({
    scope,
    key: def.name,
    label: scope === 'repo' ? def.name.replace('__', '/') : def.name,
    file: true,
    versions: 0,
  })
  return { projects: MOCK_DEFINITIONS.projects.map(target('project')), repos: MOCK_DEFINITIONS.repos.map(target('repo')) }
}

export async function listRuleVersions(scope, key) {
  const { content, path } = await getDefinition(scope, key)
  return { scope, key, default: { exists: true, path, content }, served_version: null, versions: [] }
}

export async function saveRule() {
  throw new Error('Rules are read-only in mock mode — run the server to edit them')
}

export async function restoreRule() {
  throw new Error('Rules are read-only in mock mode — run the server to edit them')
}

// HZ-449: the mock has no Plan drafts, so the items table stays hidden.
export async function getPlanDraft() {
  return null
}

export async function savePlanDraft() {
  throw new Error('Plan drafts are read-only in mock mode — run the server to edit them')
}

// HZ-988: mock mode records no Plan revisions.
export async function getPlanRevisions() {
  return []
}

export async function createPlanRevision() {
  throw new Error('Plan revisions are read-only in mock mode — run the server to record one')
}

// HZ-989/HZ-990: mock mode builds no change sets, so none is approved or applied.
export async function getPlanChangeSets() {
  return []
}

export async function getChangeSet() {
  throw new Error('not_found')
}

export async function approveChangeSet() {
  throw new Error('Change sets are read-only in mock mode — run the server to approve one')
}

export async function applyChangeSet() {
  throw new Error('Change sets are read-only in mock mode — run the server to apply one')
}

// HZ-993: mock mode has no project agent and files no Plan.
export async function createAgentPlan() {
  throw new Error('Plans are read-only in mock mode — run the server to create one')
}

export async function sendAgentMessage() {
  throw Object.assign(new Error('farm unavailable'), { status: 503 })
}

export async function getAgentTurn() {
  throw Object.assign(new Error('turn_not_found'), { status: 404 })
}

export async function startNewAgentConversation() {
  throw Object.assign(new Error('farm unavailable'), { status: 503 })
}

export async function getAgentHistory() {
  return { turns: [], resets: [] }
}

// HZ-1055: mock mode has no turn, so no proposal is ever clicked.
export async function setItemPriority() {
  throw new Error('Proposed actions are read-only in mock mode — run the server to act on one')
}

export async function sendItemFeedback() {
  throw new Error('Proposed actions are read-only in mock mode — run the server to act on one')
}

// HZ-509: mock mode has no published screenshots, so no panel shows.
export function pinSessionLikelyVerified() {
  return true
}

export async function getScreenshots() {
  return { commit: null, shots: [] }
}

// HZ-921: mock mode records no step runs, so no Effort & cost card shows.
export async function getItemStats() {
  return { visible: false, stats: null }
}

// HZ-983: the standalone UI has no attempt history to read.
export async function getItemAttempts() {
  return { attempts: [] }
}

export async function getScreenshotImage() {
  throw new Error('not_found')
}

export async function approveScreenshots() {
  throw new Error('not_found')
}

// HZ-730: the demo has no repos to file on, so File it only closes the ask,
// as Dismiss does; both drop it from the item's open asks.
function closeAsk(itemId, askId) {
  if (!items.some((x) => x.id === itemId)) throw new Error('not_found')
  update(itemId, (x) => ({ ...x, asks: (x.asks || []).filter((a) => a.id !== askId) }))
}

export async function fileAsk(itemId, askId) {
  closeAsk(itemId, askId)
  return { ok: true, itemId: null, alreadyFiled: false, dependencyAdded: false }
}

export async function dismissAsk(itemId, askId, reason) {
  if (!String(reason ?? '').trim()) throw Object.assign(new Error('reason_required'), { status: 400 })
  closeAsk(itemId, askId)
  return { ok: true }
}

// HZ-987: the demo's membership lives on the items themselves: the Plan's
// `spawned` row and the member's `spawnedBy`.
export async function linkPlanMember(planId, itemId) {
  const plan = items.find((x) => x.id === planId)
  const member = items.find((x) => x.id === itemId)
  if (!plan || !member) throw Object.assign(new Error('not_found'), { status: 404 })
  if (plan.kind !== 'plan') throw Object.assign(new Error('not_a_plan'), { status: 422 })
  if (planId === itemId) throw Object.assign(new Error('self_link'), { status: 422 })
  if (member.kind === 'plan') throw Object.assign(new Error('member_is_plan'), { status: 422 })
  if (member.spawnedBy && member.spawnedBy.id !== planId) throw Object.assign(new Error('has_parent'), { status: 409, parentId: member.spawnedBy.id })
  const row = { id: member.id, title: member.title, closed: false, abandoned: false, memberState: 'linked' }
  update(planId, (x) => ({ ...x, spawned: [...(x.spawned || []).filter((c) => c.id !== itemId), row] }))
  update(itemId, (x) => ({ ...x, spawnedBy: { id: plan.id, title: plan.title } }))
  return { ok: true, member: { planId, itemId, state: 'linked' } }
}

export async function unlinkPlanMember(planId, itemId) {
  const plan = items.find((x) => x.id === planId)
  if (!plan?.spawned?.some((c) => c.id === itemId)) throw Object.assign(new Error('not_member'), { status: 404 })
  update(planId, (x) => ({ ...x, spawned: x.spawned.map((c) => (c.id === itemId ? { ...c, memberState: 'unlinked' } : c)) }))
  update(itemId, (x) => ({ ...x, spawnedBy: null }))
  return { ok: true, member: { planId, itemId, state: 'unlinked' } }
}

// HZ-991: the demo holds no drafts, so there is nothing to file or hand off.
export async function fileHeldDrafts() {
  throw Object.assign(new Error('not_held'), { status: 400 })
}

export async function handOffHeld() {
  throw Object.assign(new Error('not_held'), { status: 400 })
}

export async function getParentCriteria(id) {
  const parentId = items.find((x) => x.id === id)?.spawnedBy?.id
  const parent = items.find((x) => x.id === parentId)
  return { parentCriteria: parent ? { id: parent.id, title: parent.title, metric: parent.metric ?? '', guardrails: parent.guardrails ?? '' } : null }
}

// HZ-802: the demo's hold lifts with the release.
export async function releaseAsk(itemId, askId, reason) {
  if (!String(reason ?? '').trim()) throw Object.assign(new Error('reason_required'), { status: 400 })
  if (!items.some((x) => x.id === itemId)) throw new Error('not_found')
  update(itemId, (x) => {
    const next = { ...x }
    if (next.startHold?.askId === askId) {
      delete next.startHold
      delete next.notDispatched
    }
    return next
  })
  return { ok: true }
}

// Soft delete (HZ-59) — mock mirror of store.abandonItem: stops dispatch by
// clearing the mock agent timer and setting abandoned_at. HZ-354:
// removeDependentLinks drops every edge where this item is the blocker, on
// both sides, with one event per dependent.
export function abandonItem(id, reason, { removeDependentLinks = false } = {}) {
  const it = items.find((x) => x.id === id)
  if (!it || isClosed(it) || it.abandoned_at) return
  clearTimeout(timers[id])
  const trimmed = (reason || '').trim()
  update(id, (x) => ({ ...x, abandoned_at: new Date().toISOString(), abandoned_reason: trimmed, abandoned_by: 'You' }))
  pushEvent(id, { who: 'You', text: `abandoned this item: ${trimmed}`, color: '#9C333E', initials: 'YOU' })
  if (!removeDependentLinks) return
  const dependentIds = (it.dependents || []).map((d) => d.id)
  update(id, (x) => ({ ...x, dependents: [] }))
  for (const depId of dependentIds) {
    if (!items.some((x) => x.id === depId)) continue
    update(depId, (x) => {
      const blockedBy = (x.blockedBy || []).filter((b) => b.id !== id)
      return { ...x, blockedBy, blocked: blockedBy.length > 0, blockedByAbandoned: blockedBy.some((b) => b.abandoned) }
    })
    pushEvent(depId, { who: 'You', text: `removed the dependency on ${id} (${it.title}): it was abandoned`, color: '#5E4380', initials: 'YOU' })
    const dep = items.find((x) => x.id === depId)
    if (!dep.blocked && !dep.abandoned_at) runAgents(depId)
  }
}

