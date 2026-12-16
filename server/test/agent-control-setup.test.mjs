// HZ-1051: Agent control — a token's setup writes on an agent-controlled
// project, through the real Fastify app with a real personal token
// (Authorization: Bearer). The switch is flipped only through its route, with
// the owner's session and PIN. GitHub is a stubbed globalThis.fetch.
//
// One test per Test contract case: the journey (9 writes, off, on again), one
// activity entry per write, nothing changes while off, a project never turned
// on, the human-only actions, the toggle's own contract, the deploy-target
// row checks, one project's marker never reaching another, other callers
// unchanged, no caching, and no secret in any answer, activity row or log.
// The migration is agent-control-migration.test.mjs.
//
// Its own file because config.js reads the webhook secret, UI URL and rules
// secret at import time.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureToken, loginFixtureUser } from './helpers/session.mjs'
import { useDeployTargetRows } from './helpers/deployTargetRows.mjs'

const WEBHOOK_SECRET = 'SENTINEL-WEBHOOK-SECRET-hz1051-7f3a'
const GITHUB_TOKEN = 'ghp_SENTINELhz1051TOKENabcdefghijklmnop'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-control-')), 'test.db')
process.env.HOME = mkdtempSync(join(tmpdir(), 'horizon-agent-control-home-'))
process.env.HORIZON_UI_URL = 'https://horizon.test/horizon'
process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.GITHUB_TOKEN = GITHUB_TOKEN
process.env.RULES_HMAC_SECRET = 'test-rules-hmac-secret-hz1051'
for (const key of ['FARM_URL', 'HORIZON_REPO', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

await useDeployTargetRows([
  { key: 'alpha-site', repo: 'acme/alpha', script: 'stub-alpha.sh', service: 'alpha-svc', stateKey: 'alpha-site' },
  { key: 'beta-site', repo: 'acme/beta', script: 'stub-beta.sh', service: 'beta-svc', stateKey: 'beta-site' },
])

// ---- the GitHub stub ----

const GH = 'https://api.github.com'
const calls = []
const hookStatus = {} // repo -> HTTP status its hooks GET answers with
const writeStatus = {} // repo -> HTTP status its hooks POST answers with
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

globalThis.fetch = async (input, opts = {}) => {
  const url = String(input)
  const method = (opts.method || 'GET').toUpperCase()
  calls.push(`${method} ${url}`)
  if (!url.startsWith(`${GH}/repos/`)) throw new Error(`unexpected call: ${method} ${url}`)
  const path = url.slice(GH.length)
  let m
  if (method === 'GET' && (m = /^\/repos\/([^/]+\/[^/?]+)$/.exec(path))) return json({ full_name: m[1], default_branch: 'main' })
  if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/issues\?/.test(path)) return json([])
  if ((m = /^\/repos\/([^/]+\/[^/]+)\/hooks(?:\?per_page=100)?$/.exec(path))) {
    const status = method === 'GET' ? hookStatus[m[1]] : writeStatus[m[1]]
    // A failing GitHub answer can echo what it was sent — secrets included.
    if (status) return json({ message: `Failed ${WEBHOOK_SECRET} ${GITHUB_TOKEN}`, config: opts.body && JSON.parse(opts.body).config }, status)
    if (method === 'GET') return json([])
    return json({ id: 999, config: { url: 'https://horizon.test/horizon/api/webhooks/github', secret: '********' }, last_response: { code: null } }, 201)
  }
  throw new Error(`unexpected call: ${method} ${url}`)
}

const { db } = await import('../src/db.js')
const { buildApp } = await import('../src/app.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const { rulesKey } = await import('../src/definitions.js')
const { findTargetByKey } = await import('../src/deployTargets.js')
const rulesStore = await import('../src/rulesStore.js')
const agentControl = await import('../src/agentControl.js')
const approvals = await import('../src/changeSetApproval.js')
const { choiceValues } = await import('../../domain/js/providers.js')
const { STEPS, stepKeyAt } = await import('../../domain/js/lifecycle.js')
const { makeChangeSetPlan } = await import('./helpers/changeSetFixture.mjs')

store.purgeDemoItems()

const logs = []
const app = buildApp({ logger: { level: 'trace', stream: { write: (line) => logs.push(line) } } })
await app.ready()

const owner = loginFixtureUser(auth, config, { email: 'agent-owner@example.com', name: 'Agent Owner' })
const token = loginFixtureToken(auth, owner.user, 'setup-agent')
const AGENT = 'Agent Owner (token: setup-agent)'

const ELIGIBLE_STEP = 0
const PROVIDER = choiceValues()[0]

// Project A is the one an agent controls; B is never turned on.
function project(name, prefix) {
  const { id } = store.createProject(name)
  const repo = `acme/${prefix}`
  store.addRepoToProject(id, repo)
  return { id, name, prefix, repo, slug: rulesKey('project', name), ruleKey: rulesKey('repo', repo), target: `${prefix}-site`, script: `stub-${prefix}.sh`, service: `${prefix}-svc` }
}
const A = project('Agent Alpha', 'alpha')
const B = project('Agent Beta', 'beta')

// ---- callers ----

const asAgent = (method, url, payload, headers = {}) => app.inject({ method, url, payload, headers: { ...token.headers, ...headers } })
const asOwner = (method, url, payload, { pin = owner.pin, headers = {} } = {}) =>
  app.inject({ method, url, payload, headers: { cookie: owner.cookie, ...(pin ? { 'x-human-key': pin } : {}), ...headers } })
const toggle = (id, enabled, opts) => asOwner('POST', `/api/projects/${id}/agent-control`, { enabled }, opts)
async function setAgentControl(id, enabled) {
  const res = await toggle(id, enabled)
  assert.equal(res.statusCode, 200, res.body)
}
const send = (caller, [, method, url, payload]) => caller(method, url, payload)

// ---- the 9 setup writes ----

const providerOf = (id) => JSON.parse(db.prepare('SELECT provider_defaults_json FROM project WHERE id = ?').get(id).provider_defaults_json ?? '{}')[ELIGIBLE_STEP] ?? 'default'
const deployFields = (p, over = {}) => ({
  repo: p.repo,
  script: p.script,
  service: p.service,
  repoDir: '/tmp/fixture',
  stateKey: p.target,
  healthUrl: 'http://stub.invalid/',
  healthCheckType: 'json-health',
  ...over,
})

let round = 0
// [action, method, url, payload, expected status, the activity target] for
// one fresh change on each of the 9 writes on project p. A deploy target is
// one per repo, so the fixture connects the new target's repo to p first.
function setupCalls(p) {
  const v = `r${++round}`
  const key = `${p.prefix}-${v}`
  const connect = `acme/${p.prefix}-${v}`
  const siteRepo = `acme/${p.prefix}-${v}-site`
  store.addRepoToProject(p.id, siteRepo)
  return [
    ['repo_checks', 'PUT', `/api/projects/${p.id}/repos/checks`, { repo: p.repo, test: `npm test -- ${v}` }, 200, p.repo],
    ['project_rules', 'POST', `/api/rules/project/${p.slug}`, { content: `Project rule ${v}\n` }, 200, p.slug],
    ['repo_rules', 'POST', `/api/rules/repo/${p.ruleKey}`, { content: `Repo rule ${v}\n` }, 200, p.ruleKey],
    ['deploy_target_create', 'POST', '/api/admin/deploy-targets', { key, ...deployFields(p, { repo: siteRepo, stateKey: key }) }, 201, key],
    ['deploy_target_update', 'PUT', `/api/admin/deploy-targets/${p.target}`, deployFields(p, { healthUrl: `http://stub.invalid/${v}` }), 200, p.target],
    ['step_provider', 'PUT', `/api/projects/${p.id}/step-providers/${ELIGIBLE_STEP}`, { provider: providerOf(p.id) === PROVIDER ? 'default' : PROVIDER }, 200, String(ELIGIBLE_STEP)],
    ['repo_connect', 'POST', `/api/projects/${p.id}/repos`, { repo: connect }, 200, connect],
    ['webhook_check', 'GET', `/api/projects/${p.id}/repos/webhooks`, undefined, 200, p.name],
    ['webhook_fix', 'POST', `/api/projects/${p.id}/repos/webhook/fix`, { repo: p.repo }, 200, p.repo],
  ]
}

// The saved value each write is read back from.
function readBack(p, [action, , url, payload]) {
  switch (action) {
    case 'repo_checks':
      return db.prepare('SELECT check_test FROM project_repo WHERE repo = ?').get(p.repo).check_test === payload.test
    case 'project_rules':
    case 'repo_rules': {
      const scope = action === 'project_rules' ? 'project' : 'repo'
      return rulesStore.listRuleVersions(scope, url.split('/').pop())[0]?.content === payload.content
    }
    case 'deploy_target_create':
      return findTargetByKey(payload.key)?.repo === payload.repo
    case 'deploy_target_update':
      return findTargetByKey(p.target).healthUrl === payload.healthUrl
    case 'step_provider':
      return providerOf(p.id) === payload.provider
    case 'repo_connect':
      return db.prepare('SELECT project_id FROM project_repo WHERE repo = ?').get(payload.repo)?.project_id === p.id
    default:
      return true // the webhook check and fix are GitHub reads and writes, checked by status
  }
}

const eventCount = (id) => db.prepare('SELECT COUNT(*) AS n FROM project_event WHERE project_id = ?').get(id).n
const eventsAfter = (id, n) => db.prepare('SELECT kind, old_value, new_value, who FROM project_event WHERE project_id = ? ORDER BY id LIMIT -1 OFFSET ?').all(id, n)
const table = (name) => JSON.stringify(db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all())
const stored = () => Object.fromEntries(['project', 'project_repo', 'deploy_target', 'rule_version', 'project_event'].map((t) => [t, table(t)]))

// Every one of the 9 writes on p as a token, each 403 with nothing stored and
// no GitHub call.
async function assertAllRefused(p, error = 'agent_control_off') {
  const attempts = setupCalls(p)
  const before = stored()
  const n = calls.length
  for (const call of attempts) {
    const res = await send(asAgent, call)
    assert.equal(res.statusCode, 403, `${call[0]}: ${res.body}`)
    assert.deepEqual(res.json(), { error }, call[0])
  }
  assert.deepEqual(calls.slice(n), [], 'a refused agent write reached GitHub')
  assert.deepEqual(stored(), before, 'a refused agent write changed stored state')
}

// ---- metric 1 and 3: the journey ----

test('journey: on, the 9 writes are 2xx and saved; off, the next 9 are 403; on again, a write is 2xx — one app, one token', async () => {
  await setAgentControl(A.id, true)
  for (const call of setupCalls(A)) {
    const res = await send(asAgent, call)
    assert.equal(res.statusCode, call[4], `${call[0]}: ${res.body}`)
    assert.ok(readBack(A, call), `${call[0]} was not saved`)
  }

  await setAgentControl(A.id, false)
  await assertAllRefused(A)

  await setAgentControl(A.id, true)
  const [checks] = setupCalls(A)
  const res = await send(asAgent, checks)
  assert.equal(res.statusCode, 200, res.body)
  assert.ok(readBack(A, checks))
})

// ---- metric 2: one activity entry per write ----

test('each successful agent write adds exactly one project_event row, of any kind, naming the token and the action', async () => {
  await setAgentControl(A.id, true)
  for (const call of setupCalls(A)) {
    const [action, , , payload, status, target] = call
    const n = eventCount(A.id)
    const res = await send(asAgent, call)
    assert.equal(res.statusCode, status, `${action}: ${res.body}`)
    const added = eventsAfter(A.id, n)
    assert.equal(added.length, 1, `${action} added ${added.length} rows: ${JSON.stringify(added)}`)
    const [row] = added
    assert.equal(row.who, AGENT, action)
    if (action === 'step_provider') {
      // The store's own row is the entry — never a second agent_setup row.
      assert.deepEqual(row, { kind: 'step_provider', old_value: `${ELIGIBLE_STEP}:${payload.provider === PROVIDER ? 'default' : PROVIDER}`, new_value: `${ELIGIBLE_STEP}:${payload.provider}`, who: AGENT })
    } else {
      assert.equal(row.kind, 'agent_setup', action)
      assert.equal(row.old_value, null)
      assert.deepEqual(JSON.parse(row.new_value), { action, target }, action)
      assert.deepEqual(Object.keys(JSON.parse(row.new_value)), ['action', 'target'])
    }
  }
})

test('a refused or failed agent write adds no row; a same-value write is still one entry', async () => {
  await setAgentControl(A.id, true)
  // Failed: the deploy-target row checks (metric 5's 400s).
  const n = eventCount(A.id)
  const bad = await asAgent('POST', '/api/admin/deploy-targets', { key: 'alpha-bad', ...deployFields(A, { stateKey: 'alpha-bad', script: '../evil.sh' }) })
  assert.equal(bad.statusCode, 400, bad.body)
  assert.equal(eventCount(A.id), n)

  // Same value: the store records nothing, so the agent's own entry is the one.
  const same = providerOf(A.id)
  const res = await asAgent('PUT', `/api/projects/${A.id}/step-providers/${ELIGIBLE_STEP}`, { provider: same })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().unchanged, true)
  assert.deepEqual(eventsAfter(A.id, n), [{ kind: 'agent_setup', old_value: null, new_value: JSON.stringify({ action: 'step_provider', target: String(ELIGIBLE_STEP) }), who: AGENT }])
})

// ---- metric 3: off, and never on ----

test('with Agent control off — or never on — every setup write is 403, stores nothing and calls no GitHub', async () => {
  await setAgentControl(A.id, false)
  await assertAllRefused(A)
  assert.equal(db.prepare('SELECT agent_control FROM project WHERE id = ?').get(B.id).agent_control, 0)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_event WHERE project_id = ? AND kind = 'agent_control'").get(B.id).n, 0, 'B never had it on')
  await assertAllRefused(B)
})

test('no caching: the same token is refused on the very next request after the switch goes off', async () => {
  await setAgentControl(A.id, true)
  const [checks] = setupCalls(A)
  assert.equal((await send(asAgent, checks)).statusCode, 200)
  await setAgentControl(A.id, false)
  const [again] = setupCalls(A)
  const res = await send(asAgent, again)
  assert.deepEqual([res.statusCode, res.json()], [403, { error: 'agent_control_off' }])
  assert.equal(db.prepare('SELECT check_test FROM project_repo WHERE repo = ?').get(A.repo).check_test, checks[3].test)
})

// ---- metric 4: what a token can never do ----

const GATE_INDEX = STEPS.findIndex((s) => s.kind === 'gate')

test('a token cannot approve a gate (403, the item stays); the owner session with the PIN can', async () => {
  await setAgentControl(A.id, true)
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, project_id) VALUES ('AC-GATE', 'Agent control gate', 'Medium', ?, ?)").run(GATE_INDEX, A.id)
  const payload = { action: 'approve', from: stepKeyAt(GATE_INDEX) }
  const decisions = () => db.prepare("SELECT COUNT(*) AS n FROM gate_decision WHERE item_id = 'AC-GATE'").get().n
  const refused = await asAgent('POST', '/api/items/AC-GATE/move', payload, { 'x-human-key': owner.pin })
  assert.deepEqual([refused.statusCode, refused.json()], [403, { error: 'human_session_required' }])
  assert.equal(store.getItem('AC-GATE').cursor, GATE_INDEX)
  assert.equal(decisions(), 0)

  const ok = await asOwner('POST', '/api/items/AC-GATE/move', payload)
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(store.getItem('AC-GATE').cursor, GATE_INDEX + 1)
})

test('a token cannot approve or apply a change set (403, nothing changes); the owner session can', async () => {
  const s = makeChangeSetPlan()
  const projectId = db.prepare('SELECT project_id FROM work_item WHERE id = ?').get(s.planId).project_id
  await setAgentControl(projectId, true)
  const url = (tail) => `/api/items/${s.planId}/plan-change-sets/${s.setHash}${tail}`
  const snapshot = () => ['work_item', 'change_set_approval', 'change_set_apply_step', 'item_spawn', 'event'].map(table)

  let before = snapshot()
  const approve = await asAgent('POST', url('/approve'), { revision: s.revision }, { 'x-human-key': owner.pin })
  assert.deepEqual([approve.statusCode, approve.json()], [403, { error: 'human_session_required' }])
  assert.equal(approvals.latestApproval(s.planId, s.setHash), null)
  assert.deepEqual(snapshot(), before)

  const approved = await asOwner('POST', url('/approve'), { revision: s.revision })
  assert.equal(approved.statusCode, 200, approved.body)

  before = snapshot()
  const apply = await asAgent('POST', url('/apply'), undefined, { 'x-horizon-csrf': '1' })
  assert.deepEqual([apply.statusCode, apply.json()], [403, { error: 'human_session_required' }])
  assert.deepEqual(snapshot(), before)
  assert.doesNotMatch(store.getItem(s.keys.a).metric, /sharper/)

  const applied = await asOwner('POST', url('/apply'), undefined, { pin: null, headers: { 'x-horizon-csrf': '1' } })
  assert.equal(applied.statusCode, 200, applied.body)
  assert.match(store.getItem(s.keys.a).metric, /sharper/)
})

test('a token cannot turn Agent control on, change isolation, or reach members: 403 and nothing stored', async () => {
  const before = stored()
  const on = await asAgent('POST', `/api/projects/${B.id}/agent-control`, { enabled: true }, { 'x-human-key': owner.pin })
  assert.deepEqual([on.statusCode, on.json()], [403, { error: 'human_session_required' }])
  const isolation = await asAgent('PUT', `/api/projects/${B.id}/isolation`, { runUser: 'agentx' }, { 'x-human-key': owner.pin })
  assert.deepEqual([isolation.statusCode, isolation.json()], [403, { error: 'human_session_required' }])
  assert.deepEqual(stored(), before)
  assert.equal(db.prepare('SELECT agent_control FROM project WHERE id = ?').get(B.id).agent_control, 0)

  // No route changes project members; the agent's allowlist names none.
  assert.equal(agentControl.AGENT_SETUP_ACTIONS.length, 9)
  assert.deepEqual([...agentControl.AGENT_SETUP_ACTIONS].sort(), [
    'deploy_target_create',
    'deploy_target_update',
    'project_rules',
    'repo_checks',
    'repo_connect',
    'repo_rules',
    'step_provider',
    'webhook_check',
    'webhook_fix',
  ])
  assert.ok(agentControl.AGENT_SETUP_ACTIONS.every((action) => !/member/.test(action)))

  // Positive control: the owner's session with the PIN does change isolation.
  const ok = await asOwner('PUT', `/api/projects/${B.id}/isolation`, { runUser: 'agentx' })
  assert.equal(ok.statusCode, 200, ok.body)
})

test('the toggle: 200 {ok, projectId, old, new} with one event, unchanged on a repeat, 401 without the PIN, 403 cross-site, 404, 400, and 404 for a non-owner', async () => {
  await setAgentControl(B.id, false)
  const events = () => db.prepare("SELECT old_value, new_value, who FROM project_event WHERE project_id = ? AND kind = 'agent_control' ORDER BY id").all(B.id)
  const before = events().length

  const on = await toggle(B.id, true)
  assert.deepEqual([on.statusCode, on.json()], [200, { ok: true, projectId: B.id, old: false, new: true }])
  assert.deepEqual(events().slice(before), [{ old_value: '0', new_value: '1', who: 'Agent Owner' }])

  const again = await toggle(B.id, true)
  assert.deepEqual(again.json(), { ok: true, projectId: B.id, old: true, new: true, unchanged: true })
  assert.equal(events().length, before + 1)

  const fresh = `${config.SESSION_COOKIE_NAME}=${auth.createSession(owner.user.id)}`
  const noPin = await app.inject({ method: 'POST', url: `/api/projects/${B.id}/agent-control`, headers: { cookie: fresh, 'x-horizon-csrf': '1' }, payload: { enabled: false } })
  assert.deepEqual([noPin.statusCode, noPin.json()], [401, { error: 'human_gate_key_required' }])
  const crossSite = await toggle(B.id, false, { headers: { origin: 'https://evil.example' } })
  assert.deepEqual([crossSite.statusCode, crossSite.json()], [403, { error: 'cross_site_refused' }])
  assert.equal((await toggle(99999, false)).statusCode, 404)
  const extra = await asOwner('POST', `/api/projects/${B.id}/agent-control`, { enabled: false, projectId: A.id })
  assert.equal(extra.statusCode, 400, extra.body)

  // Owner only: a member of B, with their own session and PIN, gets the guard's 404.
  const member = loginFixtureUser(auth, config, { email: 'agent-member@example.com', name: 'B Member', role: 'member' })
  db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(B.id, member.user.id)
  const byMember = await app.inject({ method: 'POST', url: `/api/projects/${B.id}/agent-control`, headers: { cookie: member.cookie, 'x-human-key': member.pin }, payload: { enabled: false } })
  assert.equal(byMember.statusCode, 404, byMember.body)
  assert.equal(db.prepare('SELECT agent_control FROM project WHERE id = ?').get(B.id).agent_control, 1, 'every refusal left it on')
  assert.equal(events().length, before + 1)
  await setAgentControl(B.id, false)
})

// ---- metric 5: the row checks still run ----

test('an agent deploy-target write still gets the row checks: a script outside infra/host and an unpermitted service are 400, no row saved', async () => {
  await setAgentControl(A.id, true)
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM deploy_target').get().n
  const n = count()
  for (const [key, over] of [
    ['alpha-evil-script', { script: '../evil.sh' }],
    ['alpha-evil-svc', { service: 'not-in-sudoers' }],
  ]) {
    const res = await asAgent('POST', '/api/admin/deploy-targets', { key, ...deployFields(A, { stateKey: key, ...over }) })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error, 'deploy_target_invalid')
    assert.equal(findTargetByKey(key), null)
  }
  assert.equal(count(), n)
})

// ---- guardrail 1: only the 9 writes, only on the agent's project ----

test("one project's marker never reaches another, and delete and restore stay human-only", async () => {
  await setAgentControl(A.id, true)
  await setAgentControl(B.id, false)
  const before = stored()
  const refusals = [
    // A target of A moved to B's repo.
    [asAgent('PUT', `/api/admin/deploy-targets/${A.target}`, deployFields(B, { stateKey: A.target })), 'agent_cross_project'],
    // A target of B moved to A's repo.
    [asAgent('PUT', `/api/admin/deploy-targets/${B.target}`, deployFields(A, { stateKey: B.target })), 'agent_cross_project'],
    // A repo connected to no project.
    [asAgent('POST', '/api/admin/deploy-targets', { key: 'nowhere-site', ...deployFields(A, { repo: 'acme/nowhere', stateKey: 'nowhere-site' }) }), 'agent_control_off'],
    [asAgent('POST', `/api/rules/repo/${rulesKey('repo', 'acme/nowhere')}`, { content: 'Nowhere\n' }), 'agent_control_off'],
    [asAgent('POST', `/api/rules/project/${rulesKey('project', 'No Such Project')}`, { content: 'Nowhere\n' }), 'agent_control_off'],
    // B's rules, through B's keys.
    [asAgent('POST', `/api/rules/project/${B.slug}`, { content: 'B rule\n' }), 'agent_control_off'],
    [asAgent('POST', `/api/rules/repo/${B.ruleKey}`, { content: 'B rule\n' }), 'agent_control_off'],
    // Delete and restore are not setup writes.
    [asAgent('DELETE', `/api/admin/deploy-targets/${A.target}`), 'human_session_required'],
    [asAgent('POST', `/api/rules/project/${A.slug}/versions/1/restore`), 'human_session_required'],
  ]
  for (const [pending, error] of refusals) {
    const res = await pending
    assert.deepEqual([res.statusCode, res.json()], [403, { error }], res.body)
  }
  assert.deepEqual(stored(), before)
  await assertAllRefused(B)
})

test('other callers are unchanged: a session with the PIN still makes all 9 writes with the switch off, and adds no agent_setup row', async () => {
  await setAgentControl(B.id, false)
  const agentRows = () => db.prepare("SELECT COUNT(*) AS n FROM project_event WHERE kind = 'agent_setup'").get().n
  const n = agentRows()
  for (const call of setupCalls(B)) {
    const res = await send(asOwner, call)
    assert.equal(res.statusCode, call[4], `${call[0]}: ${res.body}`)
    assert.ok(readBack(B, call), `${call[0]} was not saved`)
  }
  assert.equal(agentRows(), n)

  // A session without the PIN is still 401 on a PIN-gated setup write, and no
  // credential at all is 401 too — only a token gets 403.
  const fresh = `${config.SESSION_COOKIE_NAME}=${auth.createSession(owner.user.id)}`
  const noPin = await app.inject({ method: 'PUT', url: `/api/projects/${B.id}/repos/checks`, headers: { cookie: fresh, 'x-horizon-csrf': '1' }, payload: { repo: B.repo, test: 'x' } })
  assert.deepEqual([noPin.statusCode, noPin.json()], [401, { error: 'human_gate_key_required' }])
  const anonymous = await app.inject({ method: 'PUT', url: `/api/projects/${B.id}/repos/checks`, headers: { 'x-human-key': owner.pin }, payload: { repo: B.repo, test: 'x' } })
  assert.equal(anonymous.statusCode, 401)
})

// ---- guardrail 4: no secret in an answer, an activity row or a log ----

test('webhook check and fix never return, record or log $GITHUB_WEBHOOK_SECRET or $GITHUB_TOKEN — on success and on GitHub 500 and 401', async () => {
  await setAgentControl(A.id, true)
  const bodies = []
  const check = () => asAgent('GET', `/api/projects/${A.id}/repos/webhooks`)
  const fix = () => asAgent('POST', `/api/projects/${A.id}/repos/webhook/fix`, { repo: A.repo })

  for (const res of [await check(), await fix()]) {
    assert.equal(res.statusCode, 200, res.body)
    bodies.push(res.body)
  }
  for (const status of [500, 401]) {
    hookStatus[A.repo] = status
    const checked = await check()
    assert.equal(checked.statusCode, 200)
    assert.equal(checked.json().webhooks.find((w) => w.repo === A.repo).status, 'error')
    const fixed = await fix()
    assert.equal(fixed.statusCode, 502, fixed.body)
    bodies.push(checked.body, fixed.body)
    delete hookStatus[A.repo]

    writeStatus[A.repo] = status
    const write = await fix()
    assert.equal(write.statusCode, 502, write.body)
    bodies.push(write.body)
    delete writeStatus[A.repo]
  }

  const rows = JSON.stringify(db.prepare('SELECT * FROM project_event').all())
  for (const secret of [WEBHOOK_SECRET, GITHUB_TOKEN]) {
    for (const body of bodies) assert.ok(!body.includes(secret), `a response carried a secret: ${body}`)
    assert.ok(!rows.includes(secret), 'a project_event row carried a secret')
    assert.ok(!logs.join('').includes(secret), 'a log line carried a secret')
  }
  assert.ok(logs.length > 0, 'the logger captured nothing — the log check would pass vacuously')
})
