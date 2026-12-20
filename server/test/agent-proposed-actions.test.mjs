// HZ-1055: the owner routes an Agent-screen proposal's click calls.
//
//   POST /api/items/:id/priority and /feedback take an optional ifUpdatedAt —
//     the item's updated_at as the agent saw it. A changed item refuses the
//     click 409 item_changed and nothing is written; the event a click writes
//     names the session user.
//   POST /api/items/:id/move is unchanged: a PIN gate with a missing or wrong
//     PIN leaves the item where it is.
//   The WhatsApp routes keep their own credential: the web agent's
//     x-farm-agent-secret opens none of them, and priority-via-whatsapp still
//     records 'You'.
//
// Its own file because config.js reads WA_APPROVAL_SECRET at import time.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-proposed-actions-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
for (const key of ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_STEP_INDEXES', 'WA_NOTIFY_ENABLED', 'WA_POLL_ENABLED']) delete process.env[key]
const WA_SECRET = 'wa-approval-secret-for-tests'
const AGENT_SECRET = 'farm-agent-secret-for-tests'
process.env.WA_APPROVAL_SECRET = WA_SECRET
process.env.WA_APPROVER_JIDS = '15550001111@s.whatsapp.net'

globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }), text: async () => '{}' })

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')
const { STEPS, stepIndexOf } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
orchestrator.init({ info() {}, warn() {}, error() {} })
const app = buildApp({ logger: false })
const owner = loginFixtureUser(auth, config, { email: 'owner@example.com', name: 'Agent Owner' })
await app.ready()

after(async () => {
  for (const { id } of db.prepare('SELECT id FROM work_item').all()) orchestrator.cancel(id)
  await app.close()
})

const GATE_KEY = 'change.approve-design'
const GATE = stepIndexOf(GATE_KEY)
assert.equal(STEPS[GATE].kind, 'gate')
const JID = '15550001111@s.whatsapp.net'

let n = 0
const seed = (cursor = GATE) => {
  const id = `APA-${++n}`
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, updated_at) VALUES (?, ?, 'Medium', ?, '2026-12-17 10:02:11')").run(id, `Proposal fixture ${id}`, cursor)
  return id
}
const row = (id) => db.prepare('SELECT priority, cursor, updated_at FROM work_item WHERE id = ?').get(id)
const events = (id) => db.prepare('SELECT who, text FROM event WHERE item_id = ? ORDER BY id').all(id)
const feedbackRows = (id) => db.prepare('SELECT message FROM feedback WHERE item_id = ?').all(id)
const asOwner = (url, payload, headers = {}) => app.inject({ method: 'POST', url, payload, headers: { cookie: owner.cookie, ...headers } })

test('metric 1: a click with the live ifUpdatedAt writes, and each event names the owner', async () => {
  const id = seed()
  const basis = row(id).updated_at
  assert.equal(store.listAgentItems().find((it) => it.id === id).updatedAt, basis)

  const priority = await asOwner(`/api/items/${id}/priority`, { priority: 'High', ifUpdatedAt: basis })
  assert.equal(priority.statusCode, 200, priority.body)
  // The answer carries the item's updated_at after the write: the same
  // reply's next proposal for this item is rebased on it.
  assert.equal(priority.json().updatedAt, row(id).updated_at)
  const feedback = await asOwner(`/api/items/${id}/feedback`, { message: 'Keep the header row.', ifUpdatedAt: priority.json().updatedAt })
  assert.equal(feedback.statusCode, 200, feedback.body)

  assert.equal(row(id).priority, 'High')
  assert.deepEqual(events(id), [
    { who: 'Agent Owner', text: 'set the priority to High (was Medium)' },
    { who: 'Agent Owner', text: 'left feedback: Keep the header row.' },
  ])
})

test('metric 3: a stale ifUpdatedAt is refused 409 item_changed on both routes and writes nothing', async () => {
  const id = seed()
  const before = row(id)
  for (const [url, payload] of [
    [`/api/items/${id}/priority`, { priority: 'Low', ifUpdatedAt: '2026-12-17 09:00:00' }],
    [`/api/items/${id}/feedback`, { message: 'late note', ifUpdatedAt: '2026-12-17 09:00:00' }],
  ]) {
    const res = await asOwner(url, payload)
    assert.equal(res.statusCode, 409, url)
    assert.deepEqual(res.json(), { error: 'item_changed' })
  }
  assert.deepEqual(row(id), before)
  assert.deepEqual(events(id), [])
  assert.deepEqual(feedbackRows(id), [])
})

test('metric 2: a PIN gate with a missing or a wrong PIN leaves the item unmoved', async () => {
  const id = seed()
  for (const headers of [{}, { 'x-human-key': '000000' }]) {
    const res = await asOwner(`/api/items/${id}/move`, { action: 'approve', from: GATE_KEY }, headers)
    assert.equal(res.statusCode, 401, res.body)
    assert.equal(res.json().error, 'human_gate_key_required')
  }
  assert.equal(row(id).cursor, GATE)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gate_decision WHERE item_id = ?').get(id).n, 0)
})

test('guardrail 1: no -via-whatsapp route opens to the web agent’s x-farm-agent-secret', async () => {
  const id = seed()
  db.prepare("INSERT INTO project (name, enabled) VALUES ('Agent Proposals Co', 1)").run()
  const before = { item: row(id), events: events(id).length, feedback: feedbackRows(id).length }
  const calls = [
    [`/api/items/${id}/gates/${GATE_KEY}/approve-via-whatsapp`, { senderJid: JID }],
    [`/api/items/${id}/retry-via-whatsapp`, { senderJid: JID, from: GATE_KEY, note: 'x' }],
    [`/api/items/${id}/gates/${GATE_KEY}/note-via-whatsapp`, { senderJid: JID, message: 'x' }],
    [`/api/items/${id}/priority-via-whatsapp`, { senderJid: JID, priority: 'Critical' }],
    ['/api/projects/autopilot-off-via-whatsapp', { project: 'Agent Proposals Co', senderJid: JID }],
  ]
  for (const [url, payload] of calls) {
    const res = await app.inject({ method: 'POST', url, payload, headers: { 'x-farm-agent-secret': AGENT_SECRET } })
    assert.equal(res.statusCode, 401, `${url}: ${res.body}`)
  }
  assert.deepEqual({ item: row(id), events: events(id).length, feedback: feedbackRows(id).length }, before)
})

test('guardrail 4: priority-via-whatsapp still records today’s actor', async () => {
  const id = seed()
  const res = await app.inject({
    method: 'POST',
    url: `/api/items/${id}/priority-via-whatsapp`,
    payload: { senderJid: JID, sender: 'David', priority: 'Critical' },
    headers: { 'x-wa-approval-secret': WA_SECRET },
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(events(id), [{ who: 'You', text: 'set the priority to Critical (was Medium)' }])
})
