// HZ-992: the project agent's server half, through the real app. Its reads
// are scoped by the URL's project (another project's item is the same 404 as
// a missing one), its one write stores exactly one change set through the
// real HZ-989 builder and changes no work_item, item_spawn or plan_draft row,
// a draft for another project is stored held for it, and the owner's
// conversation routes relay to farmd for the owner's browser session only.
//
// farmd is a stub HTTP server on loopback that records every call.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureToken, loginFixtureUser } from './helpers/session.mjs'

// ---- the stub farmd ----
const farmCalls = []
const turns = new Map() // turnId -> { projectId, reply }
const unreachable = new Set() // project ids whose reset the stub farmd drops, as a farmd that is down
const farmd = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', () => {
    farmCalls.push({ method: req.method, url: req.url, secret: req.headers['x-farm-secret'], body: raw ? JSON.parse(raw) : null })
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const post = /^\/agent\/projects\/(\d+)\/messages$/.exec(req.url)
    if (req.method === 'POST' && post) {
      const turnId = `t_stub${String(turns.size + 1).padStart(4, '0')}`
      turns.set(turnId, { projectId: Number(post[1]), reply: `reply from project ${post[1]}` })
      return send(202, { turnId, projectId: Number(post[1]), status: 'pending' })
    }
    const reset = /^\/agent\/projects\/(\d+)\/conversations$/.exec(req.url)
    if (req.method === 'POST' && reset) {
      if (unreachable.has(Number(reset[1]))) return req.socket.destroy()
      return send(200, { projectId: Number(reset[1]), resetAt: 1766052000.12 })
    }
    const get = /^\/agent\/projects\/(\d+)\/messages\/(t_[a-z0-9]+)$/.exec(req.url)
    const turn = get && turns.get(get[2])
    if (req.method === 'GET' && turn && turn.projectId === Number(get[1])) {
      return send(200, turn.body ?? { turnId: get[2], projectId: turn.projectId, status: 'done', reply: turn.reply, notes: [], changeSetId: null, error: null })
    }
    return send(404, { error: 'turn_not_found' })
  })
})
farmd.listen(0, '127.0.0.1')
await once(farmd, 'listening')

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-project-agent-')), 'test.db')
process.env.FARM_URL = `http://127.0.0.1:${farmd.address().port}`
process.env.FARM_SHARED_SECRET = 'project-agent-farm-secret'
for (const key of ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_HOME', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
const app = buildApp({ logger: false })
await app.ready()
after(async () => {
  await app.close()
  farmd.close()
})

// ---- two projects: A holds a Plan with one draft for A and one for B ----
const FARM = { 'x-farm-secret': 'project-agent-farm-secret' }
const REPO_A = 'agent-org/alpha'
const REPO_B = 'agent-org/bravo'
const project = (name, repo, prefix) => {
  const id = Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, 1)').run(name).lastInsertRowid)
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(id, repo, prefix)
  return id
}
const A = project('Agent Alpha', REPO_A, 'AGA')
const B = project('Agent Bravo', REPO_B, 'AGB')
const DISABLED = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Agent Off', 0)").run().lastInsertRowid)
const insertItem = db.prepare(
  `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id)
   VALUES (?, ?, 'High', ?, '1. A metric.', '- A guardrail.', 0, ?, ?)`,
)
insertItem.run('AGA-1', 'Alpha plan', 'Alpha outcome.', 'plan', A)
insertItem.run('AGB-1', 'Bravo secret plan', 'Bravo secret outcome.', 'plan', B)
insertItem.run('AGB-2', 'Bravo item', 'Bravo item outcome.', 'change', B)
const THREE = (t) => [`${t} one.`, `${t} two.`, `${t} three.`]
const draft = (id, repo, title) => ({ id, repo, title, outcome: `${title} ships.`, metric: THREE(title), guardrails: THREE(title), depends_on: [], must_also_cover: [] })
const insertDraft = db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')")
insertDraft.run('AGA-1', JSON.stringify({ items: [draft('#1', REPO_A, 'Alpha list'), draft('#2', REPO_B, 'Bravo hook')], shared_guardrails: [], open_questions: [] }))
insertDraft.run('AGB-1', JSON.stringify({ items: [draft('#1', REPO_B, 'Bravo secret draft')], shared_guardrails: [], open_questions: [] }))

const owner = loginFixtureUser(auth, config, { email: 'agent-owner@example.com', name: 'Agent Owner' })
const member = loginFixtureUser(auth, config, { email: 'agent-member@example.com', name: 'Agent Member', role: 'member' })
db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(A, member.user.id)
const ownerToken = loginFixtureToken(auth, owner.user, 'agent owner cli')

const rowsOf = (table) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
const guarded = () => Object.fromEntries(['work_item', 'item_spawn', 'plan_draft'].map((t) => [t, rowsOf(t)]))
const setsFor = (planId) => db.prepare('SELECT * FROM plan_change_set WHERE item_id = ?').all(planId)
const propose = (projectId, body, headers = FARM) =>
  app.inject({ method: 'POST', url: `/api/farm/projects/${projectId}/change-sets`, headers, payload: { source: { kind: 'project-agent', turnId: 't_test01' }, ...body } })

// ---- metric 1: A's read of B's Plan is refused, with no B data ----

test("metric 1: A's plan route answers B's Plan exactly as a missing item, and reads A's own", async () => {
  const foreign = await app.inject({ method: 'GET', url: `/api/farm/projects/${A}/items/AGB-1/plan`, headers: FARM })
  const missing = await app.inject({ method: 'GET', url: `/api/farm/projects/${A}/items/AGA-999/plan`, headers: FARM })
  assert.deepEqual([foreign.statusCode, foreign.json()], [404, { error: 'not_found' }])
  assert.deepEqual([missing.statusCode, missing.body], [foreign.statusCode, foreign.body])
  assert.ok(!foreign.body.includes('Bravo'))

  const own = await app.inject({ method: 'GET', url: `/api/farm/projects/${A}/items/AGA-1/plan`, headers: FARM })
  assert.equal(own.statusCode, 200)
  assert.equal(own.json().plan.outcome, 'Alpha outcome.')
  assert.deepEqual(own.json().draft.doc.items.map((d) => d.id), ['#1', '#2'])

  const noSecret = await app.inject({ method: 'GET', url: `/api/farm/projects/${A}/items/AGA-1/plan` })
  assert.equal(noSecret.statusCode, 401)
})

// ---- metrics 2 and 3: one stored set, held piece for B, nothing else written ----

test('metrics 2 + 3: a proposal stores exactly one set awaiting a PIN, holds B’s draft for B, and changes no item, spawn or draft row', async () => {
  const before = guarded()
  const res = await propose(A, { plan: 'AGA-1' })
  assert.equal(res.statusCode, 201, res.body)
  const body = res.json()
  assert.equal(body.created, true)
  assert.deepEqual(body.held, [{ draft: '#2', repo: REPO_B, project: B }])

  const sets = setsFor('AGA-1')
  assert.equal(sets.length, 1)
  assert.equal(sets[0].id, body.changeSetId)
  assert.match(sets[0].created_by, /^project-agent project \d+ turn t_test01$/)
  const content = JSON.parse(sets[0].content_json)
  assert.deepEqual(content.actions.map((a) => [a.type, a.draft]), [['new_item', '#1']])
  assert.deepEqual(content.held, [{ draft: '#2', repo: REPO_B, project: B }])
  // Awaiting the owner's PIN: no approval, no apply step.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM change_set_approval').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM change_set_apply_step').get().n, 0)
  assert.deepEqual(guarded(), before)

  // B's agent sees the held piece; A has none held for it.
  const heldB = await app.inject({ method: 'GET', url: `/api/farm/projects/${B}/held-pieces`, headers: FARM })
  assert.deepEqual(heldB.json().pieces, [{ changeSetId: body.changeSetId, planId: 'AGA-1', revision: body.revision, fromProjectId: A, draft: '#2', repo: REPO_B }])
  const heldA = await app.inject({ method: 'GET', url: `/api/farm/projects/${A}/held-pieces`, headers: FARM })
  assert.deepEqual(heldA.json().pieces, [])
})

test('metric 2: a replayed proposal stores no second set', async () => {
  const first = setsFor('AGA-1')
  const res = await propose(A, { plan: 'AGA-1' })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().created, false)
  assert.equal(res.json().changeSetId, first[0].id)
  assert.equal(setsFor('AGA-1').length, 1)
})

test("guardrail 3: A cannot propose into B's Plan, and a disabled project proposes nothing", async () => {
  const before = guarded()
  const foreign = await propose(A, { plan: 'AGB-1' })
  assert.deepEqual([foreign.statusCode, foreign.json()], [404, { error: 'not_found' }])
  const off = await propose(DISABLED, { plan: 'AGA-1' })
  assert.deepEqual([off.statusCode, off.json()], [409, { error: 'project_disabled' }])
  assert.equal((await propose(A, { plan: 'AGA-1' }, {})).statusCode, 401)
  assert.equal(setsFor('AGB-1').length, 0)
  assert.deepEqual(guarded(), before)
})

// ---- metric 5: the owner's conversation, relayed to farmd ----

const talk = (who, projectId, { text = 'What is left?', headers = { 'x-horizon-csrf': '1' } } = {}) =>
  app.inject({ method: 'POST', url: `/api/project-agents/${projectId}/messages`, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers }, payload: { text } })
const read = (who, projectId, turnId, headers = {}) =>
  app.inject({ method: 'GET', url: `/api/project-agents/${projectId}/messages/${turnId}`, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers } })

test("metric 5: the owner's message reaches A's agent through farmd and A's reply comes back", async () => {
  farmCalls.length = 0
  const posted = await talk(owner, A)
  assert.equal(posted.statusCode, 202, posted.body)
  const { turnId } = posted.json()
  assert.deepEqual(farmCalls.map((c) => [c.method, c.url, c.secret, c.body]), [
    ['POST', `/agent/projects/${A}/messages`, 'project-agent-farm-secret', { text: 'What is left?', history: [] }],
  ])
  const done = await read(owner, A, turnId)
  assert.equal(done.statusCode, 200)
  assert.equal(done.json().status, 'done')
  assert.equal(done.json().reply, `reply from project ${A}`)
})

test('metric 5: a non-owner member gets 403 owner_required, a token gets 403, no login gets 401 — and farmd hears nothing', async () => {
  const posted = await talk(owner, A)
  const { turnId } = posted.json()
  farmCalls.length = 0
  for (const res of [await talk(member, A), await read(member, A, turnId)]) {
    assert.deepEqual([res.statusCode, res.json()], [403, { error: 'owner_required' }])
  }
  for (const res of [await talk(null, A, { headers: ownerToken.headers }), await read(null, A, turnId, ownerToken.headers)]) {
    assert.equal(res.statusCode, 403)
  }
  for (const res of [await talk(null, A), await read(null, A, turnId)]) assert.equal(res.statusCode, 401)
  const crossSite = await talk(owner, A, { headers: {} })
  assert.deepEqual([crossSite.statusCode, crossSite.json()], [403, { error: 'cross_site_refused' }])
  assert.deepEqual(farmCalls, [])
})

test("guardrail 3: A's turn read under B's URL is 404 turn_not_found with no reply text", async () => {
  const { turnId } = (await talk(owner, A)).json()
  const res = await read(owner, B, turnId)
  assert.deepEqual([res.statusCode, res.json()], [404, { error: 'turn_not_found' }])
})

test('a disabled or unknown project is refused before farmd is called', async () => {
  farmCalls.length = 0
  assert.deepEqual((await talk(owner, DISABLED)).json(), { error: 'project_disabled' })
  assert.equal((await talk(owner, 999_999)).statusCode, 404)
  assert.deepEqual(farmCalls, [])
})

test('an empty or malformed message is refused exactly 400 invalid_body before farmd is called', async () => {
  farmCalls.length = 0
  const post = (payload) =>
    app.inject({ method: 'POST', url: `/api/project-agents/${A}/messages`, headers: { cookie: owner.cookie, 'x-horizon-csrf': '1' }, payload })
  for (const payload of [{ text: '' }, { text: '   ' }, { text: 7 }, {}, { text: 'hi', extra: 1 }]) {
    const res = await post(payload)
    assert.equal(res.statusCode, 400, JSON.stringify(payload))
    assert.deepEqual(res.json(), { error: 'invalid_body' }, JSON.stringify(payload))
    assert.doesNotMatch(res.body, /must|NOT|body\//)
  }
  assert.deepEqual(farmCalls, [])
})

// ---- HZ-1059: the stated 20,000-character limit ----

test('HZ-1059 metric 1: a 20,000-char message reaches farmd whole; 20,001 is exactly 400 message_too_long and farmd hears nothing', async () => {
  const projectAgent = await import('../src/projectAgent.js')
  assert.equal(projectAgent.MESSAGE_TEXT_MAX, 20000)
  farmCalls.length = 0
  const atLimit = 'x'.repeat(19999) + 'y'
  const ok = await talk(owner, A, { text: atLimit })
  assert.equal(ok.statusCode, 202, ok.body)
  assert.equal(farmCalls.length, 1)
  assert.equal(farmCalls[0].body.text.length, 20000)
  assert.equal(farmCalls[0].body.text, atLimit)

  farmCalls.length = 0
  const over = await talk(owner, A, { text: 'x'.repeat(20001) })
  assert.equal(over.statusCode, 400)
  assert.deepEqual(over.json(), { error: 'message_too_long', limit: 20000 })
  assert.doesNotMatch(over.body, /must NOT have more than/)
  assert.deepEqual(farmCalls, [])
})

test('HZ-1059 guardrail 3: an over-long message from a non-owner or another site is 403, not 400, and farmd hears nothing', async () => {
  farmCalls.length = 0
  const text = 'x'.repeat(20001)
  const notOwner = await talk(member, A, { text })
  assert.deepEqual([notOwner.statusCode, notOwner.json()], [403, { error: 'owner_required' }])
  const crossSite = await talk(owner, A, { text, headers: {} })
  assert.deepEqual([crossSite.statusCode, crossSite.json()], [403, { error: 'cross_site_refused' }])
  assert.deepEqual(farmCalls, [])
})

test('HZ-1059 guardrail 1: OpenAPI states the route limit as MESSAGE_TEXT_MAX', async () => {
  const { MESSAGE_TEXT_MAX } = await import('../src/projectAgent.js')
  const doc = (await app.inject({ method: 'GET', url: '/api/openapi.json' })).json()
  const body = doc.paths['/api/project-agents/{id}/messages'].post.requestBody.content['application/json'].schema
  assert.equal(body.properties.text.maxLength, MESSAGE_TEXT_MAX)
  assert.equal(body.properties.text.maxLength, 20000)
})

// HZ-1053: farmd runs the agent with or without WhatsApp, so a running farm
// answers 202 and the server relays it. The no-503 rule itself is farmd's
// (farm/tests/test_project_agent.py::test_hz1053_whatsapp_off_post_is_202_not_503).
test('HZ-1053: a turn is relayed 2xx, never 503 agent_unavailable', async () => {
  for (const projectId of [A, B]) {
    farmCalls.length = 0
    const posted = await talk(owner, projectId)
    assert.ok(posted.statusCode >= 200 && posted.statusCode < 300, posted.body)
    assert.notEqual(posted.json().error, 'agent_unavailable')
    assert.equal(posted.json().status, 'pending')
    assert.deepEqual(farmCalls.map((c) => [c.method, c.url]), [['POST', `/agent/projects/${projectId}/messages`]])
  }
})

test('HZ-1057: a failed turn relays its errorCode unchanged, and a turn stored before HZ-1057 relays with none', async () => {
  const failed = { turnId: 't_cause0001', projectId: A, status: 'failed', reply: null, notes: [], changeSetId: null, error: 'no reply within 600 s; nothing was changed', errorCode: 'no_reply' }
  const old = { turnId: 't_cause0002', projectId: A, status: 'failed', reply: null, notes: [], changeSetId: null, error: 'the agent hit an error; nothing was changed' }
  for (const body of [failed, old]) turns.set(body.turnId, { projectId: A, body })

  const relayed = await read(owner, A, failed.turnId)
  assert.deepEqual([relayed.statusCode, relayed.json()], [200, failed])
  const legacy = await read(owner, A, old.turnId)
  assert.deepEqual([legacy.statusCode, legacy.json()], [200, old])
})

test("HZ-1057: the stored thread keeps a failed turn's errorCode, so a reload still names its cause; one with no code reads as null", async () => {
  const ids = []
  for (const errorCode of ['no_reply', undefined]) {
    const { turnId } = (await talk(owner, A, { text: `cause ${errorCode}` })).json()
    const body = { turnId, projectId: A, status: 'failed', reply: null, notes: [], changeSetId: null, error: 'stored text', ...(errorCode ? { errorCode } : {}) }
    turns.set(turnId, { projectId: A, body })
    assert.equal((await read(owner, A, turnId)).statusCode, 200)
    ids.push(turnId)
  }
  const stored = (await app.inject({ method: 'GET', url: `/api/project-agents/${A}/history`, headers: { cookie: owner.cookie } })).json().turns
  const byId = Object.fromEntries(stored.map((t) => [t.turnId, t]))
  assert.deepEqual(
    ids.map((id) => [byId[id].status, byId[id].error, byId[id].errorCode]),
    [
      ['failed', 'stored text', 'no_reply'],
      ['failed', 'stored text', null],
    ],
  )
})

// ---- HZ-1060: New conversation, relayed to farmd ----

const startOver = (who, projectId, headers = { 'x-horizon-csrf': '1' }) =>
  app.inject({ method: 'POST', url: `/api/project-agents/${projectId}/conversations`, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers }, payload: {} })
// Plans are work_item rows; their revisions, drafts, spawns and change sets
// sit in their own tables. Whole rows, so contents and updated_at both count.
const planRows = () => Object.fromEntries(['work_item', 'plan_revision', 'plan_draft', 'plan_change_set', 'item_spawn'].map((t) => [t, rowsOf(t)]))

test("HZ-1060 metric 5: New conversation reaches A's farmd reset only, and leaves every Plan, change set and item row as it was", async () => {
  const before = planRows()
  assert.ok(JSON.parse(before.plan_change_set).length > 0, 'a change set exists to compare')
  farmCalls.length = 0

  const res = await startOver(owner, A)

  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), { projectId: A, resetAt: 1766052000.12 })
  assert.deepEqual(farmCalls.map((c) => [c.method, c.url, c.secret]), [['POST', `/agent/projects/${A}/conversations`, 'project-agent-farm-secret']])
  assert.ok(!farmCalls.some((c) => c.url.includes(`/projects/${B}/`)))
  assert.deepEqual(planRows(), before)
})

test('HZ-1060: New conversation is refused 403 to a non-owner, a token and a cross-site post, 404/409 for an unknown or disabled project — farmd hears nothing', async () => {
  farmCalls.length = 0
  const before = planRows()
  const refused = [
    [await startOver(member, A), 403, 'owner_required'],
    [await startOver(null, A, ownerToken.headers), 403, null],
    [await startOver(owner, A, {}), 403, 'cross_site_refused'],
    [await startOver(owner, 999_999), 404, 'project_not_found'],
    [await startOver(owner, DISABLED), 409, 'project_disabled'],
  ]
  for (const [res, status, error] of refused) {
    assert.equal(res.statusCode, status, res.body)
    if (error) assert.equal(res.json().error, error)
  }
  assert.equal((await startOver(null, A)).statusCode, 401)
  assert.deepEqual(farmCalls, [])
  assert.deepEqual(planRows(), before)
})

test('HZ-1060: a farmd that does not answer is 503 farm unavailable, and nothing changes', async () => {
  const down = project('Agent Down', 'agent-org/down', 'AGD')
  unreachable.add(down)
  const before = planRows()
  const res = await startOver(owner, down)
  assert.deepEqual([res.statusCode, res.json()], [503, { error: 'farm unavailable' }])
  assert.deepEqual(planRows(), before)
  assert.deepEqual(resetsOf(down), [])
})

const resetsOf = (projectId) => db.prepare('SELECT * FROM project_agent_reset WHERE project_id = ?').all(projectId)
const historyOf = (projectId) => app.inject({ method: 'GET', url: `/api/project-agents/${projectId}/history`, headers: { cookie: owner.cookie } })

test("HZ-1060 metric 1, 2 and guardrail 2: after New conversation in A, A's next turn carries no earlier turn, B's still carries B's; A's thread keeps its turns and shows the stored marker after them", async () => {
  for (const projectId of [A, B]) {
    const sent = await talk(owner, projectId)
    assert.equal(sent.statusCode, 202, sent.body)
  }
  const before = (await historyOf(A)).json().turns
  assert.ok(before.length > 0, 'A has earlier turns')
  const turnRows = rowsOf('project_agent_turn')

  assert.equal((await startOver(owner, A)).statusCode, 200)
  assert.equal(rowsOf('project_agent_turn'), turnRows, 'no thread message is edited or deleted')

  const thread = (await historyOf(A)).json()
  assert.deepEqual(thread.turns, before)
  assert.equal(thread.resets.at(-1).afterTurnId, before.at(-1).turnId)
  assert.deepEqual((await historyOf(B)).json().resets, [])

  farmCalls.length = 0
  await talk(owner, A)
  await talk(owner, B)
  const carried = Object.fromEntries(farmCalls.filter((c) => c.url.endsWith('/messages')).map((c) => [c.url.split('/')[3], c.body.history]))
  assert.deepEqual(carried[A], [])
  assert.ok(carried[B].length > 0, "B's history is untouched")
})
