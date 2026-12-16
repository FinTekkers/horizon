// HZ-1045: POST /api/items/:id/ui — an owner marks an item as UI work, or
// not, from the item page. The issue's `ui` label is edited first; a GitHub
// refusal answers 502 and leaves the row and the activity log as they were.
// Marking needs a session; unmarking needs a reason (400 reason_required)
// and the gate PIN. Past the first gate it is refused (409 past_first_gate).
// Each change writes exactly one event, even with the sync that follows.
//
// GitHub is a stubbed global fetch holding one issue's labels. The project's
// steps.json lives in a temp HORIZON_FARM_DIR. This file logs its own user in,
// so the gate PIN it sends is its own.

import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

const farmDir = mkdtempSync(join(tmpdir(), 'horizon-ui-route-farm-'))
process.env.HORIZON_FARM_DIR = farmDir
mkdirSync(join(farmDir, 'projects', 'ui-route'), { recursive: true })
writeFileSync(
  join(farmDir, 'projects', 'ui-route', 'steps.json'),
  JSON.stringify({ substeps: [{ id: 'design-screens', label: 'Design the screens', kind: 'opening', anchor: 1, output: 'design', applies: { labels: ['ui'] } }] }),
)
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-ui-route-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'HORIZON_REPO']) delete process.env[key]

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')
const { requiredStepIndex } = await import('../../domain/js/lifecycle.js')

const REPO = 'Acme/ui-route'
const FIRST_GATE = requiredStepIndex('Approve & prioritize this work')
store.purgeDemoItems()
const project = store.createProject('UI route')
assert.ok(project.ok)
assert.ok(store.addRepoToProject(project.id, REPO).ok)

const app = buildApp({ logger: false })
const owner = loginFixtureUser(auth, config, { email: 'owner@example.com', name: 'Owner Example' })
await app.ready()
after(() => app.close())

// ---- the GitHub stub ----

let labels = []
let calls = []
let failWith = null
let itemId
const issue = (number) => ({ number, title: `Issue ${number}`, body: 'An outcome.', state: 'open', labels: labels.map((name) => ({ name })) })
const column = () => db.prepare('SELECT ui, ui_source, ui_reason FROM work_item WHERE id = ?').get(itemId)
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET'
  const path = String(url).replace('https://api.github.com', '')
  // What the row held when GitHub was called: the label goes first.
  calls.push({ method, path, body: opts.body, rowUi: itemId ? column().ui : null })
  const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })
  if (failWith) return reply(failWith, { message: 'boom' })
  const m = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)(\/labels(?:\/(.+))?)?$/.exec(path)
  if (m && method === 'POST' && m[2]) {
    for (const name of JSON.parse(opts.body).labels) if (!labels.includes(name)) labels.push(name)
    return reply(200, [])
  }
  if (m && method === 'DELETE' && m[3]) {
    labels = labels.filter((name) => name !== decodeURIComponent(m[3]))
    return reply(200, [])
  }
  if (m && method === 'GET' && !m[2]) return reply(200, issue(Number(m[1])))
  return reply(201, {})
}
after(() => {
  globalThis.fetch = realFetch
})

let nextIssue = 10
let number
beforeEach(() => {
  itemId = null
  labels = []
  failWith = null
  number = nextIssue++
  assert.ok(store.upsertFromGithub(issue(number), REPO))
  itemId = db.prepare('SELECT id FROM work_item WHERE repo = ? AND issue = ?').get(REPO, number).id
  calls = []
})

const post = (payload, headers = {}) =>
  app.inject({ method: 'POST', url: `/api/items/${itemId}/ui`, headers: { cookie: owner.cookie, ...headers }, payload })
const events = () => db.prepare('SELECT who, text FROM event WHERE item_id = ? ORDER BY id').all(itemId)
const labelCalls = () => calls.filter((c) => c.path.includes('/labels'))

test('marking needs no PIN: the label goes on first, then the row, with exactly one event', async () => {
  const before = events().length
  const res = await post({ ui: true })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.ui, true)
  assert.deepEqual([body.item.ui, body.item.uiSource, body.item.uiReason], [true, 'owner', null])
  assert.deepEqual(column(), { ui: 1, ui_source: 'owner', ui_reason: null })
  const add = calls.find((c) => c.method === 'POST' && c.path === `/repos/${REPO}/issues/${number}/labels`)
  assert.deepEqual(JSON.parse(add.body), { labels: ['ui'] })
  assert.ok(labelCalls().every((c) => c.rowUi === 0), 'every label call came before the row changed')
  assert.deepEqual(events().slice(before), [{ who: 'You', text: 'marked this item as UI work' }], 'one event, the sync after it adds none')
  assert.deepEqual(body.item.substeps.map((s) => s.id), ['design-screens'], 'the design sub-step was attached')
})

test('unmarking needs a reason (400) and the gate PIN (401), and refuses before any GitHub call', async () => {
  assert.equal((await post({ ui: true })).statusCode, 200)
  calls = []
  const before = events().length
  for (const payload of [{ ui: false }, { ui: false, reason: '   ' }]) {
    const res = await post(payload, { 'x-human-key': owner.pin })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error, 'reason_required')
  }
  const none = await post({ ui: false, reason: 'server only' })
  assert.equal(none.statusCode, 401)
  const wrong = await post({ ui: false, reason: 'server only' }, { 'x-human-key': 'not-the-pin' })
  assert.equal(wrong.statusCode, 401)
  assert.deepEqual(calls, [])
  assert.equal(column().ui, 1)
  assert.equal(events().length, before)
})

test('with a reason and the PIN the label comes off and the reason is kept, with one event', async () => {
  assert.equal((await post({ ui: true })).statusCode, 200)
  calls = []
  const before = events().length
  const res = await post({ ui: false, reason: 'only the API changes' }, { 'x-human-key': owner.pin })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual([res.json().ui, res.json().item.uiReason], [false, 'only the API changes'])
  const removed = calls.filter((c) => c.method === 'DELETE')
  assert.equal(removed.length, 1)
  assert.match(removed[0].path, /\/labels\/ui$/)
  assert.equal(removed[0].rowUi, 1, 'the label came off before the row')
  assert.deepEqual(column(), { ui: 0, ui_source: 'owner', ui_reason: 'only the API changes' })
  assert.deepEqual(events().slice(before), [{ who: 'You', text: 'marked this item as not UI work: only the API changes' }])
})

test('a GitHub refusal answers 502 and leaves the row and the activity log unchanged', async () => {
  const before = { row: column(), events: events().length }
  failWith = 500
  const res = await post({ ui: true })
  assert.equal(res.statusCode, 502, res.body)
  assert.match(res.json().error, /500/)
  assert.deepEqual({ row: column(), events: events().length }, before)
})

test('past the first gate it is 409 past_first_gate, with no GitHub call', async () => {
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(FIRST_GATE + 1, itemId)
  const on = await post({ ui: true })
  assert.equal(on.statusCode, 409)
  assert.equal(on.json().error, 'past_first_gate')
  const off = await post({ ui: false, reason: 'x' }, { 'x-human-key': owner.pin })
  assert.equal(off.statusCode, 409)
  assert.deepEqual(calls, [])
  // At the gate itself it is still allowed.
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(FIRST_GATE, itemId)
  assert.equal((await post({ ui: true })).statusCode, 200)
})

test('an unknown item is 404 and a local item, with no issue, 409', async () => {
  const missing = await app.inject({ method: 'POST', url: '/api/items/NOPE-1/ui', headers: { cookie: owner.cookie }, payload: { ui: true } })
  assert.equal(missing.statusCode, 404)
  const local = store.createLocalItem({ title: 'Local', outcome: 'An outcome here.', metric: 'm', priority: 'Medium' })
  const res = await app.inject({ method: 'POST', url: `/api/items/${local}/ui`, headers: { cookie: owner.cookie }, payload: { ui: true } })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().error, 'no_github_issue')
})
