// HZ-989: a change set is built when a revision is recorded through POST
// /api/items/:id/plan-revisions, against that named revision, and read back
// through GET /api/items/:id/plan-change-sets. The POST changes no table but
// plan_revision and plan_change_set. A build that fails leaves the revision
// standing: 200 with changeSet: null.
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

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-change-set-api-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) {
  delete process.env[key]
}

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const { contentHash } = await import('../src/planChangeSet.js')
const { filedText } = await import('../../domain/js/planDraft.js')
const { endIndex, firstStepIndex } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
const app = buildApp({ logger: false })
await app.ready()
after(() => app.close())

// This spec's own PIN, never one an earlier file set.
const PIN = 'ch4nge-set-PIN-hz989-qm'
const owner = loginFixtureUser(auth, config, { email: 'owner@example.com', name: 'Plan Owner' })
{
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(PIN, salt, 32)
  db.prepare('UPDATE user SET gate_pin_hash = ? WHERE id = ?').run(`${salt.toString('hex')}:${hash.toString('hex')}`, owner.user.id)
}

const REPO = 'FinTekkers/horizon'
const projectId = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Roadmap', 1)").run().lastInsertRowid)
db.prepare("INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, 'HZ')").run(projectId, REPO)

const PLAN = 'HZ-981'
const SHARED = ['Building a set applies nothing.']
const draft = (n, title, overrides = {}) => ({
  id: `#${n}`,
  repo: REPO,
  title,
  outcome: `${title}: true once it ships.`,
  metric: [`${title} one.`, `${title} two.`, `${title} three.`],
  guardrails: [`${title} rule one.`, `${title} rule two.`, `${title} rule three.`],
  depends_on: [],
  must_also_cover: [],
  ...overrides,
})
const insertItem = db.prepare(
  `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id, repo)
   VALUES (?, ?, 'High', ?, ?, ?, ?, ?, ?, ?)`,
)
insertItem.run(PLAN, 'Change sets fixture', 'Decide what changes.', '1. A metric.', '- A guardrail.', 0, 'plan', projectId, REPO)
const shippedDraft = draft(1, 'Shipped member')
const freshDraft = draft(2, 'Fresh member')
for (const [key, d, cursor] of [
  ['HZ-985', shippedDraft, endIndex('change')],
  ['HZ-990', freshDraft, firstStepIndex('change')],
]) {
  const text = filedText(d, SHARED, PLAN)
  insertItem.run(key, d.title, text.outcome, text.metric, text.guardrails, cursor, 'change', projectId, REPO)
  db.prepare(
    "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, 'plan-file', ?, 'change', '{}', ?, 'filed', 'test')",
  ).run(PLAN, Number(d.id.slice(1)), key)
}
db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(
  PLAN,
  JSON.stringify({
    items: [
      { ...shippedDraft, revises: 'HZ-985', outcome: 'Shipped member no longer fits.' },
      { ...freshDraft, revises: 'HZ-990', metric: ['Fresh member, sharper.', ...freshDraft.metric.slice(1)] },
    ],
    shared_guardrails: SHARED,
    open_questions: [],
  }),
)

const getSets = (id = PLAN) => app.inject({ method: 'GET', url: `/api/items/${id}/plan-change-sets`, headers: { cookie: owner.cookie } })
const postRevision = (body) =>
  app.inject({ method: 'POST', url: `/api/items/${PLAN}/plan-revisions`, headers: { cookie: owner.cookie, 'x-human-key': PIN }, payload: body })

// Every table's rows, as text — except `session`, where the gate PIN check
// records its verification, not the revision or its set.
function snapshot() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'session' ORDER BY name").all()
  return Object.fromEntries(tables.map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())]))
}

test('POST a revision builds its set against that revision; GET reads it back with the same hash and actions', async () => {
  const empty = await getSets()
  assert.deepEqual([empty.statusCode, empty.json()], [200, { changeSets: [] }])

  const before = snapshot()
  const res = await postRevision({})
  assert.equal(res.statusCode, 200)
  const posted = res.json()
  assert.equal(posted.created, true)
  assert.ok(Number.isInteger(posted.changeSet.id))
  const after = snapshot()
  assert.deepEqual(
    Object.keys(after).filter((name) => before[name] !== after[name]),
    ['plan_change_set', 'plan_revision'],
  )

  const { changeSets } = (await getSets()).json()
  assert.equal(changeSets.length, 1)
  const [set] = changeSets
  assert.equal(set.id, posted.changeSet.id)
  assert.equal(set.revision, posted.revision)
  assert.equal(set.content.revision, posted.revision)
  assert.equal(set.contentHash, posted.changeSet.contentHash)
  assert.equal(set.contentHash, contentHash(set.content))
  assert.equal(set.draftVersion, 1)
  assert.equal(set.createdBy, 'Plan Owner')
  const typesFor = (item) => set.content.actions.filter((a) => a.item === item).map((a) => a.type)
  assert.deepEqual(typesFor('HZ-985'), ['follow_up'])
  assert.deepEqual(typesFor('HZ-990'), ['edit'])
  assert.deepEqual(Object.keys(set.content.baselines).sort(), ['HZ-985', 'HZ-990'])

  // A POST that records no revision builds no set and carries no changeSet.
  const again = (await postRevision({})).json()
  assert.deepEqual(again, { created: false, revision: posted.revision })
  assert.equal((await getSets()).json().changeSets.length, 1)
})

test('a build that throws still answers 200 with changeSet: null, and the revision is stored', async () => {
  db.exec("CREATE TEMP TRIGGER force_build_error BEFORE INSERT ON plan_change_set BEGIN SELECT RAISE(ABORT, 'forced'); END")
  try {
    const res = await postRevision({ metric: '1. A forced-failure metric.' })
    assert.equal(res.statusCode, 200)
    const body = res.json()
    assert.equal(body.created, true)
    assert.equal(body.changeSet, null)
    assert.ok(db.prepare('SELECT 1 FROM plan_revision WHERE item_id = ? AND revision = ?').get(PLAN, body.revision))
    assert.ok(!(await getSets()).json().changeSets.some((s) => s.revision === body.revision))
  } finally {
    db.exec('DROP TRIGGER temp.force_build_error')
  }
})

test('GET is 404 for an unknown item and 422 not_a_plan for a change', async () => {
  assert.deepEqual([(await getSets('HZ-404')).statusCode, (await getSets('HZ-404')).json()], [404, { error: 'not_found' }])
  const res = await getSets('HZ-990')
  assert.deepEqual([res.statusCode, res.json()], [422, { error: 'not_a_plan' }])
})
