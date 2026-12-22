// Autopilot caretaker, Accept the code (HZ-272).
//
// caretakerActor.js acts on one caretaker_eval decision per arrival at gates
// 5, 10 and 15. Gate 13 is not one decision: it moves from wait to resolve to
// accept as runs finish. So this pass re-derives the gate from the DB on every
// tick — the item's gate_action rows (pre-merge, Resolve conflicts), its
// review result and its own caretaker_accept_action claims — and never from
// memory. caretakerActor.init() runs it on the same change signal and 60s
// timer, and hands in everything it needs (gateActions, actor, owner, clock,
// limit), so this module imports nothing that can act.
//
// Every gate call is app.js's gateActions — the same approve the UI's Accept
// calls, and the same resolveConflicts the Resolve-conflicts button calls.
// The caretaker never merges, rebases or pushes anything itself.
//
// One claim per (item, arrival, action): caretaker_accept_action's UNIQUE key
// is what makes a restart or a second tick add nothing, and what limits Resolve
// conflicts to one run per review result. A stop (a blocked or failed
// pre-merge, an escalated or failed resolve, an Accept that did not complete)
// pings the owner once per arrival and is never retried. Only a new review
// result (a new arrival_run_id) re-arms the caretaker; a human can still act at
// any time.
//
// The advisory g13.* rules in farm/roles/caretaker.md (caretakerRules.js) say
// what the caretaker WOULD do; decideAcceptGate() below is what it DOES. Keep
// the two in step.
//
// HZ-296: while GitHub has not reported mergeability, the pass re-reads the PR
// a fixed number of times through the injected refreshMergeable (github's
// refreshPrMergeable in production — injected, so this module still imports
// no github). Once caretaker.js has recorded a 'ping_human' decision for the
// arrival the owner owns it: the caretaker never also presses Accept or starts
// Resolve conflicts on it (stops still ping under their own key). An
// Accept whose pre-merge row says merged is 'ok' even when GitHub's merge
// webhook moved the item off the gate before approveGate ran.
//
// HZ-360: an Accept skipped for a self-deploy is listed as waiting
// (heldAccept.setAutopilotWaiting) so the board says "Queued to merge", and an
// item with a human Approve held through the deploy is left to that hold.
//
// HZ-544: an item with Autopilot off (its `autopilot-off` label) is never a
// candidate, and an arrival caretaker.js judged while it was off stays the
// owner's even once the label is removed — only the next arrival is Autopilot's
// again. claim() re-reads the label beside the mode, for a label that lands
// between the candidate read and the claim.
//
// HZ-731: an open blocking ask is a wait, not a stop, so the pass presses
// Accept on the next tick after the ask is filed or dismissed.
//
// HZ-1075: the one exception to "never retried": a pre-merge run that its
// own Accept started and a server restart cut off (the deploy drain's
// interrupt, or the boot sweep of an orphaned row) is pressed again, once per
// cut-off run. The claim row is re-armed rather than added, so the UNIQUE key
// still holds.
//
// HO-877: an sl item is a candidate by its pinned diff (work_item.diff_id)
// instead of a PR. It is accepted once its diff's recorded review status
// (work_item.diff_status) is Accepted, and waits otherwise. While it waits the
// pass asks the injected reviewStatus(itemId, repo) to re-read that status
// (server.js hands in the registry's refreshReviewStatus — for sl, one farmd
// request), so this module never calls sl. An sl Accept refused only because
// the diff or gate was not Accepted yet is a wait, not a pre-merge block.

import { db } from './db.js'
import * as store from './store.js'
import { DEPLOY_INTERRUPTED_REASON, RESTART_INTERRUPTED_REASON } from './store.js'
import { STEPS, ACCEPT_GATE_INDEX, stepKeyAt } from '../../domain/js/lifecycle.js'
import { redact } from './caretakerRules.js'
import { isDeployBlocked } from './deployDrain.js'
import * as heldAccept from './heldAccept.js'
import { MERGEABLE_PROBE_DELAYS_MS, MERGEABLE_PROBE_ATTEMPTS, reviewPassed as passedReview } from './caretakerMergeable.js'
import { itemAutopilotOff } from './caretakerItemOff.js'
import { openBlockingAsks } from './asks.js'
// HO-880: an imported item is read-only, so its PR is never accepted or merged here.
import { notImportedSql } from './importedItem.js'
import { ACCEPTED as DIFF_ACCEPTED, WAIT_REFUSALS } from './landRules.js'

const HOUR_MS = 60 * 60 * 1000
const GATE_LABEL = STEPS[ACCEPT_GATE_INDEX].label

// One line per stop reason; the same text goes in the event and the ping.
export const ACCEPT_STOP_TEXT = {
  premerge_blocked: 'the pre-merge checks blocked the merge',
  premerge_failed: 'the pre-merge run failed or was cut short (a restart ends even a human-started run this way)',
  resolve_escalated: 'Resolve conflicts escalated the item back to implement',
  resolve_failed: 'Resolve conflicts did not finish',
  accept_failed: 'the Accept it pressed did not complete',
}

// Items parked at Accept the code with a PR, in an enabled 'on' project. The
// arrival is the done review run that fed the gate (0 when there is none),
// the same key caretaker.js judges an arrival by. Oldest arrival first, so
// items are accepted in the order they reached the gate.
const selectCandidates = db.prepare(`
  SELECT w.id AS item_id, w.project_id, w.repo, w.pr, w.pr_mergeable, w.pr_review_state, w.diff_id, w.diff_status, w.forwarded_review_run_id, p.name AS project_name,
         COALESCE((SELECT MAX(s.id) FROM step_run s WHERE s.item_id = w.id
               AND s.step_index = w.cursor - 1 AND s.substep_id IS NULL AND s.status = 'done'), 0) AS arrival_run_id
    FROM work_item w JOIN project p ON p.id = w.project_id
   WHERE p.autopilot = 'on' AND p.enabled = 1 AND w.cursor = ${ACCEPT_GATE_INDEX}
     AND w.abandoned_at IS NULL AND (w.pr IS NOT NULL OR w.diff_id IS NOT NULL) AND w.repo IS NOT NULL AND w.autopilot_off = 0
     AND ${notImportedSql('w')}
   ORDER BY arrival_run_id, w.id`)
// An escalated resolve sends the item back to implement, so it is no longer a
// candidate above; it is still pinged, whoever started the run.
const selectEscalated = db.prepare(`
  SELECT g.item_id, g.epoch, w.project_id, w.forwarded_review_run_id,
         COALESCE((SELECT MAX(s.id) FROM step_run s WHERE s.item_id = w.id
               AND s.step_index = ${ACCEPT_GATE_INDEX - 1} AND s.substep_id IS NULL AND s.status = 'done'), 0) AS arrival_run_id
    FROM gate_action g JOIN work_item w ON w.id = g.item_id JOIN project p ON p.id = w.project_id
   WHERE g.kind = 'resolve' AND g.state = 'escalated' AND p.autopilot = 'on' AND p.enabled = 1
     AND w.abandoned_at IS NULL AND w.cursor <> ${ACCEPT_GATE_INDEX} AND w.autopilot_off = 0`)
const selectGateActions = db.prepare('SELECT kind, state, epoch, reason, finished_at FROM gate_action WHERE item_id = ?')
const selectClaims = db.prepare('SELECT action, outcome, acted_at_ms FROM caretaker_accept_action WHERE item_id = ? AND arrival_run_id = ?')
const selectMode = db.prepare('SELECT autopilot FROM project WHERE id = ?')
// One caretaker Accept in flight per project: its own pending claim, or any
// running pre-merge in the project, human-started included.
const selectAcceptInFlight = db.prepare(`
  SELECT 1 FROM caretaker_accept_action WHERE project_id = ? AND action = 'accept' AND outcome = 'pending'
  UNION ALL
  SELECT 1 FROM gate_action g JOIN work_item w ON w.id = g.item_id
   WHERE w.project_id = ? AND g.kind = 'premerge' AND g.state = 'running'
  LIMIT 1`)
// Gate 13's own hourly budget (no operator ruling to share it with gates 5,
// 10 and 15, so caretakerActor's window does not count these rows).
const countWindow = db.prepare('SELECT COUNT(*) AS n FROM caretaker_accept_action WHERE project_id = ? AND acted_at_ms > ?')
const insertClaim = db.prepare(`
  INSERT INTO caretaker_accept_action (project_id, item_id, arrival_run_id, action, outcome, acted_at_ms)
  VALUES (?, ?, ?, ?, 'pending', ?)`)
const finishClaim = db.prepare('UPDATE caretaker_accept_action SET outcome = ?, result = ?, error = ? WHERE id = ?')
// HZ-1075: re-arms the arrival's settled Accept claim for a second press.
const rearmAcceptClaim = db.prepare(`
  UPDATE caretaker_accept_action SET outcome = 'pending', result = NULL, error = NULL, acted_at_ms = ?
   WHERE item_id = ? AND arrival_run_id = ? AND action = 'accept' AND outcome <> 'pending' RETURNING id`)
const selectRowState = db.prepare('SELECT state, epoch FROM gate_action WHERE item_id = ? AND kind = ?')
// The owner was asked about this arrival (caretaker.js judged it 'ping_human'
// while 'on', which caretakerActor.js pings): the caretaker leaves it to them.
const selectGatePing = db.prepare(`
  SELECT 1 FROM caretaker_eval WHERE item_id = ? AND gate_index = ${ACCEPT_GATE_INDEX} AND arrival_run_id = ?
     AND decision = 'ping_human' AND mode = 'on' LIMIT 1`)
// HZ-544: caretaker.js judged this arrival while Autopilot was off for the
// item, so it stays the owner's after the label is removed.
const selectItemOffEval = db.prepare(`
  SELECT 1 FROM caretaker_eval WHERE item_id = ? AND gate_index = ${ACCEPT_GATE_INDEX} AND arrival_run_id = ?
     AND item_off = 1 LIMIT 1`)
const insertProbe = db.prepare(
  'INSERT OR IGNORE INTO caretaker_mergeable_probe (item_id, arrival_run_id, first_seen_ms) VALUES (?, ?, ?)',
)
const selectProbe = db.prepare(
  'SELECT id, first_seen_ms, attempts, last_attempt_ms FROM caretaker_mergeable_probe WHERE item_id = ? AND arrival_run_id = ?',
)
const startProbe = db.prepare('UPDATE caretaker_mergeable_probe SET attempts = attempts + 1, last_attempt_ms = ? WHERE id = ? AND attempts = ?')
const settleProbe = db.prepare('UPDATE caretaker_mergeable_probe SET settled = settled + 1, last_error = ? WHERE id = ?')
const insertEvent = db.prepare(
  "INSERT INTO event (item_id, who, text, color, initials) VALUES (?, 'Caretaker', ?, '#4A6B5D', 'CT')",
)
const insertPing = db.prepare(`
  INSERT OR IGNORE INTO caretaker_ping (project_id, item_id, reason, dedupe_key, recipient, body, created_at_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?)`)
const selectRecentLimitPing = db.prepare(
  "SELECT 1 FROM caretaker_ping WHERE project_id = ? AND reason = 'hourly_limit' AND created_at_ms > ? LIMIT 1",
)

// gate_action.epoch is "<gate_decision id>:<step_run id>" at claim time. A
// row claimed during this arrival has a step_run id at or past the arrival
// run; anything lower is from an earlier visit to the gate.
const epochRun = (epoch) => Number(String(epoch ?? '').split(':')[1]) || 0
const reviewPassed = (row) => passedReview(row.arrival_run_id, row.forwarded_review_run_id)
export const MERGEABLE_UNKNOWN = 'GitHub has not reported whether the PR merges'
export const DIFF_NOT_ACCEPTED = 'the diff is not Accepted yet'
// HZ-1075: a pre-merge row a server restart ended.
const RESTART_REASONS = [DEPLOY_INTERRUPTED_REASON, RESTART_INTERRUPTED_REASON]
// app.js records an sl refusal as `<code>: <reason>` on a blocked premerge row.
const isWaitRefusal = (row) => row?.state === 'blocked' && WAIT_REFUSALS.some((code) => String(row.reason ?? '').startsWith(`${code}:`))

// What decideAcceptGate() looks at, all read from the DB.
export function gatherAcceptFacts(row) {
  const rows = selectGateActions.all(row.item_id)
  const current = (kind) => rows.find((r) => r.kind === kind && epochRun(r.epoch) >= row.arrival_run_id) ?? null
  const claims = selectClaims.all(row.item_id, row.arrival_run_id)
  const claim = (action) => claims.find((c) => c.action === action)?.outcome ?? null
  const premerge = current('premerge')
  const accept = claims.find((c) => c.action === 'accept')
  return {
    reviewPassed: reviewPassed(row),
    mergeable: row.pr_mergeable ?? null,
    // HO-877: an sl item's diff review status, or null for a PR item.
    diff: row.diff_id ? (row.diff_status ?? 'Unknown') : null,
    running: rows.some((r) => r.state === 'running'),
    premerge: premerge?.state ?? null,
    // HZ-1075: this arrival's own Accept started the run a restart cut off,
    // and it has not been pressed again since that run ended.
    premergeCutByRestart:
      premerge?.state === 'interrupted' &&
      RESTART_REASONS.includes(premerge.reason) &&
      accept != null &&
      accept.outcome !== 'pending' &&
      accept.acted_at_ms < Date.parse(premerge.finished_at),
    landRefusedForNow: row.diff_id ? isWaitRefusal(current('premerge')) : false,
    resolve: current('resolve')?.state ?? null,
    acceptClaim: claim('accept'),
    resolveClaim: claim('resolve'),
    blockingAsks: openBlockingAsks(row.item_id).length,
    // HZ-1048: the GitHub review decision on the PR, or null.
    prReview: row.pr_review_state ?? null,
  }
}

export const BLOCKING_ASK_WAIT = 'an open blocking ask needs the owner'
// HZ-1048: a person asked for changes on GitHub. A human can still Accept.
export const PR_CHANGES_REQUESTED_WAIT = 'a reviewer requested changes on GitHub'

// Pure. First match wins. { kind: 'accept' | 'resolve' | 'wait' | 'stop', reason }
export function decideAcceptGate(f) {
  if (f.blockingAsks > 0) return { kind: 'wait', reason: BLOCKING_ASK_WAIT }
  if (f.running) return { kind: 'wait', reason: 'a pre-merge or Resolve-conflicts run is in progress' }
  if (f.prReview === 'changes_requested') return { kind: 'wait', reason: PR_CHANGES_REQUESTED_WAIT }
  // A forwarded failing review (or none on record) is a human's call.
  if (!f.reviewPassed) return { kind: 'wait', reason: 'the automated review did not pass' }
  // HO-877: an sl Accept refused because the diff (or gate) was not Accepted
  // yet blocked nothing; the diff rule below decides.
  const premerge = f.landRefusedForNow ? null : f.premerge
  if (f.premergeCutByRestart) return { kind: 'accept', reason: 'its pre-merge checks were cut off by a server restart', again: true }
  if (premerge === 'blocked') return { kind: 'stop', reason: 'premerge_blocked' }
  if (['failed', 'timed_out', 'interrupted'].includes(premerge)) return { kind: 'stop', reason: 'premerge_failed' }
  if (premerge === 'merged') return { kind: 'wait', reason: 'the PR is already merged' }
  if (f.resolve === 'escalated') return { kind: 'stop', reason: 'resolve_escalated' }
  if (f.acceptClaim === 'failed' || f.acceptClaim === 'interrupted') return { kind: 'stop', reason: 'accept_failed' }
  if (f.acceptClaim) return { kind: 'wait', reason: 'Accept already pressed for this review' }
  if (['failed', 'timed_out', 'interrupted'].includes(f.resolve) || f.resolveClaim === 'failed' || f.resolveClaim === 'interrupted') {
    return { kind: 'stop', reason: 'resolve_failed' }
  }
  // HO-877: an sl diff has no mergeability; its review status decides.
  if (f.diff != null) {
    return f.diff === DIFF_ACCEPTED ? { kind: 'accept', reason: 'automated review passed, diff Accepted' } : { kind: 'wait', reason: DIFF_NOT_ACCEPTED }
  }
  if (f.mergeable === 0) {
    // One run per review result, whoever started it (autoResolve.js included).
    if (!f.resolve && !f.resolveClaim) return { kind: 'resolve', reason: 'the PR has conflicts' }
    return { kind: 'wait', reason: 'waiting for GitHub to recompute the PR after the resolve' }
  }
  if (f.mergeable === 1) return { kind: 'accept', reason: 'automated review passed, PR merges cleanly' }
  return { kind: 'wait', reason: MERGEABLE_UNKNOWN }
}

// One bounded re-read of the PR's mergeability, when the next one is due. The
// attempt is claimed in the DB (after re-reading the mode) before the call
// starts, so a tick, a second pass or a restart never adds a fifth; the call
// runs on and only counts itself settled. A recorded flag notifies on its own
// (github.recordPrMergeable), and the next pass presses Accept as usual.
function probeMergeable(row, nowMs, refreshMergeable, log) {
  const probe = db.transaction(() => {
    if (selectMode.get(row.project_id)?.autopilot !== 'on') return null
    insertProbe.run(row.item_id, row.arrival_run_id, nowMs)
    const p = selectProbe.get(row.item_id, row.arrival_run_id)
    if (p.attempts >= MERGEABLE_PROBE_ATTEMPTS) return null
    if (nowMs < (p.last_attempt_ms ?? p.first_seen_ms) + MERGEABLE_PROBE_DELAYS_MS[p.attempts]) return null
    if (startProbe.run(nowMs, p.id, p.attempts).changes !== 1) return null
    return { id: p.id, attempt: p.attempts + 1 }
  })()
  if (!probe) return false
  let pending
  try {
    pending = Promise.resolve(refreshMergeable(row.item_id, row.repo, row.pr))
  } catch (err) {
    pending = Promise.reject(err)
  }
  pending
    .then(
      () => null,
      (err) => redact(err?.message || String(err)),
    )
    .then((error) => {
      try {
        settleProbe.run(error, probe.id)
        if (error) log?.warn?.(`caretaker: re-read ${probe.attempt}/${MERGEABLE_PROBE_ATTEMPTS} of PR #${row.pr} for ${row.item_id} failed: ${error}`)
        store.notifyChange()
      } catch (err) {
        log?.error?.(`caretaker: ${row.item_id} re-read could not be recorded: ${redact(err?.message)}`)
      }
    })
  return true
}

// HO-877: one re-read of a waiting sl diff's review status, at most once per
// STATUS_READ_INTERVAL_MS per item. Unlike the mergeable probe this is not a
// claimed, bounded DB row: a diff review can take days, so the reads never
// stop while the item waits, and a status read is idempotent, so an in-memory
// throttle is enough — a restart or a second pass costs at most one extra read.
// The call runs on; a recorded change notifies (sl/review.js records it) and
// the next pass decides on it.
export const STATUS_READ_INTERVAL_MS = 60 * 1000
const lastStatusRead = new Map()

function readDiffStatus(row, nowMs, reviewStatus, log) {
  const last = lastStatusRead.get(row.item_id)
  if (last != null && nowMs - last < STATUS_READ_INTERVAL_MS) return false
  // Entries past the interval throttle nothing; drop them so the map stays small.
  for (const [itemId, at] of lastStatusRead) if (nowMs - at >= STATUS_READ_INTERVAL_MS) lastStatusRead.delete(itemId)
  lastStatusRead.set(row.item_id, nowMs)
  let pending
  try {
    pending = Promise.resolve(reviewStatus(row.item_id, row.repo))
  } catch (err) {
    pending = Promise.reject(err)
  }
  pending.catch((err) => log?.warn?.(`caretaker: review status read of ${row.diff_id} for ${row.item_id} failed: ${redact(err?.message || String(err))}`))
  return true
}

// One ping and one event per arrival; a repeat tick or a restart adds nothing.
function recordStop(row, reason, nowMs, owner) {
  const text = ACCEPT_STOP_TEXT[reason]
  const body = redact(`Horizon caretaker stopped on ${row.item_id} at ${GATE_LABEL}: ${text}. Waiting for you.`)
  return db.transaction(() => {
    const key = `g13:${row.item_id}:${row.arrival_run_id}:stop`
    if (insertPing.run(row.project_id, row.item_id, reason, key, owner || '', body, nowMs).changes !== 1) return false
    insertEvent.run(row.item_id, `caretaker stopped (${text}) — pinged the owner`)
    return true
  })()
}

function recordLimitHit(row, nowMs, owner, limit) {
  if (selectRecentLimitPing.get(row.project_id, nowMs - HOUR_MS)) return false
  const body = redact(
    `Horizon caretaker hit ${limit} ${GATE_LABEL} actions/hour on project ${row.project_name}. Actions resume when the hour window allows.`,
  )
  insertPing.run(row.project_id, null, 'hourly_limit', `limit13:${row.project_id}:${nowMs}`, owner || '', body, nowMs)
  return true
}

// Claim, after re-reading the mode, in one transaction with its event.
// again (HZ-1075) re-arms the arrival's Accept claim instead of adding one.
function claim(row, action, eventText, nowMs, { again = false } = {}) {
  return db.transaction(() => {
    if (selectMode.get(row.project_id)?.autopilot !== 'on') return null
    if (itemAutopilotOff(row.item_id)) return null
    if (action === 'accept' && selectAcceptInFlight.get(row.project_id, row.project_id)) return null
    const id = again
      ? rearmAcceptClaim.get(nowMs, row.item_id, row.arrival_run_id)?.id
      : insertClaim.run(row.project_id, row.item_id, row.arrival_run_id, action, nowMs).lastInsertRowid
    if (id == null) return null
    insertEvent.run(row.item_id, eventText)
    return id
  })()
}

// The gate call runs on; its result lands on the claim row. A stop it leads to
// is the next pass's job, so it is pinged once, from the DB.
function settle(claimId, row, action, call, log) {
  let pending
  try {
    pending = Promise.resolve(call())
  } catch (err) {
    pending = Promise.reject(err)
  }
  pending
    .then(
      (result) => result,
      (err) => ({ error: err?.message || String(err) }),
    )
    .then((result) => {
      try {
        const kind = action === 'accept' ? 'premerge' : 'resolve'
        const runner = selectRowState.get(row.item_id, kind)
        const state =
          action === 'resolve' && result && !result.error
            ? result.escalated
              ? 'escalated'
              : result.resolved
                ? 'resolved'
                : null
            : runner?.state ?? null
        // HZ-296: this Accept's own pre-merge merged the PR, so it worked —
        // even if GitHub's merge webhook moved the item on first and
        // approveGate then answered not_at_gate.
        const merged = action === 'accept' && state === 'merged' && epochRun(runner?.epoch) >= row.arrival_run_id
        const error = merged || (result && !result.error) ? null : redact(result?.error ?? 'no result')
        finishClaim.run(error ? 'failed' : 'ok', state, error, claimId)
        if (error) log?.warn?.(`caretaker: ${action} on ${row.item_id} did not complete: ${error}`)
        store.notifyChange()
      } catch (err) {
        log?.error?.(`caretaker: ${row.item_id} ${action} result could not be recorded: ${redact(err?.message)}`)
      }
    })
}

// Exported for the tests; caretakerActor.init() is the only production caller.
// Never throws.
//
// SYNCHRONOUS from the candidate read to the last gate call, on purpose: both
// runners claim their gate_action row before their first await, so the next
// candidate in this loop already sees the pre-merge it just started, and no
// second pass (a change signal while caretakerActor is busy, the 60s timer)
// can interleave between a read and a claim. Do not add an await here.
//
// `refreshMergeable(itemId, repo, pr)` re-reads one PR's mergeability. Without
// it, mergeability unknown is a plain wait. HO-877: `reviewStatus(itemId,
// repo)` re-reads one sl diff's review status the same way; without it, a
// diff not Accepted is a plain wait.
export function actOnAcceptGate({ gateActions, actor, log, now = Date.now, owner = () => null, limit, refreshMergeable, reviewStatus } = {}) {
  const counts = { accepted: 0, resolving: 0, stopped: 0, waited: 0, probed: 0, statusReads: 0 }
  let changed = false
  const waiting = new Set()
  try {
    for (const row of selectCandidates.all()) {
      try {
        if (selectItemOffEval.get(row.item_id, row.arrival_run_id)) continue
        const nowMs = now()
        let decision = decideAcceptGate(gatherAcceptFacts(row))
        if ((decision.kind === 'accept' || decision.kind === 'resolve') && selectGatePing.get(row.item_id, row.arrival_run_id)) {
          decision = { kind: 'wait', reason: 'the owner was asked to decide' }
        }
        if (decision.kind === 'stop') {
          if (recordStop(row, decision.reason, nowMs, owner())) {
            counts.stopped++
            changed = true
            log?.warn?.(`caretaker: stopped on ${row.item_id} at ${stepKeyAt(ACCEPT_GATE_INDEX)}: ${ACCEPT_STOP_TEXT[decision.reason]}`)
          }
          continue
        }
        if (decision.kind === 'wait') {
          counts.waited++
          if (decision.reason === MERGEABLE_UNKNOWN && refreshMergeable && probeMergeable(row, nowMs, refreshMergeable, log)) counts.probed++
          if (decision.reason === DIFF_NOT_ACCEPTED && reviewStatus && readDiffStatus(row, nowMs, reviewStatus, log)) counts.statusReads++
          continue
        }
        // HZ-360: a human Approve held through a deploy owns this merge.
        if (heldAccept.isHeld(row.item_id)) continue
        // A self-deploy refuses new runs; wait it out rather than spend the claim.
        if (isDeployBlocked()) {
          if (decision.kind === 'accept') waiting.add(row.item_id)
          continue
        }
        if (countWindow.get(row.project_id, nowMs - HOUR_MS).n >= limit) {
          if (recordLimitHit(row, nowMs, owner(), limit)) log?.warn?.(`caretaker: hourly limit (${limit}) hit at ${stepKeyAt(ACCEPT_GATE_INDEX)} on project ${row.project_id}`)
          continue
        }
        if (decision.kind === 'accept') {
          const text = decision.again ? `caretaker pressed Accept again (${decision.reason})` : `caretaker pressed Accept (${decision.reason})`
          const claimId = claim(row, 'accept', text, nowMs, { again: decision.again })
          if (claimId === null) continue
          changed = true
          counts.accepted++
          log?.info?.(`caretaker: Accept on ${row.item_id}`)
          settle(claimId, row, 'accept', () => gateActions.approve(row.item_id, ACCEPT_GATE_INDEX, '', actor), log)
        } else {
          const claimId = claim(row, 'resolve', `caretaker started Resolve conflicts on PR #${row.pr} (one run for this review)`, nowMs)
          if (claimId === null) continue
          changed = true
          counts.resolving++
          log?.info?.(`caretaker: Resolve conflicts on ${row.item_id}`)
          settle(claimId, row, 'resolve', () => gateActions.resolveConflicts(row.item_id, actor, { startedBy: 'caretaker' }), log)
        }
      } catch (err) {
        log?.error?.(`caretaker: ${row.item_id} could not be acted on at ${stepKeyAt(ACCEPT_GATE_INDEX)}: ${redact(err?.message)}`)
      }
    }
    for (const row of selectEscalated.all()) {
      try {
        if (!reviewPassed(row) || epochRun(row.epoch) < row.arrival_run_id) continue
        if (recordStop(row, 'resolve_escalated', now(), owner())) {
          counts.stopped++
          changed = true
          log?.warn?.(`caretaker: stopped on ${row.item_id}: ${ACCEPT_STOP_TEXT.resolve_escalated}`)
        }
      } catch (err) {
        log?.error?.(`caretaker: ${row.item_id} escalation could not be recorded: ${redact(err?.message)}`)
      }
    }
  } catch (err) {
    log?.error?.(`caretaker Accept pass failed: ${redact(err?.message)}`)
  }
  try {
    heldAccept.setAutopilotWaiting(waiting)
  } catch (err) {
    log?.error?.(`caretaker: waiting list could not be recorded: ${redact(err?.message)}`)
  }
  if (changed) {
    try {
      store.notifyChange()
    } catch (err) {
      log?.error?.(`caretaker: change notification failed: ${redact(err?.message)}`)
    }
  }
  return counts
}

// Boot only. A claim left 'pending' died mid-call: it is never retried, keeps
// its slot in the hourly window, and the next pass stops and pings on it.
export function failInterruptedAcceptActions() {
  return db
    .prepare("UPDATE caretaker_accept_action SET outcome = 'interrupted', error = 'server restarted mid-action — not retried' WHERE outcome = 'pending'")
    .run().changes
}
