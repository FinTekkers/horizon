// HZ-713: why an item has stopped on its step, and the one action that
// continues it — or null when nothing holds it. The one place the order
// lives: an item can carry several holds at once, and the board shows only
// the first of these.
//
//   ruleBlocked  a rule stopped the run       → Release with PIN
//   runFailed    a run failed and paused it   → Retry (HO-842: Re-check and
//                run when Execute's dispatch re-check refused a Task)
//   paused       you paused it                → Resume
//   isolation    its project refuses dispatch → Open project settings
//   usageLimit   every model is usage-limited → Release now
//   dependency   an open item blocks it       → Open <blocker>
//   mainRed      its repo's main is red       → Release this item (HZ-1074;
//                it lifts by itself once a later main commit passes)
//
// A rule block ranks above a pause: Resume on a blocked item needs the gate
// PIN (the /pause route), so a paused, blocked item must offer the release.
// Read straight off the item, so isRuleBlocked's "paused wins" is not used.
// Nothing here sets or clears a hold; the server owns every one.

import { EXECUTE_STEP_INDEX, isAbandoned, isClosed } from '../../../domain/js/lifecycle.js'
import { REASON } from '../../../domain/js/reasons.js'
import { pauseReason } from './pauseReason'
import { isDependencyBlocked } from './status'

export const HOLD_REASONS = Object.freeze(['ruleBlocked', 'runFailed', 'paused', 'isolation', 'usageLimit', 'dependency', 'mainRed'])

// HZ-1074: the server's hold on a new implement dispatch while the item's
// repo's main is red (server/src/store.js mainRedHold), or null.
export function mainRedHoldOf(item) {
  return item?.notDispatched?.kind === 'main_red' ? item.notDispatched : null
}

// "Commit 4c1e9a7 fails <first test> and 1 more test." — or the failing
// command, when the failure named no test.
function mainRedDetail(hold) {
  const sha = String(hold.sha || '').slice(0, 7)
  const tests = Array.isArray(hold.failingTests) ? hold.failingTests : []
  const what = tests.length > 0 ? tests[0] : (hold.failingCheck ?? 'its checks')
  const more = tests.length > 1 ? ` and ${tests.length - 1} more ${tests.length === 2 ? 'test' : 'tests'}` : ''
  return `Commit ${sha} fails ${what}${more}. This step starts on its own once a later main commit passes.`
}

// The blocker the dependency hold opens: the first one still holding, else
// the first listed.
function blockerOf(item) {
  const blockers = item.blockedBy ?? []
  return blockers.find((b) => !b.merged && !b.abandoned) ?? blockers[0] ?? null
}

// HO-842: a Task paused at Execute because the dispatch re-check refused
// (prereq_drift) offers Re-check and run in place of Retry: one click
// re-checks the fixed host and resumes the same approved plan. The server
// enforces who may, and on which items.
const RECHECK_RUN = Object.freeze({ key: 'recheckRun', label: 'Re-check and run' })

function recheckRunOffered(item, paused) {
  return paused.category === REASON.PREREQ_DRIFT && item.kind === 'task' && item.cursor === EXECUTE_STEP_INDEX
}

export function holdFor(item) {
  if (!item || isClosed(item) || isAbandoned(item)) return null

  if (item.ruleBlock && !item.rejected) {
    return { reason: 'ruleBlocked', title: 'Blocked by a rule', action: { key: 'releaseRuleBlock', label: 'Release with PIN' } }
  }

  const paused = pauseReason(item)
  if (paused && paused.category !== 'manual') {
    return { reason: 'runFailed', title: paused.label || 'Paused', action: recheckRunOffered(item, paused) ? RECHECK_RUN : { key: 'retry', label: 'Retry' } }
  }
  if (paused) {
    return { reason: 'paused', title: 'Paused by you', detail: 'No agent work runs until you resume it.', action: { key: 'resume', label: 'Resume' } }
  }

  if (item.isolationRefusal) {
    return { reason: 'isolation', title: item.isolationRefusal, action: { key: 'openProjectSettings', label: 'Open project settings' } }
  }

  // The server builds the text, so every client shows the same time (HZ-422).
  if (item.usageWait) {
    return { reason: 'usageLimit', title: item.usageWait.text, action: { key: 'releaseUsageWait', label: 'Release now' } }
  }

  if (isDependencyBlocked(item)) {
    const blocker = blockerOf(item)
    if (blocker) {
      return {
        reason: 'dependency',
        title: `Waiting on ${blocker.id}`,
        detail: blocker.title,
        action: { key: 'openBlocker', label: `Open ${blocker.id}`, target: blocker.id },
      }
    }
  }
  const mainRed = mainRedHoldOf(item)
  if (mainRed) {
    return {
      reason: 'mainRed',
      title: `Implement is held: main is red on ${mainRed.repo}.`,
      detail: mainRedDetail(mainRed),
      action: { key: 'releaseMainHold', label: 'Release this item' },
    }
  }
  return null
}
