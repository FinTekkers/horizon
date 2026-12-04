// HZ-988 metric 5: the revisions API beside /api/items/:id/plan-draft lists a
// Plan's revisions newest first and records one. Neither call writes
// work_item, item_spawn or plan_draft — row counts and contents stay put, and
// plan_draft's versions are untouched by any number of revisions. A POST with
// no gate PIN is refused and records nothing.
//
// Driven through the real Fastify app. Its own file because config.js reads
// the environment at import time.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-revision-api-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) {
  delete process.env[key]
}

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')

store.purgeDemoItems()
const app = buildApp({ logger: false })
await app.ready()
after(() => app.close())

// This spec's own PIN, never one an earlier file set.
const PIN = 'r3vision-PIN-hz988-qm'
const owner = loginFixtureUser(auth, config, { email: 'owner@example.com', name: 'Plan Owner' })
{
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(PIN, salt, 32)
  db.prepare('UPDATE user SET gate_pin_hash = ? WHERE id = ?').run(`${salt.toString('hex')}:${hash.toString('hex')}`, owner.user.id)
}

const projectId = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Roadmap', 1)").run().lastInsertRowid)
db.prepare("INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, 'FinTekkers/horizon', 'HZ')").run(projectId)

const PLAN = 'HZ-951'
db.prepare(
  `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id, repo)
   VALUES (?, 'Plan revisions fixture', 'High', 'Answer what we decided.', '1. A metric.', '- A guardrail.', 0, 'plan', ?, 'FinTekkers/horizon')`,
).run(PLAN, projectId)
db.prepare(
  "INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')",
).run(PLAN, JSON.stringify({ items: [{ title: 'First draft' }, { title: 'Second draft' }] }))
db.prepare(
  "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, status, created_by) VALUES (?, 'plan-file', 1, 'change', '{}', 'filing', 'test')",
).run(PLAN)

// Every row of the three tables a revision must never write, as text.
const guarded = () =>
  JSON.stringify({
    workItem: db.prepare('SELECT * FROM work_item ORDER BY id').all(),
    spawns: db.prepare('SELECT * FROM item_spawn ORDER BY id').all(),
    drafts: db.prepare('SELECT * FROM plan_draft ORDER BY id').all(),
  })
const draftShape = () => ({
  columns: db.prepare('PRAGMA table_info(plan_draft)').all().map((c) => c.name),
  maxVersion: db.prepare('SELECT MAX(version) AS v FROM plan_draft WHERE item_id = ?').get(PLAN).v,
})
const revisionCount = () => db.prepare('SELECT COUNT(*) AS n FROM plan_revision WHERE item_id = ?').get(PLAN).n

const getRevisions = (id = PLAN) => app.inject({ method: 'GET', url: `/api/items/${id}/plan-revisions`, headers: { cookie: owner.cookie } })
const postRevision = (body, { pin = PIN, id = PLAN } = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/items/${id}/plan-revisions`,
    headers: { cookie: owner.cookie, ...(pin ? { 'x-human-key': pin } : {}) },
    ...(body === undefined ? {} : { payload: body }),
  })

test('a POST with no gate PIN is refused with 401 and records nothing', async () => {
  const before = revisionCount()
  const res = await postRevision({}, { pin: null })
  assert.equal(res.statusCode, 401)
  assert.equal(revisionCount(), before)
})

test('GET lists revisions newest first, POST records them, and neither writes work_item, item_spawn or plan_draft', async () => {
  const before = guarded()
  const shapeBefore = draftShape()

  const empty = await getRevisions()
  assert.equal(empty.statusCode, 200)
  assert.deepEqual(empty.json(), { revisions: [] })
  assert.equal(guarded(), before, 'the GET wrote a guarded table')

  // HZ-989: a recorded revision answers with its change set. This fixture's
  // draft is a titles-only stub, no valid plan_draft, so none is built and the
  // revision still stands with changeSet: null (plan-change-set-api.test.mjs
  // covers a built one). A POST that records nothing carries no changeSet.
  const first = await postRevision(undefined)
  assert.equal(first.statusCode, 200)
  assert.deepEqual(first.json(), { created: true, revision: 1, changeSet: null })
  assert.deepEqual((await postRevision({ metric: '1. A sharper metric.' })).json(), { created: true, revision: 2, changeSet: null })
  // A field the body leaves out is the Plan's current value, so revision 3
  // carries the sharper metric forward.
  const third = { metric: '1. A sharper metric.', guardrails: '- A second guardrail.' }
  assert.deepEqual((await postRevision(third)).json(), { created: true, revision: 3, changeSet: null })
  assert.deepEqual((await postRevision(third)).json(), { created: false, revision: 3 })
  assert.equal(guarded(), before, 'a POST wrote a guarded table')

  const res = await getRevisions()
  assert.equal(res.statusCode, 200)
  const { revisions } = res.json()
  assert.deepEqual(
    revisions.map((r) => r.revision),
    [3, 2, 1],
  )
  assert.deepEqual(revisions[2].changes, ['First draft', 'Second draft'])
  assert.deepEqual(revisions[2].diff, {})
  assert.deepEqual(revisions[1].diff, { metric: { old: '1. A metric.', new: '1. A sharper metric.' } })
  assert.deepEqual(revisions[0].diff, { guardrails: { old: '- A guardrail.', new: '- A second guardrail.' } })
  assert.equal(revisions[0].createdBy, 'Plan Owner')
  assert.ok(revisions[0].createdAt)
  assert.equal(guarded(), before, 'the GET wrote a guarded table')
  assert.deepEqual(draftShape(), shapeBefore, 'plan_draft gained a column or a version')
})

test('a field over its limit is a 400; a task is 422 not_a_plan; an unknown id is 404', async () => {
  assert.equal((await postRevision({ metric: 'x'.repeat(2001) })).statusCode, 400)
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id) VALUES ('HZ-952', 'A change', 'High', 0, ?)").run(projectId)
  const get = await getRevisions('HZ-952')
  assert.deepEqual([get.statusCode, get.json()], [422, { error: 'not_a_plan' }])
  const post = await postRevision({}, { id: 'HZ-952' })
  assert.deepEqual([post.statusCode, post.json()], [422, { error: 'not_a_plan' }])
  assert.equal((await getRevisions('HZ-404')).statusCode, 404)
})
