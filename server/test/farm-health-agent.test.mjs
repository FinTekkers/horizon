// HZ-1056 metric 4 (API): GET /api/admin/farm-health carries the project
// agent's effective commit and whether it matches the deployed commit.
//   - farmd's agent block reaches the body as {state, commit, startedCommit,
//     deployedCommit, match, whatsapp, drainStartedAt, drainLimitS}, where
//     whatsapp is the WhatsApp concierge's own process (HZ-1055) or null;
//   - match is true only for a current agent on the deployed commit, never
//     while it drains, and is re-checked rather than trusted;
//   - with farmd down, or an older farmd with no agent key, agent is null;
//   - the agent's pid and any other key farmd sends never reach the body.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-health-agent-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL', 'ADMIN_EMAIL']) delete process.env[key]

const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const farmHealth = await import('../src/farmHealth.js')

const NOW = Date.parse('2026-12-18T10:00:00Z')
const DEPLOYED = '9715aeb3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6'
const OLDER = '0309ac14e2d3c4b5a6978877665544332211aabb'
const PID = 41233
const SECRET = 'FAKE_SECRET_hz1056'

const app = buildApp({ logger: false })
const admin = loginFixtureUser(auth, config, { email: config.ADMIN_EMAIL, name: 'Admin' })

const depsWith = (agent, { farmUp = true } = {}) => ({
  readFile: async () => '',
  statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 400, bavail: 380 }),
  execProbe: async () => ({ code: 0, stdout: '', timedOut: false }),
  farmFetch: async (path) => {
    if (!farmUp) throw new Error('farmd down')
    if (path !== '/farm/status') return null
    const status = { status: 'running', since: new Date(NOW - 3600_000).toISOString() }
    return agent === undefined ? status : { ...status, agent }
  },
  farmConfigured: () => true,
  vcpus: () => 4,
  uptime: () => 1000,
  now: () => NOW,
  activeRuns: () => [],
  liveDeploysSince: () => [],
  serverBootedAt: () => null,
  deployTargets: () => [],
  notDispatchedItems: () => [],
  designProjects: () => [],
  designRounds: () => [],
  serverFeatures: () => [],
  serverDefaultProvider: () => null,
  modelLimits: () => new Map(),
  lastRunByModel: () => new Map(),
})

const farmdAgent = (over = {}) => ({
  state: 'current',
  pid: PID,
  commit: DEPLOYED,
  started_commit: OLDER,
  deployed_commit: DEPLOYED,
  match: true,
  whatsapp: null,
  drain_started_at: null,
  drain_limit_s: 600,
  command: SECRET,
  ...over,
})

async function bodyFor(agent, opts) {
  await farmHealth.refreshFarmHealth(depsWith(agent, opts))
  const res = await app.inject({ method: 'GET', url: '/api/admin/farm-health', headers: { cookie: admin.cookie } })
  assert.equal(res.statusCode, 200, res.body)
  assert.ok(!res.body.includes(String(PID)), "the agent's pid reached the body")
  assert.ok(!res.body.includes(SECRET), 'an unlisted farmd key reached the body')
  return res.json()
}

test('an agent kept on unchanged code reads the deployed commit and matches', async () => {
  const { agent } = await bodyFor(farmdAgent())
  assert.deepEqual(agent, {
    state: 'current',
    commit: DEPLOYED,
    startedCommit: OLDER,
    deployedCommit: DEPLOYED,
    match: true,
    whatsapp: null,
    drainStartedAt: null,
    drainLimitS: 600,
  })
})

test('an agent behind the deploy, or draining, does not match', async () => {
  const behind = (await bodyFor(farmdAgent({ commit: OLDER, match: false }))).agent
  assert.equal(behind.match, false)
  assert.equal(behind.commit, OLDER)
  assert.equal(behind.deployedCommit, DEPLOYED)

  const draining = (await bodyFor(farmdAgent({ state: 'draining', commit: OLDER, match: false, drain_started_at: '2026-12-18T09:59:00+00:00' }))).agent
  assert.deepEqual([draining.state, draining.match, draining.drainStartedAt], ['draining', false, '2026-12-18T09:59:00+00:00'])

  // A match flag farmd got wrong is not passed on.
  assert.equal((await bodyFor(farmdAgent({ commit: OLDER, match: true }))).agent.match, false)
  assert.equal((await bodyFor(farmdAgent({ state: 'draining', match: true }))).agent.match, false)
})

test('the WhatsApp concierge is its own process, with its own commit and match', async () => {
  const concierge = { state: 'draining', pid: PID + 1, commit: OLDER, started_commit: OLDER, deployed_commit: DEPLOYED, match: true, command: SECRET }
  const { agent } = await bodyFor(farmdAgent({ whatsapp: concierge }))
  assert.equal(agent.match, true, 'the web agent matches on its own')
  assert.deepEqual(agent.whatsapp, { state: 'draining', commit: OLDER, startedCommit: OLDER, deployedCommit: DEPLOYED, match: false })
  const current = (await bodyFor(farmdAgent({ whatsapp: { ...concierge, state: 'current', commit: DEPLOYED } }))).agent
  assert.equal(current.whatsapp.match, true)
  assert.equal((await bodyFor(farmdAgent({ whatsapp: { state: SECRET } }))).agent.whatsapp, null)
})

test('farmd down, an older farmd with no agent key, or a malformed block reads null', async () => {
  assert.equal((await bodyFor(undefined)).agent, null)
  assert.equal((await bodyFor(farmdAgent(), { farmUp: false })).agent, null)
  assert.equal((await bodyFor(farmdAgent({ state: SECRET }))).agent, null)
  const badSha = (await bodyFor(farmdAgent({ commit: `${SECRET} rm -rf`, match: true }))).agent
  assert.deepEqual([badSha.commit, badSha.match], [null, false])
})

test('agentOf keeps only the allowlisted fields', () => {
  assert.deepEqual(Object.keys(farmHealth.agentOf(farmdAgent())).sort(), [
    'commit',
    'deployedCommit',
    'drainLimitS',
    'drainStartedAt',
    'match',
    'startedCommit',
    'state',
    'whatsapp',
  ])
  assert.equal(farmHealth.agentOf(null), null)
  assert.equal(farmHealth.toPublic({ agent: { state: 'current', pid: PID } }).agent.match, false)
})
