// HZ-230: the "usually ~20m" hint after a Board card's elapsed label, from the
// snapshot's durationEstimates (HZ-229). It is a typical duration, never a
// countdown: past twice the usual time it reads 'running long' instead.
// Cards waiting on a human never get one — only active agent steps and a
// running Accept/Resolve action do.

import { isClosed, isAbandoned, curStep } from '../../../domain/js/lifecycle.js'
import { parseStoredUtc } from '../../../domain/js/runTime.js'
import { gateActionOf, elapsedText } from './gateAction'
import { isDependencyBlocked } from './status'

// The gate actions durationEstimates carries an entry for.
const GATE_ESTIMATE_KINDS = new Set(['premerge', 'resolve'])
// Under a minute would read 'usually ~<1m': not worth showing.
const MIN_ESTIMATE_SEC = 60
// HZ-1078: the `hold` farmd gives a run it has not started because the check
// queue is full (server/src/orchestrator.js CHECK_CAPACITY_HOLD).
export const CHECK_CAPACITY_HOLD = 'check_capacity'

function estimateKey(item) {
  const cur = curStep(item)
  if (!cur) return null
  if (cur.kind === 'gate') {
    const action = gateActionOf(item)
    if (action?.state !== 'running' || !GATE_ESTIMATE_KINDS.has(action.kind)) return null
    return action.kind
  }
  return String(item.cursor)
}

// { text, long } for the card, or null for elapsed only. Never throws on a
// missing, null or malformed estimate.
export function usualDurationHint(item, estimates, now) {
  if (!item?.state_since || !estimates || typeof estimates !== 'object') return null
  if (isClosed(item) || isAbandoned(item) || item.rejected || item.paused) return null
  // HZ-335: nothing runs while a dependency holds the item up.
  if (isDependencyBlocked(item)) return null
  // HZ-1078: a run held for check capacity has not started, so it has no
  // clock to run long. Once started, the clock counts from this attempt's
  // real start (agent_started_at), not from when it was queued.
  if (item.activeRun?.hold === CHECK_CAPACITY_HOLD) return null
  const since = parseStoredUtc(item.activeRun?.agent_started_at) ?? Date.parse(item.state_since)
  if (Number.isNaN(since)) return null
  const key = estimateKey(item)
  if (key == null || !Object.hasOwn(estimates, key)) return null
  const entry = estimates[key]
  const medianSec = entry && typeof entry === 'object' ? entry.medianSec : undefined
  if (typeof medianSec !== 'number' || !Number.isFinite(medianSec) || medianSec < MIN_ESTIMATE_SEC) return null
  if (now - since > 2 * medianSec * 1000) return { text: 'running long', long: true }
  // elapsedText's minute form, fed a start medianSec ago — no second formatter.
  return { text: `usually ~${elapsedText(new Date(now - medianSec * 1000).toISOString(), now, { seconds: false })}`, long: false }
}
