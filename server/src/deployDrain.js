// HZ-250: drain running gate actions before a self-deploy restarts the server.
//
// horizon-server runs with KillMode=process, and the pre-merge checker is
// spawned detached, so a restart used to leave a checker running with nobody
// to read its result, and its gate_action row `running` until the lease ran
// out. deploy-horizon.sh now calls the loopback-only /api/farm/deploy-drain
// routes (app.js) through infra/host/deploy-drain.mjs, inside its flock and
// just before `restart`:
//
//   1. beginDrain()        — block new premerge/resolve runs, list running ones
//   2. drainStatus()       — polled until nothing runs or the wait ends
//   3. interruptForDeploy() — only if runs are left: mark them `interrupted`,
//                             stop their premerge checker process trees, and
//                             cancel their resolvers in farmd
//   4. endDrain()          — the script's ERR trap, when the deploy fails
//
// The block lives in this process's memory on purpose: a restart (the normal
// end of a deploy) clears it by construction, the TTL clears it if the
// script dies, and nothing ever needs a DB edit.
//
// HZ-256: a `resolve` row's resolver runs inside farmd, which a Horizon
// deploy does not restart. So once the row is marked interrupted, farmd's
// loopback-only POST /conflicts/cancel stops that item's resolver — its agent
// and check processes end, it never pushes, and it releases the item's lock —
// before this server restarts. This is the route's only caller.
//
// HZ-321: running agent steps are drained the same way, with their own wait
// (HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S in the helper). beginDrain() and
// drainStatus() list them in a separate `steps` field, so a helper that knows
// only `running` behaves exactly as before. While blocked, kick() holds new
// dispatches (orchestrator.js); a step still going when its wait ends is
// stopped with a WIP checkpoint by orchestrator.interruptStepsForDeploy(), and
// redispatched at the same attempt once the drain ends — the restarted server
// resumes items at boot, and onDrainEnd() covers a deploy that never restarts.
//
// HZ-360: deployBlock() is the board's read of the block (when it began, its
// latest end), and a begin or an end notifies, so every tab shows "Queued to
// merge" and clears it live. onDrainEnd() keeps a list: the orchestrator's
// release first, then heldAccept.js's release of the Approves it held.
//
// HZ-469: not every running step is lost when the server and farm restart.
// RESTART_SURVIVAL says, per runsIn kind, whether a step of that kind still
// finishes and reports after a restart. It is filled from the restart test
// (farm/tests/test_step_survives_restart.py), which fails if the
// two disagree. beginDrain() and drainStatus() tag each listed step with its
// `kind` and `survives`, and deploy-drain.mjs waits only for steps whose
// `survives` is not true. A kind missing from the table counts as lost.
//
// HZ-570: a step that has completed can still be uploading its test results
// (farmd posts them just after the result), and a restart then cost the run
// its rows. beginDrain() and drainStatus() also list `uploads` — implement
// runs whose /complete promised rows not yet stored (testResults.js's ledger)
// — and `uploadsInFlight`, the test-runs requests this process is serving.
// deploy-drain.mjs waits on both, bounded by its own
// HORIZON_DEPLOY_DRAIN_UPLOAD_TIMEOUT_S. A helper that knows neither field
// behaves exactly as before.

import * as store from './store.js'
import * as premerge from './premerge.js'
import { pendingUploads } from './testResults.js'
import { DEPLOY_BLOCK_MAX_TTL_S, FARM_URL } from './config.js'
import { REASON } from '../../domain/js/reasons.js'
import { STEPS } from '../../domain/js/lifecycle.js'

// HZ-469: what the restart test observed for each runsIn kind.
//   job     the farmd job poll keeps a result until the server takes it (HZ-408)
//   farm    farmd spools the result until the server takes it (HZ-1075)
//   pm      a result that comes back while the server is down is dropped, and
//           the step runs again from the start after the restart
//   server  runs inside the server process itself
export const RESTART_SURVIVAL = Object.freeze({
  job: 'survives',
  farm: 'survives',
  pm: 'lost',
  server: 'lost',
})

// True only for a step whose kind is known to survive a restart.
export function survivesRestart(stepIndex) {
  const kind = STEPS[stepIndex]?.runsIn
  return typeof kind === 'string' && Object.hasOwn(RESTART_SURVIVAL, kind) && RESTART_SURVIVAL[kind] === 'survives'
}

function drainSteps() {
  return store
    .listRunningAgentSteps()
    .map((step) => ({ ...step, kind: STEPS[step.stepIndex]?.runsIn ?? null, survives: survivesRestart(step.stepIndex) }))
}

// farmd's own wait (FARM_CONFLICT_CANCEL_WAIT_S, 30s) plus slack, inside
// deploy-drain.mjs's 60s bound on the whole interrupt request.
export const CANCEL_RESOLVE_TIMEOUT_MS = 35_000

export const DEPLOY_BLOCK_MESSAGE = 'deploy in progress, try again in a few minutes'

// HZ-570: test-runs requests being served now, counted by the route and
// read only through beginDrain() and drainStatus().
let uploadsInFlight = 0
export function uploadStarted() {
  uploadsInFlight += 1
}
export function uploadEnded() {
  uploadsInFlight = Math.max(uploadsInFlight - 1, 0)
}

let blockedUntil = 0
let blockedSince = 0
let expiryTimer = null
const drainEnded = []

export function isDeployBlocked(now = Date.now()) {
  return now < blockedUntil
}

// HZ-360: {blocked, startedAt, latestEnd} (ISO strings) while blocked, else
// null. latestEnd is blockedUntil: the block can end sooner, never later.
export function deployBlock(now = Date.now()) {
  if (!isDeployBlocked(now)) return null
  return {
    blocked: true,
    startedAt: blockedSince ? new Date(blockedSince).toISOString() : null,
    latestEnd: new Date(blockedUntil).toISOString(),
  }
}

// HZ-321: called once the block lifts — by endDrain() or by the TTL running
// out — so held dispatches go out. HZ-360: callbacks run in the order they
// were added (the orchestrator's first, server.js), each in its own try.
export function onDrainEnd(cb) {
  drainEnded.push(cb)
}

function fireDrainEnded() {
  clearTimeout(expiryTimer)
  expiryTimer = null
  blockedSince = 0
  for (const cb of drainEnded) {
    try {
      cb()
    } catch {
      // a resume failure must never break the drain routes
    }
  }
  store.notifyChange()
}

// A second call while blocked extends the block, never shortens it.
export function beginDrain({ ttlS }, now = Date.now()) {
  if (!isDeployBlocked(now)) blockedSince = now
  blockedUntil = Math.max(blockedUntil, now + Math.min(ttlS, DEPLOY_BLOCK_MAX_TTL_S) * 1000)
  clearTimeout(expiryTimer)
  expiryTimer = setTimeout(fireDrainEnded, Math.max(blockedUntil - now, 0))
  expiryTimer.unref?.()
  store.notifyChange()
  return {
    blocked: isDeployBlocked(now),
    blockedUntil: new Date(blockedUntil).toISOString(),
    running: store.listRunningGateActions(),
    steps: drainSteps(),
    uploads: pendingUploads(),
    uploadsInFlight,
  }
}

export function drainStatus() {
  return {
    blocked: isDeployBlocked(),
    running: store.listRunningGateActions(),
    steps: drainSteps(),
    uploads: pendingUploads(),
    uploadsInFlight,
  }
}

// Asks farmd to stop one item's resolver. Returns farmd's reply
// ({cancelled, killed, lock_released}), {cancelled: false, error} when the
// call failed, or null when there is no farm (mock mode) or no repo. Plain
// fetch: orchestrator.js's farmFetch would be an import cycle.
export async function cancelResolve(itemId, { timeoutMs = CANCEL_RESOLVE_TIMEOUT_MS } = {}) {
  const repo = store.getItem(itemId)?.repo
  if (!FARM_URL || !repo) return null
  try {
    const res = await fetch(`${FARM_URL}/conflicts/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: itemId, repo }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return { cancelled: false, error: `HTTP ${res.status}` }
    return await res.json()
  } catch (err) {
    return { cancelled: false, error: err.name === 'TimeoutError' ? 'timed out' : err.code || err.name || REASON.UNREACHABLE }
  }
}

// Marks the listed runs that are still running `interrupted` first — so no
// owner write can land after — then stops exactly those rows' work: the
// premerge checkers, and (HZ-256) the resolvers in farmd. `killed` is false
// when nothing was stopped (no tracked checker, a premerge run already past
// its checks and in its merge call, or a resolver farmd could not stop and
// release in time).
export async function interruptForDeploy(runs, { graceMs } = {}) {
  const moved = store.interruptGateActionsForDeploy(runs)
  const interrupted = await Promise.all(
    moved.map(async ({ itemId, kind }) => {
      if (kind === 'premerge') {
        return { itemId, kind, killed: await premerge.interruptRun(itemId, graceMs === undefined ? {} : { graceMs }) }
      }
      const reply = await cancelResolve(itemId)
      return { itemId, kind, killed: Boolean(reply?.cancelled && reply?.lock_released) }
    }),
  )
  return { interrupted }
}

export function endDrain() {
  const pending = expiryTimer !== null
  blockedUntil = 0
  blockedSince = 0
  if (pending) fireDrainEnded()
}
