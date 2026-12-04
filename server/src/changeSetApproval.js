// HZ-990: the owner's one-PIN approval of a Plan's change set — the only
// module that writes change_set_approval. The approve route checks the gate
// PIN itself (app.js setPinAuthorized: a verified 12h session alone is not
// enough), then records one row here binding that PIN entry to one set's
// content hash. The row is the proof the apply route reads: the apply needs
// the same user's session and a live row, never the PIN again, so a retry
// after a partial failure asks for nothing new.
//
// A PIN covers exactly one set, once — never standing delegation:
//   - one open approval per set (change_set_approval_open); a second approve
//     of a live one is already_approved
//   - an approval expires CHANGE_SET_APPROVAL_TTL_MIN after the PIN entry
//     unless the set has been applied; an expired one is voided when the
//     same set is approved again, so a set is never locked out for good
//   - a fully applied set's approval is consumed, and a consumed set can
//     never be approved or applied again (change_set_approval_consumed)

import { db } from './db.js'
import { CHANGE_SET_APPROVAL_TTL_MIN } from './config.js'

let clock = () => Date.now()

// Test seam: replaces the clock; null restores Date.now.
export function setClockForTests(fn) {
  clock = fn ?? (() => Date.now())
}

export const nowMs = () => clock()

// The configured window, in minutes, the dialog names.
export const ttlMinutes = () => CHANGE_SET_APPROVAL_TTL_MIN

const selectLatest = db.prepare(
  'SELECT * FROM change_set_approval WHERE plan_id = ? AND set_hash = ? AND voided_at_ms IS NULL ORDER BY id DESC LIMIT 1',
)
const insertApproval = db.prepare(
  `INSERT INTO change_set_approval (plan_id, set_hash, revision, user_id, approver, approved_at_ms, expires_at_ms)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
)
const voidApproval = db.prepare('UPDATE change_set_approval SET voided_at_ms = ? WHERE id = ? AND consumed_at_ms IS NULL')
const consumeApproval = db.prepare('UPDATE change_set_approval SET consumed_at_ms = ? WHERE id = ? AND consumed_at_ms IS NULL')

// 'consumed' | 'expired' | 'live' for a row, at `now`.
function stateOf(row, now) {
  if (row.consumed_at_ms != null) return 'consumed'
  return row.expires_at_ms <= now ? 'expired' : 'live'
}

// The latest approval of the set that was not voided, or null.
export function latestApproval(planId, setHash) {
  return selectLatest.get(planId, setHash) ?? null
}

// The approval as the API shows it, or null.
export function approvalView(row, userId, now = nowMs()) {
  if (!row) return null
  return {
    id: row.id,
    revision: row.revision,
    approver: row.approver,
    approvedAt: new Date(row.approved_at_ms).toISOString(),
    expiresAt: new Date(row.expires_at_ms).toISOString(),
    consumedAt: row.consumed_at_ms == null ? null : new Date(row.consumed_at_ms).toISOString(),
    state: stateOf(row, now),
    mine: row.user_id === userId,
  }
}

// Records the PIN-checked approval of one set. Returns { approval } or
// { error: 'already_approved' | 'approval_consumed' }.
export function approve({ planId, setHash, revision, userId, approver, ttlMinutes = CHANGE_SET_APPROVAL_TTL_MIN }) {
  return db.transaction(() => {
    const now = nowMs()
    const prior = selectLatest.get(planId, setHash)
    if (prior) {
      const state = stateOf(prior, now)
      if (state === 'consumed') return { error: 'approval_consumed' }
      if (state === 'live') return { error: 'already_approved' }
      voidApproval.run(now, prior.id)
    }
    const { lastInsertRowid } = insertApproval.run(planId, setHash, revision, userId, approver, now, now + ttlMinutes * 60_000)
    return { approval: db.prepare('SELECT * FROM change_set_approval WHERE id = ?').get(lastInsertRowid) }
  })()
}

// The approval an apply by `userId` may act on: { approval } or { error }.
// no_approval also covers another user's approval — it is never theirs to use.
export function liveApproval(planId, setHash, userId) {
  const row = selectLatest.get(planId, setHash)
  if (!row || row.user_id !== userId) return { error: 'no_approval' }
  const state = stateOf(row, nowMs())
  if (state === 'consumed') return { error: 'approval_consumed' }
  if (state === 'expired') return { error: 'approval_expired' }
  return { approval: row }
}

// Marks the approval used up, once every step of its set is done or skipped.
export function consume(approvalId) {
  consumeApproval.run(nowMs(), approvalId)
}
