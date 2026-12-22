// HZ-1021 metrics 1 and 2 and guardrail 4: Farm health's feature rows.
//   - with every feature's detection stubbed, the body has exactly one row per
//     registry entry: state on or off, a non-empty reason, the switch name and
//     its home, and never a switch's value;
//   - a farmd body with no features array, an error body or a rejected fetch
//     reads off for farmd's rows, "farmd did not answer";
//   - with no FARM_URL, /farm/features is never fetched;
//   - everything but `features` matches the baseline captured on 268b9d40,
//     before the registry existed, field for field.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-health-features-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL']) delete process.env[key]

const farmHealth = await import('../src/farmHealth.js')
const { FEATURES, FEATURE_HOMES, entriesFor } = await import('../../domain/js/features.js')
const { stubDeps, STATUS_READING, DESIGN_READING } = await import('./helpers/farmHealthStubDeps.mjs')

const BASELINE = JSON.parse(readFileSync(new URL('./fixtures/farm-health-baseline.json', import.meta.url), 'utf8'))
const SENTINEL = 'LEAKCHECK_9f3'
const HOMES = Object.values(FEATURE_HOMES)

const farmdRows = (state = 'on') => ({
  features: entriesFor('farmd').map((f) => ({ id: f.id, state, reason: `stubbed ${state}` })),
  detectedAt: '2026-12-07T09:59:00Z',
})
const serverStates = (state = 'on') => Object.fromEntries(entriesFor('server').map((f) => [f.id, { state, reason: `stubbed ${state}` }]))
const paths = (features) => ({ '/farm/status': STATUS_READING, '/farm/design': DESIGN_READING, '/farm/features': features })
const publicBody = async (deps) => farmHealth.toPublic(await farmHealth.collectOnce(deps))

const savedEnv = Object.fromEntries(FEATURES.map((f) => [f.switch, process.env[f.switch]]))
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

test('metric 1: one read-only row per registry entry, each with a state, a reason, the switch and its home, and no switch value', async () => {
  for (const f of FEATURES) process.env[f.switch] = SENTINEL
  for (const state of ['on', 'off']) {
    const body = await publicBody(stubDeps({ farmPaths: paths(farmdRows(state)), serverFeatures: () => serverStates(state) }))
    assert.deepEqual(body.features.map((r) => r.id), FEATURES.map((f) => f.id))
    for (const [i, row] of body.features.entries()) {
      const f = FEATURES[i]
      assert.equal(row.state, state)
      assert.equal(row.reason, `stubbed ${state}`)
      assert.equal(row.switch, f.switch)
      assert.equal(row.home, f.home)
      assert.ok(HOMES.includes(row.home))
      assert.ok(!row.reason.includes('/home/') && !row.reason.includes('FARM_HOME'))
    }
    assert.ok(!JSON.stringify(body).includes(SENTINEL), 'a switch value reached the body')
  }
})

test('metric 1: a stubbed farm entry and server entry each get their own row', () => {
  const manifest = [
    { id: 'farm_one', name: 'Farm one', process: 'farmd', switch: 'FARM_ONE', home: FEATURE_HOMES.farmd, offState: 'fallback', requiresSwitch: false, whenOff: 'x' },
    { id: 'server_one', name: 'Server one', process: 'server', switch: 'SERVER_ONE', home: FEATURE_HOMES.server, offState: 'hidden', requiresSwitch: true, whenOff: 'y' },
  ]
  const rows = farmHealth.featuresOf(
    { features: [{ id: 'farm_one', state: 'on', reason: 'drawing with `studio`' }, { id: 'stranger', state: 'on', reason: 'ignored' }] },
    { server_one: { state: 'off', reason: '`SERVER_ONE` is not set' } },
    manifest,
  )
  assert.deepEqual(
    rows.map((r) => [r.id, r.state, r.reason, r.switch, r.home]),
    [
      ['farm_one', 'on', 'drawing with `studio`', 'FARM_ONE', FEATURE_HOMES.farmd],
      ['server_one', 'off', '`SERVER_ONE` is not set', 'SERVER_ONE', FEATURE_HOMES.server],
    ],
  )
})

test('metric 1: a farmd body with no features array, an error body or a rejected fetch reads off, farmd did not answer', async () => {
  const bodies = { 'status-shaped': STATUS_READING, error: { error: 'features unavailable' }, rejected: undefined }
  for (const [name, features] of Object.entries(bodies)) {
    const farmPaths = features === undefined ? { '/farm/status': STATUS_READING, '/farm/design': DESIGN_READING } : paths(features)
    const body = await publicBody(stubDeps({ farmPaths }))
    const farmd = body.features.filter((r) => r.process === 'farmd')
    assert.equal(farmd.length, entriesFor('farmd').length, name)
    for (const row of farmd) assert.deepEqual([row.state, row.reason], ['off', farmHealth.REASON_FARMD_SILENT], name)
  }
})

test('metric 2: with no FARM_URL, /farm/features is never fetched and farmd rows read off', async () => {
  const calls = []
  const body = await publicBody(stubDeps({ calls, farmConfigured: () => false }))
  assert.deepEqual(calls, [])
  for (const row of body.features.filter((r) => r.process === 'farmd')) assert.equal(row.reason, farmHealth.REASON_FARMD_SILENT)
})

test('metric 2: with no new env set, everything but features matches the pre-registry baseline field for field', async () => {
  for (const f of FEATURES) delete process.env[f.switch]
  for (const farmPaths of [paths(farmdRows()), { '/farm/status': STATUS_READING, '/farm/design': DESIGN_READING }]) {
    // HZ-1023: `provider` is newer than the baseline too; unset, it holds no notes.
    // HZ-1046: so are `models`, each service's `installed` and the design
    // block's `tools` and `studio`; a farmd that sends none leaves them null.
    // HZ-1058: so is `agentReplies`; a farmd that sends none leaves it null.
    // HZ-1056: and `agent`, null from a farmd that sends no agent block.
    // HZ-1078: and the check tile's `unthrottled24h`, null with no farmd count.
    // HZ-1084: and `fullSuiteRuns`, empty before the first daily full run.
    // HZ-1057: and `agentTurnCauses`, null when farmd sends no counts.
    // HZ-1074: and `mainBranches`, empty with no connected GitHub repo.
    const { features, provider, models, agentReplies, agent, fullSuiteRuns, agentTurnCauses, mainBranches, ...rest } = await publicBody(
      stubDeps({ farmPaths }),
    )
    const { tools, studio, ...design } = rest.design
    const { unthrottled24h, ...checks } = rest.capacity.checks
    const capacity = { ...rest.capacity, checks }
    assert.deepEqual({ ...rest, capacity, design, services: rest.services.map(({ installed, ...s }) => s) }, BASELINE)
    assert.equal(unthrottled24h, null)
    assert.ok(rest.services.every((s) => s.installed === true))
    assert.deepEqual([tools, studio], [null, null])
    assert.equal(agentTurnCauses, null)
    assert.equal(models.status, 'unknown')
    assert.equal(agent, null)
    assert.deepEqual(provider, { notes: [] })
    assert.equal(agentReplies, null)
    assert.deepEqual(fullSuiteRuns, [])
    assert.deepEqual(mainBranches, [])
    assert.ok(Array.isArray(features) && features.length === FEATURES.length)
  }
})
