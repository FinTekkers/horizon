// Autopilot caretaker, shadow mode (HZ-270).
//
// When an item in an Autopilot 'shadow' or 'on' project arrives at a gate, the
// caretaker judges it once against farm/roles/caretaker.md and records one
// "caretaker would …" item event. It acts on nothing itself — 'on' records
// exactly what shadow does, and caretakerActor.js (HZ-271) is what acts on an
// 'on' decision at gates 5, 10 and 15, through app.js's gateActions.
//
// DERIVED STATE, like gateNotifier.js. No cursor write site is touched: the
// sweep runs from store.onChange, after the write has committed, and looks
// for gate arrivals with no caretaker_eval row yet. An arrival is keyed by
// (item, gate, the done step_run that fed the gate), which caretaker_eval
// holds UNIQUE — so a re-run, an off/on toggle or a restart adds nothing, and
// a send-back re-arrival (a new source run) is judged afresh.
//
// READ-ONLY BY CONSTRUCTION. This module imports no github, orchestrator,
// premerge, autoResolve, waSend or gateNotifier, and writes only its own
// caretaker_eval row and the item event. server.js init() is the only caller.
//
// HZ-298: a send-back that would be the caretaker's second in a row at the
// same gate is recorded as 'ping_human' instead (applyRepeatGuard), so a
// blocker re-planning cannot fix waits for the owner rather than looping.
//
// HZ-296: at gate 13 with mergeability unknown and the review passed, the
// arrival is not judged while caretakerAccept.js is still re-reading the PR
// (mergeableHold), so an item about to be accepted never records "would ping
// the human". If GitHub still has not said once the re-reads are done, the
// 'ping_human' is recorded with that reason.
//
// HZ-544: an item whose issue carries the `autopilot-off` label, in an 'on'
// project, is judged as usual but recorded as mode 'shadow' with item_off = 1.
// So 'shadow' means the project is in shadow mode OR Autopilot is off for the
// item; every acting query requires mode 'on', so gates 5, 10 and 15 skip it,
// and the "caretaker would …" event still records what Autopilot would have
// done. In a 'shadow' or 'off' project the label changes nothing here. The UI
// shows the item as off under the same rule (StatusPill.jsx autopilotOffShown).
//
// HZ-1077: the trivial lane skips "Summarize reviews & recommend", so at
// Review before execution its source run is the last row the lane does run
// ("QA reviews the test plan"), not cursor - 1. sourceStepIndex() is that
// rule and ARRIVAL_RUN_SQL is generated from it, so the sweep, the actor and
// the help ping all key the arrival on the same run. Every other gate, and an
// item with no lane, still reads cursor - 1.
//
// HZ-731: an item with an open blocking ask is not judged at all, in any mode
// — like releaseSettled, the arrival records nothing — so no decision is
// locked in and nothing approves. Once the owner (or Autopilot,
// caretakerAsks.js) files the ask or the owner dismisses it, the next sweep
// judges the arrival as usual. caretakerAsks.js pings the owner meanwhile.

import { db } from './db.js'
import * as store from './store.js'
import { listTargetStatuses } from './deploy.js'
import { readFarmFile } from './definitions.js'
import {
  STEPS,
  ITEM_KINDS,
  LANES,
  gateStepIndexes,
  requiredStepIndex,
  stepKeyAt,
  ACCEPT_GATE_INDEX,
  itemKindOf,
  laneOf,
  laneSkips,
} from '../../domain/js/lifecycle.js'
import { ACTOR, DECISIONS, decide, parsePolicy, redact } from './caretakerRules.js'
import { MERGEABLE_DEFER_CAP_MS, mergeableProbeState, reviewPassed } from './caretakerMergeable.js'
import { deploySkipReason } from './deploySkip.js'
import { FILING_GATES, narrowingStatus } from './narrowing.js'
import { openBlockingAsks } from './asks.js'
// HO-880: an imported item is read-only, so it is never judged.
import { notImportedSql } from './importedItem.js'

// Gate 3 is excluded HERE, in code, before any evaluation in any mode: new
// work never enters without a human.
const APPROVE_AND_PRIORITIZE = requiredStepIndex('Approve & prioritize this work')
export const CARETAKER_GATES = gateStepIndexes().filter((i) => i !== APPROVE_AND_PRIORITIZE)
const RELEASE_GATE = requiredStepIndex('Review the work & close')
const REVIEW_GATE = requiredStepIndex('Review before execution')
// How long gate 15 waits for the webhook deploy to log an outcome before it
// is judged on whatever is on record (which then pings the human).
export const RELEASE_SETTLE_MS = 30 * 60 * 1000
const RESWEEP_MS = 60 * 1000

// The step whose done run feeds the gate: the row before it, except that at
// Review before execution a lane walks back past the rows it skips (HZ-1077).
export function sourceStepIndex(item, gateIndex) {
  let index = gateIndex - 1
  if (gateIndex !== REVIEW_GATE) return index
  const skips = laneSkips(item)
  while (index > 0 && skips.has(index)) index--
  return index
}

// sourceStepIndex() as SQL over alias w, generated from it for every lane and
// kind at every caretaker gate, so the two cannot drift. A blank kind reads
// as itemKindOf's default, as laneOf does.
const SQL_NAME = /^[\w.-]+$/
const sqlName = (name) => {
  if (!SQL_NAME.test(name)) throw new Error(`caretaker: ${JSON.stringify(name)} cannot be put in SQL`)
  return `'${name}'`
}
const sourceArms = LANES.flatMap((lane) =>
  ITEM_KINDS.filter((kind) => laneOf({ lane, kind }) === lane).flatMap((kind) =>
    CARETAKER_GATES.map((gate) => ({ lane, kind, gate, source: sourceStepIndex({ lane, kind }, gate) })).filter(
      (arm) => arm.source !== arm.gate - 1,
    ),
  ),
)
export const SOURCE_STEP_SQL = sourceArms.length
  ? `CASE${sourceArms
      .map(
        ({ lane, kind, gate, source }) =>
          ` WHEN w.cursor = ${gate} AND w.lane = ${sqlName(lane)} AND COALESCE(NULLIF(w.kind, ''), ${sqlName(itemKindOf({}))}) = ${sqlName(kind)} THEN ${source}`,
      )
      .join('')} ELSE w.cursor - 1 END`
  : 'w.cursor - 1'
// The done run that fed the item's current gate, or 0: the arrival key that
// caretaker_eval holds and caretakerActor.js matches on.
export const ARRIVAL_RUN_SQL = `COALESCE((SELECT MAX(s.id) FROM step_run s
                WHERE s.item_id = w.id AND s.step_index = ${SOURCE_STEP_SQL} AND s.substep_id IS NULL AND s.status = 'done'), 0)`

// The candidate set is only live items in shadow/on projects, parked at a
// caretaker gate (so never closed), whose current arrival has no row yet. An 'off' project's items never
// match, so its behaviour is untouched.
const selectCandidates = db.prepare(`
  SELECT w.*, p.autopilot FROM work_item w JOIN project p ON p.id = w.project_id
   WHERE p.autopilot IN ('shadow','on')
     AND w.cursor IN (${CARETAKER_GATES.map(() => '?').join(',')})
     AND w.abandoned_at IS NULL
     AND ${notImportedSql('w')}
     AND NOT EXISTS (
       SELECT 1 FROM caretaker_eval c
        WHERE c.item_id = w.id AND c.gate_index = w.cursor
          AND c.arrival_run_id = ${ARRIVAL_RUN_SQL})
`)
const selectSourceRun = db.prepare(
  "SELECT id, output, artifact, started_at, ended_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' ORDER BY id DESC LIMIT 1",
)
const insertEval = db.prepare(`
  INSERT OR IGNORE INTO caretaker_eval (item_id, gate_index, arrival_run_id, mode, item_off, decision, rule_id, reason, comment)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`)
const insertEvent = db.prepare(
  "INSERT INTO event (item_id, who, text, color, initials) VALUES (?, 'Caretaker', ?, '#4A6B5D', 'CT')",
)
const linkEvent = db.prepare('UPDATE caretaker_eval SET event_id = ? WHERE id = ?')

// What the rules may look at, all read from persisted state.
export function gatherFacts(item, gateIndex, sourceRun) {
  const facts = {
    artifact: sourceRun ? sourceRun.artifact || sourceRun.output || '' : '',
    runningKinds: store.listRunningGateActions().filter((r) => r.itemId === item.id).map((r) => r.kind),
    mergeable: item.pr_mergeable ?? null,
    // HZ-1048: the GitHub review decision on the PR, or null.
    prReview: item.pr_review_state ?? null,
    // A failing review reaches Accept the code only by being forwarded
    // (HZ-185), which records that review's run id; any other arrival passed.
    review: gateIndex === ACCEPT_GATE_INDEX && sourceRun ? (sourceRun.id === item.forwarded_review_run_id ? 'fail' : 'pass') : null,
    releaseTag: item.release_tag ?? null,
    lastGoodTag: null,
    // HZ-685: at a filing gate, whether a narrowing has its follow-up filed
    // and linked. null at every other gate, which it never holds back.
    narrowing: FILING_GATES.includes(gateIndex) ? narrowingStatus({ ...item, cursor: gateIndex }) : null,
    // HZ-1077: the item's lane (null for none), and at Review before execution
    // on a lane, the latest done run of each review row the lane ran.
    lane: laneOf(item),
    reviews: null,
  }
  if (gateIndex === REVIEW_GATE && facts.lane) facts.reviews = laneReviews(item, gateIndex)
  if (gateIndex === RELEASE_GATE) {
    facts.lastGoodTag = bareTag(releaseTarget(item)?.lastTag)
    // HZ-333: the deploy queue batch that shipped this item, if one did.
    facts.batch = store.deployBatchFactsFor(item.id)
    // HZ-358: step 14 shipped nothing for a no-deploy repo with no target.
    facts.notDeployed = item.release_tag ? null : deploySkipReason(item)
  }
  return facts
}

// Every agent row between Approve & prioritize this work and the gate that
// the item's lane runs, with its latest done run's summary and artifact (both
// '' when it has none).
function laneReviews(item, gateIndex) {
  const skips = laneSkips(item)
  const reviews = []
  for (let index = APPROVE_AND_PRIORITIZE + 1; index < gateIndex; index++) {
    if (STEPS[index].kind !== 'agent' || skips.has(index)) continue
    const run = selectSourceRun.get(item.id, index)
    reviews.push({ label: STEPS[index].label, summary: run?.output || '', artifact: run?.artifact || '' })
  }
  return reviews
}

// deploy-*.sh writes last-good-tag as "refs/tags/<tag>:<commit>".
const bareTag = (ref) => (ref ? ref.replace(/^refs\/tags\//, '') : null)
const releaseTarget = (item) => listTargetStatuses().find((t) => t.repo === item.repo)
// SQLite datetime('now') is UTC without a zone; the deploy log is ISO with Z.
const toMs = (sqlTime) => (sqlTime ? Date.parse(`${sqlTime.replace(' ', 'T')}Z`) : NaN)

// Gate 15 arrives as soon as the release is published; the webhook deploy
// that writes last-good-tag finishes later. Judge the arrival only once the
// deploy has settled: this release is last-good, a deploy outcome was logged
// after the arrival, or RELEASE_SETTLE_MS passed. Until then record nothing,
// so a later sweep (onChange, boot, or the periodic re-sweep) judges it.
export function releaseSettled(item, sourceRun, now = Date.now()) {
  if (!item.release_tag) return true
  if (store.deployBatchFactsFor(item.id)) return true
  const target = releaseTarget(item)
  if (!target) return true
  if (bareTag(target.lastTag) === item.release_tag) return true
  const arrivedAt = toMs(sourceRun?.ended_at ?? sourceRun?.started_at)
  if (Number.isNaN(arrivedAt)) return true
  const loggedAt = Date.parse(target.lastAt ?? '')
  if (!Number.isNaN(loggedAt) && loggedAt >= arrivedAt - 1000) return true
  return now - arrivedAt >= RELEASE_SETTLE_MS
}

export const MERGEABLE_UNKNOWN_REASON = 'GitHub still reports mergeability unknown; a human needs to look'

// Gate 13, a PR whose mergeability GitHub has not reported, a passing review.
// 'hold' while the bounded re-reads may still answer (record nothing yet, like
// releaseSettled), 'unknown' once they are done or MERGEABLE_DEFER_CAP_MS has
// passed since the arrival, null for any other arrival.
export function mergeableHold(item, sourceRun, now = Date.now()) {
  if (item.cursor !== ACCEPT_GATE_INDEX || item.pr == null || !item.repo || item.pr_mergeable != null) return null
  if (!sourceRun || !reviewPassed(sourceRun.id, item.forwarded_review_run_id)) return null
  if (mergeableProbeState(item.id, sourceRun.id)?.exhausted) return 'unknown'
  const arrivedAt = toMs(sourceRun.ended_at ?? sourceRun.started_at)
  if (Number.isNaN(arrivedAt) || now - arrivedAt >= MERGEABLE_DEFER_CAP_MS) return 'unknown'
  return 'hold'
}

// One decision for one arrival, never a throw. null for a non-caretaker gate:
// the second, belt-and-braces gate-3 guard behind the SQL filter.
export function evaluateArrival(item, gateIndex, policyOrError, sourceRun = null, log) {
  if (!CARETAKER_GATES.includes(gateIndex)) return null
  try {
    if (policyOrError instanceof Error) throw policyOrError
    return decide(gateIndex, gatherFacts(item, gateIndex, sourceRun), policyOrError)
  } catch (err) {
    log?.warn?.(`caretaker: ${item.id} at ${stepKeyAt(gateIndex)} could not be judged: ${redact(err.message)}`)
    return { decision: 'wait', ruleId: null, reason: redact(`caretaker error: ${err.message}`), comment: null }
  }
}

export const REPEAT_SEND_BACK_RULE = 'repeat_send_back'

// The item's latest gate decision, at any gate, by anyone. gate_decision ids
// are one sequence for the caretaker and humans alike, so "in a row" is just
// "the latest row".
const selectLatestGateDecision = db.prepare(
  'SELECT step_index, decision, decided_by, created_at FROM gate_decision WHERE item_id = ? ORDER BY id DESC LIMIT 1',
)
// Any Autopilot switch, off or on, at or after that decision. Same one-second
// tie rule as ACTIONABLE_EVAL_SQL: a switch in the same second resets.
const selectSwitchSince = db.prepare(
  "SELECT 1 FROM project_event WHERE project_id = ? AND kind = 'autopilot' AND created_at >= ? LIMIT 1",
)

// True when the item's latest gate decision is the caretaker's own send-back
// at this gate, with no Autopilot switch since. A human approval or send-back,
// or a caretaker decision at another gate, is a newer row and resets it.
export function repeatSendBack(item, gateIndex) {
  const last = selectLatestGateDecision.get(item.id)
  if (!last) return false
  if (last.decided_by !== ACTOR || last.decision !== 'rejected' || last.step_index !== gateIndex) return false
  return !selectSwitchSince.get(item.project_id, last.created_at)
}

// A would-be second send-back in a row becomes 'ping_human'; any other result
// is returned unchanged. No side effects.
export function applyRepeatGuard(item, gateIndex, result) {
  if (result?.decision !== 'send_back' || !repeatSendBack(item, gateIndex)) return result
  return {
    decision: 'ping_human',
    ruleId: REPEAT_SEND_BACK_RULE,
    // Uncapped: result.reason is already one capped line, and the prefix must
    // not push the blocker out of the owner's ping.
    // HZ-709: named by the gate's label, never its position.
    reason: redact(`sent back twice in a row at "${STEPS[gateIndex].label}": ${result.reason}`, { oneLine: false }),
    comment: null,
  }
}

export function loadPolicy() {
  const text = readFarmFile('roles/caretaker.md')
  if (text === null) throw new Error('farm/roles/caretaker.md is missing')
  return parsePolicy(text)
}

// Exported for the tests; init() below is the only production caller.
// `policy` is injectable so a test can drive a mutated or broken policy.
// `now` is for the tests too.
export function sweepCaretaker({ log, policy = loadPolicy, now = Date.now } = {}) {
  let recorded = 0
  try {
    const candidates = selectCandidates.all(...CARETAKER_GATES)
    if (candidates.length === 0) return { recorded }
    let loaded
    try {
      loaded = policy()
    } catch (err) {
      log?.warn?.(`caretaker: policy could not be loaded: ${redact(err.message)}`)
      loaded = new Error(`policy unavailable: ${err.message}`)
    }
    for (const item of candidates) {
      try {
        if (openBlockingAsks(item.id).length > 0) continue
        const sourceRun = selectSourceRun.get(item.id, sourceStepIndex(item, item.cursor)) ?? null
        if (item.cursor === RELEASE_GATE && !releaseSettled(item, sourceRun, now())) continue
        const hold = mergeableHold(item, sourceRun, now())
        if (hold === 'hold') continue
        let result = applyRepeatGuard(item, item.cursor, evaluateArrival(item, item.cursor, loaded, sourceRun, log))
        if (!result) continue
        if (hold === 'unknown' && result.decision === 'ping_human' && result.ruleId === null) {
          result = { ...result, reason: MERGEABLE_UNKNOWN_REASON }
        }
        // HZ-544: off for the item only in an 'on' project — a shadow or off
        // project records exactly what it did before.
        const itemOff = item.autopilot === 'on' && item.autopilot_off === 1
        // Several arrivals with no source run share key 0, so at most one of
        // them is judged — fewer events, never a duplicate.
        db.transaction(() => {
          const mode = itemOff ? 'shadow' : item.autopilot
          const row = insertEval.run(item.id, item.cursor, sourceRun?.id ?? 0, mode, itemOff ? 1 : 0, result.decision, result.ruleId, result.reason, result.comment)
          if (row.changes !== 1) return
          const suffix = itemOff ? ' (Autopilot is off for this item)' : ''
          const text = `caretaker would ${DECISIONS[result.decision]} — ${result.reason}${suffix}`
          linkEvent.run(insertEvent.run(item.id, text).lastInsertRowid, row.lastInsertRowid)
          recorded++
        })()
      } catch (err) {
        log?.error?.(`caretaker: ${item.id} could not be recorded: ${redact(err.message)}`)
      }
    }
  } catch (err) {
    log?.error?.(`caretaker sweep failed: ${redact(err.message)}`)
  }
  if (recorded > 0) store.notifyChange()
  return { recorded }
}

// Never throws, so a broken caretaker cannot fail a human gate action whose
// onChange it rides on. `opts.policy` is for the tests. The periodic re-sweep
// picks up gate-15 arrivals once their deploy settles, since a deploy writes
// files, not the DB, and so fires no onChange — and gate-13 arrivals whose
// mergeability hold has run out. `opts.now` is for the tests too.
export function init(log, { policy = loadPolicy, now = Date.now } = {}) {
  store.onChange(() => sweepCaretaker({ log, policy, now }))
  sweepCaretaker({ log, policy, now })
  setInterval(() => sweepCaretaker({ log, policy, now }), RESWEEP_MS).unref()
}
