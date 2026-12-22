// The agent orchestrator: runs agent-kind steps for any item whose cursor
// points at one, records every attempt as a step_run, logs an activity event
// with the agent's output, then advances the cursor and stops at the next
// human gate.
//
// Agents are MOCKED for now — each step behavior below fakes latency and
// produces a plausible output (and sometimes patches draft fields the Plan
// phase is meant to produce). The target state replaces runMockStep() with a
// dispatch to a real agent in a tmux session reporting progress back; the
// step_run/event bookkeeping and gate semantics stay exactly as they are.

import http from 'node:http'
import https from 'node:https'
import { db, dropLegacyRejectedColumn } from './db.js'
import { STEP_COLUMNS, moveItem, writeStepCompletion } from './moveItem.js'
import { hasNoProject, unlinkedProjectId } from './membership.js'
import { AGENTS } from './agentTokens.js'
import {
  STEPS,
  isClosed,
  isAbandoned,
  IMPLEMENT_STEP_INDEX,
  REVIEW_STEP_INDEX,
  ACCEPT_GATE_INDEX,
  DEPLOY_STEP_INDEX,
  requiredStepIndex,
  itemKindOf,
  kindStepIndex,
  stepsFor,
  EXECUTE_STEP_INDEX,
  RUN_PLAN_STEP_INDEX,
  ASSESS_STEP_INDEX,
  IMPACT_REVIEW_STEP_INDEX,
  VERIFY_REPORT_STEP_INDEX,
  APPROVE_RUN_GATE_INDEX,
  PREFLIGHT_STEP_INDEX,
  APPROVE_FILE_GATE_INDEX,
  PLAN_DRAFT_STEP_INDEX,
  laneOf,
  laneSkips,
  laneCheckIndexes,
  nextCursor,
  isServerStep,
  stepKeyAt,
} from '../../domain/js/lifecycle.js'
import { AUTO_RETRY_REASONS, REASON } from '../../domain/js/reasons.js'
import { patchLimits, addedCriteriaLines, criteriaLines } from '../../domain/js/fields.js'
import { DB_CHANGES_RULES, REHEARSAL_REASONS, REHEARSAL_SCOPES, TASK_MEDIA_RULES, circularProofs, contractGaps, effectiveRunner, extractRunPlan, validTableName } from '../../domain/js/runPlan.js'
import { renderPlanDraftMd } from '../../domain/js/planDraft.js'
import { isCommitSha } from '../../domain/js/codeRefs.js'
import { ingestDraft } from './planDraft.js'
import { isPlanReviewStep, planReviewInput, reviewStep } from './planReview.js'
import { fileDrafts } from './planFiling.js'
import {
  getItem,
  addEvent,
  notifyChange,
  registerAgentRunner,
  registerRunStateProvider,
  registerDeployDrainProvider,
  registerProjectOverlayLoader,
  registerSubstepsSnapshotter,
  registerUiChangeHandler,
  claimGateAction,
  finishGateAction,
  getConflictRun as conflictRunOf,
  sweepGateActions,
  interruptOrphanedPremerge,
  recoverLegacyRejected,
  dispatchHold,
  requestChanges,
  reviewRejected,
  isProjectEnabled,
  setProjectEnabled as writeProjectEnabled,
  getRepoCheckCommands,
  getRepoTargetedSlots,
  getRepoTestEnvFile,
  getRepoConfig,
  getPlanScope,
  handedOffTo,
  listRepos,
  implementStartedBefore,
  CHECKS_WAIVER,
  recordCheckPass,
  CHECKS_PASSED_SHA_KEY,
  CHECKS_FINISHED_AT_KEY,
  stepSlug,
  providerDefaultsFromRow,
  resolveStepProviders,
  runsOnDefaultFromRow,
  staleStepChoices,
  approvedPlanCheck,
  currentRunPlan,
  commandPatchState,
  commandPatchOf,
  COMMAND_STAGE_LABELS,
  settleCommandPatch,
  dropCommandPatch,
  approvedCommandFields,
  runningDeployFor,
  defaultRunnerFor,
  latestArtifact,
  substepDoneRuns,
  latestExecuteJobView,
  activeJobRun,
  nextStepAttempt,
  noteGoldenWaiver,
  missingPlanSections,
  PLAN_SECTIONS,
  PAUSE_SET,
  markModelLimited,
  activeModelLimits,
  clearModelLimits,
  setUsageWait,
  listUsageWaits,
  projectOverlayFor,
  projectIsolationRefusal,
  spawnParentPlan,
} from './store.js'
import { projectPersonaOverlay } from './definitions.js'
import { isolationFields } from './projectIsolation.js'
import { snapshotSubsteps, webGuidanceRepos } from './substeps.js'
import { DEFINE_OUTCOME_LABEL, NOT_UI_WORK_REASON, NO_REASON_TEXT, UI_REASON_MAX_CHARS, applyUiChange, isUiOnly, uiTaskFields } from './uiWork.js'
import { currentSubstep, substepsOf } from '../../domain/js/substeps.js'
import { DESIGN_TOOLS, DESIGN_WATERFALL, FALLBACK_TEXT, SKIP_TEXT, TOOL_LABEL, latestDesign, parseDesignLine, parseNoToolLine } from '../../domain/js/designCanvas.js'
import { parseWhatChanged } from '../../domain/js/designVerdict.js'
import {
  GUARDRAILS_STEP_INDEX,
  NOT_STATED,
  currentDesignSubstep,
  decideDesignEntry,
  designSubstepOf,
  encodePending,
  nextRound,
  readPending,
  recordGuardrailsInputs,
  recordRound,
  returnTarget,
} from './designRounds.js'
import { recordDesignPageRound, recordPageRound, visualPagesFor } from './visualPages.js'
import { nextOpeningSubstep } from './openingSubsteps.js'
import {
  GOLDEN_PROMPT_STEP_INDEXES,
  GUARDED_STEP_INDEXES,
  NOT_APPROVED_TEXT,
  approvedGoldenCases,
  citableDocsField,
  goldenCasesInput,
  goldenCasesRequired,
  goldenCasesStranded,
  goldenSubstep,
} from './goldenCases.js'
import { approvedDesign, canvasInput, designRequired } from './designSpec.js'
import { reviewShotsInput } from './screenshots.js'
import { backendOf, forItem, forRepo, submitDiff } from './backends/index.js'
import { DEFAULT_BACKEND } from './backends/names.js'
import { PHASES } from '../../domain/js/lifecycle.js'
import { EXECUTE_CAUSES, VERIFY_VERDICT_VALUES, cleanOpenLines, executeFailed } from './verifyOutcome.js'
import { getActiveProjectId, getFarmProjectId, getSetting, setSetting, getToken } from './settings.js'
import {
  FARM_URL,
  FARM_SHARED_SECRET,
  FARM_STEP_INDEXES,
  FARM_STEP_TIMEOUT_MS,
  DEPLOY_WAIT_MS,
  FARM_QUEUE_TIMEOUT_MS,
  FARM_PREFLIGHT_TIMEOUT_MS,
  FARM_CHECKS_PAUSE_MAX_MS,
  FARM_START_TIMEOUT_MS,
  FARM_CONFLICT_RESOLVE_TIMEOUT_MS,
  PAUSE_CHECKPOINT_TIMEOUT_S,
  GATE_ACTION_SWEEP_MS,
  RECONCILE_SWEEP_MS,
  UI_URL,
  FIX_PASS_ENABLED,
  FIX_PASS_TURN_DIVISOR,
  FIX_PASS_MAX_LINES,
  REVIEW_CYCLE_CAP,
  IMPACT_SENDBACK_CAP,
} from './config.js'
import { PRIMARY_PERSONA_AGENT, isPersona, personaLabel, proposePersona } from './personas.js'
import { SUMMARIZE_STEP_INDEX, OVERLAP_INPUT_LABEL, computeOverlap, overlapFailure, applyOverlap } from './overlapService.js'
import { renderOverlapInput, renderOverlapSection, replaceOverlapSection } from './overlap.js'
import { DEPLOY_BLOCK_MESSAGE, deployBlock, isDeployBlocked, onDrainEnd, survivesRestart } from './deployDrain.js'
import { deployWaitFor } from './deployWait.js'
import * as deployQueue from './deployQueue.js'
import { msOf } from './sqlTime.js'
import { findTargetByRepo } from './deployTargets.js'
import { listTargetStatuses } from './deploy.js'
import { deploySkipArtifact, deploySkipReason } from './deploySkip.js'
import { slImplementReason } from './implementSkip.js'
import { servedRulesFor } from './rulesStore.js'
import { DIGEST_STEP_INDEX, OPTIONS_STEP_INDEX, proposeSplit } from './split.js'
import { ingestAsks, recordSplitAsk } from './asks.js'
import { awaitsSpawnedCode, hasSpawned, linkSpawned, requestKeyFor, spawnItems, spawnRuleOf, spawnedCodeLive, validateSpawnSpec } from './spawn.js'
import { recordFlakes } from './checkFlakes.js'
import { COMMAND_STAGE_TIMEOUT_MS, commandCheckRow, failStage, pendingChecks, recordStageResult, staleChecks, startCommandChecks, startNextStage } from './commandChecks.js'
import { NON_AGENT, cleanUsage, recordRunUsage } from './stepUsage.js'
import { splitCheckError } from './checkHeadline.js'
import { recordTestRuns } from './testResults.js'
import { enqueueRuleBlockPing } from './ruleBlock.js'
import { ruleBlockActionsText } from '../../domain/js/ruleBlockActions.js'
import {
  RESULTS_LOST_TEXT,
  buildStoredResultsInput,
  reviewCheckGate,
  storedResultsPending,
  storedResultsUpload,
  waitForStoredResults,
} from './storedTestResults.js'
import { declares } from '../../domain/js/providers.js'
import { chainHead, effectiveChain, entryKey, entryLabel, formatResetTime, pickModel, resetMs, skipUnavailable } from './usageLimits.js'
import { chainSkipEnabled, providerState } from '../../domain/js/providerRegistry.js'
import {
  deployUnsupportedReason,
  hasGithubIssue,
  hasTrackerRef,
  isTaskBackedItem,
  trackerRefText,
} from './trackerRefs.js'
import { isImportedItem } from './importedItem.js'

// Keyed by step_run.id (HZ-100) — NOT item id. Keying by item used to let a
// stale callback for a superseded run clear/overwrite the CURRENT run's
// watchdog (clearTimeout(timers[item_id]) has no way to know which run
// currently owns that slot). Every site below now always has the specific
// runId in scope, so each run's watchdog is independent of every other run
// ever dispatched for the same item.
const timers = {}

// The busy mutex kick() used to get for free from timers[item_id] truthiness
// — re-keying timers by run id removes that side effect, so this is now
// explicit: an item is "dispatching" from the moment kick() commits to a run
// until that run reaches a terminal state (done/cancelled/superseded),
// released by the same code paths that used to release the old timer slot
// (failFarmRun, finalizeReviewStep, finalizeDeployStep, the plain-completion
// tails of completeFarmRun/runMockStep, and cancel). Held across awaits
// (e.g. PR creation in completeFarmRun) so a second run can never be
// dispatched for an item whose first run is still mid-finalization.
const dispatching = new Set()

// HZ-185: items a human is forwarding from a rejected review to Accept the
// code. Held from before the implement run is cancelled until the forward
// lands or is refused, so a second click is refused and kick() cannot start
// a fresh implement run in the window between cancel and the cursor move.
// Memory-only on purpose: a restart forgets it.
const forwarding = new Set()

// HZ-194: item id -> the promise of its pause's farm call, while a paused
// run may still be pushing its WIP checkpoint. kick() and stopActiveRuns()
// wait on it, so neither a resumed attempt nor a reject-forward's PR-head
// read (HZ-185) can run before that push lands. Memory-only, like
// forwarding: a restart forgets it, and farmd's own bound still ends the save.
const pausing = new Map()

// HZ-321: item id -> the kick() opts of a dispatch held back while a
// self-deploy drains (deployDrain.js). Released by releaseDeployHeld() when
// the drain ends without a restart; a restart forgets it, and boot's
// resumeActiveItems() dispatches the same items again.
const heldForDeploy = new Map()

// HZ-662: item id -> the isolation reason its dispatch is held for, so the
// item's event is written once per new reason, not on every kick. Memory-only:
// a restart writes it once more. Cleared when the reason clears.
const isolationHolds = new Map()

// HZ-1024: "<item id>:<step index>" -> the providers its chain last skipped,
// so a skip is logged once, not on every kick of the same step. Memory-only.
const chainSkipsLogged = new Map()

// HZ-422: item id -> the timer that kicks it once its usage-limit wait ends.
// Memory-only: boot's rearmUsageWaits() arms them again from the column.
const usageWaitTimers = new Map()

// Execution budget once an agent has actually started (HZ-57): the implement
// step legitimately runs long (real coding + tests), so its budget must
// outlast the farm's own 40-minute step timeout. Shared by dispatch-time
// arming, the /started callback, and restart re-arming so the three can't
// drift apart.
// HZ-275: the Deploy step first waits up to DEPLOY_WAIT_MS for its release
// to go live, so its budget is that wait on top of the usual one.
// HZ-378: a job-lane step gets no agent timer at all — the run plan's own
// budget_minutes bounds it farm-side, so this returns null and every arming
// site takes its explicit no-timer path instead of a setTimeout.
export function executionBudgetFor(stepIndex) {
  if (STEPS[stepIndex]?.runsIn === 'job') return null
  if (stepIndex === IMPLEMENT_STEP_INDEX) return Math.max(FARM_STEP_TIMEOUT_MS, 50 * 60 * 1000)
  if (stepIndex === DEPLOY_STEP_INDEX) return FARM_STEP_TIMEOUT_MS + DEPLOY_WAIT_MS
  return FARM_STEP_TIMEOUT_MS
}

// Hard cap enforced HERE, by the orchestrator, never by an agent prompt — a
// reviewer that keeps failing forwards the item to the human gate with the
// failing verdict attached rather than looping forever (HZ-30). The value
// lives in config.js (REVIEW_CYCLE_CAP), so the caretaker reads the same one.

// Hard cap on consecutive AUTOMATIC retries of a step failure (HZ-76),
// enforced HERE and persisted on step_run.auto_retry_count — never decided
// by an agent or a prompt. Only retryable reasons are ever retried; anything
// else (malformed verdict, PR/release failure, checks-failed, an unrecognized
// or missing reason) pauses for a human exactly as before this existed —
// that default-safe behavior is what keeps a real defect from being masked.
//
// HZ-132: which reasons those are is no longer typed here. The vocabulary and
// its retryable flag are declared once, in domain/reasons.json, and
// AUTO_RETRY_REASONS is derived from it by domain/js/reasons.js — the farm
// emits the same constants and the UI's pause banner reads the same document.
export const AUTO_RETRY_CAP = 3

// MOCK_STEP_LATENCY_MS lets tests drive the mock pipeline without waiting.
const latency = () => Number(process.env.MOCK_STEP_LATENCY_MS) || 2000 + Math.floor(Math.random() * 3000)

// ---- bot farm lifecycle ----
// HZ-207: one farm runs every enabled project's items at once; each step
// carries its own project and repo. Enabling or disabling a project is a
// flag write — it never restarts the farm or cancels a step.

// ---- artifact prompt budget (HZ-29, reallocated by HZ-104) ----
// Prior artifacts (options analysis, impl plan, reviews) ride along in every
// dispatch to give the next agent its working context. Three failure modes
// this guards against: superseded attempts of a re-run step riding along
// next to the current one (dedup, unrelated to the budget below), an
// artifact silently cut off mid-sentence, and — HZ-102's actual bug — a
// fixed per-artifact reservation that truncated older artifacts even when
// the whole set was nowhere near the budget. The rule is now: never truncate
// while the budget is unspent; only when the total genuinely exceeds it does
// anything get reduced, and reduction always lands on a section or sentence
// boundary with the cut named and sized.
const TOTAL_ARTIFACT_BUDGET_CHARS = 60000
// Tie-break only: when trimming is unavoidable, the latest artifact — almost
// always the one the next step needs in full — gets a bigger share of
// whatever's left. It is not a fixed reservation and never fires when
// everything already fits.
const LATEST_ARTIFACT_WEIGHT = 3
// Write-side: a pathological-payload guard, not a working limit — mirrors the
// farm-side WRITE_ARTIFACT_SANITY_CEILING_CHARS. The dispatch-time budget
// above is what actually bounds the prompt.
const WRITE_TIME_SANITY_CEILING_CHARS = 200000
// HZ-378: an Execute (job-lane) artifact's own ceiling — the runner's summary
// plus its full redacted log, which legitimately dwarfs an agent reply. Over
// it, the kept head ends with the marker. farm/farmd.py caps the same way
// before the POST (the route's body limit is 1 MB); this second cap is the
// backstop, so the two can never disagree about the stored shape.
export const JOB_LOG_MAX_CHARS = 512 * 1024
export const JOB_LOG_TRUNCATED_MARKER = '\n\n[...truncated: job log exceeded 512 KB; showing the first 512 KB]'
export function capJobArtifact(text) {
  const content = String(text ?? '')
  return content.length > JOB_LOG_MAX_CHARS ? content.slice(0, JOB_LOG_MAX_CHARS) + JOB_LOG_TRUNCATED_MARKER : content
}

// Max-min water-filling: every artifact gets its full length if it fits,
// otherwise a share of the budget proportional to its weight. Artifacts
// smaller than their share are "peeled off" whole each pass; only the
// artifacts still too big to fit split what's left, recomputed each pass so
// no capacity a small artifact didn't need goes unused.
function allocateCaps(lengths, weights, budget) {
  const caps = new Array(lengths.length).fill(0)
  const active = new Set(lengths.map((_, i) => i))
  let remaining = budget
  let changed = true
  while (changed && active.size > 0) {
    changed = false
    const weightSum = [...active].reduce((sum, i) => sum + weights[i], 0)
    const level = weightSum > 0 ? remaining / weightSum : 0
    for (const i of [...active]) {
      if (lengths[i] <= weights[i] * level) {
        caps[i] = lengths[i]
        remaining -= lengths[i]
        active.delete(i)
        changed = true
      }
    }
  }
  const weightSum = [...active].reduce((sum, i) => sum + weights[i], 0)
  const level = weightSum > 0 ? remaining / weightSum : 0
  for (const i of active) caps[i] = Math.floor(weights[i] * level)
  return caps
}

// HZ-434: farm/job_reports.py heads each Execute report file with this. A
// section so headed is kept whole or omitted whole — never cut mid-file.
export const REPORT_HEADING_PREFIX = 'Report: '

// Heading matches outside fenced code: a `# comment` line inside a fenced
// block (a script, a report file's body) is content, not a heading. A fence
// closes only on a line of at least as many backticks as opened it.
function headingMatches(content) {
  const LINE_RE = /^(`{3,})?.*$/gm
  const matches = []
  let fence = 0
  let m
  while ((m = LINE_RE.exec(content))) {
    const line = m[0]
    if (fence > 0) {
      if (/^`+\s*$/.test(line) && line.trim().length >= fence) fence = 0
    } else if (m[1]) {
      fence = m[1].length
    } else if (/^#{1,6}[ \t]+/.test(line)) {
      matches.push(m)
    }
    if (LINE_RE.lastIndex === m.index) LINE_RE.lastIndex++
  }
  return matches
}

// Splits markdown into ordered {heading, text} sections so a digest can drop
// or shrink whole sections instead of cutting raw characters. `text` for
// each section includes its own heading line. No headings found → a single
// section with heading: null, so plain (non-markdown) artifacts still digest
// sanely instead of crashing.
function splitSections(content) {
  const matches = headingMatches(content)
  if (matches.length === 0) return [{ heading: null, text: content }]
  const sections = []
  if (matches[0].index > 0) sections.push({ heading: null, text: content.slice(0, matches[0].index) })
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : content.length
    const heading = matches[i][0].replace(/^#{1,6}[ \t]+/, '').trim()
    sections.push({ heading, text: content.slice(start, end) })
  }
  return sections
}

// Finds the rightmost sentence/line boundary at or before `limit` so a cut
// never lands mid-sentence. Falls back to a hard cut at `limit` only for
// pathological text with no boundary at all (e.g. a single unbroken line of
// minified code) — visible in the marker as an omission either way.
function findCutPoint(text, limit) {
  if (limit >= text.length) return text.length
  if (limit <= 0) return 0
  const BOUNDARY_RE = /[.!?](?=\s|$)|\n/g
  let best = -1
  let m
  while ((m = BOUNDARY_RE.exec(text))) {
    const end = m.index + 1
    if (end > limit) break
    best = end
  }
  return best > 0 ? best : limit
}

function describeOmission(o) {
  return o.heading ? `"${o.heading}" (${o.chars} chars)` : `${o.chars} chars`
}

// Digests `content` down to (approximately) `cap` chars: keeps whole
// sections top-down until the cap is reached, cuts the first section that
// doesn't fit at a sentence/heading boundary, and drops the rest — never a
// raw mid-sentence slice. The marker names every omitted or shrunk section
// with its size so reduction stays visible (HZ-29's requirement), just
// better-shaped than a flat truncation count.
export function digestToFit(content, cap) {
  if (cap >= content.length) return content
  const { kept, marker } = digestParts(content, cap)
  return `${kept}\n\n${marker}`
}

// The kept text and its marker, apart, so a caller can size what was cut.
function digestParts(content, cap) {
  const boundedCap = Math.max(cap, 0)
  const sections = splitSections(content)
  let kept = ''
  const omitted = []
  for (const section of sections) {
    const remaining = boundedCap - kept.length
    if (remaining <= 0) {
      omitted.push({ heading: section.heading, chars: section.text.length })
      continue
    }
    if (section.text.length <= remaining) {
      kept += section.text
      continue
    }
    if (section.heading?.startsWith(REPORT_HEADING_PREFIX)) {
      omitted.push({ heading: section.heading, chars: section.text.length })
      continue
    }
    const cutAt = findCutPoint(section.text, remaining)
    kept += section.text.slice(0, cutAt)
    const omittedChars = section.text.length - cutAt
    if (omittedChars > 0) omitted.push({ heading: section.heading, chars: omittedChars })
  }
  const marker =
    omitted.length > 0
      ? `[...reduced: kept ${kept.length} of ${content.length} chars; omitted ${omitted.map(describeOmission).join(', ')}...]`
      : `[...reduced: kept ${kept.length} of ${content.length} chars...]`
  return { kept, marker }
}

// How often the 60,000 budget actually binds is an open question this item
// is meant to answer with real data (see HZ-29's mistake: shipping a policy
// without measuring the case it governs) rather than assume. Logged once per
// real dispatch, not per artifact — deliberately not console.log-and-forget:
// the shape is fixed and small so a test can assert on it directly instead
// of only being verifiable by grepping a log later.
function logArtifactBudgetUsage(totalChars, truncated) {
  console.log(
    JSON.stringify({
      event: 'artifact_budget_usage',
      totalChars,
      budgetChars: TOTAL_ARTIFACT_BUDGET_CHARS,
      bound: truncated,
    }),
  )
}

// Exported for tests. Never truncates while the total fits the budget — that
// alone fixes HZ-102's shape (a 12,037-char plan behind a later artifact,
// both well under 60,000, no longer loses 75% of itself to a flat
// per-artifact reservation). Only when the total genuinely exceeds the
// budget does anything get reduced, via water-filling (latest artifact
// weighted to win ties) plus a heading/sentence-aware digest instead of a
// raw slice.
//
// HZ-434: `reserveChars` comes off the budget only when the total does not
// fit — room for the Truncation notice Verify & report gets. The budget
// itself is never raised. A truncated entry carries the bytes of its full
// and kept text, so the notice can say how many bytes were cut.
export function budgetArtifacts(rows, { reserveChars = 0 } = {}) {
  if (rows.length === 0) return []
  const totalChars = rows.reduce((sum, r) => sum + r.artifact.length, 0)
  logArtifactBudgetUsage(totalChars, totalChars > TOTAL_ARTIFACT_BUDGET_CHARS)
  return allocateBudget(rows, reserveChars)
}

function allocateBudget(rows, reserveChars) {
  const lengths = rows.map((r) => r.artifact.length)
  const totalChars = lengths.reduce((sum, len) => sum + len, 0)
  if (totalChars <= TOTAL_ARTIFACT_BUDGET_CHARS) {
    return rows.map((row) => ({
      label: STEPS[row.step_index]?.label || `step ${row.step_index}`,
      content: row.artifact,
      truncated: false,
      stepIndex: row.step_index,
    }))
  }
  const weights = rows.map((_, i) => (i === rows.length - 1 ? LATEST_ARTIFACT_WEIGHT : 1))
  const caps = allocateCaps(lengths, weights, Math.max(TOTAL_ARTIFACT_BUDGET_CHARS - reserveChars, 0))
  return rows.map((row, i) => {
    const full = row.artifact
    const cap = caps[i]
    const truncated = full.length > cap
    const label = STEPS[row.step_index]?.label || `step ${row.step_index}`
    if (!truncated) return { label, content: full, truncated, stepIndex: row.step_index }
    const { kept, marker } = digestParts(full, cap)
    return {
      label,
      content: `${kept}\n\n${marker}`,
      truncated,
      stepIndex: row.step_index,
      fullBytes: Buffer.byteLength(full, 'utf8'),
      keptBytes: Buffer.byteLength(kept, 'utf8'),
    }
  })
}

// HZ-801: the full URL of a step's artifact page (app.js's ARTIFACT_ROUTE).
// UI_URL never ends in a slash (config.js strips it). HO-850: a sub-step
// run's page is the same route with ?substep=<id>.
export function artifactUrl(itemId, stepIndex, substepId = null) {
  const query = substepId == null ? '' : `?substep=${encodeURIComponent(substepId)}`
  return `${UI_URL}/api/items/${itemId}/artifacts/${stepIndex}${query}`
}

// HO-850: the `substep` field of a sub-step run's farm task — the snapshot's
// id, label and output — or null for a global run, whose body is unchanged.
// A design sub-step also names the canvas its last round made, so the farm
// updates that canvas rather than starting another (domain/js/designCanvas.js).
// HZ-938: a Studio canvas or a Claude Design project — the farm keeps only the
// one its own tool can update. A Horizon page needs no link: there is one per
// item, and the farm reads its rounds from its own slot.
export function substepTaskField(item, stepIndex, substepId) {
  if (substepId == null) return null
  const sub = substepsOf(item).find((s) => s.id === substepId && s.anchor === stepIndex)
  if (!sub) return null
  const field = { id: sub.id, label: sub.label, output: sub.output ?? null }
  // HZ-972: the farm composes the sub-step's persona into its prompt. Only
  // set when the snapshot names one, so every other body is unchanged.
  if (sub.persona) field.persona = sub.persona
  if (sub.output === 'design') {
    const previous = latestDesign(substepDoneRuns(item.id, stepIndex, sub.id), LINKED_DESIGN_TOOLS)
    if (previous) field.previous_canvas_url = previous.url
  }
  return field
}

// HO-851: the design fields of a farm task, or {} — so every other task's body
// is unchanged. The anchor's own run of an item with a design sub-step is
// asked for the design_needed verdict; a design run is told its round and its
// brief (the send-back note, the override reason or the verdict line).
// HZ-1045: except a ui-only design sub-step's anchor — the `ui` flag is the
// classification, so it is not asked a second time.
export function designTaskFields(item, stepIndex, substepId) {
  const sub = designSubstepOf(item, stepIndex)
  if (!sub) return {}
  if (substepId == null) return isUiOnly(sub, item) ? {} : { design_verdict: true }
  if (substepId !== sub.id) return {}
  // HZ-996: plus the item's parent Plan, when it has one, so the design agent
  // builds on the Plan's design. Only a design run carries it.
  const plan = spawnParentPlan(item.id)
  return {
    design_round: { n: nextRound(item.id, sub.id), brief: readPending(item)?.brief ?? NOT_STATED },
    ...(plan ? { parent_plan: plan } : {}),
  }
}

// HO-851: where the item goes once a run on its design sub-step's anchor
// finished — the one helper both completion sites (completeFarmRun and
// runMockStep) call. Returns true when it moved the item, false when the run
// has nothing to do with a design sub-step and the caller completes as
// before.
//   - The anchor's own run: its artifact's verdict skips the sub-step (`no`
//     with a reason: a skip round, no run, the item walks on) or enters it
//     (anything else; a missing or unreadable verdict is logged, never
//     skipped).
//   - A design run: its round is stored, and the item goes straight back to
//     the gate it was sent back from when "Set guardrails" need not re-run
//     (designRounds.js returnTarget), else walks on.
// HZ-976: where it walks on to is the next opening sub-step at the anchor
// (openingSubsteps.js), when there is one, instead of the next step. With
// none — every design-only item — every write is as it was; a gate's
// returnTarget still wins over it, so a send-back round does not re-run the
// sub-steps after it.
export function completeDesignSubstep(id, run, artifactMd, artifacts = null) {
  const item = getItem(id)
  const sub = item && run ? designSubstepOf(item, run.step_index) : null
  if (!sub || item.cursor !== run.step_index) return false
  const after = nextOpeningSubstep(item, sub.id)
  const onward = after
    ? { to: item.cursor, fields: { substep_cursor: after.id, substep_pending_json: null } }
    : { to: nextCursor(item), fields: { substep_cursor: null, substep_pending_json: null } }
  if (run.substep_id == null) {
    if (item.substep_cursor != null) return false
    const entry = isUiOnly(sub, item) ? uiDesignEntry(item) : decideDesignEntry(artifactMd)
    if (entry.action === 'skip') {
      const moved = after ? enterPastDesign(id, item.cursor, sub, after) : writeStepCompletion(id, onward.to, onward.fields)
      if (moved.error) return true
      recordRound(id, sub.id, { kind: 'skip', brief: entry.reason, who: 'Horizon' })
      addEvent(id, { who: 'Horizon', text: `Skipped “${sub.label}”: ${entry.reason}`, color: '#5E6A75', initials: 'HZ' })
      if (after) noteSubstepEntered(id, after)
      return true
    }
    const moved = writeStepCompletion(id, run.step_index, {
      substep_cursor: sub.id,
      substep_pending_json: encodePending({ brief: entry.brief, kind: 'run' }),
    })
    if (moved.error) return true
    addEvent(id, {
      who: 'Horizon',
      text: entry.unreadable
        ? `“${sub.label}” runs: the design_needed verdict is missing or unreadable (${entry.unreadable}) — it never skips on a guess`
        : `“${sub.label}” runs: ${entry.brief}`,
      color: entry.unreadable ? '#9C333E' : '#5E6A75',
      initials: 'HZ',
    })
    return true
  }
  if (run.substep_id !== sub.id || currentDesignSubstep(item)?.id !== sub.id) return false
  const pending = readPending(item)
  const forced = pending?.kind === 'forced'
  const back = returnTarget(item)
  const { to, fields } = back != null ? { to: back, fields: { substep_cursor: null, substep_pending_json: null } } : onward
  // No design tool on the box: the round is a skip, so the gate can approve
  // without a canvas instead of the item pausing.
  const noTool = parseNoToolLine(artifactMd)
  if (noTool) {
    const moved = writeStepCompletion(id, to, fields)
    if (moved.error) return true
    recordRound(id, sub.id, { kind: 'skip', runId: run.id, brief: noTool, who: 'Horizon' })
    addEvent(id, { who: 'Horizon', text: `Skipped “${sub.label}”: ${noTool}`, color: '#5E6A75', initials: 'HZ' })
    if (back == null && after) noteSubstepEntered(id, after)
    return true
  }
  // HZ-1045: the `ui` label came off while the round ran. The round is not
  // cancelled; it is stored as a skip, so the gate asks for no canvas.
  if (!forced && isUiOnly(sub, item) && !item.ui) {
    const moved = writeStepCompletion(id, to, fields)
    if (moved.error) return true
    const brief = `ui label removed while the design ran: ${item.ui_reason || NO_REASON_TEXT}`
    recordRound(id, sub.id, { kind: 'skip', runId: run.id, brief, who: 'Horizon' })
    addEvent(id, { who: 'Horizon', text: `Skipped “${sub.label}”: ${brief}`, color: '#5E6A75', initials: 'HZ' })
    if (back == null && after) noteSubstepEntered(id, after)
    return true
  }
  const moved = writeStepCompletion(id, to, fields)
  if (moved.error) return true
  const design = designProvenance(artifacts, artifactMd)
  if (design.problem) {
    addEvent(id, { who: 'Horizon', text: `did not record which tool drew “${sub.label}”: ${design.problem}`, color: '#DFA200', initials: 'HZ' })
  }
  if (design.tool === 'html' && artifacts?.design_page !== undefined) {
    const recorded = recordDesignPageRound(run.id, item, artifacts.design_page)
    if (recorded.error) {
      addEvent(id, { who: 'Horizon', text: `did not record the design page from “${sub.label}”: ${recorded.error}`, color: '#DFA200', initials: 'HZ' })
    }
  }
  recordRound(id, sub.id, {
    kind: forced ? 'forced' : 'run',
    runId: run.id,
    brief: pending?.brief || NOT_STATED,
    whatChanged: parseWhatChanged(artifactMd) ?? NOT_STATED,
    overrideReason: forced ? (pending?.overrideReason ?? null) : null,
    designTool: design.tool,
    designSystem: design.system,
    fallbackFrom: design.fallbackFrom,
    designSkipped: design.skipped,
    who: pending?.who ?? 'Horizon',
  })
  if (design.skipped.length) {
    const skips = design.skipped.map((code) => `${TOOL_LABEL[SKIP_TEXT[code].tool]} (${SKIP_TEXT[code].text})`).join(', ')
    addEvent(id, { who: 'Horizon', text: `“${sub.label}”: drawn with ${TOOL_LABEL[design.tool]}; skipped ${skips}`, color: '#5E6A75', initials: 'HZ' })
  } else if (design.fallbackFrom) {
    addEvent(id, { who: 'Horizon', text: `“${sub.label}”: ${FALLBACK_TEXT[design.fallbackFrom]}`, color: '#5E6A75', initials: 'HZ' })
  }
  if (back != null) {
    addEvent(id, {
      who: 'Horizon',
      text: `“${sub.label}” finished — back to “${STEPS[back].label}”; “${STEPS[GUARDRAILS_STEP_INDEX].label}” inputs are unchanged, so it does not re-run`,
      color: '#5E6A75',
      initials: 'HZ',
    })
  } else if (after) {
    noteSubstepEntered(id, after)
  }
  return true
}

// HZ-1045: a ui-only design sub-step's entry, decided by the item's `ui`
// flag instead of a design_needed verdict — decideDesignEntry's shape.
function uiDesignEntry(item) {
  if (!item.ui) return { action: 'skip', reason: NOT_UI_WORK_REASON }
  return { action: 'run', brief: item.ui_reason ? `Marked as UI work: ${item.ui_reason}` : 'Marked as UI work (no reason given)' }
}

// HZ-1045: "Define the outcome" answered `ui_change: true` — the agent sets
// the flag (never clears it), then mirrors it to the issue's label, best
// effort and not awaited: the row is already what dispatch reads, and the
// sync keeps an agent's flag until it sees the label. The tracker call is
// wrapped so a placeholder that throws synchronously (an sl adapter) cannot
// break the run's completion. Anything but a real `true` changes nothing.
function applyAgentUiChange(item, run, artifacts, who) {
  if (artifacts?.ui_change !== true || run.substep_id != null || STEPS[run.step_index]?.label !== DEFINE_OUTCOME_LABEL) return
  const reason = typeof artifacts.ui_reason === 'string' ? artifacts.ui_reason.slice(0, UI_REASON_MAX_CHARS) : null
  const result = applyUiChange(item.id, { ui: true, source: 'agent', reason, who })
  if (!result.changed || !hasGithubIssue(item)) return
  Promise.resolve()
    .then(() => forRepo(item.repo).tracker.setUiLabel(item, true))
    .catch((err) =>
      addEvent(item.id, {
        who: 'Horizon',
        text: `could not add the ui label to the issue (${err?.message || 'unknown error'}); the item is still UI work`,
        color: '#DFA200',
        initials: 'HZ',
      }),
    )
}

// HZ-976: a skipped design at an anchor with more opening sub-steps. The item
// enters the next one through the design sub-step — the only one an anchor
// with a design may enter (moveItem.js completionAllowed) — in one
// transaction, so it is never left at the design sub-step.
function enterPastDesign(id, anchor, design, after) {
  const fields = (sub) => ({ substep_cursor: sub.id, substep_pending_json: null })
  let moved = null
  try {
    db.transaction(() => {
      moved = writeStepCompletion(id, anchor, fields(design))
      if (!moved.error) moved = writeStepCompletion(id, anchor, fields(after))
      if (moved.error) throw new Error(moved.error)
    })()
  } catch (err) {
    if (!moved?.error) throw err
  }
  return moved
}

// HZ-976: the other opening sub-steps (golden_cases, artifact), for a run
// completeDesignSubstep left alone — both completion sites (completeFarmRun
// and runMockStep) call it next. Each is always entered, in snapshot order
// (openingSubsteps.js), and runs with its own persona (substepTaskField).
// Returns true when it moved the item into the next one, false when the
// caller walks on as before: after the last one, or for a run with no
// opening sub-step after it. An anchor with a design is the design helper's
// to leave: it hands on to the next sub-step itself.
export function completeOpeningSubstep(id, run) {
  const item = getItem(id)
  if (!item || !run || item.cursor !== run.step_index) return false
  const design = designSubstepOf(item, run.step_index)
  if (design && (run.substep_id == null || run.substep_id === design.id)) return false
  const next = nextOpeningSubstep(item, run.substep_id ?? null)
  if (!next) return false
  // The anchor's run while the item is already at a sub-step, or a run of a
  // sub-step the item is no longer at: not this run's to decide.
  if (run.substep_id == null ? item.substep_cursor != null : currentSubstep(item)?.id !== run.substep_id) return false
  const moved = writeStepCompletion(id, item.cursor, { substep_cursor: next.id, substep_pending_json: null })
  if (moved.error) return true
  noteSubstepEntered(id, next)
  return true
}

function noteSubstepEntered(id, sub) {
  addEvent(id, { who: 'Horizon', text: `“${sub.label}” runs after “${STEPS[sub.anchor].label}”`, color: '#5E6A75', initials: 'HZ' })
}

// HZ-938: the tools whose link the next round is sent back to update.
export const LINKED_DESIGN_TOOLS = Object.freeze(['studio', 'claude'])
const DESIGN_SYSTEM_RE = /^[a-z0-9-]{1,40}$/

// HZ-938: which tool drew a design run's round, from the farm's
// `artifacts.design` ({ tool, system, fallback_from, skipped? }), checked
// against the artifact's own first line: { tool, system, fallbackFrom,
// skipped } with nulls for an older farm's result, plus `problem` naming why
// a value sent was dropped. Card text is never taken from the farm
// (domain/js/designCanvas.js FALLBACK_TEXT, SKIP_TEXT and TOOL_LABEL are the
// card's words). HZ-1033: `skipped` keeps only each skip's code — the farm's
// reason text is never stored — and a list that is not the waterfall's own
// shape rejects the round's provenance whole.
export function designProvenance(artifacts, artifactMd) {
  const none = { tool: null, system: null, fallbackFrom: null, skipped: [] }
  const design = artifacts?.design
  if (design === undefined || design === null) return none
  if (typeof design !== 'object' || Array.isArray(design)) return { ...none, problem: 'not an object' }
  const tool = Object.hasOwn(design, 'tool') ? design.tool : null
  if (!DESIGN_TOOLS.includes(tool)) return { ...none, problem: 'unknown tool' }
  const system = Object.hasOwn(design, 'system') ? design.system : null
  if (typeof system !== 'string' || !DESIGN_SYSTEM_RE.test(system)) return { ...none, problem: 'bad design system' }
  const from = Object.hasOwn(design, 'fallback_from') ? design.fallback_from : null
  if (from !== null && (tool !== 'html' || !Object.hasOwn(FALLBACK_TEXT, from))) return { ...none, problem: 'bad fallback_from' }
  if (parseDesignLine(artifactMd)?.tool !== tool) return { ...none, problem: `the artifact's first line is not a ${TOOL_LABEL[tool]} link` }
  const skipped = designSkippedCodes(Object.hasOwn(design, 'skipped') ? design.skipped : null, tool, from)
  if (skipped === null) return { ...none, problem: 'bad skipped' }
  return { tool, system, fallbackFrom: from, skipped }
}

// A waterfall round's skip codes, in order, or null when the list is not one
// the waterfall could make: each entry a known code for its own tool, tools in
// DESIGN_WATERFALL order, none repeated, all before the round's own tool, and
// a Horizon page round's fallback_from the first tool skipped.
function designSkippedCodes(list, tool, from) {
  if (list === null || list === undefined) return []
  if (!Array.isArray(list) || list.length > DESIGN_WATERFALL.length - 1) return null
  const codes = []
  let last = -1
  for (const entry of list) {
    const code = entry && typeof entry === 'object' && Object.hasOwn(entry, 'code') ? entry.code : null
    if (typeof code !== 'string' || !Object.hasOwn(SKIP_TEXT, code) || entry.tool !== SKIP_TEXT[code].tool) return null
    const at = DESIGN_WATERFALL.indexOf(entry.tool)
    if (at <= last || at >= DESIGN_WATERFALL.indexOf(tool)) return null
    last = at
    codes.push(code)
  }
  if (codes.length && tool === 'html' && from !== SKIP_TEXT[codes[0]].tool) return null
  return codes
}

// HZ-434: Verify & report is told when its evidence was cut — which section,
// how many bytes, and where the whole text is — and to say so in its summary.
export const TRUNCATION_NOTICE_LABEL = 'Truncation notice'
export const TRUNCATION_NOTICE_MAX_CHARS = 1500
export const TRUNCATION_NOTICE_INSTRUCTION =
  'Say in your summary that this input was truncated, and name the section.'

// The notice for the cut entries of `budgeted`, or null when nothing was cut.
// Never longer than TRUNCATION_NOTICE_MAX_CHARS: past it, the remaining
// sections are counted, not listed.
export function buildTruncationNotice(itemId, budgeted) {
  const cut = budgeted.filter((b) => b.truncated)
  if (cut.length === 0) return null
  const head =
    `## ${TRUNCATION_NOTICE_LABEL}\n` +
    `Some of your input was cut to fit the ${TOTAL_ARTIFACT_BUDGET_CHARS}-char context budget. ` +
    'Judge only what is shown.\n'
  const tail = `\n${TRUNCATION_NOTICE_INSTRUCTION}\n`
  const fmt = (n) => n.toLocaleString('en-US')
  const bullets = cut.map((b) => {
    const where =
      b.stepIndex === EXECUTE_STEP_INDEX
        ? `the whole log is \`GET /api/items/${itemId}/job/log?format=text\` and the farm file on its \`Full log:\` line`
        : `the whole artifact is \`GET /api/items/${itemId}/artifacts/${b.stepIndex}\``
    return `- **${b.label}**: cut ${fmt(b.fullBytes - b.keptBytes)} of ${fmt(b.fullBytes)} bytes; ${where}.`
  })
  let body = ''
  const more = (n) => (n > 0 ? `- ...and ${n} more section(s) cut.\n` : '')
  for (let i = 0; i < bullets.length; i++) {
    // Room for this bullet and, should the next not fit, the count line.
    if ((head + body + bullets[i] + '\n' + more(bullets.length - i - 1) + tail).length > TRUNCATION_NOTICE_MAX_CHARS) {
      body += more(bullets.length - i)
      break
    }
    body += `${bullets[i]}\n`
  }
  return { label: TRUNCATION_NOTICE_LABEL, content: `${head}${body}${tail}` }
}

// Verify & report's inputs: the budgeted artifacts, with the notice first when
// anything was cut. The notice plus every artifact (markers included) fits
// TOTAL_ARTIFACT_BUDGET_CHARS: the reserve grows until it does.
export function budgetVerifyInputs(itemId, rows) {
  let reserveChars = TRUNCATION_NOTICE_MAX_CHARS
  let budgeted = budgetArtifacts(rows, { reserveChars })
  for (;;) {
    const notice = buildTruncationNotice(itemId, budgeted)
    if (!notice) return { budgeted, notice }
    const total = notice.content.length + budgeted.reduce((sum, b) => sum + b.content.length, 0)
    if (total <= TOTAL_ARTIFACT_BUDGET_CHARS || reserveChars >= TOTAL_ARTIFACT_BUDGET_CHARS) return { budgeted, notice }
    reserveChars += total - TOTAL_ARTIFACT_BUDGET_CHARS
    budgeted = allocateBudget(rows, reserveChars)
  }
}

// HZ-771: Verify & report reads the Run plan and this attempt's Execute log as
// files the farm writes (farm/verify_evidence.py), never through the budget.
export const VERIFY_EVIDENCE_STEP_INDEXES = [RUN_PLAN_STEP_INDEX, EXECUTE_STEP_INDEX]

// Exported for tests. Takes the evidence rows out of `rows`: `evidence` holds
// each one's stored artifact whole, `rest` is every other row, in order.
export function splitVerifyEvidence(rows) {
  const evidence = []
  const rest = []
  for (const row of rows) {
    if (VERIFY_EVIDENCE_STEP_INDEXES.includes(row.step_index)) {
      evidence.push({ label: STEPS[row.step_index].label, stepIndex: row.step_index, content: row.artifact })
    } else {
      rest.push(row)
    }
  }
  return { evidence, rest }
}

// Exported for tests. `step.requires` (domain/steps.json) names prior
// steps this step cannot review without in full. Returns one entry per
// required label whose budgeted artifact was truncated — empty when every
// required input is suppliable whole (including when the step has no
// `requires` at all, which is most steps). HZ-383: each label resolves in the
// item's own kind, so a Task step's `requires` never names a change row.
export function missingRequiredInputs(step, rows, budgeted, kind = 'change') {
  return (step.requires || [])
    .map((label) => {
      const reqIndex = kindStepIndex(label, kind)
      const entry = budgeted.find((b) => b.stepIndex === reqIndex)
      if (!entry?.truncated) return null
      const row = rows.find((r) => r.step_index === reqIndex)
      return { label, fullLen: row.artifact.length, gotLen: entry.content.length }
    })
    .filter(Boolean)
}

let farm = { status: 'running', since: new Date().toISOString(), runStates: {} }

// HZ-717: whether the last farm call got an answer. Kept outside `farm`
// because startRealFarm() replaces that object wholesale. It is learned only
// from calls the server already makes (run-state polls, dispatch, the log
// tail) — never from a poll of its own — so it can lag while nothing calls the
// farm. Deliberately separate from Farm health's own probe (farmHealth.js):
// the two may briefly disagree, and that is fine for a display-only signal.
let farmReachable = true

function markFarmReachable(next) {
  if (farmReachable === next) return
  farmReachable = next
  notifyChange()
}

// A network-level failure, as fetch reports it (and farmHttpRequest fakes it).
// Any other TypeError is a bug or a bad FARM_URL, not an outage.
function isFarmNetworkFailure(err) {
  return err?.name === 'TypeError' && err.message === 'fetch failed'
}

export function getFarmState() {
  // An allowlist: runStates is an internal cache for store.js (via
  // registerRunStateProvider), and farm.error is the raw farm error text —
  // neither belongs in the snapshot the browser sees (HZ-717).
  return {
    status: farm.status,
    since: farm.since,
    projectId: farm.projectId ?? null,
    activeProjectId: getActiveProjectId(),
    reachable: farmReachable,
  }
}

// ---- queued vs running (HZ-54) ----
// The board showed every dispatched step as "in progress" whether an agent
// was actually working on it or it was just sitting in the farm's queue.
// The farm now reports a small state vocabulary ({state, reason} — never a
// tmux session name) per run_id via POST /runs/status, polled here on an
// interval independent of the request path so snapshot()/listItems() stay
// synchronous. Cached on `farm.runStates`, keyed by step_run.id (string).
// How often to retry reaching a farm we have lost contact with.
const FARM_RECOVERY_POLL_MS = Number(process.env.FARM_RECOVERY_POLL_MS || 15_000)
const RUN_STATE_POLL_MS = Number(process.env.FARM_RUN_STATE_POLL_MS || 4000)
let runStatePollInFlight = false

// Exported for tests: normally driven by the setInterval in init(), below.
export function pollRunStates() {
  if (runStatePollInFlight) return Promise.resolve() // don't let a slow farm response overlap the next tick
  const active = db.prepare("SELECT id FROM step_run WHERE status = 'active'").all()
  if (active.length === 0) {
    farm.runStates = {}
    farm.runStatesAt = Date.now()
    return Promise.resolve()
  }
  runStatePollInFlight = true
  const polled = farm
  return farmFetch('/runs/status', { run_ids: active.map((r) => String(r.id)) })
    .then((data) => {
      farm.runStates = data.states || {}
      // HZ-1079: only a successful reply, for the farm it was asked of, is
      // fresh. A failed poll leaves this old, so the queue watchdog reads it
      // as stuck; startRealFarm()'s new `farm` object starts with none.
      if (farm === polled) farm.runStatesAt = Date.now()
      notifyChange()
    })
    .catch(() => {}) // fail soft: an unreachable/old/slow farm just leaves the last-known cache in place
    .finally(() => {
      runStatePollInFlight = false
    })
}

// e2e only, wired behind TEST_HOOKS_ENABLED in app.js: the e2e suite runs
// with no real farm daemon, so pollRunStates() never has anything to poll.
// This lets a spec seed farm.runStates directly, exactly the shape a real
// /runs/status reply would populate, so the board's queued/running rendering
// gets real end-to-end coverage without standing up a fake farm process.
// HZ-1079: `extra` carries a queued run's `lane` and `position`; HZ-1078: and
// its `hold`. A seeded state is as fresh as a real reply.
export function setRunStateForTest(runId, state, reason = null, extra = {}) {
  farm.runStates = { ...farm.runStates, [String(runId)]: { state, reason, ...extra } }
  farm.runStatesAt = Date.now()
  notifyChange()
}

// HZ-1078: farmd's /runs/status names a run it holds back because the check
// queue is full with this `hold` (farm/farmd.py CHECK_CAPACITY_HOLD). Such a
// run is waiting by design, so the queue watchdog never fails it as never
// picked up (queueWaitVerdict). Only a fresh answer counts.
export const CHECK_CAPACITY_HOLD = 'check_capacity'

// e2e only (HZ-717), same wiring: the suite has no farm, so this is how a spec
// shows the item page's "farm isn't reachable" banner and clears it again.
export function setFarmReachableForTest(reachable) {
  markFarmReachable(reachable)
}

// e2e only (HZ-154), same wiring and same reasoning as the hook above: the
// suite has no farm daemon, so the scoped conflict path's whole visible
// outcome — the item coming back to the Accept gate resolved, with the
// activity feed naming the files, the hunks and the scoped verdict, and the
// implement step's attempt count sitting still — would otherwise be covered
// only below the UI. This queues ONE canned /conflicts/resolve reply for the
// next resolveConflicts() call, in place of the farmd round trip.
//
// It stubs farmd's ANSWER, never the trigger or the gate: the click, the
// session, the PIN, the escalation path and every guard clause in
// resolveConflicts() all still run exactly as they do in production. Left
// null unless a spec sets it, and the route that sets it exists only when
// HORIZON_TEST_HOOKS=1, which production never sets.
let cannedConflictReply = null

export function setConflictReplyForTest(reply) {
  cannedConflictReply = reply
}

function takeCannedConflictReply() {
  const reply = cannedConflictReply
  cannedConflictReply = null
  return reply
}

// ---- real farm (farm/ Python daemon) plumbing ----

// Every farm call is bounded — a hung farmd (network partition, a deadlocked
// git/test subprocess it never gets to) must not hang the caller forever.
// Most routes here just write a queue file or read in-memory state, so the
// default is generous only in the "should never realistically be hit" sense;
// /conflicts/resolve is the one call that legitimately runs long (a real git
// merge plus the target repo's own test suite) and passes its own timeout,
// sized the same as the implement step's own execution budget below.
const DEFAULT_FARM_FETCH_TIMEOUT_MS = 30_000

// HZ-221: Node's built-in fetch (undici) gives up after 300s waiting for
// response headers, whatever our AbortController says — and farmd answers
// /conflicts/resolve only once the repo's whole suite has run. A call allowed
// to wait at least that long goes via node:http instead, which has no header
// ceiling; every shorter call stays on fetch, unchanged.
export const FARM_FETCH_HEADER_CEILING_MS = 300_000
let farmFetchHeaderCeilingMs = FARM_FETCH_HEADER_CEILING_MS

// Test-only: lowers the ceiling so a test can cross it in milliseconds rather
// than waiting out the real 300s. null restores the default. Nothing under
// src/ calls this (farm-fetch-long-call.test.mjs pins that).
export function setFarmFetchHeaderCeilingForTest(ms) {
  farmFetchHeaderCeilingMs = ms == null ? FARM_FETCH_HEADER_CEILING_MS : ms
}

export function farmFetchTransport(timeoutMs) {
  return timeoutMs < farmFetchHeaderCeilingMs ? 'fetch' : 'http'
}

// A minimal fetch-shaped request over node:http(s), for farmFetch's long
// calls. It deliberately fakes fetch's own failures — an AbortError on
// timeout, TypeError('fetch failed') on a network error — so farmFetch's
// catch and every caller see exactly what they see from fetch. Unlike fetch,
// whose abort timer stops once headers arrive, timeoutMs here bounds the
// whole exchange, body included: it is the only limit, and on expiry the
// request and its socket are destroyed. agent: false leaves no keep-alive
// socket behind.
function farmHttpRequest(url, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const fail = (err) => settle(reject, new TypeError('fetch failed', { cause: err }))
    const { protocol } = new URL(url)
    const req = (protocol === 'https:' ? https : http).request(url, { method, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', fail)
      res.on('end', () => {
        const status = res.statusCode
        const text = Buffer.concat(chunks).toString('utf8')
        settle(resolve, { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) })
      })
    })
    timer = setTimeout(() => {
      settle(reject, new DOMException('This operation was aborted', 'AbortError'))
      req.destroy()
    }, timeoutMs)
    req.on('error', fail)
    req.on('close', () => fail(new Error('socket closed before the response completed')))
    req.end(body)
  })
}

export async function farmFetch(path, body, { timeoutMs = DEFAULT_FARM_FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const url = `${FARM_URL}${path}`
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
  const viaFetch = farmFetchTransport(timeoutMs) === 'fetch'
  const controller = viaFetch ? new AbortController() : null
  const timer = viaFetch ? setTimeout(() => controller.abort(), timeoutMs) : null
  let res
  try {
    res = viaFetch
      ? await fetch(url, { ...init, signal: controller.signal })
      : await farmHttpRequest(url, { ...init, timeoutMs })
  } catch (err) {
    // A timeout means slow, not down: it leaves the reachable flag alone.
    if (err.name === 'AbortError') throw new Error(`farm request to ${path} timed out after ${timeoutMs}ms`)
    if (isFarmNetworkFailure(err)) markFarmReachable(false)
    throw err
  } finally {
    clearTimeout(timer)
  }
  // Any HTTP reply, a refusal included, means the farm answered.
  markFarmReachable(true)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `farm returned ${res.status} for ${path}`)
    // Callers that must tell one farm refusal from another (HZ-188: a busy
    // item vs a paused farm, both 409) read these, never the message text.
    err.status = res.status
    err.code = data.error
    throw err
  }
  return data
}

// Live log tail for a farm run (HZ-5): farmd serves the tmux pipe-pane
// mirror, paged by byte offset. Returns { status, data } so the route can
// pass the farm's own status (200/404) through; throws when the farm itself
// is unreachable.
export async function fetchRunLog(runId, offset = 0) {
  let res
  try {
    res = await fetch(`${FARM_URL}/runs/${runId}/log?offset=${encodeURIComponent(offset)}`)
  } catch (err) {
    if (isFarmNetworkFailure(err)) markFarmReachable(false)
    throw err
  }
  markFarmReachable(true)
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// HZ-1063: the end of a run's log, for the project agent's log-tail read.
// farmd reads the last `tailBytes` (capped at its own read cap) and says
// where that read started in `start`. Same shape and failure as fetchRunLog.
export async function fetchRunLogTail(runId, tailBytes = 65536) {
  let res
  try {
    res = await fetch(`${FARM_URL}/runs/${runId}/log?tail=${encodeURIComponent(tailBytes)}`)
  } catch (err) {
    if (isFarmNetworkFailure(err)) markFarmReachable(false)
    throw err
  }
  markFarmReachable(true)
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// ---- HZ-92: mechanical merge-conflict resolution ----
// A PR whose only problem is a mechanical merge conflict (renames, a
// deletion, non-overlapping edits — HZ-83's PR #90 was exactly this) does
// not need a full implement cycle. farmd's /conflicts/resolve is a plain
// `git merge` gated on the repo's own tests, no agent involved. On success
// this function deliberately touches NOTHING but the activity log — no
// step_run row, no cursor change — so the implement step's attempt count and
// every already-passed downstream step (review, the gate itself) are left
// exactly as they were. Any conflict this script can't be sure is correct
// (real overlapping edits, or a clean merge whose tests then fail) escalates
// through the exact same fallback the "send back to resolve conflicts"
// button already used before this existed: requestChanges to the implement
// step — so semantic conflicts are never auto-resolved and the Accept gate/
// PIN path is untouched either way.
//
// Deliberate pivot from the reviewed plan's auto-trigger design (a
// pollPrStates hook + registerConflictResolver + a conflict_resolution_run
// table, dispatching as soon as GitHub reports mergeable=false): the
// architecture review found that design's own required safety net — stale
// `active` row recovery after a farmd crash, which the unique
// (item_id, pr_head_sha) index would otherwise let permanently block retries
// on that commit — was never actually scheduled as work, plus an
// unresolved dedup race between poll ticks. This human-button trigger avoids
// both by construction: there is no row to go stale and no poll loop to race,
// because a run only ever starts in response to one explicit click, gated by
// the same Accept-gate PIN as every other gate action. The trade this makes
// is a bounded-but-long synchronous farmd call (real git merge + the repo's
// own test suite) instead of an async dispatch — FARM_CONFLICT_RESOLVE_TIMEOUT_MS
// (config.js) is what bounds that trade.
//
// HZ-154 adds a narrow middle path INSIDE the same call: farmd may now resolve
// the conflicted hunks themselves (deterministically where the two sides
// edited different lines of the hunk, otherwise with a tool-restricted agent)
// and review only the resolution delta, rather than escalating every
// overlapping edit to a full re-implementation plus a full re-review of the
// whole PR. Everything above
// still holds: one human click, no row, no poll loop, no step_run write, and
// the item only ever comes back to this gate for a human. The reasons below
// grew a code per way that path can refuse — Python's own list is
// farm/conflict_resolver.py's ESCALATION_REASONS, and
// orchestrator-conflict-reason-parity.test.mjs holds the two in sync.
export const CONFLICT_ESCALATION_REASONS = {
  merge_conflict: 'both branches changed the same lines — needs a human or a full implement cycle to resolve',
  tests_failed: "the merge applied cleanly but the repo's own tests failed afterward",
  branch_missing: 'the PR branch could not be found on the remote',
  push_rejected: 'the branch changed on GitHub while resolving — try again',
  conflict_too_large: 'too many conflicted files or lines for a scoped fix — needs a full implement cycle',
  conflict_unsupported: 'the conflict is a rename, a deletion or a binary clash — needs a full implement cycle',
  resolution_unsure: 'the resolution agent reported it could not be sure of the fix',
  resolution_out_of_scope: 'the resolution changed code outside the conflicted regions — rejected, nothing pushed',
  markers_remaining: 'conflict markers were still present after the resolution — rejected, nothing pushed',
  scoped_review_rejected: 'the scoped review of the resolution rejected it',
  scoped_checks_failed: "the conflicted hunks were resolved but the repo's own checks then failed",
}

// The success line for the scoped path: names the files and hunks that were
// resolved and the scoped review's verdict, so the event log answers "what
// exactly changed, and who said it was fine" without opening the PR.
function scopedResolutionText(pr, result) {
  const { strategy, hunks, paths = [] } = result.resolution || {}
  const review = result.review || {}
  const how = strategy === 'deterministic' ? 'both sides kept, no agent needed' : 'resolved by an agent'
  const verdict =
    review.reviewed === false
      ? review.summary || 'no agent review — the resolution used only parent lines'
      : `scoped review ${review.verdict === 'pass' ? 'passed' : 'failed'}: ${review.summary || 'no summary'}`
  return (
    `resolved ${hunks || 0} conflicted hunk(s) on PR #${pr} in ${paths.join(', ') || 'the PR branch'} (${how}) — ` +
    `${verdict} — no re-implementation and no re-review of the rest of the PR (${result.summary || 'pushed'})`
  )
}

// HZ-188: one resolver run per item. Each click used to start another farmd
// resolver in the same worktree, and they reset each other's merges. The
// item's 'resolve' gate_action row (HZ-216, store.js) is the server half of
// the guard (farmd's item_lock is the other, and holds on its own); it is also
// the item's visible progress — store.listItems() reads it as `conflictRun`
// and `gateAction`, so every tab, and a reloaded page, sees a run in progress.
// Persisted since HZ-216, so a restart neither forgets a run nor allows a
// second one; its lease (FARM_CONFLICT_RESOLVE_TIMEOUT_MS plus a margin) and
// the sweep in init() end a run nobody finished. resolveConflicts() is the
// only claimer, and its `finally` always moves the row out of `running`, so a
// timed-out or crashed call never leaves the item locked.
//
// state: running → resolved | escalated (sent back to implement, with the
// reason — including farmd unreachable or timed out) | failed (nothing ran
// and nothing was sent back — farmd reported another writer owns the item,
// this code threw, or the lease ran out).
export function getConflictRun(id) {
  return conflictRunOf(id)
}

const FARM_ITEM_BUSY_REASON = "another run is still using this item's workspace — nothing was started, try again once it finishes"
// HZ-256: a self-deploy stopped the resolver (deployDrain.js). Nothing was pushed.
const FARM_RESOLVE_CANCELLED_REASON = 'a deploy stopped this run before it pushed anything — try again'

// HZ-235: autoResolve.js starts this same run when main moves. Its options
// change only what is recorded: startedBy on the lock row, the lock's detail,
// and one `startedEvent` line written once the claim succeeds (never for a
// refused call). The button's route passes none of them.
export async function resolveConflicts(id, actor = 'You', { startedBy = 'human', detail = null, startedEvent = null } = {}) {
  const item = getItem(id)
  if (!item) return { error: 'not_found' }
  if (isClosed(item) || isAbandoned(item)) return { error: 'closed' }
  if (item.cursor !== ACCEPT_GATE_INDEX) return { error: 'not_at_accept_gate' }
  if (!item.repo || item.pr == null) return { error: 'no_pr' }
  // getItem() returns the raw work_item row (unlike store.listItems(), which
  // booleanizes this column for the UI) — 0 is "GitHub reports conflicts",
  // 1 is mergeable, NULL is unknown/not yet computed.
  if (item.pr_mergeable !== 0) return { error: 'not_conflicted' }
  if (!FARM_URL && cannedConflictReply === null) return { error: 'farm_unavailable' }
  // HZ-250: no new run while a self-deploy drains (same tick as the claim).
  if (isDeployBlocked()) return { error: DEPLOY_BLOCK_MESSAGE }
  const claim = claimGateAction(id, 'resolve', {
    detail: detail ?? `resolving conflicts on PR #${item.pr}`,
    timeoutMs: FARM_CONFLICT_RESOLVE_TIMEOUT_MS,
    startedBy,
  })
  if (!claim) return { error: 'resolve_in_progress' }
  if (startedBy === 'main_moved' && startedEvent) {
    addEvent(id, { who: 'Horizon', text: startedEvent, color: '#0E6E74', initials: 'HZ' })
  }

  // HZ-708: the item's newest run when the claim was taken. An escalation that
  // comes back after the item left the gate — even one that has since returned —
  // must not send fresh work back (see staleEscalationReason).
  const arrivalRunId = lastStepRunId(id)
  let outcome = { state: 'failed', reason: 'conflict resolution stopped unexpectedly' }
  try {
    const run = await runConflictResolution(id, item, actor, arrivalRunId)
    outcome = { state: run.state, reason: run.reason }
    return run.result
  } finally {
    finishGateAction(id, 'resolve', claim.token, outcome)
  }
}

// HZ-257: a farm report (implement artifacts, resolver reply) that names the
// exact pushed commit its checks passed on becomes a check_pass row. The repo
// is the item row's, never the payload's. A report without the fields, or a
// refused write, records nothing and changes nothing else.
function recordFarmCheckPass(item, report, source) {
  const sha = report?.[CHECKS_PASSED_SHA_KEY]
  if (sha === undefined || !item.repo) return
  recordCheckPass({ repo: item.repo, itemId: item.id, sha, finishedAt: report[CHECKS_FINISHED_AT_KEY], source })
}

function lastStepRunId(id) {
  return db.prepare('SELECT MAX(id) AS id FROM step_run WHERE item_id = ?').get(id)?.id ?? null
}

// HZ-708: why an escalation that just came back must not move the item, or
// null when the item still waits at Accept the code as it did when the claim
// was taken. Coming back to the gate always re-runs the implement and review
// steps, so a newer step_run means the item left and returned meanwhile.
function staleEscalationReason(id, arrivalRunId) {
  const gate = STEPS[ACCEPT_GATE_INDEX].label
  const now = getItem(id)
  if (!now) return 'the item is no longer on the board'
  if (isClosed(now)) return `the item is no longer waiting at ${gate} (it is closed)`
  if (isAbandoned(now)) return `the item is no longer waiting at ${gate} (it was abandoned)`
  if (now.merged_at) return `the item is no longer waiting at ${gate} (its PR has merged)`
  if (now.cursor !== ACCEPT_GATE_INDEX) {
    return `the item is no longer waiting at ${gate} (now at ${STEPS[now.cursor]?.label ?? 'another step'})`
  }
  if (lastStepRunId(id) !== arrivalRunId) return `the item left ${gate} and came back while the resolver ran`
  return null
}

// The resolver's escalation: send the item back to implement, unless it has
// moved on since the claim. The check and the send-back run in one tick, so
// nothing can move the item between them.
function escalate(id, item, reason, actor, arrivalRunId) {
  const stale = staleEscalationReason(id, arrivalRunId)
  if (stale) {
    addEvent(id, {
      who: 'Horizon',
      text: `ignored the conflict resolver's escalation on PR #${item.pr} (${reason}): ${stale} — nothing was sent back`,
      color: '#0E6E74',
      initials: 'RS',
    })
    const why = `escalation not applied: ${stale}`
    return { result: { error: 'stale_escalation', reason: why }, state: 'failed', reason: why }
  }
  requestChanges(id, 'Accept the code', `PR #${item.pr}: ${reason}`, actor)
  return { result: { ok: true, resolved: false, escalated: true, reason }, state: 'escalated', reason }
}

// The resolver call itself; returns { result, state, reason } — the route's
// reply plus the conflictRun outcome resolveConflicts() records.
async function runConflictResolution(id, item, actor, arrivalRunId) {
  const branch = `horizon/${id.toLowerCase()}`
  let result
  try {
    result =
      cannedConflictReply !== null
        ? takeCannedConflictReply()
        : await farmFetch(
            '/conflicts/resolve',
            { item: { id, repo: item.repo }, branch, ...checkCommandsField(item) },
            { timeoutMs: FARM_CONFLICT_RESOLVE_TIMEOUT_MS },
          )
  } catch (err) {
    // farmd's item_lock is held — another resolver or an implement/review
    // step owns the worktree. Not a failed resolution: nothing ran, so
    // nothing is sent back. Every other farm refusal (farm_not_running is
    // also a 409) keeps the escalation below.
    if (err.status === 409 && err.code === 'resolve_in_progress') {
      return { result: { error: 'resolve_in_progress' }, state: 'failed', reason: FARM_ITEM_BUSY_REASON }
    }
    // HZ-256: cancelled for a deploy — not an escalation either. The row is
    // already `interrupted`, so finishGateAction() below writes nothing.
    if (err.status === 409 && err.code === 'cancelled') {
      return { result: { error: 'cancelled' }, state: 'failed', reason: FARM_RESOLVE_CANCELLED_REASON }
    }
    return escalate(id, item, `automatic conflict resolution could not run (${err.message})`, actor, arrivalRunId)
  }

  // HZ-327: the resolver's flakes and per-test results, resolved or not.
  recordFlakes({ itemId: id, source: 'conflict_resolver', flakes: result?.flakes })
  recordTestRuns({ itemId: id, source: 'conflict_resolver', testRuns: result?.test_runs })

  if (result.resolved) {
    recordFarmCheckPass(item, result, 'conflict_resolver')
    // The mechanical text stays byte-identical: only farmd reporting
    // mode: 'scoped' switches to the richer line.
    addEvent(id, {
      who: 'Horizon',
      text:
        result.mode === 'scoped'
          ? scopedResolutionText(item.pr, result)
          : `resolved merge conflicts on PR #${item.pr} mechanically — no re-implementation needed (${result.summary || 'merged and pushed'})`,
      color: '#0E6E74',
      initials: 'RS',
    })
    return {
      result:
        result.mode === 'scoped'
          ? { ok: true, resolved: true, mode: 'scoped', review: result.review || null }
          : { ok: true, resolved: true },
      state: 'resolved',
      reason: null,
    }
  }

  const reason = CONFLICT_ESCALATION_REASONS[result.reason] || result.detail || 'conflict resolution could not complete automatically'
  return escalate(id, item, reason, actor, arrivalRunId)
}

function projectPayload(projectId) {
  const project = db.prepare('SELECT * FROM project WHERE id = ?').get(projectId)
  const repos = db.prepare('SELECT repo, prefix FROM project_repo WHERE project_id = ?').all(projectId)
  // HZ-697: no tenant token goes to the farm — for a tenant project farmd
  // resolves the project's own github_token_ref itself. HZ-758: the isolation
  // goes too, so farmd never clones a tenant project's repos as the farm user.
  return {
    project: { id: project.id, name: project.name, isolation: project.isolation },
    repos,
    token: project.isolation === 'tenant' ? null : getToken(),
  }
}

// HZ-1103: how often the farm is told every internal project's repos, so a
// repo added while farmd runs gets its hub without a restart. The repo-add
// route also calls syncFarmHubs at once; this is the backstop.
const HUB_SYNC_MS = Number(process.env.FARM_HUB_SYNC_MS || 300_000)

// HZ-1103: asks farmd to clone a hub for each internal project's GitHub repo
// that has none. farmd answers at once and clones in the background; it never
// restarts or stops a run for this. No token goes: farmd uses its own. Tenant
// projects are left out here and skipped by farmd too. Never throws.
export async function syncFarmHubs(log) {
  if (!FARM_URL) return null
  try {
    const rows = db
      .prepare(
        `SELECT p.id, p.name, p.isolation, r.repo FROM project p JOIN project_repo r ON r.project_id = p.id
         WHERE p.isolation IS NOT 'tenant' AND r.backend = ? ORDER BY p.id, r.id`,
      )
      .all(DEFAULT_BACKEND)
    const byProject = new Map()
    for (const row of rows) {
      if (!byProject.has(row.id)) {
        byProject.set(row.id, { project: { id: row.id, name: row.name, isolation: row.isolation }, repos: [] })
      }
      byProject.get(row.id).repos.push({ repo: row.repo })
    }
    return await farmFetch('/farm/hubs/sync', { projects: [...byProject.values()] }, { headers: { 'x-farm-secret': FARM_SHARED_SECRET } })
  } catch (err) {
    log?.warn(`hub sync: ${err.message}`)
    return null
  }
}

async function waitForFarmRunning() {
  const deadline = Date.now() + FARM_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const status = await farmFetch('/farm/status')
    if (status.status === 'running') return
    if (status.status === 'error') throw new Error(`farm failed to start: ${status.error}`)
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  throw new Error('farm did not become ready in time')
}

async function startRealFarm(projectId, log) {
  farm = { status: 'restarting', since: new Date().toISOString() }
  notifyChange()
  try {
    await farmFetch('/farm/start', projectPayload(projectId))
    await waitForFarmRunning()
    farm = { status: 'running', since: new Date().toISOString() }
    const resumed = resumeActiveItems()
    log?.info(`Farm up for project ${projectId}; resumed ${resumed} item(s)`)
  } catch (err) {
    log?.warn(`Farm start failed: ${err.message}`)
    farm = { status: 'error', error: err.message, since: new Date().toISOString() }
  }
  notifyChange()
}

// Called at boot and when the farm should exist but doesn't. farmd is started
// for the farm project (the concierge's, until HZ-209), never the board's, so
// switching the board can't restart it.
export function ensureFarm(log) {
  if (!FARM_URL) return
  const farmId = getFarmProjectId()
  if (!farmId || farm.status === 'restarting') return
  if (farm.status === 'running' && farm.projectId === farmId) return
  if (!getSetting('farm_project_id')) setSetting('farm_project_id', String(farmId))
  farm.projectId = farmId
  startRealFarm(farmId, log).then(() => {
    farm.projectId = farmId
  })
}

// HZ-207: a flag write. Enabling kicks the project's runnable items; disabling
// only stops new dispatch — nothing is cancelled, paused, re-queued or sent to
// the farm, in this project or any other. The farm project can't be disabled:
// the concierge is pinned to it until HZ-209.
export function setProjectEnabled(projectId, enabled, log) {
  if (!enabled && projectId === getFarmProjectId()) return { error: 'farm_project_cannot_be_disabled' }
  const written = writeProjectEnabled(projectId, enabled)
  if (written.error) return written
  if (enabled) {
    const kicked = kickProjectItems(projectId)
    log?.info(`Project ${projectId} enabled; kicked ${kicked} item(s)`)
  } else {
    log?.info(`Project ${projectId} disabled; its in-flight steps finish, no new ones start`)
  }
  return { ok: true, enabled: !!enabled }
}

// Kicks every runnable item in the project; returns how many. HZ-662: also
// called when a project's isolation fields change, so a hold clears at once.
export function kickProjectItems(projectId) {
  let kicked = 0
  for (const { id } of db.prepare('SELECT id FROM work_item WHERE project_id = ?').all(projectId)) {
    if (runnable(getItem(id))) {
      kick(id)
      kicked++
    }
  }
  return kicked
}

function resumeActiveItems() {
  let resumed = 0
  for (const { id } of db.prepare('SELECT id FROM work_item').all()) {
    const item = getItem(id)
    if (runnable(item)) {
      kick(id)
      resumed++
    }
  }
  return resumed
}

// Lets tests/e2e specs drive the mock review through the fail-then-retry-
// then-pass loop deterministically: fails the first N cycles (counted from
// work_item.review_cycle_count, the same counter the real cap enforcement
// reads), then passes. 0 (default) never fails.
const MOCK_REVIEW_FAIL_COUNT = Number(process.env.MOCK_REVIEW_FAIL_COUNT) || 0

const MOCK_QA_PASS = { verdict: 'pass', regression_tests_run: true, new_code_unit_coverage: true, e2e_test_present: true, findings: [] }

// HZ-448: the mock Draft items reply — a valid two-item draft in `repo`.
function mockPlanDraft(repo) {
  const draft = (id, title, dependsOn) => ({
    id,
    repo,
    title,
    outcome: `${title} (mock), so the plan's question is answered.`,
    metric: ['A test covers the change (mock).', 'The change ships behind no flag (mock).', 'The docs name the change (mock).'],
    guardrails: ['Nothing else changes (mock).', 'No new dependency (mock).', 'Every step is reversible (mock).'],
    depends_on: dependsOn,
    must_also_cover: [],
  })
  return {
    items: [draft('#1', 'Lay the groundwork', []), draft('#2', 'Build on the groundwork', ['#1'])],
    shared_guardrails: ['Nothing is filed before Approve & file (mock).'],
    open_questions: [{ question: 'Ship both items together? (mock)', recommended_answer: 'No: #2 waits for #1.' }],
  }
}

// HZ-770: the mock Run plan's block. Its one command proves every line of
// the item's metric, so a demo Task's Approve the run card shows no
// uncovered-line warning.
function mockRunPlanBlock(it) {
  const proof = criteriaLines(it?.metric).map((_, i) => ({ line: i + 1, command: 1 }))
  return { cwd: '.', commands: ['echo demo'], budget_minutes: 5, proof }
}

// The mock Run plan step's reply when no owner patch waits.
const mockRunPlan = (it) => ({
  summary: 'planned 1 command in the repo root with a 5 minute budget (mock)',
  artifact_md:
    '## Commands\n1. `echo demo` (mock)\n\n## Dry run\nExpected output: `demo` — described, never executed\n\n' +
    `## Run plan block\n\`\`\`json run-plan\n${JSON.stringify(mockRunPlanBlock(it))}\n\`\`\``,
})

// HO-851: the mock's seam for the design verdict. A real "Define how we
// measure success" writes its design_needed line into its artifact; the mock
// copies every such line a test seeded into the item's metric (none: no
// artifact, so the design sub-step runs). Only the mock reads them — the
// server's decision reads the step's artifact, as it does for the farm.
const METRIC_STEP_INDEX = requiredStepIndex('Define how we measure success')
function mockDesignVerdict(metric) {
  const lines = String(metric ?? '')
    .split('\n')
    .filter((text) => /design_needed\s*:/i.test(text))
    .map((text) => text.trim())
  return lines.length ? lines.join('\n') : null
}

// HZ-1045: the mock's seam for the `ui` classification, like
// mockDesignVerdict: a real "Define the outcome" asked for it replies
// `ui_change`; the mock copies a `ui_change: true — <reason>` line a test
// seeded into the item's outcome, and only when the task would have asked.
function mockUiChange(it) {
  if (!uiTaskFields(it, it.cursor, null).ui_verdict) return {}
  const line = String(it.desc ?? '')
    .split('\n')
    .map((text) => text.trim())
    .find((text) => /^ui_change\s*:\s*true\b/i.test(text))
  if (!line) return {}
  const reason = line.replace(/^ui_change\s*:\s*true\s*(?:[—:-]\s*)?/i, '').trim()
  return { ui_change: true, ...(reason ? { ui_reason: reason } : {}) }
}

// HO-851: the mock "Design the screens" round — no Studio canvas in demo mode.
// It names what changed from the round's brief, as a real round must.
function mockDesignRound(it) {
  const brief = readPending(it)?.brief ?? NOT_STATED
  return {
    summary: 'drew the screens (mock — no canvas in demo mode)',
    artifact_md: `Screens drawn (mock): no canvas in demo mode.\n\nwhat_changed: addressed “${brief.slice(0, 120)}” (mock)`,
  }
}

// HZ-976: the mock golden-cases round — one case, cited from MOCK_GOLDEN_SOURCE,
// in the fenced block a real round writes (domain/js/goldenCases.js).
export const MOCK_GOLDEN_SOURCE = 'mock-golden#case-1'
function mockGoldenRound() {
  const cases = [{ id: 'mock-case-1', inputs: { x: 1 }, measure: 'y', expected: 1, tolerance: { abs: 0 }, source: MOCK_GOLDEN_SOURCE }]
  return {
    summary: 'wrote one golden case (mock — demo mode)',
    artifact_md: `## Golden cases (mock)\n\n\`\`\`json golden-cases\n${JSON.stringify({ cases }, null, 2)}\n\`\`\``,
  }
}

// HZ-976: any other sub-step's mock — a summary only, never its anchor's patch.
function mockSubstepRound(it) {
  return { summary: `completed “${currentSubstep(it)?.label ?? 'the sub-step'}” (mock)` }
}

// Mock behavior per step label (HZ-117: keyed by label, not index — the
// pipeline's step identities are fixed, see domain/steps.json; an insertion
// elsewhere in STEPS must never repoint one of these at the wrong step).
// Returns { summary, patch? } where patch updates work_item fields, mimicking
// the artifacts each agent is supposed to produce.
export const MOCK_STEP_BEHAVIOR = {
  'Define the outcome': (it) => {
    const result = it.desc
      ? { summary: 'refined the outcome statement from the issue description', patch: {} }
      : { summary: 'drafted an outcome statement for gate review', patch: { desc: `Deliver: ${it.title}` } }
    // Propose the Eng specialist persona once; never re-propose over a set
    // value — it may be a human's choice (the server-side no-clobber is the
    // real guard). Only the Eng slot is proposed: the other agents' personas
    // default and the human picks them at the gate (same rule as the real PM
    // agent's, see farm/roles/pm.md).
    if (!it.personas?.[PRIMARY_PERSONA_AGENT]) {
      const persona = proposePersona(it, PRIMARY_PERSONA_AGENT)
      result.patch.personas = { [PRIMARY_PERSONA_AGENT]: persona }
      result.summary += ` — proposed the ${personaLabel(PRIMARY_PERSONA_AGENT, persona)} persona (confirm at the gate)`
    }
    if (Object.keys(result.patch).length === 0) delete result.patch
    return { ...result, ...mockUiChange(it) }
  },
  'Define how we measure success': (it) => {
    const result = it.metric
      ? { summary: 'validated the success metric is measurable' }
      : {
          summary: 'drafted a success metric for gate review',
          patch: { metric: `Draft — define a measurable target for “${it.title}” (confirm at the gate)` },
        }
    // HO-851: the design verdict, for an item with a design sub-step only.
    const verdict = designSubstepOf(it, METRIC_STEP_INDEX) ? mockDesignVerdict(it.metric) : null
    return verdict ? { ...result, artifact_md: verdict } : result
  },
  'Set guardrails': (it) =>
    it.guardrails
      ? { summary: 'confirmed guardrails; defaults also apply' }
      : {
          summary: 'set draft guardrails',
          patch: { guardrails: 'Draft — defaults apply: tests, linters and e2e must pass; no destructive data changes.' },
        },
  'Plan options & trade-offs (pros / cons)': () => ({
    summary: 'prepared options A/B/C with trade-offs; recommends B (robust, medium effort)',
  }),
  'Draft implementation plan': () => ({ summary: 'drafted the implementation plan: components touched, sequencing, test impact' }),
  'Architecture review': () => ({ summary: 'architecture review passed — no encapsulation or duplication concerns' }),
  'QA reviews the test plan': () => ({ summary: 'test plan covers the success metric; added two edge cases' }),
  // The digest must never imply a decision — in demo mode there is no real PM
  // review, and only the human decides at the gate that follows.
  'Summarize reviews & recommend': () => ({
    summary: 'review digest unavailable in demo mode — a human must decide at the next gate',
  }),
  // HZ-413: a Task's How we'll verify and Guardrails, on the PM lane like the
  // change steps above. A Task's "Define the outcome" shares that change
  // step's mock by label.
  "How we'll verify": (it) =>
    it.metric
      ? { summary: 'validated the run checks are measurable (mock)' }
      : {
          summary: 'drafted checks on the run result for gate review (mock)',
          patch: {
            metric: `Draft — count what the run of “${it.title}” wrote, spot-check a sample and report every failure (confirm at the gate)`,
          },
        },
  Guardrails: (it) =>
    it.guardrails
      ? { summary: 'confirmed the run safety guardrails (mock)' }
      : {
          summary: 'set draft run safety guardrails (mock)',
          patch: {
            guardrails: 'Draft — run safety: write only the records this run names, keep to rate limits, and stay safe to re-run.',
          },
        },
  // HZ-383: a Task's three read-only planning steps. Each returns an artifact,
  // so demo mode shows the same "View full artifact" link the farm path does.
  Assess: () => ({
    summary: 'assessed the task: found the scripts it needs; no new code needed (mock)',
    artifact_md: '## Scripts found\n- (mock) none — demo mode\n\n## Code needed\n**none**',
  }),
  // HO-843: an owner patch waiting for its check comes back byte for byte,
  // as the farm's patch check returns it — no plan is written.
  'Run plan': (it) => {
    const patch = commandPatchState(it.id)
    if (patch && patch.checked !== true && typeof patch.artifact === 'string') {
      return { summary: 'owner patch passed the requires check (mock)', artifact_md: patch.artifact }
    }
    return mockRunPlan(it)
  },
  'Impact review': () => ({
    summary: 'impact review passed — no load, rate-limit or deploy-overlap concerns (mock)',
    artifact_md: '## Verdict\n**pass** (mock)\n\n## Undo\nNothing to undo in demo mode.',
  }),
  // HO-837: demo mode has no runner to check — the mock passes for the plan
  // on record, on its runner, so a demo Task reaches Approve the run approvable.
  Preflight: (it) => {
    const runner = currentRunPlan(it.id)?.runner ?? 'host'
    return {
      summary: `preflight passed on ${runner} as demo (mock)`,
      artifact_md: `## Preflight\n\n**passed** — preflight passed on ${runner} as demo (mock)\n\n## Rehearsal\n\n**clean** — rehearsal ran clean in 0s (mock)`,
      preflight: { passed: true, runner, run_user: 'demo', unmet: [] },
      // HO-839: and its rehearsal ran clean, so the demo gate offers Approve.
      rehearsal: { clean: true, reason: null, scope: 'full', seconds: 0, failures: [] },
    }
  },
  // HZ-378: Execute runs one mock command; Verify judges it. Both return
  // artifacts so demo mode shows the same links the farm path does.
  Execute: () => ({
    summary: '1 command(s) run, 1 passed, 0 failed (mock)',
    artifact_md: '## Execute (mock)\nRan `echo demo` — exit 0.',
  }),
  'Verify & report': () => ({
    summary: 'the mock job holds the metric (mock)',
    artifact_md: '## Verdict\n**pass** (mock)\n\n## Commands\n1 run, 1 passed, 0 failed.',
    verdict: { verdict: 'pass', summary: 'the mock job holds the metric (mock)' },
  }),
  // HZ-446: a Plan's agent steps. Their real prompts and outputs are HZ-447
  // and HZ-448; the mock only walks the lifecycle. A Plan's "Set guardrails"
  // shares the change step's mock by label.
  'Define the question': () => ({ summary: 'drafted the roadmap question and the repos in scope (mock)' }),
  'Inventory current state': () => ({ summary: 'inventoried the current state of the repos in scope (mock)' }),
  'Design options & recommendation': () => ({ summary: 'prepared design options with a recommendation (mock)' }),
  // HZ-448: a valid two-item draft in the item's own repo, so a demo Plan
  // reaches Approve & file with a draft to edit. An item with no repo gets
  // none: no repo is one it could file in.
  'Draft items': (it) => ({
    summary: 'drafted the items this plan would file (mock)',
    ...(it.repo ? { plan_draft: mockPlanDraft(it.repo) } : {}),
  }),
  // HZ-463: the mock coverage review claims nothing, so the server's own
  // checks (planReview.js) decide what the gate card shows.
  'Review drafts: coverage & overlap': () => ({
    summary: 'reviewed the drafts for coverage and overlap (mock)',
    plan_review: { coverage: [], overlaps: [] },
  }),
  'Review drafts: metrics & size': () => ({ summary: 'reviewed the drafts for metrics and size (mock)' }),
  // Execute: the code change takes the form of a GitHub PR. The mock commits
  // a placeholder file; the PR/branch mechanics are the real integration.
  'Specialist agent implements': async (it) => {
    // HO-902: an sl item opens no PR — say so, naming the item, by backend.
    const slReason = slImplementReason(it, backendOf(it.repo), { done: 'implementation complete' })
    if (slReason) return { summary: slReason }
    if (!hasGithubIssue(it)) {
      return { summary: 'implementation complete on a feature branch; all checks green (no GitHub — PR skipped)' }
    }
    if (it.pr != null) {
      return { summary: `implementation updated — PR #${it.pr} still open for review` }
    }
    try {
      const pr = await forRepo(it.repo).review.createMockPr(it)
      return {
        summary: `implementation complete — opened PR #${pr.number} for the “Accept the code” gate`,
        patch: { pr: pr.number, pr_url: pr.html_url },
      }
    } catch (err) {
      return { summary: `implementation complete, but opening the PR failed: ${err.message}` }
    }
  },
  // Automated review (HZ-30): read-only code + QA review of the diff the
  // implement step just produced. MOCK_REVIEW_FAIL_COUNT makes this
  // deterministically fail its first N cycles (driven by the same
  // review_cycle_count column the real cap enforcement reads), so the
  // fail -> re-implement -> pass loop is exercisable without a real farm.
  'Automated review (code + QA)': (it) => {
    if ((it.review_cycle_count || 0) < MOCK_REVIEW_FAIL_COUNT) {
      return {
        summary: 'automated review found a guardrail violation — sent back to implement (mock)',
        verdict: {
          code_review: {
            verdict: 'fail',
            findings: [{ file: '(mock)', line: 1, severity: 'block', detail: 'mock guardrail violation for loop testing' }],
          },
          qa_review: MOCK_QA_PASS,
        },
      }
    }
    return {
      summary: 'automated review passed — code and QA both clear (mock)',
      verdict: { code_review: { verdict: 'pass', findings: [] }, qa_review: MOCK_QA_PASS },
    }
  },
  // Deploy: publish a GitHub Release, which the self-deploy webhook
  // (server/src/deploy.js) picks up to pull the tag onto shoreward.ai. The
  // mock is the deploy content, not the plumbing.
  'Deploy the changes': async (it) => {
    // HO-901: an sl Task-backed item has no issue either, but it is not a demo
    // item: it never takes this skip.
    if (!hasGithubIssue(it) && !isTaskBackedItem(it)) {
      return { summary: 'deployed to the target environment; smoke checks passed (no GitHub — release skipped)' }
    }
    // HZ-304: this branch publishes a real release, so it is held to the same
    // rule as the farm path. runMockStep fails the run on `failure`.
    const failure = readinessFailure(it, DEPLOY_STEP_INDEX)
    if (failure) return { failure }
    // HZ-358: the same skip as the farm path, so demo mode matches it.
    const skip = deploySkipReason(it)
    if (skip) {
      clearReleaseFields(it.id)
      return { summary: skip }
    }
    // HO-901: no sl release path yet — a named failure, in the farm path's order.
    if (isTaskBackedItem(it)) return { failure: deployUnsupportedReason(it) }
    try {
      const release = await forRepo(it.repo).vcs.createDeployRelease(it)
      return {
        summary: `published release ${release.tag_name} — the self-deploy webhook will pull it to shoreward.ai`,
        patch: { release_tag: release.tag_name, release_url: release.html_url },
      }
    } catch (err) {
      return { summary: `deploy simulated, but publishing the release failed: ${err.message}` }
    }
  },
}

// Whether an item may start a new step: its project must be enabled (HZ-207).
// HZ-802: and nothing in store.dispatchHold holds it — the one derivation the
// page and Restart read too. That covers HZ-731's blocking asks (Implement, a
// Task's Execute) and a run plan changed since approval, which hold only a new
// dispatch: a run already in flight is never discarded for them.
function runnable(item) {
  return dispatchableStep(item) && isProjectEnabled(item.project_id) && !dispatchHold(item)
}

// The check a step already in flight is held to. It sets the project's
// enabled flag aside, so disabling a project never discards a running step's
// result — the step finishes normally and only the next dispatch is held.
// dispatchHold's in-flight holds: a pause, a rule block (HZ-346) and, HZ-467,
// a blocker that has not merged or closed (domain/js/lifecycle.js).
function inFlightRunnable(item) {
  return dispatchableStep(item) && !dispatchHold(item, { inFlight: true })
}

function dispatchableStep(item) {
  return (
    farm.status === 'running' &&
    !!item &&
    !isClosed(item) &&
    !isAbandoned(item) &&
    STEPS[item.cursor].kind === 'agent' &&
    // HZ-377: a step with no runner waits where it is — it is never
    // dispatched, to the farm or to the mock path, so no run is ever recorded.
    STEPS[item.cursor].runsIn !== 'none' &&
    // HO-880: an imported item is read-only — never dispatched again.
    !isImportedItem(item.id)
  )
}

// HZ-802: why kick() would hold an item that nothing in dispatchHold holds,
// as { kind, message } — the page's "not dispatched" reason. Never empty for
// an item that exists: with no wait of its own, it waits for an agent slot.
export function waitReason(id) {
  const item = getItem(id)
  if (!item) return null
  // HO-880: an imported item waits on nothing: it is read-only for good.
  if (isImportedItem(id)) return { kind: 'imported', message: 'Imported into another project — this item is read-only.' }
  if (farm.status !== 'running') return { kind: 'farm_stopped', message: 'The farm is stopped. Start it to dispatch.' }
  if (!isProjectEnabled(item.project_id)) return { kind: 'project_disabled', message: 'Its project is disabled.' }
  if (isDeployBlocked()) return { kind: 'deploy_drain', message: 'Waiting for a self-deploy to finish.' }
  const isolation = projectIsolationRefusal(item.project_id)
  if (isolation) return { kind: 'isolation', message: `Held: ${isolation}` }
  if (item.usage_wait_until && Date.parse(item.usage_wait_until) > Date.now()) {
    return { kind: 'usage_wait', message: `Every model it may run on is usage-limited until ${item.usage_wait_until}` }
  }
  const spawnHold = spawnHolds.get(id)
  if (spawnHold) return { kind: 'spawned_code', message: `Waits for the code it asked for: ${spawnHold}` }
  return { kind: 'waiting_for_slot', message: 'Waiting for a free agent slot' }
}

export function kick(id, opts = {}) {
  // HZ-194: a resume right after a pause waits for the paused run's
  // checkpoint push, so the next attempt starts on it.
  const saving = pausing.get(id)
  if (saving) {
    saving.then(() => kick(id, opts))
    return
  }
  const item = getItem(id)
  if (!runnable(item) || dispatching.has(id) || forwarding.has(id)) return
  // HZ-321: no new step starts while a self-deploy drains. Held here, after
  // the runnable check, so failFarmRun's retry decision is unchanged.
  if (isDeployBlocked()) {
    heldForDeploy.set(id, opts)
    return
  }
  // HZ-662: a tenant project missing its credential reference or run user, or
  // an unknown isolation, holds the item before any run is written — farm and
  // mock path alike. The board reads the reason off the item (store.js).
  if (holdForIsolation(id, item)) return
  // HZ-422: every model this item's step may run on is usage-limited — hold
  // it until the earliest reset; a wait that has passed is cleared.
  if (item.usage_wait_until) {
    const until = Date.parse(item.usage_wait_until)
    if (until > Date.now()) {
      armUsageWait(id, until)
      return
    }
    setUsageWait(id, null)
  }
  // HZ-333: Deploy joins its target's queue and publishes nothing; the queue
  // kicks it again once a batch containing its merge is live. Farm mode only:
  // the mock Deploy step keeps today's per-item release.
  if (FARM_URL && item.cursor === DEPLOY_STEP_INDEX && deployQueue.queueTargetFor(item) && !deployQueue.releasedEntryFor(id)) {
    deployQueue.join(item).catch((err) => console.warn(`deploy queue: ${id} could not join: ${err.message}`))
    return
  }
  // HZ-379: a step that waits for its item's spawned code starts only once
  // that code is live, and runs on the deployed commit. The check is async;
  // its answer comes back through kick(), so runnable() — and with it every
  // blocker — is checked again after the await.
  if (awaitsSpawnedCode(STEPS[item.cursor]) && !opts.spawnedCode && hasSpawned(id)) {
    holdForSpawnedCode(id, opts)
    return
  }
  spawnHolds.delete(id)
  clearTimeout(spawnRechecks.get(id))
  spawnRechecks.delete(id)
  dispatching.add(id)

  // HZ-435: a lane's plan rows are checked, not run — no step_run, no agent.
  if (laneCheckIndexes(item).has(item.cursor)) {
    runLaneCheck(id, item.cursor)
    return
  }
  // HZ-446: a server step is Horizon's own code — never the farm, never a mock.
  if (isServerStep(item.cursor)) {
    runServerStep(id, item.cursor).catch((err) => console.warn(`server step: ${id} failed outside its run: ${err.message}`))
    return
  }

  const stepIndex = item.cursor
  const step = STEPS[stepIndex]
  // HO-850: the sub-step the item was sent back to, if any. Only its run
  // writes substep_id, and it counts its own attempts; every other run keeps
  // substep_id NULL, which is what every global reader filters on. A job
  // (Execute) stays a global run even at an audit sub-step: Stop, the Full log
  // link and the deploy hold find the item's job by substep_id IS NULL.
  const substepId = step.runsIn === 'job' ? null : (currentSubstep(item)?.id ?? null)
  // HZ-321/HZ-346: a run a self-deploy stopped or a rule blocked keeps its
  // attempt and auto-retry count (store.nextStepAttempt, shared with /reject).
  const next = nextStepAttempt(id, stepIndex, substepId)
  const attempt = next.attempt
  const autoRetryCount = next.keepsAttempt ? next.autoRetryCount : opts.autoRetryCount || 0
  const toFarm = FARM_URL && FARM_STEP_INDEXES.has(stepIndex)
  const picksModel = stepPicksModel(step, toFarm)
  // HZ-570: review waits for the implement run's test results while farmd may
  // still deliver them, and re-runs the checks if a restart lost them.
  if (toFarm && stepIndex === REVIEW_STEP_INDEX && holdForTestResults(id, attempt, opts)) return
  // HZ-182: decided once, here, and stored on the run — completion reads the
  // scope the run was dispatched with, never a recomputation from the item.
  // Mock runs stay full: demo mode has no commits to scope a review to.
  const scope = toFarm ? scopeFor(item, stepIndex) : null
  // HZ-422: the first model in the step's chain with no usage limit active.
  // None free: the item waits for the earliest reset, and no run is written,
  // so no attempt is used.
  // HO-837: nor for a code-run step, which calls no model.
  // HZ-1024: every provider it may run on is off on this box — paused, and
  // no run is written.
  const picked = picksModel ? pickRunsOn(item, stepIndex) : { pick: null }
  if (picked.held) {
    dispatching.delete(id)
    return
  }
  const { pick } = picked
  if (pick?.waitUntilMs != null) {
    dispatching.delete(id)
    waitForUsageReset(id, step, pick.waitUntilMs)
    return
  }
  const runId = db
    .prepare(
      'INSERT INTO step_run (item_id, step_index, substep_id, attempt, agent, auto_retry_count, scope_json, runs_on, fallback_from, fallback_reset_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      stepIndex,
      substepId,
      attempt,
      step.agent,
      autoRetryCount,
      scope ? JSON.stringify(scope) : null,
      pick ? entryKey(pick.entry) : null,
      pick?.fallbackFrom ? entryKey(pick.fallbackFrom) : null,
      pick?.fallbackFrom ? new Date(pick.fallbackResetMs).toISOString() : null,
    ).lastInsertRowid

  // HO-851: what "Set guardrails" is dispatched with, for a later design round
  // to compare against (designRounds.js returnTarget). Taken now, not when it
  // finishes: an edit while it runs is one it never saw, so it must re-run.
  if (stepIndex === GUARDRAILS_STEP_INDEX && substepId == null) {
    recordGuardrailsInputs(runId, item)
  }
  // HO-837: a Preflight run is bound to the plan it checks — the hash is the
  // server's, written here for the farm and the mock alike, never by the farm.
  if (stepIndex === PREFLIGHT_STEP_INDEX) {
    db.prepare('UPDATE step_run SET plan_hash = ? WHERE id = ?').run(currentRunPlan(id)?.hash ?? null, runId)
  }
  // HZ-541: before either path, so neither the farm nor a mock runs it.
  if (refuseWithoutGoldenCases(runId, id, stepIndex)) return
  if (toFarm) {
    // Only a fallback pins the task's choice; the head runs on today's routing.
    dispatchToFarm(id, stepIndex, runId, attempt, scope, opts.spawnedCode?.sha || null, pick?.fallbackFrom ? pick.entry : null)
  } else {
    timers[runId] = setTimeout(() => runMockStep(id, stepIndex, runId), latency())
  }
}

// HZ-422: the step's "Runs on" choices as the farm is sent them — the item's,
// else the project's step override, else (HZ-1035) the project's default.
function stepChoicesFor(item) {
  const project = hasNoProject(db, item.project_id)
    ? null
    : db.prepare('SELECT provider_defaults_json, runs_on_default FROM project WHERE id = ?').get(item.project_id)
  return resolveStepProviders(item.providerChoices, providerDefaultsFromRow(project), runsOnDefaultFromRow(project))
}

// HZ-662: true while the item's project refuses dispatch. Writes the item's
// event once per new reason; a cleared reason forgets the hold, so breaking the
// project again writes a fresh event.
function holdForIsolation(id, item) {
  const reason = projectIsolationRefusal(item.project_id)
  if (!reason) {
    isolationHolds.delete(id)
    return false
  }
  if (isolationHolds.get(id) !== reason) {
    isolationHolds.set(id, reason)
    addEvent(id, { who: 'Horizon', text: `held: ${reason}`, color: '#DFA200', initials: 'HZ' })
    notifyChange()
  }
  return true
}

// HZ-422/HO-837: whether a dispatch of this step picks a model — a farm step
// that is neither a job nor a code run. The one filter for the chain pick and
// its unavailable-provider hold (HZ-1024), so the two cannot drift.
function stepPicksModel(step, toFarm) {
  return Boolean(toFarm) && step.runsIn !== 'job' && !step.codeRun
}

// HZ-1024: every provider a step may run on is off on this box. `skipped` is
// [{ entry, reason }] in chain order; the message names each provider once.
export class ProvidersUnavailableError extends Error {
  constructor(skipped) {
    const names = [...new Set(skipped.map((s) => s.entry.provider))]
    super(`every provider this step may run on is off on this box: ${names.join(', ')}`)
    this.name = 'ProvidersUnavailableError'
    this.skipped = skipped
  }
}

// HZ-422: the models one step may run on, in order — its "Runs on" choice
// first, then domain/providers.json's fallbackChain. Throws if the chain
// cannot be built. Shared by pickRunsOn and releaseUsageWait (HZ-713).
// HZ-1024: with HORIZON_CHAIN_SKIP_UNAVAILABLE set, every entry whose provider
// is off (domain/js/providerRegistry.js) is dropped and logged; none left
// throws ProvidersUnavailableError, never an empty chain. Unset: unchanged.
// Exported for tests.
export function stepChain(item, stepIndex) {
  const step = STEPS[stepIndex]
  const chain = effectiveChain(chainHead(stepChoicesFor(item)[stepIndex], step), step)
  if (!chainSkipEnabled()) return chain
  const result = skipUnavailable(chain, (name) => providerState(name))
  logChainSkips(item.id, stepIndex, result.skipped)
  if (result.chain.length === 0) throw new ProvidersUnavailableError(result.skipped)
  return result.chain
}

// One line per skipped provider, once per item step until the set changes.
// Names the provider and the registry's reason only — the reason names env
// variables, never their values or a path.
function logChainSkips(id, stepIndex, skipped) {
  const key = `${id}:${stepIndex}`
  const byProvider = new Map()
  for (const { entry, reason } of skipped) if (!byProvider.has(entry.provider)) byProvider.set(entry.provider, reason)
  const seen = [...byProvider.keys()].join(',')
  if (!seen) {
    chainSkipsLogged.delete(key)
    return
  }
  if (chainSkipsLogged.get(key) === seen) return
  chainSkipsLogged.set(key, seen)
  for (const [provider, reason] of byProvider) console.warn(`chain skip: ${id} step ${stepIndex} skipped ${provider} (${reason})`)
}

// HZ-422: pickModel() over this step's chain — its "Runs on" choice first,
// then domain/providers.json's fallbackChain — against the limits active now,
// as { pick }. pick is null (today's routing, no fallback) if the chain
// cannot be built, so a bad model table never strands the item mid-dispatch.
// HZ-1024: the one owner of ProvidersUnavailableError — the item is paused
// and { held: true } comes back, so dispatch writes no run.
function pickRunsOn(item, stepIndex) {
  let chain
  try {
    chain = stepChain(item, stepIndex)
  } catch (err) {
    if (err instanceof ProvidersUnavailableError) {
      pauseForUnavailableProviders(item.id, err)
      return { held: true }
    }
    console.warn(`usage limits: no fallback chain for ${item.id} step ${stepIndex}: ${err.message}`)
    return { pick: null }
  }
  return { pick: pickModel(chain, activeModelLimits(Date.now()), Date.now()) }
}

// HZ-1024: paused with failFarmRun's pause event, so ui/src/domain/
// pauseReason.js shows its label. No run, so no attempt is used.
function pauseForUnavailableProviders(id, err) {
  writeAgentPause(id)
  addEvent(id, {
    who: 'Horizon',
    text: pauseEventText(REASON.PROVIDERS_UNAVAILABLE, err.message),
    color: '#9C333E',
    initials: 'HZ',
  })
  notifyChange()
}

function waitForUsageReset(id, step, untilMs) {
  const until = new Date(untilMs).toISOString()
  setUsageWait(id, until)
  addEvent(id, {
    who: 'Horizon',
    text: `every model “${step.label}” can run on is usage-limited — waiting until ${formatResetTime(until)}, then it runs again at the same attempt`,
    color: '#DFA200',
    initials: 'HZ',
  })
  notifyChange()
  armUsageWait(id, untilMs)
}

// setTimeout's ceiling is 2^31-1 ms (~24.8 days); a longer wait re-arms from kick().
const MAX_TIMER_MS = 2 ** 31 - 1
function armUsageWait(id, untilMs) {
  clearTimeout(usageWaitTimers.get(id))
  const ms = Math.min(Math.max(untilMs - Date.now(), 0), MAX_TIMER_MS)
  usageWaitTimers.set(
    id,
    setTimeout(() => {
      usageWaitTimers.delete(id)
      kick(id)
    }, ms).unref(),
  )
}

// HZ-713: the owner's "Release now" on a usage wait. Drops the limits on every
// model the held step may run on — the ledger is shared, so every item's next
// dispatch sees them free — clears the wait and its timer, and kicks the item
// once. The cursor never moves and no gate is touched: the same step runs
// again at the same attempt. A paused or isolation-held item is refused and
// keeps its wait, since kick() would dispatch nothing for it.
export function releaseUsageWait(id, actor = 'You') {
  const item = getItem(id)
  if (!item) return { error: 'not_found' }
  if (!isProjectEnabled(item.project_id)) return { error: 'project_not_active' }
  if (isClosed(item)) return { error: 'closed' }
  if (isAbandoned(item)) return { error: 'abandoned' }
  if (!item.usage_wait_until || !(Date.parse(item.usage_wait_until) > Date.now())) return { error: 'not_waiting' }
  if (STEPS[item.cursor]?.kind === 'gate') return { error: 'gate_step' }
  if (item.paused) return { error: 'paused' }
  if (projectIsolationRefusal(item.project_id)) return { error: 'isolation_held' }

  const step = STEPS[item.cursor]
  let models = []
  try {
    models = stepChain(item, item.cursor).map((entry) => entry.model)
  } catch (err) {
    console.warn(`usage limits: no fallback chain for ${id} step ${item.cursor}: ${err.message}`)
  }
  clearModelLimits(models)
  setUsageWait(id, null)
  clearTimeout(usageWaitTimers.get(id))
  usageWaitTimers.delete(id)
  addEvent(id, {
    who: actor,
    text: `released the usage wait — “${step.label}” runs again with fresh model limits (cleared for every item)`,
    color: '#5E4380',
    initials: 'YOU',
  })
  notifyChange()
  kick(id)
  return { ok: true, released: true, cursor: item.cursor, clearedModels: models }
}

// Whether a usage-wait timer is armed for the item. Exported for tests.
export function usageWaitArmed(id) {
  return usageWaitTimers.has(id)
}

// Boot: every item still waiting on a usage limit gets its timer back. A wait
// that already passed is left to the farm-ready resume, whose kick() clears
// it. Exported for tests.
export function rearmUsageWaits() {
  const waits = listUsageWaits().filter((row) => Date.parse(row.usage_wait_until) > Date.now())
  for (const row of waits) armUsageWait(row.id, Date.parse(row.usage_wait_until))
  return waits.length
}

// HZ-435: steps 0-2 of a lane item. Confirms the issue already carries an
// Outcome, a Success metric and Guardrails, and never writes them: the body is
// read with one GET and nothing is sent back. All present moves the cursor
// past the checked rows in one step; anything missing pauses the item with a
// one-line note naming it. Holds the dispatching mutex until it settles.
const LOCAL_PLAN_FIELDS = { Outcome: 'desc', 'Success metric': 'metric', Guardrails: 'guardrails' }

async function runLaneCheck(id, stepIndex) {
  const item = getItem(id)
  let missing
  try {
    // HO-901: an sl item has no GitHub issue body, so it reads its stored
    // plan fields like a local item — deliberately, not because it is local.
    missing = hasGithubIssue(item)
      ? missingPlanSections(await forRepo(item.repo).tracker.getIssueBody(item))
      : PLAN_SECTIONS.filter((name) => !String(item[LOCAL_PLAN_FIELDS[name]] || '').trim())
  } catch (err) {
    console.warn(`lane check: ${id} could not read its issue: ${err.message}`)
    missing = null
  }
  const now = getItem(id)
  if (!inFlightRunnable(now) || now.cursor !== stepIndex) {
    dispatching.delete(id)
    return
  }
  // The label came off while the body was read: the row runs as a full one.
  if (!laneCheckIndexes(now).has(stepIndex)) {
    dispatching.delete(id)
    kick(id)
    return
  }
  if (missing === null || missing.length > 0) {
    const note = missing === null ? 'could not read the issue to check plan sections' : `Missing: ${missing.join(', ')}`
    db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
    addEvent(id, { who: 'Horizon', text: `paused: ${note}`, color: '#9C333E', initials: 'HZ' })
    dispatching.delete(id)
    notifyChange()
    return
  }
  // From the last checked row, not from here: the checked rows are confirmed
  // together, so the cursor crosses them in one move. nextCursor still decides
  // where it lands, so a skipped row is never landed on.
  const last = Math.max(...laneCheckIndexes(now))
  writeStepCompletion(id, nextCursor({ ...now, cursor: last }))
  addEvent(id, {
    who: 'Horizon',
    text: `plan sections checked — ${PLAN_SECTIONS.join(', ')} present`,
    color: '#5E4380',
    initials: 'HZ',
  })
  dispatching.delete(id)
  notifyChange()
  kick(id)
}

// HZ-446: what each server step (runsIn 'server') does, keyed by label like
// MOCK_STEP_BEHAVIOR. It may be async (HZ-449): it returns or resolves
// { summary, output? } — output, when given, is the run's recorded output in
// place of the summary — or { stopped: true } when `stopped()` said the run
// was stopped under it. A throw pauses the item.
export const SERVER_STEP_BEHAVIOR = {
  // HZ-449: files the Plan's approved drafts (server/src/planFiling.js).
  'File items': (item, { stopped }) => fileDrafts(item, { stopped }),
}

const selectRunStatus = db.prepare('SELECT status FROM step_run WHERE id = ?')

// HZ-446: one server step. Records a step_run (agent 'Horizon', as the row
// names none), awaits the behaviour, moves the cursor on and kicks the next
// step. Holds the dispatching mutex, taken by kick(), until it settles — so a
// second kick() while it awaits is a no-op.
//
// HZ-449: the behaviour may await (File items calls GitHub), so its run can
// be active across a restart; init() closes such a run and the restart runs
// the step again from the top. After the await the run is checked again: a
// pause, abandon or cancel closed it (and released the mutex, which a newer
// run may hold), so a stale run never moves the cursor or touches the mutex.
async function runServerStep(id, stepIndex) {
  const step = STEPS[stepIndex]
  const behavior = SERVER_STEP_BEHAVIOR[step.label]
  const runId = db
    .prepare('INSERT INTO step_run (item_id, step_index, attempt, agent) VALUES (?, ?, ?, ?)')
    .run(id, stepIndex, nextStepAttempt(id, stepIndex).attempt, 'Horizon').lastInsertRowid
  const stillActive = () => selectRunStatus.get(runId)?.status === 'active'
  let result
  try {
    if (!behavior) throw new Error(`no server behaviour for “${step.label}”`)
    result = await behavior(getItem(id), { stopped: () => !stillActive() })
  } catch (err) {
    if (!stillActive()) return
    db.prepare("UPDATE step_run SET status = 'cancelled', output = ?, ended_at = datetime('now') WHERE id = ?").run(err.message, runId)
    db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
    addEvent(id, { who: 'Horizon', text: `paused: “${step.label}” failed — ${err.message}`, color: '#9C333E', initials: 'HZ' })
    dispatching.delete(id)
    notifyChange()
    return
  }
  if (!stillActive()) return
  const now = getItem(id)
  if (result.stopped || !inFlightRunnable(now) || now.cursor !== stepIndex) {
    db.prepare("UPDATE step_run SET status = 'cancelled', output = ?, ended_at = datetime('now') WHERE id = ?").run(
      result.summary ?? 'stopped before it finished',
      runId,
    )
    dispatching.delete(id)
    notifyChange()
    return
  }
  const { summary } = result
  db.prepare("UPDATE step_run SET status = 'done', output = ?, ended_at = datetime('now') WHERE id = ?").run(result.output ?? summary, runId)
  // HZ-550: Horizon's own code, no agent — 0 tokens, labelled non-agent.
  recordRunUsage(runId, NON_AGENT)
  writeStepCompletion(id, nextCursor(getItem(id)))
  addEvent(id, { who: 'Horizon', text: `completed “${step.label}” — ${summary}`, color: '#5E4380', initials: 'HZ' })
  notifyChange()
  dispatching.delete(id)
  kick(id)
}

// HZ-435: the step whose run carries the HZ-236 overlap check — Summarize,
// or for a lane that skips it, the nearest earlier agent row the lane runs.
function overlapStepIndex(item) {
  const skips = laneSkips(item)
  let index = SUMMARIZE_STEP_INDEX
  while (skips.has(index) || STEPS[index].kind !== 'agent') index--
  return index
}

// HZ-570: the test-results hold in kick() above. True when kick() must stop
// (dispatching is already released): 'waiting' re-kicks in
// STORED_RESULTS_RECHECK_MS — a restart drops the timer and the boot's resume
// kicks again — and 'lost' re-queues the checks, up to
// LOST_RESULTS_REQUEUE_CAP times per item. Past the cap review runs, and its
// input still says the results were lost: never evidence of a pass.
export const STORED_RESULTS_RECHECK_MS = Number(process.env.STORED_RESULTS_RECHECK_MS ?? 5000)
export const LOST_RESULTS_REQUEUE_CAP = 3
const resultsRechecks = new Map() // item id -> its one re-check timer

function holdForTestResults(id, attempt, opts) {
  const upload = storedResultsUpload(id)
  if (upload.state === 'waiting') {
    dispatching.delete(id)
    clearTimeout(resultsRechecks.get(id))
    resultsRechecks.set(id, setTimeout(() => kick(id, opts), STORED_RESULTS_RECHECK_MS).unref())
    return true
  }
  if (upload.state !== 'lost') return false
  const requeued = db
    .prepare("SELECT COUNT(*) AS n FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'superseded' AND instr(output, ?) > 0")
    .get(id, REVIEW_STEP_INDEX, RESULTS_LOST_TEXT).n
  if (requeued >= LOST_RESULTS_REQUEUE_CAP) return false
  requeueLostResults(id, attempt)
  return true
}

// The review run is recorded, closed `superseded`, with the input it would
// have read; implement runs again to re-run the checks. No verdict was given,
// so review_cycle_count is untouched and the fix-pass state stays as it was.
function requeueLostResults(id, attempt) {
  const step = STEPS[REVIEW_STEP_INDEX]
  db.prepare(
    "INSERT INTO step_run (item_id, step_index, attempt, agent, status, output, ended_at) VALUES (?, ?, ?, ?, 'superseded', ?, datetime('now'))",
  ).run(id, REVIEW_STEP_INDEX, attempt, step.agent, buildStoredResultsInput(id).content)
  sendBackToImplement(id, {
    feedback: `The test results of the last implement run were ${RESULTS_LOST_TEXT}. Re-run the checks; the code needs no change for this.`,
    event: { who: 'Horizon', text: `test ${RESULTS_LOST_TEXT} — checks re-queued`, color: '#DFA200', initials: 'HZ' },
  })
  dispatching.delete(id)
  notifyChange()
  kick(id)
}

// Back to implement with one feedback row for it: a failed review under its
// cap (with its fix-pass state) and HZ-570's lost-results re-queue (without).
function sendBackToImplement(id, { feedback, fix = null, event }) {
  sendBackTo(id, IMPLEMENT_STEP_INDEX, { feedback, fix, event })
}

// HZ-770: the cursor goes back to `stepIndex` with one feedback row for that
// step's agent. `source` tags the row, so a cap can count its own send-backs
// and never a human's (a human's feedback is 'ui').
// HO-843: a send-back to Run plan drops any owner patch and per-command
// approval — the agent writes the next plan, which needs full approval.
// HO-845: except a failed per-command check's (`keepCommandPatch`), which
// keeps every other command's approval.
function sendBackTo(id, stepIndex, { feedback, fix = null, event, source = 'ui', keepCommandPatch = false }) {
  if (stepIndex === RUN_PLAN_STEP_INDEX && !keepCommandPatch) dropCommandPatch(id)
  db.prepare('INSERT INTO feedback (item_id, target, message, source) VALUES (?, ?, ?, ?)').run(id, STEPS[stepIndex].agent, feedback, source)
  writeStepCompletion(id, stepIndex, fix ? { fix_pass: fix.pass, fix_findings_json: fix.findingsJson } : {})
  addEvent(id, event)
}

// HZ-770: Impact review's circular-proof send-back. Each one is a feedback
// row tagged with this source; the cap counts those rows, never a human's
// Reject with feedback.
export const IMPACT_SENDBACK_SOURCE = 'impact-review'
// HO-839: a failed rehearsal's send-back, under the same cap.
export const REHEARSAL_SENDBACK_SOURCE = 'rehearsal'

// HO-839: the automatic send-backs to Run plan so far — Impact review's and
// the rehearsal's together, so a plan bounces at most IMPACT_SENDBACK_CAP
// times whichever sent it. A human's feedback ('ui') never counts.
export function sendBackCount(id) {
  return db
    .prepare('SELECT COUNT(*) AS n FROM feedback WHERE item_id = ? AND source IN (?, ?)')
    .get(id, IMPACT_SENDBACK_SOURCE, REHEARSAL_SENDBACK_SOURCE).n
}

// What Impact review's `circular_proofs` and HO-836's `contract_gaps` do to
// the item: null when neither flags anything (or each sent a shape
// domain/js/runPlan.js refuses — the farm checked it already), else one
// feedback naming each flagged line and each gap with its command index,
// what was found (for the events), and whether the cap still allows a
// send-back. Both kinds share IMPACT_SENDBACK_CAP: it counts every row with
// this source. A gap names only a tool or a host, never a command's text.
export function impactSendBack(id, artifacts, metric) {
  const circular = circularProofs(artifacts?.circular_proofs, metric) ?? []
  const gaps = contractGaps(artifacts?.contract_gaps) ?? []
  if (circular.length === 0 && gaps.length === 0) return null
  const found = []
  const sections = []
  if (circular.length) {
    const lines = circular.map((entry) => entry.line)
    const named = `${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}`
    found.push(`a circular proof for metric ${named}`)
    sections.push(
      [
        `Impact review found a circular proof for metric ${named}. Each proof below only reads back what the same run wrote. Prove the line from an independent source (the published figure, a different service or a stored fixture), or mark it manual.`,
        ...circular.map((entry) => `- Line ${entry.line}: ${entry.reason}`),
      ].join('\n'),
    )
  }
  if (gaps.length) {
    const commands = [...new Set(gaps.map((gap) => gap.command))]
    found.push(
      `${gaps.length} undeclared ${gaps.length === 1 ? 'tool or service' : 'tools or services'} in ${commands.length === 1 ? 'command' : 'commands'} ${commands.join(', ')}`,
    )
    sections.push(
      [
        "Impact review found tools or services the run plan's `requires` does not declare. Declare each one in `requires` (a tool as {\"tool\": \"<name>\"}, a host as a `service` entry whose `name` is the host), or change the command.",
        ...gaps.map((gap) => `- Command ${gap.command}: ${gap.kind} ${gap.name}`),
      ].join('\n'),
    )
  }
  const sent = sendBackCount(id)
  return { found: found.join(' and '), feedback: sections.join('\n\n'), sent, capped: sent >= IMPACT_SENDBACK_CAP }
}

// HO-839: what each rehearsal reason asks of the Run plan agent.
const REHEARSAL_ASKS = {
  rehearsal_missing: 'The plan has nothing to rehearse. Add `rehearsal.dry_run` (the `--dry-run` or `--limit` form) and one `rehearsal.samples` entry per proof command.',
  rehearsal_dry_run_failed: 'The dry run exited non-zero in the read-only sandbox. Fix `rehearsal.dry_run` so it previews the run without writing.',
  rehearsal_parser_failed: 'A proof command exited non-zero in the read-only sandbox (a broken `jq` path or parser, or a missing file). Fix the command so it reads its source and prints its sample line.',
  rehearsal_sample_mismatch: "A proof command ran but did not print its sample's expected line. Fix the command or its `rehearsal.samples` entry.",
  rehearsal_write_refused: 'A command tried to write: the read-only database transaction refused it, or the egress proxy refused a request (only GET and HEAD, with no body, to a `rehearsal.services` host pass). The dry run, proofs and checks must only read.',
  rehearsal_checkout_write_refused: 'A command tried to write to a read-only filesystem (the checkout, `.git`, the image or a host tool dir). Write only under `/tmp`, and only in the real run.',
  rehearsal_idempotency_write: 'A precondition `check` tried to write. A check must only read.',
  rehearsal_writable_role: 'An `ro_env` connection logs in as a role that can write. Point it at a read-only role (SELECT only, no superuser).',
  rehearsal_role_unverified: 'An `ro_env` connection could not be checked for write privilege from the farm. Use a Unix-socket DSN to a database on this host.',
  rehearsal_rows_changed: "A `db_changes` table's row count changed during the rehearsal. The rehearsal must not change any row.",
  rehearsal_checkout_dirty: "The checkout's `git status --porcelain` changed during the rehearsal. Nothing may be written there.",
  rehearsal_timeout: 'The rehearsal ran past its cap. Make the dry run smaller (`rehearsal.limit`) and the proofs faster.',
}

// HO-839: a rehearsal result as stored — reason ids from
// domain/runPlanContract.json, labels and exit codes only, at most
// REHEARSAL_FAILURES_MAX findings. A missing or malformed result is stored as
// not clean, never as clean: the gate refuses it.
const REHEARSAL_TEXT_MAX = 200
const REHEARSAL_FAILURES_MAX = 50

export function sanitizeRehearsal(result) {
  const reasonOf = (value) => (REHEARSAL_REASONS.includes(value) ? value : null)
  if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.clean !== 'boolean' || !Array.isArray(result.failures)) {
    return { clean: false, reason: 'rehearsal_missing', scope: null, seconds: null, failures: [{ what: 'rehearsal', reason: 'rehearsal_missing', exit: null }] }
  }
  const failures = result.failures
    .filter((f) => f && typeof f === 'object')
    .slice(0, REHEARSAL_FAILURES_MAX)
    .map((f) => ({
      what: String(f.what ?? '').slice(0, REHEARSAL_TEXT_MAX),
      reason: reasonOf(f.reason) ?? 'rehearsal_missing',
      exit: Number.isInteger(f.exit) ? f.exit : null,
    }))
  const clean = result.clean === true && failures.length === 0 && result.failures.length === 0
  return {
    clean,
    reason: clean ? null : (reasonOf(result.reason) ?? failures[0]?.reason ?? 'rehearsal_missing'),
    scope: REHEARSAL_SCOPES.includes(result.scope) ? result.scope : null,
    seconds: Number.isInteger(result.seconds) && result.seconds >= 0 ? result.seconds : null,
    failures: clean ? [] : failures.length ? failures : [{ what: 'rehearsal', reason: reasonOf(result.reason) ?? 'rehearsal_missing', exit: null }],
  }
}

// HO-839: what a stored (sanitized) rehearsal does to the item: null when it
// ran clean, else one feedback naming each finding and what to fix, and
// whether the shared cap still allows a send-back. Labels and reason ids
// only — never a command's output.
export function rehearsalSendBack(id, rehearsal) {
  if (!rehearsal || rehearsal.clean === true) return null
  const reasons = [...new Set(rehearsal.failures.map((f) => f.reason))]
  const feedback = [
    `The rehearsal of this run plan failed in the read-only sandbox (no network, read-only checkout and database): ${rehearsal.reason}. Fix the plan, then it is rehearsed again before Approve the run.`,
    ...rehearsal.failures.map((f) => `- ${f.what}: ${f.reason}${f.exit == null ? '' : ` (exit ${f.exit})`}`),
    '',
    ...reasons.map((reason) => `${reason}: ${REHEARSAL_ASKS[reason] ?? 'Fix the plan.'}`),
  ].join('\n')
  const sent = sendBackCount(id)
  return { reason: rehearsal.reason, feedback, sent, capped: sent >= IMPACT_SENDBACK_CAP }
}

// ---- HO-845: the per-command checks of a one-command patch ----
// At Approve the run, an owner's one-command patch (HO-843) waits for its
// patched command k to pass three stages, in order — contract audit, preflight,
// rehearsal — each a separate farm job (POST /commands/check) bound to k's
// hash, with its own timeout, answered on POST /api/farm/command-checks/:id/
// result. commandChecks.js holds the rows and the order rule; this drives them.
// Any fail, error, refusal, unreachable farm, timeout or restart past the
// timeout is a fail: the item goes back to Run plan, paused, naming the stage,
// with k unapproved and every other command's approval kept. Nothing runs.
export const COMMAND_CHECK_SENDBACK_SOURCE = 'command-check'
const commandStageTimers = new Map() // check id -> its timeout

// The patch waiting at Approve the run that `row` checks, or null once the
// item left the gate, the patch changed, or the row is another command's.
function patchCheckedBy(row) {
  const item = getItem(row.item_id)
  if (!item || isClosed(item) || isAbandoned(item) || item.cursor !== APPROVE_RUN_GATE_INDEX) return null
  const pending = commandPatchOf(row.item_id)
  return pending && pending.index === row.command_index && pending.commandHash === row.command_hash ? pending : null
}

// Starts the audit of the patch waiting at Approve the run, once per patch.
// Null when there is none, or its checks already started.
export function startPatchedCommandChecks(id) {
  const item = getItem(id)
  if (!item || item.cursor !== APPROVE_RUN_GATE_INDEX) return null
  const pending = commandPatchOf(id)
  if (!pending) return null
  const started = startCommandChecks(id, { index: pending.index, hash: pending.commandHash })
  if (started.error) return null
  addEvent(id, {
    who: 'Horizon',
    text: `checking patched command ${pending.index + 1} of ${pending.count}: contract audit, then preflight, then rehearsal — its Approve card waits for all three`,
    color: '#0E6E74',
    initials: 'HZ',
  })
  notifyChange()
  dispatchCommandStage(started.checkId)
  return started
}

function armCommandStageTimer(checkId, ms) {
  clearTimeout(commandStageTimers.get(checkId))
  const timer = setTimeout(() => failCommandStage(checkId, 'command_check_timeout'), Math.max(0, ms))
  timer.unref?.()
  commandStageTimers.set(checkId, timer)
}

function clearCommandStageTimer(checkId) {
  clearTimeout(commandStageTimers.get(checkId))
  commandStageTimers.delete(checkId)
}

// The farm job for one stage row. The payload mirrors Preflight's: the plan on
// record, its hash and runner, the checkout fields and the test-login file's
// path — never a value. A refused or failed hand-off fails the stage.
function dispatchCommandStage(checkId) {
  const row = commandCheckRow(checkId)
  if (!row || row.status !== 'pending') return
  armCommandStageTimer(checkId, COMMAND_STAGE_TIMEOUT_MS[row.stage])
  if (!FARM_URL) {
    setTimeout(() => settleCommandStage(checkId, mockCommandStage(row)), latency()).unref?.()
    return
  }
  const payload = commandStagePayload(row)
  if (!payload) return failCommandStage(checkId, 'command_check_error')
  farmFetch('/commands/check', payload).catch((err) => {
    const unavailable = (err.status === 409 && err.code === 'sandbox_unavailable') || isFarmNetworkFailure(err) || [err.code, err.cause?.code].includes('ECONNREFUSED')
    failCommandStage(checkId, unavailable ? 'command_check_unavailable' : 'command_check_error')
  })
}

function commandStagePayload(row) {
  const item = getItem(row.item_id)
  const plan = currentRunPlan(row.item_id)
  const planArtifact = latestArtifact(row.item_id, RUN_PLAN_STEP_INDEX)
  if (!item || !plan || !planArtifact) return null
  const project = hasNoProject(db, item.project_id)
    ? null
    : db.prepare('SELECT id, name, isolation, github_token_ref, run_user FROM project WHERE id = ?').get(item.project_id)
  const testEnvFile = getRepoTestEnvFile(item.repo)
  const target = findTargetByRepo(item.repo)
  return {
    check_id: row.id,
    stage: row.stage,
    command_index: row.command_index,
    command_hash: row.command_hash,
    item: { id: item.id, kind: itemKindOf(item), repo: item.repo },
    ...(project ? { project: taskProject(project) } : {}),
    plan_artifact: planArtifact,
    plan_hash: plan.hash,
    runner: plan.runner,
    ...jobEnvFields(item.repo),
    ...(testEnvFile ? { test_env_file: testEnvFile } : {}),
    deploy_running: runningDeployFor(item.repo),
    ...(target?.stateKey ? { deploy_state_key: target.stateKey } : {}),
    service_tags: serviceTagsFor(plan.block),
  }
}

// Demo mode has no farm: every stage passes, except the one an item's title
// names as `[mock-fail:<stage>]` (how the e2e seed drives a failure).
const MOCK_STAGE_FAILURES = {
  audit: { gaps: [{ kind: 'tool', name: 'jq' }] },
  preflight: { gaps: [{ kind: 'env', name: 'DEMO_DB_URL' }], env: [{ name: 'DEMO_DB_URL', set: false }] },
  rehearsal: { failures: [{ what: 'dry run', reason: 'rehearsal_dry_run_failed', exit: 1 }] },
}
function mockCommandStage(row) {
  const fail = /\[mock-fail:(audit|preflight|rehearsal)\]/.exec(getItem(row.item_id)?.title ?? '')?.[1] === row.stage
  return {
    stage: row.stage,
    status: fail ? 'fail' : 'pass',
    command_hash: row.command_hash,
    reason: fail ? 'command_check_failed' : null,
    summary: fail ? MOCK_STAGE_FAILURES[row.stage] : {},
  }
}

// A stage's result, from the farm's callback or the demo mock. On a pass the
// next stage starts (or, after the rehearsal, the Approve card may show); on
// a fail the item goes back to Run plan. Returns the route's answer, or a
// recordStageResult refusal (not_found, stale_check, bad_body).
export function settleCommandStage(checkId, { stage, status, command_hash: commandHash, reason = null, summary = null } = {}) {
  const recorded = recordStageResult(checkId, { stage, status, commandHash, reason, summary })
  if (recorded.error) return recorded
  clearCommandStageTimer(checkId)
  const { row } = recorded
  const pending = patchCheckedBy(row)
  if (!recorded.passed) return { ok: true, next: null, returnedTo: pending ? returnForFailedCheck(row, pending) : null }
  if (!pending) return { ok: true, next: null, returnedTo: null }
  if (recorded.next) {
    const next = startNextStage(checkId)
    if (next.error) return { ok: true, next: null, returnedTo: null }
    notifyChange()
    dispatchCommandStage(next.checkId)
    return { ok: true, next: next.stage, returnedTo: null }
  }
  addEvent(row.item_id, {
    who: 'Horizon',
    text: `patched command ${pending.index + 1} of ${pending.count} passed its contract audit, preflight and rehearsal — approve it with the PIN`,
    color: '#0E6E74',
    initials: 'HZ',
  })
  notifyChange()
  return { ok: true, next: null, returnedTo: null }
}

// A stage that timed out, errored or could not run — a fail, never a pass.
function failCommandStage(checkId, reason) {
  clearCommandStageTimer(checkId)
  const failed = failStage(checkId, reason)
  if (failed.error) return failed
  const pending = patchCheckedBy(failed.row)
  return { ok: true, returnedTo: pending ? returnForFailedCheck(failed.row, pending) : null }
}

// HO-845: back to Run plan, paused — so no agent rewrites the plan and nothing
// dispatches — with one feedback row naming the failed stage. The owner patch
// and every per-command hash stay as they are: k stays unapproved and the
// other commands keep their approval (an automated outcome: no plan reset).
function returnForFailedCheck(row, pending) {
  const id = row.item_id
  const stage = COMMAND_STAGE_LABELS[row.stage]
  sendBackTo(id, RUN_PLAN_STEP_INDEX, {
    feedback: `The owner's patch of command ${pending.index + 1} of ${pending.count} failed its ${stage} (${row.reason}). It was not approved; every other command keeps its approval. Patch the command again, or write a new plan.`,
    source: COMMAND_CHECK_SENDBACK_SOURCE,
    keepCommandPatch: true,
    event: {
      who: 'Horizon',
      text: `patched command ${pending.index + 1} of ${pending.count} failed its ${stage} (${row.reason}) — back to “${STEPS[RUN_PLAN_STEP_INDEX].label}”, paused; no Approve card, and the other commands keep their approval`,
      color: '#9C333E',
      initials: 'HZ',
    },
  })
  db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
  notifyChange()
  return STEPS[RUN_PLAN_STEP_INDEX].label
}

// Fails every pending stage past its timeout at `nowMs`; returns how many.
export function sweepStaleChecks(nowMs = Date.now()) {
  let failed = 0
  for (const row of staleChecks(nowMs)) if (!failCommandStage(row.id, 'command_check_timeout').error) failed += 1
  return failed
}

// Boot: stale stages fail; the rest get their timers back (the farm may still
// answer; demo mode's mock died with the process, so it runs again); a patch
// that reached the gate with no checks gets them.
function resumeCommandChecks(nowMs = Date.now()) {
  const failed = sweepStaleChecks(nowMs)
  for (const row of pendingChecks()) {
    if (!FARM_URL) {
      dispatchCommandStage(row.id)
      continue
    }
    armCommandStageTimer(row.id, Date.parse(`${row.started_at.replace(' ', 'T')}Z`) + COMMAND_STAGE_TIMEOUT_MS[row.stage] - nowMs)
  }
  for (const { id } of db.prepare('SELECT id FROM work_item WHERE cursor = ? AND command_patch_json IS NOT NULL').all(APPROVE_RUN_GATE_INDEX)) {
    startPatchedCommandChecks(id)
  }
  return { failed }
}

// HZ-379: the hold in kick() above. One check per item at a time; a check
// that finds the code not live yet logs why once per reason and checks again
// in SPAWN_RECHECK_MS. A restart drops the timer, and init()'s
// resumeActiveItems() kicks the item again.
export const SPAWN_RECHECK_MS = 60 * 1000
const spawnChecking = new Set()
const spawnHolds = new Map() // item id -> the last reason logged
const spawnRechecks = new Map() // item id -> its one re-check timer

function holdForSpawnedCode(id, opts) {
  if (spawnChecking.has(id)) return
  spawnChecking.add(id)
  const item = getItem(id)
  const label = STEPS[item.cursor].label
  spawnedCodeLive(item)
    .then((live) => {
      spawnChecking.delete(id)
      if (live.ready) {
        kick(id, { ...opts, spawnedCode: { sha: live.sha } })
        return
      }
      if (spawnHolds.get(id) !== live.reason) {
        spawnHolds.set(id, live.reason)
        addEvent(id, {
          who: 'Horizon',
          text: `“${label}” waits for the code it asked for: ${live.reason}`,
          color: '#DFA200',
          initials: 'HZ',
        })
        notifyChange()
      }
      clearTimeout(spawnRechecks.get(id))
      spawnRechecks.set(id, setTimeout(() => kick(id, opts), SPAWN_RECHECK_MS).unref())
    })
    .catch((err) => {
      spawnChecking.delete(id)
      console.warn(`spawn: ${id} could not check its spawned code: ${err.message}`)
    })
}

// HZ-358: a skipped deploy leaves no release on the item.
function clearReleaseFields(id) {
  db.prepare("UPDATE work_item SET release_tag = NULL, release_url = NULL, updated_at = datetime('now') WHERE id = ?").run(id)
}

// ---- farm-dispatched steps ----

async function dispatchToFarm(id, stepIndex, runId, attempt, scope, checkoutSha = null, runsOn = null) {
  const step = STEPS[stepIndex]
  let item = getItem(id)

  // HZ-304: an unready repo fails here, in this call — before the queue
  // watchdog below is armed and before a release is published or an agent
  // spent. No timer, no poll; the reason is untagged, so never auto-retried.
  const unready = readinessFailure(item, stepIndex)
  if (unready) return failFarmRun(runId, unready)

  // HZ-358: a repo marked 'no deploy' with no target has nothing to ship. No
  // release, no farm run: step 14 completes here as "not deployed". A tag
  // left by an earlier attempt is cleared so gate 15 shows none. HZ-1047: no
  // agent ran, so its usage is zero, labelled non-agent.
  const skip = stepIndex === DEPLOY_STEP_INDEX ? deploySkipReason(item) : null
  if (skip) {
    clearReleaseFields(id)
    return completeFarmRun(runId, {
      summary: skip,
      artifacts: { artifact_md: deploySkipArtifact(item), verdict: { verdict: 'pass' }, usage: { agent_run: false } },
    })
  }

  // HO-901: an sl item has no issue but is no demo item, and there is no sl
  // release path yet. The step fails here by name — never the release-less
  // skip below, never a GitHub call. Untagged, so never auto-retried.
  if (stepIndex === DEPLOY_STEP_INDEX && isTaskBackedItem(item)) return failFarmRun(runId, deployUnsupportedReason(item))

  // Queue watchdog: bounds how long a step may sit queued behind other work
  // before the farm actually launches an agent on it. Deliberately NOT
  // step-type-dependent (queue delay is about farm contention, not what the
  // step does) and deliberately much shorter than the execution budget below
  // — if the farm never calls back to confirm a launch (POST .../started),
  // this is what catches a step that's stuck in the queue (or a farm that's
  // down, or a lost task file) within a bounded window (HZ-57). HZ-1079: when
  // it fires, a step still waiting in a queue that moves is re-armed, not
  // failed (onQueueWatchdog).
  armQueueWatchdog(runId, Date.now() + FARM_QUEUE_TIMEOUT_MS)

  // HO-837: a code-run step gets no release, no inputs, no feedback, no
  // persona and no provider — only what its farm code checks.
  if (step.codeRun) return dispatchCodeRun(id, stepIndex, runId, attempt)

  // Deploy's real side effect — publishing the GitHub release that the
  // self-deploy webhook picks up — needs the GitHub token, which only this
  // Node process holds; the farm never gets it. So this side publishes the
  // release itself, BEFORE handing the step to the farm, and the farm's
  // DevOps agent only does what it actually has the credentials and tools
  // for: deep post-deploy verification of the already-published release.
  let releaseFields = {}
  // HZ-275: where and how long the farm waits for this release to go live
  // before its smoke check. Absent for a repo with no deploy target.
  let deployWait = null
  const shipped = stepIndex === DEPLOY_STEP_INDEX ? deployQueue.releasedEntryFor(id) : null
  if (shipped) {
    // HZ-333: a deploy queue batch already published and deployed this
    // item's release; the wait bound counts from that deploy's start.
    releaseFields = { release_tag: shipped.tag, release_url: shipped.release_url }
    deployWait = deployWaitFor(item.repo, { startedAt: shipped.startedAtMs, tag: shipped.tag, mergeSha: shipped.merge_sha })
  } else if (stepIndex === DEPLOY_STEP_INDEX && hasGithubIssue(item)) {
    try {
      const release = await forRepo(item.repo).vcs.createDeployRelease(item)
      releaseFields = { release_tag: release.tag_name, release_url: release.html_url }
      db.prepare("UPDATE work_item SET release_tag = ?, release_url = ?, updated_at = datetime('now') WHERE id = ?").run(
        release.tag_name,
        release.html_url,
        id,
      )
    } catch (err) {
      return failFarmRun(runId, `publishing the release failed: ${err.message}`)
    }
    // The world may have changed while awaiting the GitHub call (a human
    // could have cancelled/rejected the item) — re-check before dispatching.
    if (!runStillActive(runId)) return
    item = getItem(id)
    deployWait = deployWaitFor(item.repo)
  }

  // HZ-236: step 9 sees every other in-flight item's footprint and the
  // decision the server will apply. Context only: completeFarmRun recomputes
  // and applies. Awaited before the feedback stamp below, so a run cancelled
  // meanwhile never marks feedback delivered that it did not send.
  let overlapInput = null
  if (stepIndex === overlapStepIndex(item)) {
    let check
    try {
      check = await computeOverlap(id)
    } catch (err) {
      check = overlapFailure(id, err)
    }
    if (!runStillActive(runId)) return
    overlapInput = { label: OVERLAP_INPUT_LABEL, content: renderOverlapInput(check) }
  }

  // HZ-349: step 12 reads its test evidence from the stored per-test results,
  // never from the worktree. Waits only when the implement run's rows are
  // known to be on their way (farmd posts them just after the result).
  if (stepIndex === REVIEW_STEP_INDEX) {
    const pendingRunId = storedResultsPending(id)
    if (pendingRunId !== null) {
      await waitForStoredResults(id, pendingRunId)
      if (!runStillActive(runId)) return
    }
  }
  // HO-852: and, with a frozen design canvas, every shot of the implement
  // run's publish — a GitHub read, so awaited before the feedback stamp too.
  let reviewShots = null
  if (stepIndex === REVIEW_STEP_INDEX && designRequired(item) && canvasInput(id, stepIndex)) {
    reviewShots = await reviewShotsInput(item)
    if (!runStillActive(runId)) return
  }

  // HZ-204: built BEFORE the delivered_at stamp below, so this attempt's own
  // pending feedback rides in `feedback` only, never twice.
  const projectContext = step.runsIn === 'pm' ? buildProjectContext(id) : null

  // Undelivered human feedback rides along and is considered delivered. Jobs
  // run fixed commands, so feedback stays queued for Verify & report instead.
  const feedback = step.runsIn === 'job' ? [] : db
    .prepare('SELECT message, target, created_at FROM feedback WHERE item_id = ? AND delivered_at IS NULL')
    .all(id)
  if (feedback.length > 0) {
    db.prepare(
      "UPDATE feedback SET delivered_at = datetime('now'), delivered_run_id = ? WHERE item_id = ? AND delivered_at IS NULL",
    ).run(runId, id)
  }

  // Prior artifacts (options analysis, impl plan, reviews) give later agents
  // their working context — the implement step reads the approved plan, and
  // the review step reads the implement step's check-runner evidence (its
  // pass/fail note lives in step_run.output, not artifact, since implement
  // never sets artifact — without the OR clause the QA reviewer would never
  // see proof that regression tests actually ran). Keep only the
  // most-recently-completed row per step_index: a re-run step's superseded
  // attempt must not ride along next to the current one. Only steps BEFORE
  // this one count as prior: after a send-back, the item's earlier cycle
  // left done artifacts at and after this step (e.g. step 8's own old QA
  // verdict and step 9's summary of it). Feeding those back biases the
  // re-review toward its own stale conclusion and, on HZ-128, pushed the
  // total 3 chars over budget so HZ-105 refused the required plan forever.
  // HZ-539: global steps' rows only — a sub-step row shares its anchor's
  // step_index and must not win the MAX(id) over it.
  const rows = db
    .prepare(
      `SELECT step_index, artifact, output FROM step_run
       WHERE item_id = ? AND status = 'done' AND (artifact IS NOT NULL OR step_index = ?)
         AND step_index < ? AND substep_id IS NULL
         AND id IN (
           SELECT MAX(id) FROM step_run
           WHERE item_id = ? AND status = 'done' AND (artifact IS NOT NULL OR step_index = ?) AND substep_id IS NULL
           GROUP BY step_index
         )
       ORDER BY id`,
    )
    .all(id, IMPLEMENT_STEP_INDEX, stepIndex, id, IMPLEMENT_STEP_INDEX)
    .map((row) => ({ step_index: row.step_index, artifact: row.artifact ?? row.output ?? '' }))
  // HZ-434: Verify & report gets a notice of anything cut, read first.
  // HZ-771: its Run plan and Execute rows go whole, as files, so neither is
  // budgeted or named in the notice.
  const { evidence, rest: verifyRows } =
    stepIndex === VERIFY_REPORT_STEP_INDEX ? splitVerifyEvidence(rows) : { evidence: null, rest: null }
  const { budgeted, notice: truncationNotice } = evidence
    ? budgetVerifyInputs(id, verifyRows)
    : { budgeted: budgetArtifacts(rows), notice: null }

  // HZ-105: a step whose `requires` names a prior artifact must never review
  // it half-shown — the exact HZ-102 failure shape was a reviewer judging a
  // quarter of an implementation plan and reporting the rest as absent. If
  // the budget allocator had to truncate a required artifact, stop here:
  // no dispatch, no verdict, no artifact. failFarmRun pauses the item and
  // names the artifact, its full size, and the shortfall — a capacity
  // decision for a human, never auto-retried (see AUTO_RETRY_REASONS).
  const missingRequired = missingRequiredInputs(step, verifyRows ?? rows, budgeted, itemKindOf(item))
  if (missingRequired.length > 0) {
    const detail = missingRequired
      .map((m) => `"${m.label}" needs ${m.fullLen} chars, only ${m.gotLen} could be supplied (${m.fullLen - m.gotLen} short)`)
      .join('; ')
    return failFarmRun(runId, `required input incomplete: ${detail}`, REASON.REQUIRED_INPUT_INCOMPLETE)
  }
  // HO-838: only Execute awaits — its prerequisite re-check is a farm call.
  // Every other step still dispatches in the same tick, as before. A Stop
  // during the re-check leaves the run inactive, so nothing is dispatched.
  if (stepIndex === EXECUTE_STEP_INDEX) {
    if (await refuseUnapprovedRun(runId, id, stepIndex)) return
    if (!runStillActive(runId)) return
  }
  if (step.runsIn === 'job') return dispatchJob(id, stepIndex, runId, attempt)

  // HZ-801: each stored input carries the full URL of its artifact page, so
  // the step-9 digest links real artifacts instead of guessing step numbers.
  // Built from the entry's own step, never this one. Synthetic inputs (the
  // truncation notice, overlap, golden cases, stored results) get none.
  const artifacts = budgeted.map(({ label, content, stepIndex: inputStep }) => ({
    label,
    content,
    url: artifactUrl(id, inputStep),
  }))
  if (truncationNotice) artifacts.unshift(truncationNotice)
  if (overlapInput) artifacts.push(overlapInput)
  const goldenInput = goldenCasesInput(id, stepIndex)
  if (goldenInput) artifacts.push(goldenInput)
  // HO-852: the frozen design canvas, right after golden cases, for Plan
  // options, Implement and Automated review. Automated review also gets every
  // shot of the implement run's publish (read above), and the farm stages
  // both for its role note (design_canvas below). Nothing is approved here.
  const canvas = designRequired(item) ? canvasInput(id, stepIndex) : null
  if (canvas) artifacts.push(canvas)
  let designReview = null
  if (canvas && reviewShots) {
    const { commit, ...shotsInput } = reviewShots
    artifacts.push(shotsInput)
    designReview = { canvas_url: approvedDesign(id).canvasUrl, shots_commit: commit }
  }
  if (stepIndex === REVIEW_STEP_INDEX) artifacts.push(buildStoredResultsInput(id))
  // HZ-463: a Plan's review steps read the current draft, the Inventory's
  // gaps and the open items in scope. Context only: completeFarmRun decides.
  if (isPlanReviewStep(stepIndex)) artifacts.push(planReviewInput(item))
  // HZ-207: every farm step carries its own project; farmd refuses one
  // without a project or repo and never falls back to a global project.
  // HZ-654: an `Unlinked items` item is sent with no project, as a NULL one was.
  const project =
    hasNoProject(db, item.project_id)
      ? null
      : db
          .prepare('SELECT id, name, provider_defaults_json, runs_on_default, definitions_enabled, isolation, github_token_ref, run_user FROM project WHERE id = ?')
          .get(item.project_id)
  // HZ-188: an implement run on a PR GitHub reports as conflicted (a
  // resolve-conflicts escalation, or any other send-back while main has moved
  // underneath it) must start on a branch that already has origin/main merged
  // in — otherwise the agent reworks the old base and the conflict survives
  // (HZ-125, HZ-144). The farm does the merge and lists the conflicted files
  // in the prompt; this only says when. pr_mergeable is the raw column here:
  // 0 is "GitHub reports conflicts", null is unknown.
  const mergeMain = stepIndex === IMPLEMENT_STEP_INDEX && item.pr_mergeable === 0
  warnStaleStepChoice(id, stepIndex, item, project)
  // HO-850: read off the run, as dispatch stored it — never re-derived from
  // the item, whose substep_cursor may have moved since (HZ-182's rule).
  const runSubstepId = db.prepare('SELECT substep_id FROM step_run WHERE id = ?').get(runId)?.substep_id ?? null
  const substep = substepTaskField(item, stepIndex, runSubstepId)
  const truncatedLabels = budgeted.filter((a) => a.truncated).map((a) => a.label)
  if (truncatedLabels.length > 0) {
    addEvent(id, {
      who: 'Horizon',
      text: `artifact truncated for context budget: ${truncatedLabels.join(', ')}`,
      color: '#9C333E',
      initials: 'HZ',
    })
  }

  farmFetch('/steps/run', {
    run_id: runId,
    attempt,
    artifacts,
    // HZ-771: Verify & report's evidence, each stored artifact whole and
    // already redacted. Absent on every other step.
    ...(evidence ? { evidence } : {}),
    item: {
      id: item.id,
      // HZ-383: farmd and step_agent pick the step's runner by kind and label.
      kind: itemKindOf(item),
      // HZ-435: the lane picks step 6's and step 8's narrower prompts.
      lane: laneOf(item),
      title: item.title,
      desc: item.desc,
      metric: item.metric,
      guardrails: item.guardrails,
      priority: item.priority,
      repo: item.repo,
      issue: item.issue,
      personas: item.personas,
      // HZ-357: copied into the task here, so a choice changed after this
      // hand-off applies to the next dispatch, never to this run. HZ-370:
      // merged with the project's defaults (the item's choice wins), copied
      // the same way; a step with neither keeps today's routing. HZ-422: a
      // usage-limit fallback overrides this task's copy only — the stored
      // choice is never rewritten.
      providerChoices: {
        ...resolveStepProviders(item.providerChoices, providerDefaultsFromRow(project), runsOnDefaultFromRow(project)),
        ...(runsOn ? { [stepIndex]: entryKey(runsOn) } : {}),
      },
      ...releaseFields,
    },
    // HZ-709: the key names the step; farmd finds it by key and falls back
    // to the index only for a task queued before keys.
    step: { key: stepKeyAt(stepIndex), index: stepIndex, label: step.label, agent: step.agent },
    // HZ-535: definitionsEnabled tells the farm to read the project's own
    // personas. Sent only when the switch is on AND the project's file loads,
    // so a project with no definitions gets exactly today's payload; a farm
    // that sees it missing stays global.
    ...(project ? { project: { ...taskProject(project), ...(projectPersonaOverlay(project) ? { definitionsEnabled: true } : {}) } } : {}),
    feedback,
    ...(mergeMain ? { merge_main: true } : {}),
    ...(deployWait ? { deploy_wait: deployWait } : {}),
    ...(scope ? { scope } : {}),
    // HZ-379: the deployed commit a step that waited for spawned code runs on.
    ...(checkoutSha ? { checkout_sha: checkoutSha } : {}),
    ...(projectContext ? { project_context: projectContext } : {}),
    // HO-850: a sub-step run names its sub-step (id, label, output). Absent on
    // every global run, so their bodies are unchanged.
    ...(substep ? { substep } : {}),
    // HZ-1002: a golden_cases sub-step run in a registry project lists the
    // documents its cases may cite. Absent on every other run.
    ...citableDocsField(item, substep),
    // HO-851: only for an item with a design sub-step (designTaskFields).
    ...designTaskFields(item, stepIndex, runSubstepId),
    // HZ-1045: "Define the outcome" of an item the `ui` flag would add a
    // sub-step to, not flagged yet (uiTaskFields). Absent otherwise.
    ...uiTaskFields(item, stepIndex, runSubstepId),
    // HZ-801: where this step's own artifact will be served.
    artifact_url: artifactUrl(id, stepIndex, substep ? runSubstepId : null),
    ...checkCommandsField(item),
    ...planScopeField(item),
    ...rulesOverrideField(project?.name, item.repo),
    // HZ-930: the Eng implement run of a repo marked for web guidance (never a
    // sub-step run at that anchor). Absent otherwise, so every other body is
    // unchanged.
    ...(substep ? {} : webGuidanceField(item, stepIndex, project?.name)),
    // HZ-541: the metric steps and Eng plan prompts then ask for the set and
    // its metric line. Absent on every other step, and for every item without
    // golden cases.
    ...(GOLDEN_PROMPT_STEP_INDEXES.includes(stepIndex) && goldenCasesRequired(item) ? { golden_cases: true } : {}),
    // HO-852: Automated review of an item with a frozen design canvas — the
    // farm stages the canvas and the listed commit's shots, and appends the
    // design review role note. Absent on every other step and item.
    ...(designReview ? { design_canvas: designReview } : {}),
    // HO-862: the steps that may return a web page, on a project with web-page
    // visuals on (never a tenant). Absent otherwise, so every other body is
    // unchanged.
    ...(visualPagesFor(item, stepIndex) ? { visual_pages: true } : {}),
    // HZ-431: Run plan's prompt names the interpreter Execute will use, so it
    // gets the same checkout and venv setting the Execute dispatch carries.
    // HZ-491: plus where a plan that sets no runner will run.
    ...(stepIndex === RUN_PLAN_STEP_INDEX ? { ...jobEnvFields(item.repo), runner: defaultRunnerFor(item.repo) } : {}),
    // HO-843: an owner patch waiting for its check — the farm re-checks this
    // artifact's `requires` with no agent and hands it back byte for byte.
    ...(stepIndex === RUN_PLAN_STEP_INDEX ? patchedArtifactField(id, item.repo) : {}),
    // HO-843: and once it passed, Impact review leaves the task clone where
    // the passed commands ran, so Execute can carry them.
    ...(stepIndex === IMPACT_REVIEW_STEP_INDEX && commandPatchState(id)?.mode === 'command' ? { command_patch: true } : {}),
    // HZ-738: Assess and Impact review get the same checkout fields when the
    // target has a task clone, so they fast-forward it before they read
    // (never runner: only Run plan's prompt names it). Without one their
    // payload is unchanged.
    ...((stepIndex === ASSESS_STEP_INDEX || stepIndex === IMPACT_REVIEW_STEP_INDEX) && findTargetByRepo(item.repo)?.taskDir
      ? jobEnvFields(item.repo)
      : {}),
  }).catch((err) => {
    // A refused task is not an unreachable farm: say why, and don't retry.
    if (err.status === 400 && Object.hasOwn(FARM_REFUSALS, err.code ?? '')) return failFarmRun(runId, FARM_REFUSALS[err.code])
    failFarmRun(runId, `could not hand the step to the farm: ${err.message}`, REASON.UNREACHABLE)
  })
}

// HO-843: the patched artifact a Run plan run checks, with the runner the
// patched plan's Execute will use; {} when no owner patch waits.
function patchedArtifactField(id, repo) {
  const patch = commandPatchState(id)
  if (!patch || patch.checked === true || typeof patch.artifact !== 'string') return {}
  const block = extractRunPlan(patch.artifact)
  return { patched_artifact: patch.artifact, ...(block ? { runner: effectiveRunner(block, defaultRunnerFor(repo) === 'container') } : {}) }
}

// HZ-245: the repo's Admin-configured check commands ride with the task, read
// from the DB at dispatch. Absent (never null) when nothing is configured.
// HZ-304: then the farm's checks fail by name, unless checks_waiver rides too.
// HZ-494: the repo's test-login env file path rides beside them, whenever set
// — on implement, deploy and conflict-resolve alike. Never its values.
// HZ-750: targeted_slots rides beside check_commands when the owner opted a
// slot into a fix round's targeted run; absent otherwise.
export function checkCommandsField(item) {
  const testEnvFile = getRepoTestEnvFile(item.repo)
  const envField = testEnvFile ? { test_env_file: testEnvFile } : {}
  const checkCommands = getRepoCheckCommands(item.repo)
  if (checkCommands) {
    const targeted = getRepoTargetedSlots(item.repo)
    return { check_commands: checkCommands, ...(targeted.length ? { targeted_slots: targeted } : {}), ...envField }
  }
  const waiver = checksWaiverFor(item)
  return { ...(waiver ? { checks_waiver: waiver } : {}), ...envField }
}

// HZ-930: { web_guidance: true } for the implement step of a repo marked in
// Admin (project_repo.web_guidance) or listed in its project's steps.json
// `webGuidance.repos`; {} otherwise — never false. The one place the two
// sources are combined. Read at dispatch, so a new mark applies to the next run.
export function webGuidanceField(item, stepIndex, projectName) {
  if (stepIndex !== IMPLEMENT_STEP_INDEX || !item?.repo) return {}
  const repo = item.repo.toLowerCase()
  const marked = getRepoConfig(item.repo)?.webGuidance || webGuidanceRepos(projectName).some((r) => r.toLowerCase() === repo)
  return marked ? { web_guidance: true } : {}
}

// HZ-447: a Plan's farm steps carry its repo scope — the repos Inventory and
// Design may read, each with its latest check, and every other connected
// repo, which the farm only masks. Absent for every other kind.
// HZ-991: plus `handed_off`, the drafts other Plans held for this Plan's
// project and handed off (title, outcome and repo, capped) — offered to its
// agent, never filed. Absent when there are none, so the body is unchanged.
export function planScopeField(item) {
  if (itemKindOf(item) !== 'plan') return {}
  const { repos, outOfScope } = getPlanScope(item.id)
  const handedOff = handedOffTo(item.project_id ?? null).filter((d) => d.plan !== item.id)
  return { plan_scope: { repos, out_of_scope: outOfScope, ...(handedOff.length ? { handed_off: handedOff } : {}) } }
}

// ---- repo readiness (HZ-304) ----
// Horizon never silently builds or ships an unready repo. Both rules read the
// DB at the moment of dispatch; nothing is cached. An item with no repo (a
// demo item) is never judged.

// The named reason an implement or deploy step must not start, or null.
// Implement needs check commands, or the repo marked 'no checks'. Deploy
// needs a deploy_target row for the repo, or the repo marked 'no deploy' —
// whether or not the item has an issue. A target that exists but fails
// re-validation is not "missing": it takes the deploy path exactly as before.
export function readinessFailure(item, stepIndex) {
  if (!item?.repo) return null
  if (stepIndex === IMPLEMENT_STEP_INDEX) {
    const config = getRepoConfig(item.repo)
    if (config?.checks || config?.noChecks) return null
    return `no check commands configured for ${item.repo}`
  }
  if (stepIndex === DEPLOY_STEP_INDEX) {
    if (getRepoConfig(item.repo)?.noDeploy || findTargetByRepo(item.repo)) return null
    return `no deploy target configured for ${item.repo}`
  }
  return null
}

// Why a repo with no check commands may still run checks for this item, or
// null. Configured commands always win: no waiver is ever sent beside them.
// 'predates_enforcement' covers an item whose implement started before the
// repo was enforced: it may pre-merge and resolve conflicts as before. A
// send-back to implement still fails at dispatch (readinessFailure).
export function checksWaiverFor(item) {
  const config = item?.repo ? getRepoConfig(item.repo) : null
  if (!config || config.checks) return null
  if (config.noChecks) return CHECKS_WAIVER.NO_CHECKS
  if (implementStartedBefore(item.id, config.enforcedSince)) return CHECKS_WAIVER.PREDATES_ENFORCEMENT
  return null
}

// HZ-246: project/repo rules saved in Admin, read from the DB at dispatch
// (farmd refreshes them again when it claims the task). Absent when neither
// scope has DB rules, so farmd reads the files exactly as before and an older
// farm sees no new key.
function rulesOverrideField(projectName, repo) {
  const overrides = servedRulesFor(projectName, repo)
  return Object.keys(overrides).length > 0 ? { rules_override: overrides } : {}
}

// HZ-245: Admin's placeholders — what farmd's auto-detection finds for the
// repo on its hub clone. Read-only, short timeout; a farm that is off or
// unreachable yields available:false and the UI shows empty placeholders.
export async function fetchCheckDefaults(repo) {
  const empty = { available: false, defaults: { install: null, test: null, lint: null, e2e: null, screenshots: null } }
  if (!FARM_URL) return empty
  try {
    const data = await farmFetch('/repos/check-defaults', { repo }, { timeoutMs: 5000 })
    return { available: true, defaults: { ...empty.defaults, ...(data.defaults || {}) } }
  } catch {
    return empty
  }
}

// HZ-662: the `project` dict every farm lane sends — the agent lane
// (dispatchToFarm) and the job lane (dispatchJob) alike, so neither can drop a
// field the other sends. The isolation fields carry the $NAME reference only;
// farmd refuses the task when they are incomplete.
function taskProject(row) {
  return { id: row.id, name: row.name, ...isolationFields(row) }
}

const FARM_REFUSALS = {
  'missing project': 'missing project: this item belongs to no project, so the farm cannot run it',
  'missing item.repo': 'missing repo: this item has no repository, so the farm cannot run it',
  'step kind mismatch': "step kind mismatch: this step does not belong to the item's kind",
  jobs_disabled: 'job runs are disabled on the farm (FARM_JOBS_ENABLED=0)',
  job_already_running: 'a job is already running for this item',
  job_runner_missing: 'the job named no runner (host or container), so the farm refused it',
  isolation_refused: 'the farm refused this tenant item: its isolation settings are incomplete',
  // HZ-663: the token ref did not resolve, the test-env file is outside the
  // project's own directory, or tenant runs are not switched on yet.
  tenant_launch_refused:
    "the farm refused this tenant item: it needs the project's own token and test-env file, and tenant runs are not switched on yet",
}

// HZ-415: the deploy-target checkout the plan's cwd resolves inside. Read on
// every dispatch (Resume included); farmd refuses a null one. HZ-431: plus the
// target's venv setting (null: `<repo_dir>/.venv` if it exists), which the
// farm bounds inside that checkout.
// HZ-440: a target's taskDir, when set, replaces repoDir here — a separate
// clone, never the deploy checkout — and task_clone tells the Execute runner
// to fast-forward it first. HZ-738: Assess, Run plan and Impact review get
// the same fields and fast-forward the clone too, before they read it, under
// an exclusive lock that Execute holds shared for its whole run — so a step
// never moves HEAD under a live job (farm/task_clone.py clone_lock).
// HZ-416: plus the throwaway container's pinned image and CPU/memory limits.
// HZ-491: a repo with no image pinned runs a plan that sets no runner on the
// host (store.js defaultRunnerFor). Only a plan that asks for the container
// explicitly reaches the farm with no image, and the farm refuses it closed.
function jobEnvFields(repo) {
  const target = findTargetByRepo(repo)
  return {
    repo_dir: target?.taskDir ?? target?.repoDir ?? null,
    venv_dir: target?.venvDir ?? null,
    ...(target?.taskDir ? { task_clone: true } : {}),
    container_image: target?.containerImage ?? null,
    cpu_limit: target?.cpuLimit ?? null,
    memory_limit: target?.memoryLimit ?? null,
  }
}

// HO-838: the fields Execute gets, shared by dispatchJob and the dispatch
// re-check, so the two payloads cannot drift apart. Includes the approved
// plan, runner, checkout fields, test-env path, deploy state and service
// tags — never a secret value. The re-check then sees exactly what Execute
// would run.
export function jobRequest(id) {
  const item = getItem(id)
  if (!item) return {}
  const projectRow =
    hasNoProject(db, item.project_id)
      ? null
      : db.prepare('SELECT id, name, isolation, github_token_ref, run_user FROM project WHERE id = ?').get(item.project_id)
  const planArtifact = latestArtifact(id, RUN_PLAN_STEP_INDEX) ?? ''
  const approved = db.prepare('SELECT approved_plan_hash, approved_runner FROM work_item WHERE id = ?').get(id) ?? {}
  const target = findTargetByRepo(item.repo)
  const testEnvFile = getRepoTestEnvFile(item.repo)
  const plan = currentRunPlan(id)
  return {
    item: { id: item.id, kind: itemKindOf(item), repo: item.repo },
    ...(projectRow ? { project: taskProject(projectRow) } : {}),
    plan_artifact: planArtifact,
    approved_hash: approved.approved_plan_hash ?? '',
    runner: approved.approved_runner ?? '',
    ...jobEnvFields(item.repo),
    ...(testEnvFile ? { test_env_file: testEnvFile } : {}),
    ...(target?.stateKey ? { deploy_state_key: target.stateKey } : {}),
    deploy_running: runningDeployFor(item.repo),
    service_tags: serviceTagsFor(plan?.block ?? {}),
  }
}

// HZ-378: hands an Execute step to the farm's job lane. The payload carries
// the plan artifact and the approved hash — never secret values, which farmd
// resolves farm-side. The queue watchdog (armed by dispatchToFarm before this
// runs) still bounds the handoff; no execution timer is ever armed for jobs.
// HO-838: shares jobRequest with the dispatch re-check so the two payloads
// cannot drift apart.
function dispatchJob(id, stepIndex, runId, attempt) {
  const step = STEPS[stepIndex]
  const req = jobRequest(id)
  if (!req.plan_artifact || !req.approved_hash || !req.runner) {
    return failFarmRun(runId, 'the run plan was never approved — approve it at Approve the run first')
  }
  farmFetch('/steps/run', {
    run_id: runId,
    attempt,
    item: req.item,
    // HZ-709: the key names the step; farmd finds it by key and falls back
    // to the index only for a task queued before keys.
    step: { key: stepKeyAt(stepIndex), index: stepIndex, label: step.label, agent: step.agent },
    ...(req.project ? { project: req.project } : {}),
    plan_artifact: req.plan_artifact,
    approved_hash: req.approved_hash,
    // HO-843: each approved command's hash, and after a per-command
    // re-approval the index Execute may carry passed commands up to.
    ...approvedCommandFields(id),
    runner: req.runner,
    repo_dir: req.repo_dir,
    venv_dir: req.venv_dir,
    ...(req.task_clone ? { task_clone: true } : {}),
    container_image: req.container_image,
    cpu_limit: req.cpu_limit,
    memory_limit: req.memory_limit,
    ...(req.test_env_file ? { test_env_file: req.test_env_file } : {}),
    ...(req.deploy_state_key ? { deploy_state_key: req.deploy_state_key } : {}),
    ...(req.deploy_running ? { deploy_running: req.deploy_running } : {}),
    ...(req.service_tags && Object.keys(req.service_tags).length ? { service_tags: req.service_tags } : {}),
  }).catch((err) => {
    const code = err.code ?? ''
    if ((err.status === 400 || err.status === 409) && Object.hasOwn(FARM_REFUSALS, code)) {
      return failFarmRun(runId, FARM_REFUSALS[code])
    }
    if (err.status === 400) return failFarmRun(runId, `the farm refused the job: ${code || err.message}`)
    failFarmRun(runId, `could not hand the step to the farm: ${err.message}`, REASON.UNREACHABLE)
  })
}

// HO-837: hands the Preflight step to the farm. The payload is the plan the
// gate will show (artifact, hash, effective runner), the checkout fields
// Execute gets, the repo's test-login file path, whether a deploy of its
// target runs now, and each deploy target's last-good tag the plan's
// `service` entries name — never a secret value. A plan that is gone fails
// the run; the gate never sees a pass for nothing.
function dispatchCodeRun(id, stepIndex, runId, attempt) {
  const step = STEPS[stepIndex]
  const item = getItem(id)
  const plan = currentRunPlan(id)
  const planArtifact = latestArtifact(id, RUN_PLAN_STEP_INDEX)
  if (!plan || !planArtifact) return failFarmRun(runId, 'Preflight found no run plan — re-run Run plan first')
  const project =
    hasNoProject(db, item.project_id)
      ? null
      : db.prepare('SELECT id, name, isolation, github_token_ref, run_user FROM project WHERE id = ?').get(item.project_id)
  const testEnvFile = getRepoTestEnvFile(item.repo)
  const target = findTargetByRepo(item.repo)
  farmFetch('/steps/run', {
    run_id: runId,
    attempt,
    artifacts: [],
    feedback: [],
    item: { id: item.id, kind: itemKindOf(item), lane: laneOf(item), title: item.title, repo: item.repo, issue: item.issue },
    step: { key: stepKeyAt(stepIndex), index: stepIndex, label: step.label, agent: step.agent },
    ...(project ? { project: taskProject(project) } : {}),
    plan_artifact: planArtifact,
    plan_hash: plan.hash,
    runner: plan.runner,
    ...jobEnvFields(item.repo),
    ...(testEnvFile ? { test_env_file: testEnvFile } : {}),
    deploy_running: runningDeployFor(item.repo),
    ...(target?.stateKey ? { deploy_state_key: target.stateKey } : {}),
    service_tags: serviceTagsFor(plan.block),
  }).catch((err) => {
    if (err.status === 400 && Object.hasOwn(FARM_REFUSALS, err.code ?? '')) return failFarmRun(runId, FARM_REFUSALS[err.code])
    failFarmRun(runId, `could not hand the step to the farm: ${err.message}`, REASON.UNREACHABLE)
  })
}

// HO-839: when a deploy target's container image changes, farmd pulls the new
// one in the background (POST /images/pull), so a rehearsal or Execute rarely
// waits on a pull — its 600 s cap stays outside the rehearsal's own. Fire and
// forget: a refused or failed pre-pull is pulled again by the rehearsal.
// Returns whether a pull was asked for.
export function prePullOnImageChange(before, after, pull = (image) => farmFetch('/images/pull', { image })) {
  const image = typeof after === 'string' ? after.trim() : ''
  if (!FARM_URL || !image || image === (typeof before === 'string' ? before.trim() : '')) return false
  Promise.resolve()
    .then(() => pull(image))
    .catch(() => {})
  return true
}

// HO-837: {<deploy target key>: <last-good tag or null>} for each `service`
// entry that names a deploy target on this host. Tags only.
export function serviceTagsFor(block, statuses = listTargetStatuses) {
  const names = new Set(
    (block?.requires || []).filter((entry) => typeof entry?.service?.name === 'string').map((entry) => entry.service.name),
  )
  if (names.size === 0) return {}
  const tags = {}
  for (const status of statuses()) {
    if (names.has(status.key)) tags[status.key] = status.lastTag ?? null
  }
  return tags
}

// HO-837: a Preflight result as stored — names and reasons only, each at most
// PREFLIGHT_TEXT_MAX chars, at most PREFLIGHT_UNMET_MAX items. A missing or
// malformed result is stored as unmet, never as a pass: the gate refuses it.
const PREFLIGHT_TEXT_MAX = 200
const PREFLIGHT_UNMET_MAX = 50
const RUNNERS = ['host', 'container']

export function sanitizePreflight(result) {
  const text = (value) => String(value ?? '').slice(0, PREFLIGHT_TEXT_MAX)
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.unmet) || typeof result.passed !== 'boolean') {
    return { passed: false, runner: null, run_user: null, unmet: [{ kind: 'probe', name: 'preflight', reason: 'no result' }] }
  }
  const unmet = result.unmet
    .filter((u) => u && typeof u === 'object')
    .slice(0, PREFLIGHT_UNMET_MAX)
    .map((u) => ({ kind: text(u.kind), name: text(u.name), reason: text(u.reason) }))
  return {
    passed: result.passed === true && unmet.length === 0 && result.unmet.length === 0,
    runner: RUNNERS.includes(result.runner) ? result.runner : null,
    run_user: typeof result.run_user === 'string' ? text(result.run_user) : null,
    unmet,
  }
}

// Agents whose steps run in the PM lane — derived, so a step moving lanes
// changes which feedback counts as PM-lane history.
const PM_LANE_AGENTS = [...new Set(STEPS.filter((s) => s.runsIn === 'pm').map((s) => s.agent))]
const PROJECT_CONTEXT_ITEMS = 10
const PROJECT_CONTEXT_FEEDBACK = 5

// HZ-204 (HZ-115 Stage 1): the explicit context a PM step gets in place of a
// resumed session's memory — other recent items in the same project and the
// latest human feedback already delivered to PM-lane steps. This only SELECTS
// rows; farm/pm_steps.py's render_project_context() owns all trimming and the
// size cap, so there is one owner for the budget.
//
// Abandoned items are dropped.
export function buildProjectContext(itemId) {
  const row = db.prepare('SELECT project_id FROM work_item WHERE id = ?').get(itemId)
  const projectId = row?.project_id ?? null
  const items = db
    .prepare(
      `SELECT id, title, "desc", updated_at FROM work_item
       WHERE project_id IS ? AND id <> ? AND abandoned_at IS NULL
       ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, itemId, PROJECT_CONTEXT_ITEMS)
  const placeholders = PM_LANE_AGENTS.map(() => '?').join(', ')
  const feedback = PM_LANE_AGENTS.length
    ? db
        .prepare(
          `SELECT f.item_id, f.target, f.message, f.created_at
           FROM feedback f JOIN work_item w ON w.id = f.item_id
           WHERE w.project_id IS ? AND f.delivered_at IS NOT NULL AND f.target IN (${placeholders})
           ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
        )
        .all(projectId, ...PM_LANE_AGENTS, PROJECT_CONTEXT_FEEDBACK)
    : []
  return { items, feedback }
}

// Called from POST /api/farm/steps/:runId/started, pushed by farmd the
// moment it actually claims a queued task (ephemeral dispatch or the PM
// queue) — see farm/farmd.py's _notify_started. Flips the watchdog from the
// queue-wait timer to the real execution budget, timed from now rather than
// from dispatch. A cancelled/completed/stale run reports back `active:
// false` so the farm knows NOT to launch it (HZ-57) — runStillActive's same
// status check, reused here, is what keeps a cancelled run cancelled.
//
// Idempotent: a duplicate started POST (farmd retrying after a lost reply)
// must not reset an already-running execution timer back to full duration.
export function markFarmRunStarted(runId) {
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active') return { ok: true, active: false }
  if (run.agent_started_at) return { ok: true, active: true }

  clearTimeout(timers[runId])
  delete timers[runId]
  db.prepare("UPDATE step_run SET agent_started_at = datetime('now') WHERE id = ?").run(runId)
  const executionMs = executionBudgetFor(run.step_index)
  if (executionMs == null) return { ok: true, active: true }
  // HZ-378: unref'd like the queue watchdog above — never the handle that holds the process open.
  timers[runId] = setTimeout(() => failFarmRun(runId, 'step timed out', REASON.TIMEOUT), executionMs).unref()
  return { ok: true, active: true }
}

// HZ-458: the execution budget a run has left. Time it spent in the farm's
// repo checks (checks_ms) is not agent time and is not counted. Shared by the
// /checks callback and restart re-arming so the two can't drift apart.
function remainingExecutionMs(run, budget, checksMs = run.checks_ms || 0) {
  const anchor = run.agent_started_at || run.started_at
  const elapsedMs = Date.now() - new Date(anchor).getTime() - checksMs
  return Math.max(0, budget - elapsedMs)
}

// What is left of the FARM_CHECKS_PAUSE_MAX_MS backstop for a check window
// opened at checksStartedAt.
function remainingChecksPauseMs(checksStartedAt) {
  return Math.max(0, FARM_CHECKS_PAUSE_MAX_MS - (Date.now() - new Date(checksStartedAt).getTime()))
}

// ---- queue watchdog: waiting vs stuck (HZ-1079) ----
// A step queued behind long runs used to fail as never picked up after
// FARM_QUEUE_TIMEOUT_MS from dispatch, and burn its auto-retries just for
// waiting. When the watchdog fires it now asks whether the queue is moving,
// from state this process already holds: the cached /runs/status reply and
// the agent_started_at that POST .../started writes. It makes no farm call.

// A /runs/status reply older than this is stale: the queue counts as stuck.
const RUN_STATE_STALE_MS = 3 * RUN_STATE_POLL_MS

// A step_run time: datetime('now') is UTC with no zone, which Date.parse
// would read as local time. One with its own zone (a test's ISO string) is
// taken as written. Exported for tests.
export function runTimeMs(ts) {
  if (typeof ts !== 'string') return NaN
  return /(?:[zZ]|[+-]\d\d:\d\d)$/.test(ts) ? Date.parse(ts) : msOf(ts)
}

// farmd's lane_for_index over the same all-kinds table: "pm", "job" or
// "runs" for everything else.
function farmLaneOf(stepIndex) {
  const runsIn = STEPS[stepIndex]?.runsIn
  return runsIn === 'pm' ? 'pm' : runsIn === 'job' ? 'job' : 'runs'
}

const LANE_STEP_INDEXES = { pm: [], runs: [] }
STEPS.forEach((_, i) => LANE_STEP_INDEXES[farmLaneOf(i)]?.push(i))

// The newest agent start in a farm lane, in ms, or null when none ever
// started. julianday() reads both stored time forms as UTC. HZ-1064: a
// sub-step run of a PM-lane step runs in the runs lane (farmd's
// lane_for_task), so it is runs-lane progress, not PM-lane progress.
function lastLaneStartMs(lane) {
  const pm = LANE_STEP_INDEXES.pm.map(() => '?').join(', ')
  const inLane =
    lane === 'pm'
      ? `step_index IN (${pm}) AND substep_id IS NULL`
      : `(step_index IN (${LANE_STEP_INDEXES.runs.map(() => '?').join(', ')}) OR (step_index IN (${pm}) AND substep_id IS NOT NULL))`
  const params = lane === 'pm' ? LANE_STEP_INDEXES.pm : [...LANE_STEP_INDEXES.runs, ...LANE_STEP_INDEXES.pm]
  const row = db
    .prepare(`SELECT MAX(julianday(agent_started_at)) AS jd FROM step_run WHERE agent_started_at IS NOT NULL AND ${inLane}`)
    .get(...params)
  return row?.jd == null ? null : Math.round((row.jd - 2440587.5) * 86_400_000)
}

// Whether a never-started run is stuck in the farm queue ({stuck: true}) or
// just waiting behind other work ({rearmAt}: when to ask again). Pure, so
// tests pass every input. Anything unreadable counts as stuck, and a
// failed or stale read never extends the wait:
//   - the farm is not running, not reachable, or not polled within
//     RUN_STATE_STALE_MS;
//   - the run is not `queued` (farmd reports a run whose task file is gone
//     as running);
//   - HZ-1078: a run farmd holds for check capacity is never stuck: it
//     waits, however long the check queue stays full, and asks again after
//     another FARM_QUEUE_TIMEOUT_MS;
//   - the reply names no lane (an older farm);
//   - no same-lane step started within FARM_QUEUE_TIMEOUT_MS. The clock runs
//     from dispatch or the lane's last agent start, whichever is later.
export function queueWaitVerdict({ nowMs, dispatchedMs, runState, farmUp, runStatesAt, lastLaneStart }) {
  if (!farmUp || !Number.isFinite(runStatesAt) || nowMs - runStatesAt > RUN_STATE_STALE_MS) return { stuck: true }
  if (runState?.state !== 'queued') return { stuck: true }
  if (runState.hold === CHECK_CAPACITY_HOLD) return { rearmAt: nowMs + FARM_QUEUE_TIMEOUT_MS }
  const lane = runState.lane
  if (lane !== 'pm' && lane !== 'runs') return { stuck: true }
  if (!Number.isFinite(dispatchedMs)) return { stuck: true }
  const lastStart = lastLaneStart(lane)
  const progressMs = Number.isFinite(lastStart) ? Math.max(dispatchedMs, lastStart) : dispatchedMs
  const deadline = progressMs + FARM_QUEUE_TIMEOUT_MS
  return deadline <= nowMs ? { stuck: true } : { rearmAt: deadline }
}

function onQueueWatchdog(runId) {
  delete timers[runId]
  const run = db.prepare('SELECT id, status, started_at, agent_started_at FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active' || run.agent_started_at) return
  const states = farm.runStates || {}
  const verdict = queueWaitVerdict({
    nowMs: Date.now(),
    dispatchedMs: runTimeMs(run.started_at),
    runState: Object.hasOwn(states, String(runId)) ? states[String(runId)] : null,
    farmUp: farm.status === 'running' && farmReachable,
    runStatesAt: farm.runStatesAt,
    lastLaneStart: lastLaneStartMs,
  })
  if (verdict.stuck) return failFarmRun(runId, 'step was never picked up by the farm', REASON.NEVER_PICKED_UP)
  armQueueWatchdog(runId, verdict.rearmAt)
}

function armQueueWatchdog(runId, atMs) {
  // HZ-378: unref'd — a watchdog fires while the server lives but must never
  // hold a process open for the whole timeout by itself.
  timers[runId] = setTimeout(() => onQueueWatchdog(runId), Math.max(0, atMs - Date.now())).unref()
}

// When a restart re-arms a run still waiting to be picked up: what is left
// of its queue budget from dispatch. A budget already spent gets a short
// grace instead, so the first poll after the restart can land before the
// watchdog judges the queue (HZ-1079): with no fresh reply it counts as stuck.
function queueRearmAt(run, nowMs = Date.now()) {
  const dueMs = runTimeMs(run.started_at) + FARM_QUEUE_TIMEOUT_MS
  if (dueMs > nowMs) return dueMs
  return nowMs + Math.min(FARM_QUEUE_TIMEOUT_MS, RUN_STATE_STALE_MS)
}

function armStepTimer(runId, ms) {
  // HZ-378: unref'd like every other run watchdog.
  timers[runId] = setTimeout(() => failFarmRun(runId, 'step timed out', REASON.TIMEOUT), ms).unref()
}

// Called from POST /api/farm/steps/:runId/checks, relayed by farmd from the
// implement step around each run of the repo checks (farm/step_agent.py's
// _notify_checks, HZ-458). `start` pauses the step clock: only the
// FARM_CHECKS_PAUSE_MAX_MS backstop runs, so a farm that dies mid-check still
// fails the run. `end` adds the window to checks_ms and re-arms what is left
// of the execution budget. A red check sent back to the agent for a fix can
// therefore never push a good attempt into a timeout; agent time alone still can.
//
// Idempotent: a repeated `start` keeps the open window, and an `end` with no
// open window changes nothing. An inactive run reports `active: false` and is
// never written.
export function markFarmRunChecks(runId, phase) {
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active') return { ok: true, active: false }
  const budget = executionBudgetFor(run.step_index)
  const checksMs = run.checks_ms || 0
  if (phase === 'start') {
    if (run.checks_started_at) return { ok: true, active: true, checks_ms: checksMs }
    const startedAt = new Date().toISOString()
    db.prepare('UPDATE step_run SET checks_started_at = ? WHERE id = ?').run(startedAt, runId)
    if (budget != null) {
      clearTimeout(timers[runId])
      armStepTimer(runId, remainingChecksPauseMs(startedAt))
    }
    return { ok: true, active: true, checks_ms: checksMs }
  }
  if (!run.checks_started_at) return { ok: true, active: true, checks_ms: checksMs }
  const total = checksMs + Math.max(0, Date.now() - new Date(run.checks_started_at).getTime())
  db.prepare('UPDATE step_run SET checks_ms = ?, checks_started_at = NULL WHERE id = ?').run(total, runId)
  if (budget != null) {
    clearTimeout(timers[runId])
    armStepTimer(runId, remainingExecutionMs(run, budget, total))
  }
  return { ok: true, active: true, checks_ms: total }
}

// Which work_item columns an agent may patch — DERIVED from domain/fields.json
// (HZ-134), the same document farm/pm_steps.py builds its PATCH_FIELDS from, so
// the two sides of the wire cannot disagree about which fields exist. Only the
// key list is needed here: the limits themselves are enforced agent-side, at the
// point the over-long value is produced, where a marker can still be attached.
//
// `personas` is deliberately NOT in this list and never will be: since HZ-125 it
// is an { agent: persona id } object rather than a text column, so it is
// validated and written separately (see completeFarmRun and writeWorkItemPatch
// below). That is also why domain/fields.json marks the legacy `persona` column
// agentRevisable: false — nothing reaches it through this loop any more.
const FARM_PATCH_FIELDS = Object.keys(patchLimits())
// The bound on an implement step's `## Manual checks` (HZ-345), the same one
// farm/step_agent.py applies before sending it.
const MANUAL_CHECKS_MAX_CHARS = 3000
// Display copy, deliberately NOT in domain/ (guardrail 5): these are the names a
// human reads in the GitHub step comment, not part of the field model. A
// patchable field missing from this map is written to the database but silently
// omitted from the comment, so domain-fields-consumers.test.mjs drives
// stepCommentBody with every patchable column set and asserts each one renders.
const PATCH_FIELD_LABELS = { desc: 'Outcome', metric: 'Success metric', guardrails: 'Guardrails', personas: 'Specialist personas' }

// Applies a completed step's patch to the item. Split out because `personas` is
// an object that merges into one JSON column while every other field is a plain
// column assignment — building `SET <key> = ?` straight off the patch keys (as
// both callers used to) would emit `SET personas = ?` and fail.
//
// HZ-710: a patch never moves the item — its step columns, which only
// moveItem.js writes, are dropped. Exported for move-item-single-writer.test.mjs.
export function writeWorkItemPatch(id, item, patch) {
  const fields = Object.keys(patch || {}).filter((f) => f !== 'personas' && !STEP_COLUMNS.includes(f))
  const assignments = fields.map((f) => `${f} = ?`)
  const values = fields.map((f) => patch[f])
  if (patch?.personas) {
    // Merge, never replace: a patch that proposes an eng persona must not drop
    // the qa persona a human already chose.
    assignments.push('personas_json = ?')
    values.push(JSON.stringify({ ...item.personas, ...patch.personas }))
  }
  if (assignments.length === 0) return
  db.prepare(`UPDATE work_item SET ${assignments.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(
    ...values,
    id,
  )
}

// HZ-345: after "Review before execution" no agent adds a metric line or a
// guardrail. Only a human (the GitHub issue, synced by the webhook) or an
// Autopilot ruling (caretakerRuling.js) can, and neither comes through here:
// this runs on the two agent-patch paths only, so the actor is the code path,
// never anything the agent wrote. A field that would gain a line is dropped
// whole and the rest of the patch still applies. Moving lines into the
// "Deferred to a follow-up item" line adds none, so the split-scope rewrite
// still lands. An unchanged echo is never checked, so it logs nothing.
const EXECUTION_GATE_INDEX = requiredStepIndex('Review before execution')
const CRITERIA_FIELDS = ['metric', 'guardrails']
// HZ-413: each item kind locks after its own gate. A Task's rows sit after
// every change row, so the change gate's index alone would lock a Task's
// steps 0-2 out of the metric and guardrails they exist to write. A Task
// locks after "Approve the run", where a human approves the plan its metric
// judges. HZ-446: a Plan locks after "Approve & file", its human-only gate.
const CRITERIA_LOCK_GATES = {
  change: EXECUTION_GATE_INDEX,
  task: APPROVE_RUN_GATE_INDEX,
  plan: APPROVE_FILE_GATE_INDEX,
}

function lockCriteriaPatch(item, stepIndex, patch) {
  if (!patch || stepIndex <= CRITERIA_LOCK_GATES[itemKindOf(item)]) return { patch, blocked: [] }
  const blocked = CRITERIA_FIELDS.filter(
    (field) =>
      typeof patch[field] === 'string' &&
      patch[field] !== item[field] &&
      addedCriteriaLines(item[field], patch[field]).length > 0,
  )
  if (blocked.length === 0) return { patch, blocked }
  const kept = { ...patch }
  for (const field of blocked) delete kept[field]
  return { patch: kept, blocked }
}

function applyCriteriaLock(id, item, stepIndex, patch) {
  const { patch: kept, blocked } = lockCriteriaPatch(item, stepIndex, patch)
  for (const field of blocked) {
    addEvent(id, {
      who: 'Horizon',
      text: `Kept ${field} unchanged: “${STEPS[stepIndex].label}” added a line after “${STEPS[CRITERIA_LOCK_GATES[itemKindOf(item)]].label}”`,
      color: '#9C333E',
      initials: 'HZ',
    })
  }
  return kept
}

// Exported for tests: the comment body is the human-readable record, so its
// rendering (e.g. persona labels, never raw ids) is pinned directly.
export function stepCommentBody(item, stepIndex, attempt, summary, patch, isMock, artifactMd) {
  const step = STEPS[stepIndex]
  const agent = AGENTS[step.agent]
  const lines = [`### 🤖 ${agent.label} — ${step.label}`, '', summary]
  const changed = Object.keys(patch || {}).filter((k) => PATCH_FIELD_LABELS[k])
  if (changed.length > 0) {
    lines.push('', '**Updated fields:**')
    for (const key of changed) {
      const shown =
        key === 'personas'
          ? Object.entries(patch.personas)
              .map(([agent, persona]) => `${agent} — ${personaLabel(agent, persona, projectOverlayFor(item?.project_id))}`)
              .join(', ')
          : patch[key]
      lines.push(`- **${PATCH_FIELD_LABELS[key]}:** ${shown}`)
    }
  }
  if (artifactMd) {
    lines.push('', '---', '', artifactMd.slice(0, 60000)) // GitHub's comment cap is 65536
  }
  lines.push(
    '',
    `_${PHASES[step.phase]} phase · attempt ${attempt}${isMock ? ' · mock agent' : ''} · [open in Horizon](${UI_URL}/${item.id.toLowerCase()}) · posted by Horizon_`,
  )
  return lines.join('\n')
}

// Every completed agent step is mirrored onto the GitHub issue — the issue
// thread is the human-readable record of what the bots did.
// Body text first, then the comment: the comment's webhook re-reads the body,
// so a refinement must already be in it (see syncIssueBodyFields).
const BODY_FIELDS = ['desc', 'metric', 'guardrails']
// HO-875: an sl item's step results go to its Task; its body is never synced
// (body sync is a GitHub-only helper), so only a GitHub issue's is.
function postStepComment(item, stepIndex, attempt, summary, patch, isMock, artifactMd) {
  if (!item.repo || !hasTrackerRef(item)) return
  const touchesBody = hasGithubIssue(item) && !isMock && patch && BODY_FIELDS.some((f) => typeof patch[f] === 'string')
  const bodySynced = touchesBody
    ? forRepo(item.repo).tracker.syncIssueBodyFields(item).catch((err) => {
        addEvent(item.id, {
          who: 'Horizon',
          text: `could not update issue #${item.issue}'s body with the refined fields: ${err.message}`,
          color: '#9C333E',
          initials: 'HZ',
        })
      })
    : Promise.resolve()
  bodySynced.then(() => forItem(item).tracker.postIssueComment(item, stepCommentBody(item, stepIndex, attempt, summary, patch, isMock, artifactMd))).catch((err) => {
    addEvent(item.id, {
      who: 'Horizon',
      text: `could not post the step result to ${trackerRefText(item)}: ${err.message}`,
      color: '#9C333E',
      initials: 'HZ',
    })
    notifyChange()
  })
}

// ---- automated review verdict (HZ-30) ----
// The reviewer is read-only (its farm tool allowlist has no Edit/Write/Bash)
// and structured JSON, validated HERE by the script — never trusted from the
// agent's prose, and never able to approve the human gate itself.

const VERDICT_VALUES = new Set(['pass', 'fail'])
const QA_BOOLEAN_FLAGS = ['regression_tests_run', 'new_code_unit_coverage', 'e2e_test_present']

// Exported for tests. A malformed/missing verdict is an infra/format
// problem, not a guardrail violation — the caller routes it to failFarmRun
// (pause for a human), which does NOT consume a review cycle.
export function validateVerdict(v) {
  if (!v || typeof v !== 'object') return false
  for (const key of ['code_review', 'qa_review']) {
    const section = v[key]
    if (!section || typeof section !== 'object' || !VERDICT_VALUES.has(section.verdict)) return false
  }
  return QA_BOOLEAN_FLAGS.every((flag) => typeof v.qa_review[flag] === 'boolean')
}

// Exported for tests. Compact, file/line-referenced feedback for whichever
// sub-pass(es) failed — this is what the implement step's next attempt reads
// as "Human feedback to address" (build_prompt in farm/step_agent.py).
export function formatReviewFeedback(verdict, cycle) {
  const lines = [`Automated review cycle ${cycle}/${REVIEW_CYCLE_CAP} failed — fix and re-implement.`]
  for (const [key, label] of [['code_review', 'Code review'], ['qa_review', 'QA review']]) {
    const section = verdict[key]
    if (section.verdict !== 'fail') continue
    lines.push('', `${label} findings:`)
    const findings = Array.isArray(section.findings) ? section.findings : []
    if (findings.length === 0) lines.push('- (no specific findings provided)')
    for (const f of findings.slice(0, 10)) {
      const loc = f?.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'general'
      lines.push(`- **${loc}** — ${f?.detail || f?.severity || 'issue flagged'}`)
    }
    if (key === 'qa_review') {
      const missing = QA_BOOLEAN_FLAGS.filter((flag) => section[flag] === false)
      if (missing.length > 0) lines.push(`- missing: ${missing.join(', ')}`)
    }
  }
  return lines.join('\n').slice(0, 2000)
}

// ---- fix pass + delta review (HZ-182) ----
// A rejection used to restart a full implement run and a full review of the
// whole PR, and each re-review found unrelated new issues (HZ-124: rejected 7
// times). Now a rejection under the cap leads to a fix-only implement run on a
// third of the budget, then a review of only the commits since the last
// review, which must say whether each previous finding is resolved. Every
// decision below is made HERE; the farm only executes the scope it is handed.

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function storedFixFindings(item) {
  const findings = item.fix_findings_json ? parseJson(item.fix_findings_json) : null
  return Array.isArray(findings) ? findings : []
}

// Both scopes require the same state; anything missing means full mode. The
// first review of an item always lands here as full: last_reviewed_sha is only
// ever written by a completed review.
function fixPassReady(item) {
  return FIX_PASS_ENABLED && item.fix_pass === 1 && !!item.last_reviewed_sha && storedFixFindings(item).length > 0
}

// Exported for tests. The scope the next implement run is dispatched with.
export function implementScope(item) {
  if (!fixPassReady(item)) return { mode: 'full' }
  const step = STEPS[IMPLEMENT_STEP_INDEX]
  return {
    mode: 'fix',
    base_sha: item.last_reviewed_sha,
    max_turns: Math.floor(step.maxTurns / FIX_PASS_TURN_DIVISOR),
    timeout_s: Math.floor(step.timeoutS / FIX_PASS_TURN_DIVISOR),
    findings: storedFixFindings(item),
  }
}

// Exported for tests. The scope the next review is dispatched with. The
// implement completion clears fix_pass when the fix outgrew a delta review,
// so this needs no line count of its own.
export function reviewScope(item) {
  if (!fixPassReady(item)) return { mode: 'full' }
  return {
    mode: 'delta',
    base_sha: item.last_reviewed_sha,
    previous_findings: storedFixFindings(item).map((f, index) => ({ ...f, index })),
  }
}

function scopeFor(item, stepIndex) {
  if (stepIndex === IMPLEMENT_STEP_INDEX) return implementScope(item)
  if (stepIndex === REVIEW_STEP_INDEX) return reviewScope(item)
  return null
}

function runScope(run) {
  const scope = run.scope_json ? parseJson(run.scope_json) : null
  return scope && typeof scope === 'object' ? scope : { mode: 'full' }
}

// Exported for tests. A delta verdict is a full verdict plus ONE merged
// previous_findings array (the farm merges both reviewers fail-closed).
// Anything else is malformed: the caller routes it to failFarmRun, exactly as
// a malformed full verdict is today.
export function validateDeltaVerdict(v) {
  if (!validateVerdict(v) || !Array.isArray(v.previous_findings)) return false
  return v.previous_findings.every(
    (p) => p && typeof p === 'object' && Number.isInteger(p.index) && typeof p.resolved === 'boolean',
  )
}

const SECTION_LABELS = [['code_review', 'Code review'], ['qa_review', 'QA review']]

// The findings a full review rejected on, kept as the fix pass's record. A
// failing section with no block finding still yields one entry, so a fix pass
// never starts from an empty list.
function blockingFindings(verdict) {
  const blocks = []
  for (const [key, label] of SECTION_LABELS) {
    const section = verdict[key]
    if (section.verdict !== 'fail') continue
    const found = (Array.isArray(section.findings) ? section.findings : []).filter(
      (f) => f && typeof f === 'object' && f.severity !== 'note',
    )
    if (key === 'qa_review') {
      for (const flag of QA_BOOLEAN_FLAGS) if (section[flag] === false) found.push({ detail: `QA: ${flag} is false` })
    }
    if (found.length === 0) found.push({ detail: `${label} failed without a specific finding` })
    blocks.push(...found.map((f) => ({ file: typeof f.file === 'string' ? f.file : null, line: f.line ?? null, detail: String(f.detail || 'issue flagged') })))
  }
  return blocks
}

const normalizePath = (p) => p.replace(/^\.\//, '')

// HZ-751: review is judged on the final check round only, the one the pushed
// commit was checked with (storedTestResults.js). Horizon sets
// regression_tests_run from that round, and a false value fails QA. A final
// round that is red, missing or for another sha fails code review with a
// finding of its own, whatever the reviewers said. It only adds failures: no
// reviewer finding is dropped. Mutates `verdict`, so the full and delta rules
// both read it; returns the artifact with the server's check result appended.
function applyCheckGate(id, verdict, artifactMd) {
  const gate = reviewCheckGate(id)
  if (!gate) return artifactMd
  verdict.qa_review.regression_tests_run = gate.regressionTestsRun
  if (!gate.regressionTestsRun) verdict.qa_review.verdict = 'fail'
  if (!gate.failure) return artifactMd
  const section = verdict.code_review
  section.verdict = 'fail'
  section.findings = [...(Array.isArray(section.findings) ? section.findings : []), { file: null, line: null, severity: 'block', detail: gate.failure }]
  return [artifactMd, `## Final check round (server)\n\n${gate.failure}`].filter(Boolean).join('\n\n')
}

// Exported for tests. The note-versus-block rule of a delta review, in code.
// Blocks on exactly: a previous finding not reported `resolved: true`, a new
// finding in a file the fix diff changed, a new finding with no file (it
// cannot be placed outside the diff), a failing section with no findings, and
// a false QA flag. A new finding in a file the fix did not touch is in code an
// earlier review already passed: it becomes a note.
export function resolveDeltaFindings(verdict, deltaFiles, previousFindings) {
  const inDelta = new Set(deltaFiles.map(normalizePath))
  const reported = new Map()
  for (const p of verdict.previous_findings) reported.set(p.index, p)
  const unresolved = previousFindings
    .filter((prev) => reported.get(prev.index)?.resolved !== true)
    .map((prev) => ({ ...prev, detail: `unresolved: ${String(prev.detail).replace(/^unresolved: /, '')}` }))
  const blocks = []
  const notes = []
  for (const [key, label] of SECTION_LABELS) {
    const section = verdict[key]
    if (section.verdict !== 'fail') continue
    const findings = Array.isArray(section.findings) ? section.findings : []
    if (findings.length === 0) blocks.push({ file: null, line: null, detail: `${label} failed without a specific finding` })
    for (const f of findings) {
      const entry = { file: typeof f?.file === 'string' ? f.file : null, line: f?.line ?? null, detail: String(f?.detail || 'issue flagged') }
      if (f?.severity === 'note') notes.push(entry)
      else if (entry.file === null || inDelta.has(normalizePath(entry.file))) blocks.push(entry)
      else notes.push(entry)
    }
    if (key === 'qa_review') {
      for (const flag of QA_BOOLEAN_FLAGS) {
        if (section[flag] === false) blocks.push({ file: null, line: null, detail: `QA: ${flag} is false` })
      }
    }
  }
  return { passed: unresolved.length === 0 && blocks.length === 0, blocks: [...unresolved, ...blocks], notes }
}

// What the next fix pass reads as "Human feedback to address" after a delta
// review rejects: only the blocks, so it is never told to fix a note.
function formatFixFeedback(blocks, cycle) {
  const lines = [`Automated fix-pass review cycle ${cycle}/${REVIEW_CYCLE_CAP} failed — fix only these findings.`, '']
  for (const f of blocks.slice(0, 10)) {
    lines.push(`- **${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'general'}** — ${f.detail}`)
  }
  return lines.join('\n').slice(0, 2000)
}

function notesSection(notes) {
  return [
    '## Notes — outside the fix diff, not blocking',
    ...notes.map((n) => `- ${n.file ? `\`${n.file}${n.line ? `:${n.line}` : ''}\`` : 'general'} — ${n.detail}`),
  ].join('\n')
}

// A delta review's farm report must carry what the server needs to apply the
// rule above. Missing any of it is malformed, never "nothing changed".
function deltaReport(artifacts) {
  if (!validateDeltaVerdict(artifacts?.verdict)) return null
  const { reviewed_sha: sha, delta_files: files } = artifacts
  if (typeof sha !== 'string' || !sha.trim()) return null
  if (!Array.isArray(files) || !files.every((f) => typeof f === 'string')) return null
  return { reviewedSha: sha.trim(), deltaFiles: files }
}

// After an implement run: keep the fix pass only when the run WAS a fix pass
// and the farm proved its diff small and descended from the reviewed commit.
// Anything else (a full run, an oversize diff, a missing count from an older
// farm, a rebase or a merge from main touching the PR's files) sends the next
// review back to full.
function settleFixPass(id, run, artifacts) {
  const item = getItem(id)
  if (item.fix_pass !== 1) return
  const lines = artifacts?.fix_diff_lines
  let reason = null
  if (runScope(run).mode !== 'fix') reason = 'this implement run was a full run'
  else if (typeof artifacts?.scope_fallback === 'string') reason = `the fix diff could not be scoped (${artifacts.scope_fallback})`
  else if (!Number.isInteger(lines)) reason = 'the farm reported no fix diff size'
  else if (lines > FIX_PASS_MAX_LINES) reason = `the fix diff changed ${lines} lines (limit ${FIX_PASS_MAX_LINES})`
  if (!reason) return
  db.prepare("UPDATE work_item SET fix_pass = 0, updated_at = datetime('now') WHERE id = ?").run(id)
  addEvent(id, { who: 'Horizon', text: `next review is a full review: ${reason}`, color: '#DFA200', initials: 'HZ' })
}

// HZ-546: the farm's artifacts.source_shas ({ 'owner/name': sha }), kept only
// for repos in the item's project with a full 40-hex sha, as the JSON stored
// in step_run.source_shas — or null. A bad entry is dropped, never a failed run.
const SOURCE_SHAS_MAX = 20
function cleanSourceShas(raw, item) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const projectRepos = new Set(listRepos().filter((r) => r.project_id === item.project_id).map((r) => r.repo))
  const kept = {}
  for (const [repo, sha] of Object.entries(raw)) {
    if (Object.keys(kept).length >= SOURCE_SHAS_MAX) break
    if (projectRepos.has(repo) && isCommitSha(sha)) kept[repo] = sha
  }
  return Object.keys(kept).length > 0 ? JSON.stringify(kept) : null
}

// A markdown rendering so the mock path (no real agent artifact_md) still
// gives the human gate and the GitHub issue something to read.
function mockReviewArtifactMd(verdict) {
  const section = (label, s) =>
    `## ${label}\n**${s.verdict}**` + (s.verdict === 'fail' ? `\n- ${s.findings?.[0]?.detail || 'guardrail violation'}` : '')
  return [section('Code review', verdict.code_review), '', section('QA review', verdict.qa_review)].join('\n')
}

// Shared by completeFarmRun (real farm) and runMockStep (demo mode) so the
// pass/fail/cap routing is identical either way — verdict already validated
// by the caller. Closes the step_run row itself, then either advances the
// cursor (pass), rolls back to implement with feedback queued (fail, under
// cap), or force-advances to the human gate with the failing verdict still
// attached (fail, cap reached) — the loop counter that proves the cap is
// enforced lives in work_item.review_cycle_count, read back by tests.
//
// HZ-182: `review` is { reviewedSha, delta } from the farm's report — null on
// the mock path, which has no commits, so demo mode stays full by
// construction. HZ-369: plus { provider, commandId }, the run's provenance (HZ-398: and model). `delta` (validated by the caller) is set only for a review the
// farm actually ran as a delta review; it swaps the pass rule for
// resolveDeltaFindings. Fix-pass cycles count toward the same cap.
// HZ-546: plus sourceShas, the cleaned step_run.source_shas JSON (or null).
function finalizeReviewStep(id, runId, text, artifactMd, verdict, patch, isMock, review) {
  // This run has fully completed by the time we're called (no more awaits
  // pending on it) — safe to release the busy mutex before any of the three
  // branches below calls kick() for the item's next step.
  dispatching.delete(id)
  const step = STEPS[REVIEW_STEP_INDEX]
  const agent = AGENTS[step.agent]
  const attempt = db.prepare('SELECT attempt FROM step_run WHERE id = ?').get(runId)?.attempt || 1
  const delta = review?.delta
    ? resolveDeltaFindings(verdict, review.delta.deltaFiles, review.delta.previousFindings)
    : null
  if (delta && delta.notes.length > 0) artifactMd = [artifactMd, notesSection(delta.notes)].filter(Boolean).join('\n\n')
  db.prepare(
    "UPDATE step_run SET status = 'done', output = ?, artifact = ?, provider = ?, model = ?, command_id = ?, source_shas = ?, ended_at = datetime('now') WHERE id = ?",
  ).run(text, artifactMd, review?.provider || null, review?.model || null, review?.commandId || null, review?.sourceShas ?? null, runId)
  // Written on every completed review, pass or fail: the next delta starts here.
  db.prepare('UPDATE work_item SET last_reviewed_sha = ? WHERE id = ?').run(review?.reviewedSha || null, id)

  const passed = delta ? delta.passed : verdict.code_review.verdict === 'pass' && verdict.qa_review.verdict === 'pass'
  if (passed) {
    writeStepCompletion(id, nextCursor(getItem(id)), { fix_pass: 0, fix_findings_json: null })
    addEvent(id, { who: agent.label, text: `completed “${step.label}” — ${text.slice(0, 300)}`, color: agent.color, initials: agent.initials })
    postStepComment(getItem(id), REVIEW_STEP_INDEX, attempt, text, patch, isMock, artifactMd)
    notifyChange()
    kick(id)
    return
  }

  db.prepare("UPDATE work_item SET review_cycle_count = review_cycle_count + 1, updated_at = datetime('now') WHERE id = ?").run(id)
  const cycle = db.prepare('SELECT review_cycle_count FROM work_item WHERE id = ?').get(id).review_cycle_count

  if (cycle >= REVIEW_CYCLE_CAP) {
    postStepComment(getItem(id), REVIEW_STEP_INDEX, attempt, text, patch, isMock, artifactMd)
    forwardToAcceptGate(id, {
      who: 'Horizon',
      initials: 'HZ',
      reason: `automated review cap (${REVIEW_CYCLE_CAP}) reached`,
      reviewRunId: runId,
    })
    return
  }

  // The feedback row is the human-readable copy the fix pass reads;
  // fix_findings_json is the machine record the next delta review is judged
  // against. The findings reach the implement prompt once, through feedback.
  const fixFindings = delta ? delta.blocks.map(({ file, line, detail }) => ({ file, line, detail })) : blockingFindings(verdict)
  sendBackToImplement(id, {
    feedback: delta ? formatFixFeedback(delta.blocks, cycle) : formatReviewFeedback(verdict, cycle),
    fix: { pass: FIX_PASS_ENABLED && review?.reviewedSha ? 1 : 0, findingsJson: JSON.stringify(fixFindings) },
    event: {
      who: agent.label,
      text: `automated review failed (cycle ${cycle}/${REVIEW_CYCLE_CAP}) — sent back to “${STEPS[IMPLEMENT_STEP_INDEX].label}”`,
      color: '#9C333E',
      initials: agent.initials,
    },
  })
  postStepComment(getItem(id), REVIEW_STEP_INDEX, attempt, text, patch, isMock, artifactMd)
  notifyChange()
  kick(id)
}

// The one way a failing review reaches the human gate (HZ-185): the review cap
// above and a human's forwardRejectedReview below both land here, so both log
// the same event shape and leave the item in the same state. It only moves the
// cursor — Accept the code is still a gate, decided with the gate PIN.
// forwarded_review_run_id / forwarded_by / forwarded_sha say which verdict the
// gate shows, who sent it there, and which commit that verdict read.
//
// HZ-710: the cap is the review step completing; a human's forward is a move —
// "Accept despite review findings", an approve at Accept the code whose note
// lists the findings still outstanding. Returns the event, or the move's
// refusal.
function forwardToAcceptGate(id, { who, initials, reason, reviewRunId, human = false }) {
  const row = db.prepare('SELECT last_reviewed_sha, fix_findings_json FROM work_item WHERE id = ?').get(id)
  const fields = {
    fix_pass: 0,
    fix_findings_json: null,
    forwarded_review_run_id: reviewRunId,
    forwarded_by: who,
    forwarded_sha: row?.last_reviewed_sha ?? null,
  }
  const moved = human
    ? moveItem(id, {
        action: 'approve',
        toKey: stepKeyAt(ACCEPT_GATE_INDEX),
        who,
        note: forwardNote(reason, row?.fix_findings_json),
        fields,
      })
    : writeStepCompletion(id, ACCEPT_GATE_INDEX, fields)
  if (moved.error) return moved
  const event = {
    who,
    text: `${reason} — forwarded to the human gate with the failing verdict attached (review run #${reviewRunId})`,
    color: '#9C333E',
    initials,
  }
  addEvent(id, event)
  notifyChange()
  kick(id)
  return event
}

// The forward's item_move note: why, then each finding the failing review
// left open, one per line, from the fix-pass record review wrote.
const FORWARD_NOTE_MAX_CHARS = 2000
function forwardNote(reason, findingsJson) {
  let findings = []
  try {
    const parsed = JSON.parse(findingsJson ?? '[]')
    if (Array.isArray(parsed)) findings = parsed
  } catch {
    findings = []
  }
  const lines = findings.map((f) => `- ${[f?.file, f?.line].filter((part) => part != null && part !== '').join(':') || 'general'}: ${f?.detail ?? ''}`.trim())
  const text = lines.length > 0 ? `${reason}\nOutstanding findings:\n${lines.join('\n')}` : reason
  return text.slice(0, FORWARD_NOTE_MAX_CHARS)
}

// HZ-185: a human with the gate PIN forwards an item the latest review just
// rejected to Accept the code, instead of letting it run another implement
// cycle. Cancels the implement run the rejection started, and refuses — the
// item goes back to implement with its findings — if the PR head moved past
// the commit that review read, so the gate never shows code nobody reviewed.
export async function forwardRejectedReview(id, actor = 'You') {
  const item = getItem(id)
  if (!item) return { error: 'not_found' }
  if (isClosed(item) || isAbandoned(item) || PHASES[STEPS[item.cursor].phase] !== 'Execute') return { error: 'not_in_execute' }
  if (!reviewRejected(item)) return { error: 'review_not_rejected' }
  if (forwarding.has(id)) return { error: 'forward_in_progress' }
  const reviewRun = db
    .prepare("SELECT id, ended_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' ORDER BY id DESC LIMIT 1")
    .get(id, REVIEW_STEP_INDEX)
  if (!reviewRun) return { error: 'review_not_rejected' }

  forwarding.add(id)
  try {
    return await forwardOrRefuse(id, item, actor, reviewRun)
  } finally {
    forwarding.delete(id)
    // Forwarded: a no-op at the gate. Refused: restarts implement.
    kick(id)
  }
}

async function forwardOrRefuse(id, item, actor, reviewRun) {
  // The rejection's own feedback row: finalizeReviewStep inserts it right
  // after it closes the review run. Only that row is consumed or re-queued —
  // never other feedback a human queued for implement.
  const rejection = db
    .prepare('SELECT id FROM feedback WHERE item_id = ? AND target = ? AND created_at >= ? ORDER BY id LIMIT 1')
    .get(id, STEPS[IMPLEMENT_STEP_INDEX].agent, reviewRun.ended_at)
  const refuse = (error, why) => {
    if (rejection) db.prepare('UPDATE feedback SET delivered_at = NULL WHERE id = ?').run(rejection.id)
    addEvent(id, {
      who: 'Horizon',
      text: `forward to “${STEPS[ACCEPT_GATE_INDEX].label}” refused — ${why}; “${STEPS[IMPLEMENT_STEP_INDEX].label}” restarts with the review findings`,
      color: '#9C333E',
      initials: 'HZ',
    })
    notifyChange()
    return { error }
  }

  if (!(await stopActiveRuns(id, 'cancelled'))) return refuse('branch_unverified', 'the farm did not confirm the implement run was stopped')
  let head
  try {
    head = await forRepo(item.repo).review.getPrHeadSha(item)
  } catch (err) {
    return refuse('branch_unverified', `could not read the PR head (${err.message})`)
  }
  // null = no PR (demo mode): there is no branch to have moved.
  if (head !== null && head !== item.last_reviewed_sha) {
    return refuse('branch_moved', `PR #${item.pr} moved past the commit the review read`)
  }
  // Someone else (a send-back, a restart) may have moved the item while this
  // awaited — theirs wins, and they already restarted whatever comes next.
  if (!reviewRejected(getItem(id))) return { error: 'review_not_rejected' }

  if (rejection) {
    db.prepare("UPDATE feedback SET delivered_at = COALESCE(delivered_at, datetime('now')) WHERE id = ?").run(rejection.id)
  }
  const forwarded = forwardToAcceptGate(id, {
    who: actor,
    initials: 'YOU',
    reason: `skipped the remaining automated review cycles (cycle ${item.review_cycle_count}/${REVIEW_CYCLE_CAP} failed)`,
    reviewRunId: reviewRun.id,
    human: true,
  })
  if (forwarded.error) return { error: forwarded.error }
  return { ok: true, forwarded: true }
}

// ---- deploy verdict (HZ-22) ----
// The release itself is already published by the time this runs (JS side,
// dispatchToFarm) — this is the DevOps agent's deep-verification gate: did
// the deployed site actually render, not just answer 200. Reuses the same
// pass/fail enum as the automated review verdict.

// Exported for tests, same shape/rationale as validateVerdict: a malformed
// reply is an infra/format problem, not a real deploy failure, so the caller
// routes it to failFarmRun (pause for a human) rather than treating it as a
// failed deploy.
export function validateDeployVerdict(v) {
  return !!v && typeof v === 'object' && VERDICT_VALUES.has(v.verdict)
}

// ---- Verify & report verdict (HZ-429) ----
// Recorded and shown only: a `fail` never changes what the Task does next —
// Review & close still decides. So a missing or malformed verdict is not a
// failed run, unlike Review and Deploy: it is stored as `fail`, because a run
// that cannot say it passed has not shown that it did.
//
// HO-841: Verify has its own value set (verifyOutcome.js), never the shared
// VERDICT_VALUES above. The outcome is `pass`, `work_failed` or
// `done_proof_incomplete`; the coarse `verdict` is `pass` for a pass and
// `fail` for either failing outcome, so the Tracker and event rows read as
// before. A missing or malformed verdict, or a legacy `fail` reply, is
// `work_failed`. `executeFailed` comes from Execute's stored job view only
// (verifyOutcome.executeFailed) — Verify never re-runs a command:
// - `done_proof_incomplete` needs a clean Execute record (false); otherwise
//   its commands did not all pass, and it is `work_failed`;
// - a cause is kept only when Execute failed (true): a valid one as given,
//   any other as `unforeseeable`. A pass, an Execute that did not fail, and
//   no Execute record (null) all store none.
//
// HO-844: a `done_proof_incomplete` outcome also keeps the metric lines its
// reply named as lacking proof (`verdict.open_lines`, cleanOpenLines) as
// `openLines`, the lines Accept with exceptions asks a reason for. It is
// absent on every other outcome, and when the reply named none usable.
const VERIFY_SUMMARY_MAX_LINES = 3
const VERIFY_SUMMARY_MAX_LINE_CHARS = 200
const VERIFY_NO_VERDICT_SUMMARY = 'No parseable verdict was returned.'
const VERIFY_NO_SUMMARY = 'No summary was returned.'
const VERIFY_LEGACY_FAIL = 'fail'

export function normalizeVerifyVerdict(raw, fallbackText, { executeFailed = null } = {}) {
  const given = raw && typeof raw === 'object' ? raw.verdict : undefined
  const known = VERIFY_VERDICT_VALUES.has(given) || given === VERIFY_LEGACY_FAIL
  let outcome = !known || given === VERIFY_LEGACY_FAIL ? 'work_failed' : given
  if (outcome === 'done_proof_incomplete' && executeFailed !== false) outcome = 'work_failed'
  const executeCause =
    outcome === 'work_failed' && executeFailed === true ? (EXECUTE_CAUSES.has(raw?.execute_cause) ? raw.execute_cause : 'unforeseeable') : null
  const verdict = outcome === 'pass' ? 'pass' : 'fail'
  const openLines = outcome === 'done_proof_incomplete' ? cleanOpenLines(raw.open_lines) : null
  const lineFields = openLines ? { openLines } : {}
  if (!known) return { verdict, outcome, executeCause, summary: VERIFY_NO_VERDICT_SUMMARY }
  const source = typeof raw.summary === 'string' ? raw.summary : typeof fallbackText === 'string' ? fallbackText : ''
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, VERIFY_SUMMARY_MAX_LINES)
    .map((line) => line.slice(0, VERIFY_SUMMARY_MAX_LINE_CHARS))
  return { verdict, outcome, executeCause, ...lineFields, summary: lines.length > 0 ? lines.join('\n') : VERIFY_NO_SUMMARY }
}

// A failing deploy verdict has no analogous "retry loop" the way code review
// does (redeploying isn't re-implementing) — it just pauses the item for a
// human to decide (rollback, redeploy, investigate), same as failFarmRun,
// but keeps the step_run's artifact/summary evidence instead of discarding it.
//
// HZ-550: `ran` is the run's { provider, model, commandId }, as the plain
// completion writes them — before this the Deploy step recorded no model.
function finalizeDeployStep(id, runId, text, artifactMd, verdict, patch, ran) {
  dispatching.delete(id) // this run is fully complete — no more awaits pending on it
  const step = STEPS[DEPLOY_STEP_INDEX]
  const agent = AGENTS[step.agent]
  const attempt = db.prepare('SELECT attempt FROM step_run WHERE id = ?').get(runId)?.attempt || 1
  db.prepare(
    "UPDATE step_run SET status = 'done', output = ?, artifact = ?, provider = ?, model = ?, command_id = ?, ended_at = datetime('now') WHERE id = ?",
  ).run(text, artifactMd, ran.provider, ran.model, ran.commandId, runId)

  deployQueue.endDeployEntry(id, verdict.verdict === 'pass' ? 'passed' : 'failed')
  if (verdict.verdict !== 'pass') {
    db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
    addEvent(id, {
      who: agent.label,
      text: `deploy verification failed — ${text.slice(0, 300)} — item paused; resume to redeploy`,
      color: '#9C333E',
      initials: agent.initials,
    })
    postStepComment(getItem(id), DEPLOY_STEP_INDEX, attempt, text, patch, false, artifactMd)
    notifyChange()
    return
  }

  writeStepCompletion(id, nextCursor(getItem(id)))
  addEvent(id, { who: agent.label, text: `completed “${step.label}” — ${text.slice(0, 300)}`, color: agent.color, initials: agent.initials })
  postStepComment(getItem(id), DEPLOY_STEP_INDEX, attempt, text, patch, false, artifactMd)
  notifyChange()
  kick(id)
}

// HZ-235: told when a farm step run ends (completed or failed), so
// autoResolve.js can re-check an item it skipped while that step ran. Called
// on a microtask and guarded, so a listener can never fail the run.
const stepEndedListeners = []

export function onStepEnded(fn) {
  stepEndedListeners.push(fn)
}

function emitStepEnded(id) {
  queueMicrotask(() => {
    for (const fn of stepEndedListeners) {
      try {
        fn(id)
      } catch {
        // a listener's failure is its own
      }
    }
  })
}

// HZ-728: the reply's `asks` (and a split proposeSplit left 'proposed') are
// stored as ask rows (server/src/asks.js). A refused ask never fails the run:
// the artifact's `## Asks` section and one event name the step and the field.
// Nothing is filed and no gate changes.
function recordAsks(item, runId, stepIndex, rawAsks, artifactMd, proposedSplit = null) {
  if (proposedSplit) recordSplitAsk(item, runId, stepIndex, proposedSplit.split, proposedSplit.id)
  const repos = listRepos()
    .filter((r) => item.project_id != null && r.project_id === item.project_id)
    .map((r) => r.repo)
  const result = ingestAsks(item, runId, stepIndex, rawAsks, artifactMd, { repos })
  for (const r of result.refused) {
    addEvent(item.id, {
      who: 'Horizon',
      text: `did not store an ask from “${r.step}”: ${r.ask} — \`${r.field}\` ${r.message}`,
      color: '#DFA200',
      initials: 'HZ',
    })
  }
  return result.artifactMd
}

// HZ-709: a farm result names the step it ran by key (farmd forwards the
// task's step.key as step_key). The run row's position stays the record's
// authority; a result whose key names another step was misrouted and changes
// nothing. A result with no key — a run dispatched before keys — is matched
// by its run id alone, as before.
function resultNamesAnotherStep(run, stepKey) {
  return stepKey != null && stepKeyAt(run.step_index) !== stepKey
}

// Runs whose completion is in progress. completeFarmRun checks the run is
// 'active' and then awaits GitHub (opening the PR) before marking it done, so
// a re-sent completion arriving inside that window used to pass the check too.
// HZ-992 (4 Dec): the server stalled ~51 s, farmd's /complete timed out and
// was re-sent twice, and all three ran — three PRs, and the item advanced
// three steps, past Automated review and Accept the code to Deploy. Claimed
// before the first await; a duplicate while it is held is stale, and one
// after it is refused by the status check.
const completing = new Set()

// HZ-1075: farmd delivers a farm step's spooled result as soon as this
// server answers, which can be while it boots and the farm is not yet
// `running`. The stale guards below would then supersede a run that is not
// stale at all, so its result waits instead (a 503 in app.js keeps farmd's
// file for a retry). PM-lane and job results keep today's path.
export function farmResultMustWait(runId) {
  if (farm.status === 'running') return false
  const run = db.prepare('SELECT status, step_index FROM step_run WHERE id = ?').get(runId)
  return run?.status === 'active' && STEPS[run.step_index]?.runsIn === 'farm'
}

export async function completeFarmRun(runId, body) {
  if (completing.has(runId)) return { ok: true, stale: true }
  completing.add(runId)
  try {
    return await completeClaimedFarmRun(runId, body)
  } finally {
    completing.delete(runId)
  }
}

async function completeClaimedFarmRun(runId, { summary, patch, artifacts, job_view: jobView, step_key: stepKey = null }) {
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active') return { ok: true, stale: true }
  if (resultNamesAnotherStep(run, stepKey)) return { ok: true, stale: true }
  const id = run.item_id
  const item = getItem(id)

  clearTimeout(timers[runId])
  delete timers[runId]

  if (!item || item.cursor !== run.step_index || !inFlightRunnable(item)) {
    dispatching.delete(id)
    closeActiveRuns(id, 'superseded')
    return { ok: true, stale: true }
  }

  // HZ-550: what the run used, written first so a run the checks below fail
  // still records the tokens it spent. Never fails the run.
  recordRunUsage(runId, cleanUsage(artifacts?.usage, STEPS[run.step_index]))

  let cleanPatch = {}
  for (const field of FARM_PATCH_FIELDS) {
    if (typeof patch?.[field] === 'string' && patch[field].trim()) cleanPatch[field] = patch[field].trim()
  }
  // Persona patches are dropped (not failed) when invalid, and when the item
  // already carries one for that agent — a set value may be a human's gate-time
  // choice, and the farm must never clobber it. The run itself still completes.
  // Per-agent since HZ-125: a proposal for the qa slot still lands on an item
  // whose eng slot a human already set.
  if (patch?.personas && typeof patch.personas === 'object' && !Array.isArray(patch.personas)) {
    const overlay = projectOverlayFor(item.project_id)
    const survivors = {}
    for (const [agent, persona] of Object.entries(patch.personas)) {
      if (isPersona(agent, persona, overlay) && !item.personas?.[agent]) survivors[agent] = persona
    }
    if (Object.keys(survivors).length > 0) cleanPatch.personas = survivors
  }
  cleanPatch = applyCriteriaLock(id, item, run.step_index, cleanPatch)
  writeWorkItemPatch(id, item, cleanPatch)

  const step = STEPS[run.step_index]
  const agent = AGENTS[step.agent]
  let text = String(summary || 'completed the step').slice(0, 600)

  // The implement step's artifact is a pushed branch: this side owns turning
  // it into the PR. If that fails, the step fails — no PR, no advance.
  // HZ-345: the implement step's statements for Manual metric lines go in the
  // PR body, and in this step's output, which is what the review reads.
  const manualChecks =
    typeof artifacts?.manual_checks === 'string' && artifacts.manual_checks.trim()
      ? artifacts.manual_checks.trim().slice(0, MANUAL_CHECKS_MAX_CHARS)
      : null
  // HO-877: an sl item's change is one Phabricator diff, not a PR. Submitting
  // it pins work_item.diff_id — the one diff Accept lands. If the submit
  // fails, the step fails — no diff, no advance.
  if (typeof artifacts?.branch === 'string' && item.repo && backendOf(item.repo) === 'sl' && hasTrackerRef(item)) {
    try {
      const { diff } = await submitDiff(item, { summary: text, testPlan: manualChecks ?? '' })
      // HO-902: the summary ends by naming the item and saying no PR is
      // created; the cap trims the text before it, never the reason.
      const noPr = ` — ${slImplementReason(item, 'sl')}`
      text = `${text} — submitted ${diff}${artifacts.files_changed ? ` (${artifacts.files_changed})` : ''}`.slice(0, 700 - noPr.length) + noPr
    } catch (err) {
      return failFarmRun(runId, `code pushed to ${artifacts.branch} but the diff could not be submitted: ${err.message}`)
    }
  } else if (typeof artifacts?.branch === 'string' && item.repo && backendOf(item.repo) === 'sl') {
    // HO-902: an sl item with no tracker record has no diff to submit, and an
    // sl item never opens a PR. Fail with a reason that names the item — no
    // retry tag, so it pauses for a human instead of looping.
    return failFarmRun(
      runId,
      `${slImplementReason(item, 'sl', { done: `code pushed to ${artifacts.branch}` })}, and with no Task there is no diff to submit`,
    )
  } else if (typeof artifacts?.branch === 'string' && hasGithubIssue(item)) {
    try {
      const pr = await forRepo(item.repo).review.createPrFromBranch(item, artifacts.branch, { manualChecks })
      // HZ-1048: a new PR number starts with no GitHub review and no conflict
      // noted (SET reads the row's old pr). merged_at is left as it is on
      // purpose: an earlier PR merged on GitHub already released dependents.
      db.prepare(
        `UPDATE work_item SET pr = ?, pr_url = ?,
           pr_review_state = CASE WHEN pr IS ? THEN pr_review_state END,
           pr_review_by = CASE WHEN pr IS ? THEN pr_review_by END,
           pr_review_id = CASE WHEN pr IS ? THEN pr_review_id END,
           pr_review_at = CASE WHEN pr IS ? THEN pr_review_at END,
           pr_conflict_noted_at = CASE WHEN pr IS ? THEN pr_conflict_noted_at END,
           updated_at = datetime('now') WHERE id = ?`,
      ).run(pr.number, pr.html_url, pr.number, pr.number, pr.number, pr.number, pr.number, id)
      text = `${text} — opened PR #${pr.number}${artifacts.files_changed ? ` (${artifacts.files_changed})` : ''}`.slice(0, 700)
    } catch (err) {
      return failFarmRun(runId, `code pushed to ${artifacts.branch} but the PR could not be opened: ${err.message}`)
    }
  }
  if (manualChecks) text = `${text}\n\n## Manual checks\n${manualChecks}`

  let artifactMd =
    typeof artifacts?.artifact_md === 'string' ? artifacts.artifact_md.slice(0, WRITE_TIME_SANITY_CEILING_CHARS) : null

  // HZ-378: a job's artifact is the runner's summary plus its full redacted
  // log — legitimately above an agent reply's ceiling, so it gets its own
  // cap. A job that reports no artifact still leaves its summary behind, so
  // Verify & report always has a result to judge.
  if (STEPS[run.step_index]?.runsIn === 'job') {
    artifactMd = capJobArtifact(
      typeof artifacts?.artifact_md === 'string' ? artifacts.artifact_md : String(summary || 'completed the step'),
    )
  }

  // HZ-102 provenance: since HZ-357 farm/step_agent.py sets these two fields
  // on every run of a providerOverrideEligible step whose reply named the
  // provider that ran (Default runs included), so the item page can show
  // "Ran on …". HZ-550: every other step that called an agent sends them too
  // (step_agent.main, from the run's last call); a run with no agent call
  // writes NULL here.
  // HZ-369: review is eligible too, so this is read before its branch.
  const provider =
    typeof artifacts?.provider === 'string' && artifacts.provider.trim() ? artifacts.provider.trim() : null
  const commandId =
    typeof artifacts?.command_id === 'string' && artifacts.command_id.trim() ? artifacts.command_id.trim() : null
  // HZ-398: the model that ran, beside the provider. NULL from an older farm.
  const model = typeof artifacts?.model === 'string' && artifacts.model.trim() ? artifacts.model.trim() : null
  // HZ-546: the commit of each repo the run read. NULL from an older farm.
  const sourceShas = cleanSourceShas(artifacts?.source_shas, item)
  // HO-862: a stored web-page round. One that does not check out is dropped
  // with one event naming why; it never fails the run.
  if (artifacts?.page !== undefined) {
    const recorded = recordPageRound(runId, item, run.step_index, artifacts.page)
    if (recorded.error) {
      addEvent(id, { who: 'Horizon', text: `did not record the web page from “${step.label}”: ${recorded.error}`, color: '#DFA200', initials: 'HZ' })
    }
  }

  if (run.step_index === REVIEW_STEP_INDEX) {
    if (!validateVerdict(artifacts?.verdict)) return failFarmRun(runId, 'malformed review verdict JSON')
    // HZ-182: delta rules apply only when the run was DISPATCHED as a delta
    // review and the farm confirms it ran one. A farm that fell back to the
    // full range (stale base, merge from main) is judged by the full rules.
    const scope = runScope(run)
    let delta = null
    if (scope.mode === 'delta' && artifacts.review_mode === 'delta') {
      const report = deltaReport(artifacts)
      if (!report) return failFarmRun(runId, 'malformed fix-pass review verdict JSON')
      const previousFindings = Array.isArray(scope.previous_findings) ? scope.previous_findings : []
      delta = { deltaFiles: report.deltaFiles, previousFindings }
    }
    artifactMd = applyCheckGate(id, artifacts.verdict, artifactMd)
    const reviewedSha = typeof artifacts.reviewed_sha === 'string' && artifacts.reviewed_sha.trim() ? artifacts.reviewed_sha.trim() : null
    artifactMd = recordAsks(item, runId, run.step_index, artifacts.asks, artifactMd)
    finalizeReviewStep(id, runId, text, artifactMd, artifacts.verdict, cleanPatch, false, {
      reviewedSha,
      delta,
      provider,
      model,
      commandId,
      sourceShas,
    })
    emitStepEnded(id)
    return { ok: true }
  }

  if (run.step_index === DEPLOY_STEP_INDEX) {
    if (!validateDeployVerdict(artifacts?.verdict)) return failFarmRun(runId, 'malformed deploy verdict JSON')
    finalizeDeployStep(id, runId, text, artifactMd, artifacts.verdict, cleanPatch, { provider, model, commandId })
    emitStepEnded(id)
    return { ok: true }
  }

  // HZ-236: the overlap check is recomputed here and this result is the one
  // applied — the dispatch-time copy was context for the model only. The
  // server's `## Overlap` section replaces any the model wrote, so a computed
  // decision can never be downgraded. A failed check never fails the step:
  // its peers are listed as not checked. All awaits come first; from the
  // re-check on there is none, because the dependency edge applyOverlap may
  // add blocks this item, and the run must be marked done before anything
  // could see a blocked item holding an active run.
  if (run.step_index === overlapStepIndex(item)) {
    let check
    try {
      check = await computeOverlap(id)
    } catch (err) {
      check = overlapFailure(id, err)
    }
    if (!runStillActive(runId)) return { ok: true, stale: true }
    artifactMd = replaceOverlapSection(artifactMd || '', renderOverlapSection(applyOverlap(id, check)))
  }

  // HZ-313: a split the plan proposes is validated and recorded here, and
  // shown at gate 5. Nothing is filed until that gate is approved; a refusal
  // is a `## Blockers` bullet, never a failed run. HZ-685: the summary step's
  // same-repo follow-up the same way, filed when Review before execution is
  // approved.
  // HZ-728: the split left 'proposed' is recorded as a 'split' ask below.
  let proposedSplit = null
  if (run.step_index === OPTIONS_STEP_INDEX || run.step_index === DIGEST_STEP_INDEX) {
    const proposal = proposeSplit(item, runId, run.step_index, artifacts?.split, artifactMd)
    artifactMd = proposal.artifactMd
    proposedSplit = proposal.proposed
  }

  // HZ-448: the Draft items reply's plan_draft is checked with the server's
  // own context (planDraft.js) and saved as the Plan's next draft version; its
  // items table is appended to the artifact for the gate card. A missing or
  // invalid draft fails the run and saves nothing. Nothing is filed either way.
  if (run.step_index === PLAN_DRAFT_STEP_INDEX) {
    const drafted = ingestDraft(item, runId, artifacts?.plan_draft, agent.label)
    if (drafted.error) {
      const why = drafted.errors.map((e) => `${e.message} (at ${e.path})`).join('; ')
      return failFarmRun(runId, `invalid plan draft: ${why}`, REASON.INVALID_PLAN_DRAFT)
    }
    artifactMd = [artifactMd, renderPlanDraftMd(artifacts.plan_draft)].filter(Boolean).join('\n\n')
  }

  // HZ-463: a Plan review step's findings are decided here, from the current
  // draft and the agent's plan_review, and appended for the Approve & file
  // gate. A finding never fails the step, and nothing is written but the run.
  if (isPlanReviewStep(run.step_index)) {
    artifactMd = [artifactMd, reviewStep(item, run.step_index, artifacts?.plan_review).md].filter(Boolean).join('\n\n')
  }

  // HZ-379: a step whose reply asks for items (domain/steps.json's spawnsOn)
  // files them before it completes. A malformed ask or a failed filing fails
  // the run, so it never advances without them; a retry asks under the same
  // key and files nothing twice. The edges are added after the last await, in
  // the same tick that marks the run done, so kick() below finds the item
  // blocked and the next step never dispatches while a child is open.
  const spawnRule = spawnRuleOf(step)
  let spawnKey = null
  if (spawnRule && artifacts && Object.hasOwn(artifacts, spawnRule.field) && artifacts[spawnRule.field] != null) {
    const checked = validateSpawnSpec(artifacts[spawnRule.field])
    if (checked.error) return failFarmRun(runId, `malformed ${spawnRule.field}: ${checked.error}`)
    spawnKey = requestKeyFor(id, run.step_index)
    const filed = await spawnItems(item, [checked.spec], { requestKey: spawnKey, kind: spawnRule.kind, actor: agent.label })
    if (filed.error) return failFarmRun(runId, `could not file the ${spawnRule.kind} item it asked for: ${filed.error}`)
    if (!runStillActive(runId)) return { ok: true, stale: true }
  }
  if (spawnKey) {
    const linked = linkSpawned(id, spawnKey)
    if (linked.error) return failFarmRun(runId, `could not wait for the item it filed: ${linked.error}`)
  }

  // HZ-728: after the last await, so a run gone stale stores no asks.
  artifactMd = recordAsks(item, runId, run.step_index, artifacts?.asks, artifactMd, proposedSplit)
  // HZ-1045: likewise after the last await, so a stale run sets no flag.
  applyAgentUiChange(item, run, artifacts, agent.label)

  // HZ-378: Verify & report judges the job, so its artifact carries the QA
  // verdict plus the job's own result — the summary and redacted log the
  // Execute run stored. The job section goes last, so a truncated log still
  // ends the artifact with its marker.
  // HZ-429: its verdict and 1-3 line summary are stored beside the artifact,
  // which stays whole. Display only — the cursor advances either way.
  let verify = null
  if (run.step_index === VERIFY_REPORT_STEP_INDEX) {
    const jobArtifact = latestArtifact(id, EXECUTE_STEP_INDEX)
    if (jobArtifact) artifactMd = artifactMd ? `${artifactMd}\n\n---\n\n${jobArtifact}` : jobArtifact
    // HO-841: Execute's stored view only — nothing re-runs.
    verify = normalizeVerifyVerdict(artifacts?.verdict, text, {
      executeFailed: executeFailed(parseJobView(latestExecuteJobView(id, runId))),
    })
  }

  if (run.step_index === IMPLEMENT_STEP_INDEX) {
    settleFixPass(id, run, artifacts)
    recordFarmCheckPass(item, artifacts, 'implement')
  }

  // HO-843: an owner patch's Run plan check hands the patched artifact back
  // byte for byte; anything else fails the run, and nothing is approved.
  if (run.step_index === RUN_PLAN_STEP_INDEX && settleCommandPatch(id, artifactMd).error) {
    return failFarmRun(runId, 'the patched plan came back changed — it was not approved')
  }

  // HZ-770: a circular proof sends the plan back to Run plan before Approve
  // the run, naming each line, up to IMPACT_SENDBACK_CAP times; after that
  // the item goes on to the gate and a human decides. HO-836: so does a
  // contract gap, naming each with its command index, under the same cap.
  // Only a Task is audited: only an item whose own lifecycle holds the
  // Impact review step (matched by the step table, never a kind literal).
  const ownsImpactReview = stepsFor(itemKindOf(item)).some((step) => step.index === IMPACT_REVIEW_STEP_INDEX)
  const impact = run.step_index === IMPACT_REVIEW_STEP_INDEX && ownsImpactReview ? impactSendBack(id, artifacts, item.metric) : null

  // HZ-407: a job's final view lands in the same write that closes the run.
  const finalView = STEPS[run.step_index]?.runsIn === 'job' ? cleanJobView(jobView) : null
  // HO-837: Preflight's result, in the same write. HO-839: and, when it
  // passed, its rehearsal's — a passing Preflight with none is stored as not
  // clean, so the gate never offers Approve for it.
  const preflightResult = run.step_index === PREFLIGHT_STEP_INDEX ? sanitizePreflight(artifacts?.preflight) : null
  const preflight = preflightResult ? JSON.stringify(preflightResult) : null
  const rehearsal = preflightResult?.passed ? sanitizeRehearsal(artifacts?.rehearsal) : null
  const rehearsed = run.step_index === PREFLIGHT_STEP_INDEX && ownsImpactReview ? rehearsalSendBack(id, rehearsal) : null
  db.prepare(
    "UPDATE step_run SET status = 'done', output = ?, artifact = ?, provider = ?, model = ?, command_id = ?, source_shas = ?, job_view = COALESCE(?, job_view), verdict = ?, verdict_summary = ?, verify_outcome = ?, execute_cause = ?, verify_open_lines = ?, preflight_json = ?, rehearsal_json = ?, ended_at = datetime('now') WHERE id = ?",
  ).run(
    text,
    artifactMd,
    provider,
    model,
    commandId,
    sourceShas,
    finalView && JSON.stringify(finalView),
    verify?.verdict ?? null,
    verify?.summary ?? null,
    verify?.outcome ?? null,
    verify?.executeCause ?? null,
    verify?.openLines ? JSON.stringify(verify.openLines) : null,
    preflight,
    rehearsal && JSON.stringify(rehearsal),
    runId,
  )
  addEvent(id, {
    who: agent.label,
    text: `completed “${step.label}” — ${text.slice(0, 300)}`,
    color: agent.color,
    initials: agent.initials,
    detail: verify?.summary ?? null,
    verdict: verify?.verdict ?? null,
  })
  if (rehearsed && !rehearsed.capped) {
    // HO-839: a failed rehearsal goes back to Run plan before anyone can
    // approve it, under the cap Impact review's send-backs count toward too.
    sendBackTo(id, RUN_PLAN_STEP_INDEX, {
      feedback: rehearsed.feedback,
      source: REHEARSAL_SENDBACK_SOURCE,
      event: {
        who: 'Horizon',
        text: `the rehearsal failed (${rehearsed.reason}; send-back ${rehearsed.sent + 1}/${IMPACT_SENDBACK_CAP}, shared with Impact review) — sent back to “${STEPS[RUN_PLAN_STEP_INDEX].label}”`,
        color: '#DFA200',
        initials: 'HZ',
      },
    })
  } else if (impact && !impact.capped) {
    sendBackTo(id, RUN_PLAN_STEP_INDEX, {
      feedback: impact.feedback,
      source: IMPACT_SENDBACK_SOURCE,
      event: {
        who: 'Horizon',
        text: `Impact review found ${impact.found} (send-back ${impact.sent + 1}/${IMPACT_SENDBACK_CAP}) — sent back to “${STEPS[RUN_PLAN_STEP_INDEX].label}”`,
        color: '#DFA200',
        initials: 'HZ',
      },
    })
  } else {
    // HZ-540: the item leaves the anchor, and with it any sub-step it was sent
    // back to (store.js requestChanges). HO-851: unless its design sub-step
    // decides where it goes. HZ-976: or any other opening sub-step.
    if (!completeDesignSubstep(id, run, artifactMd, artifacts) && !completeOpeningSubstep(id, run)) {
      writeStepCompletion(id, nextCursor(getItem(id)), { substep_cursor: null })
    }
    if (impact) {
      addEvent(id, {
        who: 'Horizon',
        text: `Impact review still finds ${impact.found}, but the send-back cap (${IMPACT_SENDBACK_CAP}) is reached — a human decides at the gate`,
        color: '#9C333E',
        initials: 'HZ',
      })
    }
    // HO-839: never skipped — at the cap the gate opens with Approve hidden.
    if (rehearsed) {
      addEvent(id, {
        who: 'Horizon',
        text: `the rehearsal failed (${rehearsed.reason}), and the send-back cap (${IMPACT_SENDBACK_CAP}, shared with Impact review) is reached — Approve stays hidden; send the plan back or abandon the task`,
        color: '#9C333E',
        initials: 'HZ',
      })
    }
  }
  postStepComment(getItem(id), run.step_index, run.attempt, text, cleanPatch, false, artifactMd)
  notifyChange()
  dispatching.delete(id)
  // HO-845: at Approve the run with a one-command patch, its checks start.
  startPatchedCommandChecks(id)
  kick(id)
  emitStepEnded(id)
  return { ok: true }
}

// HZ-398: a stored item choice or project default for the step being
// dispatched that names a model domain/providers.json no longer offers. It was
// already dropped from providerChoices (store.js), so the step runs on Default;
// this says so on the item. A project default the item's own valid choice
// overrides is not reported. The stored rows are left as they are.
function warnStaleStepChoice(id, stepIndex, item, project) {
  const row = db.prepare('SELECT provider_choices_json FROM work_item WHERE id = ?').get(id)
  const stale = staleStepChoices(row?.provider_choices_json).filter((c) => c.step === stepIndex)
  if (stale.length === 0 && item.providerChoices?.[stepIndex] === undefined) {
    stale.push(...staleStepChoices(project?.provider_defaults_json).filter((c) => c.step === stepIndex).map((c) => ({ ...c, project: true })))
  }
  for (const c of stale) {
    addEvent(id, {
      who: 'Horizon',
      text: `stored ${c.project ? 'project default' : 'choice'} “${c.value}” for “${STEPS[stepIndex].label}” is no longer declared in domain/providers.json — running on Default`,
      color: '#9C333E',
      initials: 'HZ',
    })
  }
}

// HZ-184: a check failure's digest (every failing line plus the counts) is
// what the next attempt and a human read to learn what broke. 300 chars kept
// only the head of it — usually passing tests. This matches the /fail route's
// `error` maxLength in app.js, so whatever the route accepts is kept whole.
// HZ-605: 4000, room for the failing-tests list above the digest.
export const FAILED_OUTPUT_MAX_CHARS = 4000

// reason is one of AUTO_RETRY_REASONS's tags (assigned by the call site that
// detected the failure) or null/unrecognized — only a tagged reason, under
// the cap, on a still-runnable item is ever auto-retried. Everything else
// pauses for a human exactly as it always has (HZ-76's default-safe rule).
export function failFarmRun(runId, error, reason = null, jobView = null, limit = null, stepKey = null) {
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active') return { ok: true, stale: true }
  if (resultNamesAnotherStep(run, stepKey)) return { ok: true, stale: true }
  const id = run.item_id

  clearTimeout(timers[runId])
  delete timers[runId]
  dispatching.delete(id) // this run is now terminal — release before any retry kick() below re-acquires it

  // HZ-422: a usage limit names the model that hit it. That model is skipped
  // until its reset, and the step re-runs on the next one in its chain at the
  // same attempt. Written "USAGE LIMITED:", not "FAILED:", so the caretaker
  // never counts it as a failure. Without a model (an older farm), or when
  // the farm ran another model than the one dispatched, it falls through to
  // the generic retry below, which counts.
  if (reason === REASON.USAGE_LIMITED && declares(limit?.provider, limit?.model)) {
    const nowMs = Date.now()
    const resetIso = new Date(resetMs(limit.reset_at, nowMs)).toISOString()
    markModelLimited(limit.provider, limit.model, resetIso, String(error).slice(0, 300))
    const key = entryKey(limit)
    if (
      STEPS[run.step_index]?.runsIn !== 'job' &&
      runnable(getItem(id)) &&
      (run.runs_on == null || run.runs_on === key)
    ) {
      db.prepare(
        "UPDATE step_run SET status = 'cancelled', usage_limit_hit = 1, provider = ?, model = ?, output = ?, ended_at = datetime('now') WHERE id = ?",
      ).run(limit.provider, limit.model, `USAGE LIMITED: ${String(error).slice(0, FAILED_OUTPUT_MAX_CHARS)}`, runId)
      if (FARM_URL) farmFetch('/steps/cancel', { run_id: runId }).catch(() => {})
      addEvent(id, {
        who: 'Horizon',
        text: `${entryLabel(key)} hit a usage limit until ${formatResetTime(resetIso)} — running “${STEPS[run.step_index].label}” on the next model, same attempt`,
        color: '#DFA200',
        initials: 'HZ',
      })
      notifyChange()
      kick(id)
      emitStepEnded(id)
      return { ok: true, fellBack: true }
    }
  }

  // HZ-407: a job's final view (the farm's, else the last one stored) is
  // written with the close, and no command in it is left `running`.
  const finalView = STEPS[run.step_index]?.runsIn === 'job' ? settleJobView(cleanJobView(jobView) ?? parseJobView(run.job_view)) : null
  // No 'failed' status in older DBs' CHECK constraint — record as cancelled
  // with a FAILED-prefixed output, and say why.
  db.prepare(
    "UPDATE step_run SET status = 'cancelled', output = ?, job_view = COALESCE(?, job_view), ended_at = datetime('now') WHERE id = ?",
  ).run(`FAILED: ${String(error).slice(0, FAILED_OUTPUT_MAX_CHARS)}`, finalView && JSON.stringify(finalView), runId)
  // Tell the farm too (same call cancel() makes): a step failed here by
  // either watchdog firing (queue or execution) may still be sitting queued
  // or running on the farm side. Without this, farmd can claim and launch a
  // task file whose run the server has already given up on (HZ-57) — the
  // /started callback double-checks this too, but a run failed before it
  // ever reaches that checkpoint needs the task file removed directly.
  if (FARM_URL) farmFetch('/steps/cancel', { run_id: runId }).catch(() => {})

  // HZ-378: the job lane never auto-retries — a budget breach or an
  // unreachable farm pauses for a human, who resumes from the first
  // unfinished command instead of re-running the whole job silently.
  const retryable =
    reason != null && AUTO_RETRY_REASONS.has(reason) && runnable(getItem(id)) && STEPS[run.step_index]?.runsIn !== 'job'
  // HZ-373: a check failure's event shows its headline line only; the whole
  // message is kept as the event's detail.
  const { cause, detail } = splitCheckError(error)

  if (retryable && run.auto_retry_count < AUTO_RETRY_CAP) {
    const nextCount = run.auto_retry_count + 1
    addEvent(id, {
      who: 'Horizon',
      text: `transient failure (${reason}): ${cause} — auto-retrying (${nextCount}/${AUTO_RETRY_CAP})`,
      color: '#DFA200',
      initials: 'HZ',
      // Stored, but the UI only shows the pause event's detail.
      detail,
    })
    notifyChange()
    kick(id, { autoRetryCount: nextCount })
    emitStepEnded(id)
    return { ok: true, retried: true }
  }

  writeAgentPause(id)
  // HO-843: an owner patch whose Run plan check failed is dropped with every
  // per-command approval: the item stays at Run plan with no Approve card,
  // and the next run writes a plan that needs full approval.
  const droppedPatch = run.step_index === RUN_PLAN_STEP_INDEX && dropCommandPatch(id)
  // HZ-333: a resume re-queues the item rather than reusing this release.
  if (run.step_index === DEPLOY_STEP_INDEX) deployQueue.endDeployEntry(id, 'failed')
  addEvent(id, {
    who: 'Horizon',
    text: pauseEventText(reason, cause, retryable ? AUTO_RETRY_CAP : null),
    color: '#9C333E',
    initials: 'HZ',
    detail,
  })
  if (droppedPatch) {
    addEvent(id, {
      who: 'Horizon',
      text: 'the patched command did not pass its check — every approval of the plan is cleared; resuming writes a new plan that needs full approval',
      color: '#9C333E',
      initials: 'HZ',
    })
  }
  notifyChange()
  emitStepEnded(id)
  return { ok: true }
}

// The item's pause write, shared by failFarmRun and the unavailable-provider
// hold (HZ-1024), so both keep paused_at the same way (PAUSE_SET).
function writeAgentPause(id) {
  db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
}

// The pause event ui/src/domain/pauseReason.js parses (HZ-94), shared by
// failFarmRun and the unavailable-provider hold (HZ-1024). The `(${reason})`
// tag mirrors the auto-retrying event's — empty when reason is null, so the
// untagged wording stays byte-identical to what existing consumers parse.
// `exhaustedCap` set: the auto-retry budget ran out.
function pauseEventText(reason, cause, exhaustedCap = null) {
  const reasonTag = reason != null ? ` (${reason})` : ''
  return exhaustedCap != null
    ? `agent step failed${reasonTag}: ${cause} — auto-retry budget (${exhaustedCap}) exhausted; item paused, resume to retry`
    : `agent step failed${reasonTag}: ${cause} — item paused; resume to retry`
}

// HO-838: name caps — same as farm/preflight.py DRIFT_NAMES_MAX / DRIFT_NAME_MAX.
const DRIFT_NAMES_MAX = 20
const DRIFT_NAME_MAX = 120

// HO-838: the dispatch re-check — the Preflight checks on the approved plan
// as farmd sees them right now. Read-only, no lock, never pulls an image.
// Any failure, timeout or unreachable farm refuses dispatch with PREREQ_DRIFT
// and runs no command. Text lists failed names only, never a value or file
// content.
// HO-842: the farm call is prereqRecheck below, so Re-check and run asks the
// same question without failing a run.
export async function refuseOnPrereqDrift(runId, id) {
  const check = await prereqRecheck(id)
  if (check.ok) return null
  failFarmRun(runId, check.text, REASON.PREREQ_DRIFT)
  return { error: REASON.PREREQ_DRIFT, failed: check.failed }
}

// HO-842: e2e only — the server has no farm there, so a spec sets farmd's
// /preflight answer for one item (null clears it). Only the farm's answer is
// stubbed: every check around it still runs. Set only through
// /api/test/recheck-result, which exists only with HORIZON_TEST_HOOKS=1.
const cannedRecheckAnswers = new Map()

export function setRecheckResultForTest(itemId, answer) {
  if (answer == null) cannedRecheckAnswers.delete(itemId)
  else cannedRecheckAnswers.set(itemId, answer)
}

// HO-838/HO-842: farmd POST /preflight on the item's jobRequest, side-effect
// free. { ok: true } on a pass; otherwise { ok: false, unavailable, failed,
// unmet, text }: `unavailable` when the re-check could not run (fail closed),
// `text` the refusal dispatch records. `unmet` is farmd's list as sent; the
// caller keeps only what it shows.
export async function prereqRecheck(id) {
  const couldNotRun = (reason) => ({
    ok: false,
    unavailable: true,
    failed: [],
    unmet: [],
    text: `prerequisite re-check could not run: ${reason} — dispatch refused`,
  })
  let body
  try {
    body = jobRequest(id)
  } catch (exc) {
    return couldNotRun(String(exc).slice(0, 200))
  }
  let data
  try {
    data = cannedRecheckAnswers.has(id)
      ? cannedRecheckAnswers.get(id)
      : await farmFetch('/preflight', body, { timeoutMs: FARM_PREFLIGHT_TIMEOUT_MS })
  } catch (err) {
    return couldNotRun(String(err?.message ?? err).slice(0, 200))
  }
  if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') return couldNotRun('invalid response')
  if (data.ok) return { ok: true }
  const failed = Array.isArray(data.failed) ? data.failed : []
  const unmet = Array.isArray(data.unmet) ? data.unmet : []
  const names = failed.slice(0, DRIFT_NAMES_MAX).map((n) => String(n).slice(0, DRIFT_NAME_MAX))
  const shown = names.length ? names.join(', ') : 'check'
  let text = `prerequisites changed since approval — failed: ${shown}`
  if (unmet.length) {
    const lines = unmet.slice(0, DRIFT_NAMES_MAX).map((u) => {
      const kind = String(u?.kind ?? 'check').slice(0, 200)
      const name = String(u?.name ?? '').slice(0, DRIFT_NAME_MAX)
      const reason = String(u?.reason ?? '').slice(0, 200)
      return `- ${kind} ${name}: ${reason}`
    })
    text = `${text}\n${lines.join('\n')}`
  }
  return { ok: false, unavailable: false, failed, unmet, text }
}

// HZ-384: a Task's Execute starts only on the run plan a human approved at
// Approve the run. Returns null when the run may go ahead (any other step, or
// a plan that still matches); otherwise fails the run, pausing the item, and
// returns the store's check result. Runs before dispatch, so a hash mismatch
// runs zero commands.
// HO-838: now async — after the hash gate it re-runs the light preflight
// checks via farmd POST /preflight. Any failure refuses dispatch.
export async function refuseUnapprovedRun(runId, id, stepIndex) {
  if (stepIndex !== EXECUTE_STEP_INDEX) return null
  const check = approvedPlanCheck(id)
  if (check.error) {
    if (check.error === REASON.PLAN_CHANGED_SINCE_APPROVAL) {
      failFarmRun(
        runId,
        'the run plan changed since it was approved — send it back to Run plan and approve it again',
        REASON.PLAN_CHANGED_SINCE_APPROVAL,
      )
    } else {
      failFarmRun(runId, 'the run plan was never approved — approve it at Approve the run first')
    }
    return check
  }
  const drift = await refuseOnPrereqDrift(runId, id)
  if (drift) return drift
  return null
}

// HZ-541: Draft implementation plan, Implement and Review need the golden
// cases a human approved at the first gate, when the item has them. Without
// an approved set the run fails before dispatch, pausing the item. True when
// it refused.
export function refuseWithoutGoldenCases(runId, id, stepIndex) {
  if (!GUARDED_STEP_INDEXES.includes(stepIndex)) return false
  const item = getItem(id)
  // HZ-976: an item whose golden-cases sub-step never ran before it passed
  // the anchor can never get cases — it goes on without them.
  if (goldenCasesStranded(item)) {
    noteGoldenWaiver(id)
    return false
  }
  if (!goldenCasesRequired(item) || approvedGoldenCases(id)) return false
  failFarmRun(runId, NOT_APPROVED_TEXT, REASON.GOLDEN_CASES_NOT_APPROVED)
  return true
}

// ---- HZ-378: job control (Stop run / Resume) ----

// The farm's view of one job, via farmd's loopback /jobs/:runId. Returns
// { status, data } like fetchRunLog so the route passes farmd's own status
// through; throws when the farm itself is unreachable.
export async function fetchJobStatus(runId) {
  const res = await fetch(`${FARM_URL}/jobs/${encodeURIComponent(runId)}`)
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// One job's redacted log, paged by byte offset. Farmd serves the runner's
// own log file (never pipe-pane); the shape matches /api/runs/:runId/log.
// HZ-407: the item id lets farmd find the log after Stop released the job.
export async function fetchJobLog(runId, offset = 0, itemId = null) {
  const item = itemId ? `&item_id=${encodeURIComponent(itemId)}` : ''
  const res = await fetch(`${FARM_URL}/jobs/${encodeURIComponent(runId)}/log?offset=${encodeURIComponent(offset)}${item}`)
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

// ---- HZ-407: the Execute card's live job view ----
// farmd builds the view from the runner's state file and redacted log; only
// these fields are kept, so nothing else a farm body carries reaches the browser.
const JOB_COMMAND_STATUSES = new Set(['pending', 'running', 'done', 'stopped'])
export const JOB_VIEW_MAX_COMMANDS = 50
export const JOB_VIEW_MAX_LOG_LINES = 20
const JOB_VIEW_MAX_LOG_CHARS = 4096
const JOB_VIEW_MAX_COMMAND_CHARS = 2000
const shortString = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null)
const wholeSeconds = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)

// HZ-814: the run's database change summary — table names, a status, a
// reason id from domain/dbChanges.json and whole counts, nothing else, so no
// row value, DSN or driver message can reach the browser. A malformed
// summary is dropped (undefined), never a refused result.
const DB_CHANGES_REASONS = new Set(DB_CHANGES_RULES.reasons)
const DB_CHANGE_COUNTS = ['before', 'after', 'inserted', 'updated', 'deleted']
const countOrNull = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null)

export function cleanDbChanges(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.tables)) return undefined
  const tables = []
  for (const row of value.tables.slice(0, DB_CHANGES_RULES.maxTables)) {
    if (!row || typeof row !== 'object' || !validTableName(row.table)) continue
    if (row.status === 'ok') {
      if (!Number.isSafeInteger(row.before) || !Number.isSafeInteger(row.after)) continue
      tables.push({ table: row.table, status: 'ok', ...Object.fromEntries(DB_CHANGE_COUNTS.map((k) => [k, countOrNull(row[k])])) })
    } else if (row.status === 'failed' && DB_CHANGES_REASONS.has(row.reason)) {
      tables.push({ table: row.table, status: 'failed', reason: row.reason })
    }
  }
  return tables.length ? { source: 'pg_stat', tables } : undefined
}

// HZ-815: the run's declared media — the stored name the media route
// serves, the declared path, a kind, a status from domain/taskMedia.json and
// whole numbers, nothing else. `mime` is only ever one of taskMedia.json's
// types, else application/octet-stream, so a farm body can never make the
// route serve text/html. An entry whose name the route would refuse is
// dropped; no list (or an empty one) is undefined.
export const MEDIA_NAME = new RegExp(TASK_MEDIA_RULES.storedName)
export const MEDIA_MIMES = new Set(Object.values(TASK_MEDIA_RULES.types).map((t) => t.mime))
const MEDIA_STATUSES = new Set(TASK_MEDIA_RULES.statuses)
const MEDIA_KINDS = new Set(TASK_MEDIA_RULES.kinds)
const positiveIntOrNull = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null)

export function cleanJobMedia(value) {
  if (!Array.isArray(value)) return undefined
  const media = []
  for (const entry of value.slice(0, TASK_MEDIA_RULES.maxOutputs)) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !MEDIA_NAME.test(entry.name)) continue
    if (!MEDIA_STATUSES.has(entry.status)) continue
    media.push({
      name: entry.name,
      path: shortString(entry.path, TASK_MEDIA_RULES.maxPathLength),
      kind: MEDIA_KINDS.has(entry.kind) ? entry.kind : null,
      mime: MEDIA_MIMES.has(entry.mime) ? entry.mime : 'application/octet-stream',
      bytes: countOrNull(entry.bytes) ?? 0,
      durationS: Number.isFinite(entry.durationS) && entry.durationS > 0 ? entry.durationS : null,
      width: positiveIntOrNull(entry.width),
      height: positiveIntOrNull(entry.height),
      status: entry.status,
      reason: shortString(entry.reason, 300),
    })
  }
  return media.length ? media : undefined
}

// HZ-815: one stored media file from farmd, as the raw fetch Response so the
// route streams its body. `range` is the browser's Range header, passed on
// as is; `signal` aborts the farm request when the browser goes away.
export async function fetchJobMedia(itemId, projectId, name, { range, signal } = {}) {
  const project = projectId == null ? '' : `?project_id=${encodeURIComponent(projectId)}`
  return fetch(`${FARM_URL}/media/${encodeURIComponent(itemId)}/${encodeURIComponent(name)}${project}`, {
    headers: range ? { range } : {},
    signal,
  })
}

// HO-862: one web-page file of an item from farmd — page.html or a recorded
// round's PNG — as the raw fetch Response. HZ-938: `slot: 'design'` reads the
// design sub-step's Horizon page instead (farmd /design-pages).
export async function fetchPageFile(itemId, name, { signal, slot = 'visual' } = {}) {
  const base = slot === 'design' ? 'design-pages' : 'pages'
  return fetch(`${FARM_URL}/${base}/${encodeURIComponent(itemId)}/${encodeURIComponent(name)}`, { signal })
}

// The whitelisted, capped copy of a view, or null when it is not one.
export function cleanJobView(view) {
  if (!view || typeof view !== 'object' || !Array.isArray(view.commands)) return null
  const logTail = []
  let chars = 0
  for (const line of (Array.isArray(view.logTail) ? view.logTail : []).slice(-JOB_VIEW_MAX_LOG_LINES).reverse()) {
    if (typeof line !== 'string') continue
    chars += line.length
    if (chars > JOB_VIEW_MAX_LOG_CHARS) break
    logTail.unshift(line)
  }
  const dbChanges = cleanDbChanges(view.dbChanges)
  const media = cleanJobMedia(view.media)
  return {
    status: shortString(view.status, 40) ?? 'unknown',
    elapsedS: wholeSeconds(view.elapsedS),
    budgetS: wholeSeconds(view.budgetS),
    startedAt: shortString(view.startedAt),
    updatedAt: shortString(view.updatedAt),
    commands: view.commands.slice(0, JOB_VIEW_MAX_COMMANDS).map((c) => ({
      command: typeof c?.command === 'string' ? c.command.slice(0, JOB_VIEW_MAX_COMMAND_CHARS) : '',
      status: JOB_COMMAND_STATUSES.has(c?.status) ? c.status : 'pending',
      exit_code: Number.isInteger(c?.exit_code) ? c.exit_code : null,
    })),
    logTail,
    ...(dbChanges ? { dbChanges } : {}),
    ...(media ? { media } : {}),
  }
}

export function parseJobView(json) {
  if (!json) return null
  try {
    return cleanJobView(JSON.parse(json))
  } catch {
    return null
  }
}

// A closed job's view: the command that was running is `stopped` — never
// left running, never `done` — and a job still marked running is `stopped`.
function settleJobView(view) {
  if (!view) return null
  return {
    ...view,
    status: ['running', 'unknown'].includes(view.status) ? 'stopped' : view.status,
    commands: view.commands.map((c) => (c.status === 'running' ? { ...c, status: 'stopped', exit_code: null } : c)),
  }
}

// farmd's forward of a runner nudge. Stored only while the run is active and
// is a job: a nudge that lands after Stop, a failure or a result is stale and
// changes nothing, so the view those wrote stands.
export function recordJobProgress(runId, view) {
  const run = db.prepare('SELECT id, step_index, status FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active' || STEPS[run.step_index]?.runsIn !== 'job') return { ok: true, stale: true }
  const clean = cleanJobView(view)
  if (!clean) return { ok: true, stale: true }
  db.prepare("UPDATE step_run SET job_view = ? WHERE id = ? AND status = 'active'").run(JSON.stringify(clean), runId)
  notifyChange()
  return { ok: true }
}

// Human stops the job: the farm kills the session, the run closes, and the
// item pauses with the count done in Activity. A second Stop finds no active
// job and answers 409 (the route maps null to it). HZ-407: the farm's final
// view (else the last one stored) is written with the close.
export async function stopJob(id) {
  const run = activeJobRun(id)
  if (!run) return null
  let commandsDone = 0
  let farmView = null
  if (FARM_URL) {
    try {
      const res = await farmFetch('/jobs/stop', { run_id: run.id })
      commandsDone = Number(res?.commandsDone ?? 0) || 0
      farmView = cleanJobView(res?.view)
    } catch {
      // The farm is unreachable: the run still closes below, so the item
      // never wedges on a dead farm; the orphaned session finishes harmlessly.
    }
  }
  // A second Stop (or the job's result) closed the run while the farm answered.
  if (db.prepare('SELECT status FROM step_run WHERE id = ?').get(run.id)?.status !== 'active') return null
  const stored = parseJobView(db.prepare('SELECT job_view FROM step_run WHERE id = ?').get(run.id)?.job_view)
  const finalView = settleJobView(farmView ?? stored)
  if (!farmView && stored) commandsDone = stored.commands.filter((c) => c.status === 'done' && c.exit_code === 0).length
  clearTimeout(timers[run.id])
  delete timers[run.id]
  dispatching.delete(id)
  db.prepare(
    "UPDATE step_run SET status = 'cancelled', output = ?, job_view = COALESCE(?, job_view), ended_at = datetime('now') WHERE id = ?",
  ).run(`STOPPED: the run was stopped with ${commandsDone} command(s) done`, finalView && JSON.stringify(finalView), run.id)
  db.prepare(`UPDATE work_item SET ${PAUSE_SET}, updated_at = datetime('now') WHERE id = ?`).run(id)
  addEvent(id, {
    who: 'Horizon',
    text: `the run was stopped with ${commandsDone} command(s) done — item paused; resume to continue from the first unfinished command`,
    color: '#9C333E',
    initials: 'HZ',
  })
  notifyChange()
  emitStepEnded(id)
  return { ok: true, paused: true, commandsDone }
}

// Human resumes a stopped or paused job: re-dispatches Execute from the first
// unfinished command (the runner skips passed ones via its state file). A
// plan edited since approval answers plan_changed and asks for re-approval;
// an already-running job answers already_running; nothing to resume answers
// nothing_to_resume. The route maps each to 409.
// HO-842: also already_running while Re-check and run is checking the host,
// so the two never dispatch twice. Re-check and run passes `event: false`
// and writes its own Activity entry instead.
export function resumeJob(id, { event = true } = {}) {
  const item = getItem(id)
  if (!item) return { error: 'not_found' }
  if (rechecking.has(id) || activeJobRun(id)) return { error: 'already_running' }
  if (item.cursor !== EXECUTE_STEP_INDEX) return { error: 'nothing_to_resume' }
  const check = approvedPlanCheck(id)
  if (check.error) return { error: 'plan_changed' }
  db.prepare("UPDATE work_item SET paused = 0, updated_at = datetime('now') WHERE id = ?").run(id)
  if (event) addEvent(id, { who: 'Horizon', text: 'the run was resumed from the first unfinished command', color: '#5E4380', initials: 'HZ' })
  notifyChange()
  kick(id)
  const run = activeJobRun(id)
  return { ok: true, runId: run?.id ?? null }
}

// HO-842: items whose Re-check and run is checking the host. Taken before
// the first await, so a second click (or a plain Resume) in that window is
// already_running. In memory only: a restart drops the request too, and
// activeJobRun still guards the database.
const rechecking = new Set()

// HO-842: the unmet list Re-check and run answers and logs — each entry's
// kind and name only, capped, so no reason text, value or file content farmd
// sent can pass through. With no `unmet` list, the failed names stand in.
const RECHECK_UNMET_MAX = 50
const RECHECK_TEXT_MAX = 200
export function cleanUnmet(unmet, failed = []) {
  const text = (v) => String(v ?? '').slice(0, RECHECK_TEXT_MAX)
  const entries = Array.isArray(unmet) && unmet.length ? unmet : (Array.isArray(failed) ? failed : []).map((name) => ({ kind: 'check', name }))
  return entries
    .filter((u) => u && typeof u === 'object')
    .slice(0, RECHECK_UNMET_MAX)
    .map((u) => ({ kind: text(u.kind) || 'check', name: text(u.name) }))
}

// HO-842: Re-check and run, after the dispatch re-check refused for a host
// that has since been fixed. Checks, in order: a Task, no run queued or in
// flight, at Execute, the plan still the approved one, then the host (farmd
// /preflight, the same question HO-838 asks at dispatch). Only on a pass does
// it call resumeJob, which dispatches the stored approved_plan_hash on the
// stored approved_runner through refuseUnapprovedRun, re-check included.
// Resume skips commands that already passed under that hash. No send-back,
// no PIN — the route requires a browser session. Returns { ok, runId } or
// { error, unmet? }. Every call writes exactly one Activity entry naming
// `login`; the unmet list it logs has names only.
export async function recheckAndRun(id, { actor, login }) {
  const item = getItem(id)
  if (!item) return { error: 'not_found' }
  let result = { error: 'failed' }
  let locked = false
  try {
    // Only a Task's lifecycle has Execute (domain/steps.json), so only a Task is re-run.
    if (!stepsFor(itemKindOf(item)).some((step) => step.index === EXECUTE_STEP_INDEX)) result = { error: 'not_task' }
    else if (rechecking.has(id) || dispatching.has(id) || activeJobRun(id)) result = { error: 'already_running' }
    else {
      rechecking.add(id)
      locked = true
      if (item.cursor !== EXECUTE_STEP_INDEX || isAbandoned(item)) result = { error: 'nothing_to_resume' }
      else if (approvedPlanCheck(id).error) result = { error: 'plan_changed' }
      else {
        const check = await prereqRecheck(id)
        if (check.ok) {
          rechecking.delete(id)
          locked = false
          result = resumeJob(id, { event: false })
        } else if (check.unavailable) result = { error: 'recheck_unavailable' }
        else result = { error: 'prerequisites_unmet', unmet: cleanUnmet(check.unmet, check.failed) }
      }
    }
  } finally {
    if (locked) rechecking.delete(id)
    addEvent(id, { who: actor, text: recheckRunText(login, result), color: '#5E4380', initials: 'YOU' })
    notifyChange()
  }
  return result
}

// The one Activity line of a Re-check and run click. A pass says the run
// started, not that it ran: the dispatch re-check can still refuse, and logs
// its own refusal.
function recheckRunText(login, result) {
  const by = `Re-check and run by ${String(login ?? '').slice(0, 200)}`
  if (result.ok) return `${by}: re-check passed — ${result.runId != null ? `run ${result.runId}` : 'the run'} started`
  const unmet = result.unmet?.length ? ` — unmet: ${result.unmet.map((u) => `${u.kind} ${u.name}`).join(', ')}` : ''
  return `${by}: refused — ${result.error}${unmet}`
}

// HZ-346: an implement run that stopped on a rule with no code changes. Not
// a failure: the item is not paused, no attempt is used and nothing is
// auto-retried. The block, its step_run row and the owner's one ping are
// written in one transaction; inFlightRunnable then holds dispatch until
// store.js releases the block. A repeat report for the run finds it closed.
export function blockFarmRun(runId, { rule, needs, step_key: stepKey = null }) {
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  if (!run || run.status !== 'active') return { ok: true, stale: true }
  if (resultNamesAnotherStep(run, stepKey)) return { ok: true, stale: true }
  const id = run.item_id
  const item = getItem(id)

  // The stale guard comes first, so a late report from a superseded run is
  // stale rather than failed below.
  if (!item || item.cursor !== run.step_index || !inFlightRunnable(item)) {
    clearTimeout(timers[runId])
    delete timers[runId]
    dispatching.delete(id)
    closeActiveRuns(id, 'superseded')
    return { ok: true, stale: true }
  }
  if (run.step_index !== IMPLEMENT_STEP_INDEX) return failFarmRun(runId, 'blocked report from a non-implement step')

  clearTimeout(timers[runId])
  delete timers[runId]
  dispatching.delete(id)

  const block = { rule: String(rule), needs: String(needs) }
  db.transaction(() => {
    db.prepare(
      "UPDATE step_run SET status = 'cancelled', rule_blocked = 1, output = ?, ended_at = datetime('now') WHERE id = ?",
    ).run(`BLOCKED: stopped by a rule: “${block.rule}” — needs: ${block.needs}`.slice(0, FAILED_OUTPUT_MAX_CHARS), runId)
    // blockedAt in SQLite's own format: store.js compares it as text with
    // work_item_dependency.created_at.
    db.prepare(
      `UPDATE work_item SET rule_block_json = json_object('rule', ?, 'needs', ?, 'runId', ?, 'blockedAt', datetime('now')),
              updated_at = datetime('now') WHERE id = ?`,
    ).run(block.rule, block.needs, runId, id)
    enqueueRuleBlockPing(item, block)
  })()
  addEvent(id, {
    who: 'Horizon',
    text: `stopped by a rule: “${block.rule.slice(0, 300)}” — needs: ${block.needs.slice(0, 600)} — ${ruleBlockActionsText()}`,
    color: '#9C333E',
    initials: 'HZ',
  })
  notifyChange()
  emitStepEnded(id)
  return { ok: true }
}

// HZ-333: a deploy queue item's step 14 fails outside any farm run (its
// batch's deploy failed, or it could not join). Recorded as a failed step
// run so it pauses exactly like one, untagged so it is never auto-retried.
export function failQueuedDeploy(id, message) {
  deployQueue.endDeployEntry(id, 'failed')
  const item = getItem(id)
  if (!item || item.cursor !== DEPLOY_STEP_INDEX) return
  const attempt = db
    .prepare('SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL')
    .get(id, DEPLOY_STEP_INDEX).n
  const runId = db
    .prepare('INSERT INTO step_run (item_id, step_index, attempt, agent) VALUES (?, ?, ?, ?)')
    .run(id, DEPLOY_STEP_INDEX, attempt, STEPS[DEPLOY_STEP_INDEX].agent).lastInsertRowid
  failFarmRun(runId, message)
}

deployQueue.setDeployQueueHooks({ kick, fail: failQueuedDeploy })

// A run only completes if its own step_run row is still active — cancel/
// reject/restart flip that row's status, which safely no-ops the in-flight run
// even if it was mid-await (e.g. creating a PR) when the human acted.
function runStillActive(runId) {
  return db.prepare('SELECT status FROM step_run WHERE id = ?').get(runId)?.status === 'active'
}

async function runMockStep(id, stepIndex, runId) {
  // The dispatch timer already fired to get us here — nothing left to watch.
  // dispatching (the busy mutex) stays held until this run fully exits, so a
  // concurrent kick() can't start a duplicate run across the awaits below.
  delete timers[runId]
  const item = getItem(id)
  // Re-validate: the world may have changed while the "agent" was working.
  if (!inFlightRunnable(item) || item.cursor !== stepIndex || !runStillActive(runId)) {
    dispatching.delete(id)
    closeActiveRuns(id, 'superseded')
    return
  }

  const step = STEPS[stepIndex]
  const agent = AGENTS[step.agent]
  // HO-851: a design sub-step run has its own mock, never its anchor's.
  // HZ-976: so has every other sub-step run — a golden-cases one writes a set.
  const run = db.prepare('SELECT * FROM step_run WHERE id = ?').get(runId)
  const designRun = run?.substep_id != null && designSubstepOf(item, stepIndex)?.id === run.substep_id
  const goldenRun = run?.substep_id != null && goldenSubstep(item)?.id === run.substep_id
  const behavior = designRun
    ? mockDesignRound
    : goldenRun
      ? mockGoldenRound
      : run?.substep_id != null
        ? mockSubstepRound
        : MOCK_STEP_BEHAVIOR[step.label] || (() => ({ summary: `completed ${step.label.toLowerCase()}` }))
  let { summary, patch, verdict, failure, artifact_md: artifactMd, plan_draft: planDraft, plan_review: planReview, preflight, rehearsal, ui_change: uiChange, ui_reason: uiReason } = await behavior(item)
  // HZ-304: a mock step that refused to run (an unready repo) fails the run
  // the way the farm path does — paused for a human, never auto-retried.
  if (failure) {
    if (runStillActive(runId)) return failFarmRun(runId, failure)
    dispatching.delete(id)
    return
  }

  // Deliver any queued human feedback to this "agent" — the mock acknowledges
  // it in its output; a real agent gets it injected into its session.
  const pendingFeedback = db
    .prepare('SELECT id, message FROM feedback WHERE item_id = ? AND delivered_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(id)
  if (pendingFeedback) {
    db.prepare(
      "UPDATE feedback SET delivered_at = datetime('now'), delivered_run_id = ? WHERE item_id = ? AND delivered_at IS NULL",
    ).run(runId, id)
    summary = `addressed your feedback (“${pendingFeedback.message.slice(0, 80)}”) — ${summary}`
  }

  // Re-check after any await (e.g. PR creation): a pause/reject may have landed.
  const after = getItem(id)
  if (!inFlightRunnable(after) || after.cursor !== stepIndex || !runStillActive(runId)) {
    dispatching.delete(id)
    if (runStillActive(runId)) closeActiveRuns(id, 'superseded')
    return
  }

  if (patch) patch = applyCriteriaLock(id, after, stepIndex, patch)
  if (patch) writeWorkItemPatch(id, after, patch)

  // HZ-448: the mock Draft's draft is saved the way the farm path saves one.
  if (stepIndex === PLAN_DRAFT_STEP_INDEX && planDraft) {
    const drafted = ingestDraft(after, runId, planDraft, agent.label)
    if (drafted.error) return failFarmRun(runId, `invalid plan draft: ${drafted.errors[0].message}`, REASON.INVALID_PLAN_DRAFT)
    artifactMd = renderPlanDraftMd(planDraft)
  }
  // HZ-463: the mock review's findings are decided the way the farm path's are.
  if (isPlanReviewStep(stepIndex)) artifactMd = [artifactMd, reviewStep(after, stepIndex, planReview).md].filter(Boolean).join('\n\n')

  if (stepIndex === REVIEW_STEP_INDEX) {
    // finalizeReviewStep releases the busy mutex itself before it calls kick().
    finalizeReviewStep(id, runId, summary, mockReviewArtifactMd(verdict), verdict, patch, true, null)
    return
  }

  // HO-843: an owner patch's Run plan is checked exactly as the farm path's,
  // while the run is still active, so a changed artifact fails it.
  if (stepIndex === RUN_PLAN_STEP_INDEX && settleCommandPatch(id, artifactMd).error) {
    return failFarmRun(runId, 'the patched plan came back changed — it was not approved')
  }

  // A mock implement is never a scoped fix: its review must be full.
  if (stepIndex === IMPLEMENT_STEP_INDEX) settleFixPass(id, { scope_json: null }, null)
  // HZ-429: the same verdict record the farm path writes. HO-841: a mock run
  // has no Execute job record, so it stores no cause and never
  // `done_proof_incomplete`.
  const verify = stepIndex === VERIFY_REPORT_STEP_INDEX ? normalizeVerifyVerdict(verdict, summary, { executeFailed: null }) : null
  db.prepare(
    "UPDATE step_run SET status = 'done', output = ?, verdict = ?, verdict_summary = ?, verify_outcome = ?, execute_cause = ?, ended_at = datetime('now') WHERE id = ?",
  ).run(summary, verify?.verdict ?? null, verify?.summary ?? null, verify?.outcome ?? null, verify?.executeCause ?? null, runId)
  if (artifactMd) db.prepare('UPDATE step_run SET artifact = ? WHERE id = ?').run(artifactMd, runId)
  // HO-837: stored exactly as the farm path stores one.
  if (stepIndex === PREFLIGHT_STEP_INDEX) {
    const checked = sanitizePreflight(preflight)
    db.prepare('UPDATE step_run SET preflight_json = ?, rehearsal_json = ? WHERE id = ?').run(
      JSON.stringify(checked),
      checked.passed ? JSON.stringify(sanitizeRehearsal(rehearsal)) : null,
      runId,
    )
  }
  // HZ-1045: the same `ui` flag the farm path sets, before the step completes.
  applyAgentUiChange(after, run, { ui_change: uiChange, ui_reason: uiReason }, agent.label)
  // HO-851: the same design decision the farm path makes. HZ-976: and the
  // same opening sub-step entry.
  if (!completeDesignSubstep(id, run, artifactMd) && !completeOpeningSubstep(id, run)) writeStepCompletion(id, nextCursor(after), { substep_cursor: null })
  addEvent(id, {
    who: agent.label,
    text: `completed “${step.label}” — ${summary}`,
    color: agent.color,
    initials: agent.initials,
    detail: verify?.summary ?? null,
    verdict: verify?.verdict ?? null,
  })
  const attempt = db.prepare('SELECT attempt FROM step_run WHERE id = ?').get(runId)?.attempt || 1
  postStepComment(getItem(id), stepIndex, attempt, summary, patch, true)
  notifyChange()
  dispatching.delete(id)
  startPatchedCommandChecks(id)
  kick(id) // next step, until a gate/closure
}

function closeActiveRuns(id, status) {
  db.prepare("UPDATE step_run SET status = ?, ended_at = datetime('now') WHERE item_id = ? AND status = 'active'").run(
    status,
    id,
  )
}

// Called by the store when a human halts work mid-step. The farm is told to
// kill the run's session too — a superseded attempt must not keep burning
// tokens or race its replacement on the shared horizon/<item-id> branch.
export function cancel(id, status = 'cancelled') {
  stopActiveRuns(id, status)
}

// cancel()'s body. Resolves true once the farm has acknowledged every kill
// (or there was nothing to kill), false if any kill request failed. cancel()
// ignores it; forwardRejectedReview awaits it (HZ-185) before it reads the PR
// head, so a session that was still running cannot push after that check.
function stopActiveRuns(id, status) {
  const activeRuns = takeActiveRuns(id, status)
  if (!FARM_URL) return Promise.resolve(true)
  // HZ-194: a pause still checkpointing is one more push in flight; HZ-185's
  // forward must not read the PR head before it lands either.
  const saving = pausing.get(id) || Promise.resolve()
  return Promise.all([
    saving.then(() => true),
    ...activeRuns.map((run) => farmFetch('/steps/cancel', { run_id: run.id }).then(() => true, () => false)),
  ]).then((acks) => acks.every(Boolean))
}

// Clears the watchdogs of the item's active runs, closes them with `status`
// and returns them — the synchronous half every stop shares.
function takeActiveRuns(id, status) {
  const activeRuns = db.prepare("SELECT id FROM step_run WHERE item_id = ? AND status = 'active'").all(id)
  for (const run of activeRuns) {
    clearTimeout(timers[run.id])
    delete timers[run.id]
  }
  dispatching.delete(id)
  closeActiveRuns(id, status)
  return activeRuns
}

// HZ-194: what each pause outcome farmd reports reads as in the activity log.
// Anything else — no `checkpoint` key (an older farmd), an unknown outcome —
// reads as not saved: claiming a save nobody confirmed would be worse.
function pauseCheckpointText(id, checkpoint) {
  const detail = typeof checkpoint?.detail === 'string' && checkpoint.detail ? `: ${checkpoint.detail}` : ''
  switch (checkpoint?.outcome) {
    case 'saved':
      return `paused — saved work in progress as a WIP checkpoint on horizon/${id.toLowerCase()}`
    case 'nothing':
      return 'paused — no changes since the last commit, nothing to save'
    case 'not_running':
      return null // queued: no agent ever ran, so a pause is exactly what it was before
    case 'failed':
    case 'timed_out':
    case 'skipped':
      return `paused — progress could not be saved${detail}`
    default:
      return 'paused — progress could not be saved: the farm did not say whether the work was saved'
  }
}

// Called by the store when a human pauses an item (HZ-194). Unlike cancel(),
// a running implement attempt is first asked to checkpoint its work, so a
// pause never discards it. The runs close at once — the pause is never held
// up — and the farm call runs in the background, bounded by
// PAUSE_CHECKPOINT_TIMEOUT_S on the farm and a little more here.
export function pause(id) {
  const activeRuns = takeActiveRuns(id, 'cancelled')
  if (!FARM_URL || activeRuns.length === 0) return
  const body = (run) => ({ run_id: run.id, reason: 'pause', checkpoint_timeout_s: PAUSE_CHECKPOINT_TIMEOUT_S })
  const timeoutMs = (PAUSE_CHECKPOINT_TIMEOUT_S + 15) * 1000
  const settled = Promise.all(
    activeRuns.map((run) =>
      farmFetch('/steps/cancel', body(run), { timeoutMs }).then(
        (res) => pauseCheckpointText(id, res?.checkpoint),
        () => 'paused — progress could not be saved: the farm did not answer',
      ),
    ),
  )
    .then((lines) => {
      for (const text of lines) {
        if (text) addEvent(id, { who: 'Horizon', text, color: '#5E4380', initials: 'HZ' })
      }
      if (lines.some(Boolean)) notifyChange()
    })
    .catch(() => {}) // never reject: kick() and stopActiveRuns() chain on this
    .finally(() => {
      if (pausing.get(id) === settled) pausing.delete(id)
    })
  pausing.set(id, settled)
}

// Test seam: the promise a pause of `id` is still settling, or undefined.
export function pendingPause(id) {
  return pausing.get(id)
}

// ---- HZ-321: agent steps a self-deploy stops ----

// The farm call's own bound, inside deploy-drain.mjs's 60s bound on the whole
// interrupt request: the checkpoint wait is capped so farmd's answer (wait +
// 15s slack) always lands first, whatever HZ_PAUSE_CHECKPOINT_TIMEOUT_S says.
export const DEPLOY_CHECKPOINT_TIMEOUT_S = Math.min(PAUSE_CHECKPOINT_TIMEOUT_S, 40)

const DEPLOY_STOP_OUTPUT = 'stopped for a Horizon deploy — redispatched after it at the same attempt'

function deployStopText(id, checkpoint) {
  const detail = typeof checkpoint?.detail === 'string' && checkpoint.detail ? `: ${checkpoint.detail}` : ''
  const tail = 'restarts after the deploy at the same attempt'
  switch (checkpoint?.outcome) {
    case 'saved':
      return `stopped for a Horizon deploy — saved a WIP checkpoint on horizon/${id.toLowerCase()}; ${tail}`
    case 'nothing':
    case 'not_running':
      return `stopped for a Horizon deploy — nothing to save; ${tail}`
    case 'failed':
    case 'timed_out':
    case 'skipped':
      return `stopped for a Horizon deploy — progress could not be saved${detail}; ${tail}`
    default:
      return `stopped for a Horizon deploy — the farm did not say whether the work was saved; ${tail}`
  }
}

// Called by the deploy-drain interrupt route (app.js) for the steps still
// running when the drain's step wait ran out. Each run still active is closed
// first — `cancelled`, deploy_interrupted = 1 — so a late result or /fail from
// its dying agent is ignored as stale and costs no attempt; its feedback is
// handed back undelivered (HZ-184); then farmd checkpoints and stops it
// (reason "deploy": a WIP commit pushed to the item's own branch, never
// forced). Nothing is redispatched here: kick() holds dispatch until the drain
// ends. Never throws. Returns one entry per run id asked about.
export async function interruptStepsForDeploy(runIds) {
  const timeoutMs = (DEPLOY_CHECKPOINT_TIMEOUT_S + 15) * 1000
  return Promise.all(
    runIds.map(async (runId) => {
      const run = db.prepare('SELECT id, item_id, step_index, status FROM step_run WHERE id = ?').get(runId)
      if (!run) return { runId, itemId: null, step: null, interrupted: false }
      const entry = { runId, itemId: run.item_id, step: stepSlug(run.step_index) }
      // HZ-378: a deploy never stops a job. Jobs are not listed for the drain
      // (store.listRunningAgentSteps leaves them out), and a direct call with
      // a job's run id still refuses it here — the job outlives the deploy
      // and reports after it.
      if (STEPS[run.step_index]?.runsIn === 'job') return { ...entry, interrupted: false }
      const moved = db
        .prepare(
          "UPDATE step_run SET status = 'cancelled', deploy_interrupted = 1, output = ?, ended_at = datetime('now') WHERE id = ? AND status = 'active'",
        )
        .run(DEPLOY_STOP_OUTPUT, runId).changes
      if (moved === 0) return { ...entry, interrupted: false }
      clearTimeout(timers[runId])
      delete timers[runId]
      dispatching.delete(run.item_id)
      db.prepare('UPDATE feedback SET delivered_at = NULL, delivered_run_id = NULL WHERE delivered_run_id = ?').run(runId)
      let checkpoint = { outcome: 'not_running', detail: 'no farm' }
      if (FARM_URL) {
        checkpoint = await farmFetch(
          '/steps/cancel',
          { run_id: runId, reason: 'deploy', checkpoint_timeout_s: DEPLOY_CHECKPOINT_TIMEOUT_S },
          { timeoutMs },
        ).then(
          (res) => (res?.checkpoint && typeof res.checkpoint.outcome === 'string' ? res.checkpoint : { outcome: 'failed', detail: 'the farm did not say' }),
          () => ({ outcome: 'failed', detail: 'the farm did not answer' }),
        )
      }
      addEvent(run.item_id, { who: 'Horizon', text: deployStopText(run.item_id, checkpoint), color: '#5E4380', initials: 'HZ' })
      notifyChange()
      return { ...entry, interrupted: true, checkpoint: { outcome: checkpoint.outcome, detail: String(checkpoint.detail ?? '') } }
    }),
  ).catch(() => [])
}

// The drain ended without this process restarting (deploy-horizon.sh's ERR
// trap, or the block's TTL): send out what kick() held, then every other
// runnable item — a deploy-stopped step is among them.
function releaseDeployHeld() {
  const held = [...heldForDeploy]
  heldForDeploy.clear()
  for (const [id, opts] of held) kick(id, opts)
  resumeActiveItems()
}

// ---- durable reconciliation (HZ-100) ----
// timers[] lives only in this process's memory — a run whose watchdog was
// somehow lost (the item-keyed clobbering bug fixed above, a future bug, a
// process crash and a rearm that itself throws for one row) can sit `active`
// forever with nothing watching it. HZ-93's run 640 sat active for 16
// minutes next to an idle, healthy farm; it moved only when a human failed
// it by hand.
//
// This sweep is the DB-backed backstop, independent of any in-memory timer:
// any `active` step_run with no local timer (rearmFarmRuns/dispatchToFarm/
// markFarmRunStarted already cover the rows that DO have one — those are
// left strictly alone, timer or no farm check) is checked against the farm
// directly. The farm's own claim (still queued, or a live session) is proof
// of life; only a run the farm explicitly cannot vouch for is failed —
// through the exact same failFarmRun path (and the same already-tagged
// 'never_picked_up' reason) the queue watchdog above already uses, so
// HZ-76's default-safe auto-retry rule is never widened.
let reconcileInFlight = false

export async function reconcileActiveRuns() {
  if (!FARM_URL || reconcileInFlight) return { checked: 0, failed: 0 }
  reconcileInFlight = true
  try {
    const candidates = db
      .prepare("SELECT id, step_index FROM step_run WHERE status = 'active'")
      .all()
      .filter((run) => !timers[run.id] && STEPS[run.step_index]?.runsIn !== 'job')
    if (candidates.length === 0) return { checked: 0, failed: 0 }

    let alive
    try {
      const data = await farmFetch('/runs/alive', { run_ids: candidates.map((r) => String(r.id)) })
      alive = data.alive || {}
    } catch {
      // An unreachable farm is not evidence of death — leave every candidate
      // alone; the next sweep tries again.
      return { checked: candidates.length, failed: 0 }
    }

    let failed = 0
    for (const { id: runId } of candidates) {
      // Proof of life from the farm, or a timer that got armed while this
      // sweep was awaiting the farm call — either way, leave it alone.
      if (alive[String(runId)] || timers[runId]) continue
      failFarmRun(
        runId,
        'step_run left active with no local timer, no farm claim, and no live agent session',
        REASON.NEVER_PICKED_UP,
      )
      failed++
    }
    return { checked: candidates.length, failed }
  } finally {
    reconcileInFlight = false
  }
}

// HZ-535: at load, not in init(), so every store read of an item in a
// project with definitions sees its overlay as soon as the app is built.
registerProjectOverlayLoader(projectPersonaOverlay)
// HZ-538: likewise, so a sync that inserts an item snapshots its sub-steps.
registerSubstepsSnapshotter(snapshotSubsteps)
// HZ-1045: and so a sync that sees the `ui` label change applies it.
registerUiChangeHandler(applyUiChange)

export async function init(log) {
  registerAgentRunner({ kick, cancel, pause, waitReason })
  onDrainEnd(releaseDeployHeld)
  // store.js reads this to attach {state, reason} onto activeRun in
  // listItems() — a plain object lookup, never a network call, so
  // snapshot()/listItems() stay synchronous (HZ-54).
  registerRunStateProvider(() => farm.runStates || {})
  // HZ-481: the card's deploy line reads the drain block and its steps.
  registerDeployDrainProvider({ block: deployBlock, survives: survivesRestart })
  // Default the active project to the first one if never chosen. HZ-654:
  // never `Unlinked items`, so a demo box keeps no active project, as before.
  if (!getSetting('active_project_id')) {
    const first = db.prepare('SELECT id FROM project WHERE id IS NOT ? ORDER BY id LIMIT 1').get(unlinkedProjectId(db))
    if (first) setSetting('active_project_id', String(first.id))
  }
  // HZ-449: a server step's run is in this process's memory only — one a
  // restart left active is closed here, before the farm re-arm below would
  // take it for a farm run and hold its item. Resume runs the step again.
  closeOrphanedServerRuns()
  // HZ-1075: a pre-merge run from before this boot has lost its owner, so it
  // ends now and says so on the item, rather than an hour on by its lease.
  interruptOrphanedPremerge()
  // HZ-216: end gate actions whose lease ran out — one a restart orphaned
  // becomes `interrupted` and its gate re-opens — now and every minute.
  sweepGateActions()
  setInterval(() => sweepGateActions(), GATE_ACTION_SWEEP_MS).unref()
  if (FARM_URL) {
    // Ask the farm about every currently-active row BEFORE rearmFarmRuns()
    // below gives each one a local timer. rearmFarmRuns() arms one
    // unconditionally for every active row — even one the farm never picked
    // up gets a generous fallback timer, HZ-57's deliberate pre-migration
    // safety valve — so once it has run, reconcileActiveRuns()'s own
    // `!timers[run.id]` filter finds nothing and a boot-time call after it
    // is theatre: dead for exactly the row shape (agent_started_at unset,
    // i.e. never confirmed started) this sweep exists to catch. Awaiting it
    // here first lets a genuinely abandoned row fail fast via never_picked_up
    // instead of sitting under rearm's fallback until that timer expires.
    const swept = await reconcileActiveRuns()
    if (swept.failed > 0) log.info(`Reconcile sweep failed ${swept.failed} stranded run(s) at boot`)
    // Farm runs SURVIVE a server restart — the agents live in tmux, not in
    // this process. Re-arm their watchdogs instead of superseding them.
    // Skips any row the sweep above already re-dispatched (that retry's own
    // kick() already armed its own, correctly-scoped timer) — otherwise this
    // would clobber it with an execution-budget timer instead of the shorter
    // queue watchdog a freshly-dispatched run actually needs.
    const rearmed = rearmFarmRuns()
    if (rearmed > 0) log.info(`Re-armed watchdogs for ${rearmed} in-flight farm run(s)`)
    // HZ-422: items waiting for a usage limit to reset get their timers back.
    const waiting = rearmUsageWaits()
    if (waiting > 0) log.info(`Re-armed usage-limit waits for ${waiting} item(s)`)
    setInterval(pollRunStates, RUN_STATE_POLL_MS).unref()
    // Re-probe a farm we've lost contact with. startRealFarm() pins
    // status:'error' when it can't reach farmd, and runnable() refuses to
    // dispatch anything while that holds — so a transient outage stops ALL
    // work until someone restarts this process, with nothing in the UI saying
    // why. That is not hypothetical: a deploy restarts the farm, the server
    // reaches for it mid-restart, gets 'fetch failed', and latches.
    // ensureFarm() already returns immediately when the farm is healthy, so
    // this only does work while something is actually wrong.
    setInterval(() => ensureFarm(log), FARM_RECOVERY_POLL_MS).unref()
    // HZ-1103: hubs for repos added to a project while farmd runs.
    setInterval(() => syncFarmHubs(log), HUB_SYNC_MS).unref()
    // The interval that catches a timer lost later, while the process keeps
    // running — the boot-time case is now handled by the awaited call above.
    setInterval(reconcileActiveRuns, RECONCILE_SWEEP_MS).unref()
  } else {
    // Mock runs die with this process: close them; resume will re-kick.
    closeAllOrphanedRuns()
  }
  // HZ-710: requeue any row still flagged rejected, then drop the flag.
  const recovered = recoverLegacyRejected()
  if (recovered > 0) log.info(`Requeued ${recovered} rejected item(s) for rework`)
  dropLegacyRejectedColumn()
  if (FARM_URL) {
    // HZ-333: the deploy queue resumes from the database — mid-window,
    // mid-publish or mid-deploy — then ticks on.
    deployQueue.resumeOnBoot().catch((err) => log.warn(`deploy queue: ${err.message}`))
    setInterval(() => deployQueue.tick().catch((err) => log.warn(`deploy queue: ${err.message}`)), deployQueue.TICK_MS).unref()
    // Real farm: don't resume items until the farm reports ready.
    ensureFarm(log)
  } else {
    const resumed = resumeActiveItems()
    if (resumed > 0) log.info(`Orchestrator resumed ${resumed} item(s) mid-agent-step`)
  }
  // HO-845: a restart leaves no per-command check stage open.
  const checks = resumeCommandChecks()
  if (checks.failed > 0) log.info(`Failed ${checks.failed} per-command check stage(s) that ran past their timeout`)
}

// Exported for tests: server-restart re-arming is the other half of HZ-57's
// fix (dispatch-time bookkeeping is easy to get right once; surviving a
// redeploy without resetting or dropping the ceiling is the part that's easy
// to get subtly wrong — see the two cases commented inline below).
export function rearmFarmRuns() {
  const active = db
    .prepare(
      "SELECT id, item_id, step_index, agent_started_at, started_at, checks_ms, checks_started_at FROM step_run WHERE status = 'active'",
    )
    .all()
    // A row that already has a timer was just (re-)dispatched by something
    // else already running in this process — most notably, init()'s reconcile
    // sweep retrying a row it just failed. That dispatch already armed its
    // own correctly-scoped timer; overwriting it here with an execution-budget
    // timer would both leak the original setTimeout and give a freshly-queued
    // run the wrong watchdog.
    .filter((run) => !timers[run.id])
  for (const run of active) {
    // agent_started_at set: the execution clock was already running — arm
    // the REMAINING budget, not a fresh grant. A server restart (redeploy
    // restarts horizon-server directly) must not reset a long implement
    // step's ceiling back to full duration every time it happens (HZ-57).
    //
    // agent_started_at NULL: still queued; the farm never confirmed a launch
    // (POST .../started). Arm what is left of the QUEUE budget, counted from
    // dispatch, with the queue watchdog, which re-arms a step still waiting
    // in a moving queue (HZ-1079) and fails a stuck one. Arming the execution
    // budget from dispatch instead (the HZ-57 fallback for rows active
    // before agent_started_at existed) failed every step queued longer than
    // it as "step timed out" the moment a deploy restarted the server: 20
    // queued items on 19 Dec.
    //
    // HZ-458: time spent in the farm's checks (checks_ms) is not counted, and
    // a run restarted mid-check stays paused: only the backstop is armed.
    const budget = executionBudgetFor(run.step_index)
    if (budget != null && !run.agent_started_at) {
      armQueueWatchdog(run.id, queueRearmAt(run))
    } else if (budget != null) {
      armStepTimer(run.id, run.checks_started_at ? remainingChecksPauseMs(run.checks_started_at) : remainingExecutionMs(run, budget))
    }
    // Re-key removed the free busy-mutex side effect timers[item_id] used to
    // give kick() — without this, a restart would leave every one of these
    // items looking idle and resumeActiveItems()/a human resume could
    // dispatch a second run right on top of the one just re-armed above.
    dispatching.add(run.item_id)
  }
  return active.length
}

// Closes every active run at a server step (isServerStep). Exported for tests.
export function closeOrphanedServerRuns() {
  const indexes = STEPS.map((_, i) => i).filter(isServerStep)
  if (indexes.length === 0) return 0
  return db
    .prepare(
      `UPDATE step_run SET status = 'cancelled', output = COALESCE(output, 'stopped by a server restart'), ended_at = datetime('now')
       WHERE status = 'active' AND step_index IN (${indexes.map(() => '?').join(', ')})`,
    )
    .run(...indexes).changes
}

function closeAllOrphanedRuns() {
  db.prepare("UPDATE step_run SET status = 'superseded', ended_at = datetime('now') WHERE status = 'active'").run()
}
