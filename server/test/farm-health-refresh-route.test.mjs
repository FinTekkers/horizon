// HZ-1139: POST /api/test/farm-health-refresh — a fresh Farm health reading
// on demand (spec 47 calls it instead of waiting for the loop's next timed
// one), registered only with the test hooks on.
//   - 200 {ok:true}, with the reading already cached when the response arrives;
//   - a collection already in flight does not overwrite the new reading;
//   - no session gives 401; a thrown collection gives 500 {error}.
// No loop runs here: every collection in these tests is explicit, through
// stubbed farm-health deps.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-health-refresh-')), 'test.db')
process.env.HORIZON_TEST_HOOKS = '1'
for (const key of ['FARM_HOME', 'FARM_URL', 'ADMIN_EMAIL']) delete process.env[key]

const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const farmHealth = await import('../src/farmHealth.js')

assert.equal(config.TEST_HOOKS_ENABLED, true)

const app = buildApp({ logger: false })
await app.ready()
after(() => app.close())
const { cookie } = loginFixtureUser(auth, config)

const NOW_OLD = Date.parse('2026-12-01T10:00:00Z')
const NOW_NEW = Date.parse('2026-12-27T10:00:00Z')
const URL = '/api/test/farm-health-refresh'

// Every dep collectOnce reads, answering cheap fixed values. `overrides`
// replaces individual deps per test.
function baseStub(overrides = {}) {
  return {
    now: () => NOW_NEW,
    deployTargets: () => [],
    readFile: async () => '',
    statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 400, bavail: 380 }),
    execProbe: async () => ({ code: 0, stdout: '', timedOut: false }),
    farmFetch: async () => {
      throw new Error('no farm in this test')
    },
    farmConfigured: () => false,
    vcpus: () => 4,
    uptime: () => 100,
    activeRuns: () => [],
    liveDeploysSince: () => [],
    serverBootedAt: () => null,
    notDispatchedItems: () => [],
    designProjects: () => [],
    designRounds: () => [],
    serverFeatures: () => ({}),
    serverDefaultProvider: () => null,
    modelLimits: () => [],
    lastRunByModel: () => ({}),
    fullSuiteRuns: () => [],
    mainBranches: () => [],
    ...overrides,
  }
}

// The route collects with defaultDeps, so stubbing the route's view means
// stubbing defaultDeps itself. Restored after each test; node --test runs
// this file in its own process, so no other file can observe the swap.
function stubDefaultDeps(overrides = {}) {
  const saved = {}
  for (const [key, value] of Object.entries(baseStub(overrides))) {
    saved[key] = farmHealth.defaultDeps[key]
    farmHealth.defaultDeps[key] = value
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) farmHealth.defaultDeps[key] = value
  }
}

test('the route collects once now and answers after the fresh reading is cached', async () => {
  const restore = stubDefaultDeps()
  try {
    const res = await app.inject({ method: 'POST', url: URL, payload: {}, headers: { cookie } })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
    assert.equal(farmHealth.getFarmHealth().collectedAt, new Date(NOW_NEW).toISOString())
  } finally {
    restore()
  }
})

test('a collection already in flight does not overwrite the new reading', async () => {
  const restore = stubDefaultDeps()
  try {
    // The in-flight collection is released by a timer, so it is still
    // running when the route starts: the route must wait for it, then
    // collect its own reading after it. (A release before the route starts
    // would only make this pass vacuously, never fail it.)
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const timer = setTimeout(release, 200)
    try {
      const slow = farmHealth.refreshFarmHealth(baseStub({ now: () => NOW_OLD, readFile: async () => gate.then(() => '') }))
      const res = await app.inject({ method: 'POST', url: URL, payload: {}, headers: { cookie } })
      await slow
      assert.equal(res.statusCode, 200)
      assert.equal(farmHealth.getFarmHealth().collectedAt, new Date(NOW_NEW).toISOString())
    } finally {
      clearTimeout(timer)
    }
  } finally {
    restore()
  }
})

test('no session gives 401', async () => {
  const res = await app.inject({ method: 'POST', url: URL, payload: {} })
  assert.equal(res.statusCode, 401)
})

test('a thrown collection gives 500 {error}', async () => {
  const restore = stubDefaultDeps({
    now: () => {
      throw new Error('clock gone')
    },
  })
  try {
    const res = await app.inject({ method: 'POST', url: URL, payload: {}, headers: { cookie } })
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: 'clock gone' })
  } finally {
    restore()
  }
})
