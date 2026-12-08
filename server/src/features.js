// HZ-1021: the server's half of the feature registry.
//
// Runs each server feature's detect() (domain/features.json entries with
// process "server") once at startup, fire-and-forget, and caches the result for
// Farm health. farmd detects its own features (farm/features.py) and serves
// them on GET /farm/features. Startup never waits: startDetection() returns at
// once. Each detect races an unref'd timer, so one that throws reads off as
// raised and one that never settles reads off as slow. A detect still running
// from an earlier call is never started again, so a hung one is called once.
//
// No server feature ships yet: DETECTS is empty. A later item adds a feature
// with one domain/features.json entry and one function here.

import { DETECT_TIMEOUT_MS, FAILED_RAISED, FAILED_SLOW, entriesFor, evaluate } from '../../domain/js/features.js'

export const PROCESS = 'server'
export const REASON_NO_DETECT = 'no detect() is registered for it on the server'

export const DETECTS = Object.freeze({})

// feature id -> its detect's still-unsettled promise.
const inflight = new Map()

// { [id]: detection } for `entries`, settled within timeoutMs. Never rejects.
export async function runDetection(entries, detects = DETECTS, timeoutMs = DETECT_TIMEOUT_MS, running = inflight) {
  const out = {}
  await Promise.all(
    entries.map(async (entry) => {
      const fn = Object.hasOwn(detects, entry.id) ? detects[entry.id] : null
      if (typeof fn !== 'function') {
        out[entry.id] = { ok: false, reason: REASON_NO_DETECT }
        return
      }
      if (running.has(entry.id)) {
        out[entry.id] = { failed: FAILED_SLOW }
        return
      }
      const run = Promise.resolve()
        .then(() => fn())
        .then(
          (r) => ({ ok: r?.ok === true, reason: typeof r?.reason === 'string' ? r.reason : null }),
          () => ({ failed: FAILED_RAISED }),
        )
        .finally(() => running.delete(entry.id))
      running.set(entry.id, run)
      let timer
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ failed: FAILED_SLOW }), timeoutMs)
        timer.unref?.()
      })
      out[entry.id] = await Promise.race([run, late])
      clearTimeout(timer)
    }),
  )
  return out
}

let detections = {}

// Starts one detection of the server's features and returns at once. The
// promise it returns is for tests; callers never await it.
export function startDetection({ entries = entriesFor(PROCESS), detects = DETECTS, timeoutMs = DETECT_TIMEOUT_MS } = {}) {
  return runDetection(entries, detects, timeoutMs).then(
    (result) => {
      detections = result
    },
    () => {},
  )
}

// { [id]: {state, reason} } for the server's features, from the last detection.
export function serverStates(env = process.env, entries = entriesFor(PROCESS)) {
  return evaluate(entries, env, detections)
}

// Tests only: forget the last detection.
export function resetDetectionForTest() {
  detections = {}
}
