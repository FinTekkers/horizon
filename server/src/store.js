// Domain operations over SQLite. Every mutation notifies subscribers so the
// HTTP layer can push fresh state to SSE clients.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { db, hasRejectedColumn } from './db.js'
import { GATE_ACTION_MARGIN_MS, PREMERGE_SKIP_MAX_AGE_MS } from './config.js'
import {
  STEPS,
  isClosed,
  isAbandoned,
  isBlockedByAbandoned,
  isImplementBlocked,
  holdingBlockers,
  askStartHold,
  curStep,
  IMPLEMENT_STEP_INDEX,
  REVIEW_STEP_INDEX,
  ACCEPT_GATE_INDEX,
  DEPLOY_STEP_INDEX,
  agentStepIndexes,
  isItemKind,
  itemKindOf,
  phasesFor,
  stepsFor,
  firstStepIndex,
  endIndex,
  isHumanOnlyGate,
  isServerStep,
  RUN_PLAN_STEP_INDEX,
  APPROVE_RUN_GATE_INDEX,
  PREFLIGHT_STEP_INDEX,
  APPROVE_FILE_GATE_INDEX,
  EXECUTE_STEP_INDEX,
  gateStepIndexes,
  laneOf,
  laneSkips,
  kindStepIndex,
  stepKeyAt,
  defaultReworkTarget,
  PLAN_DRAFT_STEP_INDEX,
} from '../../domain/js/lifecycle.js'
import { currentSubstep, substepReworkTargets, substepsOf } from '../../domain/js/substeps.js'
import { DESIGN_OUTPUT, currentDesignSubstep, designSubstepOf, encodePending, latestRound, listRounds, readPending } from './designRounds.js'
import { parseDesignLine } from '../../domain/js/designCanvas.js'
import { safeCanvasUrl } from '../../domain/js/designRounds.js'
import { isPriority } from '../../domain/js/priorities.js'
import { DEFAULT_PROVIDER, PROVIDERS, choiceLabel, choiceValues, modelLabel, parseChoice, providerNames } from '../../domain/js/providers.js'
import { REASON } from '../../domain/js/reasons.js'
import { effectiveRunner, extractRunPlan, literalSecrets, replaceRunPlan, runPlanFrameText, unprovenLines } from '../../domain/js/runPlan.js'
import { isHumanProof } from './humanProof.js'
import { PERSONAS, isPersona, personaDisplay, personaLabel, personasFromRow } from './personas.js'
import { priorityFromLabels } from './priorityLabels.js'
import { kindFromLabels, laneFromLabels } from './kindLabels.js'
import { AUTOPILOT_OFF_LABEL, autopilotOffEventText, autopilotOffFromLabels } from './autopilotOffLabel.js'
import { UI_LABEL, uiFromLabels } from './uiLabel.js'
import { getActiveProjectId, setSetting } from './settings.js'
import { ensureUnlinkedProject, hasNoProject, unlinkedProjectId } from './membership.js'
import { RUN_USER_RE, TOKEN_REF_RE, isolationFields, isolationRefusal, tenantRunUser, tenantTokenRef } from './projectIsolation.js'
import { parseRuleBlock } from './ruleBlock.js'
import { chainHead, entryKey, entryLabel, fallbackNoteText, usageWaitText } from './usageLimits.js'
import { readVerifyOutcome } from './verifyOutcome.js'
import { checkAccept, exceptionKind, insertExceptions, listExceptions, offerFor as exceptionOffer } from './gateExceptions.js'
import { msOf, sqlTime } from './sqlTime.js'
import { applyDeletes, planDeletes, references } from './accountPurge.js'
import { askHolderIds, openAsks, parentClosedAsks, startCheckAsks } from './asks.js'
import { findTargetByRepo } from './deployTargets.js'
import { designPageShots, visualPageFields } from './visualPages.js'
import {
  FIRST_GATE_INDEXES,
  WAIVER_PREFIX,
  approveGoldenCases,
  approvedGoldenCases,
  checkGoldenApproval,
  clearGoldenCases,
  goldenCasesEnforced,
  goldenCasesFields,
  goldenCasesStranded,
  goldenSubstep,
  GOLDEN_CASES_OUTPUT,
} from './goldenCases.js'
import { approveCanvas, checkDesignApproval, clearDesignSpec, designApprovable, designRequired, designSpecFields, skipDesign } from './designSpec.js'
import { moveItem, moveKeyOf, moveTargets, movesView, planMove } from './moveItem.js'
import { commandCheckGate, commandChecksView, supersedeCommandChecks } from './commandChecks.js'
import { itemCheckLine } from './checkLine.js'
import { DEFAULT_BACKEND, isBackend } from './backends/names.js'
import { isTaskBackedItem } from './trackerRefs.js'
import { codeTitleSoon, codedTitle, uncodedTitle } from './trackerTitles.js'
import { GITHUB_TOKEN_PAGES, repoLinks } from './links.js'
import { IMPORTED_ITEM_ERROR, isImportedItem } from './importedItem.js'
import { mainHoldReleased, mainRedOf, recordMainHoldRelease } from './mainChecks.js'

const listeners = new Set()

export function onChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify() {
  listeners.forEach((fn) => fn())
}

export function notifyChange() {
  notify()
}

// The orchestrator registers itself here at init (avoids a module cycle).
let agentRunner = { kick: () => {}, cancel: () => {}, pause: () => {}, waitReason: () => null }

// A runner without pause() (HZ-194 added it) pauses by cancelling, as before.
// HZ-802: one without waitReason() names no wait of its own.
export function registerAgentRunner(runner) {
  agentRunner = { pause: (id) => runner.cancel(id, 'cancelled'), waitReason: () => null, ...runner }
}

// The orchestrator polls the farm for {state, reason} per active run_id and
// registers a cache lookup here (HZ-54) — a plain synchronous read, never a
// network call, so listItems()/the SSE snapshot never await the farm. Absent
// a real farm (mock mode) or any entry for a run, this defaults to {} below,
// which reads as "running" — today's presentation.
let runStateProvider = () => ({})

export function registerRunStateProvider(provider) {
  runStateProvider = provider
}

// HZ-481: the orchestrator registers the deploy drain's read side here at
// init (deployDrain.js imports this module, so importing it back would be a
// cycle): block(now) is deployDrain.deployBlock, survives(stepIndex) is
// deployDrain.survivesRestart. Until then (mock mode, tests without init())
// there is no drain to show.
let deployDrainProvider = { block: () => null, survives: () => false }

export function registerDeployDrainProvider(provider) {
  deployDrainProvider = { ...deployDrainProvider, ...provider }
}

// HZ-535: the orchestrator registers definitions.js's projectPersonaOverlay
// here when it loads. store.js never imports definitions.js itself, so the
// WhatsApp vote path (waPollVotes.js -> store.js) still cannot reach it
// (wa-poll-no-model.test.mjs). Until then every item reads the global
// personas, exactly as a project with no definitions does.
let projectOverlayLoader = () => null

export function registerProjectOverlayLoader(loader) {
  projectOverlayLoader = loader
}

// HZ-538: substeps.js's snapshotSubsteps, registered by the orchestrator the
// same way and for the same reason (substeps.js reads definitions.js). Until
// then no item gets a snapshot.
let substepsSnapshotter = () => null

export function registerSubstepsSnapshotter(snapshotter) {
  substepsSnapshotter = snapshotter
}

// HZ-1045: uiWork.js's applyUiChange, registered by the orchestrator the same
// way (uiWork.js imports this module). A sync that sees the `ui` label change
// calls it; until it is registered the change is not applied.
let uiChangeHandler = () => null

export function registerUiChangeHandler(handler) {
  uiChangeHandler = handler
}

// ---- HZ-216: long gate actions (pre-merge checks + merge, conflict resolution) ----
//
// One persisted gate_action row per (item, kind) — see db.js. It is both the
// server's 409 lock and what every client is shown (listItems' gateAction and
// HZ-188's conflictRun), so the two cannot disagree, and both survive a reload
// and a restart. app.js's performGateApproval and orchestrator.js's
// resolveConflicts are the only claimers; each finishes its own row in a
// `finally`, and sweepGateActions() ends any row whose lease ran out.

// When this process started. A running row that started earlier has lost its
// owner — whatever it was running can no longer report back here.
export const BOOTED_AT = new Date().toISOString()

const selectGateEpoch = db.prepare(
  `SELECT (SELECT COALESCE(MAX(id), 0) FROM gate_decision WHERE item_id = ?) || ':' ||
          (SELECT COALESCE(MAX(id), 0) FROM step_run WHERE item_id = ?) AS epoch`,
)
const gateEpoch = (itemId) => selectGateEpoch.get(itemId, itemId).epoch

const claimGateActionStmt = db.prepare(
  `INSERT INTO gate_action (item_id, kind, state, run_token, epoch, detail, reason, failing_check, started_at, deadline_at, finished_at, started_by)
   VALUES (@itemId, @kind, 'running', @token, @epoch, @detail, NULL, NULL, @startedAt, @deadlineAt, NULL, @startedBy)
   ON CONFLICT(item_id, kind) DO UPDATE SET
     state = 'running', run_token = excluded.run_token, epoch = excluded.epoch, detail = excluded.detail,
     reason = NULL, failing_check = NULL, started_at = excluded.started_at,
     deadline_at = excluded.deadline_at, finished_at = NULL, started_by = excluded.started_by
   WHERE gate_action.state != 'running'`,
)
const selectGateAction = db.prepare('SELECT * FROM gate_action WHERE item_id = ? AND kind = ?')
const selectItemGateActions = db.prepare('SELECT * FROM gate_action WHERE item_id = ?')

// Takes the item's lock for `kind`. Returns { token } or null when a run of
// that kind is already going (the caller's 409). The lease is the run's own
// timeout plus GATE_ACTION_MARGIN_MS. startedBy (HZ-235) records who started
// it: 'human', or 'main_moved' for autoResolve.js's runs.
export function claimGateAction(itemId, kind, { detail = null, timeoutMs, startedBy = 'human' }) {
  const now = Date.now()
  const token = randomUUID()
  const res = claimGateActionStmt.run({
    itemId,
    kind,
    token,
    epoch: gateEpoch(itemId),
    detail,
    startedAt: new Date(now).toISOString(),
    deadlineAt: new Date(now + timeoutMs + GATE_ACTION_MARGIN_MS).toISOString(),
    startedBy,
  })
  if (res.changes === 0) return null
  notify()
  return { token }
}

// HZ-585: restarts a running action's lease at timeoutMs plus
// GATE_ACTION_MARGIN_MS from now — the pre-merge run's checks clock starts
// when it holds a capacity slot, not at the claim. Only the claiming run's token
// matches. True when the row was updated.
export function renewGateActionLease(itemId, kind, token, timeoutMs) {
  const deadlineAt = new Date(Date.now() + timeoutMs + GATE_ACTION_MARGIN_MS).toISOString()
  const res = db
    .prepare("UPDATE gate_action SET deadline_at = ? WHERE item_id = ? AND kind = ? AND run_token = ? AND state = 'running'")
    .run(deadlineAt, itemId, kind, token)
  if (res.changes > 0) notify()
  return res.changes > 0
}

// What a running action is doing now ("running checks on main + PR #12").
export function setGateActionDetail(itemId, kind, token, detail) {
  const res = db
    .prepare("UPDATE gate_action SET detail = ? WHERE item_id = ? AND kind = ? AND run_token = ? AND state = 'running'")
    .run(detail, itemId, kind, token)
  if (res.changes > 0) notify()
  return res.changes > 0
}

// Records the outcome. Only the claiming run's token matches, so a stale
// owner changes nothing; the real outcome does replace a sweep's timed_out,
// since it is better information.
export function finishGateAction(itemId, kind, token, { state, reason = null, failingCheck = null }) {
  const res = db
    .prepare(
      `UPDATE gate_action SET state = ?, reason = ?, failing_check = ?, finished_at = ?
       WHERE item_id = ? AND kind = ? AND run_token = ?`,
    )
    .run(state, reason, failingCheck, new Date().toISOString(), itemId, kind, token)
  if (res.changes > 0) notify()
  return res.changes > 0
}

export const GATE_ACTION_INTERRUPTED_REASON =
  'Horizon restarted while this ran and it never reported back before its time limit — nothing was merged or changed by it'
// HZ-250: the exact reason a self-deploy writes on the runs it stops.
export const DEPLOY_INTERRUPTED_REASON = 'server restarted for deploy'
export const GATE_ACTION_EXPIRED_REASON = 'no result before its time limit, so Horizon stopped waiting for it'

// HZ-250: the runs a self-deploy waits for before it restarts the server.
export function listRunningGateActions() {
  return db
    .prepare(
      `SELECT item_id, kind, started_at, detail FROM gate_action
       WHERE state = 'running' AND kind IN ('premerge','resolve') ORDER BY started_at, item_id, kind`,
    )
    .all()
    .map((row) => ({ itemId: row.item_id, kind: row.kind, startedAt: row.started_at, detail: row.detail }))
}

// HZ-321: a step label as one log-safe word ("Specialist agent implements"
// -> "specialist-agent-implements") for the deploy drain's DRAIN lines.
export function stepSlug(stepIndex) {
  const label = STEPS[stepIndex]?.label ?? `step-${stepIndex}`
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

// HZ-321: the agent step runs a self-deploy waits for. The deploy step is left
// out: its own run published the release this deploy is installing, and it
// waits for that deploy to go live — draining it would wait on itself.
// HZ-378: job-lane rows are left out too — a deploy never waits for, lists,
// kills or cancels a job; the job outlives the drain and reports after it.
export function listRunningAgentSteps() {
  return db
    .prepare("SELECT id, item_id, step_index, started_at FROM step_run WHERE status = 'active' AND step_index != ? ORDER BY id")
    .all(DEPLOY_STEP_INDEX)
    .filter((row) => STEPS[row.step_index]?.runsIn !== 'job')
    .map((row) => ({ runId: row.id, itemId: row.item_id, stepIndex: row.step_index, step: stepSlug(row.step_index), startedAt: row.started_at }))
}

// HZ-378: the item's active Execute run, if any — the job Stop and Resume
// act on. Reads the active step_run at the Execute index; no other step's
// run is ever a job.
export function activeJobRun(itemId) {
  return (
    db
      .prepare("SELECT id, item_id, step_index, attempt, started_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'active' ORDER BY id DESC LIMIT 1")
      .get(itemId, EXECUTE_STEP_INDEX) ?? null
  )
}

// HZ-407: the item's newest Execute run in any status — whose log the
// card's Full log link serves, including after Stop.
export function latestJobRun(itemId) {
  return (
    db
      .prepare('SELECT id, item_id, step_index, attempt, status FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL ORDER BY id DESC LIMIT 1')
      .get(itemId, EXECUTE_STEP_INDEX) ?? null
  )
}

// HZ-408: every active Execute run of an item in `repo` — what holds a deploy
// of that repo (server/src/deployHold.js). startedMs is when the farm
// confirmed the runner launched, else the dispatch; budgetMs is the run
// plan's budget, or null when the plan is unreadable.
export function runningJobsIn(repo) {
  return db
    .prepare(
      `SELECT r.id, r.item_id, COALESCE(r.agent_started_at, r.started_at) AS started_at
         FROM step_run r JOIN work_item w ON w.id = r.item_id
        WHERE w.repo = ? AND r.step_index = ? AND r.substep_id IS NULL AND r.status = 'active' ORDER BY r.id`,
    )
    .all(repo, EXECUTE_STEP_INDEX)
    .map((row) => {
      const minutes = currentRunPlan(row.item_id)?.block.budget_minutes
      return { runId: row.id, itemId: row.item_id, startedMs: msOf(row.started_at), budgetMs: minutes ? minutes * 60000 : null }
    })
}

// HZ-250: ends the listed runs as `interrupted` when a deploy's wait ran out.
// Only a row still running is moved; one that finished meanwhile keeps its
// outcome. Returns the rows it actually moved.
//
// The run_token is rotated on purpose: it is what makes the owner's late
// finishGateAction()/setGateActionDetail() — still pending in this process
// until the restart — match nothing, so `interrupted` is never overwritten.
export function interruptGateActionsForDeploy(runs) {
  const end = db.prepare(
    `UPDATE gate_action
        SET state = 'interrupted', reason = @reason, finished_at = @now, run_token = @token
      WHERE item_id = @itemId AND kind = @kind
        AND state = 'running' AND kind IN ('premerge','resolve')`,
  )
  const now = new Date().toISOString()
  const moved = db.transaction(() =>
    runs.filter(
      ({ itemId, kind }) =>
        end.run({ itemId, kind, reason: DEPLOY_INTERRUPTED_REASON, now, token: `deploy:${randomUUID()}` }).changes > 0,
    ),
  )()
  if (moved.length > 0) notify()
  return moved.map(({ itemId, kind }) => ({ itemId, kind }))
}

// HZ-822: the reason a pre-merge run ends with when its PR merged on GitHub.
export const PR_MERGED_REASON = 'PR merged on GitHub'

// HZ-822: ends the item's running pre-merge row as `superseded` because PR
// #pr was merged on GitHub — only while the item still points at that PR, so
// a merge of any other PR moves nothing. True when a row moved. The run_token
// is rotated, as interruptGateActionsForDeploy does, so the owner's late
// finishGateAction()/setGateActionDetail() match nothing; the new token is
// derived from the old, so the owner can still ask premergeSuperseded().
const SUPERSEDED_TOKEN_PREFIX = 'pr_merged:'

export function supersedePremerge(itemId, pr) {
  const res = db
    .prepare(
      `UPDATE gate_action
          SET state = 'superseded', reason = @reason, finished_at = @now, run_token = @prefix || run_token
        WHERE item_id = @itemId AND kind = 'premerge' AND state = 'running'
          AND EXISTS (SELECT 1 FROM work_item WHERE id = @itemId AND pr = @pr)`,
    )
    .run({ itemId, pr, reason: PR_MERGED_REASON, now: new Date().toISOString(), prefix: SUPERSEDED_TOKEN_PREFIX })
  if (res.changes > 0) notify()
  return res.changes > 0
}

// HZ-822: true when the pre-merge claim `token` was ended by supersedePremerge
// — its PR merged on GitHub — rather than by anything else.
export function premergeSuperseded(itemId, token) {
  const row = selectGateAction.get(itemId, 'premerge')
  return row?.state === 'superseded' && row.run_token === `${SUPERSEDED_TOKEN_PREFIX}${token}`
}

// Ends every running row whose lease has run out: `interrupted` when it
// started before this process (its owner is gone), `timed_out` otherwise.
// Returns how many rows it moved.
export function sweepGateActions({ bootedAt = BOOTED_AT, now = new Date() } = {}) {
  const at = now.toISOString()
  const expired = db.prepare("SELECT item_id, kind, started_at FROM gate_action WHERE state = 'running' AND deadline_at < ?").all(at)
  const end = db.prepare(
    "UPDATE gate_action SET state = ?, reason = ?, finished_at = ? WHERE item_id = ? AND kind = ? AND state = 'running'",
  )
  let moved = 0
  for (const row of expired) {
    const interrupted = row.started_at < bootedAt
    moved += end.run(
      interrupted ? 'interrupted' : 'timed_out',
      interrupted ? GATE_ACTION_INTERRUPTED_REASON : GATE_ACTION_EXPIRED_REASON,
      at,
      row.item_id,
      row.kind,
    ).changes
  }
  if (moved > 0) notify()
  return moved
}

// HZ-1075: why a pre-merge row a restart orphaned ends. Its checks ran in the
// old process: nothing left can record their result or merge the PR.
export const RESTART_INTERRUPTED_REASON = 'server restarted while the checks ran'

// HZ-1075: boot only. Ends every pre-merge row still running from before this
// process started as `interrupted` at once, not when its lease runs out an
// hour on, and says so on the item. The run_token is rotated, as
// interruptGateActionsForDeploy does. Returns the item ids it moved.
export function interruptOrphanedPremerge({ bootedAt = BOOTED_AT } = {}) {
  const orphans = db
    .prepare("SELECT item_id FROM gate_action WHERE kind = 'premerge' AND state = 'running' AND started_at < ?")
    .all(bootedAt)
  const end = db.prepare(
    `UPDATE gate_action SET state = 'interrupted', reason = ?, finished_at = ?, run_token = ?
      WHERE item_id = ? AND kind = 'premerge' AND state = 'running' AND started_at < ?`,
  )
  const at = new Date().toISOString()
  const moved = db.transaction(() =>
    orphans
      .filter(({ item_id: itemId }) => end.run(RESTART_INTERRUPTED_REASON, at, `restart:${randomUUID()}`, itemId, bootedAt).changes > 0)
      .map(({ item_id: itemId }) => {
        addEvent(itemId, {
          who: 'Horizon',
          text: `pre-merge checks were stopped: ${RESTART_INTERRUPTED_REASON} — nothing was merged; click Accept again`,
          color: '#9C333E',
          initials: 'HZ',
        })
        return itemId
      }),
  )()
  if (moved.length > 0) notify()
  return moved
}

function gateActionView(row) {
  if (!row) return null
  return {
    kind: row.kind,
    state: row.state,
    detail: row.detail,
    since: row.started_at,
    deadline: row.deadline_at,
    finishedAt: row.finished_at,
    reason: row.reason,
    failingCheck: row.failing_check,
    startedBeforeRestart: row.started_at < BOOTED_AT,
  }
}

export function getGateAction(itemId, kind) {
  return gateActionView(selectGateAction.get(itemId, kind))
}

// HZ-188's conflictRun, unchanged in shape: { state, since, reason }, where
// since is when it started while running and when it ended after. A lease
// that ran out reads as `failed`, a state older clients already know.
function conflictRunView(row) {
  if (!row) return null
  const lapsed = row.state === 'timed_out' || row.state === 'interrupted'
  return {
    state: lapsed ? 'failed' : row.state,
    since: row.finished_at ?? row.started_at,
    reason: row.reason,
  }
}

export function getConflictRun(itemId) {
  return conflictRunView(selectGateAction.get(itemId, 'resolve'))
}

// ---- HZ-257: the farm's own check passes (db.js check_pass) ----

// The farm report fields that carry a pass — the implement step's artifacts
// and the conflict resolver's reply. farm/check_record.py names them too.
export const CHECKS_PASSED_SHA_KEY = 'checks_passed_sha'
export const CHECKS_FINISHED_AT_KEY = 'checks_finished_at'

const CHECK_PASS_SHA_RE = /^[0-9a-f]{40}$/
const CHECK_PASS_FUTURE_SLACK_MS = 5 * 60 * 1000
const CHECK_PASS_KEEP_MS = Math.max(7 * 24 * 60 * 60 * 1000, PREMERGE_SKIP_MAX_AGE_MS)

// Records that `sha` passed the repo's checks for this item. Never throws and
// never blocks its caller's run: anything doubtful (a bad sha, a finish time
// that is unparseable or in the future, a DB error) is logged and refused,
// which only means the next Accept runs pre-merge. Returns whether it stored.
export function recordCheckPass({ repo, itemId, sha, finishedAt, source }) {
  try {
    const finishedMs = typeof finishedAt === 'string' ? Date.parse(finishedAt) : NaN
    if (
      typeof repo !== 'string' ||
      !repo ||
      typeof sha !== 'string' ||
      !CHECK_PASS_SHA_RE.test(sha) ||
      !Number.isFinite(finishedMs) ||
      finishedMs > Date.now() + CHECK_PASS_FUTURE_SLACK_MS
    ) {
      console.warn(`[check_pass] not recorded for ${itemId}: bad sha or finish time`)
      return false
    }
    db.prepare('INSERT INTO check_pass (repo, item_id, sha, finished_at, source) VALUES (?, ?, ?, ?, ?)').run(
      repo,
      itemId,
      sha,
      new Date(finishedMs).toISOString(),
      source,
    )
    db.prepare('DELETE FROM check_pass WHERE finished_at < ?').run(new Date(Date.now() - CHECK_PASS_KEEP_MS).toISOString())
    return true
  } catch (err) {
    console.warn(`[check_pass] not recorded for ${itemId}: ${err.message}`)
    return false
  }
}

// The newest pass for exactly this repo, item and sha that finished within
// maxAgeMs, or null. Exact equality only — never another sha, repo or item.
// May throw; app.js treats a throw as "run pre-merge".
export function findCheckPass({ repo, itemId, sha, maxAgeMs, now = Date.now() }) {
  const row = db
    .prepare(
      `SELECT sha, finished_at, source FROM check_pass
       WHERE repo = ? AND item_id = ? AND sha = ? AND finished_at >= ?
       ORDER BY finished_at DESC LIMIT 1`,
    )
    .get(repo, itemId, sha, new Date(now - maxAgeMs).toISOString())
  return row ? { sha: row.sha, finishedAt: row.finished_at, source: row.source } : null
}

// HZ-406: whether the item's newest branch run (its own changed
// scripts/checks/, see farm/checks.py) failed. That run is the one holding the
// item's highest branch test_result id; it is stale, so false, once a main
// run was stored after it (a later attempt that changed no check script). In
// it, each command's last attempt decides: it failed if any of its rows is a
// fail or did not exit 0. A run that timed out, crashed or never started
// stores a fail row with no exit code, so it reads as failed too (fail
// closed). Rows stored before HZ-406, when a branch failure was evidence
// only, are read the same way. May throw; app.js treats a throw as "run
// pre-merge".
export function latestBranchRunFailed(itemId) {
  const branch = db
    .prepare(
      `SELECT id, check_run FROM test_result WHERE item_id = ? AND run_label = 'branch' ORDER BY id DESC LIMIT 1`,
    )
    .get(itemId)
  if (!branch) return false
  const main = db
    .prepare(`SELECT MAX(id) AS id FROM test_result WHERE item_id = ? AND run_label = 'main'`)
    .get(itemId)
  if (main?.id != null && main.id > branch.id) return false
  const failed = db
    .prepare(
      `SELECT 1 FROM test_result t
       WHERE t.check_run = ?
         AND t.attempt = (SELECT MAX(u.attempt) FROM test_result u WHERE u.check_run = t.check_run AND u.command = t.command)
         AND (t.status = 'fail' OR t.exit_code IS NULL OR t.exit_code != 0)
       LIMIT 1`,
    )
    .get(branch.check_run)
  return !!failed
}

// The item's gate action for the UI: a running one if any, else the latest
// finished one from this visit to the gate. A merge is also kept once the
// gate has advanced past Accept — it is what the done Accept step shows — but
// never on a later visit back to the gate.
function itemGateAction(rows, itemId, cursor) {
  const running =
    rows.find((r) => r.state === 'running' && r.kind === 'premerge') || rows.find((r) => r.state === 'running')
  if (running) return gateActionView(running)
  const finished = rows
    .filter((r) => r.finished_at)
    .sort((a, b) => (a.finished_at < b.finished_at ? 1 : -1))[0]
  if (!finished) return null
  if (finished.state === 'merged' && cursor > ACCEPT_GATE_INDEX) return gateActionView(finished)
  if (finished.state === 'merged' && cursor < ACCEPT_GATE_INDEX) return null
  if (finished.epoch !== gateEpoch(itemId)) return null
  return gateActionView(finished)
}

// ---- projects & repos ----

// `checks` (HZ-245) adds each repo's check commands, (HZ-304) its
// 'no checks' / 'no deploy' marks and (HZ-425) its default branch; off for
// consumers with no use for them.
//
// HZ-659: `viewer` is access.viewerFor(request). null (the owner, and every
// internal caller) lists every project; { projectIds } lists only those, and
// never `Unlinked items`, which only the owner sees.
//
// HO-870: `backends` adds each repo's backend ('github' | 'sl'). Opt-in, so the
// board and farm snapshots keep their pinned shape; GET /api/projects asks for it.
// HO-879: with it, each repo also carries its `url` and `itemCount`, and each
// project its `repoLinks` (projectRepoLinks below) and GitHub's `tokenPages` —
// the links the UI shows, which the pinned board cannot carry.
export function listProjects({ checks = true, viewer = null, backends = false } = {}) {
  const unlinked = unlinkedProjectId(db)
  const projects = db
    .prepare('SELECT * FROM project ORDER BY name')
    .all()
    .filter((p) => !viewer || (p.id !== unlinked && viewer.projectIds.has(p.id)))
  const repos = db.prepare('SELECT * FROM project_repo ORDER BY repo').all()
  const counts = backends ? repoItemCounts() : null
  const itemRepos = backends ? db.prepare(SELECT_ITEM_REPOS).all() : null
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    enabled: !!p.enabled,
    // HZ-654: the `Unlinked items` project. Admin lists it like any other; the
    // board's project filter and the new-item picker leave it out, because its
    // items read as having no project (itemView's project_id is null).
    unlinked: p.id === unlinked,
    autopilot: p.autopilot,
    autopilotEvents: selectAutopilotEvents.all(p.id),
    // HZ-535: the PIN-gated switch for the project's own definitions.
    definitionsEnabled: !!p.definitions_enabled,
    // HO-862: the PIN-gated web-page visuals switch (never on for a tenant).
    // Only while on, so a project with it off lists exactly as before.
    ...(p.visual_pages_enabled ? { visualPagesEnabled: true } : {}),
    // HZ-662: internal | tenant, and a tenant's $NAME credential reference and
    // run user — references only, never a token value.
    ...isolationFields(p),
    providerDefaults: providerDefaultsFromRow(p),
    // HZ-1035: the project's default "Runs on", only while set, so a project
    // with none lists exactly as before; and, with `backends` (GET
    // /api/projects), what the farm default is for Admin's label.
    ...(runsOnDefaultFromRow(p) ? { runsOnDefault: runsOnDefaultFromRow(p) } : {}),
    ...(backends ? { runsOnFarmDefault: farmDefaultRunsOn() } : {}),
    repos: repos
      .filter((r) => r.project_id === p.id)
      .map((r) => ({
        repo: r.repo,
        prefix: r.prefix,
        // Outside `checks`, so a member's project list (boardView REPO_FIELDS) has it too.
        ...(backends ? { backend: r.backend, url: repoLinks(r.backend, r.repo).url, itemCount: counts.get(r.repo.toLowerCase()) ?? 0 } : {}),
        ...(checks
          ? {
              checks: repoChecks(r),
              // HZ-750: the slots opted into a fix round's targeted run —
              // absent when none, so a repo that never opted in reads as before.
              ...optedInField(r),
              marks: snapshotMarks(r),
              defaultBranch: r.default_branch ?? null,
              // HZ-494: the path only — the server never opens the file.
              testEnvFile: r.test_env_file ?? null,
            }
          : {}),
      })),
    ...(backends ? { repoLinks: projectRepoLinks(p.id, repos, itemRepos), tokenPages: { ...GITHUB_TOKEN_PAGES } } : {}),
  }))
}

// HO-879: how many items name each repo, keyed by the lowercased repo — any
// letter case counts as one repo, as in backendConflict. One GROUP BY per call.
// SQLite's lower() and COLLATE NOCASE both fold ASCII only, so they agree.
function repoItemCounts() {
  const rows = db.prepare("SELECT lower(repo) AS key, COUNT(*) AS n FROM work_item WHERE repo IS NOT NULL AND repo != '' GROUP BY lower(repo)").all()
  return new Map(rows.map((row) => [row.key, row.n]))
}

const SELECT_ITEM_REPOS = "SELECT DISTINCT project_id, repo, backend FROM work_item WHERE repo IS NOT NULL AND repo != '' ORDER BY repo"

// HO-879: { repo, backend, url, issueUrlTemplate } for every repo the project
// is connected to or has items from — a disconnected repo's items keep their
// links. A connected repo uses its row's backend; any other uses its items'
// (work_item.backend, set on insert and immutable). The UI keys these by the
// repo's exact name, as items carry it.
function projectRepoLinks(projectId, repos, itemRepos) {
  const links = new Map()
  const add = (repo, backend) => {
    if (!links.has(repo)) links.set(repo, { repo, backend, ...repoLinks(backend, repo) })
  }
  for (const r of repos) if (r.project_id === projectId) add(r.repo, r.backend)
  for (const row of itemRepos) if (row.project_id === projectId) add(row.repo, row.backend)
  return [...links.values()]
}

// HZ-659: the user's own active project — what a member's Activate writes.
// The global setting.active_project_id stays the owner's.
export function getUserActiveProject(userId) {
  return db.prepare('SELECT active_project_id FROM user WHERE id = ?').get(userId)?.active_project_id ?? null
}

export function setUserActiveProject(userId, projectId) {
  db.prepare('UPDATE user SET active_project_id = ? WHERE id = ?').run(projectId, userId)
}

// ---- per-repo check commands (HZ-245) ----
// The commands farm/checks.py runs for a repo, one slot each, in this order.
// A human sets them in Admin; NULL everywhere means "not configured" — HZ-304:
// the repo's implement fails until they are set or it is marked 'no checks'.
// HZ-505: `screenshots` comes last and never counts as configured on its own.

export const SCREENSHOTS_SLOT = 'screenshots'
export const CHECK_SLOTS = ['install', 'test', 'lint', 'e2e', SCREENSHOTS_SLOT]

function repoChecks(row) {
  return Object.fromEntries(CHECK_SLOTS.map((slot) => [slot, row[`check_${slot}`] ?? null]))
}

// What the farm is sent with a task: the stored slots, or null when the repo
// is unknown or has nothing configured (the caller then sends nothing). A
// screenshots command alone is not a check suite, so it counts as nothing.
export function getRepoCheckCommands(repoFullName) {
  const row = repoFullName ? findRepo(repoFullName) : null
  if (!row) return null
  const checks = repoChecks(row)
  return CHECK_SLOTS.some((slot) => slot !== SCREENSHOTS_SLOT && checks[slot] != null) ? checks : null
}

// HZ-750: the slots a repo may opt into a fix round's targeted run — the
// ones that name tests. The farm sends their failed tests in
// HORIZON_FAILED_TESTS; how the command uses them is the repo's business.
export const TARGETABLE_SLOTS = ['test', 'e2e']

function targetedList(value, checks) {
  const list = Array.isArray(value) ? value : []
  return TARGETABLE_SLOTS.filter((slot) => list.includes(slot) && checks[slot] != null)
}

// The opted-in slots of a repo row: only those that still have a command.
// A malformed stored value is none.
function repoTargeted(row) {
  let parsed = null
  try {
    parsed = row.check_targeted ? JSON.parse(row.check_targeted) : null
  } catch {
    parsed = null
  }
  return targetedList(parsed, repoChecks(row))
}

function optedInField(row) {
  const targeted = repoTargeted(row)
  return targeted.length ? { targeted } : {}
}

// What the farm is sent beside check_commands: the opted-in slots, or [].
export function getRepoTargetedSlots(repoFullName) {
  const row = repoFullName ? findRepo(repoFullName) : null
  return row ? repoTargeted(row) : []
}

// The ONLY writer of the check columns. Its callers are the PIN-gated,
// session-only routes in app.js — Admin's and (HZ-697) a tenant member's
// settings route: no agent, step or farm path may change the commands that
// judge its own work. Each string is stored exactly as entered;
// empty or whitespace-only becomes NULL (the same rule as the farm's).
// HZ-750: `targeted` (an array of slots) replaces the opt-in list; undefined
// keeps the stored one. A slot with no command is dropped.
export function setRepoCheckCommands(projectId, repoFullName, checks, targeted) {
  const row = db.prepare('SELECT * FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  if (!row) return { error: 'not_found' }
  const values = CHECK_SLOTS.map((slot) => {
    const value = checks?.[slot]
    return typeof value === 'string' && value.trim() ? value : null
  })
  const stored = Object.fromEntries(CHECK_SLOTS.map((slot, i) => [slot, values[i]]))
  const optedIn = targetedList(targeted === undefined ? repoTargeted(row) : targeted, stored)
  db.prepare(
    'UPDATE project_repo SET check_install = ?, check_test = ?, check_lint = ?, check_e2e = ?, check_screenshots = ?, check_targeted = ? WHERE id = ?',
  ).run(...values, optedIn.length ? JSON.stringify(optedIn) : null, row.id)
  notify()
  return { ok: true, checks: stored, targeted: optedIn }
}

// HZ-697: the stored slots of `repoFullName` in project `projectId`, or null
// when the repo is not this project's.
export function getRepoChecksForProject(projectId, repoFullName) {
  const row = db.prepare('SELECT * FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  return row ? repoChecks(row) : null
}

// HZ-750: the opted-in slots of that repo, or null when it is not this project's.
export function getRepoTargetedForProject(projectId, repoFullName) {
  const row = db.prepare('SELECT * FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  return row ? repoTargeted(row) : null
}

// ---- per-repo test-login env file (HZ-494) ----
// The host path of a file of NAME=value lines (e.g. /etc/fintekkers/ui-e2e.env)
// that the farm loads into this repo's test/e2e checks and deploy smoke check
// at run time. Only the path is stored, sent or shown; the server never reads
// the file, so no value can reach the DB, GitHub, the UI or a prompt.

export const TEST_ENV_FILE_MAX_CHARS = 500

// What the farm is sent with a task or premerge run, or null.
export function getRepoTestEnvFile(repoFullName) {
  const row = repoFullName ? findRepo(repoFullName) : null
  return row?.test_env_file ?? null
}

// Where the file may never live: the farm's state and workspaces, which an
// agent can read, commit or publish. Mirrors farm/login_env.py, which checks
// again at load time.
function farmHome() {
  return path.resolve(process.env.FARM_HOME || path.join(os.homedir(), '.horizon-farm'))
}

function within(child, root) {
  const rel = path.relative(root, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// A symlink is followed when the server can resolve it — a dangling one too,
// since the file may not exist yet. Resolving reads directory entries and
// links only, never the file. Unresolvable: the literal path.
function resolvedPath(p, depth = 0) {
  try {
    return fs.realpathSync(p)
  } catch {
    // fall through: missing, dangling or unreadable
  }
  try {
    if (depth < 8 && fs.lstatSync(p).isSymbolicLink()) {
      return resolvedPath(path.resolve(path.dirname(p), fs.readlinkSync(p)), depth + 1)
    }
  } catch {
    // fall through
  }
  try {
    return path.join(fs.realpathSync(path.dirname(p)), path.basename(p))
  } catch {
    return p
  }
}

// null when `value` is a storable path, else the 400 message.
export function testEnvFileError(value) {
  if (typeof value !== 'string' || value.length > TEST_ENV_FILE_MAX_CHARS || /[\0\r\n]/.test(value)) {
    return `Path must be an absolute file path of at most ${TEST_ENV_FILE_MAX_CHARS} characters`
  }
  if (!path.posix.isAbsolute(value) || path.posix.normalize(value) !== value || value.endsWith('/')) {
    return 'Path must be absolute and normalised'
  }
  const roots = [farmHome(), path.join(farmHome(), 'workspaces')]
  if ([value, resolvedPath(value)].some((p) => roots.some((root) => within(p, root)))) {
    return "Path must be outside the farm's state and workspaces"
  }
  return null
}

// The ONLY writer of test_env_file, and its only caller is the PIN-gated
// Admin route in app.js, like setRepoCheckCommands. Blank clears it.
export function setRepoTestEnvFile(projectId, repoFullName, value) {
  const row = db.prepare('SELECT id FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  if (!row) return { error: 'not_found' }
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (trimmed) {
    const invalid = testEnvFileError(trimmed)
    if (invalid) return { error: 'invalid', message: invalid }
  }
  const stored = trimmed || null
  db.prepare('UPDATE project_repo SET test_env_file = ? WHERE id = ?').run(stored, row.id)
  notify()
  return { ok: true, testEnvFile: stored }
}

// ---- repo readiness (HZ-304) ----
// Why a repo with no check commands may still run checks, as sent to the farm
// (task `checks_waiver`, or `--checks-waiver` for farm/premerge.py and
// farm/validate.py). farm/checks.py CHECKS_WAIVERS holds the same strings.
export const CHECKS_WAIVER = Object.freeze({
  NO_CHECKS: 'no_checks',
  PREDATES_ENFORCEMENT: 'predates_enforcement',
})

function repoMarks(row) {
  return { noChecks: row.no_checks === 1, noDeploy: row.no_deploy === 1, webGuidance: row.web_guidance === 1 }
}

// The board snapshot's marks. HZ-930: webGuidance only when set, like
// optedInField, so an unmarked repo's snapshot reads exactly as before.
function snapshotMarks(row) {
  const { webGuidance, ...marks } = repoMarks(row)
  return webGuidance ? { ...marks, webGuidance } : marks
}

// Everything dispatch needs to judge a repo's readiness, read fresh each
// time: the configured commands (null when none), the two marks, and when
// enforcement began for it (null for a repo connected after HZ-304).
export function getRepoConfig(repoFullName) {
  const row = repoFullName ? findRepo(repoFullName) : null
  if (!row) return null
  return { checks: getRepoCheckCommands(repoFullName), ...repoMarks(row), enforcedSince: row.enforced_since ?? null }
}

// The ONLY writer of no_checks / no_deploy / web_guidance (HZ-930), and its only caller is the
// PIN-gated Admin route in app.js — the same rule as setRepoCheckCommands:
// no agent may excuse its own repo from checks or deploys. A mark left out
// of `marks` keeps its stored value. One exception: the one-time HZ-353 seed
// (seedCodeOnlyTargets in deployTargets.js) may only CLEAR no_deploy, and
// only for a code-only row it just inserted that passes checkRunnable.
export function setRepoMarks(projectId, repoFullName, marks) {
  const row = db.prepare('SELECT * FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  if (!row) return { error: 'not_found' }
  const next = { ...repoMarks(row) }
  if (typeof marks?.noChecks === 'boolean') next.noChecks = marks.noChecks
  if (typeof marks?.noDeploy === 'boolean') next.noDeploy = marks.noDeploy
  if (typeof marks?.webGuidance === 'boolean') next.webGuidance = marks.webGuidance
  db.prepare('UPDATE project_repo SET no_checks = ?, no_deploy = ?, web_guidance = ? WHERE id = ?').run(
    next.noChecks ? 1 : 0,
    next.noDeploy ? 1 : 0,
    next.webGuidance ? 1 : 0,
    row.id,
  )
  notify()
  return { ok: true, marks: next }
}

// Whether the item's first implement run started before `iso` (a
// datetime('now') string, the same format step_run.started_at uses).
export function implementStartedBefore(itemId, iso) {
  if (!iso) return false
  const row = db
    .prepare('SELECT MIN(started_at) AS first FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL')
    .get(itemId, IMPLEMENT_STEP_INDEX)
  return row?.first != null && row.first < iso
}

// HO-879: `backend`, when given, keeps only that backend's repos — the GitHub
// poller asks for 'github', so an sl repo is never read from GitHub's API.
export function listRepos({ backend = null } = {}) {
  const rows = db.prepare('SELECT repo, prefix, project_id, backend FROM project_repo ORDER BY repo').all()
  return rows.filter((r) => backend == null || r.backend === backend).map(({ repo, prefix, project_id }) => ({ repo, prefix, project_id }))
}

// ---- HZ-447: a Plan's repo scope ----

export function setScopeRepos(itemId, repos) {
  db.prepare('UPDATE work_item SET scope_repos_json = ? WHERE id = ?').run(JSON.stringify(repos), itemId)
}

// ---- HZ-1084: the daily full run (fullSuiteRun.js) ----

export const FULL_SUITE_RUN_KEEP_DAYS = 90
const jsonList = (text) => {
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

// startedAt: SQLite's UTC form (sqlTime); now when omitted.
export function startFullSuiteRun({ repo, mainSha, startedAt = null }) {
  return Number(
    db
      .prepare("INSERT INTO full_suite_run (repo, main_sha, started_at) VALUES (?, ?, COALESCE(?, datetime('now')))")
      .run(repo, mainSha, startedAt).lastInsertRowid,
  )
}

// A run that never started (no free slot, no map) leaves no row.
export function discardFullSuiteRun(id) {
  db.prepare('DELETE FROM full_suite_run WHERE id = ? AND outcome IS NULL').run(id)
}

// Closes a run, and drops runs older than FULL_SUITE_RUN_KEEP_DAYS.
export function finishFullSuiteRun(id, { outcome, failedSuites = [], merges = [], seconds = null, detail = null }) {
  db.prepare(
    `UPDATE full_suite_run SET finished_at = datetime('now'), outcome = ?, failed_suites = ?, merges = ?, seconds = ?, detail = ?
     WHERE id = ? AND outcome IS NULL`,
  ).run(outcome, JSON.stringify(failedSuites), JSON.stringify(merges), seconds, detail, id)
  db.prepare(`DELETE FROM full_suite_run WHERE started_at < datetime('now', ?)`).run(`-${FULL_SUITE_RUN_KEEP_DAYS} days`)
}

// A run still open at boot was killed with the old server: it is an error.
export function closeUnfinishedFullSuiteRuns() {
  return db
    .prepare(`UPDATE full_suite_run SET finished_at = datetime('now'), outcome = 'error', detail = 'server restarted' WHERE outcome IS NULL`)
    .run().changes
}

export function lastGreenFullSuiteRun(repo) {
  const row = db
    .prepare(`SELECT main_sha, finished_at FROM full_suite_run WHERE repo = ? AND outcome = 'pass' ORDER BY finished_at DESC, id DESC LIMIT 1`)
    .get(repo)
  return row ? { mainSha: row.main_sha, finishedAt: row.finished_at } : null
}

// Whether a run for the repo started at or after `sqlTimeText` (UTC, SQLite's format).
export function fullSuiteRanSince(repo, sqlTimeText) {
  return Boolean(db.prepare('SELECT 1 FROM full_suite_run WHERE repo = ? AND started_at >= ? LIMIT 1').get(repo, sqlTimeText))
}

// The newest finished run per repo, with that repo's last green run.
export function latestFullSuiteRuns() {
  const rows = db
    .prepare(
      `SELECT r.* FROM full_suite_run r
       WHERE r.outcome IS NOT NULL AND r.id = (
         SELECT id FROM full_suite_run WHERE repo = r.repo AND outcome IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1)
       ORDER BY r.repo`,
    )
    .all()
  return rows.map((row) => ({
    repo: row.repo,
    outcome: row.outcome,
    mainSha: row.main_sha,
    finishedAt: row.finished_at,
    seconds: row.seconds,
    detail: row.detail,
    failedSuites: jsonList(row.failed_suites),
    mergesSinceGreen: jsonList(row.merges),
    lastGreen: lastGreenFullSuiteRun(row.repo),
  }))
}

// The newest check pass recorded for any item in the repo. check_pass keeps
// passes only, pruned after CHECK_PASS_KEEP_MS, so 'none' can also mean the
// last pass was pruned.
export function latestCheckPass(repo) {
  const row = db
    .prepare('SELECT sha, finished_at, source FROM check_pass WHERE repo = ? ORDER BY finished_at DESC LIMIT 1')
    .get(repo)
  return row ? { status: 'pass', sha: row.sha, finished_at: row.finished_at, source: row.source } : { status: 'none' }
}

// { repos, outOfScope } for a Plan: the stored scope's repos within the
// item's project — every project repo when none is stored — plus the item's
// own repo, so its prompt never names a repo the Plan cannot read. Every
// other connected repo is out of scope: the farm masks those, never reads them.
export function getPlanScope(itemId) {
  const item = db.prepare('SELECT repo, project_id, scope_repos_json FROM work_item WHERE id = ?').get(itemId)
  let chosen = null
  try {
    chosen = item?.scope_repos_json ? JSON.parse(item.scope_repos_json) : null
  } catch {
    chosen = null
  }
  const inScope = (r) =>
    r.project_id === item?.project_id && (!Array.isArray(chosen) || chosen.includes(r.repo) || r.repo === item.repo)
  const repos = listRepos()
  return {
    repos: repos
      .filter(inScope)
      .map((r) => ({ repo: r.repo, default_branch: getDefaultBranch(r.repo)?.branch ?? null, last_check: latestCheckPass(r.repo) })),
    outOfScope: repos.filter((r) => !inScope(r)).map((r) => r.repo),
  }
}

export function findRepo(repoFullName) {
  return db.prepare('SELECT * FROM project_repo WHERE repo = ?').get(repoFullName) || null
}

// ---- default branch (HZ-425) ----
// The repo's GitHub default branch as last read: { branch, at } (both null
// when not read yet), or null for a repo that isn't connected. A DB read only.
export function getDefaultBranch(repoFullName) {
  const row = repoFullName
    ? db.prepare('SELECT default_branch, default_branch_at FROM project_repo WHERE repo = ?').get(repoFullName)
    : null
  return row ? { branch: row.default_branch ?? null, at: row.default_branch_at ?? null } : null
}

// Records a read of the repo's default branch at `now`. A no-op returning
// false for an unconnected repo or a value that isn't a branch name.
export function setDefaultBranch(repoFullName, branch, now = Date.now()) {
  if (typeof branch !== 'string' || !branch.trim() || /\s/.test(branch)) return false
  const changed =
    db
      .prepare('UPDATE project_repo SET default_branch = ?, default_branch_at = ? WHERE repo = ?')
      .run(branch, sqlTime(now), repoFullName).changes > 0
  if (changed) notify()
  return changed
}

// HO-862: the ONLY writer of project.visual_pages_enabled; its one caller is
// the PIN-gated Admin route. Same shape as setProjectDefinitionsEnabled. A
// tenant project cannot turn it on (its files are out of farmd's reach); it
// can always turn it off.
export function setProjectVisualPagesEnabled(projectId, enabled, who) {
  const value = enabled ? 1 : 0
  const result = db.transaction(() => {
    const row = db.prepare('SELECT visual_pages_enabled, isolation FROM project WHERE id = ?').get(projectId)
    if (!row) return { error: 'not_found' }
    if (row.visual_pages_enabled === value) return { ok: true, old: !!value, new: !!value, unchanged: true }
    if (value === 1 && row.isolation !== 'internal') return { error: 'tenant' }
    db.prepare('UPDATE project SET visual_pages_enabled = ? WHERE id = ?').run(value, projectId)
    db.prepare(
      "INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, 'visual_pages_enabled', ?, ?, ?)",
    ).run(projectId, String(row.visual_pages_enabled), String(value), who)
    return { ok: true, old: !!row.visual_pages_enabled, new: !!value }
  })()
  if (result.ok && !result.unchanged) notify()
  return result
}

// HZ-662: `isolation` is 'internal' for the owner's projects and 'tenant' for
// one a non-owner creates (app.js decides). `memberId`, when set, is added to
// the new project's members, so a non-owner can see the project they made.
export function createProject(name, { isolation = 'internal', memberId = null } = {}) {
  const existing = db.prepare('SELECT id FROM project WHERE name = ?').get(name)
  if (existing) return { error: 'exists' }
  // The first project becomes active and enabled without a farm restart —
  // nothing was running before it existed. Later internal ones start disabled
  // (HZ-207); a tenant's own project starts enabled (HZ-773), since its member
  // has no screen to enable it.
  const first = getActiveProjectId() == null
  const enabled = first || isolation === 'tenant'
  const id = db.transaction(() => {
    const projectId = db
      .prepare('INSERT INTO project (name, enabled, isolation) VALUES (?, ?, ?)')
      .run(name, enabled ? 1 : 0, isolation).lastInsertRowid
    // HZ-661: a member's new project is also their active one — always a
    // project they were just made a member of, never any other id.
    if (memberId != null) {
      db.prepare('INSERT OR IGNORE INTO project_member (project_id, user_id) VALUES (?, ?)').run(projectId, memberId)
      db.prepare('UPDATE user SET active_project_id = ? WHERE id = ?').run(projectId, memberId)
    }
    return projectId
  })()
  if (first) {
    setSetting('active_project_id', String(id))
    setSetting('farm_project_id', String(id))
  }
  notify()
  return { ok: true, id, name, isolation }
}

// HZ-207: the farm dispatches every enabled project's items. Items with no
// project (local demo items) are always on, and so is everything before any
// project has been chosen — the rule the single active project had.
export function isProjectEnabled(projectId) {
  if (projectId == null || getActiveProjectId() == null) return true
  return enabledProjectIds().has(projectId)
}

// The ids of every enabled project, read in one query — the single source of
// the "enabled" rule for isProjectEnabled and listItems' 'enabled' scope.
export function enabledProjectIds() {
  return new Set(db.prepare('SELECT id FROM project WHERE enabled = 1').all().map((r) => r.id))
}

// Writes the flag only: a disabled project's items are never cancelled,
// paused or modified, and its in-flight steps finish normally.
export function setProjectEnabled(projectId, enabled) {
  const changes = db.prepare('UPDATE project SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, projectId).changes
  if (changes === 0) return { error: 'not_found' }
  notify()
  return { ok: true }
}

// ---- HZ-270: per-project Autopilot (off | shadow | on) ----

export const AUTOPILOT_MODES = ['off', 'shadow', 'on']

const selectAutopilotEvents = db.prepare(
  "SELECT old_value AS old, new_value AS new, who, created_at AS at FROM project_event WHERE project_id = ? AND kind = 'autopilot' ORDER BY id DESC LIMIT 3",
)

// HZ-274: the WhatsApp kill switch names a project, not an id. Case and
// surrounding spaces are ignored. { id, name } or null when nothing matches.
export function findProjectByName(name) {
  const wanted = String(name ?? '').trim()
  if (!wanted) return null
  return db.prepare('SELECT id, name FROM project WHERE lower(trim(name)) = lower(?) ORDER BY id LIMIT 1').get(wanted) ?? null
}

// The ONLY writer of project.autopilot. Two callers in app.js: the PIN-gated
// Admin route (any mode) and HZ-274's WhatsApp kill switch ('off' only). The
// flag and its audit row land in one transaction, and a same-value write
// records nothing.
export function setProjectAutopilot(projectId, mode, who) {
  if (!AUTOPILOT_MODES.includes(mode)) return { error: 'invalid_mode' }
  const result = db.transaction(() => {
    const row = db.prepare('SELECT autopilot FROM project WHERE id = ?').get(projectId)
    if (!row) return { error: 'not_found' }
    if (row.autopilot === mode) return { ok: true, old: mode, new: mode, unchanged: true }
    db.prepare('UPDATE project SET autopilot = ? WHERE id = ?').run(mode, projectId)
    db.prepare(
      "INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, 'autopilot', ?, ?, ?)",
    ).run(projectId, row.autopilot, mode, who)
    return { ok: true, old: row.autopilot, new: mode }
  })()
  if (result.ok && !result.unchanged) notify()
  return result
}

// HZ-535: the ONLY writer of project.definitions_enabled; its one caller is
// the PIN-gated Admin route. Same shape as setProjectAutopilot: the flag and
// its project_event row land in one transaction, and a same-value write
// records nothing.
export function setProjectDefinitionsEnabled(projectId, enabled, who) {
  const value = enabled ? 1 : 0
  const result = db.transaction(() => {
    const row = db.prepare('SELECT definitions_enabled FROM project WHERE id = ?').get(projectId)
    if (!row) return { error: 'not_found' }
    if (row.definitions_enabled === value) return { ok: true, old: !!value, new: !!value, unchanged: true }
    db.prepare('UPDATE project SET definitions_enabled = ? WHERE id = ?').run(value, projectId)
    db.prepare(
      "INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, 'definitions_enabled', ?, ?, ?)",
    ).run(projectId, String(row.definitions_enabled), String(value), who)
    return { ok: true, old: !!row.definitions_enabled, new: !!value }
  })()
  if (result.ok && !result.unchanged) notify()
  return result
}

const selectProjectIsolation = db.prepare('SELECT isolation, github_token_ref, run_user FROM project WHERE id = ?')

// HZ-662: the ONLY writer of project.github_token_ref and project.run_user;
// its one caller is the owner-only, PIN-gated Admin route. A key left out of
// `fields` is unchanged and an explicit null clears it. The ref must be a $NAME
// reference — re-checked here, before any write, though the route's schema
// already refused anything else. Each changed field writes one project_event
// row naming the reference only. `isolation` itself is never changed here.
export function setProjectIsolation(projectId, fields, who) {
  const updates = []
  if (Object.hasOwn(fields, 'githubTokenRef')) {
    const ref = fields.githubTokenRef
    if (ref !== null && !(typeof ref === 'string' && TOKEN_REF_RE.test(ref))) return { error: 'invalid_ref' }
    updates.push(['github_token_ref', ref])
  }
  if (Object.hasOwn(fields, 'runUser')) {
    const runUser = fields.runUser
    if (runUser !== null && !(typeof runUser === 'string' && RUN_USER_RE.test(runUser))) return { error: 'invalid_run_user' }
    updates.push(['run_user', runUser])
  }
  const result = db.transaction(() => {
    const row = selectProjectIsolation.get(projectId)
    if (!row) return { error: 'not_found' }
    let changed = false
    for (const [column, value] of updates) {
      if (row[column] === value) continue
      db.prepare(`UPDATE project SET ${column} = ? WHERE id = ?`).run(value, projectId)
      db.prepare('INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, ?, ?, ?, ?)').run(
        projectId,
        column,
        row[column],
        value,
        who,
      )
      changed = true
    }
    return { ok: true, changed, ...isolationFields(selectProjectIsolation.get(projectId)) }
  })()
  if (result.changed) notify()
  return result
}

// HZ-662: why the farm must not run an item in `projectId` (projectIsolation.js),
// or null. An item with no project, or in `Unlinked items`, runs as today.
export function projectIsolationRefusal(projectId) {
  if (hasNoProject(db, projectId)) return null
  const row = selectProjectIsolation.get(projectId)
  // A project_id with no row dispatches with no project, as before — farmd
  // refuses that as `missing project`, so it is not an isolation question.
  return row ? isolationRefusal(isolationFields(row)) : null
}

// HZ-535: the project overlay an item in `projectId` reads its personas
// through — null for no project, the switch off, or no personas.json, which
// leaves every persona lookup on the global registry exactly.
const selectProjectDefinitions = db.prepare('SELECT name, definitions_enabled FROM project WHERE id = ?')
export function projectOverlayFor(projectId) {
  if (hasNoProject(db, projectId)) return null
  return projectOverlayLoader(selectProjectDefinitions.get(projectId))
}

// HZ-535: { agent: {label, initials, color} } for each slot holding a project
// persona — its badge comes from the project file. {} for an item with none.
function personaBadges(personas, overlay) {
  if (!overlay) return {}
  const badges = {}
  for (const [agent, id] of Object.entries(personas)) {
    if (Object.hasOwn(overlay.display, id)) badges[agent] = personaDisplay(agent, id, overlay)
  }
  return badges
}

// ---- HZ-248: 'Validate project' results ----

// The ONLY writer of project_validation; its one caller is
// projectValidate.validateProject(). Details arrive already scrubbed.
export function recordValidation({ projectId, startedAt, finishedAt, pass, checks, who }) {
  return db
    .prepare(
      'INSERT INTO project_validation (project_id, started_at, finished_at, pass, checks_json, who) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(projectId, startedAt, finishedAt, pass ? 1 : 0, JSON.stringify(checks), who).lastInsertRowid
}

// The project's newest result, or null when it was never validated.
export function latestValidation(projectId) {
  const row = db
    .prepare('SELECT * FROM project_validation WHERE project_id = ? ORDER BY id DESC LIMIT 1')
    .get(projectId)
  if (!row) return null
  const checks = JSON.parse(row.checks_json)
  return {
    id: row.id,
    projectId: row.project_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    pass: row.pass === 1,
    // HZ-659: a member's run skips the shared-token checks; `partial` says so,
    // so its pass never reads as a full validation.
    partial: checks.some((c) => c?.skipped === true),
    checks,
  }
}

// SH for shoreward, US for ui-service, LS for ledger-service… deduped
// against prefixes already taken.
function generatePrefix(repoFullName) {
  const name = repoFullName.split('/')[1] || repoFullName
  const words = name.split(/[^a-zA-Z0-9]+/).filter(Boolean)
  const base = (words.length >= 2 ? words.map((w) => w[0]).join('').slice(0, 3) : words[0].slice(0, 2)).toUpperCase()
  const taken = new Set(db.prepare('SELECT prefix FROM project_repo').all().map((r) => r.prefix))
  let candidate = base
  for (let i = 2; taken.has(candidate); i++) candidate = base + i
  return candidate
}

// HO-870: whether connecting `repoFullName` as `backend` clashes with the
// backend its items already carry — items outlive a disconnect (they keep
// work_item.repo), so a reconnect is checked against them. Null when there is
// no clash, else { itemBackend, backend }. Any letter case of the repo counts.
export function backendConflict(repoFullName, backend) {
  const stored = db.prepare('SELECT DISTINCT backend FROM work_item WHERE repo = ? COLLATE NOCASE').all(repoFullName)
  const other = stored.find((row) => row.backend !== backend)
  return other ? { itemBackend: other.backend, backend } : null
}

export function addRepoToProject(projectId, repoFullName, backend = DEFAULT_BACKEND) {
  if (!db.prepare('SELECT id FROM project WHERE id = ?').get(projectId)) return { error: 'project_not_found' }
  if (!isBackend(backend)) return { error: 'invalid_backend' }
  if (findRepo(repoFullName)) return { error: 'repo_already_connected' }
  const conflict = backendConflict(repoFullName, backend)
  if (conflict) return { error: 'backend_conflict', ...conflict }
  const prefix = generatePrefix(repoFullName)
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix, backend) VALUES (?, ?, ?, ?)').run(projectId, repoFullName, prefix, backend)
  purgeDemoItems()
  notify()
  return { ok: true, repo: repoFullName, prefix, backend }
}

// HZ-697: why a tenant project cannot connect `repoFullName`, or null. One
// repo per tenant project, and a repo already connected anywhere — in any
// letter case — is refused. The connect route asks before it writes the token
// file; setTenantConnection asks again inside its transaction.
export function tenantConnectRefusal(projectId, repoFullName) {
  if (db.prepare('SELECT 1 FROM project_repo WHERE repo = ? COLLATE NOCASE').get(repoFullName)) return 'repo_already_connected'
  if (db.prepare('SELECT 1 FROM project_repo WHERE project_id = ?').get(projectId)) return 'tenant_project_has_repo'
  // HO-870: a tenant connect is always GitHub, so items on any other backend refuse it.
  if (backendConflict(repoFullName, DEFAULT_BACKEND)) return 'backend_conflict'
  return null
}

// HZ-697: a tenant member's own repo connect, in one transaction — the repo
// row, github_token_ref set to the project's `file:` ref (derived from its id,
// never from input) and run_user hz-p<id>. Each changed field writes one
// project_event row naming the reference only. The only writer of a `file:`
// ref; setProjectIsolation (Admin) still accepts $NAME refs only.
export function setTenantConnection(projectId, repoFullName, who) {
  const ref = tenantTokenRef(projectId)
  const runUser = tenantRunUser(projectId)
  const result = db.transaction(() => {
    const row = selectProjectIsolation.get(projectId)
    if (!row || row.isolation !== 'tenant') return { error: 'project_not_found' }
    const refusal = tenantConnectRefusal(projectId, repoFullName)
    if (refusal) return { error: refusal }
    const prefix = generatePrefix(repoFullName)
    db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(projectId, repoFullName, prefix)
    for (const [column, value] of [
      ['github_token_ref', ref],
      ['run_user', runUser],
    ]) {
      if (row[column] === value) continue
      db.prepare(`UPDATE project SET ${column} = ? WHERE id = ?`).run(value, projectId)
      db.prepare('INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, ?, ?, ?, ?)').run(
        projectId,
        column,
        row[column],
        value,
        who,
      )
    }
    return { ok: true, repo: repoFullName, prefix, githubTokenRef: ref, runUser }
  })()
  if (result.ok) {
    purgeDemoItems()
    notify()
  }
  return result
}

// HO-879: switch a connected repo's backend in place. Refused with
// backend_locked once any item names the repo (any letter case) — the server
// is the lock; the UI's disabled picker is a convenience only. Picking the
// backend the repo already has is a no-op success.
export function setRepoBackend(projectId, repoFullName, backend) {
  if (!isBackend(backend)) return { error: 'invalid_backend' }
  const row = db.prepare('SELECT repo, backend FROM project_repo WHERE project_id = ? AND repo = ?').get(projectId, repoFullName)
  if (!row) return { error: 'not_found' }
  if (row.backend === backend) return { ok: true, repo: row.repo, backend }
  if (db.prepare('SELECT 1 FROM work_item WHERE repo = ? COLLATE NOCASE LIMIT 1').get(row.repo)) {
    return { error: 'backend_locked', backend: row.backend }
  }
  db.prepare('UPDATE project_repo SET backend = ? WHERE project_id = ? AND repo = ?').run(backend, projectId, row.repo)
  notify()
  return { ok: true, repo: row.repo, backend }
}

// Disconnecting stops sync for the repo (existing items keep their history;
// they just stop receiving updates until the repo is reconnected).
export function removeRepoFromProject(projectId, repoFullName) {
  const result = db.prepare('DELETE FROM project_repo WHERE project_id = ? AND repo = ?').run(projectId, repoFullName)
  if (result.changes === 0) return { error: 'not_found' }
  notify()
  return { ok: true }
}

// ---- queries ----

// last_run_ended_at (HZ-228) is a correlated subquery on idx_step_run_item, so
// the board's state_since adds no per-item query.
const selectItems = db.prepare(
  `SELECT w.*, (SELECT MAX(s.ended_at) FROM step_run s WHERE s.item_id = w.id) AS last_run_ended_at
   FROM work_item w ORDER BY w.id`,
)
const selectEvents = db.prepare(
  'SELECT who, text, detail, verdict, color, initials, created_at FROM event WHERE item_id = ? ORDER BY id DESC LIMIT 20',
)
const selectOutputs = db.prepare(
  "SELECT step_index, attempt, output, artifact, provider, model, verdict, verdict_summary, verify_outcome, execute_cause, fallback_from, fallback_reset_at, source_shas, started_at, ended_at FROM step_run WHERE item_id = ? AND substep_id IS NULL AND status = 'done' ORDER BY id",
)
// Counts done+artifact rows only (a strict subset of the done rows above —
// some steps mark done without ever setting an artifact), so the board can
// show "attempt N of Y" without claiming a version exists that isn't
// actually reachable via listStepAttempts/the artifact route (HZ-46).
const selectAttemptCounts = db.prepare(
  "SELECT step_index, COUNT(*) AS n FROM step_run WHERE item_id = ? AND substep_id IS NULL AND status = 'done' AND artifact IS NOT NULL GROUP BY step_index",
)

const selectJobView = db.prepare(
  `SELECT r.job_view FROM step_run r JOIN work_item w ON w.id = r.item_id
    WHERE r.item_id = ? AND r.step_index = ? AND r.substep_id IS NULL AND w.cursor >= r.step_index ORDER BY r.id DESC LIMIT 1`,
)

// HO-841: the job view of an item's newest Execute run before Verify run
// `beforeRunId`, in any status — a cancelled or failed run's view is the one
// that says why Execute failed. Kept beside selectJobView, which serves the
// Execute card: unlike it, this reads no cursor, since the Verify run being
// finalized is past Execute by definition. The raw stored JSON, or null.
const selectExecuteJobViewBefore = db.prepare(
  `SELECT job_view FROM step_run
    WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND id < ? ORDER BY id DESC LIMIT 1`,
)

export function latestExecuteJobView(itemId, beforeRunId) {
  return selectExecuteJobViewBefore.get(itemId, EXECUTE_STEP_INDEX, beforeRunId)?.job_view ?? null
}

function stepOutputs(itemId) {
  const map = {}
  const attemptCounts = {}
  for (const row of selectAttemptCounts.all(itemId)) attemptCounts[row.step_index] = row.n
  for (const row of selectOutputs.all(itemId)) {
    // last write wins = latest attempt; label so non-UI clients (the
    // WhatsApp concierge) can name the step without a STEPS copy
    map[row.step_index] = {
      output: row.output,
      attempt: row.attempt,
      artifact: row.artifact || null,
      attemptCount: attemptCounts[row.step_index] || 0,
      label: STEPS[row.step_index]?.label ?? null,
      // HZ-709: the step's permanent key, so a client names it without a position.
      key: stepKeyAt(row.step_index),
      // HZ-357: the provider this attempt ran on, so the item page can show
      // "Ran on …". NULL for runs before the farm recorded it.
      provider: row.provider || null,
      // HZ-398: the model that attempt ran on. NULL before the farm recorded it.
      model: row.model || null,
      // HZ-429: Verify & report's verdict ('pass'|'fail') and its 1-3 line
      // summary. NULL on every other step and on runs before it was recorded.
      verdict: row.verdict ?? null,
      verdictSummary: row.verdict_summary ?? null,
      // HZ-422: "fell back from X: usage limit until <time>" when this attempt
      // ran on a fallback model, else null.
      fallbackNote: row.fallback_from ? fallbackNoteText(row.fallback_from, row.fallback_reset_at) : null,
      // HZ-803: when this attempt ran, as stored (UTC, unconverted), so a card
      // can say when the result it shows is from. null when not recorded.
      startedAt: row.started_at ?? null,
      endedAt: row.ended_at ?? null,
    }
    // HZ-546: { 'owner/name': sha } the attempt read, so its code references
    // link at that commit. Absent when none was recorded (every earlier run).
    const sourceShas = parseSourceShas(row.source_shas)
    if (sourceShas) map[row.step_index].sourceShas = sourceShas
    // HO-841: Verify's outcome ('pass'|'work_failed'|'done_proof_incomplete')
    // and, when Execute failed, its cause ('prereq'|'unforeseeable' or null).
    // An old `fail` row reads as `work_failed`; `verdict` stays as stored.
    // Absent on a run with no verdict (every other step, pre-HZ-429 runs).
    const verifyOutcome = readVerifyOutcome(row)
    if (verifyOutcome) Object.assign(map[row.step_index], { verifyOutcome, executeCause: row.execute_cause ?? null })
  }
  // HZ-407: the Execute card's job view, from the newest Execute run in any
  // status — live while it runs, the final view once it stopped or finished.
  // Not once the item went back before Execute (a send-back): that run's
  // view is history, not the job the card would act on.
  const jobRow = selectJobView.get(itemId, EXECUTE_STEP_INDEX)
  if (jobRow?.job_view) {
    try {
      const job = JSON.parse(jobRow.job_view)
      map[EXECUTE_STEP_INDEX] = {
        ...(map[EXECUTE_STEP_INDEX] ?? { label: STEPS[EXECUTE_STEP_INDEX]?.label ?? null, key: stepKeyAt(EXECUTE_STEP_INDEX) }),
        job,
      }
    } catch {
      // an unreadable view shows no panel
    }
  }
  // HZ-946: the Implement card's check line — each command of its final main
  // check round, pass or fail, and whether it wrote no per-test report. Only
  // read once Implement has an output, so an item before it pays no query.
  // Rows that land after the output show on the next board flush.
  if (map[IMPLEMENT_STEP_INDEX]) {
    try {
      const checks = itemCheckLine(itemId)
      if (checks.length > 0) map[IMPLEMENT_STEP_INDEX].checks = checks
    } catch (err) {
      // a read error shows no line, never a broken item view
      console.warn(`[check line] could not read ${itemId}'s check line: ${err.message}`)
    }
  }
  return map
}

// HZ-815: the stored media of the item's current Execute view — the same
// view the Execute card shows (stepOutputs), so a file a send-back retired,
// or a run replaced, is no longer served. Only `stored` entries; [] for none.
export function jobMedia(itemId) {
  const row = selectJobView.get(itemId, EXECUTE_STEP_INDEX)
  if (!row?.job_view) return []
  try {
    const media = JSON.parse(row.job_view)?.media
    return Array.isArray(media) ? media.filter((m) => m && typeof m === 'object' && m.status === 'stored') : []
  } catch {
    return []
  }
}

// HZ-546: step_run.source_shas as an object, or null when missing or unreadable.
export function parseSourceShas(json) {
  if (!json) return null
  try {
    const value = JSON.parse(json)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// HZ-546: what the server's artifact and output pages need to build a link
// context (domain/js/codeRefs.js) for one item. knownIds is every stored item
// id; the UI builds its own set from the items it holds, so the two can differ.
export function linkInputs(itemId) {
  const item = db.prepare('SELECT repo, project_id, kind FROM work_item WHERE id = ?').get(itemId)
  return {
    projectRepos: item ? listRepos().filter((r) => r.project_id === item.project_id).map((r) => r.repo) : [],
    itemRepo: item?.repo ?? null,
    isPlan: !!item && itemKindOf(item) === 'plan',
    knownIds: new Set(db.prepare('SELECT id FROM work_item').all().map((r) => r.id)),
  }
}

// The newest done attempt's artifact for one step, or null. Exported (HZ-141)
// so gateNotifier.js can quote the PM's recommendation into a gate
// notification through the same latest-attempt-wins rule stepOutputs() applies
// above, rather than opening a second raw query onto step_run. `artifact`
// falls back to `output` because some steps mark done with only a summary.
// HZ-540: `substepId` reads that sub-step's runs instead; without it, the
// global step's own runs only, as before.
export function latestArtifact(itemId, stepIndex, substepId = null) {
  const row =
    substepId == null
      ? db
          .prepare(
            "SELECT output, artifact FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' ORDER BY id DESC LIMIT 1",
          )
          .get(itemId, stepIndex)
      : latestSubstepRun(itemId, stepIndex, substepId)
  return row ? (row.artifact || row.output || null) : null
}

// HZ-540: a sub-step's runs, by its id — unique within an item's snapshot
// (substeps.js), so the id alone picks them. A run keeps its anchor's
// step_index, checked here so a sub-step is never read under another step.
const selectSubstepDoneRuns = db.prepare(
  "SELECT id, step_index, attempt, output, artifact, started_at, ended_at, source_shas FROM step_run WHERE item_id = ? AND substep_id = ? AND status = 'done' ORDER BY id",
)

export function substepDoneRuns(itemId, stepIndex, substepId) {
  return selectSubstepDoneRuns.all(itemId, substepId).filter((row) => row.step_index === stepIndex)
}

function latestSubstepRun(itemId, stepIndex, substepId) {
  return substepDoneRuns(itemId, stepIndex, substepId).at(-1) ?? null
}

// HZ-540: the same, with the step named by (item kind, label) — a global step
// and its sub-step share the label and kind, so `substepId` tells them apart.
export function latestArtifactByLabel(itemId, kind, label, substepId = null) {
  return latestArtifact(itemId, kindStepIndex(label, kind), substepId)
}

// ---- the approved run plan (HZ-384) ----
// A Task's plan is its newest Run plan artifact. The hash covers the whole
// artifact, not just the block, so any re-run counts as a new plan.
const planHashOf = (artifact) => createHash('sha256').update(artifact, 'utf8').digest('hex')

// HZ-491: where a plan that sets no `runner` runs — the container only when
// the repo's deploy target pins an image (Admin → Deploy targets), else the
// host. Read on every call, so pinning or clearing an image moves it at once.
export function defaultRunnerFor(repo) {
  return repo && findTargetByRepo(repo)?.containerImage ? 'container' : 'host'
}

// The current plan, or null when the Run plan step has left no readable block.
// HZ-491: `runner` is the effective runner, worked out here once: the plan's
// own `runner` wins, else defaultRunnerFor(). Approve the run stores it, and
// Execute sends it to the farm, which applies no default of its own.
export function currentRunPlan(itemId) {
  const artifact = latestArtifact(itemId, RUN_PLAN_STEP_INDEX)
  const block = extractRunPlan(artifact)
  if (!block) return null
  const repo = db.prepare('SELECT repo FROM work_item WHERE id = ?').get(itemId)?.repo ?? null
  const imagePinned = defaultRunnerFor(repo) === 'container'
  return { block, hash: planHashOf(artifact), runner: effectiveRunner(block, imagePinned), imagePinned }
}

// A kind whose lifecycle has the Approve the run gate approves a run plan
// there. HZ-446: keyed on that gate, not on any humanOnly gate — a Plan's
// Approve & file is human-only too, but it approves no run plan.
const approvesRunPlan = (kind) => stepsFor(kind).some((step) => step.index === APPROVE_RUN_GATE_INDEX)

// HZ-491: the warning an explicit container plan gets, before approval, when
// the repo has no image to run it in.
const NO_IMAGE_WARNING = 'no container image for this repo'

// What the Approve the run card shows, and the hash and runner its Approve
// sends back. HZ-491: `runner` is the effective runner, so a reload shows the
// same label the approver saw; `imagePinned` tells the card why a host run is
// on the host. HZ-770: `uncoveredLines` are the metric lines the plan's
// `proof` leaves without a proof or manual mark. Display only: a plan written
// before the rule still approves.
function runPlanView(itemId, metric) {
  const plan = currentRunPlan(itemId)
  if (!plan) return null
  const pending = commandPatchOf(itemId, plan)
  return {
    commands: plan.block.commands.length,
    budgetMinutes: plan.block.budget_minutes,
    hash: plan.hash,
    runner: plan.runner,
    imagePinned: plan.imagePinned,
    runnerWarning: plan.runner === 'container' && !plan.imagePinned ? NO_IMAGE_WARNING : null,
    uncoveredLines: unprovenLines(plan.block, metric),
    // HO-837: the newest Preflight run, judged against this plan.
    preflight: preflightView(preflightState(itemId, plan)),
    // HO-839: its rehearsal, for this plan only (null when there is none).
    rehearsal: rehearsalView(itemId, plan),
    // HO-843: the one-command patch this approval re-approves, or null.
    commandPatch: pending,
    // HO-845: its contract audit, preflight and rehearsal, by its hash — the
    // card offers Approve only once all three passed.
    patchedCommand: pending ? commandChecksView(itemId, pending.index, pending.commandHash) : null,
  }
}

// Whether the plan a human approved is still the plan on record. Execute's
// dispatch (orchestrator.js refuseUnapprovedRun) refuses to start otherwise.
// HZ-491: the approval also binds the effective runner — an image pinned or
// cleared since then changes it, and Execute refuses until re-approval. A
// row approved before the runner was stored has none, and must be re-approved.
// HO-843: an approval with per-command hashes also binds each command — one
// left unapproved (null) by an owner patch, or any that differs, is refused.
export function approvedPlanCheck(itemId) {
  const row = db.prepare('SELECT approved_plan_hash, approved_runner, approved_command_hashes_json FROM work_item WHERE id = ?').get(itemId)
  const approvedHash = row?.approved_plan_hash
  if (!approvedHash) return { error: 'plan_not_approved' }
  const plan = currentRunPlan(itemId)
  const currentHash = plan?.hash ?? null
  if (currentHash !== approvedHash || plan.runner !== row.approved_runner || !commandHashesApproved(row.approved_command_hashes_json, plan.block)) {
    return {
      error: REASON.PLAN_CHANGED_SINCE_APPROVAL,
      approvedHash,
      currentHash,
      approvedRunner: row.approved_runner ?? null,
      runner: plan?.runner ?? null,
    }
  }
  return { ok: true, hash: approvedHash, runner: plan.runner }
}

// ---- per-command approval (HO-843) ----
// Approve the run stores, beside the whole-artifact hash, one hash per command
// and a frame hash over everything else. An owner patch of exactly one
// command of a Task's approved plan (patchRunPlan) clears only that command's
// hash; the PIN re-approval of that command (approveGate) writes it back. Any
// other patch, a plan approved without per-command hashes, or any doubt
// clears every approval, and the plan needs full approval.
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const HASH_HEX = /^[0-9a-f]{64}$/

// The sha256 hex of each command's UTF-8 text, in order — byte-identical to
// farm/task_job.py command_hash_of().
export function commandHashesOf(block) {
  return block.commands.map((command) => sha256Hex(command))
}

// sha256 of the artifact's prose outside the block plus every block key but
// `commands` (domain/js/runPlan.js runPlanFrameText).
export function frameHashOf(artifact, block) {
  return sha256Hex(runPlanFrameText(artifact, block))
}

// The stored per-command hashes: an array of 64-hex strings or nulls, else
// null (absent, or anything malformed — read as "no per-command approval").
function parseCommandHashes(json) {
  if (json == null) return null
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  return parsed.every((h) => h === null || (typeof h === 'string' && HASH_HEX.test(h))) ? parsed : null
}

// True when no per-command hashes are stored (an approval from before them),
// or every stored one is approved and matches the plan's command.
function commandHashesApproved(json, block) {
  if (json == null) return true
  const stored = parseCommandHashes(json)
  if (!stored || !block || stored.length !== block.commands.length) return false
  const current = commandHashesOf(block)
  return stored.every((h, i) => h !== null && h === current[i])
}

function parseCommandPatch(json) {
  if (json == null) return null
  try {
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const selectCommandApproval = db.prepare(
  'SELECT approved_command_hashes_json, approved_frame_hash, command_patch_json FROM work_item WHERE id = ?',
)

// The owner patch in flight, as stored, or null.
export function commandPatchState(itemId) {
  return parseCommandPatch(selectCommandApproval.get(itemId)?.command_patch_json)
}

// HO-843: the one-command patch waiting for its PIN re-approval —
// {index, count, before, after, commandHash} — only when ALL of these hold:
// the patch is a one-command patch whose Run plan check passed; the plan on
// record is byte for byte the patched one; its frame hash is the approved
// one; and the stored hashes have exactly the plan's length, with only the
// patched command's null and every other equal to its command's hash.
// Otherwise null, and Approve the run needs full approval.
export function commandPatchOf(itemId, plan = currentRunPlan(itemId)) {
  const row = selectCommandApproval.get(itemId)
  const patch = parseCommandPatch(row?.command_patch_json)
  if (!patch || patch.mode !== 'command' || patch.checked !== true || !plan) return null
  if (plan.hash !== patch.patchedHash) return null
  const artifact = latestArtifact(itemId, RUN_PLAN_STEP_INDEX)
  if (!row.approved_frame_hash || frameHashOf(artifact, plan.block) !== row.approved_frame_hash) return null
  const stored = parseCommandHashes(row.approved_command_hashes_json)
  const k = patch.index
  if (!stored || stored.length !== plan.block.commands.length || !Number.isInteger(k) || k < 0 || k >= stored.length) return null
  const current = commandHashesOf(plan.block)
  if (stored[k] !== null || !stored.every((h, i) => i === k || h === current[i])) return null
  return { index: k, count: stored.length, before: String(patch.before ?? ''), after: plan.block.commands[k], commandHash: current[k] }
}

// HO-843: Run plan finished while an owner patch waited for its check. The
// farm (or the demo mock) must hand back the patched artifact byte for byte:
// then the patch is marked checked and goes on to Impact review and
// Preflight. { ok } (also when no patch waits), or { error } when the artifact
// came back changed — the caller fails the run.
export function settleCommandPatch(itemId, artifact) {
  const patch = commandPatchState(itemId)
  if (!patch || patch.checked === true) return { ok: true }
  if (typeof artifact !== 'string' || sha256Hex(artifact) !== patch.patchedHash) return { error: 'patched_plan_changed' }
  db.prepare("UPDATE work_item SET command_patch_json = ?, updated_at = datetime('now') WHERE id = ?").run(
    JSON.stringify({ ...patch, checked: true }),
    itemId,
  )
  return { ok: true }
}

// HO-843: an owner patch that failed its check, or a plan sent back to Run
// plan while one waited: every per-command approval and the patch go, so the
// next plan needs full approval. True when there was a patch to drop.
export function dropCommandPatch(itemId) {
  const row = selectCommandApproval.get(itemId)
  if (!row || (row.command_patch_json == null && row.approved_command_hashes_json == null)) return false
  db.prepare(
    "UPDATE work_item SET approved_command_hashes_json = NULL, approved_frame_hash = NULL, command_patch_json = NULL, updated_at = datetime('now') WHERE id = ?",
  ).run(itemId)
  return row.command_patch_json != null
}

// HO-843: the newest Approve the run approval's command index — set only for
// a per-command re-approval, so Execute may carry the passed commands before
// it (farm/task_job.py). Null after a full approval.
export function approvedCommandIndex(itemId) {
  const row = db
    .prepare("SELECT command_index FROM gate_decision WHERE item_id = ? AND step_index = ? AND decision = 'approved' ORDER BY id DESC LIMIT 1")
    .get(itemId, APPROVE_RUN_GATE_INDEX)
  return Number.isInteger(row?.command_index) ? row.command_index : null
}

// What dispatchJob sends the farm: the approved per-command hashes when the
// approval stored them (else nothing), and the carry marker only after a
// per-command approval.
export function approvedCommandFields(itemId) {
  const stored = parseCommandHashes(selectCommandApproval.get(itemId)?.approved_command_hashes_json)
  if (!stored) return {}
  const k = approvedCommandIndex(itemId)
  return { approved_command_hashes: stored, ...(k === null ? {} : { carry_through: k }) }
}

const COMMAND_MAX_CHARS = 2000
// HO-845: each per-command check stage as an event names it.
export const COMMAND_STAGE_LABELS = Object.freeze({ audit: 'contract audit', preflight: 'preflight', rehearsal: 'rehearsal' })
const PATCH_STEP_INDEXES = new Set([EXECUTE_STEP_INDEX, APPROVE_RUN_GATE_INDEX])

// HO-843: the owner's patch of one command of a Task's run plan — at Execute
// with no job running (on the approved plan), or at Approve the run (on the
// plan the card showed). `planHash` is that plan's hash; `index` is 0-based.
// The patched plan goes back to Run plan, where the farm re-checks it with no
// agent (its `requires`), then Impact review and Preflight run, and Approve
// the run asks for the PIN again.
//
// mode 'command': exactly one command differs from the stored per-command
// hashes, and the frame is unchanged — only that command's hash is cleared.
// mode 'full': anything else (a plan approved without per-command hashes, a
// second command patched before approval) — every hash is cleared.
// Returns { ok, mode, commandIndex, patchedHash } or { error, ... }. Never
// stores or logs anything for a command that looks like a literal secret.
export function patchRunPlan(id, { from, planHash, index, command } = {}, actor = 'You') {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (!approvesRunPlan(itemKindOf(it))) return { error: 'not_a_task' }
  if (from !== moveKeyOf(it)) return { error: 'stale_step' }
  if (isClosed(it) || isAbandoned(it) || !PATCH_STEP_INDEXES.has(it.cursor) || selectActiveRun.get(id)) return { error: 'not_patchable' }
  const plan = currentRunPlan(id)
  const artifact = latestArtifact(id, RUN_PLAN_STEP_INDEX)
  if (!plan || typeof artifact !== 'string') return { error: 'not_patchable' }
  const row = db.prepare('SELECT approved_plan_hash, approved_command_hashes_json, approved_frame_hash FROM work_item WHERE id = ?').get(id)
  if (it.cursor === EXECUTE_STEP_INDEX) {
    if (!row.approved_plan_hash) return { error: 'not_patchable' }
    if (planHash !== row.approved_plan_hash || approvedPlanCheck(id).error) return { error: 'run_plan_changed' }
  } else if (planHash !== plan.hash) {
    return { error: 'run_plan_changed' }
  }
  const count = plan.block.commands.length
  if (!Number.isInteger(index) || index < 0 || index >= count) return { error: 'bad_patch' }
  if (typeof command !== 'string' || !command.trim() || command.length > COMMAND_MAX_CHARS || /[\x00-\x1f\x7f]/.test(command)) {
    return { error: 'bad_patch' }
  }
  const before = plan.block.commands[index]
  if (command === before) return { error: 'no_change' }
  const shapes = literalSecrets(command)
  if (shapes.length) {
    addEvent(id, {
      who: actor,
      text: `could not patch command ${index + 1} of ${count}: it looks like a literal secret (${shapes.join(', ')}) — name secrets only as references like $GITHUB_TOKEN`,
      color: '#9C333E',
      initials: '✕',
    })
    notify()
    return { error: 'literal_secret', shapes }
  }
  const block = { ...plan.block, commands: plan.block.commands.map((c, i) => (i === index ? command : c)) }
  const patched = replaceRunPlan(artifact, block)
  const reread = extractRunPlan(patched)
  if (!reread || JSON.stringify(reread) !== JSON.stringify(block)) return { error: 'bad_patch' }
  const patchedHash = sha256Hex(patched)

  const stored = parseCommandHashes(row.approved_command_hashes_json)
  const newHashes = commandHashesOf(block)
  const differing = stored && stored.length === count ? newHashes.filter((h, i) => stored[i] !== h).length : -1
  const one = differing === 1 && row.approved_frame_hash != null && frameHashOf(patched, block) === row.approved_frame_hash
  const mode = one ? 'command' : 'full'
  const fields = one
    ? {
        approved_command_hashes_json: JSON.stringify(stored.map((h, i) => (i === index ? null : h))),
        approved_frame_hash: row.approved_frame_hash,
      }
    : { approved_command_hashes_json: null, approved_frame_hash: null }
  fields.command_patch_json = JSON.stringify({
    mode,
    index: one ? index : null,
    before: one ? before : null,
    after: one ? command : null,
    artifact: patched,
    baseHash: plan.hash,
    patchedHash,
    checked: false,
  })
  const note = one ? `patched command ${index + 1} of ${count}` : `patched command ${index + 1} of ${count} — the plan needs full approval`
  agentRunner.cancel(id, 'superseded')
  const moved = moveItem(id, { action: 'return', toKey: stepKeyAt(RUN_PLAN_STEP_INDEX), who: actor, note, fields, keepCommandHashes: true })
  if (moved.error) return moved
  // HO-845: the checks of any earlier patch never count for this one.
  supersedeCommandChecks(id)
  addEvent(id, {
    who: actor,
    text: one
      ? `patched command ${index + 1} of ${count} of the run plan — Run plan re-checks it, then Approve the run asks for the PIN for that command only`
      : `patched command ${index + 1} of ${count} of the run plan — Run plan re-checks it, then the whole plan needs approval again`,
    color: '#DFA200',
    initials: 'YOU',
  })
  notify()
  agentRunner.kick(id)
  return { ok: true, mode, commandIndex: one ? index : null, patchedHash }
}

// ---- Preflight (HO-837) ----
// The newest finished Preflight run of the item (a sub-step row never
// counts), with the plan hash it was dispatched with and its result.
const selectLatestPreflight = db.prepare(
  "SELECT id, plan_hash, preflight_json, rehearsal_json, ended_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' ORDER BY id DESC LIMIT 1",
)
const selectRunningDeploy = db.prepare(
  "SELECT target, tag, status FROM deploy_batch WHERE target = ? AND status IN ('publishing','deploying','verifying') ORDER BY id DESC LIMIT 1",
)

// A deploy of the repo's target running now, or null: a deploy queue batch
// publishing, deploying or verifying, or — for Horizon's own target — the
// deploy drain (through the registered block(now) hook, never deployDrain.js
// itself, which imports this module). Observe-only: the reverse of HZ-408's
// deploy_hold, which holds a deploy for a run.
export function runningDeployFor(repo, now = Date.now()) {
  const target = repo ? findTargetByRepo(repo) : null
  if (!target) return null
  const batch = selectRunningDeploy.get(target.key)
  if (batch) return { target: batch.target, tag: batch.tag ?? null, status: batch.status }
  if (target.key === 'horizon' && deployDrainProvider.block(now)) return { target: 'horizon', tag: null, status: 'draining' }
  return null
}

function parsePreflight(json) {
  try {
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.unmet) ? parsed : null
  } catch {
    return null
  }
}

// What the newest Preflight run says about `plan`: status 'missing' (no run,
// or none with a result — an item that reached the gate before the step
// existed), 'stale' (dispatched for another plan hash or runner), 'unmet' or
// 'passed'. A deploy running now is unmet too, whatever the run found.
export function preflightState(itemId, plan = currentRunPlan(itemId)) {
  const row = selectLatestPreflight.get(itemId, PREFLIGHT_STEP_INDEX)
  const result = row?.preflight_json ? parsePreflight(row.preflight_json) : null
  if (!row || !result) return { status: 'missing', unmet: [], runner: null, runUser: null, checkedAt: row?.ended_at ?? null, hash: row?.plan_hash ?? null }
  const base = { runner: result.runner ?? null, runUser: result.run_user ?? null, checkedAt: row.ended_at, hash: row.plan_hash ?? null }
  // A result with no runner is the stored "no result" (sanitizePreflight): unmet, never stale.
  if (!plan || row.plan_hash !== plan.hash || (result.runner != null && result.runner !== plan.runner)) {
    return { ...base, status: 'stale', unmet: [] }
  }
  const unmet = result.unmet.map((u) => ({ kind: String(u.kind), name: String(u.name), reason: String(u.reason) }))
  if (result.runner == null && unmet.length === 0) unmet.push({ kind: 'probe', name: 'preflight', reason: 'the result named no runner' })
  const repo = db.prepare('SELECT repo FROM work_item WHERE id = ?').get(itemId)?.repo ?? null
  const deploy = runningDeployFor(repo)
  if (deploy && !unmet.some((u) => u.kind === 'deploy')) {
    unmet.push({ kind: 'deploy', name: deploy.target, reason: `a deploy of ${deploy.target}${deploy.tag ? ` ${deploy.tag}` : ''} is ${deploy.status}` })
  }
  return { ...base, status: result.passed === true && unmet.length === 0 ? 'passed' : 'unmet', unmet }
}

// The card's copy of it: names and reasons only.
function preflightView(state) {
  return { status: state.status, unmet: state.unmet, runner: state.runner, runUser: state.runUser, checkedAt: state.checkedAt }
}

// The Approve the run bind: { ok } only when the newest Preflight passed for
// the plan on record; else the refusal the PIN gets.
export function preflightCheck(itemId, plan = currentRunPlan(itemId)) {
  const state = preflightState(itemId, plan)
  if (state.status === 'passed') return { ok: true }
  if (state.status === 'missing') return { error: 'preflight_missing' }
  if (state.status === 'stale') {
    return {
      error: 'preflight_stale',
      preflightHash: state.hash,
      currentHash: plan?.hash ?? null,
      preflightRunner: state.runner,
      runner: plan?.runner ?? null,
    }
  }
  return { error: 'preflight_unmet', unmet: state.unmet }
}

// ---- Rehearsal (HO-839) ----
// What the newest Preflight run's rehearsal says about `plan`: null when
// there is none for it (no run, a Preflight that found unmet items, a run
// from before HO-839, or one dispatched for another plan hash), else
// {clean, reason, scope, seconds, failures} — reason ids and labels only.
// Clean only when it ran clean for exactly this plan.
export function rehearsalView(itemId, plan = currentRunPlan(itemId)) {
  const row = selectLatestPreflight.get(itemId, PREFLIGHT_STEP_INDEX)
  if (!row?.rehearsal_json || !plan || row.plan_hash !== plan.hash) return null
  let parsed
  try {
    parsed = JSON.parse(row.rehearsal_json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const failures = Array.isArray(parsed.failures)
    ? parsed.failures.map((f) => ({ what: String(f?.what ?? ''), reason: String(f?.reason ?? ''), exit: Number.isInteger(f?.exit) ? f.exit : null }))
    : []
  const clean = parsed.clean === true && failures.length === 0
  return {
    clean,
    reason: clean ? null : String(parsed.reason ?? 'rehearsal_missing'),
    scope: parsed.scope === 'full' || parsed.scope === 'samples' ? parsed.scope : null,
    seconds: Number.isInteger(parsed.seconds) ? parsed.seconds : null,
    failures,
  }
}

// The Approve the run bind's second half: { ok } only when the plan on
// record rehearsed clean; else the refusal every approver gets.
export function rehearsalCheck(itemId, plan = currentRunPlan(itemId)) {
  const view = rehearsalView(itemId, plan)
  if (view?.clean === true) return { ok: true }
  return { error: 'rehearsal_not_clean', reason: view?.reason ?? null }
}

const PREFLIGHT_REFUSALS = {
  preflight_missing: 'Preflight has not run for this plan',
  preflight_stale: 'the plan changed since Preflight ran',
}

// ---- artifact version history (HZ-46) ----
// Every retained done+artifact attempt for a step, oldest first, each
// labelled (where one exists) with the feedback that drove it: the newest
// feedback row targeting this step's agent whose created_at falls between
// the previous attempt's end and this attempt's start. A heuristic, not a
// guarantee — feedback.target records an agent name, not a step_index, so
// two steps run by the same agent could in rare cases cross-attribute.
const selectDoneAttempts = db.prepare(
  "SELECT attempt, started_at, ended_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' AND artifact IS NOT NULL ORDER BY attempt ASC",
)
const selectDrivingFeedback = db.prepare(
  'SELECT message FROM feedback WHERE item_id = ? AND target = ? AND created_at > ? AND created_at <= ? ORDER BY created_at DESC LIMIT 1',
)

// HZ-540: `substepId` lists that sub-step's attempts at the step instead.
export function listStepAttempts(itemId, stepIndex, substepId = null) {
  const agent = STEPS[stepIndex]?.agent || ''
  const rows =
    substepId == null
      ? selectDoneAttempts.all(itemId, stepIndex)
      : substepDoneRuns(itemId, stepIndex, substepId)
          .filter((row) => row.artifact != null)
          .sort((a, b) => a.attempt - b.attempt)
  return rows.map((row, i) => {
    const since = i > 0 ? rows[i - 1].ended_at : '0000-01-01 00:00:00'
    const feedback = agent ? (selectDrivingFeedback.get(itemId, agent, since, row.started_at)?.message ?? null) : null
    return { attempt: row.attempt, startedAt: row.started_at, endedAt: row.ended_at, feedback }
  })
}

// `id` rides along so the UI can tail the run's live log (HZ-5).
const selectActiveRun = db.prepare(
  "SELECT id, step_index, attempt, started_at FROM step_run WHERE item_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
)
// HZ-1078: itemView's activeRun also carries when the farm started it, so the
// Board's usual-time hint counts from the run's start, not from its dispatch.
const selectActiveRunForView = db.prepare(
  "SELECT id, step_index, attempt, started_at, agent_started_at FROM step_run WHERE item_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
)

// The highest implement attempt the item has stored, whatever became of it.
// The item page shows the attempts timeline from attempt 2 on; a pause or a
// cancelled run must never take it away again (owner, 4 Dec: LS-246, whose
// four attempts were all cancelled, lost its timeline when paused).
const selectImplementAttempts = db.prepare('SELECT MAX(attempt) AS n FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL')

// Only from attempt 2, when there is a timeline to keep. Absent otherwise, so
// the payload of every item with one attempt or none is unchanged.
function implementAttemptFields(itemId) {
  const n = selectImplementAttempts.get(itemId, IMPLEMENT_STEP_INDEX)?.n ?? 0
  return n >= 2 ? { implementAttempts: n } : {}
}

// The attempt the next dispatch of a step records, moved out of the
// orchestrator's kick() unchanged (HZ-389) so /reject can name it in its
// answer and the two never disagree. HZ-321: a run a self-deploy stopped was
// never a finished attempt, so its redispatch keeps that run's attempt and
// auto-retry count. HZ-346: nor is a run a rule blocked — the block does not
// use up an attempt. A pure read: nothing is written.
const selectLastStepRun = db.prepare(
  'SELECT attempt, auto_retry_count, deploy_interrupted, rule_blocked, usage_limit_hit FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL ORDER BY id DESC LIMIT 1',
)
const selectNextAttempt = db.prepare('SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL')
// HO-850: a sub-step's runs count their own attempts, 1, 2, … — the artifact
// routes find a sub-step round by its attempt (app.js). Read by sub-step id
// and filtered to the anchor here, as substepDoneRuns does.
const selectSubstepAttemptRuns = db.prepare(
  'SELECT step_index, attempt, auto_retry_count, deploy_interrupted, rule_blocked, usage_limit_hit FROM step_run WHERE item_id = ? AND substep_id = ? ORDER BY id',
)

export function nextStepAttempt(id, stepIndex, substepId = null) {
  const subRuns = substepId == null ? null : selectSubstepAttemptRuns.all(id, substepId).filter((row) => row.step_index === stepIndex)
  const last = subRuns ? subRuns.at(-1) : selectLastStepRun.get(id, stepIndex)
  // HZ-422: nor is a run a usage limit stopped — it re-runs on the next model.
  const keepsAttempt = last?.deploy_interrupted === 1 || last?.rule_blocked === 1 || last?.usage_limit_hit === 1
  const next = () => (subRuns ? Math.max(0, ...subRuns.map((row) => row.attempt)) + 1 : selectNextAttempt.get(id, stepIndex).n)
  return {
    attempt: keepsAttempt ? last.attempt : next(),
    keepsAttempt,
    autoRetryCount: keepsAttempt ? last.auto_retry_count : null,
  }
}

// ---- usage limits (HZ-422) ----
// The ledger of models seen usage-limited (model_limit) and the item-level
// wait for when every model a step may run on is limited. Times are ISO-8601
// UTC strings, compared in JS with Date.parse so a test's fake clock drives them.

const upsertModelLimit = db.prepare(
  `INSERT INTO model_limit (model, provider, reset_at, note, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
   ON CONFLICT(model) DO UPDATE SET provider = excluded.provider, reset_at = excluded.reset_at, note = excluded.note, updated_at = excluded.updated_at`,
)
const selectModelLimits = db.prepare('SELECT model, reset_at FROM model_limit')

export function markModelLimited(provider, model, resetAtIso, note = null) {
  upsertModelLimit.run(model, provider, resetAtIso, note)
}

// model id -> reset in epoch ms, for every limit still active at nowMs.
// HZ-1046: when each model last finished a step, as a Map from
// "<provider>:<model>" to an ISO time. Farm health's Agent models table.
const selectLastRunByModel = db.prepare(
  "SELECT provider, model, MAX(ended_at) AS at FROM step_run WHERE status = 'done' AND model IS NOT NULL GROUP BY provider, model",
)

export function lastRunByModel() {
  const out = new Map()
  for (const row of selectLastRunByModel.all()) {
    if (typeof row.provider !== 'string' || typeof row.at !== 'string') continue
    const ms = msOf(row.at)
    if (Number.isFinite(ms)) out.set(`${row.provider}:${row.model}`, new Date(ms).toISOString())
  }
  return out
}

export function activeModelLimits(nowMs) {
  const limits = new Map()
  for (const row of selectModelLimits.all()) {
    const at = Date.parse(row.reset_at)
    if (at > nowMs) limits.set(row.model, at)
  }
  return limits
}

// HZ-713: a hand release of a usage wait drops these models' limits. The
// ledger is shared, so every item's next dispatch sees them free again. Only
// models named here are touched; returns the rows removed.
export function clearModelLimits(models) {
  const unique = [...new Set(models.filter(Boolean))]
  if (unique.length === 0) return 0
  return db.prepare(`DELETE FROM model_limit WHERE model IN (${unique.map(() => '?').join(', ')})`).run(...unique).changes
}

export function setUsageWait(id, untilIso) {
  db.prepare(`UPDATE work_item SET usage_wait_until = ?, ${touch} WHERE id = ?`).run(untilIso, id)
}

export function listUsageWaits() {
  return db.prepare('SELECT id, usage_wait_until FROM work_item WHERE usage_wait_until IS NOT NULL').all()
}

// Folds the farm's cached {state, reason} onto an active run (HZ-54). No
// entry for this run — mock mode, an old/unreachable farm, or a poll that
// simply hasn't landed yet — defaults to 'running', i.e. today's behavior.
function withRunState(activeRun) {
  if (!activeRun) return null
  const cached = runStateProvider()[String(activeRun.id)]
  // HZ-1079: a queued run's place in its farm lane (how many runs are ahead).
  const position = Number.isInteger(cached?.position) && cached.position >= 0 ? cached.position : null
  // HZ-1078: `hold` names why farmd holds a queued run (check_capacity).
  return { ...activeRun, state: cached?.state || 'running', reason: cached?.reason || null, position, hold: cached?.hold || null }
}

// ---- Farm health (HZ-563), read-only ----
const selectActiveRunsForHealth = db.prepare(
  "SELECT id, item_id, step_index, started_at FROM step_run WHERE status = 'active' ORDER BY started_at, id",
)
const selectLiveDeploysSince = db.prepare(
  'SELECT target, tag, live_at FROM deploy_batch WHERE live_at IS NOT NULL AND live_at >= ? ORDER BY live_at DESC LIMIT 20',
)

// Every active run with the farm's cached queued/running state folded on.
export function listActiveRunsWithState() {
  return selectActiveRunsForHealth.all().map(withRunState)
}

// Deploys that went live at or after `sinceSql` (SQLite datetime form), newest first.
export function listLiveDeploysSince(sinceSql) {
  return selectLiveDeploysSince.all(sinceSql)
}

// ---- dependencies (HZ-78) ----
// item_id is held by the depends_on_id rows it names (see domain/js/lifecycle.js
// holdingBlockers). HZ-467: a change item plans freely and waits only from
// implement on, until each blocker has merged (merged_at) or closed; other
// kinds wait on every step until each blocker closes. Enforced at dispatch
// time in orchestrator.js's runnable() — the same gate that already decides
// dispatch — via blockersOf below; the API-facing `blocked` field here is
// read-only reporting of that same derived state, not a second source of truth.

const selectBlockers = db.prepare(
  `SELECT w.* FROM work_item_dependency d JOIN work_item w ON w.id = d.depends_on_id WHERE d.item_id = ? ORDER BY d.depends_on_id`,
)
const selectDependents = db.prepare(
  `SELECT w.* FROM work_item_dependency d JOIN work_item w ON w.id = d.item_id WHERE d.depends_on_id = ? ORDER BY d.item_id`,
)
const selectDependentIds = db.prepare('SELECT item_id FROM work_item_dependency WHERE depends_on_id = ?')
const selectDependsOnIds = db.prepare('SELECT depends_on_id FROM work_item_dependency WHERE item_id = ?')
const selectCursorKind = db.prepare('SELECT cursor, kind FROM work_item WHERE id = ?')

// Exported so the orchestrator can gate dispatch on the same derived state
// this module reports through listItems() — never two separate checks.
export function blockersOf(id) {
  return selectBlockers.all(id)
}

// DFS over the dependency graph starting at dependsOnId, following its own
// "depends on" edges. Reaching `id` means dependsOnId already (directly or
// transitively) depends on id, so adding id -> dependsOnId would close a
// cycle. Called BEFORE any write in addDependency — fail closed, no graph
// that can deadlock dispatch is ever persisted.
function wouldCycle(id, dependsOnId) {
  const seen = new Set()
  const stack = [dependsOnId]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === id) return true
    if (seen.has(cur)) continue
    seen.add(cur)
    for (const row of selectDependsOnIds.all(cur)) stack.push(row.depends_on_id)
  }
  return false
}

// HZ-469: the open items (not closed, not abandoned) that depend on any of
// `itemIds`, as {id, dependsOn}. The deploy queue closes a batch's window
// early when one is waiting on a member.
export function openDependentsOfAny(itemIds) {
  const found = []
  for (const dependsOn of itemIds) {
    for (const row of selectDependents.all(dependsOn)) {
      if (!isClosed(row) && !isAbandoned(row)) found.push({ id: row.id, dependsOn })
    }
  }
  return found
}

// HZ-604: which of `ids` are finished, as {id, state: 'closed'|'abandoned'}.
// farmd's hourly clean-up reaps only these items' worktrees. Its dirs are
// lowercased (workspace_path), so the match ignores case. Open and unknown ids
// are left out, so a worktree the server can't vouch for is never reaped.
// Abandoned wins over closed.
export function finishedItems(ids) {
  if (ids.length === 0) return []
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))]
  const rows = db
    .prepare(
      `SELECT id, cursor, kind, abandoned_at FROM work_item WHERE lower(id) IN (${wanted.map(() => '?').join(', ')}) ORDER BY id`,
    )
    .all(...wanted)
  const found = []
  for (const row of rows) {
    if (isAbandoned(row)) found.push({ id: row.id, state: 'abandoned' })
    else if (isClosed(row)) found.push({ id: row.id, state: 'closed' })
  }
  // HZ-641: an item the account purge deleted reads as abandoned.
  const purged = db
    .prepare(`SELECT id FROM purged_item WHERE lower(id) IN (${wanted.map(() => '?').join(', ')}) ORDER BY id`)
    .all(...wanted)
  for (const row of purged) {
    if (!found.some((f) => f.id.toLowerCase() === row.id.toLowerCase())) found.push({ id: row.id, state: 'abandoned' })
  }
  return found
}

// HZ-591: open items in `repo` that may merge soon — at Accept the code, or
// with a running premerge gate action — other than `excludeIds` (a deploy
// batch's own members). The deploy queue keeps a batch's window open only
// while one exists. `cursor` is a global STEPS index, so only change items can
// sit at ACCEPT_GATE_INDEX. A premerge normally runs while the item is still
// at Accept, so that clause is belt-and-braces. Paused items still count;
// closed and abandoned ones don't. An item that merged but hasn't joined yet
// is past Accept and doesn't count; join() runs right after the merge.
const selectComingToDeploy = db.prepare(`
  SELECT w.id, w.cursor, w.kind, w.abandoned_at FROM work_item w
   WHERE w.repo = ? AND (w.cursor = ? OR EXISTS (
     SELECT 1 FROM gate_action g WHERE g.item_id = w.id AND g.kind = 'premerge' AND g.state = 'running'))
   ORDER BY w.id`)

export function itemsComingToDeploy(repo, excludeIds = []) {
  const excluded = new Set(excludeIds)
  return selectComingToDeploy
    .all(repo, ACCEPT_GATE_INDEX)
    .filter((row) => !excluded.has(row.id) && !isClosed(row) && !isAbandoned(row))
    .map((row) => ({ id: row.id }))
}

// HZ-313: the same check addDependency runs, for split.js to refuse a plan
// whose already-filed upstream item now depends on this one.
export function wouldCycleBetween(id, dependsOnId) {
  return wouldCycle(id, dependsOnId)
}

// HZ-685: whether `id` depends directly on `dependsOnId`.
export function hasDependency(id, dependsOnId) {
  return !!db.prepare('SELECT 1 FROM work_item_dependency WHERE item_id = ? AND depends_on_id = ?').get(id, dependsOnId)
}

// `blocked` says whether the item is held at its current step. `blockedBy`
// lists every edge to a blocker that has not closed, held or not, so each one
// can still be seen and removed; `merged` marks a blocker whose PR is on main.
// `row` (cursor, kind) saves a read when the caller already has it.
function dependencyFields(id, row = selectCursorKind.get(id)) {
  const blockers = blockersOf(id)
  const dependents = selectDependents.all(id)
  return {
    // HZ-731: a blocking ask holding the start step holds the item too, so the
    // board shows it Blocked; startHold names the ask or item it waits for.
    blocked: row ? holdingBlockers(row, blockers).length > 0 || !!startHoldOf({ id, ...row }) : false,
    blockedByAbandoned: isBlockedByAbandoned(blockers),
    blockedBy: blockers
      .filter((b) => !isClosed(b))
      .map((b) => ({ id: b.id, title: b.title, abandoned: isAbandoned(b), merged: !!b.merged_at })),
    dependents: dependents
      .filter((d) => !isClosed(d))
      .map((d) => ({ id: d.id, title: d.title, abandoned: isAbandoned(d) })),
  }
}

// HZ-379: who filed this item and what this item filed (server/src/spawn.js
// writes item_spawn). Every filed child is listed, open or closed, so the
// parent's page keeps the whole record; read here, not in spawn.js, because
// spawn.js imports this module.
//
// HZ-987: membership is item_spawn's `filed` rows UNION plan_member's rows.
// The merge rule, in all three statements below: a plan_member row for a
// (parent, item) pair wins over the item_spawn row for the same pair, so each
// item comes back once and a filed child can be unlinked. `spawnedBy` is the
// item's live parent — an `unlinked` row is never one — so planProgress.js
// counts current members only. Rows with an item_spawn row keep its order
// (the first filed parent wins, as before); member-only rows follow by id.
const memberOverrides = 'EXISTS (SELECT 1 FROM plan_member m WHERE m.plan_id = s.parent_id AND m.item_id = s.child_id)'
const spawnOrderOf = (m) =>
  `(SELECT MIN(s.id) FROM item_spawn s WHERE s.parent_id = ${m}.plan_id AND s.child_id = ${m}.item_id AND s.status = 'filed')`
const selectSpawnedBy = db.prepare(`
  SELECT w.id, w.title, w.desc, w.kind, w.metric, w.guardrails FROM (
    SELECT s.parent_id AS parent_id, s.id AS spawn_ord, 0 AS member_ord FROM item_spawn s
     WHERE s.child_id = ? AND s.status = 'filed' AND NOT ${memberOverrides}
    UNION ALL
    SELECT m.plan_id, ${spawnOrderOf('m')}, m.id FROM plan_member m WHERE m.item_id = ? AND m.state = 'linked'
  ) p JOIN work_item w ON w.id = p.parent_id
   ORDER BY p.spawn_ord IS NULL, p.spawn_ord, p.member_ord LIMIT 1`)
const selectSpawned = db.prepare(`
  SELECT w.*, p.member_state, p.spawn_ord FROM (
    SELECT s.child_id AS child_id, s.id AS spawn_ord, 0 AS member_ord, 'filed' AS member_state FROM item_spawn s
     WHERE s.parent_id = ? AND s.status = 'filed' AND NOT ${memberOverrides}
    UNION ALL
    SELECT m.item_id, ${spawnOrderOf('m')}, m.id, m.state FROM plan_member m WHERE m.plan_id = ?
  ) p JOIN work_item w ON w.id = p.child_id
   ORDER BY p.spawn_ord IS NULL, p.spawn_ord, p.member_ord`)

// HZ-987: `filed` (spawned by the Plan's filing — a filed child linked again
// by hand stays `filed`), `linked` (added by hand) or `unlinked` (left the
// Plan; the item itself is unchanged). `held` is the design's fourth state, a
// draft held back at filing with no key yet; no item row carries it, so it is
// never derived here — HZ-991 lists held drafts apart, as `heldDrafts`.
function memberStateOf(row) {
  if (row.member_state === 'unlinked') return 'unlinked'
  return row.member_state === 'linked' && row.spawn_ord == null ? 'linked' : 'filed'
}

// HZ-991: `heldDrafts` (heldDrafts below) only on a Plan with held drafts, so
// every other item's view is unchanged. `spawned` stays real keys only, so
// planProgress never counts a held draft.
export function spawnFields(id) {
  const parent = selectSpawnedBy.get(id, id)
  const held = heldDrafts(id)
  return {
    spawnedBy: parent ? { id: parent.id, title: parent.title } : null,
    spawned: selectSpawned
      .all(id, id)
      .map((c) => ({ id: c.id, title: c.title, closed: isClosed(c), abandoned: isAbandoned(c), memberState: memberStateOf(c) })),
    ...(held.length ? { heldDrafts: held } : {}),
  }
}

// HZ-987: the item's live parent's current metric and guardrails, read from
// its work_item row (never filedText's frozen shared_guardrails), or null —
// for GET /api/items/:id/parent-criteria, the item page's Plan column. Not on
// the item view, so the board never copies a Plan's text onto every child.
export function parentCriteria(id) {
  const parent = selectSpawnedBy.get(id, id)
  return parent ? { id: parent.id, title: parent.title, metric: parent.metric ?? '', guardrails: parent.guardrails ?? '' } : null
}

// HZ-996: the item's parent Plan as { id, title, outcome }, or null — for a
// "Design the screens" run's task (orchestrator.js designTaskFields). A parent
// that is not a Plan (a Task that filed the item) gives null. Read only.
const PLAN_KIND = STEPS[PLAN_DRAFT_STEP_INDEX].itemKind

export function spawnParentPlan(id) {
  const parent = selectSpawnedBy.get(id, id)
  if (!parent || itemKindOf(parent) !== PLAN_KIND) return null
  return { id: parent.id, title: parent.title ?? '', outcome: parent.desc ?? '' }
}

// HZ-547: every item that filed at least one item (a Plan or a Task), open or
// closed, keyed by id — for planProgress.js. Read-only, like spawnFields.
// HZ-987: plus every Plan with a linked member, so a shell Plan is counted.
const selectSpawnParents = db.prepare(`
  SELECT w.* FROM work_item w
   WHERE w.id IN (SELECT parent_id FROM item_spawn WHERE status = 'filed'
                  UNION SELECT plan_id FROM plan_member WHERE state = 'linked')`)

export function spawnParents() {
  return new Map(
    selectSpawnParents
      .all()
      .map((row) => [row.id, { id: row.id, kind: itemKindOf(row), title: row.title, closed: isClosed(row) }]),
  )
}

// HZ-987: link and unlink a Plan member (app.js's /api/items/:id/members
// routes, both behind humanAuthorized). Each writes plan_member only — never
// item_spawn, plan_draft or the member's work_item row — plus one event on the
// Plan. { ok, member } or { error, status }.
const selectMember = db.prepare('SELECT * FROM plan_member WHERE plan_id = ? AND item_id = ?')
const selectFiledSpawn = db.prepare("SELECT 1 FROM item_spawn WHERE parent_id = ? AND child_id = ? AND status = 'filed' LIMIT 1")
const upsertMember = db.prepare(`
  INSERT INTO plan_member (plan_id, item_id, state, created_by, updated_by) VALUES (@planId, @itemId, @state, @actor, @actor)
  ON CONFLICT (plan_id, item_id) DO UPDATE SET state = excluded.state, updated_by = excluded.updated_by, updated_at = datetime('now')`)
const memberView = (planId, itemId, state) => ({ planId, itemId, state })

// Plan and member must share a project: an item in another project answers
// like an unknown one, so a member who can see the Plan never reaches it.
function memberPair(planId, itemId) {
  const plan = selectItemRow.get(planId)
  if (!plan) return { error: 'not_found', status: 404 }
  if (itemKindOf(plan) !== 'plan') return { error: 'not_a_plan', status: 422 }
  const item = selectItemRow.get(itemId)
  if (!item || item.project_id !== plan.project_id) return { error: 'not_found', status: 404 }
  return { plan, item }
}

export function linkPlanMember(planId, itemId, actor) {
  const pair = memberPair(planId, itemId)
  if (pair.error) return pair
  if (planId === itemId) return { error: 'self_link', status: 422 }
  if (itemKindOf(pair.item) === 'plan') return { error: 'member_is_plan', status: 422 }
  return db.transaction(() => {
    const parent = selectSpawnedBy.get(itemId, itemId)
    if (parent && parent.id !== planId) return { error: 'has_parent', status: 409, parentId: parent.id }
    // Already a live member (filed, or linked by hand): nothing to write.
    if (parent) return { ok: true, alreadyMember: true, member: memberView(planId, itemId, 'linked') }
    upsertMember.run({ planId, itemId, state: 'linked', actor })
    addEvent(planId, { who: actor, text: `linked ${itemId} to this Plan`, color: '#2E6CB2', initials: 'HZ' })
    return { ok: true, member: memberView(planId, itemId, 'linked') }
  })()
}

export function unlinkPlanMember(planId, itemId, actor) {
  const pair = memberPair(planId, itemId)
  if (pair.error) return pair
  return db.transaction(() => {
    const row = selectMember.get(planId, itemId)
    if (!row && !selectFiledSpawn.get(planId, itemId)) return { error: 'not_member', status: 404 }
    if (row?.state === 'unlinked') return { ok: true, member: memberView(planId, itemId, 'unlinked') }
    upsertMember.run({ planId, itemId, state: 'unlinked', actor })
    addEvent(planId, { who: actor, text: `unlinked ${itemId} from this Plan (the item is unchanged)`, color: '#8C8C8E', initials: 'HZ' })
    return { ok: true, member: memberView(planId, itemId, 'unlinked') }
  })()
}

// ---- HZ-991: held drafts ----
// A Plan's drafts that its newest Approve & file approval did not file now
// (plan_hold, db.js). planFiling.js decides which drafts are held and why;
// this module stores and reads the rows, so the item view can list them.

// The request key of a Plan's filing rows in item_spawn: one row per draft,
// seq = n. Declared here, where the hold reads join it; planDraft.js
// re-exports it for planFiling.js and spawn.js's caller.
export const PLAN_FILE_KEY = 'plan-file'

const selectFileApprovalId = db.prepare(
  "SELECT id FROM gate_decision WHERE item_id = ? AND step_index = ? AND decision = 'approved' ORDER BY id DESC LIMIT 1",
)
// The id of the Plan's newest Approve & file approval (gate_decision), or null.
export function fileApprovalId(planId) {
  return selectFileApprovalId.get(planId, APPROVE_FILE_GATE_INDEX)?.id ?? null
}

const insertHoldRow = db.prepare(`
  INSERT INTO plan_hold (plan_id, approval_id, seq, draft_version, repo, project_id, reason, state, created_by)
  VALUES (@planId, @approvalId, @seq, @draftVersion, @repo, @projectId, @reason, @state, @actor)`)
// Appends one `held` row per hold ({ seq, draftVersion, repo, projectId,
// reason }) under `approvalId`.
export function insertPlanHolds(planId, approvalId, holds, actor) {
  for (const hold of holds) {
    insertHoldRow.run({ planId, approvalId, actor, state: 'held', ...hold, projectId: hold.projectId ?? null })
  }
}

const selectHasHold = db.prepare('SELECT 1 FROM plan_hold WHERE plan_id = ? LIMIT 1')
const selectDraftHead = db.prepare('SELECT version, doc_json FROM plan_draft WHERE item_id = ? ORDER BY version DESC LIMIT 1')
const selectHoldsAt = db.prepare(`
  SELECT h.*, EXISTS (SELECT 1 FROM item_spawn s WHERE s.parent_id = h.plan_id AND s.request_key = @key AND s.seq = h.seq AND s.status = 'filed') AS filed
    FROM plan_hold h
   WHERE h.plan_id = @planId AND h.approval_id IS @approvalId AND h.draft_version = @version
     AND h.id = (SELECT MAX(x.id) FROM plan_hold x
                  WHERE x.plan_id = h.plan_id AND x.approval_id IS h.approval_id AND x.draft_version = h.draft_version AND x.seq = h.seq)
   ORDER BY h.seq`)

// The Plan's holds as they stand: the newest row per seq under its newest
// Approve & file approval and its current draft version — so a re-approval,
// or a send-back that re-versions the draft, leaves older holds behind. Each
// row carries `filed` (1 once a filing filed that seq); without
// `includeFiled` those are left out, as a filed draft is held no more.
export function currentHolds(planId, { includeFiled = false } = {}) {
  if (!selectHasHold.get(planId)) return []
  const head = selectDraftHead.get(planId)
  if (!head) return []
  const rows = selectHoldsAt.all({ planId, approvalId: fileApprovalId(planId), version: head.version, key: PLAN_FILE_KEY })
  return includeFiled ? rows : rows.filter((row) => !row.filed)
}

const selectProjectName = db.prepare('SELECT name FROM project WHERE id = ?')
// A project's name, or null.
export function projectNameOf(projectId) {
  return projectId == null ? null : (selectProjectName.get(projectId)?.name ?? null)
}
const selectPlanFiledKeys = db.prepare(
  "SELECT seq, child_id FROM item_spawn WHERE parent_id = ? AND request_key = ? AND status = 'filed' AND child_id IS NOT NULL",
)

// The Plan's held drafts for its item list, in draft order: { draft ('#4'),
// seq, title, repo, dependsOn (each `#n` already filed shown as its key),
// reason, state ('held' | 'handed_off'), handedOffAt, projectId,
// projectName }. projectId names the other project an other-project draft is
// held for. [] for any item without holds.
export function heldDrafts(planId) {
  const holds = currentHolds(planId)
  if (holds.length === 0) return []
  const head = selectDraftHead.get(planId)
  const drafts = new Map(JSON.parse(head.doc_json).items.map((d) => [d.id, d]))
  const keys = new Map(selectPlanFiledKeys.all(planId, PLAN_FILE_KEY).map((row) => [`#${row.seq}`, row.child_id]))
  return holds.map((hold) => {
    const draft = drafts.get(`#${hold.seq}`)
    return {
      draft: `#${hold.seq}`,
      seq: hold.seq,
      title: draft?.title ?? '',
      repo: hold.repo,
      dependsOn: (draft?.depends_on ?? []).map((dep) => (keys.has(dep) ? `${dep} → ${keys.get(dep)}` : dep)),
      reason: hold.reason,
      state: hold.state,
      handedOffAt: hold.state === 'handed_off' ? hold.created_at : null,
      projectId: hold.project_id ?? null,
      projectName: projectNameOf(hold.project_id),
    }
  })
}

// Hands an other-project held draft on to that project: appends a
// `handed_off` row, and its Plans' agents are offered it (handedOffTo). Never
// files anything there. `mayReach(projectId)` says whether the actor may see
// that project: a draft's text is never offered into a project its sender
// can't see. { ok, draft, projectId } (alreadyHandedOff on a repeat) or
// { error: 'not_held' | 'not_other_project' | 'not_a_project_member' }.
export function handOffHeld(planId, seq, actor, { mayReach = () => true } = {}) {
  return db.transaction(() => {
    const hold = currentHolds(planId).find((row) => row.seq === seq)
    if (!hold) return { error: 'not_held' }
    if (hold.reason !== 'other_project' || hold.project_id == null) return { error: 'not_other_project' }
    if (!mayReach(hold.project_id)) return { error: 'not_a_project_member' }
    const result = { ok: true, draft: `#${seq}`, projectId: hold.project_id }
    if (hold.state === 'handed_off') return { ...result, alreadyHandedOff: true }
    insertHoldRow.run({
      planId,
      approvalId: hold.approval_id,
      seq,
      draftVersion: hold.draft_version,
      repo: hold.repo,
      projectId: hold.project_id,
      reason: hold.reason,
      state: 'handed_off',
      actor,
    })
    const project = selectProjectName.get(hold.project_id)?.name ?? `project ${hold.project_id}`
    addEvent(planId, { who: actor, text: `handed off held draft #${seq} to ${project} — nothing was filed there`, color: '#2E6CB2', initials: 'HZ' })
    return result
  })()
}

// The most drafts handed off to one project that a Plan agent is offered.
export const HANDED_OFF_CAP = 20
const selectHandedOff = db.prepare(
  "SELECT DISTINCT plan_id FROM plan_hold WHERE project_id = ? AND state = 'handed_off' ORDER BY plan_id",
)
const selectDraftAt = db.prepare('SELECT doc_json FROM plan_draft WHERE item_id = ? AND version = ?')

// Every draft other Plans hold for `projectId` and handed off, still held:
// [{ plan, draft, title, outcome, repo }], at most HANDED_OFF_CAP — what that
// project's Plan agents are offered (orchestrator.planScopeField). Title,
// outcome and repo only.
export function handedOffTo(projectId) {
  if (projectId == null) return []
  const out = []
  for (const { plan_id: plan } of selectHandedOff.all(projectId)) {
    for (const hold of currentHolds(plan)) {
      if (hold.state !== 'handed_off' || hold.project_id !== projectId) continue
      const row = selectDraftAt.get(plan, hold.draft_version)
      const draft = row ? JSON.parse(row.doc_json).items.find((d) => d.id === `#${hold.seq}`) : null
      out.push({ plan, draft: `#${hold.seq}`, title: draft?.title ?? '', outcome: draft?.outcome ?? '', repo: hold.repo })
      if (out.length >= HANDED_OFF_CAP) return out
    }
  }
  return out
}

// Wakes every item that names `id` as a blocker — called once `id` has
// merged (markMerged) or actually closed, from every place isClosed can flip
// false -> true (approveGate, approveGateFromGithub, and upsertFromGithub's
// GitHub-close sync). kick() itself re-checks runnable() (which re-checks
// blockersOf), so a dependent with a second still-open blocker safely no-ops
// here, and a second wake for the same blocker is harmless.
function wakeDependents(id) {
  for (const row of selectDependentIds.all(id)) {
    releaseRuleBlockIfSatisfied(row.item_id)
    agentRunner.kick(row.item_id)
  }
  // HZ-731: an item whose blocking ask filed `id` waits on it even with the
  // dependency edge removed; kick() re-checks, so a second kick is harmless.
  for (const holderId of askHolderIds(id)) agentRunner.kick(holderId)
}

// HZ-731: the blocking ask that holds `row` (id, cursor, kind) at Implement or
// Execute, or null (domain/js/lifecycle.js askStartHold). The orchestrator
// gates dispatch on this and the snapshot reports it — one derivation.
export function startHoldOf(row) {
  return askStartHold(row, startCheckAsks(row.id))
}

function parentClosedAskFields(itemId) {
  const closed = parentClosedAsks(itemId)
  return closed.length ? { parentClosedAsks: closed } : {}
}

function startHoldFields(row) {
  const startHold = startHoldOf(row)
  return startHold ? { startHold } : {}
}

// HZ-802: what holds `row` (a work_item row) at its step that no dispatch can
// clear, as { kind, message, itemId? }, or null. The orchestrator's runnable()
// is this returning null (plus the farm, project and step checks), and Restart
// and the page read the same answer, so they never disagree. `inFlight` keeps
// only what a run already in flight is held to: a blocking ask and a stale
// run plan hold a new dispatch only.
export function dispatchHold(row, { inFlight = false } = {}) {
  if (row.paused) return { kind: 'paused', message: 'Paused. Resume the item first.' }
  // HZ-346: a run stopped on a rule holds the item until it is released.
  if (row.rule_block_json) return { kind: 'rule_block', message: 'Stopped on a rule. Resume it or send it back.' }
  const [blocker] = holdingBlockers(row, blockersOf(row.id))
  if (blocker) {
    const state = isAbandoned(blocker) ? ', abandoned' : ''
    return { kind: 'blocked_by', message: `Blocked by ${blocker.id} (${blocker.title}${state})`, itemId: blocker.id }
  }
  if (inFlight) return null
  const hold = startHoldOf(row)
  if (hold) {
    return hold.filedItem
      ? { kind: 'held_by_ask', message: `Held by ask: ${hold.title} → ${hold.filedItem.id}, open`, itemId: hold.filedItem.id }
      : { kind: 'held_by_ask', message: `Held by ask: ${hold.title}, open. File it or dismiss it.` }
  }
  // HZ-384: Execute runs only the plan a human approved. A plan changed since
  // then waits here for re-approval, before any run row is written.
  if (row.cursor === EXECUTE_STEP_INDEX && approvedPlanCheck(row.id).error === REASON.PLAN_CHANGED_SINCE_APPROVAL) {
    return { kind: 'needs_reapproval', message: 'Needs re-approval: the run plan changed since it was approved. Send it back to Run plan.' }
  }
  return mainRedHold(row)
}

// HZ-1074: a new implement dispatch waits while its own repo's main is red
// (mainChecks.js), unless the owner released that red commit's hold for this
// item or the repo. Only the item's repo is read, and only a new dispatch is
// held — dispatchHold returns before this for a run in flight.
function mainRedHold(row) {
  if (row.cursor !== IMPLEMENT_STEP_INDEX || !row.repo) return null
  const red = mainRedOf(row.repo)
  if (!red || mainHoldReleased(row.id, row.repo, red.sha)) return null
  return {
    kind: 'main_red',
    message: `main is red at ${red.sha.slice(0, 7)}: ${mainRedText(red)}`,
    repo: row.repo,
    sha: red.sha,
    failingTests: red.failingTests,
    failingCheck: red.failingCheck,
    since: red.since,
  }
}

// The failing tests, or the failing command when the failure named none.
export function mainRedText({ failingTests = [], failingCheck = null }) {
  if (failingTests.length === 0) return failingCheck ? `${failingCheck} fails` : 'its checks fail'
  const more = failingTests.length > 1 ? ` and ${failingTests.length - 1} more` : ''
  return `${failingTests[0]} fails${more}`
}

const selectImplementItemsOfRepo = db.prepare('SELECT id FROM work_item WHERE repo = ? AND cursor = ? AND abandoned_at IS NULL ORDER BY id')

// HZ-1074: wakes every item of `repo` waiting at Implement — called when the
// repo's main stops being red, or its hold is released. kick() re-checks
// dispatchHold, so an item still held, or already running, is a no-op.
export function kickMainHeld(repo) {
  const ids = selectImplementItemsOfRepo.all(repo, IMPLEMENT_STEP_INDEX).map((row) => row.id)
  for (const id of ids) agentRunner.kick(id)
  return ids
}

// HZ-1074: the ids of `repo`'s items a red main holds at Implement now.
export function mainHeldItemIds(repo) {
  return selectImplementItemsOfRepo
    .all(repo, IMPLEMENT_STEP_INDEX)
    .filter(({ id }) => {
      const row = getItem(id)
      return !!row && !selectActiveRun.get(id) && dispatchHold(row)?.kind === 'main_red'
    })
    .map(({ id }) => id)
}

// HZ-1074: the owner releases the red commit's hold on one item: a logged
// row and an item event, then the item is kicked. { release } or
// { error: 'not_found' | 'not_held_by_main' }.
export function releaseMainHoldForItem(id, actor) {
  const row = getItem(id)
  if (!row) return { error: 'not_found' }
  const hold = selectActiveRun.get(id) ? null : dispatchHold(row)
  if (hold?.kind !== 'main_red') return { error: 'not_held_by_main' }
  const release = recordMainHoldRelease({ repo: hold.repo, sha: hold.sha, itemId: id, by: actor })
  addEvent(id, { who: actor, text: `Main-red hold released by ${actor} at ${hold.sha.slice(0, 7)}`, color: '#5E4380', initials: 'HZ' })
  notifyChange()
  agentRunner.kick(id)
  return { release }
}

// HZ-1074: the owner releases the red commit's hold on every item of the
// repo, until the next red commit. Each held item gets the event.
// { release } or { error: 'main_not_red' }.
export function releaseMainHoldForRepo(repo, actor) {
  const red = mainRedOf(repo)
  if (!red) return { error: 'main_not_red' }
  const held = mainHeldItemIds(repo)
  const release = recordMainHoldRelease({ repo, sha: red.sha, itemId: null, by: actor })
  for (const id of held) {
    addEvent(id, { who: actor, text: `Main-red hold released for ${repo} by ${actor} at ${red.sha.slice(0, 7)}`, color: '#5E4380', initials: 'HZ' })
  }
  notifyChange()
  kickMainHeld(repo)
  return { release }
}

// HZ-802: why an item at an agent step with no active run is not running, or
// null (a run is active, or the step is not one the dispatcher starts). With
// no hold, the orchestrator's own wait names it (a stopped farm, a usage
// limit, …, else a free agent slot); a runner that names none adds nothing.
function notDispatchedOf(row, activeRun) {
  if (activeRun || isClosed(row) || isAbandoned(row)) return null
  const step = STEPS[row.cursor]
  if (step?.kind !== 'agent' || step.runsIn === 'none') return null
  return dispatchHold(row) ?? agentRunner.waitReason(row.id)
}

function notDispatchedFields(row, activeRun) {
  const notDispatched = notDispatchedOf(row, activeRun)
  return notDispatched ? { notDispatched } : {}
}

// HZ-802: every open item at an agent step with nothing running, and why —
// for Farm health. A held item is a normal state, so this raises no alert.
const selectOpenAgentStepRows = db.prepare('SELECT * FROM work_item WHERE abandoned_at IS NULL ORDER BY id')

export function notDispatchedItems() {
  const found = []
  for (const row of selectOpenAgentStepRows.all()) {
    if (STEPS[row.cursor]?.kind !== 'agent') continue
    const reason = notDispatchedOf(row, selectActiveRun.get(row.id) || null)
    if (reason) found.push({ itemId: row.id, title: row.title, step: STEPS[row.cursor].label, kind: reason.kind, message: reason.message })
  }
  return found
}

// HZ-580: the ids of the dependencies this item gained at or after `since` (a
// rule block's blockedAt). Both columns are SQLite text in the same
// `YYYY-MM-DD HH:MM:SS` form, so the comparison stays here, in one place:
// releaseRuleBlockIfSatisfied and the banner's waitingOn cannot disagree.
const selectDependencyIdsSince = db.prepare(
  'SELECT depends_on_id FROM work_item_dependency WHERE item_id = ? AND created_at >= ?',
)

function dependencyIdsAddedSince(id, since) {
  return new Set(selectDependencyIdsSince.all(id, since).map((r) => r.depends_on_id))
}

// HZ-580: the block plus `waitingOn` — its open, unmerged blockers that were
// added after the block, which the banner leads with. [] when the block has no
// blockedAt (rows from before HZ-346 recorded it).
function ruleBlockView(id, block, blockedBy) {
  const since = block.blockedAt ? dependencyIdsAddedSince(id, block.blockedAt) : new Set()
  return {
    ...block,
    waitingOn: blockedBy.filter((b) => since.has(b.id) && !b.merged).map((b) => ({ id: b.id, title: b.title })),
  }
}

// HZ-346: a rule-blocked item restarts once a dependency it gained after the
// block, and every other blocker, has merged or closed (HZ-467: a rule block
// only ever stops implement, so it lifts at merge too). A dependency that predates the
// block is not why it is waiting, so it never releases it; nor does removing
// one. Returns whether the block was cleared — the caller kicks.
export function releaseRuleBlockIfSatisfied(id) {
  const row = db.prepare('SELECT rule_block_json FROM work_item WHERE id = ?').get(id)
  const block = parseRuleBlock(row?.rule_block_json)
  if (!block?.blockedAt) return false
  const blockers = blockersOf(id)
  if (blockers.length === 0 || isImplementBlocked(blockers)) return false
  if (dependencyIdsAddedSince(id, block.blockedAt).size === 0) return false
  db.prepare(`UPDATE work_item SET rule_block_json = NULL, ${touch} WHERE id = ?`).run(id)
  addEvent(id, {
    who: 'Horizon',
    text: 'its dependencies are merged or closed — the rule block is cleared and implement restarts',
    color: '#5E4380',
    initials: 'HZ',
  })
  return true
}

// Called from abandonItem: an abandoned blocker can never close, so its
// dependents can never satisfy that dependency by waiting. They are NOT
// auto-unblocked (removing someone else's dependency edge without asking is
// its own surprise) and NOT paused (paused is a human action with a Resume
// button — see domain/js/lifecycle.js and the guardrails this item shipped under).
// Instead each live dependent gets an event naming the abandoned blocker and
// keeps reading blocked: true / blockedByAbandoned: true in the API until a
// human calls removeDependency (or replaces the dependency) — visible and
// actionable, never silently stuck.
function escalateDependents(blockerId, actor) {
  const blocker = getItem(blockerId)
  for (const row of selectDependentIds.all(blockerId)) {
    const dependent = getItem(row.item_id)
    if (!dependent || isClosed(dependent) || isAbandoned(dependent)) continue
    addEvent(row.item_id, {
      who: 'Horizon',
      text: `blocker ${blockerId} (${blocker?.title || blockerId}) was abandoned by ${actor} — this item stays blocked until the dependency is removed or replaced`,
      color: '#9C333E',
      initials: 'HZ',
    })
  }
}

// Declares that `id` waits on `dependsOnId` (see holdingBlockers). Validated,
// in order, before any write: both items exist, no self-dependency, the
// dependent isn't already closed/abandoned, the blocker isn't abandoned
// (an abandoned blocker can never satisfy a dependency, so declaring one is
// rejected up front rather than immediately needing escalation), and finally
// the cycle check — fail closed, matching the guardrail that no graph able
// to deadlock dispatch is ever persisted.
export function addDependency(id, dependsOnId, actor = 'You') {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }
  if (id === dependsOnId) return { error: 'self_dependency', message: `${id} cannot depend on itself` }
  const blocker = getItem(dependsOnId)
  if (!blocker) return { error: 'blocker_not_found' }
  if (isAbandoned(blocker)) {
    return { error: 'blocker_abandoned', message: `${dependsOnId} is abandoned and can never satisfy a dependency` }
  }

  const existing = db.prepare('SELECT 1 FROM work_item_dependency WHERE item_id = ? AND depends_on_id = ?').get(id, dependsOnId)
  if (existing) return { ok: true, unchanged: true, ...dependencyFields(id) }

  if (wouldCycle(id, dependsOnId)) {
    return {
      error: 'cycle',
      message: `${dependsOnId} already depends on ${id}, directly or transitively — adding this dependency would create a cycle`,
    }
  }

  db.prepare('INSERT INTO work_item_dependency (item_id, depends_on_id, created_by) VALUES (?, ?, ?)').run(id, dependsOnId, actor)
  addEvent(id, { who: actor, text: `added a dependency on ${dependsOnId} (${blocker.title})`, color: '#5E4380', initials: 'YOU' })
  // HZ-346: a rule-blocked item that now depends only on closed items is
  // released at once — the dependency it needed has already shipped.
  const released = releaseRuleBlockIfSatisfied(id)
  notify()
  if (released) agentRunner.kick(id)
  return { ok: true, ...dependencyFields(id) }
}

// Removes a dependency edge — the human remedy for a stale/abandoned blocker
// (see escalateDependents), or simply undoing a mistaken declaration. Always
// re-kicks: if this was the last open blocker, the item is runnable again
// and must start automatically, not wait for an unrelated dispatch trigger.
//
// HZ-466: when someone other than Horizon removes an edge Horizon created, the
// pair is recorded in overlap_link_removal so step 9 does not re-add it. That
// also covers Horizon edges from spawn.js and split.js, not only overlap ones:
// the record only ever stops an overlap link for that exact pair, so it is
// harmless. split.js's own cleanups pass actor 'Horizon' and record nothing.
export function removeDependency(id, dependsOnId, actor = 'You') {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  const removed = db.transaction(() => {
    const edge = db.prepare('SELECT created_by FROM work_item_dependency WHERE item_id = ? AND depends_on_id = ?').get(id, dependsOnId)
    if (!edge) return false
    db.prepare('DELETE FROM work_item_dependency WHERE item_id = ? AND depends_on_id = ?').run(id, dependsOnId)
    if (edge.created_by === 'Horizon' && actor !== 'Horizon') {
      const [a, b] = [id, dependsOnId].sort()
      db.prepare('INSERT OR IGNORE INTO overlap_link_removal (item_a, item_b, removed_by) VALUES (?, ?, ?)').run(a, b, actor)
    }
    return true
  })()
  if (!removed) return { error: 'not_found' }
  addEvent(id, { who: actor, text: `removed the dependency on ${dependsOnId}`, color: '#5E4380', initials: 'YOU' })
  notify()
  agentRunner.kick(id)
  return { ok: true, ...dependencyFields(id) }
}

// HZ-466: the owner removal recorded for this item pair, in either order, or
// null. overlapService.applyOverlap reads it before adding an overlap link.
export function overlapLinkRemoval(a, b) {
  const [itemA, itemB] = [a, b].sort()
  return db.prepare('SELECT removed_by, removed_at FROM overlap_link_removal WHERE item_a = ? AND item_b = ?').get(itemA, itemB) || null
}

// Where an item stands, resolved server-side so non-UI clients (the WhatsApp
// concierge) don't need their own copy of the STEPS table. The phase name
// comes from the item's own kind, since each kind numbers its own phases.
function currentStepOf(row) {
  if (isClosed(row)) return { index: row.cursor, label: 'Closed', kind: 'done', phase: 'Done', gate: false }
  const step = STEPS[row.cursor]
  const kind = itemKindOf(row)
  // HZ-709: key is the step's permanent name; index stays for older readers.
  return {
    index: row.cursor,
    key: stepKeyAt(row.cursor),
    label: step.label,
    kind: step.kind,
    phase: phasesFor(kind)[step.phase],
    gate: step.kind === 'gate',
  }
}

// Which items a snapshot carries. scope 'active' (the default) is the active
// project's items; 'enabled' is every enabled project's (HZ-208 — the board,
// tracker and approvals filter it client-side). Both include local demo items,
// which have no project, and everything before any project has been chosen.
// 'enabled' never carries a disabled project's items.
//
// HZ-318: `stepOutputs: false` leaves each item's stepOutputs off — 79% of the
// board's bytes. The live feed and GET /api/items?v=2 use it; the Tracker
// streams one item's outputs while it is open, through itemStepOutputs() below.
//
// HZ-655: `viewer` is access.viewerFor(request) for a non-owner, and null for
// the owner and every internal caller (see scopeFilter).
export function listItems({ scope = 'active', stepOutputs = true, viewer = null } = {}) {
  return selectItems
    .all()
    .filter(scopeFilter(scope, viewer))
    .map((row) => itemView(row, { stepOutputs }))
}

// HZ-389: one item as the v2 stream upserts it (no stepOutputs), or null — so
// an action's answer carries the state it just wrote.
const selectItemRow = db.prepare(
  `SELECT w.*, (SELECT MAX(s.ended_at) FROM step_run s WHERE s.item_id = w.id) AS last_run_ended_at
   FROM work_item w WHERE w.id = ?`,
)

export function itemViewById(id) {
  const row = selectItemRow.get(id)
  if (!row) return null
  // HZ-1035: `runsOn` here only — never on the board snapshot (HZ-1015).
  const project = hasNoProject(db, row.project_id) ? null : selectProjectRunsOn.get(row.project_id)
  return { ...itemView(row, { stepOutputs: false }), runsOn: itemRunsOn(row, project) }
}

// The row filter behind listItems' scope, shared with itemStepOutputs so the
// per-item route can never show an item the list would not.
// HZ-654: an `Unlinked items` row is listed in every scope, as a NULL one was,
// even while that project is disabled.
//
// HZ-655: with a viewer ({ projectIds }, a non-owner) none of those pass-throughs
// apply. A NULL or `Unlinked items` row is hidden, and so is everything while no
// project is active, so a non-owner sees only their own projects' rows in scope.
// viewer null (the owner, internal callers) keeps the predicate above exactly.
function scopeFilter(scope, viewer = null) {
  const activeId = getActiveProjectId()
  const enabled = scope === 'enabled' ? enabledProjectIds() : null
  const unlinkedId = unlinkedProjectId(db)
  const inScope = (projectId) => (enabled ? enabled.has(projectId) : projectId === activeId)
  if (viewer) {
    // With no active project, inScope matches only NULL, which is already out.
    return (row) =>
      row.project_id != null && row.project_id !== unlinkedId && viewer.projectIds.has(row.project_id) && inScope(row.project_id)
  }
  return (row) => row.project_id == null || row.project_id === unlinkedId || activeId == null || inScope(row.project_id)
}

// HZ-318: one item's stepOutputs exactly as listItems({ scope: 'enabled' })
// carries them, or null when the id is unknown or outside that scope.
// Runs once per open item per stream flush, so the statement is prepared once.
const selectItemScope = db.prepare('SELECT id, project_id FROM work_item WHERE id = ?')
export function itemStepOutputs(id, viewer = null) {
  const row = selectItemScope.get(id)
  if (!row || !scopeFilter('enabled', viewer)(row)) return null
  return stepOutputs(row.id)
}

// HZ-1015: the project agents' light list — one status line's worth of each
// open, unabandoned item listItems({ scope: 'enabled' }) would carry. It reads
// only the columns scopeFilter, isClosed and currentStepOf need, and none of
// itemView's per-item reads: on a copy of the live DB (1,136 items) the full
// listItems with stepOutputs took 3.2 s and made 58 MB, and blocked the one
// server process while it ran. Detail for a named item is the per-item route.
const selectAgentItems = db.prepare(
  'SELECT id, title, priority, kind, cursor, project_id, pr, pr_mergeable, paused, abandoned_at, updated_at FROM work_item ORDER BY id',
)
export function listAgentItems() {
  const inScope = scopeFilter('enabled')
  return selectAgentItems
    .all()
    .filter((row) => inScope(row) && !isClosed(row) && !isAbandoned(row))
    .map((row) => ({
      id: row.id,
      title: row.title,
      priority: row.priority,
      // HZ-654: an `Unlinked items` item reads as no project, as in itemView.
      project_id: hasNoProject(db, row.project_id) ? null : row.project_id,
      currentStep: currentStepOf(row),
      pr: row.pr,
      pr_mergeable: row.pr_mergeable == null ? null : !!row.pr_mergeable,
      paused: !!row.paused,
      // itemView's activeRun, without withRunState: the concierge only asks
      // whether a run is active. One indexed lookup per open item only.
      activeRun: selectActiveRun.get(row.id) || null,
      // HZ-1055: the basis of a web turn's proposed action — the owner's
      // click sends it back as ifUpdatedAt, and a changed item refuses it.
      updatedAt: row.updated_at,
    }))
}

// HZ-1015: whether a project agent may read one item's detail — the items its
// light list carries, plus closed and abandoned ones it names. The item must
// be in the 'enabled' scope. A project's session (projectId) reads its own
// items and unowned ones, as scope_snapshot lists them (HZ-207); the shared
// session (null) reads unowned items only. Another project's item is never
// visible.
export function agentItemVisible(id, projectId) {
  const row = selectItemScope.get(id)
  if (!row || !scopeFilter('enabled')(row)) return false
  const owner = hasNoProject(db, row.project_id) ? null : row.project_id
  return owner === null || owner === projectId
}

// HZ-656: scopeFilter('enabled', viewer) for boardView.viewSnapshot, which cuts
// a member's board from the owner's item views. A view's project_id is null
// for an `Unlinked items` row, which the viewer predicate hides either way.
export function viewerItemFilter(viewer) {
  return scopeFilter('enabled', viewer)
}

// HZ-656: whether one item is in a viewer's board, as itemStepOutputs decides
// it, without reading the outputs. The item streams' flush re-checks members.
export function itemInScope(id, viewer) {
  const row = selectItemScope.get(id)
  return !!row && scopeFilter('enabled', viewer)(row)
}

// ---- duration estimates (HZ-229) ----

// The typical wall-clock duration of each agent step and of the two gate
// actions (Accept's pre-merge checks, Resolve conflicts), for the board's ETA.
// Farm-wide on purpose: step_run and gate_action carry no project, and the
// board shows one set of estimates whatever its project filter.
const DURATION_SAMPLE_LIMIT = 20
const DURATION_MIN_SAMPLES = 5
// Human gates are never sampled — only agent-kind steps get an arm.
const DURATION_STEP_INDEXES = agentStepIndexes()
const DURATION_GATE_KINDS = { premerge: 'merged', resolve: 'resolved' }
const durationSec = (end, start) => `(julianday(${end}) - julianday(${start})) * 86400`
// One statement, one bounded arm per key. A step's "most recent" runs are its
// highest ids (insertion order, walked by rowid); a gate action keeps one row
// per item, so its arms order by finished_at. Rows with a missing or
// backwards end time are skipped rather than counted.
const selectDurationSamples = db.prepare(
  [
    ...DURATION_STEP_INDEXES.map(
      () =>
        `SELECT * FROM (SELECT CAST(step_index AS TEXT) AS k, ${durationSec('ended_at', 'started_at')} AS sec
          FROM step_run WHERE step_index = ? AND substep_id IS NULL AND status = 'done'
            AND julianday(ended_at) >= julianday(started_at)
          ORDER BY id DESC LIMIT ${DURATION_SAMPLE_LIMIT})`,
    ),
    ...Object.keys(DURATION_GATE_KINDS).map(
      () =>
        `SELECT * FROM (SELECT kind AS k, ${durationSec('finished_at', 'started_at')} AS sec
          FROM gate_action WHERE kind = ? AND state = ?
            AND julianday(finished_at) >= julianday(started_at)
          ORDER BY finished_at DESC LIMIT ${DURATION_SAMPLE_LIMIT})`,
    ),
  ].join(' UNION ALL '),
)

// Median in whole seconds; an even count averages the middle pair. Samples are
// first rounded to the millisecond so julianday's float noise can't tip a .5.
function medianSec(values) {
  const sorted = values.map((v) => Math.round(v * 1000) / 1000).sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2)
}

// { "<agent step index>": { medianSec, count } | null, premerge: …, resolve: … }
// — null below DURATION_MIN_SAMPLES. One query per call, computed fresh.
export function durationEstimates() {
  const rows = selectDurationSamples.all(...DURATION_STEP_INDEXES, ...Object.entries(DURATION_GATE_KINDS).flat())
  const samples = new Map()
  for (const { k, sec } of rows) {
    if (!samples.has(k)) samples.set(k, [])
    samples.get(k).push(sec)
  }
  const keys = [...DURATION_STEP_INDEXES.map(String), ...Object.keys(DURATION_GATE_KINDS)]
  return Object.fromEntries(
    keys.map((k) => {
      const values = samples.get(k) || []
      return [k, values.length < DURATION_MIN_SAMPLES ? null : { medianSec: medianSec(values), count: values.length }]
    }),
  )
}

// The item's conflictRun and gateAction exactly as listItems shows them —
// itemGateAction's epoch rule included. HZ-279's notifier reads them through
// this too, so it applies the same busy rule as the UI.
export function itemGateFields(row) {
  const gateActions = selectItemGateActions.all(row.id)
  return {
    conflictRun: conflictRunView(gateActions.find((r) => r.kind === 'resolve')),
    gateAction: itemGateAction(gateActions, row.id, row.cursor),
  }
}

// SQLite's datetime('now') is UTC written without a zone ("2026-10-02 09:14:03"),
// which Date.parse would read as local time. Values already in ISO form (the
// gate_action timestamps) pass through unchanged.
function toIsoUtc(ts) {
  if (typeof ts !== 'string' || !ts) return null
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(ts) ? `${ts.replace(' ', 'T')}Z` : ts
  return Number.isNaN(Date.parse(iso)) ? null : iso
}

// HZ-333: the item's place in its deploy target's queue, for the board, or
// null when it is not queued. Read-only.
// HZ-481: also the entry a batch released while it is `verifying` (live, smoke
// check running), and the facts each stage of the card's line needs. Every
// HZ-333 key keeps its name and meaning; the new ones are added beside them.
const selectQueuedEntry = db.prepare(`
  SELECT e.target, e.status, b.status AS batch_status, b.window_closes_at, b.tag,
         b.id AS batch_id, b.started_at, b.live_at
    FROM deploy_queue_entry e JOIN deploy_batch b ON b.id = e.batch_id
   WHERE e.item_id = ?
     AND (e.status = 'queued' OR (e.status = 'released' AND b.status = 'verifying' AND b.live_at IS NOT NULL))`)

// HZ-481: how long the target's last 5 deploys took, publish start to live,
// in seconds — the history "live about" is estimated from.
const selectRecentDeploySeconds = db.prepare(`
  SELECT (julianday(live_at) - julianday(started_at)) * 86400 AS s FROM deploy_batch
   WHERE target = ? AND live_at IS NOT NULL AND started_at IS NOT NULL
   ORDER BY id DESC LIMIT 5`)

// HZ-481: when a deploy of `target` should be live, as ISO UTC, or null with
// no usable history: the drain's end (else now) plus the median of the last
// 5 durations. The median counts publish, deploy-hold (HZ-408) and drain
// time too, so a run of long waits moves the estimate later.
export function liveEtaFor(target, { drainEndMs = null, nowMs = Date.now() } = {}) {
  const durations = selectRecentDeploySeconds
    .all(target)
    .map((row) => row.s)
    .filter((s) => Number.isFinite(s) && s >= 0)
    .sort((a, b) => a - b)
  if (durations.length === 0) return null
  const mid = Math.floor(durations.length / 2)
  const median = durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2
  const base = Number.isFinite(drainEndMs) ? drainEndMs : nowMs
  return new Date(base + Math.round(median * 1000)).toISOString()
}

// HZ-481: short step names for the drain line; any other step reads as its
// stepSlug(). Keyed by step index, so a relabel cannot unhook them.
const DRAIN_STEP_NAMES = new Map([
  [IMPLEMENT_STEP_INDEX, 'implement'],
  [REVIEW_STEP_INDEX, 'review'],
])

// HZ-481: what a Horizon self-deploy's drain is waiting on — the agent steps
// a restart would break (HZ-469: deployDrain's survivesRestart) and the
// running premerge/resolve gate actions — as [{item_id, step}].
function drainWaiting() {
  const steps = listRunningAgentSteps()
    .filter((run) => !deployDrainProvider.survives(run.stepIndex))
    .map((run) => ({ item_id: run.itemId, step: DRAIN_STEP_NAMES.get(run.stepIndex) ?? run.step }))
  const gateActions = listRunningGateActions().map((run) => ({ item_id: run.itemId, step: run.kind }))
  return [...steps, ...gateActions].sort((a, b) => a.item_id.localeCompare(b.item_id, 'en', { numeric: true }))
}

export function deployQueueStateFor(itemId, now = Date.now()) {
  const row = selectQueuedEntry.get(itemId)
  if (!row) return null
  const state = {
    ...row,
    window_closes_at: toIsoUtc(row.window_closes_at),
    started_at: toIsoUtc(row.started_at),
    live_at: toIsoUtc(row.live_at),
  }
  if (row.batch_status !== 'deploying') return state
  // The drain block is process-wide; only a Horizon self-deploy drains.
  let drainEndMs = null
  const block = row.target === 'horizon' ? deployDrainProvider.block(now) : null
  if (block) {
    state.drain_started_at = block.startedAt
    state.drain_deadline = block.latestEnd
    state.drain_waiting = drainWaiting()
    drainEndMs = Date.parse(block.latestEnd)
  }
  // The drain's end is never stored (a restart ends it), so this is when
  // the batch started publishing.
  state.deploying_since = state.started_at
  const eta = liveEtaFor(row.target, { drainEndMs, nowMs: now })
  if (eta) state.live_eta = eta
  return state
}

// HZ-333: gate 15's evidence for an item a deploy queue batch shipped — its
// latest entry released by a batch that went live, so a later batch moving
// last-good-tag never takes it away. Null otherwise. Read-only.
const selectShippedEntry = db.prepare(`
  SELECT b.tag, b.commit_sha, e.merge_sha
    FROM deploy_queue_entry e JOIN deploy_batch b ON b.id = e.batch_id
   WHERE e.item_id = ? AND e.status IN ('released','passed') AND b.live_at IS NOT NULL
   ORDER BY e.id DESC LIMIT 1`)

export function deployBatchFactsFor(itemId) {
  const row = selectShippedEntry.get(itemId)
  return row ? { tag: row.tag, commit: row.commit_sha, mergeSha: row.merge_sha, live: true } : null
}

// HZ-228: when the item entered its current state, for the board's elapsed
// label — ISO UTC, or null when the card shows no timer. Read-only. In order:
//   1. closed, abandoned or paused → null (paused has no pause
//      timestamp, so a paused card shows no timer);
//   2. an active run → its start. At the parallel review steps that is the
//      newest active run, not necessarily the cursor step's own;
//   3. a gate with a running gate action → the action's start;
//   4. a gate → the item's latest step_run end: domain/steps.json never has
//      two gates in a row, so that run is the one that parked it here. An item
//      created at a gate (seed data, GitHub import) has no runs and falls back
//      to created_at. HZ-185's forward to Accept closes no run, so there it
//      reads from the forwarded review's end;
//   5. anything else (an agent step not yet dispatched) → null.
function stateSince(row, activeRun, gateAction) {
  if (isClosed(row) || row.abandoned_at || row.paused) return null
  if (activeRun) return toIsoUtc(activeRun.started_at)
  if (STEPS[row.cursor]?.kind !== 'gate') return null
  if (gateAction?.state === 'running') return toIsoUtc(gateAction.since)
  return gateReachedAt(row)
}

// When the item reached the gate its cursor is on — rule 4 above. Shared by
// stateSince and waitingSince so the two never disagree on it.
function gateReachedAt(row) {
  return toIsoUtc(row.last_run_ended_at ?? row.created_at)
}

// HZ-443: the SET clause every pause path writes. A repeat pause keeps the
// first paused_at, so the wait counts from when the pause began.
export const PAUSE_SET = "paused = 1, paused_at = CASE WHEN paused = 1 AND paused_at IS NOT NULL THEN paused_at ELSE datetime('now') END"

// HZ-443: when the item started waiting on a human — the board's "Waiting on
// me" filter and sort — ISO UTC, or null when it is not waiting. In order:
//   1. closed or abandoned → null;
//   2. paused → when the pause began (paused_at, set by PAUSE_SET);
//   3. rule-blocked → the block's blockedAt;
//   4. at a gate → when it reached the gate. Unlike stateSince, a running gate
//      action does not restart the wait;
//   5. anything else (an agent working) → null.
// A new pause path must write PAUSE_SET, or its items show no wait.
function waitingSince(row, ruleBlock) {
  if (isClosed(row) || row.abandoned_at) return null
  if (row.paused) return toIsoUtc(row.paused_at)
  if (ruleBlock) return toIsoUtc(ruleBlock.blockedAt)
  if (STEPS[row.cursor]?.kind === 'gate') return gateReachedAt(row)
  return null
}

const selectProjectRunsOn = db.prepare('SELECT provider_defaults_json, runs_on_default FROM project WHERE id = ?')
const selectProjectAutopilot = db.prepare('SELECT autopilot FROM project WHERE id = ?')
// HZ-544: the newest evaluation Autopilot recorded at this gate while it was
// off for the item — what it would have done. Gate-scoped, so a decision from
// an earlier gate never shows at this one.
const selectItemOffEval = db.prepare(
  'SELECT decision, reason FROM caretaker_eval WHERE item_id = ? AND gate_index = ? AND item_off = 1 ORDER BY id DESC LIMIT 1',
)

function autopilotWouldHave(row) {
  if (!row.autopilot_off) return null
  const evaluation = selectItemOffEval.get(row.id, row.cursor)
  return evaluation ? { decision: evaluation.decision, reason: evaluation.reason } : null
}

// HZ-422: null once the wait has passed, even before kick() clears the column.
function usageWaitView(row) {
  const until = row.usage_wait_until
  if (!until || !(Date.parse(until) > Date.now())) return null
  return { until, text: usageWaitText(until) }
}

// HZ-540: the newest run of each of an item's sub-steps, by sub-step id.
const selectSubstepRuns = db.prepare(
  'SELECT id, substep_id, status, attempt, started_at, ended_at, artifact IS NOT NULL AS has_artifact FROM step_run WHERE item_id = ? AND substep_id IS NOT NULL ORDER BY id',
)

// HZ-540: { substeps, substep_cursor, substep } for an item with a sub-step
// snapshot, else {} — so an item without one serves exactly the keys it did
// before. Each sub-step carries its persona's badge and its newest run.
function substepFields(row, overlay) {
  const snapshot = substepsOf(row)
  if (!snapshot.length) return {}
  const runs = new Map()
  for (const run of selectSubstepRuns.all(row.id)) {
    runs.set(run.substep_id, {
      id: run.id,
      status: run.status,
      attempt: run.attempt,
      startedAt: toIsoUtc(run.started_at),
      endedAt: toIsoUtc(run.ended_at),
      hasArtifact: !!run.has_artifact,
    })
  }
  const substeps = snapshot.map((s) => {
    const persona = typeof s.persona === 'string' ? s.persona : null
    const agent = persona ? Object.keys(PERSONAS).find((a) => isPersona(a, persona, overlay)) : undefined
    return {
      id: s.id,
      label: s.label,
      kind: s.kind ?? null,
      anchor: s.anchor,
      persona,
      personaBadge: agent ? personaDisplay(agent, persona, overlay) : null,
      run: runs.get(s.id) ?? null,
      ...designRoundFields(row, s),
    }
  })
  const current = currentSubstep(row)
  return {
    substeps,
    substep_cursor: row.substep_cursor == null ? null : String(row.substep_cursor),
    substep: current ? substeps.find((s) => s.id === current.id) : null,
  }
}

// Only the first line of a design run's artifact holds its canvas line.
const selectDesignRunHeads = db.prepare(
  'SELECT id, substr(artifact, 1, 1024) AS head FROM step_run WHERE item_id = ? AND substep_id = ? AND artifact IS NOT NULL',
)

// HO-851: a design sub-step also carries every round (designRounds.js) and,
// while its latest round is a skip, why — the "Skipped: <reason>" the tracker
// shows. Any other sub-step carries neither key, so its payload is unchanged.
// HO-853: and each round's own canvas link (`canvasUrl`), read off its run's
// canvas line (domain/js/designCanvas.js) and kept only as an https URL with
// no credentials (safeCanvasUrl) — nothing else of the run is served. While
// the item is at the sub-step, `pendingRound` is the round in flight and its
// brief (the send-back note, or the override reason), else null.
// HZ-938: each round also says which tool drew it (designTool, designSystem,
// fallbackFrom). A Studio or Claude Design round's link is its `canvasUrl`; a
// Horizon page round has `designPageUrl` (the item's own sandboxed route) and
// its recorded `shots` instead.
function designRoundFields(row, sub) {
  if (sub.output !== DESIGN_OUTPUT) return {}
  const heads = new Map(selectDesignRunHeads.all(row.id, sub.id).map((run) => [run.id, run.head]))
  const rounds = listRounds(row.id, sub.id).map((round) => {
    const design = round.runId == null ? null : parseDesignLine(heads.get(round.runId))
    const page = design?.tool === 'html' && design.id === row.id ? design : null
    return {
      ...round,
      canvasUrl: design && !page ? safeCanvasUrl(design.url) : null,
      ...(page ? { designPageUrl: `/api/items/${encodeURIComponent(row.id)}/design-page`, shots: designPageShots(row.id, page.round) } : {}),
    }
  })
  const latest = rounds.at(-1)
  const pending = currentDesignSubstep(row)?.id === sub.id ? readPending(row) : null
  return {
    rounds,
    skip: latest?.kind === 'skip' ? { reason: latest.brief } : null,
    pendingRound: pending ? { round: (latest?.round ?? 0) + 1, kind: pending.kind === 'forced' ? 'forced' : 'run', brief: String(pending.brief ?? '') } : null,
  }
}

// HZ-709: one kind's steps as the snapshot lists them. Built once per kind —
// the table never changes at runtime — and shared by every item view.
const STEP_VIEWS = new Map()
function stepViewsFor(kind) {
  if (!STEP_VIEWS.has(kind)) {
    STEP_VIEWS.set(
      kind,
      stepsFor(kind).map((step) => ({ index: step.index, key: step.key, label: step.label, kind: step.kind })),
    )
  }
  return STEP_VIEWS.get(kind)
}

function itemView(row, { stepOutputs: withStepOutputs = true } = {}) {
  const noProject = hasNoProject(db, row.project_id)
  const activeRun = withRunState(selectActiveRunForView.get(row.id) || null)
  const overlay = projectOverlayFor(row.project_id)
  const personas = personasFromRow(row, overlay)
  const gateFields = itemGateFields(row)
  const ruleBlock = parseRuleBlock(row.rule_block_json)
  const dependencies = dependencyFields(row.id, row)
  const projectRunsOn = noProject ? null : selectProjectRunsOn.get(row.project_id)
  return {
    id: row.id,
    title: row.title,
    priority: row.priority,
    kind: itemKindOf(row),
    // HZ-435: the lane overlay, or null for the full pipeline.
    lane: laneOf(row),
    desc: row.desc,
    metric: row.metric,
    guardrails: row.guardrails,
    issue: row.issue,
    repo: row.repo,
    // HZ-654: an `Unlinked items` item reads as no project, as before it moved.
    project_id: noProject ? null : row.project_id,
    pr: row.pr,
    pr_url: row.pr_url,
    pr_mergeable: row.pr_mergeable == null ? null : !!row.pr_mergeable,
    // HZ-1048: the GitHub review decision on the PR, only while there is one
    // (an item with none reads as it did before, like projectRunsOnDefault).
    ...(row.pr_review_state ? { pr_review: { state: row.pr_review_state, by: row.pr_review_by ?? null, at: row.pr_review_at ?? null } } : {}),
    release_tag: row.release_tag,
    release_url: row.release_url,
    deploy_queue: deployQueueStateFor(row.id),
    personas,
    personaBadges: personaBadges(personas, overlay),
    providerChoices: providerChoicesFromRow(row),
    // HZ-370: for the item page's "Default" label only; the farm is sent the
    // merged map (resolveStepProviders) at dispatch instead.
    projectProviderDefaults: providerDefaultsFromRow(projectRunsOn),
    // HZ-1035: the project's default under those, only while set (the board
    // stays as it was for a project with none).
    ...(runsOnDefaultFromRow(projectRunsOn) ? { projectRunsOnDefault: runsOnDefaultFromRow(projectRunsOn) } : {}),
    // HZ-544: the `autopilot-off` label as last synced (a Task-backed item's
    // own setting, HZ-1049), and the project's
    // Autopilot mode, so a page can tell "off for this item" applies (only
    // in an 'on' project — see caretaker.js's itemOff).
    autopilotOff: !!row.autopilot_off,
    // HZ-1049: the item's own backend (work_item.backend, immutable), so the
    // page can offer the Task-backed toggle before GET /api/projects answers.
    backend: row.backend ?? DEFAULT_BACKEND,
    projectAutopilot: (noProject ? null : selectProjectAutopilot.get(row.project_id)?.autopilot) ?? 'off',
    autopilotWouldHave: autopilotWouldHave(row),
    // HZ-1045: the `ui` flag, who set it and why.
    ui: !!row.ui,
    uiSource: row.ui_source ?? null,
    uiReason: row.ui_reason ?? null,
    cursor: row.cursor,
    currentStep: currentStepOf(row),
    // HZ-709: the current step's permanent key (null once closed), and every
    // step of the item's kind with its key — what a client names a step by
    // in a route. The record keeps its position (cursor).
    currentStepKey: stepKeyAt(row.cursor),
    steps: stepViewsFor(itemKindOf(row)),
    paused: !!row.paused,
    ...implementAttemptFields(row.id),
    // Last progress on this item, for the board's staleness filter (HZ-80) —
    // `updated_at` is already maintained by `touch` on every mutation below.
    last_activity_at: row.updated_at,
    abandoned_at: row.abandoned_at,
    abandoned_reason: row.abandoned_reason,
    abandoned_by: row.abandoned_by,
    events: selectEvents.all(row.id),
    ...(withStepOutputs ? { stepOutputs: stepOutputs(row.id) } : {}),
    activeRun,
    ...gateFields,
    state_since: stateSince(row, activeRun, gateFields.gateAction),
    reviewRejected: reviewRejected(row),
    // HZ-710: what "Accept despite review findings" accepts despite.
    reviewFindings: reviewFindings(row),
    forwardedReview: forwardedReview(row),
    ...dependencies,
    ...spawnFields(row.id),
    // HZ-728: open asks — drafted follow-up and prerequisite items — read-only.
    asks: openAsks(row.id),
    // HZ-820: soft asks Horizon dismissed when the item closed or was
    // abandoned, still fileable by hand. Absent when there are none.
    ...parentClosedAskFields(row.id),
    // HZ-731: only on an item held at Implement or Execute — the blocking ask,
    // or the item it filed, that the start waits for. Absent otherwise, so
    // the payload of every item nothing holds is unchanged.
    ...startHoldFields(row),
    // HZ-802: only on an item at an agent step with nothing running — why it
    // is not dispatched. Absent otherwise, like startHold.
    ...notDispatchedFields(row, activeRun),
    ruleBlock: ruleBlock && ruleBlockView(row.id, ruleBlock, dependencies.blockedBy),
    // HZ-422: every model this step may run on is usage-limited until `until`.
    usageWait: usageWaitView(row),
    // HZ-662: why the farm holds this item (a tenant project missing its
    // credential reference or run user), or null — the board shows it.
    isolationRefusal: projectIsolationRefusal(row.project_id),
    // HZ-443: the board's "Waiting on me" filter and sort.
    paused_at: row.paused ? toIsoUtc(row.paused_at) : null,
    waiting_since: waitingSince(row, ruleBlock),
    // HZ-384: the plan the Approve the run gate shows, and the one approved.
    ...(approvesRunPlan(itemKindOf(row)) ? { runPlan: runPlanView(row.id, row.metric), approvedPlanHash: row.approved_plan_hash ?? null } : {}),
    // HZ-540: only on an item with a sub-step snapshot.
    ...substepFields(row, overlay),
    // HZ-541: only on an item whose first gate approves golden cases.
    ...goldenCasesFields(row),
    // HO-852: only on an item whose first gate approves a design canvas.
    ...designSpecFields(row),
    // HO-862: only on an item with a recorded web-page round.
    ...visualPageFields(row),
    // HO-880: only on an import's copy (sourceItemId) or its read-only source
    // (imported). Absent otherwise, so no other item's payload changes.
    ...importFields(row),
    // HO-844: only on a Task — at Review & close on a done_proof_incomplete
    // Verify outcome, the lines Accept with exceptions asks a reason for; and
    // once accepted so, every exception. Absent otherwise.
    ...gateExceptionFields(row),
    // HZ-799: every step POST /api/items/:id/move { stepKey } takes it to now.
    // HZ-711: with what every surface's Approve, Return to…, Retry and
    // Abandon need to name them (moveItem.js movesView).
    moves: movesView(row, itemMoveTargets(row, activeRun), { enabled: movable(row) }),
  }
}

// HO-880: { sourceItemId } on a copy an import made, { imported: true } on a
// source item an import froze, nothing on any other item.
function importFields(row) {
  return {
    ...(row.source_item_id != null ? { sourceItemId: row.source_item_id } : {}),
    ...(isImportedItem(row.id) ? { imported: true } : {}),
  }
}

// Whether a human may move the item: its project is enabled and (HO-880) it
// is not a read-only imported item.
function movable(row) {
  return !disabledProject(row) && !isImportedItem(row.id)
}

// HO-844: { acceptWithExceptions: { openLines, linesHash } } while the gate
// offers it, { exceptions: [...] } once any were recorded; neither on any
// other item, so their payload is unchanged.
function gateExceptionFields(row) {
  if (!exceptionKind(row)) return {}
  const offer = exceptionOffer(row)
  const exceptions = listExceptions(row.id)
  return { ...(offer ? { acceptWithExceptions: offer } : {}), ...(exceptions.length > 0 ? { exceptions } : {}) }
}

// HZ-799: moveItem.js moveTargets for this row, with the state it does not
// read itself — so a target listed here is one the move route carries out.
// The approve leaves out what approveGate would refuse: no run plan at
// Approve the run, golden cases not yet approved at the first gate (the move
// route sends no golden-cases hash). HO-852: nor a design canvas, for the
// same reason (designSpec.designApprovable).
function itemMoveTargets(row, activeRun = selectActiveRun.get(row.id) || null) {
  const approvable =
    !(row.cursor === APPROVE_RUN_GATE_INDEX && !currentRunPlan(row.id)) &&
    !(FIRST_GATE_INDEXES.includes(row.cursor) && goldenCasesEnforced(row) && !approvedGoldenCases(row.id)) &&
    !(FIRST_GATE_INDEXES.includes(row.cursor) && !designApprovable(row))
  return moveTargets(row, { running: activeRun != null, enabled: movable(row), approvable })
}

// The targets with the route's own fields (action, toIndex), for the route.
export function moveTargetsOf(id) {
  const row = getItem(id)
  return row ? itemMoveTargets(row) : []
}

// HZ-185: the latest automated review rejected this item and sent it back to
// implement — the only state a human may forward to Accept the code from. A
// rejection is the one thing that sets fix_findings_json with the cursor at
// implement; a passing review and every human send-back clear it. Shared with
// orchestrator.forwardRejectedReview so the button and the route agree.
export function reviewRejected(row) {
  return row.cursor === IMPLEMENT_STEP_INDEX && row.fix_findings_json != null
}

// HZ-710: the findings the failing review left open — its fix-pass record —
// as { file, line, detail }, while reviewRejected holds; otherwise none.
function reviewFindings(row) {
  if (!reviewRejected(row)) return []
  try {
    const parsed = JSON.parse(row.fix_findings_json)
    if (!Array.isArray(parsed)) return []
    return parsed.map((f) => ({ file: f?.file ?? null, line: f?.line ?? null, detail: String(f?.detail ?? '') }))
  } catch {
    return []
  }
}

const selectForwardedRun = db.prepare('SELECT attempt, artifact, output FROM step_run WHERE id = ? AND item_id = ?')
const selectNewerReview = db.prepare(
  "SELECT 1 FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' AND id > ? LIMIT 1",
)

// HZ-185: the failing review a forward to Accept the code carried, keyed by
// the review run that was forwarded (not "the newest review"), or null. A
// review run since then (a send-back to review re-ran it) supersedes it.
function forwardedReview(row) {
  if (row.forwarded_review_run_id == null) return null
  if (selectNewerReview.get(row.id, REVIEW_STEP_INDEX, row.forwarded_review_run_id)) return null
  const run = selectForwardedRun.get(row.forwarded_review_run_id, row.id)
  return {
    runId: row.forwarded_review_run_id,
    by: row.forwarded_by,
    sha: row.forwarded_sha,
    attempt: run?.attempt ?? null,
    artifact: run ? run.artifact || run.output || null : null,
  }
}

// HZ-1063: an item's latest 20 events, newest first (the item view's list).
export function itemEvents(itemId) {
  return selectEvents.all(itemId)
}

export function getItem(id) {
  const row = db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
  if (!row) return null
  // `personas` is derived here, at the one seam every caller reads an item
  // through, so nothing downstream has to know about personas_json or the
  // legacy `persona` column (HZ-125). The raw columns stay on the object.
  // `kind` normalizes the same way (HZ-377): missing reads as `change`.
  return {
    ...row,
    kind: itemKindOf(row),
    lane: laneOf(row),
    paused: !!row.paused,
    personas: personasFromRow(row, projectOverlayFor(row.project_id)),
    providerChoices: providerChoicesFromRow(row),
  }
}

// ---- per-step provider choice (HZ-357) ----
// What an owner may pick for a step comes from domain/providers.json (HZ-398):
// a bare provider name (the pre-HZ-398 form, still accepted and never
// rewritten) or "<provider>:<model id>" for one of its selectable models — see
// choiceValues(). "default" is not stored: it deletes the step's key, so an
// item with no choices keeps an empty map and runs exactly as before.

// Only a step domain/steps.json marks providerOverrideEligible takes a choice;
// the farm applies the same rule, and deploy stays provider-locked.
function providerOverrideEligible(stepIndex) {
  return STEPS[stepIndex]?.kind === 'agent' && STEPS[stepIndex].providerOverrideEligible === true
}

// The item's { "<step index>": provider } map. Anything a reader must not act
// on — junk JSON, an unknown provider, a step that isn't eligible — is dropped.
export function providerChoicesFromRow(row) {
  return providerMapFromJson(row?.provider_choices_json)
}

// HZ-370: the project's per-step default, the same shape and filter as an
// item's choices — so a stored default for deploy is never acted on.
export function providerDefaultsFromRow(row) {
  return providerMapFromJson(row?.provider_defaults_json)
}

// HZ-370: the providers the farm is sent for an item — per step, the item's
// choice, else the project's default. A step with neither gets no key, which
// is today's routing. Pure: the orchestrator calls it at dispatch.
//
// HZ-1035: `runsOnDefault` (the project's default, runsOnDefaultFromRow) sits
// under both: every eligible step with no other value gets it. The ONE place
// the order item → step override → project default is written; resolveRunsOn
// reads its value from here. Called with two arguments, it is exactly HZ-370's.
export function resolveStepProviders(itemChoices, projectDefaults, runsOnDefault = null) {
  const base = runsOnDefault ? Object.fromEntries(PROVIDER_ELIGIBLE_STEPS.map((index) => [String(index), runsOnDefault])) : {}
  return { ...base, ...(projectDefaults ?? {}), ...(itemChoices ?? {}) }
}

const PROVIDER_ELIGIBLE_STEPS = STEPS.flatMap((step, index) => (providerOverrideEligible(index) ? [index] : []))

// HZ-1035: the project's default "Runs on" (project.runs_on_default), or null
// for the farm default. A value domain/providers.json no longer offers reads
// as null too, so its steps run on the farm default.
export function runsOnDefaultFromRow(row) {
  const value = row?.runs_on_default
  return parseChoice(value) ? value : null
}

// HZ-1035: what one eligible step runs on — the merged value above, its
// provider and model (chainHead, as dispatch picks them), "Claude · Opus 5.5",
// and where it came from: 'item' | 'step' | 'project' | 'farm'.
export function resolveRunsOn(stepIndex, { itemChoices = {}, projectDefaults = {}, runsOnDefault = null } = {}) {
  const value = resolveStepProviders(itemChoices, projectDefaults, runsOnDefault)[stepIndex] ?? null
  const own = (map) => !!map && Object.hasOwn(map, String(stepIndex))
  const source = own(itemChoices) ? 'item' : own(projectDefaults) ? 'step' : value ? 'project' : 'farm'
  const head = chainHead(value, STEPS[stepIndex])
  return { value: value ?? 'default', provider: head.provider, model: head.model, label: entryLabel(entryKey(head)), source }
}

// HZ-1035: the item's "Runs on" for each eligible step of its kind
// ({ "<step index>": resolveRunsOn(...) }). On the single-item view only,
// never the board snapshot (HZ-1015's size fix).
function itemRunsOn(row, project) {
  const kind = itemKindOf(row)
  const sources = {
    itemChoices: providerChoicesFromRow(row),
    projectDefaults: providerDefaultsFromRow(project),
    runsOnDefault: runsOnDefaultFromRow(project),
  }
  const runsOn = {}
  for (const index of PROVIDER_ELIGIBLE_STEPS) {
    if ((STEPS[index].itemKind ?? 'change') === kind) runsOn[index] = resolveRunsOn(index, sources)
  }
  return runsOn
}

// HZ-1035: what "farm default" means today, for Admin's label: the default
// provider, and its model when every eligible step runs the same one
// ("Claude · Opus 5.5"), else "Claude · per-step model". `heads` is each
// step's chainHead(null, step); a parameter so a test can feed mixed models.
export function farmDefaultRunsOn(heads = PROVIDER_ELIGIBLE_STEPS.map((index) => chainHead(null, STEPS[index]))) {
  const provider = heads[0]?.provider ?? DEFAULT_PROVIDER
  const providerLabel = PROVIDERS.find((p) => p.name === provider)?.label ?? provider
  const models = [...new Set(heads.map((head) => head.model))]
  if (models.length !== 1) return { value: provider, label: `${providerLabel} · per-step model`, providerLabel, modelLabel: 'per-step model' }
  const label = modelLabel(provider, models[0]) ?? models[0]
  return { value: `${provider}:${models[0]}`, label: `${providerLabel} · ${label}`, providerLabel, modelLabel: label }
}

function eligibleEntriesFromJson(json) {
  if (typeof json !== 'string' || !json.trim()) return []
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  return Object.entries(parsed).filter(([step]) => /^\d+$/.test(step) && providerOverrideEligible(Number(step)))
}

function providerMapFromJson(json) {
  const choices = {}
  for (const [step, value] of eligibleEntriesFromJson(json)) {
    if (parseChoice(value)) choices[step] = value
  }
  return choices
}

// HZ-398: the stored choices of an item's or project's JSON that name a known
// provider but a model domain/providers.json no longer offers, as
// [{ step, value }]. providerMapFromJson already drops them, so they run on
// Default; the orchestrator says so on the item at dispatch. The stored row is
// left as it is.
export function staleStepChoices(json) {
  const names = providerNames()
  return eligibleEntriesFromJson(json)
    .filter(([, value]) => typeof value === 'string' && !parseChoice(value) && names.includes(value.split(':')[0]))
    .map(([step, value]) => ({ step: Number(step), value }))
}

// The owner's "Runs on" choice for one step. The farm reads it from the task
// at the next dispatch of that step, so a run already in progress keeps the
// provider it started on. Refuses, writing nothing, a step that isn't
// eligible (provider_not_eligible — the route maps it to 400).
export function setStepProvider(id, stepIndex, provider, actor = 'You') {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }
  if (!providerOverrideEligible(stepIndex)) return { error: 'provider_not_eligible' }
  if (provider !== 'default' && !choiceValues().includes(provider)) return { error: 'bad_provider' }

  const choices = { ...it.providerChoices }
  if (provider === 'default') delete choices[stepIndex]
  else choices[stepIndex] = provider
  const json = Object.keys(choices).length > 0 ? JSON.stringify(choices) : null
  db.prepare(`UPDATE work_item SET provider_choices_json = ?, ${touch} WHERE id = ?`).run(json, id)
  addEvent(id, {
    who: actor,
    text: `set ${STEPS[stepIndex].label} to run on ${provider === 'default' ? 'the default provider' : choiceLabel(provider)}`,
    color: '#5E4380',
    initials: 'YOU',
  })
  notify()
  return { ok: true }
}

// HZ-370: the project's default for one step, set in Admin. The ONLY writer
// of project.provider_defaults_json; its one caller is the PIN-gated route in
// app.js. Refuses, writing nothing, a step that isn't eligible — deploy
// included — so the rule holds on the server, not only in the UI. The value
// and its audit row land in one transaction; a same-value write records
// nothing. "default" deletes the key, and an empty map is stored as NULL.
export function setProjectStepProvider(projectId, stepIndex, provider, who) {
  if (!providerOverrideEligible(stepIndex)) return { error: 'provider_not_eligible' }
  if (provider !== 'default' && !choiceValues().includes(provider)) return { error: 'bad_provider' }
  const result = db.transaction(() => {
    const row = db.prepare('SELECT provider_defaults_json FROM project WHERE id = ?').get(projectId)
    if (!row) return { error: 'not_found' }
    const defaults = providerDefaultsFromRow(row)
    const old = defaults[stepIndex] ?? 'default'
    if (old === provider) return { ok: true, old, new: provider, unchanged: true }
    if (provider === 'default') delete defaults[stepIndex]
    else defaults[stepIndex] = provider
    const json = Object.keys(defaults).length > 0 ? JSON.stringify(defaults) : null
    db.prepare('UPDATE project SET provider_defaults_json = ? WHERE id = ?').run(json, projectId)
    db.prepare(
      "INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, 'step_provider', ?, ?, ?)",
    ).run(projectId, `${stepIndex}:${old}`, `${stepIndex}:${provider}`, who)
    return { ok: true, old, new: provider }
  })()
  if (result.ok && !result.unchanged) notify()
  return result
}

// HZ-1035: Admin's one Save for Runs on — the project default and any step
// overrides, as the list of changes the page's summary shows:
// [{ target: 'default' | <step index>, from, to }], each value 'default' or a
// choiceValues() value. For the default, 'default' is the farm default
// (stored NULL); for a step, it removes the override. The ONLY writer of
// project.runs_on_default; its one caller is the PIN-gated route in app.js.
//
// All or nothing. Every change is checked before anything is written — an
// ineligible step (deploy, a gate), an unknown value, a target named twice or
// a change to the same value refuses the whole save — then, in one
// transaction, each `from` is compared with the stored value: one that no
// longer matches (another admin saved first) is `stale` and rolls it all back.
// One project_event row per change: a step logs 'step_provider' exactly as
// setProjectStepProvider does, the default logs 'provider_default'.
export function setProjectRunsOn(projectId, changes, who) {
  const valid = (value) => value === 'default' || choiceValues().includes(value)
  const seen = new Set()
  for (const change of changes) {
    const { target, from, to } = change
    if (target !== 'default' && !providerOverrideEligible(target)) return { error: 'provider_not_eligible', target }
    if (!valid(from) || !valid(to)) return { error: 'bad_provider', target }
    if (seen.has(target)) return { error: 'duplicate_target', target }
    if (from === to) return { error: 'no_change', target }
    seen.add(target)
  }
  // A refusal inside throws, so better-sqlite3 rolls back the rows already written.
  const refuse = (refusal) => {
    throw Object.assign(new Error(refusal.error), { refusal })
  }
  let saved
  try {
    saved = db.transaction(() => {
      const row = db.prepare('SELECT provider_defaults_json, runs_on_default FROM project WHERE id = ?').get(projectId)
      if (!row) refuse({ error: 'not_found' })
      const overrides = providerDefaultsFromRow(row)
      let runsOnDefault = runsOnDefaultFromRow(row)
      const insertEvent = db.prepare('INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, ?, ?, ?, ?)')
      for (const { target, from, to } of changes) {
        if (target === 'default') {
          if ((runsOnDefault ?? 'default') !== from) refuse({ error: 'stale', target })
          runsOnDefault = to === 'default' ? null : to
          insertEvent.run(projectId, 'provider_default', from, to, who)
        } else {
          if ((Object.hasOwn(overrides, String(target)) ? overrides[target] : 'default') !== from) refuse({ error: 'stale', target })
          if (to === 'default') delete overrides[target]
          else overrides[target] = to
          insertEvent.run(projectId, 'step_provider', `${target}:${from}`, `${target}:${to}`, who)
        }
      }
      const json = Object.keys(overrides).length > 0 ? JSON.stringify(overrides) : null
      db.prepare('UPDATE project SET provider_defaults_json = ?, runs_on_default = ? WHERE id = ?').run(json, runsOnDefault, projectId)
      return { runsOnDefault, providerDefaults: overrides }
    })()
  } catch (err) {
    if (err.refusal) return err.refusal
    throw err
  }
  notify()
  return { ok: true, applied: changes, ...saved }
}

// Human actions are only valid against an enabled project's items (HZ-207;
// the error code stays project_not_active, which waPollVotes.js keys on).
function disabledProject(item) {
  return !isProjectEnabled(item.project_id)
}

// ---- mutations ----

const touch = "updated_at = datetime('now')"
// detail (HZ-373): the full failure message behind a check headline in
// `text`, for "Show details"; null for every other event.
export function addEvent(id, { who, text, color, initials, detail = null, verdict = null }) {
  db.prepare('INSERT INTO event (item_id, who, text, color, initials, detail, verdict) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    who,
    text,
    color,
    initials,
    detail,
    verdict,
  )
}

// HZ-976: the one event that says a stranded item (goldenCases.js
// goldenCasesStranded) goes on without golden cases. Written once per item,
// by whichever reaches it first: the first gate's approval or a guarded
// step's dispatch (orchestrator.js refuseWithoutGoldenCases).
export function noteGoldenWaiver(id) {
  if (db.prepare('SELECT 1 FROM event WHERE item_id = ? AND text LIKE ? LIMIT 1').get(id, `${WAIVER_PREFIX}%`)) return
  const label = goldenSubstep(getItem(id))?.label ?? 'the golden-cases sub-step'
  addEvent(id, {
    who: 'Horizon',
    text: `${WAIVER_PREFIX} “${label}” never ran (it was added before HZ-976), so this item goes on without approved golden cases`,
    color: '#DFA200',
    initials: 'HZ',
  })
}

// HZ-384: a humanOnly gate (domain/steps.json) passes only with `proof` —
// the object app.js's humanAuthorized() mints after a session and a valid gate
// PIN. Every approver reaches this one function, so a caller without it
// (WhatsApp, the caretaker, a token, any route added later) is refused here,
// the gate stays pending and the refusal is logged. `planHash` is the plan
// the approver was shown: a newer plan since then is refused, not approved.
// HZ-446: the PIN applies to every humanOnly gate; the run plan checks only to
// Approve the run, the one gate that approves a run plan.
//
// HZ-991: `filedSubset` (the seqs chosen to file now, or null for all) is
// stored on that decision's row as an audit; `holds` (planFiling.holdPlan)
// are written under it, in the same transaction. Both at Approve & file only.
//
// HZ-642: `filedAutopilot` ('default' | 'off') is the Approve & file card's
// Autopilot choice for the items the Plan files, stored on that decision's
// row. Off is kept only while the project's Autopilot is on — the only mode
// the per-item override changes — and is otherwise recorded as 'default'.
export function approveGate(
  id,
  stepIndex,
  notes,
  actor = 'You',
  {
    proof = null,
    planHash = null,
    runner = null,
    goldenHash = null,
    filedAutopilot = null,
    exceptions = null,
    commandIndex = null,
    commandHash = null,
    designSkipReason = null,
    designRunId = null,
    filedSubset = null,
    holds = null,
  } = {},
) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it) || isAbandoned(it) || STEPS[it.cursor].kind !== 'gate') return { error: 'not_at_gate' }
  if (stepIndex !== it.cursor) return { error: 'stale_step' }

  let approvedHash = null
  let approvedRunner = null
  // HO-843: what the approval stores per command, and the one command a
  // per-command re-approval approves (null on a full approval).
  let approvedCommands = null
  let approvedCommand = null
  if (isHumanOnlyGate(stepIndex)) {
    if (!isHumanProof(proof)) {
      addEvent(id, {
        who: actor,
        text: `could not approve “${STEPS[stepIndex].label}”: it needs a human with the gate PIN — the gate stays open`,
        color: '#9C333E',
        initials: '✕',
      })
      notify()
      return { error: 'human_pin_required' }
    }
  }
  // HO-844: Accept with exceptions — { exceptions: [{ lineId, reason }],
  // linesHash } — needs the gate PIN's proof whatever the gate, so Autopilot,
  // WhatsApp and a token never pass it, and is checked against the item's own
  // stored Verify run (gateExceptions.checkAccept).
  let excepted = null
  if (exceptions != null) {
    if (!isHumanProof(proof)) {
      addEvent(id, {
        who: actor,
        text: `could not accept “${STEPS[stepIndex].label}” with exceptions: it needs a human with the gate PIN — the gate stays open`,
        color: '#9C333E',
        initials: '✕',
      })
      notify()
      return { error: 'human_pin_required' }
    }
    const checked = checkAccept(it, exceptions)
    if (checked.error) return checked
    excepted = checked.rows
  }
  if (stepIndex === APPROVE_RUN_GATE_INDEX) {
    const plan = currentRunPlan(id)
    if (!plan) return { error: 'run_plan_missing' }
    if (planHash != null && planHash !== plan.hash) return { error: 'run_plan_changed' }
    // HZ-491: the runner the card showed, so an image pinned or cleared
    // since the load is not approved unseen.
    if (runner != null && runner !== plan.runner) return { error: 'run_plan_changed' }
    // HO-837: after the PIN proof, so a valid PIN is refused too until the
    // newest Preflight passed for this plan and runner.
    const preflight = preflightCheck(id, plan)
    if (preflight.error) {
      const why =
        preflight.error === 'preflight_unmet'
          ? `Preflight has ${preflight.unmet.length} unmet prerequisite${preflight.unmet.length === 1 ? '' : 's'} (${preflight.unmet
              .map((u) => `${u.kind} ${u.name}`)
              .join(', ')
              .slice(0, 300)})`
          : PREFLIGHT_REFUSALS[preflight.error]
      addEvent(id, {
        who: actor,
        text: `could not approve “${STEPS[stepIndex].label}”: ${why} — the gate stays open`,
        color: '#9C333E',
        initials: '✕',
      })
      notify()
      return preflight
    }
    // HO-839: and only once this plan rehearsed clean — enforced here, for
    // every approver (card, WhatsApp, caretaker), not only by the card.
    const rehearsed = rehearsalCheck(id, plan)
    if (rehearsed.error) {
      addEvent(id, {
        who: actor,
        text: `could not approve “${STEPS[stepIndex].label}”: ${rehearsed.reason ? `the rehearsal failed (${rehearsed.reason})` : 'the plan has no clean rehearsal'} — send it back to Run plan or re-run Preflight`,
        color: '#9C333E',
        initials: '✕',
      })
      notify()
      return rehearsed
    }
    // HO-843: a one-command patch waiting here is re-approved for that
    // command only, and only with the command and hashes the card showed.
    // Without a waiting patch the whole plan is approved, and every command
    // hash and the frame hash are stored with it.
    const pending = commandPatchOf(id, plan)
    if (pending) {
      if (commandIndex == null) {
        addEvent(id, {
          who: actor,
          text: `could not approve “${STEPS[stepIndex].label}”: command ${pending.index + 1} of ${pending.count} was patched — approve it from its card, which shows the change — the gate stays open`,
          color: '#9C333E',
          initials: '✕',
        })
        notify()
        return { error: 'command_patch_pending' }
      }
      if (commandIndex !== pending.index || commandHash !== pending.commandHash || planHash !== plan.hash) return { error: 'run_plan_changed' }
      // HO-845: and only once the patched command passed its contract audit,
      // preflight and rehearsal, in that order, for this very hash — checked
      // after the PIN proof, for every approver, not only by the card.
      const checks = commandCheckGate(id, pending.index, pending.commandHash)
      if (checks.error) {
        addEvent(id, {
          who: actor,
          text: `could not approve “${STEPS[stepIndex].label}”: ${
            checks.failedStage
              ? `command ${pending.index + 1} failed its ${COMMAND_STAGE_LABELS[checks.failedStage]} (${checks.reason})`
              : `command ${pending.index + 1} has not passed its contract audit, preflight and rehearsal yet`
          } — the gate stays open`,
          color: '#9C333E',
          initials: '✕',
        })
        notify()
        return checks
      }
      const row = selectCommandApproval.get(id)
      const stored = parseCommandHashes(row.approved_command_hashes_json)
      approvedCommands = { hashes: stored.map((h, i) => (i === pending.index ? pending.commandHash : h)), frame: row.approved_frame_hash }
      approvedCommand = { index: pending.index, count: pending.count, hash: pending.commandHash }
    } else {
      if (commandIndex != null || commandHash != null) return { error: 'run_plan_changed' }
      approvedCommands = { hashes: commandHashesOf(plan.block), frame: frameHashOf(latestArtifact(id, RUN_PLAN_STEP_INDEX), plan.block) }
    }
    approvedHash = plan.hash
    approvedRunner = plan.runner
  }
  // HZ-541: the first gate approves the item's golden cases as one set, and
  // only the set the approver was shown. A caller with no table to show
  // (WhatsApp, the caretaker) sends no hash, so it is refused.
  let golden = null
  // HZ-976: a stranded item has no set to approve and never will.
  const goldenWaived = FIRST_GATE_INDEXES.includes(stepIndex) && goldenCasesStranded(it)
  if (FIRST_GATE_INDEXES.includes(stepIndex) && goldenCasesEnforced(it)) {
    golden = checkGoldenApproval(it, goldenHash)
    if (golden.error) {
      if (goldenHash == null) {
        addEvent(id, {
          who: actor,
          text: `could not approve “${STEPS[stepIndex].label}”: ${golden.message} — the gate stays open`,
          color: '#9C333E',
          initials: '✕',
        })
        notify()
      }
      return golden
    }
  }
  // HO-852: and freezes the design canvas the approver was shown, or records
  // why it approves without one. Like golden cases, a caller that shows no
  // canvas (WhatsApp, the caretaker) names no run and gives no reason, so it
  // is refused — unless the step 1 verdict already skipped the design.
  let design = null
  if (FIRST_GATE_INDEXES.includes(stepIndex) && designRequired(it)) {
    design = checkDesignApproval(it, { skipReason: designSkipReason, runId: designRunId })
    if (design.error) {
      if (designRunId == null && designSkipReason == null) {
        addEvent(id, {
          who: actor,
          text: `could not approve “${STEPS[stepIndex].label}”: ${design.message} — the gate stays open`,
          color: '#9C333E',
          initials: '✕',
        })
        notify()
      }
      return design
    }
  }

  let filed = null
  if (stepIndex === APPROVE_FILE_GATE_INDEX) {
    const mode = (hasNoProject(db, it.project_id) ? null : selectProjectAutopilot.get(it.project_id)?.autopilot) ?? 'off'
    filed = filedAutopilot === 'off' && mode === 'on' ? 'off' : 'default'
    if (filedAutopilot === 'off' && filed !== 'off') {
      addEvent(id, {
        who: actor,
        text: `asked to file these items with Autopilot off, but Autopilot is ${mode} for this project — they file with the project default`,
        color: '#9C333E',
        initials: '✕',
      })
    }
  }

  const trimmed = (notes || '').trim()
  // HZ-710: the move, the decision and its follow-ons land together or not at all.
  const moved = db.transaction(() => {
    const move = moveItem(id, {
      action: 'approve',
      who: actor,
      note: trimmed,
      proof,
      fields: approvedHash
        ? {
            approved_plan_hash: approvedHash,
            approved_runner: approvedRunner,
            approved_command_hashes_json: JSON.stringify(approvedCommands.hashes),
            approved_frame_hash: approvedCommands.frame,
            command_patch_json: null,
          }
        : {},
    })
    if (move.error) return move
    const decision = db
      .prepare(
        'INSERT INTO gate_decision (item_id, step_index, decision, notes, decided_by, plan_hash, filed_autopilot, filed_subset, command_index, command_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        stepIndex,
        'approved',
        trimmed,
        actor,
        approvedHash,
        filed,
        filed && Array.isArray(filedSubset) ? JSON.stringify(filedSubset) : null,
        approvedCommand?.index ?? null,
        approvedCommand?.hash ?? null,
      )
    // HZ-991: the drafts this approval holds (planFiling.holdPlan), under it.
    if (filed && holds?.length) insertPlanHolds(id, Number(decision.lastInsertRowid), holds, actor)
    if (excepted) insertExceptions(id, Number(decision.lastInsertRowid), excepted, actor)
    if (golden?.set) approveGoldenCases(id, golden.set, actor)
    if (goldenWaived) noteGoldenWaiver(id)
    if (design?.canvas) approveCanvas(id, design.canvas, actor)
    if (design?.skip) skipDesign(id, design.skip.reason, actor)
    if (trimmed) {
      // Approval notes are direction for whoever runs next — queue as feedback
      // so the next dispatched agent step receives and must address them.
      db.prepare('INSERT INTO feedback (item_id, target, message) VALUES (?, ?, ?)').run(
        id,
        STEPS[move.toIndex]?.agent || '',
        trimmed,
      )
    }
    return move
  })()
  if (moved.error) return moved
  addEvent(id, {
    who: actor,
    text: `approved: ${STEPS[stepIndex].label.toLowerCase()}${approvedCommand ? ` — command ${approvedCommand.index + 1} of ${approvedCommand.count}` : ''}${trimmed ? ' — ' + trimmed : ''}`,
    color: '#5E4380',
    initials: '✓',
  })
  if (design?.skip) {
    addEvent(id, {
      who: actor,
      text: `approved without a design${design.skip.verdict ? ' (the step 1 verdict skipped it)' : ''}: ${design.skip.reason}`,
      color: '#5E4380',
      initials: '✓',
    })
  }
  if (excepted) {
    const lines = excepted.map((row) => row.lineId)
    addEvent(id, {
      who: actor,
      text: `accepted with ${excepted.length} exception${excepted.length === 1 ? '' : 's'}: metric line${lines.length === 1 ? '' : 's'} ${lines.join(', ')}`,
      color: '#5E4380',
      initials: '✓',
    })
  }
  notify()
  agentRunner.kick(id)
  const closed = isClosed(getItem(id))
  if (closed) wakeDependents(id)
  return { ok: true, closed }
}

// HZ-642: true when the Plan's newest Approve & file approval chose Autopilot
// off for the items it files. A send-back writes a 'rejected' row and the
// re-approval a new 'approved' one, so the newest approval's choice wins.
export function filedAutopilotOff(itemId) {
  const row = db
    .prepare(
      "SELECT filed_autopilot FROM gate_decision WHERE item_id = ? AND step_index = ? AND decision = 'approved' ORDER BY id DESC LIMIT 1",
    )
    .get(itemId, APPROVE_FILE_GATE_INDEX)
  return row?.filed_autopilot === 'off'
}

// Rejection is not a dead end: the item rolls back to the agent step whose
// work was judged, the feedback is queued for that agent, and the orchestrator
// re-runs it (attempt N+1) before returning to the gate.
//
// targetStepIndex lets a human pick a specific earlier agent step instead of
// the nearest-preceding one (HZ-51). It is validated here, server-side,
// before any side effect: only legal from a gate, and only to an agent step
// strictly earlier than that gate — an attacker or a bug can't move an item
// forward or onto another gate. Walking back to an earlier index still means
// every gate between it and here is crossed again on the way forward, so no
// checkpoint is skipped. Omitting it reproduces today's exact behavior,
// including the Accept-gate exception.
//
// HZ-540: targetSubstepId, with targetStepIndex as its anchor, sends the item
// back to one of its sub-steps — one substepReworkTargets offers, checked the
// same way. The cursor goes to the anchor and substep_cursor names the
// sub-step. Every other send-back leaves the item at no sub-step.
//
// HZ-710: a wrapper over moveItem — a return to the target, or a retry of the
// step the item is on — keeping this route's own target rules, refusals and
// event until "Retire the old move routes". `proof` is the gate PIN's: only
// a send-back with it releases a rule block (HZ-346).
//
// HO-851: a send-back to the item's design sub-step opens a design round
// (substep_pending_json): its brief is the note, and it names this gate, so
// the round can come straight back here (designRounds.js). `force` is
// forceDesign's override: the round is a forced one, with its reason.
export function requestChanges(id, target, feedbackText, actor = 'You', targetStepIndex = null, targetSubstepId = null, { proof = null, force = null } = {}) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }

  // A send-back never crosses into another kind's rows: the walk and any
  // explicit target both stop at this item's own first step (HZ-377).
  const first = firstStepIndex(itemKindOf(it))
  const atGate = STEPS[it.cursor]?.kind === 'gate'
  let substep = null
  if (targetSubstepId != null) {
    substep =
      targetStepIndex == null
        ? null
        : (substepReworkTargets(it).find((t) => t.index === targetStepIndex && t.substepId === targetSubstepId) ?? null)
    if (!substep) return { error: 'invalid_target' }
  }
  if (targetStepIndex != null) {
    const validTarget =
      Number.isInteger(targetStepIndex) &&
      targetStepIndex >= first &&
      targetStepIndex < it.cursor &&
      STEPS[targetStepIndex]?.kind === 'agent' &&
      !isServerStep(targetStepIndex) &&
      !laneSkips(it).has(targetStepIndex)
    if (!atGate || !validTarget) return { error: 'invalid_target' }
  }

  // The target is resolved before any side effect, so a refusal below cancels
  // and writes nothing.
  let reworkIdx = it.cursor
  if (atGate) {
    // HZ-708: with no step chosen, the gate's declared default (steps.json
    // sendBackTo) — the step that produced what the gate reviews. Accept the
    // code sends back to the implement step, not the Review step before it;
    // Approve the run to Run plan (HZ-384). A lane that skips the default
    // walks back instead (HZ-435), never onto a server step (HZ-446).
    reworkIdx = targetStepIndex != null ? targetStepIndex : defaultReworkTarget(it.cursor, itemKindOf(it), it)
  }
  const move =
    reworkIdx === it.cursor
      ? { action: 'retry', substepId: null }
      : { action: 'return', toKey: stepKeyAt(reworkIdx), substepId: substep ? substep.substepId : null }
  // HZ-708: merged code is never rewound — no step before Accept the code.
  const planned = planMove(it, move)
  if (planned.error) return { error: planned.error === 'merged' ? 'merged_target' : 'invalid_target' }

  agentRunner.cancel(id, 'rejected')
  // HZ-541: an approved golden-cases set survives every send-back but one to
  // the sub-step that writes it, which regenerates it for a new approval.
  if (substep && substepsOf(it).find((s) => s.id === substep.substepId)?.output === GOLDEN_CASES_OUTPUT) clearGoldenCases(id)
  // HO-852: so does a frozen design canvas, sent back to the design sub-step.
  if (substep && substepsOf(it).find((s) => s.id === substep.substepId)?.output === DESIGN_OUTPUT) clearDesignSpec(id)

  const reworkAgent = STEPS[reworkIdx].kind === 'agent' ? STEPS[reworkIdx].agent : null
  const design = substep ? designSubstepOf(it, substep.index) : null
  const fields =
    design && design.id === substep.substepId
      ? {
          substep_pending_json: encodePending({
            returnKey: atGate ? stepKeyAt(it.cursor) : null,
            brief: feedbackText || '(no notes)',
            kind: force ? 'forced' : 'run',
            overrideReason: force ? force.reason : null,
            who: actor,
          }),
        }
      : {}
  const moved = db.transaction(() => {
    const result = moveItem(id, { ...move, who: actor, note: feedbackText || '', proof, fields })
    if (result.error) return result
    if (atGate) {
      db.prepare('INSERT INTO gate_decision (item_id, step_index, decision, notes, decided_by) VALUES (?, ?, ?, ?, ?)').run(
        id,
        it.cursor,
        'rejected',
        feedbackText || '',
        actor,
      )
    }
    // HZ-709: the row names the step it was sent back to by key, too.
    db.prepare('INSERT INTO feedback (item_id, target, message, step_key) VALUES (?, ?, ?, ?)').run(
      id,
      reworkAgent || target || '',
      feedbackText || '(no notes)',
      stepKeyAt(reworkIdx),
    )
    return result
  })()
  if (moved.error) return moved
  addEvent(id, {
    who: actor,
    text: `requested changes on ${target || 'this step'}${feedbackText ? ': ' + feedbackText : ''} — sent back to the ${(substep ? substep.label : STEPS[reworkIdx].label).toLowerCase()} step`,
    color: '#9C333E',
    initials: 'YOU',
  })
  notify()
  agentRunner.kick(id)
  return { ok: true }
}

// HO-851: "Design it anyway" — the owner runs a design sub-step its verdict
// skipped, with a reason. From a gate the sub-step is a send-back target of,
// and only while its latest round is a skip (otherwise a plain send-back is
// the way). The send-back is requestChanges's, so it checks, cancels, moves,
// logs and kicks exactly as any other; the reason is its note, the round's
// brief and its override reason, stored when the round finishes. Refusals:
// reason_required, not_found, unknown_substep, not_at_gate, not_skipped, and
// requestChanges's own.
export function forceDesign(id, substepId, reason, actor = 'You', { proof = null } = {}) {
  const why = typeof reason === 'string' ? reason.trim() : ''
  if (!why) return { error: 'reason_required' }
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }
  const sub = designSubstepOf(it)
  if (!sub || sub.id !== substepId) return { error: 'unknown_substep' }
  const target = substepReworkTargets(it).find((t) => t.substepId === sub.id && t.index === sub.anchor)
  if (!target) return { error: 'not_at_gate' }
  if (latestRound(id, sub.id)?.kind !== 'skip') return { error: 'not_skipped' }
  const result = requestChanges(id, STEPS[it.cursor].label, why, actor, target.index, sub.id, { proof, force: { reason: why } })
  if (result.error) return result
  addEvent(id, { who: actor, text: `Design it anyway: ${why}`, color: '#9C333E', initials: 'YOU' })
  notify()
  return { ok: true }
}

// HZ-713: whether the item carries a rule block — the /pause route asks for
// the gate PIN before a resume that would clear one.
export function hasRuleBlock(id) {
  return db.prepare('SELECT rule_block_json IS NOT NULL AS blocked FROM work_item WHERE id = ?').get(id)?.blocked === 1
}

// HZ-710: the route's return, retry and reopen (approve and abandon keep
// their own paths, with their checks), and HZ-920's skip (Move to… → Close).
// A return or retry re-runs from the target with `note` as that step's
// feedback; a return to a gate, or a skip to the final gate, waits there for
// a new decision. A reopen of an item that has a GitHub issue is refused:
// the next sync would close it again, so it is reopened on GitHub.
export function moveByHuman(id, { action, toKey = null, note = '', who = 'You', proof = null }) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  const planned = planMove(it, { action, toKey })
  if (planned.error) return planned
  if (action === 'reopen' && it.repo && it.issue != null) {
    return { error: 'reopen_on_github', hint: `Reopen issue #${it.issue} on GitHub; Horizon follows it.` }
  }
  // HO-875: the same for an sl item: its Task is the source of truth.
  if (action === 'reopen' && it.repo && it.task_id != null) {
    return { error: 'reopen_on_task', hint: `Reopen Task ${it.task_id}; Horizon follows it.` }
  }
  const trimmed = (note || '').trim()
  if (action !== 'reopen') agentRunner.cancel(id, 'superseded')
  const moved = db.transaction(() => {
    const result = moveItem(id, { action, toKey, who, note: trimmed, proof })
    if (result.error) return result
    if (trimmed && STEPS[result.toIndex]?.kind === 'agent') {
      db.prepare('INSERT INTO feedback (item_id, target, message, step_key) VALUES (?, ?, ?, ?)').run(
        id,
        STEPS[result.toIndex].agent || '',
        trimmed,
        result.move.toKey,
      )
    }
    return result
  })()
  if (moved.error) return moved
  const label = STEPS[moved.toIndex]?.label ?? ''
  // HZ-920: a skip (Move to… → Close) moves forward, so it is not "back".
  const text =
    action === 'reopen'
      ? 'reopened this item'
      : action === 'retry'
        ? `retried “${label}”`
        : action === 'skip'
          ? `moved this item to “${label}”`
          : `moved this item back to “${label}”`
  addEvent(id, { who, text: `${text}${trimmed ? ': ' + trimmed : ''}`, color: '#DFA200', initials: 'YOU' })
  notify()
  agentRunner.kick(id)
  return { ok: true, move: moved.move }
}

// HZ-710: the item's newest item_move row, in the route's shape, or null.
export function lastMove(id) {
  const row = db.prepare('SELECT * FROM item_move WHERE item_id = ? ORDER BY id DESC LIMIT 1').get(id)
  if (!row) return null
  return { id: row.id, itemId: row.item_id, who: row.who, fromKey: row.from_key, toKey: row.to_key, action: row.action, note: row.note }
}

export function setPaused(id, paused) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }

  // HZ-346: Resume is the owner's retry for a rule-blocked item, so it clears
  // the block; Pause leaves it.
  const unblock = paused ? '' : 'rule_block_json = NULL, '
  const pausedSet = paused ? PAUSE_SET : 'paused = 0'
  db.prepare(`UPDATE work_item SET ${pausedSet}, ${unblock}${touch} WHERE id = ?`).run(id)
  addEvent(id, {
    who: 'You',
    text: paused ? 'paused agent work on this item' : 'resumed work',
    color: '#5E4380',
    initials: 'YOU',
  })
  notify()
  // HZ-194: pause, not cancel — a running attempt checkpoints its work first.
  if (paused) agentRunner.pause(id)
  else agentRunner.kick(id)
  // HZ-385: the state just written, so the page can show it without waiting
  // for the stream.
  return { ok: true, paused: Boolean(paused) }
}

// The human leg of specialist routing: confirm or override the persona the PM
// proposed (usually at the intake gate; the next dispatch reads the item).
//
// One slot per agent (HZ-125): setting the QA persona leaves the Eng one alone,
// so the write merges rather than replaces. Because `it.personas` already came
// through personasFromRow, the first call on a pre-HZ-125 item carries its
// translated legacy value into personas_json instead of dropping it.
export function setPersona(id, agent, persona) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }
  const overlay = projectOverlayFor(it.project_id)
  if (!isPersona(agent, persona, overlay)) return { error: 'bad_persona' }

  const merged = { ...it.personas, [agent]: persona }
  db.prepare(`UPDATE work_item SET personas_json = ?, ${touch} WHERE id = ?`).run(JSON.stringify(merged), id)
  addEvent(id, {
    who: 'You',
    text: `set the ${agent} specialist persona to ${personaLabel(agent, persona, overlay)}`,
    color: '#5E4380',
    initials: 'YOU',
  })
  notify()
  return { ok: true }
}

// Priority changes arrive from the UI or the WhatsApp concierge; either way
// it is the human speaking. GitHub label mirroring lives in the route (best
// effort) — this only owns the database and the activity trail.
//
// HZ-135 deleted the `export const PRIORITIES` that stood here. The vocabulary
// is domain/priorities.json's; its one caller (the POST /api/items/:id/priority
// body enum in app.js) now reads the binding directly, so there is no re-export
// to keep in step.
//
// HZ-1055: `actor` names who set it in the event log — the session user from
// /priority; without one the event says 'You', as the WhatsApp route's does.
export function setPriority(id, priority, { actor = 'You' } = {}) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }
  if (!isPriority(priority)) return { error: 'bad_priority' }
  if (it.priority === priority) return { ok: true, unchanged: true }

  db.prepare(`UPDATE work_item SET priority = ?, ${touch} WHERE id = ?`).run(priority, id)
  addEvent(id, {
    who: actor,
    text: `set the priority to ${priority} (was ${it.priority})`,
    color: '#5E4380',
    initials: 'YOU',
  })
  notify()
  return { ok: true }
}

// HZ-1049: turn Autopilot off (or back on) for one Task-backed (sl) item. On
// such an item work_item.autopilot_off is the state itself — no Task sync
// writes it after filing — so the route stores it here and calls no farm.
// A GitHub item's state stays its issue's `autopilot-off` label, synced by
// upsertFromGithub, so it is refused. Auth is the route's.
export function setItemAutopilotOff(id, off) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (!isTaskBackedItem(it)) return { error: 'not_task_backed' }
  const value = off ? 1 : 0
  if ((it.autopilot_off ? 1 : 0) === value) return { ok: true, unchanged: true }

  db.prepare(`UPDATE work_item SET autopilot_off = ?, ${touch} WHERE id = ?`).run(value, id)
  addEvent(id, { who: 'You', text: autopilotOffEventText(off), color: '#5E4380', initials: 'YOU' })
  notify()
  return { ok: true }
}

// Soft delete (HZ-59): a human stops a work item that should not proceed.
// Dropping work is at least as consequential as approving it, so the route
// gates this behind the same human gate PIN as gate approval — see app.js.
// DB write + run cancellation happen here, BEFORE the route's best-effort
// GitHub close: closing the issue fires Horizon's own issues.closed webhook
// back at itself, and upsertFromGithub must see abandoned_at already set or
// it would race to reclassify this item as completed instead.
//
// HZ-354: removeDependentLinks also drops every link where this item is the
// blocker, in the same transaction as the abandon — both land or neither
// does. Only those edges go: this item's own "blocked by" links and every
// dependent row stay as they are. Each unlinked dependent gets one event
// naming this item, closed or abandoned dependents included.
export function abandonItem(id, reason, actor = 'You', { removeDependentLinks = false } = {}) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'already_abandoned' }
  const trimmed = (reason || '').trim()
  if (!trimmed) return { error: 'reason_required' }

  // Stop dispatch first: a superseded/cancelled run must not keep burning a
  // farm concurrency slot on work that's about to be marked abandoned.
  agentRunner.cancel(id, 'cancelled')
  const removedLinks = db.transaction(() => {
    // HZ-710: the abandon is a move too — logged before the flag is set.
    moveItem(id, { action: 'abandon', who: actor, note: trimmed })
    db.prepare(
      `UPDATE work_item SET abandoned_at = datetime('now'), abandoned_reason = ?, abandoned_by = ?, ${touch} WHERE id = ?`,
    ).run(trimmed, actor, id)
    addEvent(id, { who: actor, text: `abandoned this item: ${trimmed}`, color: '#9C333E', initials: 'YOU' })
    if (!removeDependentLinks) {
      // HZ-78: a dependent can never wait this blocker out — surface it on every
      // live dependent instead of leaving it silently stuck (see escalateDependents).
      escalateDependents(id, actor)
      return []
    }
    const dependentIds = selectDependentIds.all(id).map((row) => row.item_id)
    db.prepare('DELETE FROM work_item_dependency WHERE depends_on_id = ?').run(id)
    for (const depId of dependentIds) {
      addEvent(depId, {
        who: actor,
        text: `removed the dependency on ${id} (${it.title}): it was abandoned`,
        color: '#5E4380',
        initials: 'YOU',
      })
    }
    return dependentIds
  })()
  // HZ-802: an abandoned item never merges, so a blocking ask that filed it
  // stops holding its asker (lifecycle askStartHold). An asker at its start
  // step is told; every asker is kicked, and kick() re-checks, so one still
  // blocked by the edge no-ops.
  const askHolders = askHolderIds(id)
  for (const holderId of askHolders) {
    const holder = getItem(holderId)
    if (holder && (holder.cursor === IMPLEMENT_STEP_INDEX || holder.cursor === EXECUTE_STEP_INDEX) && !isAbandoned(holder)) {
      addEvent(holderId, { who: 'Horizon', text: `ask hold released: ${id} was abandoned`, color: '#5E4380', initials: 'HZ' })
    }
  }
  notify()
  for (const holderId of askHolders) agentRunner.kick(holderId)
  if (!removeDependentLinks) return { ok: true }
  // Same as removeDependency: a dependent whose last open blocker just went
  // is runnable again and must start without waiting for another trigger.
  for (const depId of removedLinks) agentRunner.kick(depId)
  return { ok: true, removedLinks }
}

// Standalone feedback (UI form or an ingested GitHub comment). If the item is
// sitting on an agent step and not paused, the in-flight run is superseded and
// the step re-runs (attempt N+1) with this feedback injected; otherwise the
// row waits (delivered_at NULL) for the next dispatch — dispatchToFarm picks
// up all undelivered rows. Rejection feedback still flows via requestChanges.
// `actor` names who left it in the event log (HZ-790: "<name> via WhatsApp");
// without one the event says 'You', or 'GitHub' for an ingested comment.
// HO-875: `taskCommentId` is an sl Task comment's id, deduped like ghCommentId.
export function addFeedback(id, { message, target = '', source = 'ui', ghCommentId = null, taskCommentId = null, actor = null }) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (disabledProject(it)) return { error: 'project_not_active' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  if (isClosed(it)) return { error: 'closed' }
  if (isAbandoned(it)) return { error: 'abandoned' }

  if (ghCommentId != null) {
    const seen = db.prepare('SELECT id FROM feedback WHERE gh_comment_id = ?').get(ghCommentId)
    if (seen) return { ok: true, duplicate: true }
  }
  if (taskCommentId != null) {
    const seen = db.prepare('SELECT id FROM feedback WHERE item_id = ? AND task_comment_id = ?').get(id, taskCommentId)
    if (seen) return { ok: true, duplicate: true }
  }

  const text = String(message || '').trim().slice(0, 2000)
  if (!text) return { error: 'empty_message' }
  const step = STEPS[it.cursor]
  db.prepare('INSERT INTO feedback (item_id, target, message, source, gh_comment_id, task_comment_id) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    target || (step?.kind === 'agent' ? (step.agent ?? '') : ''),
    text,
    source,
    ghCommentId,
    taskCommentId,
  )
  const fromGithub = source === 'github'
  const fromTask = source === 'sl' // HO-875: an ingested sl Task comment
  addEvent(id, {
    who: actor ?? (fromGithub ? 'GitHub' : fromTask ? 'Task' : 'You'),
    text: `left feedback: ${text.slice(0, 200)}`,
    color: fromGithub || fromTask ? '#2A2A2E' : '#5E4380',
    initials: fromGithub ? 'GH' : fromTask ? 'TK' : 'YOU',
  })

  if (step?.kind === 'agent' && !it.paused) {
    // Supersede the current attempt so the agent re-runs with the feedback.
    agentRunner.cancel(id, 'superseded')
    notify()
    agentRunner.kick(id)
    return { ok: true, rerun: true }
  }
  notify()
  return { ok: true, queued: true }
}

// HZ-236: queues a message for the item's next agent dispatch, once. Unlike
// addFeedback it never cancels or re-kicks anything — step 9's overlap check
// writes onto OTHER items, whose running steps must not be touched — and a
// message already on the item (delivered or not) is not queued again, so
// re-running step 9 never leaves a second copy.
export function queueFeedbackOnce(id, { message, target = 'Eng', source = 'overlap' }) {
  if (!getItem(id)) return { error: 'not_found' }
  const text = String(message || '').trim().slice(0, 2000)
  if (!text) return { error: 'empty_message' }
  if (db.prepare('SELECT 1 FROM feedback WHERE item_id = ? AND message = ?').get(id, text)) return { ok: true, duplicate: true }
  db.prepare('INSERT INTO feedback (item_id, target, message, source) VALUES (?, ?, ?, ?)').run(id, target, text, source)
  addEvent(id, { who: 'Horizon', text: `queued feedback for the next agent step: ${text.slice(0, 200)}`, color: '#5E4380', initials: 'HZ' })
  notify()
  return { ok: true, queued: true }
}

const DEMO_PURGE = 'demo purge'

// Remove the BF-* demo items (called when real GitHub sync is connected), with
// every row that references them. The rows come from HZ-641's planner
// (accountPurge.planDeletes), which walks the schema's foreign keys, so a
// table added later is covered with no edit here. One transaction: a throw
// leaves every table as it was.
export function purgeDemoItems() {
  const ids = db.prepare("SELECT id FROM work_item WHERE id LIKE 'BF-%'").all().map((r) => r.id)
  if (ids.length === 0) return
  ids.forEach((id) => agentRunner.cancel(id, 'cancelled'))
  db.transaction(() => {
    const refs = references()
    const plan = planDeletes([{ table: 'work_item', column: 'id', values: ids }], refs, { label: DEMO_PURGE })
    // Only BF-* items and the rows under them go. The walk goes down from the
    // seeds, so it reaches another work item only through a work_item column
    // that references work_item (none today), and a parent table never.
    if (plan.remove.get('work_item')?.size !== ids.length) {
      throw new Error(`${DEMO_PURGE}: the walk reached a work item that is not BF-*`)
    }
    const parents = new Set(['project', 'user', ...refs.filter((r) => r.table === 'work_item').map((r) => r.parent)])
    parents.delete('work_item')
    const reached = [...parents].filter((table) => plan.remove.has(table))
    if (reached.length > 0) throw new Error(`${DEMO_PURGE}: the walk reached parent table ${reached.join(', ')}`)
    applyDeletes(plan, { label: DEMO_PURGE })
  })()
  notify()
}

// ---- issue body <-> structured fields ----
// Inverse of composeIssueBody in github.js: lifts "## Outcome", "## Success
// metric" and "## Guardrails" sections out of an issue body. Bodies without
// those headings land wholesale in desc.

export function parseIssueBody(body) {
  const text = (body || '').replace(/\r\n/g, '\n').trim()
  const result = { desc: '', metric: '', guardrails: '' }
  if (!text) return result

  const KEYS = { outcome: 'desc', 'success metric': 'metric', guardrails: 'guardrails' }
  const parts = text.split(/^##\s+/m)
  const preamble = parts.shift().trim()
  for (const part of parts) {
    const newline = part.indexOf('\n')
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim().toLowerCase()
    const content = (newline === -1 ? '' : part.slice(newline + 1)).trim()
    const key = KEYS[heading]
    if (key && content) result[key] = content
  }
  if (!result.desc) result.desc = preamble || text
  return result
}

// HZ-435: which of the three plan sections an issue body lacks, in order. A
// heading with nothing under it counts as missing. parseIssueBody cannot
// answer this: it copies a heading-less body into desc. Read-only.
export const PLAN_SECTIONS = ['Outcome', 'Success metric', 'Guardrails']

export function missingPlanSections(body) {
  const text = (body || '').replace(/\r\n/g, '\n').trim()
  const present = new Set()
  for (const part of text.split(/^##\s+/m).slice(1)) {
    const newline = part.indexOf('\n')
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim().toLowerCase()
    if (newline !== -1 && part.slice(newline + 1).trim()) present.add(heading)
  }
  return PLAN_SECTIONS.filter((name) => !present.has(name.toLowerCase()))
}

// The item synced from this repo's issue, or null.
export function findItemByIssue(repoFullName, issue) {
  const row = db.prepare('SELECT id FROM work_item WHERE repo = ? AND issue = ?').get(repoFullName, issue)
  return row ? getItem(row.id) : null
}

// HO-875: the sl item backed by this repo's Task `taskNumber`, or null.
export function findItemByTask(repoFullName, taskNumber) {
  const ref = taskRef(taskNumber)
  if (ref == null || typeof repoFullName !== 'string') return null
  const row = db.prepare('SELECT id FROM work_item WHERE repo = ? AND task_id = ?').get(repoFullName, ref)
  return row ? getItem(row.id) : null
}

// HO-875: what forRepo(repo).tracker.createIssue or findSplitIssue just
// filed or found, into the store; returns its item, or null. A GitHub issue
// syncs through upsertFromGithub and is looked up by issue, as the filing
// call sites always did; an sl repo's Task is recorded by recordTask (its own
// <prefix>-<n> id) and looked up by Task.
//
// HZ-1066: the record Horizon filed is then renamed `<id>: <title>` on its
// tracker (trackerTitles.js): the flag marks it, and one attempt runs off this
// call, which stays synchronous. A record found already coded (a re-run of a
// split or import) is left alone.
export function recordFiled(issue, repoFullName) {
  let item
  if (findRepo(repoFullName)?.backend === 'sl') {
    recordTask(issue, repoFullName)
    item = findItemByTask(repoFullName, issue?.number)
  } else {
    upsertFromGithub(issue, repoFullName)
    item = findItemByIssue(repoFullName, issue.number)
  }
  if (item && issue?.title !== codedTitle(item.id, item.title)) {
    db.prepare('UPDATE work_item SET title_code_pending = 1 WHERE id = ?').run(item.id)
    codeTitleSoon(item.id)
  }
  return item
}

// HZ-313: after a split is filed, the source item's description and metric
// cover only its own repo. Its only caller is split.js, which has already
// pushed the same text to the item's GitHub issue, so a later sync reads it back.
export function applySplitScope(id, { desc, metric }, actor = 'Horizon') {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  db.prepare(`UPDATE work_item SET desc = ?, metric = ?, ${touch} WHERE id = ?`).run(desc ?? it.desc, metric ?? it.metric, id)
  addEvent(id, {
    who: actor,
    text: 'narrowed this item’s description and success metric to its own repo after the split',
    color: '#5E4380',
    initials: 'HZ',
  })
  notify()
  return { ok: true }
}

// ---- local (demo-mode) item creation ----

// HZ-449: `lane` is the lane a Plan's draft asked for; one the kind does not
// have is stored as no lane.
// HZ-642: `autopilotOff` is the local stand-in for an issue filed with the
// autopilot-off label; it defaults to false, as for every other caller.
// HZ-1045: `ui` likewise for the `ui` label. With no project there is no
// sub-step, so it is only stored.
export function createLocalItem({ title, outcome, metric, guardrails, priority, kind, lane = null, autopilotOff = false, ui = false }) {
  // HZ-377: the kind defaults to `change`; anything outside the domain
  // vocabulary is refused before anything is written.
  const itemKind = kind ?? 'change'
  if (!isItemKind(itemKind)) return { error: 'unknown_item_kind' }
  const next =
    db
      .prepare("SELECT COALESCE(MAX(CAST(SUBSTR(id, 5) AS INTEGER)), 0) AS n FROM work_item WHERE id LIKE 'LOC-%'")
      .get().n + 1
  const id = `LOC-${next}`
  // HZ-654: a local item has no repo, so it goes to `Unlinked items`, never NULL.
  db.transaction(() => {
    db.prepare(
      'INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, lane, autopilot_off, project_id, ui, ui_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, priority, outcome, metric, guardrails || '', firstStepIndex(itemKind), itemKind, laneOf({ kind: itemKind, lane }), autopilotOff ? 1 : 0, ensureUnlinkedProject(db), ui ? 1 : 0, ui ? 'intake' : null)
  })()
  addEvent(id, { who: 'You', text: 'created this work item', color: '#5E4380', initials: 'YOU' })
  notify()
  agentRunner.kick(id)
  return id
}

// GitHub is allowed to decide the "Accept the code" gate: merging the item's
// PR there is the same human approval, just expressed on the other surface.
export function approveGateFromGithub(id) {
  const it = getItem(id)
  if (!it) return { error: 'not_found' }
  if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR }
  const stepIndex = it.cursor
  if (isClosed(it) || isAbandoned(it) || stepIndex !== ACCEPT_GATE_INDEX) return { error: 'not_at_accept_gate' }

  const moved = db.transaction(() => {
    const result = moveItem(id, { action: 'approve', who: 'GitHub', note: `PR #${it.pr} was merged on GitHub` })
    if (result.error) return result
    db.prepare(
      "INSERT INTO gate_decision (item_id, step_index, decision, decided_by) VALUES (?, ?, 'approved', 'GitHub')",
    ).run(id, stepIndex)
    return result
  })()
  if (moved.error) return moved
  addEvent(id, {
    who: 'GitHub',
    text: `PR #${it.pr} was merged on GitHub — code accepted`,
    color: '#2A2A2E',
    initials: 'GH',
  })
  notify()
  agentRunner.kick(id)
  markMerged(id)
  if (isClosed(getItem(id))) wakeDependents(id)
  return { ok: true }
}

// HZ-467: records that the item's PR merged to main, then wakes its
// dependents — their implement may start now, before the deploy and close.
// Called only after a merge succeeded: app.js after github.mergePr, and
// approveGateFromGithub for a PR merged on GitHub. A second call, or an
// unknown id, is a no-op: the first merge time stands.
export function markMerged(id) {
  const result = db.prepare(`UPDATE work_item SET merged_at = datetime('now'), ${touch} WHERE id = ? AND merged_at IS NULL`).run(id)
  if (result.changes === 0) return false
  notify()
  wakeDependents(id)
  return true
}

// HZ-1048: the item whose PR on `repo` is `pr`, at any step — { id, cursor,
// kind, abandoned_at } — or null. For the GitHub webhook and
// github.handlePrStateChange, so both find an item the same way.
export function itemByPr(repo, pr) {
  return db.prepare('SELECT id, cursor, kind, abandoned_at FROM work_item WHERE repo = ? AND pr = ?').get(repo, pr) ?? null
}

// HZ-1048: whether GitHub may write PR facts onto the item: it exists, is
// neither closed nor abandoned, is not a read-only import, and `pr` is still
// its PR. Returns the item, or null.
function openItemForPr(id, pr) {
  const it = getItem(id)
  if (!it || isImportedItem(id) || isClosed(it) || isAbandoned(it) || it.pr !== pr) return null
  return it
}

const GITHUB_ACTOR = { who: 'GitHub', color: '#2A2A2E', initials: 'GH' }

// HZ-1048: records the GitHub review decision on the item's PR
// (github.prReviewDecision; github.refreshPrReviews is the only caller). The
// same state and review id again writes nothing; a change writes the four
// columns and one event. A review never moves the item and never merges: an
// approval is not Accept the code. Returns whether it wrote.
export function recordPrReview(id, pr, { state = null, by = null, reviewId = null, at = null } = {}) {
  const it = openItemForPr(id, pr)
  if (!it) return false
  const row = db.prepare('SELECT pr_review_state, pr_review_id FROM work_item WHERE id = ?').get(id)
  if ((row.pr_review_state ?? null) === state && (row.pr_review_id ?? null) === reviewId) return false
  db.prepare(`UPDATE work_item SET pr_review_state = ?, pr_review_by = ?, pr_review_id = ?, pr_review_at = ?, ${touch} WHERE id = ?`).run(
    state,
    by,
    reviewId,
    at,
    id,
  )
  const text =
    state === 'approved'
      ? `PR #${pr} was approved on GitHub by @${by}`
      : state === 'changes_requested'
        ? `@${by} requested changes on PR #${pr} on GitHub`
        : `the GitHub review on PR #${pr} was dismissed`
  addEvent(id, { ...GITHUB_ACTOR, text })
  notify()
  return true
}

// HZ-1048: the item's PR was merged on GitHub before the item reached Accept
// the code (github.handlePrStateChange is the only caller). Records merged_at
// — which wakes its dependents — and one event, the first time only. The
// cursor and any running step are left alone: approveGateFromGithub approves
// the gate when the item gets there. Known gap: a fix pass pushed after this
// merge never reaches the default branch, yet the gate is still approved.
export function recordMergedOnGithub(id, pr) {
  const it = openItemForPr(id, pr)
  if (!it) return false
  if (!markMerged(id)) return false
  addEvent(id, {
    ...GITHUB_ACTOR,
    text: `PR #${pr} was merged on GitHub while the item was at ${STEPS[it.cursor]?.label ?? `step ${it.cursor}`}; Accept the code will be approved when it gets there`,
  })
  notify()
  return true
}

// HO-872: the commit the item's change landed as, written once. Accept calls
// it only when the backend's vcs.land resolves a hash — GitHub's never does,
// so a GitHub item keeps landed_hash NULL and the deploy queue reads its PR's
// merge commit instead. A second call never moves the first hash or time.
// Returns whether this call wrote; false for an unknown id or a hash already
// recorded. Throws on a hash that is not a non-empty string.
export function markLanded(id, hash) {
  if (typeof hash !== 'string' || !hash.trim()) throw new Error('markLanded: hash must be a non-empty string')
  const result = db
    .prepare(`UPDATE work_item SET landed_hash = ?, landed_at = datetime('now'), ${touch} WHERE id = ? AND landed_hash IS NULL`)
    .run(hash, id)
  if (result.changes === 0) return false
  notify()
  return true
}

// HO-877: the sl diff an item's review was submitted as (D<n>), pinned once.
// The sl land sends exactly this diff to farmd and never re-derives it. Writes
// when diff_id is unset; the same diff again is a no-op. Another diff is not
// adopted: it throws DiffChanged (err.code 'diff_changed', err.pinned,
// err.found) so the submit path can name both diffs and wait for a human to
// reset the pin. Returns whether this call wrote; false for an unknown id.
const DIFF_ID = /^D\d+$/

export function setDiffId(id, diff) {
  if (typeof diff !== 'string' || !DIFF_ID.test(diff)) throw new Error('setDiffId: diff must be D<number>')
  return db.transaction(() => {
    const row = db.prepare('SELECT diff_id FROM work_item WHERE id = ?').get(id)
    if (!row) return false
    if (row.diff_id === diff) return false
    if (row.diff_id != null) {
      throw Object.assign(new Error(`DiffChanged: ${id} is pinned to ${row.diff_id}, not ${diff}`), {
        code: 'diff_changed',
        pinned: row.diff_id,
        found: diff,
      })
    }
    db.prepare(`UPDATE work_item SET diff_id = ?, diff_status = NULL, diff_status_at = NULL, ${touch} WHERE id = ?`).run(diff, id)
    notify()
    return true
  })()
}

// HO-877: the pinned diff's review status as farmd reported it ('Accepted',
// 'Needs Review', ...). Recorded only for the diff still pinned, so a late
// read for an older diff writes nothing. Notifies when the status changed.
// Returns whether it changed.
export function recordDiffStatus(id, diff, status) {
  if (typeof status !== 'string' || !status.trim()) throw new Error('recordDiffStatus: status must be a non-empty string')
  const row = db.prepare('SELECT diff_id, diff_status FROM work_item WHERE id = ?').get(id)
  if (!row || row.diff_id == null || row.diff_id !== diff) return false
  db.prepare("UPDATE work_item SET diff_status = ?, diff_status_at = datetime('now') WHERE id = ? AND diff_id = ?").run(status, id, diff)
  if (row.diff_status === status) return false
  notify()
  return true
}

// ---- HZ-1045: the ui flag ----

// Whether the item has not passed its first gate yet — the HZ-435 rule the
// lane follows, and the one the `ui` flag's sub-step changes follow
// (uiWork.js, the POST /api/items/:id/ui route). One rule, so they cannot
// drift apart.
export function beforeFirstGate(row) {
  return row.cursor <= gateStepIndexes(STEPS, itemKindOf(row))[0]
}

// The ui columns, in one UPDATE. `labelSeen` is left as it is when undefined.
// Its only caller is uiWork.js's applyUiChange.
export function setUiFields(itemId, { ui, source, reason = null, labelSeen = undefined }) {
  const sets = ['ui = ?', 'ui_source = ?', 'ui_reason = ?']
  const values = [ui ? 1 : 0, source, reason]
  if (labelSeen !== undefined) {
    sets.push('ui_label_seen = ?')
    values.push(labelSeen ? 1 : 0)
  }
  db.prepare(`UPDATE work_item SET ${sets.join(', ')}, ${touch} WHERE id = ?`).run(...values, itemId)
}

// Appends sub-step definitions to the end of the item's snapshot, skipping
// any whose id is already there. Append-only: it never replaces or removes an
// entry and never touches substep_cursor or substep_pending_json, so the
// sub-step the item is at cannot change. { ok, added } with the entries it
// appended, or { error }.
export function attachSubsteps(itemId, entries) {
  return db.transaction(() => {
    const row = db.prepare('SELECT substeps_json FROM work_item WHERE id = ?').get(itemId)
    if (!row) return { error: 'not_found' }
    // The stored array as it is, every entry kept byte for byte; a snapshot
    // that does not read as one is never overwritten.
    let current = []
    if (row.substeps_json != null) {
      try {
        current = JSON.parse(row.substeps_json)
      } catch {
        current = null
      }
      if (!Array.isArray(current)) return { error: 'unreadable_snapshot' }
    }
    const have = new Set(current.map((s) => s?.id))
    const added = []
    for (const entry of entries || []) {
      if (!entry || typeof entry.id !== 'string' || have.has(entry.id)) continue
      have.add(entry.id)
      added.push(entry)
    }
    if (added.length) {
      db.prepare(`UPDATE work_item SET substeps_json = ?, ${touch} WHERE id = ?`).run(JSON.stringify([...current, ...added]), itemId)
    }
    return { ok: true, added }
  })()
}

// ---- GitHub sync ----
// Shared upsert used by both the webhook handler and the poller. GitHub owns
// title/description/priority/open-closed; the lifecycle state (cursor, flags,
// metric, guardrails) stays ours and is never clobbered by a sync.

// priorityFromLabels moved to server/src/priorityLabels.js in HZ-135, alongside
// the label NAME format that has to match it and the pattern github.js had
// hand-typed a second, byte-identical copy of. Label syntax is not persistence.
export function upsertFromGithub(ghIssue, repoFullName) {
  if (!ghIssue || ghIssue.pull_request) return false // /issues endpoints include PRs
  const repoRow = findRepo(repoFullName)
  if (!repoRow) return false // not a connected repo

  const number = ghIssue.number
  const row = db.prepare('SELECT * FROM work_item WHERE repo = ? AND issue = ?').get(repoFullName, number)
  // HZ-1066: the issue's title carries its item code; the item's does not.
  const title = uncodedTitle(row?.id ?? `${repoRow.prefix}-${number}`, ghIssue.title || `Issue #${number}`)
  const { desc, metric, guardrails } = parseIssueBody(ghIssue.body)
  const priority = priorityFromLabels(ghIssue.labels)
  // HZ-544: read on every sync, like the priority; the label is the switch.
  const autopilotOff = autopilotOffFromLabels(ghIssue.labels) ? 1 : 0
  const closedOnGithub = ghIssue.state === 'closed'
  let changed = false

  if (!row) {
    // HZ-382: the kind is read off the labels here, on insert only — the update
    // branch below never touches it, so adding or removing `task` later does
    // not change an item's kind.
    const kind = kindFromLabels(ghIssue.labels)
    const id = `${repoRow.prefix}-${number}`
    // HZ-538: the sub-steps that apply, snapshotted here on insert only — like
    // the kind, a later sync never re-reads them. Snapshot data only.
    const project = repoRow.project_id == null ? null : selectProjectDefinitions.get(repoRow.project_id)
    const substepsJson = closedOnGithub
      ? null
      : substepsSnapshotter({ project, kind, labels: ghIssue.labels, repo: repoFullName, desc })
    // HZ-1045: filed with the `ui` label — the snapshot above already matched it.
    const ui = uiFromLabels(ghIssue.labels)
    db.prepare(
      'INSERT INTO work_item (id, title, priority, desc, metric, guardrails, issue, repo, project_id, cursor, kind, lane, autopilot_off, substeps_json, backend, ui, ui_source, ui_label_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      title,
      priority,
      desc,
      metric,
      guardrails,
      number,
      repoFullName,
      repoRow.project_id,
      closedOnGithub ? endIndex(kind) : firstStepIndex(kind),
      kind,
      laneFromLabels(ghIssue.labels, kind),
      autopilotOff,
      substepsJson,
      // HO-870: the item takes its repo's backend, on insert only.
      repoRow.backend,
      ui ? 1 : 0,
      ui ? 'intake' : null,
      ui ? 1 : 0,
    )
    const opened = ui ? `opened issue #${number} as UI work (label ${UI_LABEL})` : `opened issue #${number}`
    addEvent(id, { who: 'GitHub', text: opened, color: '#2A2A2E', initials: 'GH' })
    changed = true
    if (!closedOnGithub) agentRunner.kick(id)
  } else {
    // HO-880: an imported item is read-only — a later issue edit, close or
    // reopen changes nothing here. The GitHub issue itself is never touched.
    if (isImportedItem(row.id)) return false
    // Structured sections only overwrite when the body actually carries them,
    // so agent-refined metric/guardrails survive issues edited without those headings.
    const newMetric = metric || row.metric
    const newGuardrails = guardrails || row.guardrails
    if (title !== row.title || desc !== row.desc || priority !== row.priority || newMetric !== row.metric || newGuardrails !== row.guardrails) {
      db.prepare(
        `UPDATE work_item SET title = ?, desc = ?, priority = ?, metric = ?, guardrails = ?, ${touch} WHERE id = ?`,
      ).run(title, desc, priority, newMetric, newGuardrails, row.id)
      changed = true
    }
    if (autopilotOff !== (row.autopilot_off ? 1 : 0)) {
      db.prepare(`UPDATE work_item SET autopilot_off = ?, ${touch} WHERE id = ?`).run(autopilotOff, row.id)
      const text = autopilotOffEventText(!!autopilotOff, AUTOPILOT_OFF_LABEL)
      addEvent(row.id, { who: 'GitHub', text, color: '#2A2A2E', initials: 'GH' })
      changed = true
    }
    // HZ-1045: the one label besides the lane re-read after intake, through
    // uiWork.js's applyUiChange (which freezes it after the first gate). An
    // agent's flag whose label write has not landed yet is kept: a missing
    // label clears it only once a sync has seen the label on the issue.
    const uiSeen = uiFromLabels(ghIssue.labels)
    if (uiSeen && !row.ui_label_seen) db.prepare('UPDATE work_item SET ui_label_seen = 1 WHERE id = ?').run(row.id)
    const agentLabelPending = !uiSeen && !!row.ui && row.ui_source === 'agent' && !row.ui_label_seen
    if (!agentLabelPending && uiSeen !== !!row.ui) {
      if (uiChangeHandler(row.id, { ui: uiSeen, source: 'github', who: 'GitHub' })?.changed) changed = true
    }
    // HZ-435: unlike the kind, the lane follows the label until the item
    // passes its first gate (Approve & prioritize); from then on it is frozen,
    // so a label change never reroutes an item mid-plan.
    const kind = itemKindOf(row)
    if (beforeFirstGate(row)) {
      const lane = laneFromLabels(ghIssue.labels, kind)
      if (lane !== laneOf(row)) {
        db.prepare(`UPDATE work_item SET lane = ?, ${touch} WHERE id = ?`).run(lane, row.id)
        addEvent(row.id, { who: 'GitHub', text: `lane: ${lane ?? 'full'}`, color: '#2A2A2E', initials: 'GH' })
        changed = true
      }
    }
    const wasClosed = isClosed(row)
    // Both branches skip an already-abandoned item: closing the issue is
    // abandonItem's own best-effort side effect (would otherwise race to
    // reclassify the item as completed — see abandonItem above), and a
    // GitHub reopen must never silently resurrect an abandoned item mid-flight.
    if (closedOnGithub && !wasClosed && !row.abandoned_at) {
      agentRunner.cancel(row.id, 'cancelled')
      moveItem(row.id, { action: 'close', who: 'GitHub', note: `closed issue #${number}` })
      addEvent(row.id, { who: 'GitHub', text: `closed issue #${number}`, color: '#2A2A2E', initials: 'GH' })
      changed = true
      wakeDependents(row.id)
    } else if (!closedOnGithub && wasClosed && !row.abandoned_at) {
      // HZ-467: a reopened item starts over, so its old merge no longer counts.
      moveItem(row.id, { action: 'reopen', who: 'GitHub', note: `reopened issue #${number}` })
      addEvent(row.id, { who: 'GitHub', text: `reopened issue #${number}`, color: '#2A2A2E', initials: 'GH' })
      changed = true
      agentRunner.kick(row.id)
    }
  }

  if (changed) notify()
  return changed
}

// ---- HO-875: sl Task sync ----
// The sl Tracker (backends/slTracker.js) files each item as one Task through
// farmd. An sl item keeps `issue` NULL and is keyed on (repo, task_id); its id
// is <prefix>-<n> from the prefix's own sequence, not the Task number. A task
// here is issue-shaped: { number, title, body, labels: [{ name }], state }.

// A Task number as task_id stores it (TEXT), or null when it is not one.
function taskRef(number) {
  const n = typeof number === 'string' && /^[1-9]\d{0,15}$/.test(number) ? Number(number) : number
  return Number.isSafeInteger(n) && n > 0 ? String(n) : null
}

// The next sl item id for `prefix`: the larger of its sequence row and one
// past the highest stored <prefix>-<n>, then the row moves past it. Only ids
// whose suffix is all digits count (GLOB), so SLX-9 never feeds SL. Call
// inside the transaction that inserts the item, so a failed insert takes the
// number back.
const selectSequence = db.prepare('SELECT next FROM tracker_sequence WHERE prefix = ?')
const selectHighestSuffix = db.prepare(`
  SELECT MAX(CAST(SUBSTR(id, length(?) + 2) AS INTEGER)) AS n FROM work_item
  WHERE id GLOB ? || '-[0-9]*' AND SUBSTR(id, length(?) + 2) NOT GLOB '*[^0-9]*'
`)
const upsertSequence = db.prepare(`
  INSERT INTO tracker_sequence (prefix, next) VALUES (?, ?)
  ON CONFLICT(prefix) DO UPDATE SET next = excluded.next
`)
function allocateTrackerId(prefix) {
  const stored = selectSequence.get(prefix)?.next ?? 1
  const highest = selectHighestSuffix.get(prefix, prefix, prefix)?.n ?? 0
  const n = Math.max(stored, highest + 1)
  upsertSequence.run(prefix, n + 1)
  return `${prefix}-${n}`
}

// Records the item a Task backs: inserted with the next <prefix>-<n> id the
// first time, left as it is after that. { id, created } or null when the repo
// is not a connected sl repo or `task` carries no Task number.
export function recordTask(task, repoFullName) {
  const ref = taskRef(task?.number)
  const repoRow = typeof repoFullName === 'string' ? findRepo(repoFullName) : null
  if (ref == null || !repoRow || repoRow.backend !== 'sl') return null
  const selectByTask = db.prepare('SELECT id FROM work_item WHERE repo = ? AND task_id = ?')
  const existing = selectByTask.get(repoFullName, ref)
  if (existing) return { id: existing.id, created: false }
  const title = task.title || `Task ${ref}`
  const { desc, metric, guardrails } = parseIssueBody(task.body)
  const labels = task.labels || []
  const kind = kindFromLabels(labels)
  const closed = task.state === 'closed'
  const project = repoRow.project_id == null ? null : selectProjectDefinitions.get(repoRow.project_id)
  const substepsJson = closed ? null : substepsSnapshotter({ project, kind, labels, repo: repoFullName, desc })
  // HZ-1045: as upsertFromGithub reads it on insert.
  const ui = uiFromLabels(labels)
  const id = db.transaction(() => {
    const raced = selectByTask.get(repoFullName, ref)
    if (raced) return null
    const newId = allocateTrackerId(repoRow.prefix)
    db.prepare(
      'INSERT INTO work_item (id, title, priority, desc, metric, guardrails, issue, task_id, repo, project_id, cursor, kind, lane, autopilot_off, substeps_json, backend, ui, ui_source, ui_label_seen) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      newId,
      title,
      priorityFromLabels(labels),
      desc,
      metric,
      guardrails,
      ref,
      repoFullName,
      repoRow.project_id,
      closed ? endIndex(kind) : firstStepIndex(kind),
      kind,
      laneFromLabels(labels, kind),
      autopilotOffFromLabels(labels) ? 1 : 0,
      substepsJson,
      repoRow.backend,
      ui ? 1 : 0,
      ui ? 'intake' : null,
      ui ? 1 : 0,
    )
    return newId
  })()
  if (id == null) return { id: selectByTask.get(repoFullName, ref).id, created: false }
  const filed = ui ? `filed Task ${ref} as UI work (label ${UI_LABEL})` : `filed Task ${ref}`
  addEvent(id, { who: 'Horizon', text: filed, color: '#2A2A2E', initials: 'HZ' })
  notify()
  if (!closed) agentRunner.kick(id)
  return { id, created: true }
}

// A Task's state, synced onto the item it backs, as upsertFromGithub syncs an
// issue's: closed outside Horizon closes the item, reopened reopens it, and an
// abandoned item is left alone. Fields are not synced back: Horizon refines
// them and the Task's body is never rewritten (there is no body sync on sl).
// Returns whether the item changed; false for an untracked repo or Task.
export function syncTaskState(task, repoFullName) {
  const ref = taskRef(task?.number)
  const repoRow = typeof repoFullName === 'string' ? findRepo(repoFullName) : null
  if (ref == null || !repoRow || repoRow.backend !== 'sl') return false
  const row = db.prepare('SELECT * FROM work_item WHERE repo = ? AND task_id = ?').get(repoFullName, ref)
  // HO-880: an imported item is read-only, as in upsertFromGithub.
  if (!row || row.abandoned_at || isImportedItem(row.id)) return false
  const closedOnTask = task.state === 'closed'
  const wasClosed = isClosed(row)
  if (closedOnTask && !wasClosed) {
    agentRunner.cancel(row.id, 'cancelled')
    moveItem(row.id, { action: 'close', who: 'Task', note: `closed Task ${ref}` })
    addEvent(row.id, { who: 'Task', text: `closed Task ${ref}`, color: '#2A2A2E', initials: 'TK' })
    wakeDependents(row.id)
  } else if (!closedOnTask && wasClosed) {
    moveItem(row.id, { action: 'reopen', who: 'Task', note: `reopened Task ${ref}` })
    addEvent(row.id, { who: 'Task', text: `reopened Task ${ref}`, color: '#2A2A2E', initials: 'TK' })
    agentRunner.kick(row.id)
  } else {
    return false
  }
  notify()
  return true
}

// One-time boot recovery: items frozen in the legacy "rejected" state (from
// before rejection triggered rework) are requeued at the responsible agent
// step, reusing the rejection notes as the agent's feedback. HZ-710: each is
// one move by Horizon, noted "boot recovery"; boot then drops the column
// (db.js dropLegacyRejectedColumn), so on a database without it this is a no-op.
export function recoverLegacyRejected() {
  if (!hasRejectedColumn()) return 0
  const rows = db.prepare('SELECT * FROM work_item WHERE rejected = 1').all()
  let recovered = 0
  for (const row of rows) {
    const first = firstStepIndex(itemKindOf(row))
    let reworkIdx = Math.min(Math.max(row.cursor, first), endIndex(itemKindOf(row)) - 1)
    if (STEPS[reworkIdx].kind === 'gate') {
      // Same Accept-gate special case as requestChanges: don't land on the
      // automated Review step, which would just re-judge unchanged code.
      if (reworkIdx === ACCEPT_GATE_INDEX) {
        reworkIdx = IMPLEMENT_STEP_INDEX
      } else {
        const skips = laneSkips(row)
        while (reworkIdx > first && (STEPS[reworkIdx].kind !== 'agent' || isServerStep(reworkIdx) || skips.has(reworkIdx))) {
          reworkIdx--
        }
      }
    }
    const notes = db
      .prepare("SELECT notes FROM gate_decision WHERE item_id = ? AND decision = 'rejected' ORDER BY id DESC LIMIT 1")
      .get(row.id)?.notes
    const move = reworkIdx === row.cursor ? { action: 'retry' } : { action: 'return', toKey: stepKeyAt(reworkIdx) }
    const moved = db.transaction(() => {
      db.prepare('UPDATE work_item SET rejected = 0 WHERE id = ?').run(row.id)
      const result = moveItem(row.id, { ...move, who: 'Horizon', note: 'boot recovery' })
      if (result.error) return result
      db.prepare('INSERT INTO feedback (item_id, target, message) VALUES (?, ?, ?)').run(
        row.id,
        STEPS[reworkIdx].agent || '',
        notes || 'changes requested',
      )
      return result
    })()
    if (moved.error) continue
    recovered++
    addEvent(row.id, {
      who: 'Horizon',
      text: `requeued for rework at “${STEPS[reworkIdx].label}”`,
      color: '#8C8C8E',
      initials: 'HZ',
    })
    agentRunner.kick(row.id)
  }
  if (rows.length > 0) notify()
  return recovered
}

// Agent-step execution lives in orchestrator.js (registered via
// registerAgentRunner at server startup).
