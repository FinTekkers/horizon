// HZ-987: a Plan's members are item_spawn's `filed` rows UNION plan_member's
// rows. Linking a hand-filed item under a shell Plan adds it to the Plan's
// list and its progress; unlinking drops it from the count but keeps it
// listed; an item in both tables counts once; the item page reads the Plan's
// current criteria. Plus the guardrails: unlinking never touches the item,
// filedText's frozen copy is unchanged, both actions need a human-authorised
// request, and item_spawn / plan_draft rows are never rewritten. Metric line 5
// compares a spawn-only Plan with fixtures/plan-progress-spawn-only.json,
// captured from helpers/planMembersFixture.mjs before plan_member existed.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureToken, loginFixtureUser } from './helpers/session.mjs'
import { buildSpawnOnlyFixture, captureSpawnOnly } from './helpers/planMembersFixture.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-members-')), 'test.db')
delete process.env.FARM_URL
delete process.env.GITHUB_WEBHOOK_SECRET
delete process.env.FARM_HOME

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const appModule = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { filedText } = await import('../../domain/js/planDraft.js')
const { endIndex, firstStepIndex } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
const app = appModule.buildApp({ logger: false })
const owner = loginFixtureUser(auth, config)
const ownerToken = loginFixtureToken(auth, owner.user)

// ---- seed: two projects; a shell Plan, a filed Plan and a Task in Alpha ----

const A = store.createProject('Members Alpha').id
const B = store.createProject('Members Bravo').id
store.setProjectEnabled(A, true)
store.setProjectEnabled(B, true)
const working = firstStepIndex('change') + 1
const insertItem = db.prepare(
  'INSERT INTO work_item (id, title, priority, cursor, kind, project_id, metric, guardrails) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
)
function item(id, { kind = 'change', project = A, cursor = kind === 'change' ? working : firstStepIndex(kind), metric = '', guardrails = '' } = {}) {
  insertItem.run(id, `${id} title`, 'Medium', cursor, kind, project, metric, guardrails)
}
let seq = 0
const insertSpawn = db.prepare(
  "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, ?, ?, 'change', '{}', ?, 'filed', 'test')",
)
const file = (parent, child, requestKey = 'plan:file') => insertSpawn.run(parent, requestKey, ++seq, child)

// MB-707: a shell Plan — no plan_draft, no item_spawn row.
item('MB-707', { kind: 'plan' })
item('MB-712')
item('MB-713')
item('MB-714', { cursor: endIndex('change') })
// MB-981: a filed Plan with a draft, its criteria and two filed children.
item('MB-981', { kind: 'plan', metric: '1. Every Plan page shows its true members.', guardrails: '- No migration rewrites stored fields.' })
item('MB-982')
item('MB-987')
file('MB-981', 'MB-982')
file('MB-981', 'MB-987')
const PLAN_DOC = {
  items: [
    { id: '#1', repo: 'acme/app', title: 'MB-982 title', outcome: 'An outcome', metric: ['a', 'b', 'c'], guardrails: ['g'], depends_on: [], must_also_cover: [] },
  ],
  shared_guardrails: ['No migration rewrites stored item fields.'],
  open_questions: [],
}
db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES ('MB-981', 1, ?, 'agent', 'test')").run(JSON.stringify(PLAN_DOC))
// MB-990: a Task whose ask filed MB-991 (item_spawn under a Task parent).
item('MB-990', { kind: 'task' })
item('MB-991')
file('MB-990', 'MB-991', 'ask:1')
// Bravo: a Plan that filed MB-30, an Alpha item; and an item only Bravo sees.
item('MB-950', { kind: 'plan', project: B, metric: '1. Bravo secret metric.', guardrails: '- Bravo secret guardrail.' })
item('MB-30')
file('MB-950', 'MB-30')
item('MB-60', { project: B })

const gated = (method, url, payload, headers = {}) =>
  app.inject({ method, url, payload, headers: { cookie: owner.cookie, 'x-human-key': owner.pin, ...headers } })
const link = (planId, itemId, headers) => gated('POST', `/api/items/${planId}/members`, { itemId }, headers)
const unlink = (planId, itemId, headers) => gated('DELETE', `/api/items/${planId}/members/${itemId}`, undefined, headers)

const board = () => appModule.snapshot({ scope: 'enabled', stepOutputs: false })
const progressOf = (planId, snap = board()) => snap.planProgress.find((p) => p.id === planId) ?? { total: 0 }
const listOf = (planId, snap = board()) => snap.items.find((it) => it.id === planId).spawned
const rowsOf = (table, where = '1') => db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY rowid`).all()
const eventsOf = (id) => rowsOf('event', `item_id = '${id}'`)

test('metric 1: a hand-filed item linked to a shell Plan is listed as linked and the total goes up by exactly 1', async () => {
  // MB-713 is linked first by hand, so the shell Plan has a total to raise.
  assert.equal((await link('MB-707', 'MB-713')).statusCode, 200)
  const before = progressOf('MB-707').total
  const res = await link('MB-707', 'MB-712')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true, member: { planId: 'MB-707', itemId: 'MB-712', state: 'linked' } })
  const snap = board()
  assert.equal(progressOf('MB-707', snap).total, before + 1)
  assert.deepEqual(
    listOf('MB-707', snap).map((c) => [c.id, c.memberState]),
    [
      ['MB-713', 'linked'],
      ['MB-712', 'linked'],
    ],
  )
  assert.deepEqual(snap.items.find((it) => it.id === 'MB-712').spawnedBy, { id: 'MB-707', title: 'MB-707 title' })
  // A repeat is answered ok and writes nothing.
  const rows = rowsOf('plan_member')
  const again = await link('MB-707', 'MB-712')
  assert.equal(again.statusCode, 200)
  assert.equal(again.json().alreadyMember, true)
  assert.deepEqual(rowsOf('plan_member'), rows)
})

test('metric 2 / guardrail 4: unlinking a linked item and a filed-only child each drop the total by 1; both stay listed as unlinked', async () => {
  const spawnRows = rowsOf('item_spawn')
  const shellBefore = progressOf('MB-707').total
  const res = await unlink('MB-707', 'MB-712')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true, member: { planId: 'MB-707', itemId: 'MB-712', state: 'unlinked' } })
  let snap = board()
  assert.equal(progressOf('MB-707', snap).total, shellBefore - 1)
  assert.deepEqual(listOf('MB-707', snap).find((c) => c.id === 'MB-712'), {
    id: 'MB-712',
    title: 'MB-712 title',
    closed: false,
    abandoned: false,
    memberState: 'unlinked',
  })

  // MB-982 has only an item_spawn row.
  const filedBefore = progressOf('MB-981').total
  assert.equal((await unlink('MB-981', 'MB-982')).statusCode, 200)
  snap = board()
  assert.equal(progressOf('MB-981', snap).total, filedBefore - 1)
  assert.equal(listOf('MB-981', snap).find((c) => c.id === 'MB-982').memberState, 'unlinked')
  assert.equal(snap.items.find((it) => it.id === 'MB-982').spawnedBy, null)
  assert.deepEqual(rowsOf('item_spawn'), spawnRows, 'item_spawn is never rewritten')

  // A second unlink is the same 200 and writes nothing more.
  const events = eventsOf('MB-981')
  const again = await unlink('MB-981', 'MB-982')
  assert.equal(again.statusCode, 200)
  assert.deepEqual(eventsOf('MB-981'), events)
  // An item that never belonged to the Plan.
  assert.equal((await unlink('MB-981', 'MB-714')).json().error, 'not_member')
})

test('metric 3: an item with both an item_spawn row and a plan_member row is listed and counted once', async () => {
  // MB-987 was filed by MB-981; add a linked plan_member row for the same pair.
  db.prepare("INSERT INTO plan_member (plan_id, item_id, state, created_by, updated_by) VALUES ('MB-981', 'MB-987', 'linked', 'test', 'test')").run()
  const snap = board()
  const listed = listOf('MB-981', snap).filter((c) => c.id === 'MB-987')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].memberState, 'filed', 'a filed child linked again stays filed, as the design shows it')
  // MB-982 was unlinked above, so MB-987 is MB-981's only counted member.
  assert.equal(progressOf('MB-981', snap).total, 1)
  assert.equal([...store.spawnParents().keys()].filter((id) => id === 'MB-981').length, 1)
  assert.deepEqual(store.spawnFields('MB-987').spawnedBy, { id: 'MB-981', title: 'MB-981 title' })
})

test('metric 4: the item page reads the parent Plan’s current criteria, so editing the Plan changes them', async () => {
  const read = async (id) => (await app.inject({ method: 'GET', url: `/api/items/${id}/parent-criteria`, headers: { cookie: owner.cookie } })).json()
  assert.deepEqual(await read('MB-987'), {
    parentCriteria: {
      id: 'MB-981',
      title: 'MB-981 title',
      metric: '1. Every Plan page shows its true members.',
      guardrails: '- No migration rewrites stored fields.',
    },
  })
  db.prepare("UPDATE work_item SET metric = '1. Edited Plan metric.' WHERE id = 'MB-981'").run()
  assert.equal((await read('MB-987')).parentCriteria.metric, '1. Edited Plan metric.')
  // An unlinked item has no Plan, so no criteria.
  assert.deepEqual(await read('MB-982'), { parentCriteria: null })
  // The board never carries them.
  assert.equal('parentCriteria' in board().items.find((it) => it.id === 'MB-987'), false)
})

test('guardrail 1: unlinking leaves the item’s row, events, updated_at, closed and abandoned unchanged; the one event is on the Plan', async () => {
  assert.equal((await link('MB-707', 'MB-714')).statusCode, 200)
  const row = rowsOf('work_item', "id = 'MB-714'")
  const events = eventsOf('MB-714')
  const planEvents = eventsOf('MB-707').length
  assert.equal((await unlink('MB-707', 'MB-714')).statusCode, 200)
  assert.deepEqual(rowsOf('work_item', "id = 'MB-714'"), row, 'cursor, updated_at and abandoned_at included')
  assert.deepEqual(eventsOf('MB-714'), events)
  const view = store.itemViewById('MB-714')
  assert.equal(view.abandoned_at, null)
  assert.equal(view.cursor, endIndex('change'), 'still where it was, closed by its own steps only')
  const added = eventsOf('MB-707').slice(planEvents)
  assert.equal(added.length, 1)
  assert.match(added[0].text, /unlinked MB-714/)
})

test('guardrail 2: filedText from the stored draft is unchanged by a link and an unlink', async () => {
  const frozen = () => {
    const doc = JSON.parse(db.prepare("SELECT doc_json FROM plan_draft WHERE item_id = 'MB-981' ORDER BY version DESC").get().doc_json)
    return doc.items.map((d) => filedText(d, doc.shared_guardrails, 'MB-981'))
  }
  const drafts = rowsOf('plan_draft')
  const before = frozen()
  assert.equal((await link('MB-981', 'MB-713')).json().error, 'has_parent', 'MB-713 is under MB-707')
  assert.equal((await unlink('MB-707', 'MB-713')).statusCode, 200)
  assert.equal((await link('MB-981', 'MB-713')).statusCode, 200)
  assert.equal((await unlink('MB-981', 'MB-713')).statusCode, 200)
  assert.deepEqual(frozen(), before)
  assert.match(before[0].guardrails, /- No migration rewrites stored item fields\./)
  assert.deepEqual(rowsOf('plan_draft'), drafts)
})

test('guardrail 3: a token-only and a cross-site request are refused by both routes, with no row or event written', async () => {
  const members = rowsOf('plan_member')
  const events = rowsOf('event')
  const byToken = (method, url, payload) => app.inject({ method, url, payload, headers: { ...ownerToken.headers, 'x-human-key': owner.pin } })
  for (const res of [await byToken('POST', '/api/items/MB-707/members', { itemId: 'MB-712' }), await byToken('DELETE', '/api/items/MB-707/members/MB-713')]) {
    // HZ-1051: a token is 403 human_session_required.
    assert.equal(res.statusCode, 403)
    assert.equal(res.json().error, 'human_session_required')
  }
  const crossSite = { origin: 'https://evil.example' }
  for (const res of [await link('MB-707', 'MB-712', crossSite), await unlink('MB-707', 'MB-713', crossSite)]) {
    assert.equal(res.statusCode, 403)
    assert.equal(res.json().error, 'cross_site_refused')
  }
  assert.deepEqual(rowsOf('plan_member'), members)
  assert.deepEqual(rowsOf('event'), events)
})

test('guardrail 3: a link is refused for a parented item (a Plan or a Task parent), a Plan, the Plan itself and a non-Plan', async () => {
  assert.deepEqual((await link('MB-707', 'MB-987')).json(), { error: 'has_parent', parentId: 'MB-981' })
  assert.deepEqual((await link('MB-707', 'MB-991')).json(), { error: 'has_parent', parentId: 'MB-990' })
  assert.equal((await link('MB-707', 'MB-707')).json().error, 'self_link')
  assert.equal((await link('MB-707', 'MB-981')).json().error, 'member_is_plan')
  assert.equal((await link('MB-712', 'MB-713')).json().error, 'not_a_plan')
  assert.equal((await link('MB-707', 'MB-9999')).statusCode, 404)
})

test('guardrail 3: a member never links an item they cannot see, and gets no criteria or spawnedBy for a hidden Plan', async () => {
  const alice = loginFixtureUser(auth, config, { email: 'alice@example.com', name: 'Alice', role: 'member' })
  db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(A, alice.user.id)
  const asAlice = (method, url, payload) => app.inject({ method, url, payload, headers: { cookie: alice.cookie, 'x-human-key': alice.pin } })

  // MB-60 is in Bravo: refused like an unknown id, and never listed.
  const res = await asAlice('POST', '/api/items/MB-707/members', { itemId: 'MB-60' })
  assert.equal(res.statusCode, 404)
  assert.deepEqual(res.json(), { error: 'not_found' })
  assert.equal(rowsOf('plan_member', "item_id = 'MB-60'").length, 0)
  const view = appModule.snapshot({ scope: 'enabled', stepOutputs: false, viewer: { projectIds: new Set([A]) }, userId: alice.user.id })
  assert.equal(listOf('MB-707', view).some((c) => c.id === 'MB-60'), false)

  // MB-30 (Alpha) was filed by MB-950 (Bravo).
  assert.equal(view.items.find((it) => it.id === 'MB-30').spawnedBy, null)
  const criteria = await asAlice('GET', '/api/items/MB-30/parent-criteria')
  assert.equal(criteria.statusCode, 200)
  assert.deepEqual(criteria.json(), { parentCriteria: null })
  assert.doesNotMatch(criteria.body, /Bravo secret/)
  // The owner sees them.
  const ownerRead = await app.inject({ method: 'GET', url: '/api/items/MB-30/parent-criteria', headers: { cookie: owner.cookie } })
  assert.equal(ownerRead.json().parentCriteria.id, 'MB-950')
})

test('metric 5: a Plan with only item_spawn rows reads exactly as before plan_member', () => {
  buildSpawnOnlyFixture(db)
  const expected = JSON.parse(readFileSync(new URL('./fixtures/plan-progress-spawn-only.json', import.meta.url), 'utf8'))
  const actual = captureSpawnOnly({ store, snapshot: appModule.snapshot })
  assert.ok(store.itemViewById('SPA-4').startHold, 'SPA-4 is held at Implement')
  // memberState is new and additive: every spawn-only child reads `filed`
  // (`held` is a draft held back at filing, which has no item yet).
  for (const fields of Object.values(actual.spawnFields)) {
    for (const child of fields.spawned) {
      assert.equal(child.memberState, 'filed', child.id)
      delete child.memberState
    }
  }
  assert.deepEqual(actual, expected)
})
