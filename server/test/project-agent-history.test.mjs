// HZ-1061: Horizon keeps each project's Agent-screen thread
// (project_agent_turn, per project and channel). A turn sent from one owner
// session reads back, same text and order, from another; the history each
// send carries to farmd is exactly what the history route returns; reads are
// scoped to the project and its owner; the newest 200 turns are returned and
// every row is kept; the table is append-only; no message text is logged; and
// storing a turn touches no Plan, change set or item.
//
// farmd is a stub HTTP server on loopback that records every call; each
// turn's state there is set by the test.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

// ---- the stub farmd ----
const posts = [] // the bodies farmd received on POST …/messages
const farmTurns = new Map() // turnId -> { projectId, status, reply, error }
let refuseNext = null // a status the next POST answers with
const farmd = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', () => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const post = /^\/agent\/projects\/(\d+)\/messages$/.exec(req.url)
    if (req.method === 'POST' && post) {
      if (refuseNext) {
        const status = refuseNext
        refuseNext = null
        return send(status, { error: 'agent_unavailable' })
      }
      posts.push(JSON.parse(raw))
      const turnId = `t_hist${String(farmTurns.size + 1).padStart(4, '0')}`
      farmTurns.set(turnId, { projectId: Number(post[1]), status: 'pending', reply: null, error: null })
      return send(202, { turnId, projectId: Number(post[1]), status: 'pending' })
    }
    const get = /^\/agent\/projects\/(\d+)\/messages\/(t_[a-z0-9]+)$/.exec(req.url)
    const turn = get && farmTurns.get(get[2])
    if (req.method === 'GET' && turn && turn.projectId === Number(get[1])) {
      return send(200, { turnId: get[2], projectId: turn.projectId, status: turn.status, reply: turn.reply, notes: turn.notes ?? [], changeSetId: null, error: turn.error })
    }
    return send(404, { error: 'turn_not_found' })
  })
})
farmd.listen(0, '127.0.0.1')
await once(farmd, 'listening')

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-history-')), 'test.db')
process.env.FARM_URL = `http://127.0.0.1:${farmd.address().port}`
process.env.FARM_SHARED_SECRET = 'agent-history-farm-secret'
for (const key of ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_HOME', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const projectAgent = await import('../src/projectAgent.js')
const { buildApp } = await import('../src/app.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
const logLines = []
const app = buildApp({ logger: { level: 'trace', stream: { write: (line) => logLines.push(line) } } })
await app.ready()
after(async () => {
  await app.close()
  farmd.close()
})

const project = (name) => Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, 1)').run(name).lastInsertRowid)
const A = project('History Alpha')
const B = project('History Bravo')
const C = project('History Charlie')
const D = project('History Delta')
const E = project('History Echo')

const owner = loginFixtureUser(auth, config, { email: 'history-owner@example.com', name: 'History Owner' })
// A second browser session of the same owner (another device or tab).
const ownerTwo = { cookie: `${config.SESSION_COOKIE_NAME}=${auth.createSession(owner.user.id)}` }
const member = loginFixtureUser(auth, config, { email: 'history-member@example.com', name: 'History Member', role: 'member' })
db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(A, member.user.id)

const send = (who, projectId, text) =>
  app.inject({ method: 'POST', url: `/api/project-agents/${projectId}/messages`, headers: { cookie: who.cookie, 'x-horizon-csrf': '1' }, payload: { text } })
const readTurn = (who, projectId, turnId) => app.inject({ method: 'GET', url: `/api/project-agents/${projectId}/messages/${turnId}`, headers: { cookie: who.cookie } })
const history = (who, projectId, query = '') => app.inject({ method: 'GET', url: `/api/project-agents/${projectId}/history${query}`, headers: { cookie: who.cookie } })
const settle = (turnId, fields) => Object.assign(farmTurns.get(turnId), fields)
const rowsOf = (projectId) => db.prepare('SELECT turn_id, kind FROM project_agent_turn WHERE project_id = ? ORDER BY id').all(projectId)
const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n

// ---- metric 1: one owner session's turns read back from another ----

test('metric 1: two turns sent from one owner session read back from a second session, same texts, replies and order', async () => {
  const sent = []
  for (const text of ['First question for alpha', 'Second question for alpha']) {
    const res = await send(owner, A, text)
    assert.equal(res.statusCode, 202, res.body)
    sent.push(res.json().turnId)
  }
  settle(sent[0], { status: 'done', reply: 'First answer' })
  settle(sent[1], { status: 'done', reply: 'Second answer' })

  const res = await history(ownerTwo, A)
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.deepEqual([body.projectId, body.channel, body.limit], [A, 'web', 200])
  assert.deepEqual(
    body.turns.map((t) => [t.turnId, t.text, t.status, t.reply]),
    [
      [sent[0], 'First question for alpha', 'done', 'First answer'],
      [sent[1], 'Second question for alpha', 'done', 'Second answer'],
    ],
  )
})

test('metric 1: a turn polled twice, then read, has exactly one reply', async () => {
  const { turnId } = (await send(owner, A, 'Polled question')).json()
  settle(turnId, { status: 'done', reply: 'Polled answer' })
  for (let i = 0; i < 2; i += 1) assert.equal((await readTurn(owner, A, turnId)).json().reply, 'Polled answer')
  const turns = (await history(ownerTwo, A)).json().turns
  assert.equal(turns.filter((t) => t.turnId === turnId).length, 1)
  assert.deepEqual(rowsOf(A).filter((r) => r.turn_id === turnId).map((r) => r.kind), ['owner', 'reply'])
})

// ---- metric 3: the history farmd gets is the route's history ----

test('metric 3: the history a send carries equals the route’s turns — done, failed and pending, same count and order', async () => {
  const ids = []
  for (const text of ['Done turn', 'Failed turn', 'Pending turn']) ids.push((await send(owner, B, text)).json().turnId)
  settle(ids[0], { status: 'done', reply: 'Done reply' })
  settle(ids[1], { status: 'failed', error: 'the agent hit an error; nothing was changed' })

  const route = (await history(owner, B)).json().turns
  assert.deepEqual(route.map((t) => [t.turnId, t.status]), [[ids[0], 'done'], [ids[1], 'failed'], [ids[2], 'pending']])
  assert.equal(route[1].error, 'the agent hit an error; nothing was changed')

  posts.length = 0
  assert.equal((await send(owner, B, 'Next turn')).statusCode, 202)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0], { text: 'Next turn', history: route })
})

test('a send farmd refuses stores no owner row', async () => {
  const before = rowsOf(B).length
  refuseNext = 503
  const res = await send(owner, B, 'Refused turn')
  assert.equal(res.statusCode, 503)
  assert.equal(rowsOf(B).length, before)
})

// ---- metric 4: scoped to one project and its owner ----

test('metric 4: reading project B returns none of project A’s turns', async () => {
  const aIds = rowsOf(A).map((r) => r.turn_id)
  assert.ok(aIds.length > 0)
  const turns = (await history(owner, B)).json().turns
  assert.ok(turns.length > 0)
  for (const t of turns) assert.ok(!aIds.includes(t.turnId), t.turnId)
  assert.deepEqual((await history(owner, D)).json().turns, [])
})

test('metric 4: a signed-in non-owner gets 403 owner_required', async () => {
  const res = await history(member, A)
  assert.deepEqual([res.statusCode, res.json()], [403, { error: 'owner_required' }])
})

test('guardrail 1: a project-A turn read under project B records no outcome', async () => {
  const { turnId } = (await send(owner, A, 'Alpha only')).json()
  settle(turnId, { status: 'done', reply: 'Alpha only reply' })
  assert.equal((await readTurn(owner, B, turnId)).statusCode, 404)
  projectAgent.recordOutcome(B, 'web', turnId, { status: 'done', reply: 'leaked' })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_agent_turn WHERE turn_id = ? AND project_id = ?').get(turnId, B).n, 0)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_agent_turn WHERE turn_id = ? AND kind <> 'owner'").get(turnId).n, 0)
})

// ---- metric 5: the newest 200 of 201 turns ----

test('metric 5: after 201 turns (402 rows), the newest 200 turns are returned oldest first and every row is kept', async () => {
  const insert = db.prepare('INSERT INTO project_agent_turn (project_id, channel, turn_id, kind, text) VALUES (?, ?, ?, ?, ?)')
  db.transaction(() => {
    for (let n = 1; n <= 201; n += 1) {
      const turnId = `t_many${String(n).padStart(4, '0')}`
      insert.run(C, 'web', turnId, 'owner', `question ${n}`)
      insert.run(C, 'web', turnId, 'reply', `answer ${n}`)
    }
  })()
  const turns = (await history(owner, C)).json().turns
  assert.equal(turns.length, 200)
  assert.equal(turns[0].text, 'question 2')
  assert.equal(turns[199].text, 'question 201')
  assert.ok(!turns.some((t) => t.text === 'question 1'))
  assert.ok(turns.every((t) => t.status === 'done'))
  assert.equal(rowsOf(C).length, 402)
})

// ---- guardrails 2-4 ----

test('guardrail 2: no message or reply text in the server log across a send and a read', async () => {
  logLines.length = 0
  const { turnId } = (await send(owner, E, 'Secret owner text 7f3a')).json()
  settle(turnId, { status: 'done', reply: 'Secret reply text 9c1b' })
  await history(owner, E)
  await readTurn(owner, E, turnId)
  const logged = logLines.join('\n')
  assert.ok(logLines.length > 0)
  assert.ok(!logged.includes('Secret owner text'), 'owner text logged')
  assert.ok(!logged.includes('Secret reply text'), 'reply text logged')
})

test('guardrail 3: a send and a read change no work_item, plan_revision or plan_change_set row', async () => {
  const tables = ['work_item', 'plan_revision', 'plan_change_set']
  const before = tables.map(count)
  const { turnId } = (await send(owner, E, 'Make a Plan please')).json()
  settle(turnId, { status: 'done', reply: 'Here is a Plan' })
  await history(owner, E)
  assert.deepEqual(tables.map(count), before)
})

test('guardrail 4: UPDATE, and DELETE outside a purge, raise project_agent_turn is append-only', () => {
  const row = db.prepare('SELECT id FROM project_agent_turn WHERE project_id = ? LIMIT 1').get(A)
  assert.throws(() => db.prepare("UPDATE project_agent_turn SET text = 'x' WHERE id = ?").run(row.id), /project_agent_turn is append-only/)
  assert.throws(() => db.prepare('DELETE FROM project_agent_turn WHERE id = ?').run(row.id), /project_agent_turn is append-only/)
})
