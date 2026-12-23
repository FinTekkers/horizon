import { Fragment, useEffect, useRef, useState } from 'react'
import {
  STEPS,
  IMPLEMENT_STEP_INDEX,
  REVIEW_STEP_INDEX,
  ACCEPT_GATE_INDEX,
  VERIFY_REPORT_STEP_INDEX,
  EXECUTE_STEP_INDEX,
  TASK_REVIEW_CLOSE_GATE_INDEX,
  isClosed,
  isAbandoned,
  stepStatus,
  phaseStepIndexes,
  phasesFor,
  itemKindOf,
  isHumanOnlyGate,
  APPROVE_RUN_GATE_INDEX,
  PREFLIGHT_STEP_INDEX,
  RUN_PLAN_STEP_INDEX,
  stepKeyAt,
  APPROVE_FILE_GATE_INDEX,
  PLAN_DRAFT_STEP_INDEX,
  FILE_ITEMS_STEP_INDEX,
  REVIEW_CLOSE_GATE_INDEX,
  PLAN_INVENTORY_STEP_INDEX,
  laneOf,
} from '../../../domain/js/lifecycle.js'
import { AGENTS, stepAgentToken } from '../domain/agentTokens'
import { PHASE_ACCENT, PHASE_ACCENT_BG, priorityColor } from '../domain/lifecycle'
import { choiceLabel } from '../../../domain/js/providers.js'
import { PERSONAS, PERSONA_AGENT_ROLES, PRIMARY_PERSONA_AGENT, offeredPersonas, personaFor, personaId } from '../domain/personas'
import { itemStatus, isDependencyBlocked, ruleBlockSummary, queuedToMerge, queuedLabel } from '../domain/status'
import { pauseReason } from '../domain/pauseReason'
import { holdFor } from '../domain/hold'
import { gateActionOf } from '../domain/gateAction'
import { deployQueueLabel } from '../domain/deployQueue'
import { STEP_HINTS, moveDialogTargets, retryTarget, returnTargets, stepActionFor, substepReturnTarget } from '../domain/stepActions'
import { resolveEventColor } from '../domain/eventColors'
import { issueUrl, issueLabel, artifactUrl, outputUrl, pageUrl, pageShotUrl, designPageUrl, runLogViewUrl, subscribeStepOutputs, stopJob, resumeJob, recheckAndRun, patchRunPlan, setAutopilotOff } from '../api'
import visualPageRules from '../../../domain/visualPage.json'
import { buildLinkContext } from '../../../domain/js/codeRefs.js'
import { currentSubstep, skippedText, substepsAt } from '../../../domain/js/substeps.js'
import DesignAnywayButton from './DesignAnyway.jsx'
import DesignPanel, { ToolLine } from './DesignPanel'
import { designSubstepFor, latestRoundOf, roundNumberOf, roundsOf, safeCanvasUrl } from '../../../domain/js/designRounds.js'
import { metricLines } from '../../../domain/js/goldenCases.js'
import { parseStoredUtc, runTimeText } from '../../../domain/js/runTime.js'
import StatusPill, { AutopilotOffChip, autopilotOffShown, AUTOPILOT_OFF_GATE_NOTE } from './StatusPill'
import UiWorkToggle from './UiWorkToggle'
import { repoBackendOf } from './connectRepo'
import DependencyBadge, { fromPlanLabel, itemHref, openPlanClick, planHref } from './DependencyBadge'
import AsksPanel from './AsksPanel'
import BlockingAsksBanner from './BlockingAsksBanner'
import Markdown from './Markdown'
import GateActionStatus from './GateActionStatus'
import JobPanel from './JobPanel'
import CommandPatchDiff from './CommandPatchDiff'
import CommandChecksStatus from './CommandChecksStatus'
import DbChangesTable from './DbChangesTable'
import TaskMedia from './TaskMedia'
import PlanInventoryTables from './PlanInventoryTables'
import GoldenCasesTable from './GoldenCasesTable'
import ProjectBadge from './ProjectBadge'
import TaskBadge from './TaskBadge'
import PlanItemsTable from './PlanItemsTable'
import { filedChoiceLabel } from './ConfirmGateDialog'
import PlanMembers from './PlanMembers'
import ParentCriteria from './ParentCriteria'
import PlanRevisions from './PlanRevisions'
import FiledAutopilotSelect from './FiledAutopilotSelect'
import ScreenshotPanel from './ScreenshotPanel'
import StepActionMenu from './StepActionMenu'
import AcceptWithExceptionsButton, { ExceptionsList } from './AcceptWithExceptions'
import EffortCostCard from './EffortCostCard'
import CheckLine from './CheckLine'
import AttemptsTimeline from './AttemptsTimeline'
import { statsVisible } from '../../../domain/js/itemStats.js'
import { BackIcon, LinkIcon, PrIcon, CircleXIcon, CircleAlertIcon, PlanIcon } from './icons'

const STEP_GLYPHS = { done: '✓', active: '•', awaiting: '!', pending: '', blocked: '✕', skipped: '–' }

// HZ-429: a done Task Verify & report shows its stored verdict, not just that
// it ran: 'pass' keeps the tick, 'fail' a red circle-X, and a run with no
// stored verdict (before it was recorded) a neutral '?'. 'loading' until the
// outputs land, so a failed run never flashes a tick. null for every other
// step, which keeps its STEP_GLYPHS icon.
// HO-848: the outcome HO-841 stores — 'pass', 'work_failed' or
// 'done_proof_incomplete' — read from output.verifyOutcome. A run with no
// stored outcome (historic rows, the mock API) falls back to its pass/fail
// verdict, with 'fail' read as 'work_failed', as the server does. An outcome
// the UI does not know is 'unknown', the neutral '?'.
function verifyVerdictOf(index, status, output, settled) {
  if (index !== VERIFY_REPORT_STEP_INDEX || status !== 'done') return null
  if (!settled) return 'loading'
  const outcome = output?.verifyOutcome
  if (outcome != null) return outcome === 'pass' || Object.hasOwn(VERIFY_OUTCOME_VIEW, outcome) ? outcome : 'unknown'
  if (output?.verdict === 'fail') return 'work_failed'
  return output?.verdict === 'pass' ? 'pass' : 'unknown'
}
const VERIFY_FAILED_LABEL = 'Verify & report failed'
// HO-848: how each failing Verify outcome looks on the rail icon and the card.
// work_failed keeps HZ-429's red circle-X, label and test id unchanged.
const VERIFY_OUTCOME_VIEW = {
  work_failed: { iconClass: 'verdict-fail', label: VERIFY_FAILED_LABEL, Icon: CircleXIcon, testId: 'verify-verdict-fail' },
  done_proof_incomplete: {
    iconClass: 'verdict-proof',
    label: 'Done, proof incomplete',
    Icon: CircleAlertIcon,
    testId: 'verify-verdict-proof-incomplete',
  },
}
// HO-848: why Execute failed, shown beside a failing outcome. Only the known
// enums; any other value shows nothing.
const EXECUTE_CAUSES = new Set(['prereq', 'unforeseeable'])
function executeCauseOf(outcome, output) {
  if (!Object.hasOwn(VERIFY_OUTCOME_VIEW, outcome ?? '')) return null
  return EXECUTE_CAUSES.has(output?.executeCause) ? output.executeCause : null
}

// HZ-561: a step ahead of the cursor that already ran (the item moved back
// past it) shows its newest finished attempt instead of "Queued". `failed`
// when that attempt sent the item back: review by the item's reviewRejected
// (item-level, so only for the review step), any other step by its stored
// verdict. null when the step never ran, is running again, or its newest
// attempt recorded no artifact — then it reads "Queued" as before, on purpose.
// HZ-802: nor while something other than its own stop holds the item (a
// dependency, an ask, a stale plan, a wait) — an old failed verdict would read
// as if it had just failed again; the cursor step says why instead. Paused or
// stopped on a rule, the last outcome is still why, so it stays.
const KEEPS_RAN_AHEAD = new Set(['paused', 'rule_block'])
// HZ-815: the cards that show the Execute run's stored media.
const TASK_MEDIA_STEP_INDEXES = new Set([EXECUTE_STEP_INDEX, VERIFY_REPORT_STEP_INDEX, TASK_REVIEW_CLOSE_GATE_INDEX])

function ranAheadOf(item, index, status, output) {
  if (item.notDispatched && !KEEPS_RAN_AHEAD.has(item.notDispatched.kind)) return null
  if (status !== 'pending' || !output?.artifact || item.activeRun?.step_index === index) return null
  const failed = (index === REVIEW_STEP_INDEX && item.reviewRejected === true) || output.verdict === 'fail'
  return { attempt: output.attempt, failed }
}

// HZ-983: the newest implement attempt the item has: the last finished one,
// the one running, or — the cursor back on implement after it finished — the
// next one, queued. The attempts timeline shows from the second attempt on.
function implementAttemptHint(item, index, output) {
  const done = output?.attempt ?? 0
  const running = item.activeRun?.step_index === index ? item.activeRun.attempt : 0
  const next = item.cursor === index && done > 0 ? done + 1 : 0
  // The server's stored count, cancelled attempts included, so the timeline
  // never disappears once shown (owner, 4 Dec: LS-246 paused).
  const stored = item.implementAttempts ?? 0
  return Math.max(done, running, next, stored)
}

function elapsedMinutes(startedAt) {
  const t = parseStoredUtc(startedAt)
  if (t === null) return null
  return Math.max(0, Math.floor((Date.now() - t) / 60_000))
}

// HZ-803: when the result a card shows finished ("5 Nov 20:06 · 20 h ago"), in
// the viewer's timezone. `previous` marks an old result shown after the step
// was sent back or restarted. `timeZone` is for tests; omitted, the browser's.
function RunTimeNote({ stored, previous = false, timeZone }) {
  const text = runTimeText(stored, Date.now(), timeZone)
  if (!text) return null
  return (
    <div className="step-card__run-time" data-testid="run-time">
      {previous ? `previous attempt · ${text}` : text}
    </div>
  )
}

const STEP_META = {
  done: (isGate) => (isGate ? 'Approved by you' : 'Completed'),
  active: () => 'In progress…',
  awaiting: (isGate, gate) => (isGate && gate === 'optional' ? 'Optional gate · awaiting you' : 'Awaiting your approval'),
  pending: () => 'Queued',
  blocked: () => 'Changes requested',
  // HZ-435: a row the item's lane never runs.
  skipped: (isGate, gate, lane) => `Skipped — ${lane} lane`,
}

const STEP_META_COLOR = { awaiting: 'var(--warning-ink)', blocked: 'var(--danger-ink)', active: 'var(--primary-ink)' }

// HZ-384: the one line a human-only gate (a Task's Approve the run) adds under
// its meta — what is being approved, from the server's item.runPlan.
// HZ-491: plus the effective runner the server worked out (runPlan.runner),
// so a reload shows the same label the approver saw.
function runnerLabel(runPlan) {
  if (runPlan.runner === 'container') return 'Container'
  return runPlan.imagePinned ? 'Host — the plan asks for the host' : 'Host — no container image for this repo'
}

function runPlanSummary(runPlan) {
  if (!runPlan) return 'Run plan: not found'
  const commands = `${runPlan.commands} command${runPlan.commands === 1 ? '' : 's'}`
  return `Run plan: ${commands} · budget ${runPlan.budgetMinutes} min · ${runnerLabel(runPlan)}`
}

// HO-837: what the newest Preflight run says about the plan on the card
// (server/src/store.js preflightState). Approve the run is offered only while
// it says `passed`; the server refuses the PIN otherwise anyway.
const PREFLIGHT_NOT_READY = {
  missing: 'Preflight has not run for this plan yet — re-run it before approving.',
  stale: 'Preflight ran for an earlier plan or runner — re-run it before approving.',
}

// The two moves the card offers while Preflight blocks, by step key.
const PREFLIGHT_KEY = stepKeyAt(PREFLIGHT_STEP_INDEX)
const RUN_PLAN_KEY = stepKeyAt(RUN_PLAN_STEP_INDEX)

function preflightPassed(item) {
  return item.runPlan?.preflight?.status === 'passed'
}

function PreflightStatus({ preflight }) {
  if (!preflight) return null
  if (preflight.status === 'passed') {
    return (
      <div className="step-card__preflight" data-testid="preflight-passed" style={{ color: 'var(--success-ink, var(--muted))' }}>
        ✓ Preflight passed on {preflight.runner} as {preflight.runUser}
      </div>
    )
  }
  if (preflight.status === 'unmet') {
    return (
      <div className="step-card__preflight step-card__run-plan-warning" style={{ color: 'var(--danger-ink)' }}>
        <div>
          ✕ Preflight found {preflight.unmet.length} unmet prerequisite{preflight.unmet.length === 1 ? '' : 's'}
          {preflight.runner ? ` on ${preflight.runner}` : ''}
          {preflight.runUser ? ` as ${preflight.runUser}` : ''} — fix the host, then re-run Preflight:
        </div>
        <ul className="step-card__preflight-unmet">
          {preflight.unmet.map((u, i) => (
            <li key={`${u.kind}:${u.name}:${i}`} data-testid="preflight-unmet">
              {u.kind} <code>{u.name}</code> — {u.reason}
            </li>
          ))}
        </ul>
      </div>
    )
  }
  return (
    <div className="step-card__preflight step-card__run-plan-warning" data-testid="preflight-not-ready" style={{ color: 'var(--danger-ink)' }}>
      ⚠ {PREFLIGHT_NOT_READY[preflight.status] ?? PREFLIGHT_NOT_READY.missing}
    </div>
  )
}

// HO-839: the plan's rehearsal in the read-only sandbox (server/src/store.js
// rehearsalView), shown once Preflight passed. Approve the run is offered only
// when it ran clean for this plan; the server refuses every approver otherwise.
const TENANT_SAMPLES_ONLY = 'Tenant Task: proofs rehearsed on samples only. The dry run was not rehearsed.'

function rehearsalClean(item) {
  return item.runPlan?.rehearsal?.clean === true
}

function RehearsalStatus({ rehearsal }) {
  const samplesOnly = rehearsal?.scope === 'samples' && (
    <div className="step-card__preflight" data-testid="rehearsal-samples-only" style={{ color: 'var(--muted)' }}>
      {TENANT_SAMPLES_ONLY}
    </div>
  )
  if (!rehearsal) {
    return (
      <div className="step-card__preflight step-card__run-plan-warning" data-testid="rehearsal-missing" style={{ color: 'var(--danger-ink)' }}>
        ⚠ No rehearsal on record for this plan — Approve is hidden. Re-run Preflight, or send the plan back to Run plan.
      </div>
    )
  }
  if (rehearsal.clean) {
    return (
      <>
        <div className="step-card__preflight" data-testid="rehearsal-clean" style={{ color: 'var(--success-ink, var(--muted))' }}>
          ✓ Rehearsal ran clean{rehearsal.seconds != null ? ` in ${rehearsal.seconds}s` : ''} in the read-only sandbox
        </div>
        {samplesOnly}
      </>
    )
  }
  return (
    <>
      <div className="step-card__preflight step-card__run-plan-warning" style={{ color: 'var(--danger-ink)' }}>
        <div data-testid="rehearsal-failed">
          ✕ Rehearsal failed: <code>{rehearsal.reason}</code> — Approve is hidden. Send the plan back to Run plan, or abandon the task.
        </div>
        {rehearsal.failures?.length > 0 && (
          <ul className="step-card__preflight-unmet">
            {rehearsal.failures.map((f, i) => (
              <li key={`${f.what}:${f.reason}:${i}`} data-testid="rehearsal-finding">
                {f.what} — <code>{f.reason}</code>
                {f.exit != null ? ` (exit ${f.exit})` : ''}
              </li>
            ))}
          </ul>
        )}
      </div>
      {samplesOnly}
    </>
  )
}

// HZ-185: why a forward to Accept the code didn't go through, keyed by the
// route's error code. Anything else falls back to a generic line.
const FORWARD_ERRORS = {
  review_not_rejected: 'The latest review is no longer a rejection — nothing to forward.',
  // HZ-712: the move route's answers for the same two cases.
  not_at_gate: 'The latest review is no longer a rejection — nothing to forward.',
  stale_step: 'This item has moved on since — nothing to forward.',
  not_in_execute: 'This item is no longer in Execute.',
  forward_in_progress: 'A forward is already in progress.',
  branch_moved: 'The PR moved past the reviewed commit — implement restarted with the findings instead.',
  branch_unverified: 'Could not confirm the PR is still at the reviewed commit — implement restarted with the findings instead.',
}

// HZ-385: why a Pause/Resume request was refused (store.setPaused's codes).
const PAUSE_ERRORS = {
  not_found: 'This item is no longer on the board.',
  closed: 'This item is closed.',
  abandoned: 'This item was abandoned.',
  project_not_active: "This item's project is not active.",
  // HZ-713: a resume that would clear a rule block, and the usage release.
  human_gate_key_required: 'Releasing a rule block needs your gate PIN.',
  pin_needed: 'Releasing a rule block needs your gate PIN.',
  cross_site_refused: 'That request came from another site and was refused.',
  not_waiting: 'This item is no longer waiting on a usage limit.',
  gate_step: 'This item is at a gate — approve or send it back there.',
  paused: 'This item is paused — resume it first.',
  isolation_held: "This item's project refuses dispatch — fix its settings first.",
  // HZ-1074: Release this item on a red main's hold.
  not_held_by_main: 'main is no longer holding this item.',
  owner_required: 'Only the owner can release a red main’s hold.',
}

// HO-842: why Re-check and run was refused, keyed by the route's error code.
// prerequisites_unmet also lists each unmet check by kind and name.
const RECHECK_RUN_ERRORS = {
  prerequisites_unmet: 'The host still misses what the run plan needs — no command ran. Fix these, then re-check:',
  plan_changed: 'The run plan changed since it was approved — approve it again before re-running.',
  already_running: 'A run for this item is already queued or running.',
  not_task: 'Re-check and run is only for Task items.',
  nothing_to_resume: 'This item is not at Execute any more — reload to see where it is.',
  recheck_unavailable: 'The farm could not run the re-check, so no command ran — try again.',
  session_required: 'Re-check and run needs you signed in in the browser.',
  cross_site_refused: 'That request came from another site and was refused.',
  csrf_required: 'That request was refused — reload the page and try again.',
  not_found: 'This item is no longer on the board.',
}

function recheckRunRefusal(id, err) {
  const code = err?.message ?? ''
  return {
    id,
    message: Object.hasOwn(RECHECK_RUN_ERRORS, code) ? RECHECK_RUN_ERRORS[code] : 'That did not go through — try again.',
    unmet: code === 'prerequisites_unmet' && Array.isArray(err.unmet) ? err.unmet : [],
  }
}

// HZ-185: on an item the latest automated review just rejected, sends it to
// Accept the code with that verdict attached instead of another implement
// cycle. HZ-710: "Accept despite review findings" — the findings it accepts
// despite are listed above the button, so they are read before the PIN. The
// ref is the guard (two clicks in one tick both read the same stale state);
// `busy` only renders it. Disabled until the request settles, and while a
// gate action runs (HZ-216).
function ForwardToAcceptButton({ item, onForwardToAccept, disabled }) {
  const inFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const forward = () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(null)
    new Promise((resolve) => resolve(onForwardToAccept(item.id)))
      .catch(() => null)
      .then((result) => {
        inFlight.current = false
        setBusy(false)
        if (result?.ok !== true) setError(FORWARD_ERRORS[result?.error] || 'The forward did not go through — try again.')
      })
  }
  return (
    <div className="step-card__conflict">
      Automated review rejected this. Forward it to “{STEPS[ACCEPT_GATE_INDEX].label}” with the findings attached?
      {item.reviewFindings?.length > 0 && (
        <ul className="step-card__findings" aria-label="Outstanding review findings">
          {item.reviewFindings.map((f, i) => (
            <li key={i}>
              {f.file ? <code>{f.line != null ? `${f.file}:${f.line}` : f.file}</code> : null}
              {f.file ? ' — ' : ''}
              {f.detail}
            </li>
          ))}
        </ul>
      )}
      <button className="btn-gate-reject" disabled={busy || disabled} aria-busy={busy || undefined} onClick={forward}>
        {busy ? 'Forwarding…' : 'Accept despite review findings'}
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  )
}

const isPlanItem = (item) => itemKindOf(item) === 'plan'

// HZ-546: Markdown's link context for this item at one step run's recorded
// shas. With none (`sourceShas` null) item ids still link and code references
// stay plain. A Plan gets no default repo unless one is named (an Inventory
// row's own repo). knownItemIds is what the board holds, which can differ from
// the server pages' set (every stored id).
function itemLinkContext(item, projects, knownItemIds, sourceShas = null, defaultRepo = null) {
  const project = (projects || []).find((p) => p.id === item.project_id)
  return buildLinkContext({
    projectRepos: project?.repos ?? [],
    itemRepo: item.repo,
    isPlan: isPlanItem(item),
    defaultRepo,
    sourceShas,
    knownIds: knownItemIds,
    itemHref,
  })
}

// HZ-185: on the Accept gate, the failing review a forward carried (the review
// cap's or a human's) — that run's findings, not whatever review is newest.
function ForwardedReview({ forwarded, linkContext }) {
  return (
    <div className="step-card__forwarded">
      <div className="step-card__forwarded-title">
        Forwarded by {forwarded.by || 'Horizon'} with the failing review (run #{forwarded.runId}) attached
      </div>
      {forwarded.artifact ? (
        <Markdown className="step-card__forwarded-body" text={forwarded.artifact} linkContext={linkContext} />
      ) : (
        <div>The review recorded no findings text.</div>
      )}
    </div>
  )
}

// HZ-357: which provider runs one agent step of this item. Eligibility is
// domain/steps.json's providerOverrideEligible, never a list kept here. The
// choice is saved per item and step and read at the step's next dispatch, so
// a step that is running (or queued on the farm) shows its provider read-only.
const PROVIDER_OPTIONS = [
  { value: 'default', label: 'Default (Claude)' },
  { value: 'claude', label: 'Claude' },
  { value: 'muse', label: 'Muse' },
]
const PROVIDER_LABELS = { claude: 'Claude', muse: 'Muse' }

const PROVIDER_ERRORS = {
  provider_not_eligible: 'This step always runs on Claude.',
  closed: 'This item is closed.',
  abandoned: 'This item was abandoned.',
  project_not_active: "This item's project is disabled.",
}

// HZ-369: the two workspace steps whose read-only/edit limits come from the
// farm's tool allowlist, which Muse ignores (docs/providers/muse-code.md).
const ALLOWLIST_NOTE_STEPS = new Set([IMPLEMENT_STEP_INDEX, REVIEW_STEP_INDEX])

function StepProviderPicker({ item, index, status, output, onSetStepProvider }) {
  const saved = item.providerChoices?.[index] ?? 'default'
  // HZ-370: the project's default for this step, used when the item has none.
  // HZ-1035: else the project-wide default, named as such.
  const stepOverride = item.projectProviderDefaults?.[index]
  const projectDefault = stepOverride ?? item.projectRunsOnDefault
  const projectDefaultLabel = choiceLabel(projectDefault)
  // The value being saved, shown until the item's stream carries it back (or
  // the save fails), so the select doesn't flick back to the old value.
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    if (pending === saved) setPending(null)
  }, [pending, saved])

  if (STEPS[index].kind !== 'agent' || status === 'skipped') return null
  if (!STEPS[index].providerOverrideEligible) return <div className="step-card__provider">Claude only</div>
  if (status === 'done') {
    const ran = PROVIDER_LABELS[output?.provider] ?? output?.provider
    if (!ran) return null
    // HZ-422: a run on a fallback model names that model and what it fell back from.
    if (!output.fallbackNote) return <div className="step-card__provider">Ran on {ran}</div>
    return (
      <div className="step-card__provider">
        <div>
          Ran on {ran}
          {output.model ? ` (${output.model})` : ''}
        </div>
        <div className="step-card__fallback">{output.fallbackNote}</div>
      </div>
    )
  }
  if (item.activeRun?.step_index === index) {
    return <div className="step-card__provider">Runs on {PROVIDER_LABELS[saved] ?? projectDefaultLabel ?? 'Claude'}</div>
  }
  if (isAbandoned(item) || !onSetStepProvider) return null

  const value = pending ?? saved
  const id = `provider-${index}-${item.id}`
  const choose = (provider) => {
    setPending(provider)
    setError(null)
    new Promise((resolve) => resolve(onSetStepProvider(item.id, index, provider))).catch((err) => {
      setPending(null)
      setError(PROVIDER_ERRORS[err?.message] || 'The choice was not saved — try again.')
    })
  }
  return (
    <div className="step-card__provider">
      <label className="step-card__provider-label" htmlFor={id}>
        Runs on
      </label>
      <select
        id={id}
        className={`step-card__provider-select${value !== 'default' ? ' step-card__provider-select--override' : ''}`}
        value={value}
        onChange={(e) => choose(e.target.value)}
      >
        {PROVIDER_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.value === 'default' && projectDefaultLabel
              ? `Default (${projectDefaultLabel}, ${stepOverride ? 'project' : 'project default'})`
              : o.label}
          </option>
        ))}
      </select>
      {ALLOWLIST_NOTE_STEPS.has(index) && (
        <span className="step-card__provider-note">Muse ignores the farm's tool allowlist.</span>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  )
}

// HZ-389: "Sent: attempt N starting" on the step a return or retry from this
// tab restarted. N is the server's answer (restart.attempt), never derived
// here. Shown while the item is still on that step and not paused, until a run
// for it reaches another attempt or has been going a minute — so the normal
// path, where the answer already carries the run, shows it too. HZ-711: the
// step is named by its key.
function restartSentLabel(item, index, restartSent) {
  const key = STEPS[index].key
  if (!restartSent || restartSent.stepKey !== key || item.currentStepKey !== key || item.paused) return null
  const run = item.activeRun
  if (run && run.step_index !== index) return null
  if (run && (run.attempt !== restartSent.attempt || elapsedMinutes(run.started_at) >= 1)) return null
  return `Sent: attempt ${restartSent.attempt} starting`
}

// HO-862: the stable link to the item's web page (served sandboxed, opened in
// a new tab with no opener or referrer) and the latest round's screenshot at
// each viewport. A later round keeps the same link.
const PAGE_VIEWPORTS = visualPageRules.viewports.map((v) => v.name)

function VisualPageLink({ itemId, visualPage }) {
  const latest = visualPage.rounds.at(-1)
  return (
    <div className="step-card__visual-page" data-testid="visual-page">
      <a className="step-card__artifact-link" href={pageUrl(itemId)} target="_blank" rel="noopener noreferrer">
        View web page ↗
      </a>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6, alignItems: 'flex-start' }}>
        {PAGE_VIEWPORTS.filter((name) => latest.shots?.[name]).map((name) => (
          <img
            key={name}
            src={pageShotUrl(itemId, latest.shots[name])}
            alt={`Web page round ${latest.round}, ${name} screenshot`}
            loading="lazy"
            style={{ width: name === 'phone' ? 80 : 200, maxWidth: '100%', height: 'auto', border: '1px solid var(--border, #d0d7de)', borderRadius: 4 }}
          />
        ))}
      </div>
    </div>
  )
}

function Step({ item, stepOutputs, outputsSettled, index, deployBlock, viewerName, restartSent, linkContextFor, selected, onStepClick, onApprove, onApproveWithComments, onMove, onResolveConflicts, resolving, gateBusy, onForwardToAccept, onAcceptWithExceptions, onRequestDesignChanges, onApproveWithoutDesign, onSetPersona, onSetStepProvider, filedAutopilot, onSetFiledAutopilot, filedChoice = null, onSetFiledChoice = null, runTimeZone }) {
  const st = STEPS[index]
  const status = stepStatus(item, index)
  const isGate = st.kind === 'gate'
  // Dispatched but still sitting in the farm's queue, not yet claimed by an
  // agent (HZ-54) — distinct from "In progress…", which now means the farm
  // itself reports the step as running.
  const queued = status === 'active' && item.activeRun?.step_index === index && item.activeRun?.state === 'queued'
  // The intake gate doubles as the human confirmation of the PM-proposed
  // specialist persona: approving with the select's value confirms it.
  const showsPersonaPicker = status === 'awaiting' && st.label === 'Approve & prioritize this work'
  const agent = stepAgentToken(st)
  const agentLabel = isGate ? (st.gate === 'optional' ? 'Human gate · optional' : 'Human gate') : agent.label
  const gateAction = index === ACCEPT_GATE_INDEX ? gateActionOf(item) : null
  const output = stepOutputs?.[index]
  // HZ-360: a Horizon deploy holds this gate's merge — say why and who
  // approved, and offer no Approve, Send back or Resolve conflicts until it ends.
  const mergeQueued = status === 'awaiting' && index === item.cursor ? queuedToMerge(item, deployBlock, viewerName) : null
  // HZ-384: passes only with the gate PIN, whatever the project's Autopilot.
  const humanOnly = status === 'awaiting' && isHumanOnlyGate(index)
  const sentLabel = restartSentLabel(item, index, restartSent)
  const verdict = verifyVerdictOf(index, status, output, outputsSettled)
  const outcomeView = Object.hasOwn(VERIFY_OUTCOME_VIEW, verdict ?? '') ? VERIFY_OUTCOME_VIEW[verdict] : null
  const executeCause = executeCauseOf(verdict, output)
  const verdictIcon = outcomeView ? outcomeView.iconClass : { unknown: 'verdict-unknown', loading: 'verdict-loading' }[verdict]
  const ranAhead = ranAheadOf(item, index, status, output)
  const attemptsHint = index === IMPLEMENT_STEP_INDEX ? implementAttemptHint(item, index, output) : 0
  // HZ-541: the first gate shows the item's golden cases; while they wait for
  // approval, the table's one button is the gate's Approve.
  const goldenCases = item.goldenCases && index === item.goldenCases.gateIndex ? item.goldenCases : null
  const goldenPending = !!goldenCases && !goldenCases.approved && status === 'awaiting'
  // HO-853: the first gate of an item with a design (HO-852's item.designSpec)
  // shows its design panel beside the golden cases. While the gate waits with
  // no canvas to approve and no verdict skip, plain Approve is hidden — the
  // server would refuse it — and the panel's two actions are the way on.
  const designSpec = item.designSpec && index === item.designSpec.gateIndex && status !== 'pending' ? item.designSpec : null
  const designPending = !!designSpec && !designSpec.approved && status === 'awaiting'
  const designMissing = designPending && designSpec.pendingRunId == null && !designSpec.verdictSkipReason
  // A design the step 1 verdict skipped is overridden by HO-851's "Design it
  // anyway" on its row, which needs a reason — not by Request changes.
  const designTarget = designPending && !designSpec.verdictSkipReason ? substepReturnTarget(item, designSpec.substepId) : null
  // HO-862: the item's web page belongs to the item, not a step — its link
  // and the latest round's screenshots show on that round's step card only.
  const visualPage = !isGate && item.visualPage?.rounds?.length && item.visualPage.rounds.at(-1).stepIndex === index ? item.visualPage : null
  // HZ-711: what a click on this step offers, from the item's snapshot. An
  // Approve the page would not offer now (a gate action runs, or a deploy
  // holds the merge) only selects it.
  const offered = stepActionFor(item, st.key)
  // HZ-814: what the Execute run changed in its database, shown on Execute
  // and Verify & report and linked from Review & close.
  const dbChanges = status !== 'pending' ? stepOutputs?.[EXECUTE_STEP_INDEX]?.job?.dbChanges : null
  // HZ-815: the videos and images the Execute run stored, played inline on
  // Execute, Verify & report and Review & close.
  const media = status !== 'pending' && TASK_MEDIA_STEP_INDEXES.has(index) ? stepOutputs?.[EXECUTE_STEP_INDEX]?.job?.media : null
  // HO-837: Approve the run waits for a passing Preflight for this plan.
  const preflightBlocks = index === APPROVE_RUN_GATE_INDEX && !!item.runPlan && !preflightPassed(item)
  // HZ-991: Approve & file with drafts held — the button names the count,
  // and a chosen draft that needs a held one keeps it disabled.
  const fileChoice = index === APPROVE_FILE_GATE_INDEX && filedChoice ? filedChoice : null
  const choiceBlocks = !!fileChoice?.blocked
  // HO-839: once it passed, Approve is hidden — not just disabled — until the
  // plan rehearsed clean. Send back and Abandon stay.
  const rehearsalBlocks = index === APPROVE_RUN_GATE_INDEX && !!item.runPlan && preflightPassed(item) && !rehearsalClean(item)
  // HO-845: a patched command's Approve card is hidden — not just disabled —
  // until its contract audit, preflight and rehearsal all passed.
  const commandChecksBlock = index === APPROVE_RUN_GATE_INDEX && !!item.runPlan?.commandPatch && item.runPlan.patchedCommand?.approvable !== true
  const stepAction = offered === 'approve' && (gateBusy || mergeQueued) ? null : offered
  const retryHere = retryTarget(item)?.step === st.key
  const canReturn = moveDialogTargets(item).length > 0

  return (
    <div className={`step${selected ? ' step--selected' : ''}`}>
      <div className="step__rail">
        <div
          className={`step__icon step__icon--${status}${queued ? ' step__icon--queued' : ''}${verdictIcon ? ` step__icon--${verdictIcon}` : ''}${ranAhead ? ` step__icon--ran-ahead${ranAhead.failed ? ' step__icon--verdict-fail' : ''}` : ''}`}
          data-testid={outcomeView?.testId}
          title={verdict === 'unknown' ? 'No verdict recorded for this run' : undefined}
        >
          {queued ? '⋯' : outcomeView ? (
            <outcomeView.Icon size={18} label={outcomeView.label} />
          ) : verdict === 'unknown' ? (
            '?'
          ) : verdict === 'loading' ? (
            ''
          ) : ranAhead ? (
            '↺'
          ) : (
            STEP_GLYPHS[status]
          )}
        </div>
        <div className={`step__line${status === 'done' ? ' step__line--done' : ''}`} />
      </div>
      <div className="step__body">
        <div
          className={`step-card${['awaiting', 'active', 'blocked'].includes(status) ? ` step-card--${status}` : ''}${queued ? ' step-card--queued' : ''}${ranAhead ? ` step-card--ran-ahead${ranAhead.failed ? ' step-card--ran-ahead-failed' : ''}` : ''}`}
          style={status === 'skipped' ? { opacity: 0.6 } : undefined}
          data-testid={status === 'skipped' ? 'step-skipped' : undefined}
        >
          <div className="step-card__head">
            <button
              type="button"
              id={`step-${item.id}-${st.key}`}
              className={`step-card__label step-card__select${stepAction ? ' step-card__select--action' : ''}`}
              aria-current={selected ? 'true' : undefined}
              onClick={() => onStepClick(st.key, stepAction, st.label)}
            >
              {st.label}
              {stepAction && ' '}
              {stepAction && <span className="step-card__hint">{STEP_HINTS[stepAction]}</span>}
            </button>
            <span className="step-card__agent" style={{ color: agent.color }}>
              <span className="step-card__agent-dot" style={{ background: agent.color }} />
              {agentLabel}
            </span>
          </div>
          {/* HZ-54's queued state kept, but using main's theme token rather
              than the hardcoded hex it originally shipped — dark mode (HZ-25)
              moved every colour in this file behind a CSS variable. */}
          <div
            className="step-card__meta"
            style={{ color: queued ? 'var(--muted)' : ranAhead?.failed ? 'var(--danger-ink)' : STEP_META_COLOR[status] || 'var(--muted)' }}
          >
            {queued
              ? queuedLabel(item.activeRun)
              : mergeQueued
                ? 'Queued to merge'
                : ranAhead
                  ? `${ranAhead.failed ? 'Failed, sent back' : 'Completed earlier'} · attempt ${ranAhead.attempt}`
                  : STEP_META[status](isGate, st.gate, laneOf(item))}
            {status === 'awaiting' && isGate && autopilotOffShown(item) && ` · ${AUTOPILOT_OFF_GATE_NOTE}`}
            {status === 'active' && item.activeRun?.step_index === index && (
              <span>
                {' · '}
                {elapsedMinutes(item.activeRun.started_at) < 1
                  ? 'just started'
                  : `${elapsedMinutes(item.activeRun.started_at)} min`}
                {item.activeRun.attempt > 1 && ` · attempt ${item.activeRun.attempt}`}
                {queued && item.activeRun.reason && ` · ${item.activeRun.reason}`}
              </span>
            )}
            {sentLabel && <span> · {sentLabel}</span>}
            {index === item.cursor && deployQueueLabel(item) && (
              <span className="step-card__deploy-queue"> · {deployQueueLabel(item)}</span>
            )}
            {status === 'done' && output?.attempt > 1 && !output?.artifact && (
              <span className="step-card__attempt"> · attempt {output.attempt}</span>
            )}
            {/* Not while the outputs are loading: a step that just finished
                would read "no output recorded" for a moment. */}
            {status === 'done' && !isGate && outputsSettled && !output && (
              <span> · no output recorded (step predates this item's run or was skipped)</span>
            )}
          </div>
          {status === 'done' && !isGate && output && <RunTimeNote stored={output.endedAt} timeZone={runTimeZone} />}
          {ranAhead && <RunTimeNote stored={output.endedAt} previous timeZone={runTimeZone} />}
          {/* HZ-802: an agent step with nothing running says why (server/src/store.js notDispatchedOf). */}
          {index === item.cursor && item.notDispatched && (
            <div className="step-card__not-dispatched" data-testid="not-dispatched" style={{ color: 'var(--warning-ink)' }}>
              Not dispatched: {item.notDispatched.message}
            </div>
          )}
          {outcomeView && (
            <div className={`step-card__outcome step-card__outcome--${outcomeView.iconClass}`} data-testid="verify-outcome">
              <span className="step-card__outcome-label">{outcomeView.label}</span>
              {executeCause && (
                <span className="step-card__cause" data-testid="verify-execute-cause" title="Why Execute failed">
                  {executeCause}
                </span>
              )}
            </div>
          )}
          {outcomeView && output?.verdictSummary && (
            <div className="step-card__verdict" data-testid="verify-verdict-summary">
              {output.verdictSummary}
            </div>
          )}
          {/* HZ-946: each check command's pass or fail, and "no per-test results". */}
          {index === IMPLEMENT_STEP_INDEX && output?.checks?.length > 0 && <CheckLine checks={output.checks} />}
          {/* HZ-983: every attempt's trigger, result, review and trajectory, from the second attempt on. */}
          {attemptsHint >= 2 && (
            <AttemptsTimeline
              itemId={item.id}
              attemptHint={attemptsHint}
              refreshKey={`${item.cursor}:${item.activeRun?.id ?? ''}:${item.activeRun?.state ?? ''}:${output?.attempt ?? ''}`}
              timeZone={runTimeZone}
            />
          )}
          {humanOnly && (
            <div className="step-card__human-only">
              <div style={{ color: 'var(--warning-ink)', fontWeight: 600 }}>Always a human · even on Autopilot</div>
              {/* HZ-446: only Approve the run approves a run plan. */}
              {/* HO-843: a one-command patch shows only that command's diff. */}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan?.commandPatch && <CommandPatchDiff patch={item.runPlan.commandPatch} />}
              {/* HO-845: and that command's three checks, in order. */}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan?.commandPatch && <CommandChecksStatus checks={item.runPlan.patchedCommand} />}
              {index === APPROVE_RUN_GATE_INDEX && !item.runPlan?.commandPatch && (
                <div className="step-card__run-plan" style={{ color: 'var(--muted)' }}>
                  {runPlanSummary(item.runPlan)}
                </div>
              )}
              {/* HZ-491: an explicit container plan in a repo with no image, before approval. */}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan?.runnerWarning && (
                <div className="step-card__run-plan-warning" data-testid="run-plan-runner-warning" style={{ color: 'var(--danger-ink)' }}>
                  ⚠ {item.runPlan.runnerWarning} — Execute will refuse this container plan
                </div>
              )}
              {/* HZ-770: metric lines the plan's proof leaves uncovered. A warning only: Approve stays enabled. */}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan?.uncoveredLines?.length > 0 && (
                <div className="step-card__run-plan-warning" data-testid="run-plan-uncovered-lines" style={{ color: 'var(--danger-ink)' }}>
                  ⚠ metric {item.runPlan.uncoveredLines.length === 1 ? 'line' : 'lines'} {item.runPlan.uncoveredLines.join(', ')}{' '}
                  {item.runPlan.uncoveredLines.length === 1 ? 'has' : 'have'} no proof
                </div>
              )}
              {/* HO-837: the plan's prerequisites on the real runner. */}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan && <PreflightStatus preflight={item.runPlan.preflight} />}
              {index === APPROVE_RUN_GATE_INDEX && item.runPlan && preflightPassed(item) && <RehearsalStatus rehearsal={item.runPlan.rehearsal} />}
            </div>
          )}
          {designSpec ? (
            <div className="step-card__gate-review">
              {goldenCases && (
                <GoldenCasesTable
                  goldenCases={goldenCases}
                  busy={gateBusy}
                  onApproveAll={goldenPending && !mergeQueued && !designMissing ? () => onApprove(item.id, st.label) : null}
                />
              )}
              <DesignPanel
                item={item}
                spec={designSpec}
                sub={designSubstepFor(item)}
                busy={gateBusy}
                onRequestChanges={designTarget && !mergeQueued && onRequestDesignChanges ? () => onRequestDesignChanges(item.id, designTarget.key) : null}
                onApproveWithoutDesign={
                  designPending && !designSpec.verdictSkipReason && !mergeQueued && onApproveWithoutDesign ? () => onApproveWithoutDesign(item.id, st.label) : null
                }
              />
            </div>
          ) : (
            goldenCases && (
              <GoldenCasesTable
                goldenCases={goldenCases}
                busy={gateBusy}
                onApproveAll={goldenPending && !mergeQueued ? () => onApprove(item.id, st.label) : null}
              />
            )
          )}
          {/* HZ-462: a Plan's Inventory as tables; the artifact link stays below. */}
          {status === 'done' && index === PLAN_INVENTORY_STEP_INDEX && output?.artifact && (
            <PlanInventoryTables artifact={output.artifact} linkContextFor={(defaultRepo) => linkContextFor(output.sourceShas ?? null, defaultRepo)} />
          )}
          {status === 'done' && !isGate && output?.output && (
            <a
              className="step-card__output-link"
              href={outputUrl(item.id, index)}
              target="_blank"
              rel="noopener noreferrer"
            >
              See agent output ↗
            </a>
          )}
          {status === 'done' && !isGate && output?.artifact && (
            <a
              className="step-card__artifact-link"
              href={artifactUrl(item.id, index)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {output.attemptCount > 1
                ? `attempt ${output.attempt} of ${output.attemptCount} ↗`
                : 'View full artifact ↗'}
            </a>
          )}
          {visualPage && <VisualPageLink itemId={item.id} visualPage={visualPage} />}
          {ranAhead && (
            <a
              className="step-card__artifact-link"
              data-testid="ran-ahead-artifact"
              href={artifactUrl(item.id, index, ranAhead.attempt)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {`View attempt ${ranAhead.attempt} ↗`}
            </a>
          )}
          {/* HZ-407: a Task's Execute job, live from the item's own stream. */}
          {/* HO-845: back at Run plan, the patched command's failed check. */}
          {index === RUN_PLAN_STEP_INDEX && item.runPlan?.patchedCommand?.failedStage && <CommandChecksStatus checks={item.runPlan.patchedCommand} />}
          {st.runsIn === 'job' && output?.job && <JobPanel item={item} job={output.job} onStop={stopJob} onResume={resumeJob} onPatch={patchRunPlan} />}
          {index === EXECUTE_STEP_INDEX && dbChanges && <DbChangesTable dbChanges={dbChanges} id="db-changes" />}
          {index === VERIFY_REPORT_STEP_INDEX && dbChanges && <DbChangesTable dbChanges={dbChanges} />}
          {media?.length > 0 && <TaskMedia itemId={item.id} media={media} />}
          {index === TASK_REVIEW_CLOSE_GATE_INDEX && dbChanges && (
            <a className="step-card__artifact-link" href="#db-changes">
              Database changes ↓
            </a>
          )}
          <StepProviderPicker
            item={item}
            index={index}
            status={status}
            output={output}
            onSetStepProvider={onSetStepProvider}
          />
          {/* One control per persona agent (HZ-125): personas are agent-scoped,
              so the human confirms the Eng specialization the PM proposed and
              can set the QA, Architect and PM ones in the same place. */}
          {showsPersonaPicker &&
            Object.keys(PERSONAS).map((agent) => (
              <div className="step-card__persona" key={agent}>
                <label className="step-card__persona-label" htmlFor={`persona-${agent}-${item.id}`}>
                  {AGENTS[PERSONA_AGENT_ROLES[agent]].label} persona
                </label>
                <select
                  id={`persona-${agent}-${item.id}`}
                  className="step-card__persona-select"
                  value={personaId(item, agent)}
                  onChange={(e) => onSetPersona(item.id, agent, e.target.value)}
                >
                  {offeredPersonas(item, agent).map(([id, p]) => (
                    <option key={id} value={id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          {/* HZ-449: the Plan's one items table — editable at the gate, then
              read-only with what each draft was filed as. HZ-991: at the gate
              each row is ticked to file now or unticked to hold. */}
          {index === APPROVE_FILE_GATE_INDEX && item.cursor > PLAN_DRAFT_STEP_INDEX && (
            <PlanItemsTable
              item={item}
              choosing={status === 'awaiting'}
              choice={filedChoice}
              onChoice={onSetFiledChoice ? (choice) => onSetFiledChoice(item.id, choice) : undefined}
            />
          )}
          {/* HZ-642: one Autopilot choice for every item the Plan files. */}
          {index === APPROVE_FILE_GATE_INDEX && status === 'awaiting' && (
            <FiledAutopilotSelect item={item} value={filedAutopilot} onChange={onSetFiledAutopilot} />
          )}
          {/* HZ-449: the Close card links every item File items filed. */}
          {index === REVIEW_CLOSE_GATE_INDEX && status !== 'pending' && (
            <Markdown
              className="md-body--tile"
              text={stepOutputs?.[FILE_ITEMS_STEP_INDEX]?.output}
              linkContext={linkContextFor(stepOutputs?.[FILE_ITEMS_STEP_INDEX]?.sourceShas ?? null)}
            />
          )}
          {/* HO-844: what the Task was accepted with — kept once closed. */}
          {index === TASK_REVIEW_CLOSE_GATE_INDEX && item.exceptions?.length > 0 && <ExceptionsList exceptions={item.exceptions} />}
          {status === 'awaiting' && index === ACCEPT_GATE_INDEX && item.forwardedReview && (
            <ForwardedReview forwarded={item.forwardedReview} linkContext={linkContextFor(null)} />
          )}
          {index === IMPLEMENT_STEP_INDEX && item.reviewRejected && onForwardToAccept && !isAbandoned(item) && (
            <ForwardToAcceptButton item={item} onForwardToAccept={onForwardToAccept} disabled={gateBusy} />
          )}
          {mergeQueued && (
            <div className="step-card__queued">
              <div>Queued to merge: {mergeQueued.text}</div>
              {mergeQueued.approvedBy && <div className="step-card__queued-by">{mergeQueued.approvedBy}</div>}
            </div>
          )}
          {gateAction && (status === 'awaiting' || gateAction.state === 'merged') && (
            <GateActionStatus
              action={gateAction}
              pr={item.pr}
              onRetry={status === 'awaiting' && !mergeQueued ? () => onApprove(item.id, st.label) : undefined}
              retryDisabled={gateBusy}
            />
          )}
          {status === 'awaiting' && st.label === 'Accept the code' && item.pr != null && item.pr_mergeable === false && (
            <div className="step-card__conflict">
              PR #{item.pr} has merge conflicts with main — approving would fail.
              {/* HZ-188: disabled while a run is in progress (here or in any tab —
                  `resolving` comes from the server's conflictRun), so it can't be
                  started twice; View progress reopens the dialog. HZ-360: not
                  offered while a Horizon deploy holds the gate — the server
                  refuses a new resolve run then; View progress stays. */}
              {!mergeQueued && (
                <button
                  className="btn-gate-reject"
                  disabled={resolving || gateBusy}
                  aria-busy={resolving || undefined}
                  onClick={() => onResolveConflicts(item.id, item.pr)}
                >
                  {resolving ? 'Resolving conflicts…' : 'Resolve conflicts…'}
                </button>
              )}
              {resolving && (
                <button className="btn-gate-feedback" onClick={() => onResolveConflicts(item.id, item.pr)}>
                  View progress
                </button>
              )}
            </div>
          )}
          {/* HZ-509: the latest publish's changed, new and removed shots, each
              approvable — informational; the gate's own Approve is unchanged. */}
          {status === 'awaiting' && st.label === 'Accept the code' && item.repo && <ScreenshotPanel item={item} />}
          {/* HZ-1048: a reviewer asked for changes on GitHub. It disables
              nothing — only Autopilot waits on it. */}
          {status === 'awaiting' && st.label === 'Accept the code' && item.pr != null && item.pr_review?.state === 'changes_requested' && (
            <div className="step-card__conflict step-card__conflict--review">
              <CircleAlertIcon size={14} />@{item.pr_review.by} requested changes on GitHub.
            </div>
          )}
          {status === 'awaiting' && (
            <div className="step-card__actions">
              {item.pr != null && st.label === 'Accept the code' && (
                <a className="btn-pr-review" href={item.pr_url} target="_blank" rel="noopener noreferrer">
                  <PrIcon size={13} />
                  Review PR #{item.pr} ↗
                </a>
              )}
              {/* HZ-216: disabled while a gate action runs, whoever started it.
                  The server's 409 stays the real protection. */}
              {!mergeQueued && (
                <>
                  {!goldenPending && !designMissing && !rehearsalBlocks && !commandChecksBlock && (
                    <button
                      className="btn-gate-approve"
                      disabled={gateBusy || preflightBlocks || choiceBlocks}
                      aria-busy={gateBusy || undefined}
                      onClick={() => onApprove(item.id, st.label)}
                    >
                      {(fileChoice && filedChoiceLabel(filedChoice)) || (humanOnly ? st.label : 'Approve')}
                    </button>
                  )}
                  {!designMissing && !rehearsalBlocks && !commandChecksBlock && (
                    <button
                      className="btn-gate-feedback"
                      disabled={gateBusy || preflightBlocks || choiceBlocks}
                      aria-busy={gateBusy || undefined}
                      onClick={() => onApproveWithComments(item.id, st.label)}
                    >
                      Approve with comments
                    </button>
                  )}
                  {/* HO-837: after a host fix, Preflight runs again; or the plan goes back.
                      HO-839: the same two moves while the rehearsal blocks. */}
                  {(preflightBlocks || rehearsalBlocks) && returnTargets(item).some((t) => t.key === PREFLIGHT_KEY) && (
                    <button
                      className="btn-gate-reject"
                      disabled={gateBusy}
                      aria-busy={gateBusy || undefined}
                      onClick={() => onMove(item.id, 'return', PREFLIGHT_KEY)}
                    >
                      Re-run preflight
                    </button>
                  )}
                  {(preflightBlocks || rehearsalBlocks) && returnTargets(item).some((t) => t.key === RUN_PLAN_KEY) && (
                    <button
                      className="btn-gate-reject"
                      disabled={gateBusy}
                      aria-busy={gateBusy || undefined}
                      onClick={() => onMove(item.id, 'return', RUN_PLAN_KEY)}
                    >
                      Send back to Run plan
                    </button>
                  )}
                  {/* HO-844: only while the server offers it — a Task at
                      Review & close whose Verify found missing proof. */}
                  {index === TASK_REVIEW_CLOSE_GATE_INDEX && item.acceptWithExceptions && onAcceptWithExceptions && (
                    <AcceptWithExceptionsButton item={item} onSubmit={onAcceptWithExceptions} disabled={gateBusy} />
                  )}
                  {canReturn && (
                    <button
                      className="btn-gate-reject"
                      disabled={gateBusy}
                      aria-busy={gateBusy || undefined}
                      onClick={() => onMove(item.id, 'return', null)}
                    >
                      Move to…
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          {status === 'active' && item.activeRun?.step_index === index && item.activeRun.id != null && (
            <a
              className="step-card__output-link"
              href={runLogViewUrl(item.activeRun.id)}
              target="_blank"
              rel="noopener noreferrer"
            >
              See agent output ↗
            </a>
          )}
          {status === 'active' && retryHere && (
            <div className="step-card__actions">
              <button className="btn-step-reject" onClick={() => onMove(item.id, 'retry', st.key)}>
                Retry
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// HZ-540: a sub-step's state, from its newest run and the item's
// substep_cursor: 'active' while its run runs, 'current' while the item is at
// it, 'done' once a run finished, else 'pending'. HO-851: 'skipped' while a
// design sub-step's latest round is the skip its verdict decided.
function substepStatus(item, sub) {
  if (sub.run?.status === 'active') return 'active'
  if (currentSubstep(item)?.id === sub.id) return 'current'
  if (skippedText(sub)) return 'skipped'
  if (sub.run?.status === 'done') return 'done'
  return 'pending'
}

function substepMeta(item, sub, status) {
  const run = sub.run
  if (status === 'active') {
    const mins = elapsedMinutes(run.startedAt)
    if (mins == null) return 'In progress…'
    return `In progress… · ${mins < 1 ? 'just started' : `${mins} min`}`
  }
  if (status === 'current') return 'Current sub-step'
  if (status === 'skipped') return skippedText(sub)
  if (status === 'done') {
    const start = Date.parse(run.startedAt)
    const end = Date.parse(run.endedAt)
    const mins = Number.isNaN(start) || Number.isNaN(end) ? null : Math.max(0, Math.floor((end - start) / 60_000))
    return mins == null ? 'Completed' : `Completed · ${mins < 1 ? 'under a minute' : `${mins} min`}`
  }
  return item.cursor > sub.anchor ? 'Not run' : 'Queued'
}

// HZ-540: one sub-step, indented under its global step — from the item's
// snapshot (item.substeps), never from the project's current definitions.
function SubstepRow({ item, sub, onForceSubstep = null, gateBusy = false }) {
  const status = substepStatus(item, sub)
  const run = sub.run
  // HO-851: "Design it anyway" — only on a skipped design row, at a gate after it.
  // HO-853: and only while the served moves list the sub-step as a send-back
  // target (the force route refuses it otherwise); a payload with no moves
  // block at all keeps HO-851's rule.
  const forceListed = item.moves == null || substepReturnTarget(item, sub.id) != null
  const canForce = status === 'skipped' && onForceSubstep && STEPS[item.cursor]?.kind === 'gate' && item.cursor > sub.anchor && forceListed
  // HO-853: a design row names its round — the one in flight, else the latest
  // — links the latest round's canvas once done, and shows the brief of the
  // round in flight. Any other sub-step has no rounds and draws as before.
  const roundNo = roundNumberOf(sub)
  const latestCanvas = status === 'done' && roundsOf(sub).length > 0 ? safeCanvasUrl(latestRoundOf(sub)?.canvasUrl) : null
  // HZ-938: a Horizon page round links the item's design page instead, and
  // the row names the tool that drew the latest round.
  const latestPage = status === 'done' && latestRoundOf(sub)?.designPageUrl ? designPageUrl(item.id) : null
  const pendingBrief = (status === 'current' || status === 'active') && typeof sub.pendingRound?.brief === 'string' ? sub.pendingRound.brief : null
  return (
    <div className="step step--sub" data-testid="substep-row" data-substep={sub.id}>
      <div className="step__rail">
        <div className={`step__icon step__icon--${status === 'current' ? 'active' : status}`}>
          {STEP_GLYPHS[status === 'current' ? 'active' : status]}
        </div>
        <div className={`step__line${status === 'done' ? ' step__line--done' : ''}`} />
      </div>
      <div className="step__body">
        <div
          className={`step-card step-card--sub${status === 'active' || status === 'current' ? ' step-card--active' : ''}`}
          aria-current={status === 'current' ? 'step' : undefined}
        >
          <div className="step-card__head">
            <div className="step-card__label">{sub.label}</div>
            {roundNo != null && (
              <span className="step-card__round" data-testid="substep-round">
                Round {roundNo}
              </span>
            )}
            {(sub.personaBadge || sub.persona) && (
              <span className="step-card__agent" style={sub.personaBadge ? { color: sub.personaBadge.color } : undefined}>
                <span className="step-card__agent-dot" style={{ background: sub.personaBadge?.color ?? 'var(--muted)' }} />
                {sub.personaBadge?.label ?? sub.persona}
              </span>
            )}
          </div>
          <div className="step-card__meta" style={{ color: STEP_META_COLOR[status === 'current' ? 'active' : status] || 'var(--muted)' }}>
            {substepMeta(item, sub, status)}
            {run?.attempt > 1 && ` · attempt ${run.attempt}`}
          </div>
          {pendingBrief != null && (
            <div className="step-card__brief" data-testid="substep-brief">
              Brief: {pendingBrief || '—'}
            </div>
          )}
          {run?.id != null && status !== 'pending' && (
            <a className="step-card__output-link" href={runLogViewUrl(run.id)} target="_blank" rel="noopener noreferrer">
              View log ↗
            </a>
          )}
          {status === 'done' && run.hasArtifact && (
            <a
              className="step-card__artifact-link"
              href={artifactUrl(item.id, sub.anchor, undefined, sub.id)}
              target="_blank"
              rel="noopener noreferrer"
            >
              View full artifact ↗
            </a>
          )}
          {latestCanvas && (
            <a className="step-card__artifact-link step-card__canvas-link" href={latestCanvas} target="_blank" rel="noopener noreferrer">
              Open round {latestRoundOf(sub).round} canvas ↗
            </a>
          )}
          {latestPage && (
            <a className="step-card__artifact-link step-card__canvas-link" href={latestPage} target="_blank" rel="noopener noreferrer">
              Open the design page ↗
            </a>
          )}
          {status === 'done' && <ToolLine round={latestRoundOf(sub)} testId="substep-tool" compact />}
          {canForce && (
            <div className="step-card__actions">
              <DesignAnywayButton itemId={item.id} sub={sub} onSubmit={onForceSubstep} disabled={gateBusy} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// HZ-94: explains a paused item beyond the generic "Paused" flag — reads the
// classified failure reason back out of the pause event the orchestrator
// already writes (server/src/orchestrator.js's failFarmRun), never inventing
// one of its own. HZ-713: the runFailed hold's body; a manual pause gets the
// plain paused hold instead.
function RunFailedDetail({ item }) {
  const [showFullError, setShowFullError] = useState(false)
  const reason = pauseReason(item)
  if (!reason || reason.category === 'manual') return null

  const attemptsText =
    reason.attemptsUsed > 0
      ? `Auto-retried ${reason.attemptsUsed} time${reason.attemptsUsed === 1 ? '' : 's'}${reason.exhausted ? ' — retry budget exhausted' : ''}`
      : 'Not auto-retried'

  return (
    <>
      <div className="pause-banner__detail">
        {reason.detail && <span>{reason.detail} </span>}
        {reason.cause ? (
          // pre-line: a check failure's first line is its headline (HZ-366).
          <span className="pause-banner__cause">{reason.cause}</span>
        ) : (
          'No failure details were recorded for this pause — check the activity feed below.'
        )}
      </div>
      {/* HZ-373: the whole failure message behind the headline, as React
          text only. */}
      {reason.fullError && (
        <>
          <button type="button" className="pause-banner__toggle" aria-expanded={showFullError} onClick={() => setShowFullError(!showFullError)}>
            {showFullError ? 'Hide details' : 'Show details'}
          </button>
          {showFullError && <pre className="pause-banner__full-error">{reason.fullError}</pre>}
        </>
      )}
      <div className="pause-banner__meta">{attemptsText} · Resume to retry</div>
    </>
  )
}

// HZ-713: the one continue action of a hold, marked data-hold-action.
function HoldAction({ hold, onClick, busy, extra = {} }) {
  return (
    <button
      type="button"
      className="btn-resume"
      data-hold-action={hold.action.key}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={onClick}
      {...extra}
    >
      {hold.action.label}
    </button>
  )
}

// HZ-713: one banner per held item — why it stopped (domain/hold.js) and the
// one action that continues it. A rule block keeps its own banner below.
function HoldBanner({ item, hold, onContinue, busy, refusal = null }) {
  return (
    <div className="pause-banner" role="status" data-hold-banner={hold.reason} {...(hold.reason === 'isolation' ? { 'data-testid': 'isolation-hold' } : {})}>
      <div className="pause-banner__title">{hold.title}</div>
      {hold.reason === 'runFailed' ? (
        <RunFailedDetail item={item} />
      ) : (
        hold.detail && <div className="pause-banner__detail">{hold.detail}</div>
      )}
      <div className="pause-banner__actions">
        <HoldAction hold={hold} onClick={onContinue} busy={busy} />
      </div>
      {/* HO-842: a refused Re-check and run — names only, as React text. */}
      {refusal && (
        <div className="pause-banner__detail" role="alert" data-testid="recheck-run-refusal">
          {refusal.message}
          {refusal.unmet.length > 0 && (
            <ul className="step-card__preflight-unmet">
              {refusal.unmet.map((u, i) => (
                <li key={`${u.kind}:${u.name}:${i}`} data-testid="recheck-run-unmet">
                  {u.kind} {u.name}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

// HZ-365: why a rule-blocked item stopped, what would unblock it, and HZ-346's
// ways to clear it. `rule` and `needs` are the agent's own text, shown as
// React text only — never Markdown, never HTML — with their line breaks kept.
// The board card's "See what to do" link lands here as #rule-block; the
// banner mounts only once the item has loaded, so it scrolls itself in then.
//
// HZ-580: once a dependency is added after the block (the server's
// `waitingOn`), that leads and the agent's needs move behind the toggle. Each
// action named in RULE_BLOCK_ACTIONS has its button here, marked
// data-rule-block-action, so the block's text never offers one that is missing.
//
// HZ-713: the ruleBlocked hold. Its continue action releases the block with
// the gate PIN; Add dependency, Amend the rule and Abandon stay beside it.
function RuleBlockBanner({ item, hold, onAddDependency, onAmendRule, onAbandon, onResume, resumeBusy }) {
  const ref = useRef(null)
  const [expanded, setExpanded] = useState(false)
  const { rule, needs } = item.ruleBlock
  const waitingOn = item.ruleBlock.waitingOn ?? []
  const { summary, hasMore } = ruleBlockSummary(needs)
  const needsHidden = waitingOn.length > 0

  useEffect(() => {
    if (window.location.hash === '#rule-block') ref.current?.scrollIntoView?.({ block: 'start' })
  }, [])

  return (
    <div className="pause-banner" id="rule-block" ref={ref} data-hold-banner={hold.reason}>
      <div className="pause-banner__title">Blocked by a rule · {STEPS[item.cursor]?.label}</div>
      {needsHidden && (
        <div className="pause-banner__detail pause-banner__text" data-testid="rule-block-waiting-on">
          Waiting on {waitingOn.map((d) => d.id).join(', ')} (added after this block)
        </div>
      )}
      <div className="dep-detail__label dep-detail__label--blocked pause-banner__label">Rule</div>
      <blockquote className="pause-banner__detail pause-banner__text pause-banner__quote">{rule}</blockquote>
      {(!needsHidden || expanded) && (
        <div className="dep-detail__label dep-detail__label--blocked pause-banner__label">What's needed</div>
      )}
      {expanded ? (
        <div className="pause-banner__detail pause-banner__text" data-testid="rule-block-needs">
          {needs}
        </div>
      ) : (
        !needsHidden && <div className="pause-banner__detail pause-banner__text">{summary}</div>
      )}
      {(hasMore || needsHidden) && (
        <button type="button" className="pause-banner__toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide the agent's full explanation" : "Show the agent's full explanation"}
        </button>
      )}
      <div className="pause-banner__meta">Not a failed attempt · nothing runs until this is cleared</div>
      <div className="pause-banner__actions">
        <button type="button" className="btn-outline" data-rule-block-action="addDependency" onClick={() => onAddDependency(item.id)}>
          Add dependency
        </button>
        <HoldAction hold={hold} onClick={onResume} busy={resumeBusy} extra={{ 'data-rule-block-action': 'resume' }} />
        <button type="button" className="btn-outline" onClick={() => onAmendRule(item.id)}>
          Amend the rule
        </button>
        <button type="button" className="btn-reject" data-rule-block-action="abandon" onClick={() => onAbandon(item.id)}>
          Abandon
        </button>
      </div>
    </div>
  )
}

// Server timestamps are sqlite UTC "YYYY-MM-DD HH:MM:SS".
function relTime(createdAt) {
  if (!createdAt) return 'just now'
  const t = Date.parse(createdAt.includes('T') ? createdAt : createdAt.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return 'just now'
  const mins = Math.floor((Date.now() - t) / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours > 1 ? 's' : ''} ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

function buildActivity(item) {
  // Real events (orchestrator + human actions + GitHub) when we have them…
  const events = (item.events || []).map((e) => ({
    ...e,
    time: relTime(e.created_at),
    color: resolveEventColor(e.color),
  }))
  if (events.length > 0) return events.slice(0, 12)

  // …otherwise derive placeholders from completed steps (demo/mock items).
  // Scoped to the item's own kind: another kind's rows would leak into this
  // feed — and runner-less rows would crash on their missing agent below.
  const times = ['just now', '8 min ago', '40 min ago', '2 hours ago', '5 hours ago', 'yesterday', '2 days ago']
  const itemKind = item.kind ?? 'change'
  const done = STEPS.map((s, i) => ({ s, i })).filter(
    ({ s, i }) => stepStatus(item, i) === 'done' && (s.itemKind ?? 'change') === itemKind,
  )
  return done
    .reverse()
    .slice(0, 6)
    .map(({ s }, k) => {
      const a = stepAgentToken(s)
      return {
        who: s.kind === 'gate' ? 'You' : a.label,
        text: s.kind === 'gate' ? `approved: ${s.label.toLowerCase()}` : `completed ${s.label.toLowerCase()}`,
        time: times[Math.min(k, times.length - 1)],
        color: a.avatarBg,
        initials: s.kind === 'gate' ? '✓' : a.initials,
      }
    })
}

// HZ-318: the board feed leaves stepOutputs off, so the open item streams its
// own: opened on mount and when the item changes, closed on leave. The server
// sends the whole map again whenever it changes, so a step finishing while the
// item is open shows its output. An item that still carries the field (a
// server from before HZ-318) is used as it is.
//
// { stepOutputs, settled }: settled is false until this item's first frame, so
// no step reads "no output recorded" while they load. A frame for an item no
// longer open is dropped.
function useStepOutputs(item) {
  const [loaded, setLoaded] = useState({ id: null, stepOutputs: null })
  const carried = item.stepOutputs
  const hasCarried = carried != null
  const { id } = item
  useEffect(() => {
    if (hasCarried) return undefined
    let open = true
    const close = subscribeStepOutputs(id, (stepOutputs) => {
      if (open) setLoaded({ id, stepOutputs })
    })
    return () => {
      open = false
      close()
    }
  }, [id, hasCarried])
  if (hasCarried) return { stepOutputs: carried, settled: true }
  const mine = loaded.id === id
  return { stepOutputs: mine ? loaded.stepOutputs : null, settled: mine }
}

// HZ-488: the Activity column's minimized choice, remembered in this browser
// across items and reloads. A blocked localStorage falls back to expanded
// and skips the write, so the page still works in private browsing.
const ACTIVITY_MIN_KEY = 'horizon_activity_minimized'

function readActivityMin() {
  try {
    return localStorage.getItem(ACTIVITY_MIN_KEY) === '1'
  } catch {
    return false
  }
}

function writeActivityMin(v) {
  try {
    localStorage.setItem(ACTIVITY_MIN_KEY, v ? '1' : '0')
  } catch {
    // ignore — private browsing; the choice lasts for this page only
  }
}

// HZ-544: "Turn off Autopilot for <id>" — on a GitHub item, adds or removes
// the issue's `autopilot-off` label, which is the only stored state; on a
// Task-backed (sl) item (HZ-1049), the server stores it on the item itself.
// Either way the box shows the server's item, never an optimistic flip.
// Ticking needs no PIN; unticking (handing the gates back to Autopilot) goes
// through the gate PIN.
const AUTOPILOT_OFF_ERRORS = {
  pin_needed: 'Handing the gates back to Autopilot needs your gate PIN.',
  human_gate_key_required: 'Gate PIN incorrect — nothing changed.',
}

// Shown in an Autopilot-on project, or wherever it is already off (so it can be
// turned back on); never for a local item, which has no tracker record. A
// GitHub item needs its issue to label; a Task-backed (sl) item only its repo.
// The item's own `backend` (work_item.backend) decides; `backend`, the repo's
// per-repo setting (repoBackendOf, null until GET /api/projects answers), is
// the fallback for a view without one.
const isTaskBacked = (item, backend) => (item.backend ?? backend) === 'sl'
const autopilotOffToggleShown = (item, backend) =>
  (isTaskBacked(item, backend) ? Boolean(item.repo) : item.issue != null) &&
  (item.projectAutopilot === 'on' || !!item.autopilotOff)

function AutopilotOffToggle({ item, backend }) {
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const inFlight = useRef(false)
  if (!autopilotOffToggleShown(item, backend)) return null
  const send = (off) => {
    if (inFlight.current) return
    inFlight.current = true
    const id = item.id
    setPending(id)
    setError(null)
    new Promise((resolve) => resolve(setAutopilotOff(id, off)))
      .then(
        () => null,
        (err) => AUTOPILOT_OFF_ERRORS[err?.message] || 'That did not go through — try again.',
      )
      .then((message) => {
        inFlight.current = false
        setPending(null)
        if (message) setError({ id, message })
      })
  }
  return (
    <>
      <span style={{ flex: 1 }} />
      <label className="autopilot-off-toggle">
        <input
          type="checkbox"
          checked={!!item.autopilotOff}
          disabled={pending === item.id}
          aria-busy={pending === item.id || undefined}
          onChange={(e) => send(e.target.checked)}
        />
        Turn off Autopilot for {item.id}
      </label>
      {error?.id === item.id && (
        <span className="autopilot-off-toggle__error" role="alert">
          {error.message}
        </span>
      )}
    </>
  )
}

function AutopilotOffNote({ item, backend }) {
  if (!autopilotOffToggleShown(item, backend)) return null
  return (
    <>
      {autopilotOffShown(item) && (
        <p className="autopilot-off-note">
          <strong>Autopilot is off for this item.</strong> Every gate on {item.id} waits for you, including Accept, so you
          see the code before it merges. Autopilot still notes what it would have done.{' '}
          {isTaskBacked(item, backend) ? (
            'Unticking it hands the gates back to Autopilot and needs your gate PIN.'
          ) : (
            <>
              This adds the <span className="autopilot-off-note__label">autopilot-off</span> label on the GitHub issue;
              unticking it removes the label and needs your gate PIN.
            </>
          )}
        </p>
      )}
      {!item.autopilotOff && item.projectAutopilot === 'on' && (
        <p className="autopilot-off-note autopilot-off-note--on">
          Autopilot handles this item's gates 5, 10, 13 and 15, like the rest of the project. Gate 3 is always yours.
        </p>
      )}
    </>
  )
}

// HZ-547: "From Plan VS-110 · 6 of 13 done" — the Plan (or Task) that filed
// this item and its progress, as the server summed it (planProgress). Opens
// the board filtered to that Plan.
// HZ-1048: the GitHub review decision on the item's PR (item.pr_review), as a
// badge beside the PR link. None, or every review dismissed, shows nothing.
function prReviewWhen(at) {
  const date = at ? new Date(at) : null
  return date && !Number.isNaN(date.getTime())
    ? ` on ${date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
    : ''
}

function PrReviewBadge({ review }) {
  if (review?.state === 'approved') {
    return (
      <span className="status-pill status-pill--gh-approved" title={`@${review.by} approved${prReviewWhen(review.at)}`}>
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
          <path d="M3 8.5l3.2 3L13 4.5" />
        </svg>
        Approved on GitHub
      </span>
    )
  }
  if (review?.state === 'changes_requested') {
    return (
      <span className="status-pill status-pill--gh-changes" title={`@${review.by} requested changes${prReviewWhen(review.at)}`}>
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M8 3v6" />
          <circle cx="8" cy="12.5" r="0.6" fill="currentColor" />
        </svg>
        Changes requested on GitHub
      </span>
    )
  }
  return null
}

function FromPlanPill({ planId, planProgress, onOpenPlan }) {
  const progress = planProgress.find((p) => p.id === planId)
  return (
    <a className="tracker__from-plan" href={planHref(planId)} onClick={openPlanClick(planId, onOpenPlan)}>
      <PlanIcon />
      {fromPlanLabel(progress?.kind)} {planId}
      {progress && ` · ${progress.done} of ${progress.total} done`}
    </a>
  )
}

// HZ-717: the server's snapshot says it can't reach the farm. Its signal is
// learned from the farm calls the server already makes, separately from Farm
// health's own probe, so the two can briefly disagree — that is deliberate.
// No Farm health link for a non-admin: that page is admin-only.
function FarmUnreachableBanner({ onOpenFarmHealth }) {
  return (
    <div className="pause-banner pause-banner--farm" role="status">
      <div className="pause-banner__title">The farm isn't reachable, so agent steps can't start or report back.</div>
      {onOpenFarmHealth && (
        <button type="button" className="pause-banner__link" onClick={onOpenFarmHealth}>
          Farm health
        </button>
      )}
    </div>
  )
}

export default function Tracker({ item, projects, knownItemIds = null, deployBlock = null, viewerName = null, restartSent = null, planProgress = [], onOpenPlan, onBack, onApprove, onApproveWithComments, onMove, onResolveConflicts, resolving, gateBusy, onForwardToAccept, onAcceptWithExceptions = null, onForceSubstep = null, onRequestDesignChanges = null, onApproveWithoutDesign = null, onTogglePause, onSetPersona, onSetStepProvider, filedAutopilot = 'default', onSetFiledAutopilot, filedChoice = null, onSetFiledChoice = null, onAbandon, onRemoveDependency, onAddDependency, onAmendRule, onReleaseRuleBlock, onReleaseUsageWait, onReleaseMainHold, onRecheckRun = null, onOpenProjectSettings, onOpenItem, farmUnreachable = false, onOpenFarmHealth = null, runTimeZone }) {
  const status = itemStatus(item, true, { deployBlock })
  const activity = buildActivity(item)
  const [activityMin, setActivityMin] = useState(readActivityMin)
  const toggleActivityMin = () => {
    const next = !activityMin
    setActivityMin(next)
    writeActivityMin(next)
  }
  const closed = isClosed(item)
  const abandoned = isAbandoned(item)
  const { stepOutputs, settled: outputsSettled } = useStepOutputs(item)
  const linkContextFor = (sourceShas, defaultRepo = null) => itemLinkContext(item, projects, knownItemIds, sourceShas, defaultRepo)
  const backend = repoBackendOf(projects, item.repo)
  // HZ-385: the button sends the state it shows, once at a time. Busy and the
  // error are kept with the item id, so opening another item drops them.
  const pauseInFlight = useRef(false)
  const [pausePending, setPausePending] = useState(null)
  const [pauseError, setPauseError] = useState(null)
  // HZ-713: every hold's continue action shares the same one-at-a-time guard.
  const sendAction = (run) => {
    if (pauseInFlight.current) return
    pauseInFlight.current = true
    const id = item.id
    setPausePending(id)
    setPauseError(null)
    new Promise((resolve) => resolve(run(id)))
      .then(
        () => null,
        (err) => (err?.message && Object.hasOwn(PAUSE_ERRORS, err.message) ? PAUSE_ERRORS[err.message] : 'That did not go through — try again.'),
      )
      .then((message) => {
        pauseInFlight.current = false
        setPausePending(null)
        if (message) setPauseError({ id, message })
      })
  }
  const sendPause = (paused) => sendAction((id) => onTogglePause(id, paused))
  // HO-842: a refused Re-check and run shows in its banner, with the unmet
  // checks, kept with the item id like the pause error. `onRecheckRun` is for
  // tests; the page calls the API, as Stop run and Resume do.
  const [recheckRefusal, setRecheckRefusal] = useState(null)
  const sendRecheckRun = () =>
    sendAction((id) => {
      setRecheckRefusal(null)
      return new Promise((resolve) => resolve((onRecheckRun ?? recheckAndRun)(id))).catch((err) => setRecheckRefusal(recheckRunRefusal(id, err)))
    })
  const pauseBusy = pausePending === item.id
  const hold = abandoned ? null : holdFor(item)
  const continueHold = () => {
    const key = hold.action.key
    if (key === 'resume' || key === 'retry') sendPause(false)
    else if (key === 'recheckRun') sendRecheckRun()
    else if (key === 'releaseRuleBlock') sendAction((id) => onReleaseRuleBlock(id))
    else if (key === 'releaseUsageWait') sendAction((id) => onReleaseUsageWait(id))
    else if (key === 'releaseMainHold') sendAction((id) => onReleaseMainHold(id))
    else if (key === 'openProjectSettings') onOpenProjectSettings?.(item.project_id)
    else if (key === 'openBlocker') onOpenItem?.(hold.action.target)
  }
  // HZ-711: the step selected in the step list, by key, kept with the item id
  // so opening another item drops it. A click selects the step and opens what
  // the snapshot offers there; a phase heading selects its first step.
  const [selection, setSelection] = useState(null)
  const selectedKey = selection?.id === item.id ? selection.key : null
  const clickStep = (key, action, label) => {
    setSelection({ id: item.id, key })
    if (action === 'approve') onApprove(item.id, label)
    else if (action === 'return' || action === 'retry') onMove(item.id, action, key)
  }
  const selectPhase = (key) => {
    setSelection({ id: item.id, key })
    document.getElementById(`step-${item.id}-${key}`)?.focus()
  }

  // HZ-987: the item's own Success metric and Guardrails tiles.
  const ownTiles = (
    <div className="tracker__tiles">
      <div className="tile">
        <div className="tile__label">Success metric</div>
        {/* HZ-541: numbered lines, so a golden case can link to the one naming its set. */}
        {item.goldenCases ? (
          <div className="tile__value">
            {metricLines(item.metric).map((line, i) => (
              <div key={i} id={`metric-line-${i + 1}`} className={item.goldenCases.metricLine === i + 1 ? 'tile__metric-line--golden' : undefined}>
                <Markdown className="md-body--tile" text={line} linkContext={linkContextFor(null)} />
              </div>
            ))}
          </div>
        ) : (
          <Markdown className="tile__value md-body--tile" text={item.metric} linkContext={linkContextFor(null)} />
        )}
      </div>
      <div className="tile">
        <div className="tile__label">Guardrails</div>
        <Markdown className="tile__value md-body--tile" text={item.guardrails} linkContext={linkContextFor(null)} />
      </div>
    </div>
  )

  return (
    <div className="tracker">
      <button className="tracker__back" onClick={onBack}>
        <BackIcon />
        Back to board
      </button>

      <div className="panel tracker__header">
        <div className="tracker__header-row">
          <div className="tracker__header-main">
            <div className="tracker__meta">
              <span className="tracker__id">{item.id}</span>
              <ProjectBadge projectId={item.project_id} projects={projects} />
              <TaskBadge kind={item.kind} lane={laneOf(item)} />
              <AutopilotOffChip item={item} />
              <span className="tracker__priority" style={{ color: priorityColor(item.priority) }}>
                <span className="tracker__priority-dot" style={{ background: priorityColor(item.priority) }} />
                {item.priority} priority
              </span>
              {/* The Eng persona: the item's primary specialization, the one
                  that decides who writes the code. Every agent's persona is
                  visible in the gate's picker. */}
              <span className="tracker__priority" style={{ color: personaFor(item, PRIMARY_PERSONA_AGENT).color }}>
                <span
                  className="tracker__priority-dot"
                  style={{ background: personaFor(item, PRIMARY_PERSONA_AGENT).color }}
                />
                {personaFor(item, PRIMARY_PERSONA_AGENT).label}
              </span>
              {item.spawnedBy && <FromPlanPill planId={item.spawnedBy.id} planProgress={planProgress} onOpenPlan={onOpenPlan} />}
              {item.issue != null && (
                <a className="tracker__issue" href={issueUrl(item)} target="_blank" rel="noopener noreferrer">
                  <LinkIcon size={13} />
                  Issue {issueLabel(item)}
                </a>
              )}
              {item.pr != null && (
                <a className="tracker__issue" href={item.pr_url} target="_blank" rel="noopener noreferrer">
                  <PrIcon size={13} />
                  PR #{item.pr}
                </a>
              )}
              {item.pr != null && <PrReviewBadge review={item.pr_review} />}
              {item.release_tag && item.release_url && (
                <a className="tracker__issue" href={item.release_url} target="_blank" rel="noopener noreferrer">
                  <LinkIcon size={13} />
                  {item.release_tag}
                </a>
              )}
              {!abandoned && !closed && <AutopilotOffToggle key={`autopilot-off-${item.id}`} item={item} backend={backend} />}
            </div>
            <div className="tracker__title">{item.title}</div>
            {/* HZ-153: issue bodies are markdown — Markdown renders them as
                React elements, never as HTML. Same for the two tiles below. */}
            {!abandoned && !closed && <AutopilotOffNote item={item} backend={backend} />}
            {/* HZ-1045: the `ui` label's box, with who set it and why. */}
            {!abandoned && !closed && backend !== 'sl' && <UiWorkToggle key={`ui-work-${item.id}`} item={item} />}
            <Markdown className="tracker__desc" text={item.desc} linkContext={linkContextFor(null)} />
          </div>
          <StatusPill status={status} className="tracker__status" />
        </div>
        {!abandoned && (
          <div className="tracker__actions">
            {/* HZ-335: no Pause work while a dependency blocks the item;
                a paused item keeps Resume work — HZ-713: unless a rule block
                is set, which only the banner's Release with PIN clears. */}
            {(item.paused ? !item.ruleBlock : !isDependencyBlocked(item)) && (
              <button
                className="btn-outline"
                disabled={pauseBusy}
                aria-busy={pauseBusy || undefined}
                onClick={() => sendPause(!item.paused)}
              >
                {item.paused ? 'Resume work' : 'Pause work'}
              </button>
            )}
            {pauseError?.id === item.id && <span role="alert">{pauseError.message}</span>}
            <StepActionMenu
              item={item}
              onApprove={onApprove}
              onMove={onMove}
              onAbandon={onAbandon}
              approveDisabled={gateBusy}
              approveHidden={!!queuedToMerge(item, deployBlock, viewerName)}
            />
          </div>
        )}
        {/* HZ-717: fixed text only — never the farm's error, URL or host. */}
        {!abandoned && !closed && farmUnreachable && <FarmUnreachableBanner onOpenFarmHealth={onOpenFarmHealth} />}
        {/* HZ-713: one banner per held item, for the first hold domain/hold.js
            finds. The keys differ from DependencyBadge's below: duplicate
            sibling keys make React leave a stale second banner behind. */}
        {hold?.reason === 'ruleBlocked' && (
          <RuleBlockBanner
            key={`rule-block-${item.id}`}
            item={item}
            hold={hold}
            onAddDependency={onAddDependency}
            onAmendRule={onAmendRule}
            onAbandon={onAbandon}
            onResume={continueHold}
            resumeBusy={pauseBusy}
          />
        )}
        {hold && hold.reason !== 'ruleBlocked' && (
          <HoldBanner
            key={`hold-${hold.reason}-${item.id}`}
            item={item}
            hold={hold}
            onContinue={continueHold}
            busy={pauseBusy}
            refusal={hold.action.key === 'recheckRun' && recheckRefusal?.id === item.id ? recheckRefusal : null}
          />
        )}
        {/* HZ-730: work a step said must be filed before this item goes on. */}
        {!abandoned && !closed && <BlockingAsksBanner key={`ask-banner-${item.id}`} item={item} />}
        {abandoned && item.abandoned_reason && (
          <div className="tracker__actions">
            <div className="tile__value" style={{ color: 'var(--danger-ink)' }}>
              Abandoned by {item.abandoned_by || 'a human'}: {item.abandoned_reason}
            </div>
          </div>
        )}
        {/* HZ-987: with a live parent, the parent's current criteria sit
            beside the item's own; the item's tiles are unchanged. */}
        {item.spawnedBy ? (
          <div className="tracker__criteria">
            <div className="tracker__criteria-col">
              <div className="tracker__criteria-head">This item</div>
              {ownTiles}
            </div>
            <ParentCriteria
              key={`parent-criteria-${item.id}`}
              item={item}
              parentKind={planProgress.find((p) => p.id === item.spawnedBy.id)?.kind}
              linkContext={linkContextFor(null)}
            />
          </div>
        ) : (
          ownTiles
        )}
        <DependencyBadge key={item.id} item={item} onRemove={onRemoveDependency} />
        <AsksPanel item={item} />
      </div>

      {/* HZ-987: every member of the Plan, with its state, and Link item. */}
      {itemKindOf(item) === 'plan' && <PlanMembers key={`plan-members-${item.id}`} item={item} planProgress={planProgress} />}

      {/* HZ-988: a Plan's revisions, at every step, so the history is always there. */}
      {isPlanItem(item) && <PlanRevisions key={`revisions-${item.id}`} item={item} />}

      {/* HZ-921: what the item took — at its last step and once it is done. */}
      {statsVisible(item) && <EffortCostCard key={`effort-${item.id}`} item={item} />}

      <div className={`tracker__body${activityMin ? ' tracker__body--activity-min' : ''}`}>
        <div className="panel tracker__stepper">
          <div className="panel__title">Lifecycle</div>
          <div className="panel__subtitle">Five phases · agent-driven steps with human gates</div>
          {/* HZ-383: the item's own kind's phases and steps, so a Task's step
              cards (and their output links) render like a change's. */}
          {phasesFor(itemKindOf(item)).map((name, p) => {
            const idxs = phaseStepIndexes(p, itemKindOf(item))
            // HZ-435: a row the lane skips never runs, so it never holds a phase open.
            const allDone = idxs.every((i) => ['done', 'skipped'].includes(stepStatus(item, i)))
            const anyActive = idxs.some((i) => ['active', 'awaiting'].includes(stepStatus(item, i)))
            const phaseStatusLabel = allDone ? 'Complete' : anyActive ? 'In progress' : 'Upcoming'
            const phaseStatusColor = allDone ? 'var(--success-ink)' : anyActive ? 'var(--primary-ink)' : 'var(--muted)'
            // HZ-711: the heading selects the phase's first step; moving is the steps' own.
            const firstKey = idxs.length ? STEPS[idxs[0]].key : null
            return (
              <div key={name} className="phase">
                <button type="button" className="phase__head" disabled={!firstKey} onClick={() => selectPhase(firstKey)}>
                  <span className="phase__num" style={{ background: PHASE_ACCENT_BG[p], color: PHASE_ACCENT[p] }}>
                    {p + 1}
                  </span>
                  <span className="phase__name">{name}</span>
                  <span className="phase__status" style={{ color: phaseStatusColor }}>
                    {phaseStatusLabel}
                  </span>
                  <span className="phase__spacer" />
                </button>
                {idxs.map((i) => (
                  <Fragment key={i}>
                    <Step
                      item={item}
                      stepOutputs={stepOutputs}
                      outputsSettled={outputsSettled}
                      index={i}
                      deployBlock={deployBlock}
                      viewerName={viewerName}
                      restartSent={restartSent}
                      linkContextFor={linkContextFor}
                      selected={selectedKey === STEPS[i].key}
                      onStepClick={clickStep}
                      onApprove={onApprove}
                      onApproveWithComments={onApproveWithComments}
                      onMove={onMove}
                      onResolveConflicts={onResolveConflicts}
                      resolving={resolving}
                      gateBusy={gateBusy}
                      onForwardToAccept={onForwardToAccept}
                      onAcceptWithExceptions={onAcceptWithExceptions}
                      onRequestDesignChanges={onRequestDesignChanges}
                      onApproveWithoutDesign={onApproveWithoutDesign}
                      onSetPersona={onSetPersona}
                      onSetStepProvider={onSetStepProvider}
                      filedAutopilot={filedAutopilot}
                      onSetFiledAutopilot={onSetFiledAutopilot}
                      filedChoice={filedChoice}
                      onSetFiledChoice={onSetFiledChoice}
                      runTimeZone={runTimeZone}
                    />
                    {substepsAt(item, i).map((sub) => (
                      <SubstepRow key={sub.id} item={item} sub={sub} onForceSubstep={onForceSubstep} gateBusy={gateBusy} />
                    ))}
                  </Fragment>
                ))}
              </div>
            )
          })}
        </div>

        <div className={`panel tracker__activity${activityMin ? ' tracker__activity--min' : ''}`}>
          {activityMin ? (
            <button type="button" className="tracker__activity-expand" aria-expanded={false} aria-label="Expand Activity" onClick={toggleActivityMin}>
              <span className="tracker__activity-expand-icon" aria-hidden="true">+</span>
              <span className="tracker__activity-expand-label">Activity</span>
            </button>
          ) : (
            <>
              <div className="panel__title tracker__activity-title" style={{ marginBottom: 20 }}>
                <span>Activity</span>
                <button type="button" className="tracker__activity-toggle" aria-expanded={true} aria-label="Minimize Activity" onClick={toggleActivityMin}>
                  −
                </button>
              </div>
              {activity.map((ac, i) => (
                <div key={i} className="activity-row">
                  <span className="activity-row__avatar" style={{ background: ac.color }}>
                    {ac.initials}
                  </span>
                  <div style={{ flex: 1 }}>
                    <div className="activity-row__text">
                      {ac.verdict === 'fail' && (
                        <span className="activity-row__verdict-badge" data-testid="activity-verdict-fail">
                          <CircleXIcon size={12} label={VERIFY_FAILED_LABEL} />
                        </span>
                      )}
                      <strong>{ac.who}</strong> {ac.text}
                    </div>
                    {/* HZ-429: a failed Verify & report's 1-3 line summary. A pass
                        event stores its summary in detail too; it stays hidden. */}
                    {ac.verdict === 'fail' && ac.detail && (
                      <div className="activity-row__verdict" data-testid="activity-verdict-summary">
                        {ac.detail}
                      </div>
                    )}
                    <div className="activity-row__time">{ac.time}</div>
                  </div>
                </div>
              ))}
              {activity.length === 0 && (
                <div className="activity-empty">No activity yet — this work is still being planned.</div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
