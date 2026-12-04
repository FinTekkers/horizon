// HZ-993: the Agent screen's Create Plan, through the real app. With the gate
// PIN, a Plan is filed in the URL's project and its revision 1 recorded in the
// same request; it then runs its pipeline (mock agents here) to its first gate,
// still at revision 1 and never paused for a missing plan section. Without the
// PIN, or with a wrong one, nothing is written. The route reads and writes only
// the URL's project: another project's repo is refused, a non-member and an
// unknown project get the same 404, and a project with no repo files nothing.
//
// Mock mode (no FARM_URL) with a short mock latency, so the orchestrator moves
// the new Plan to its first gate within the test. GitHub is a stub.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-plan-create-')), 'test.db')
process.env.MOCK_STEP_LATENCY_MS = '5'
for (const key of ['FARM_URL', 'GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'FARM_HOME', 'HORIZON_REPO']) delete process.env[key]

const { db } = await import('../src/db.js')
const { STEPS, firstStepIndex, gateStepIndexes } = await import('../../domain/js/lifecycle.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const { ensureUnlinkedProject } = await import('../src/membership.js')
const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')

// GitHub is the only network the app reaches: labels answer {}, an issue
// answers with the next number and the body and labels it was sent.
let issueNumber = 700
globalThis.fetch = async (url, opts) => {
  const sent = opts?.body ? JSON.parse(opts.body) : {}
  const body = String(url).endsWith('/issues')
    ? { number: ++issueNumber, title: sent.title, body: sent.body ?? '', html_url: `https://github.com/x/issues/${issueNumber}`, labels: (sent.labels ?? []).map((name) => ({ name })), state: 'open' }
    : {}
  return { ok: true, status: 200, json: async () => body }
}

store.purgeDemoItems()
await orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })
const app = buildApp({ logger: false })
const owner = loginFixtureUser(auth, config)
const member = loginFixtureUser(auth, config, { email: 'outsider@example.com', name: 'Outsider', role: 'member' })
await app.ready()
after(async () => {
  for (const { id } of db.prepare('SELECT id FROM work_item').all()) orchestrator.cancel(id)
  await app.close()
})

const project = (name, repo, prefix) => {
  const id = Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, 1)').run(name).lastInsertRowid)
  if (repo) db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(id, repo, prefix)
  return id
}
const ALPHA = project('Agent Alpha', 'agent-org/alpha', 'AGA')
const BRAVO = project('Agent Bravo', 'agent-org/bravo', 'AGB')
const BARE = project('Agent Bare', null, null)
const UNLINKED = ensureUnlinkedProject(db)

const FIRST_GATE = gateStepIndexes(STEPS, 'plan')[0]
const BODY = {
  title: 'Checkout redesign',
  outcome: 'Shoppers check out on one page, with their saved addresses.',
  metric: '1. A shopper checks out on one page.',
  guardrails: '- The payment step does not change.',
}
const post = (projectId, { pin = owner.pin, cookie = owner.cookie, body = BODY } = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/agent/plans`,
    headers: { cookie, ...(pin ? { 'x-human-key': pin } : {}) },
    payload: body,
  })
const itemCount = () => db.prepare('SELECT COUNT(*) AS n FROM work_item').get().n
const revisionsOf = (id) => db.prepare('SELECT revision FROM plan_revision WHERE item_id = ? ORDER BY revision').all(id).map((r) => r.revision)
const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)

async function waitForCursor(id, cursor, ms = 15_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const now = row(id)
    if (now.cursor === cursor || now.paused) return now
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return row(id)
}

test('the first gate is a Plan gate', () => {
  assert.equal(STEPS[FIRST_GATE].key, 'plan.approve-prioritize')
})

test('without the PIN, or with a wrong one, nothing is written', async () => {
  const before = itemCount()
  const none = await post(ALPHA, { pin: null })
  assert.equal(none.statusCode, 401)
  const wrong = await post(ALPHA, { pin: '000000' })
  assert.equal(wrong.statusCode, 401)
  assert.equal(itemCount(), before)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plan_revision').get().n, 0)
})

test('with the PIN, a Plan is created in the URL’s project at revision 1 and runs to its first gate', async () => {
  const res = await post(UNLINKED)
  assert.equal(res.statusCode, 200, res.body)
  const { ok, id, revision } = res.json()
  assert.equal(ok, true)
  assert.equal(revision, 1)
  const created = row(id)
  assert.equal(created.kind, 'plan')
  assert.equal(created.project_id, UNLINKED)
  assert.equal(created.title, BODY.title)
  assert.deepEqual(revisionsOf(id), [1])
  const first = db.prepare('SELECT outcome, metric, guardrails FROM plan_revision WHERE item_id = ?').get(id)
  assert.deepEqual(first, { outcome: BODY.outcome, metric: BODY.metric, guardrails: BODY.guardrails })

  const atGate = await waitForCursor(id, FIRST_GATE)
  assert.equal(atGate.paused, 0, 'the Plan paused before its first gate')
  assert.equal(atGate.cursor, FIRST_GATE)
  assert.deepEqual(revisionsOf(id), [1])
  const events = db.prepare('SELECT text FROM event WHERE item_id = ?').all(id).map((e) => e.text)
  assert.ok(!events.some((text) => text.includes('Missing:')), events.join('\n'))
  assert.ok(events.includes('created this Plan from the Agent screen, at revision 1'))
})

test('a project with a repo files the Plan on it, in that project', async () => {
  const res = await post(ALPHA)
  assert.equal(res.statusCode, 200, res.body)
  const { id, revision } = res.json()
  assert.equal(row(id).project_id, ALPHA)
  assert.equal(row(id).repo, 'agent-org/alpha')
  assert.equal(row(id).kind, 'plan')
  assert.equal(revision, 1)
  assert.deepEqual(revisionsOf(id), [1])
  assert.ok(row(id).cursor >= firstStepIndex('plan'))
})

test('another project’s repo, a project with no repo and a disabled project file nothing', async () => {
  const before = itemCount()
  const stray = await post(ALPHA, { body: { ...BODY, repo: 'agent-org/bravo' } })
  assert.equal(stray.statusCode, 400)
  assert.equal(stray.json().error, 'scope_repo_not_in_project')
  const bare = await post(BARE)
  assert.equal(bare.statusCode, 400)
  assert.equal(bare.json().error, 'project_has_no_repo')
  db.prepare('UPDATE project SET enabled = 0 WHERE id = ?').run(BRAVO)
  const disabled = await post(BRAVO)
  assert.equal(disabled.statusCode, 400)
  assert.equal(disabled.json().error, 'project_not_enabled')
  db.prepare('UPDATE project SET enabled = 1 WHERE id = ?').run(BRAVO)
  assert.equal(itemCount(), before)
})

test('a non-member and an unknown project get the same 404, and nothing is written', async () => {
  const before = itemCount()
  const outsider = await post(ALPHA, { cookie: member.cookie, pin: member.pin })
  const unknown = await post(9999)
  assert.equal(outsider.statusCode, 404)
  assert.equal(unknown.statusCode, 404)
  assert.deepEqual(outsider.json(), unknown.json())
  assert.equal(itemCount(), before)
})
