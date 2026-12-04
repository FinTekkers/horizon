// HZ-990: the change-set routes through the real Fastify app — the preview,
// the one-PIN approve and the apply. Covers the PIN rules (a verified 12h
// session alone cannot approve, a correct set PIN never verifies the session,
// cross-site requests are refused), the configured expiry window, "once"
// (a live approval cannot be approved again, an expired one can), and that
// only the approving user's live approval can apply. Its own file because
// config.js reads CHANGE_SET_APPROVAL_TTL_MIN at import time.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-change-set-api-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) {
  delete process.env[key]
}
process.env.CHANGE_SET_APPROVAL_TTL_MIN = '1'

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const approvals = await import('../src/changeSetApproval.js')
const { buildApp } = await import('../src/app.js')
const { handEdit, makeChangeSetPlan, reviseAgain } = await import('./helpers/changeSetFixture.mjs')

store.purgeDemoItems()
const app = buildApp({ logger: false })
await app.ready()

let now = Date.UTC(2026, 11, 4, 10, 20)
approvals.setClockForTests(() => now)
after(() => {
  approvals.setClockForTests(null)
  return app.close()
})

const owner = loginFixtureUser(auth, config, { email: 'cs-owner@example.com', name: 'Plan Owner' })
const other = loginFixtureUser(auth, config, { email: 'cs-other@example.com', name: 'Other Member' })
const tokenOf = (who) => who.cookie.split('=')[1]

const url = (s, tail = '') => `/api/items/${s.planId}/plan-change-sets/${s.setHash}${tail}`
const approve = (s, { who = owner, pin = who.pin, revision = s.revision, headers = {} } = {}) =>
  app.inject({ method: 'POST', url: url(s, '/approve'), headers: { cookie: who.cookie, ...(pin ? { 'x-human-key': pin } : {}), ...headers }, payload: { revision } })
const apply = (s, { who = owner, headers = { 'x-horizon-csrf': '1' } } = {}) =>
  app.inject({ method: 'POST', url: url(s, '/apply'), headers: { cookie: who.cookie, ...headers } })
const preview = (s) => app.inject({ method: 'GET', url: url(s), headers: { cookie: owner.cookie } })

const snapshot = () =>
  Object.fromEntries(
    ['work_item', 'change_set_apply_step', 'change_set_approval', 'item_spawn', 'event', 'feedback'].map((t) => [
      t,
      JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()),
    ]),
  )

test('the preview shows one line per step, the content-loss flags and the hand-edited items, before any approval', async () => {
  const s = makeChangeSetPlan()
  handEdit(s.keys.a, 'metric', '1. Rewritten by hand.')
  const res = await preview(s)
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.revision, s.revision)
  assert.equal(body.latest, true)
  assert.equal(body.ttlMinutes, 1)
  assert.deepEqual(
    body.lines.map((l) => [l.type, l.item]),
    [
      ['edit', s.keys.a],
      ['edit', s.keys.b],
      ['edit', s.keys.c],
      ['send_back', s.keys.c],
      ['follow_up', s.keys.d],
    ],
  )
  assert.equal(body.lines[3].target, 'Draft implementation plan')
  assert.deepEqual(body.flags, [{ item: s.keys.b, field: 'guardrails', kind: 'reference' }])
  assert.deepEqual(body.handEdited, [s.keys.a])
  assert.equal(body.approval, null)
  assert.equal(body.result, null)
  assert.equal((await app.inject({ method: 'GET', url: `/api/items/${s.planId}/plan-change-sets/${'0'.repeat(64)}`, headers: { cookie: owner.cookie } })).statusCode, 404)
})

test('the journey: one PIN approves, the apply needs no PIN, and the set is then consumed', async () => {
  const s = makeChangeSetPlan()
  const approved = await approve(s)
  assert.equal(approved.statusCode, 200)
  const { approval } = approved.json()
  assert.equal(approval.approver, 'Plan Owner')
  assert.equal(Date.parse(approval.expiresAt) - Date.parse(approval.approvedAt), 60_000, 'the configured 1-minute window')

  const res = await apply(s)
  assert.equal(res.statusCode, 200)
  const result = res.json()
  assert.equal(result.done, true)
  assert.deepEqual(result.applied, [s.keys.a, s.keys.b, s.keys.c, s.keys.d])
  assert.match(store.getItem(s.keys.a).metric, /sharper/)

  const after = (await preview(s)).json()
  assert.equal(after.approval.state, 'consumed')
  assert.equal(after.result.done, true)
  assert.deepEqual((await apply(s)).json(), { error: 'approval_consumed' })
  assert.deepEqual([(await approve(s)).statusCode, (await approve(s)).json()], [409, { error: 'approval_consumed' }])
})

test('M2/R8: a verified 12h session with no set PIN cannot approve; with no approval, or with another user’s, it cannot apply', async () => {
  const s = makeChangeSetPlan()
  auth.markSessionPinVerified(tokenOf(owner))
  const before = snapshot()
  const noPin = await approve(s, { pin: null, headers: { 'x-horizon-csrf': '1' } })
  assert.deepEqual([noPin.statusCode, noPin.json()], [401, { error: 'set_pin_required' }])
  const noApproval = await apply(s)
  assert.deepEqual([noApproval.statusCode, noApproval.json()], [409, { error: 'no_approval' }])
  assert.deepEqual(snapshot(), before)

  assert.equal((await approve(s, { who: other })).statusCode, 200)
  const notMine = await apply(s)
  assert.deepEqual([notMine.statusCode, notMine.json()], [409, { error: 'no_approval' }])
  assert.doesNotMatch(store.getItem(s.keys.a).metric, /sharper/)
})

test('R9: a correct set PIN leaves the session unverified; a wrong one is refused and locks it', async () => {
  const s = makeChangeSetPlan()
  const fresh = loginFixtureUser(auth, config, { email: 'cs-fresh@example.com', name: 'Fresh Owner' })
  assert.equal(auth.sessionPinVerifiedUntil(tokenOf(fresh)), null)
  assert.equal((await approve(s, { who: fresh })).statusCode, 200)
  assert.equal(auth.sessionPinVerifiedUntil(tokenOf(fresh)), null)

  const t = makeChangeSetPlan()
  auth.markSessionPinVerified(tokenOf(fresh))
  const wrong = await approve(t, { who: fresh, pin: 'not-the-pin' })
  assert.deepEqual([wrong.statusCode, wrong.json()], [401, { error: 'human_gate_key_required' }])
  assert.equal(approvals.latestApproval(t.planId, t.setHash), null)
  assert.equal(auth.isSessionPinVerified(tokenOf(fresh)), false)
})

test('R10: a cross-site approve or apply is refused with 403, even with the PIN', async () => {
  const s = makeChangeSetPlan()
  const evil = { origin: 'https://evil.example' }
  const crossApprove = await approve(s, { headers: evil })
  assert.deepEqual([crossApprove.statusCode, crossApprove.json()], [403, { error: 'cross_site_refused' }])
  assert.equal((await approve(s)).statusCode, 200)
  const before = snapshot()
  assert.equal((await apply(s, { headers: { 'x-horizon-csrf': '1', ...evil } })).statusCode, 403)
  assert.equal((await apply(s, { headers: { 'sec-fetch-site': 'cross-site' } })).statusCode, 403)
  assert.equal((await apply(s, { headers: {} })).statusCode, 403, 'a bare cookie never applies')
  assert.deepEqual(snapshot(), before)
})

test('R5: approving at a revision that is not the set’s, or a set a newer revision superseded, is 409 set_changed', async () => {
  const s = makeChangeSetPlan()
  const off = await approve(s, { revision: s.revision + 1 })
  assert.deepEqual([off.statusCode, off.json()], [409, { error: 'set_changed' }])
  reviseAgain(s.planId)
  const stale = await approve(s)
  assert.deepEqual([stale.statusCode, stale.json()], [409, { error: 'set_changed' }])
  assert.equal(approvals.latestApproval(s.planId, s.setHash), null)
})

test('R6/G1/R23: a live approval cannot be approved again; past the configured window the apply is 410 with no writes; then the same set can be approved again', async () => {
  const s = makeChangeSetPlan()
  assert.equal((await approve(s)).statusCode, 200)
  const again = await approve(s)
  assert.deepEqual([again.statusCode, again.json()], [409, { error: 'already_approved' }])

  const start = now
  now = start + 61_000
  try {
    const before = snapshot()
    const expired = await apply(s)
    assert.deepEqual([expired.statusCode, expired.json()], [410, { error: 'approval_expired' }])
    assert.deepEqual(snapshot(), before)

    const renewed = await approve(s)
    assert.equal(renewed.statusCode, 200)
    assert.equal(Date.parse(renewed.json().approval.approvedAt), now)
    assert.equal((await apply(s)).json().done, true)
  } finally {
    now = start
  }
})

test('the routes answer 404 for an unknown Plan and 422 for an item that is not a Plan', async () => {
  const s = makeChangeSetPlan()
  const missing = { ...s, planId: 'CS-1' }
  assert.equal((await preview(missing)).statusCode, 404)
  const notPlan = await preview({ ...s, planId: s.keys.a })
  assert.deepEqual([notPlan.statusCode, notPlan.json()], [422, { error: 'not_a_plan' }])
})
