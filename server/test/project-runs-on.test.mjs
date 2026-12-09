// HZ-1035: Settings → Runs on's one Save. PUT /api/projects/:id/runs-on takes
// the exact list of changes Admin's summary shows — the project default and
// any step overrides — behind one gate PIN, and applies all of them or none.
//
// Model ids are read from domain/providers.json. Its own file because
// config.js reads the environment at import time.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'
import { REPO_ROOT } from './helpers/repoFiles.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-project-runs-on-')), 'test.db')
delete process.env.FARM_URL
delete process.env.GITHUB_WEBHOOK_SECRET

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { STEPS, requiredStepIndex, DEPLOY_STEP_INDEX } = await import('../../domain/js/lifecycle.js')
const { DEFAULT_PROVIDER, choiceValues } = await import('../../domain/js/providers.js')

store.purgeDemoItems()

const app = buildApp({ logger: false })
const alice = loginFixtureUser(auth, config)
await app.ready()

const PROVIDERS_JSON = path.join(REPO_ROOT, 'domain/providers.json')
const MUSE_MODEL = choiceValues().find((value) => value.startsWith('muse:'))
const CLAUDE_MODEL = choiceValues().find((value) => value.startsWith('claude:'))
const OUTCOME = 0
const PLAN = requiredStepIndex('Draft implementation plan')
const ARCH = requiredStepIndex('Architecture review')
const GATE = requiredStepIndex('Approve & prioritize this work')

const asSession = (pin) => ({ cookie: alice.cookie, ...(pin === undefined ? {} : { 'x-human-key': pin }) })
const put = (id, changes, headers = asSession(alice.pin)) =>
  app.inject({ method: 'PUT', url: `/api/projects/${id}/runs-on`, payload: { changes }, headers })
const columns = (id) => db.prepare('SELECT provider_defaults_json, runs_on_default FROM project WHERE id = ?').get(id)
const eventsOf = (id) =>
  db.prepare('SELECT kind, old_value, new_value FROM project_event WHERE project_id = ? ORDER BY id').all(id)
const listed = (id) => store.listProjects().find((p) => p.id === id)

// A project with today's shape: a default and two step overrides.
function seededProject(name) {
  const { id } = store.createProject(name)
  db.prepare('UPDATE project SET runs_on_default = ?, provider_defaults_json = ? WHERE id = ?').run(
    'claude',
    JSON.stringify({ [OUTCOME]: 'muse', [ARCH]: 'claude' }),
    id,
  )
  return id
}

// Change the default, add one override, remove another.
const THREE_CHANGES = [
  { target: 'default', from: 'claude', to: MUSE_MODEL },
  { target: PLAN, from: 'default', to: CLAUDE_MODEL },
  { target: ARCH, from: 'claude', to: 'default' },
]

test('sanity: the steps under test are what the step table says they are', () => {
  assert.ok(MUSE_MODEL && CLAUDE_MODEL, 'domain/providers.json offers a model of each provider')
  for (const i of [OUTCOME, PLAN, ARCH]) assert.equal(STEPS[i].providerOverrideEligible, true, `step ${i}`)
  assert.equal(STEPS[DEPLOY_STEP_INDEX].providerOverrideEligible, false)
  assert.equal(STEPS[GATE].kind, 'gate')
})

// ---- metric 1: three changes, one request, all stored; a refused PIN stores none ----

for (const [name, headers] of [
  ['a missing PIN', asSession()],
  ['a wrong PIN', asSession('0000-wrong')],
]) {
  test(`${name} is 401 and stores none of the three changes`, async () => {
    const id = seededProject(`Refused ${name}`)
    const before = columns(id)
    const res = await put(id, THREE_CHANGES, headers)
    assert.equal(res.statusCode, 401)
    assert.deepEqual(columns(id), before)
    assert.deepEqual(eventsOf(id), [])
  })
}

test('the right PIN stores all three changes from one request, with one audit row each', async () => {
  const id = seededProject('Three changes')
  const res = await put(id, THREE_CHANGES)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), {
    ok: true,
    projectId: id,
    applied: THREE_CHANGES,
    runsOnDefault: MUSE_MODEL,
    providerDefaults: { [OUTCOME]: 'muse', [PLAN]: CLAUDE_MODEL },
  })
  assert.deepEqual(columns(id), {
    runs_on_default: MUSE_MODEL,
    provider_defaults_json: JSON.stringify({ [OUTCOME]: 'muse', [PLAN]: CLAUDE_MODEL }),
  })
  assert.deepEqual(eventsOf(id), [
    { kind: 'provider_default', old_value: 'claude', new_value: MUSE_MODEL },
    { kind: 'step_provider', old_value: `${PLAN}:default`, new_value: `${PLAN}:${CLAUDE_MODEL}` },
    { kind: 'step_provider', old_value: `${ARCH}:claude`, new_value: `${ARCH}:default` },
  ])
  // What Admin reads after a reload: the snapshot's projects.
  const board = (await app.inject({ method: 'GET', url: '/api/items?v=2', headers: asSession() })).json()
  const fromApi = board.projects.find((p) => p.id === id)
  assert.equal(fromApi.runsOnDefault, MUSE_MODEL)
  assert.deepEqual(fromApi.providerDefaults, { [OUTCOME]: 'muse', [PLAN]: CLAUDE_MODEL })
})

test('setting the default back to the farm default stores NULL, and the project lists no runsOnDefault', async () => {
  const id = seededProject('Back to farm')
  const res = await put(id, [{ target: 'default', from: 'claude', to: 'default' }])
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(columns(id).runs_on_default, null)
  assert.equal(Object.hasOwn(listed(id), 'runsOnDefault'), false)
})

// ---- metric 2: one invalid change rejects the whole save ----

for (const [name, bad, error] of [
  ['an override on deploy', { target: DEPLOY_STEP_INDEX, from: 'default', to: 'muse' }, 'provider_not_eligible'],
  ['an override on a gate', { target: GATE, from: 'default', to: 'muse' }, 'provider_not_eligible'],
  ['the same step twice', { target: PLAN, from: 'default', to: 'muse' }, 'duplicate_target'],
  ['a change to the same value', { target: OUTCOME, from: 'muse', to: 'muse' }, 'no_change'],
]) {
  test(`a save with ${name} is a 400 and stores nothing: both columns byte-identical, no audit row`, async () => {
    const id = seededProject(`Rejected ${name}`)
    const before = columns(id)
    const eventCount = eventsOf(id).length
    const res = await put(id, [...THREE_CHANGES, bad])
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error, error)
    assert.deepEqual(columns(id), before)
    assert.equal(eventsOf(id).length, eventCount)
  })
}

test('an unknown value, an extra key or an empty list is a schema 400 and stores nothing', async () => {
  const id = seededProject('Schema refusals')
  const before = columns(id)
  for (const changes of [
    [{ target: 'default', from: 'claude', to: 'gpt' }],
    [{ target: 'default', from: 'claude', to: 'muse', extra: 1 }],
    [{ target: 'everything', from: 'claude', to: 'muse' }],
    [],
  ]) {
    const res = await put(id, changes)
    assert.equal(res.statusCode, 400, JSON.stringify(changes))
  }
  assert.deepEqual(columns(id), before)
  assert.deepEqual(eventsOf(id), [])
})

test('an unknown project is 404', async () => {
  const res = await put(9999, [{ target: 'default', from: 'default', to: 'muse' }])
  assert.equal(res.statusCode, 404)
  assert.deepEqual(res.json(), { error: 'Project not found' })
})

// ---- a stale draft never overwrites another admin's save ----

test('a `from` another save has since changed is 409 stale, and nothing of the batch is stored', async () => {
  const id = seededProject('Stale tab')
  // A second admin removed the Architecture review override first.
  assert.equal((await put(id, [{ target: ARCH, from: 'claude', to: 'default' }])).statusCode, 200)
  const before = columns(id)
  const eventCount = eventsOf(id).length
  const res = await put(id, THREE_CHANGES)
  assert.equal(res.statusCode, 409, res.body)
  assert.deepEqual(res.json(), { error: 'stale', target: ARCH })
  assert.deepEqual(columns(id), before)
  assert.equal(eventsOf(id).length, eventCount)
})

test('a stored default domain/providers.json no longer offers reads as the farm default, and can be overwritten', async () => {
  const { id } = store.createProject('Retired model')
  db.prepare('UPDATE project SET runs_on_default = ? WHERE id = ?').run('muse:muse-retired-0.1', id)
  assert.equal(store.runsOnDefaultFromRow(columns(id)), null)
  assert.equal(Object.hasOwn(listed(id), 'runsOnDefault'), false)
  const res = await put(id, [{ target: 'default', from: 'default', to: 'claude' }])
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(columns(id).runs_on_default, 'claude')
})

// ---- guardrail 2: this project only ----

test('a save never writes another project, DEFAULT_PROVIDER or domain/providers.json', async () => {
  const id = seededProject('Mine')
  const other = seededProject('Theirs')
  const otherRow = db.prepare('SELECT * FROM project WHERE id = ?').get(other)
  const providersFile = readFileSync(PROVIDERS_JSON, 'utf8')
  const defaultProvider = DEFAULT_PROVIDER
  assert.equal((await put(id, THREE_CHANGES)).statusCode, 200)
  assert.deepEqual(db.prepare('SELECT * FROM project WHERE id = ?').get(other), otherRow)
  assert.deepEqual(eventsOf(other), [])
  assert.equal(readFileSync(PROVIDERS_JSON, 'utf8'), providersFile)
  const fresh = await import(`../../domain/js/providers.js?reread=${Date.now()}`)
  assert.equal(fresh.DEFAULT_PROVIDER, defaultProvider)
})

test('the old per-step route never touches the project default', async () => {
  const id = seededProject('Old route')
  const res = await app.inject({
    method: 'PUT',
    url: `/api/projects/${id}/step-providers/${PLAN}`,
    payload: { provider: 'muse' },
    headers: asSession(alice.pin),
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(columns(id).runs_on_default, 'claude')
})
