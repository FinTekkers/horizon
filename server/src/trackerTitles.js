// HZ-1066: an issue or Task Horizon files reads `<id>: <title>` on its
// tracker, while work_item.title stays plain.
//
// The id is only known once the record is filed and recorded (an sl Task's
// item takes the next <prefix>-<n> from its own sequence), so the rename comes
// after: store.recordFiled sets work_item.title_code_pending and calls
// codeTitleSoon, which makes one attempt off the filing path. A failed attempt
// leaves the flag at 1, and each backend's pollRepo ends with
// codePendingTitles, which retries every pending item of its repo at most
// once per RETRY_HOLD_MS. Only a row with the flag set is ever renamed, and
// nothing but recordFiled sets it, so an issue filed before this change or
// opened by hand keeps its title.
//
// Guardrails held here:
//   - Nothing here throws to its caller, and every attempt has a time limit,
//     so a failed or hung rename never fails filing or a poll.
//   - A log line carries the item id and a short error code only — never a
//     token, a title or response text.
//   - store.js imports this file, so it imports only db.js. The attempt after
//     filing reaches forItem(item).tracker.setIssueTitle through the function
//     backends/index.js registers with setRetitler; until one is registered
//     (store.js loaded on its own), that attempt is skipped and the poll retries.

import { db } from './db.js'

export const RETRY_HOLD_MS = 30 * 60_000
const ATTEMPT_LIMIT_MS = 20_000
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/

// `HZ-123: Add paging`. A title that already starts with the code is kept.
export function codedTitle(id, title) {
  const prefix = `${id}: `
  return String(title).startsWith(prefix) ? String(title) : `${prefix}${title}`
}

// The title without one leading `<id>: `; any other title as it is.
export function uncodedTitle(id, title) {
  const prefix = `${id}: `
  return typeof title === 'string' && title.startsWith(prefix) ? title.slice(prefix.length) : title
}

let retitler = null
let clock = () => Date.now()
let attemptLimitMs = ATTEMPT_LIMIT_MS
const holds = new Map() // item id → when its last attempt started
const inFlight = new Set()

const selectItem = db.prepare('SELECT id, title, repo, issue, task_id, backend, abandoned_at, title_code_pending FROM work_item WHERE id = ?')
const selectPending = db.prepare(
  'SELECT id, title, repo, issue, task_id, backend FROM work_item WHERE repo = ? AND title_code_pending = 1 AND abandoned_at IS NULL ORDER BY id',
)
const clearPending = db.prepare('UPDATE work_item SET title_code_pending = 0 WHERE id = ?')

// A short, fixed-alphabet code for a failed attempt.
function errorCode(err) {
  if (typeof err?.code === 'string' && ERROR_CODE.test(err.code)) return err.code
  if (Number.isInteger(err?.status)) return `status_${err.status}`
  if (err?.timedOut) return 'timed_out'
  return 'network'
}

function limited(promise) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('retitle timed out'), { code: 'timed_out' })), attemptLimitMs)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

// The one attempt both entry points make. The hold is taken before the call,
// so a poll that overlaps an attempt in flight skips its item. Never rejects.
async function attempt(item, setIssueTitle, log) {
  holds.set(item.id, clock())
  try {
    await limited(Promise.resolve().then(() => setIssueTitle(item, codedTitle(item.id, item.title))))
    clearPending.run(item.id)
    holds.delete(item.id)
    return true
  } catch (err) {
    log?.warn?.(`retitle ${item.id} failed: ${errorCode(err)}`)
    return false
  }
}

function track(promise) {
  inFlight.add(promise)
  promise.finally(() => inFlight.delete(promise))
  return promise
}

// Every pending item on `repo` whose hold has passed, tried once. Called at
// the end of a backend's pollRepo with that backend's setIssueTitle.
export async function codePendingTitles(repo, setIssueTitle, log) {
  let rows
  try {
    rows = selectPending.all(repo)
  } catch (err) {
    log?.warn?.(`retitle scan for ${repo} failed: ${errorCode(err)}`)
    return { tried: 0, coded: 0 }
  }
  const now = clock()
  const due = rows.filter((row) => !holds.has(row.id) || now - holds.get(row.id) >= RETRY_HOLD_MS)
  const results = await Promise.all(due.map((row) => track(attempt(row, setIssueTitle, log))))
  return { tried: due.length, coded: results.filter(Boolean).length }
}

// HZ-1066: (item, title) => Promise, from backends/index.js.
export function setRetitler(fn) {
  retitler = typeof fn === 'function' ? fn : null
}

// The attempt right after filing. It runs on the next turn, after any
// transaction around recordFiled commits, and re-reads the row: a rolled-back
// or already-coded item makes no call.
export function codeTitleSoon(itemId, log = console) {
  track(
    new Promise((resolve) => setImmediate(resolve)).then(async () => {
      try {
        const item = selectItem.get(itemId)
        if (!item || !item.title_code_pending || item.abandoned_at || !retitler) return false
        return await attempt(item, retitler, log)
      } catch (err) {
        log?.warn?.(`retitle ${itemId} failed: ${errorCode(err)}`)
        return false
      }
    }),
  )
}

// Test-only: drive the hold's clock, shorten the time limit, forget the holds
// (as a restart does), and wait for every attempt in flight.
export const titleTestHooks = Object.freeze({
  setClock(fn) {
    clock = typeof fn === 'function' ? fn : () => Date.now()
  },
  setAttemptLimitMs(ms) {
    attemptLimitMs = Number.isFinite(ms) && ms > 0 ? ms : ATTEMPT_LIMIT_MS
  },
  clearHolds() {
    holds.clear()
  },
  async settled() {
    while (inFlight.size) await Promise.allSettled([...inFlight])
  },
})
