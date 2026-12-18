// HZ-1046 metric 3: Farm health's Agent models block, from fixture inputs.
//   - each dispatch chain rung reads skipped, limited, farm-off or ready, and
//     only the first ready rung is used now (criteria 5-7);
//   - farmd down or answering an error reads unknown, the chain still built
//     from the server's own view;
//   - only declared provider and model ids pass, and a reason farmd sends is
//     one of the fixed sentences or "off on farmd";
//   - the 10 / 30 / 20 caps and 100-character strings hold.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-health-models-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL']) delete process.env[key]

const { modelsOf, pubModels, FARM_REASON_OTHER, MUSE_OFF_REASON } = await import('../src/farmHealthModels.js')
const { REASON_LISTED_OFF } = await import('../../domain/js/providerRegistry.js')

const NOW = Date.parse('2026-12-16T10:00:00Z')
const SKIP_ON = { HORIZON_CHAIN_SKIP_UNAVAILABLE: '1' }
const farm = (states, extra = {}) => ({
  chainSkip: false,
  providers: Object.entries(states).map(([name, state]) => ({ name, state, reason: state === 'off' ? MUSE_OFF_REASON : null })),
  modelFallback: ['claude:claude-opus-5-5', 'claude:claude-sonnet-5-5', 'muse:muse-spark-1.3'],
  ...extra,
})
const rungs = (m) => m.dispatchChain.map((r) => [`${r.provider}:${r.model}`, r.state, r.usedNow])

test('criterion 5: muse off on the server with chain skip on reads skipped, and the first claude rung is used now', () => {
  const m = modelsOf(farm({ claude: 'on', muse: 'on' }), { env: { ...SKIP_ON, HORIZON_PROVIDERS_OFF: 'muse' }, nowMs: NOW })
  const muse = m.dispatchChain.filter((r) => r.provider === 'muse')
  assert.ok(muse.length > 0)
  for (const r of muse) assert.deepEqual([r.state, r.reason, r.usedNow], ['skipped', REASON_LISTED_OFF, false])
  const firstClaude = m.dispatchChain.find((r) => r.provider === 'claude')
  assert.equal(firstClaude.usedNow, true)
  assert.equal(m.dispatchChain.filter((r) => r.usedNow).length, 1)
  assert.deepEqual(m.chainSkip, { server: true, farm: false })
  assert.equal(m.providers.find((p) => p.name === 'muse').server.state, 'off')
})

test('criterion 6: muse off on farmd only, chain skip off on the server, reads farm-off', () => {
  const m = modelsOf(farm({ claude: 'on', muse: 'off' }), { env: {}, nowMs: NOW })
  for (const r of m.dispatchChain.filter((e) => e.provider === 'muse')) assert.deepEqual([r.state, r.reason], ['farm-off', MUSE_OFF_REASON])
  const muse = m.providers.find((p) => p.name === 'muse')
  assert.deepEqual(muse.farm, { state: 'off', reason: MUSE_OFF_REASON })
  assert.deepEqual(muse.server, { state: 'on', reason: null })
  assert.equal(m.modelFallback.find((e) => e.provider === 'muse').state, 'farm-off')
  assert.equal(m.modelFallback.find((e) => e.provider === 'claude').state, 'ready')
})

test('criterion 7: an active usage limit shows its reset; the rung reads limited and the next ready one is used now', () => {
  const reset = NOW + 2 * 60 * 60 * 1000
  const limits = new Map([['claude-opus-5-5', reset], ['claude-sonnet-5-5', NOW - 1000]])
  const m = modelsOf(farm({ claude: 'on', muse: 'on' }), { env: {}, limits, nowMs: NOW })
  const opus = m.providers[0].models.find((x) => x.id === 'claude-opus-5-5')
  assert.equal(opus.limitedUntil, new Date(reset).toISOString())
  assert.equal(m.providers[0].models.find((x) => x.id === 'claude-sonnet-5-5').limitedUntil, null, 'a past reset is no limit')
  assert.deepEqual(rungs(m), [
    ['claude:claude-opus-5-5', 'limited', false],
    ['muse:muse-spark-1.3', 'ready', true],
    ['claude:claude-sonnet-5-5', 'ready', false],
  ])
  assert.equal(m.dispatchChain[0].until, new Date(reset).toISOString())
})

test('skipped wins over limited, limited over farm-off; every rung off means none is used now', () => {
  const limits = new Map([['muse-spark-1.3', NOW + 60_000], ['claude-opus-5-5', NOW + 60_000]])
  const m = modelsOf(farm({ claude: 'off', muse: 'off' }), { env: { ...SKIP_ON, HORIZON_PROVIDERS_OFF: 'claude' }, limits, nowMs: NOW })
  assert.deepEqual(rungs(m), [
    ['claude:claude-opus-5-5', 'skipped', false],
    ['muse:muse-spark-1.3', 'limited', false],
    ['claude:claude-sonnet-5-5', 'skipped', false],
  ])
})

test('the models table: default, selectable and last ran, by provider and model', () => {
  const lastRun = new Map([['muse:muse-spark-1.3', '2026-12-16T09:02:00.000Z'], ['claude:muse-spark-1.3', '2026-12-01T00:00:00.000Z']])
  const m = modelsOf(farm({ claude: 'on', muse: 'on' }), { env: {}, lastRun, nowMs: NOW })
  const claude = m.providers.find((p) => p.name === 'claude')
  const muse = m.providers.find((p) => p.name === 'muse')
  assert.deepEqual(claude.models.filter((x) => x.default).map((x) => x.id), ['claude-opus-5-5'])
  assert.deepEqual(muse.models.filter((x) => x.default).map((x) => x.id), ['muse-spark-1.3-contributor'])
  assert.equal(claude.models.find((x) => x.id === 'claude-sonnet-5').selectable, false)
  assert.equal(muse.models.find((x) => x.id === 'muse-spark-1.3').lastRanAt, '2026-12-16T09:02:00.000Z')
  assert.ok(claude.models.every((x) => x.lastRanAt === null))
})

test('farmd down, an error body or an older farmd read unknown; the chain still comes from the server', () => {
  for (const raw of [null, { error: 'providers unavailable' }, { status: 'running' }]) {
    const m = modelsOf(raw, { env: {}, nowMs: NOW })
    assert.equal(m.status, 'unknown')
    assert.equal(m.chainSkip.farm, null)
    assert.deepEqual(m.modelFallback, [])
    assert.ok(m.providers.every((p) => p.farm.state === null && p.farm.reason === null))
    assert.ok(m.dispatchChain.length > 0)
    assert.equal(m.dispatchChain[0].usedNow, true)
    assert.equal(pubModels(m).status, 'unknown')
  }
})

test("undeclared ids are dropped and farmd's own reason text never passes", () => {
  const raw = farm(
    { claude: 'on' },
    {
      providers: [
        { name: 'claude', state: 'on', reason: null },
        { name: 'muse', state: 'off', reason: 'Muse is off: /home/ubuntu/bin/muse is missing' },
        { name: 'ghost', state: 'off', reason: MUSE_OFF_REASON },
      ],
      modelFallback: ['claude:claude-opus-5-5', 'claude:not-a-model', 'ghost:x', 'nocolon', 42, 'muse:muse-spark-1.1'],
    },
  )
  const m = modelsOf(raw, { env: {}, nowMs: NOW })
  assert.deepEqual(m.providers.map((p) => p.name), ['claude', 'muse'])
  assert.deepEqual(m.providers[1].farm, { state: 'off', reason: FARM_REASON_OTHER })
  assert.deepEqual(m.modelFallback.map((e) => `${e.provider}:${e.model}`), ['claude:claude-opus-5-5', 'muse:muse-spark-1.1'])
  assert.ok(!JSON.stringify(pubModels(m)).includes('/home/'))
})

test('caps: 10 providers, 30 models, 20 chain rungs, 30 fallback entries, 100-character strings', () => {
  const long = 'x'.repeat(300)
  const m = modelsOf(farm({ claude: 'on' }, { modelFallback: Array.from({ length: 45 }, () => 'claude:claude-opus-5-5') }), { env: {}, nowMs: NOW })
  assert.equal(m.modelFallback.length, 30)
  const provider = { name: 'claude', label: long, farm: { state: 'on', reason: null }, server: { state: 'on', reason: null }, models: Array.from({ length: 40 }, () => ({ id: 'claude-opus-5-5', label: long })) }
  const rung = { provider: 'claude', model: 'claude-opus-5-5', label: long, state: 'ready', reason: null, until: null, usedNow: false }
  const pub = pubModels({
    ...m,
    providers: Array.from({ length: 12 }, () => provider),
    dispatchChain: Array.from({ length: 25 }, () => rung),
    modelFallback: Array.from({ length: 40 }, () => ({ provider: 'claude', model: 'claude-opus-5-5', label: long, state: 'ready' })),
  })
  assert.equal(pub.providers.length, 10)
  assert.equal(pub.providers[0].models.length, 30)
  assert.equal(pub.dispatchChain.length, 20)
  assert.equal(pub.modelFallback.length, 30)
  assert.equal(pub.providers[0].label.length, 100)
  assert.equal(pub.providers[0].models[0].label.length, 100)
  assert.equal(pub.dispatchChain[0].label.length, 100)
})

test('pubModels copies named keys only, and a planted value in a known key does not pass', () => {
  const m = modelsOf(farm({ claude: 'on', muse: 'on' }), { env: {}, nowMs: NOW })
  const planted = {
    ...m,
    secret: 'S',
    chainSkip: { ...m.chainSkip, env: 'S' },
    dispatchChain: m.dispatchChain.map((r) => ({ ...r, reason: 'PLANTED', until: 'PLANTED', state: 'PLANTED', extra: 'S' })),
    providers: m.providers.map((p) => ({ ...p, farm: { state: 'off', reason: 'PLANTED' }, path: 'S' })),
  }
  const pub = pubModels(planted)
  const text = JSON.stringify(pub)
  assert.ok(!text.includes('PLANTED') && !text.includes('"S"'))
  assert.deepEqual(Object.keys(pub).sort(), ['chainSkip', 'dispatchChain', 'modelFallback', 'providers', 'status'])
  assert.deepEqual(pubModels(m), m, 'a clean snapshot copies through unchanged')
})

test('R9: lastRunByModel reads real step_run rows: the newest done time per provider and model, as ISO', async () => {
  const { db } = await import('../src/db.js')
  const store = await import('../src/store.js')
  db.prepare("INSERT INTO work_item (id, title, priority, cursor) VALUES ('HZ-9001', 'Last ran', 'Medium', 3)").run()
  const run = db.prepare("INSERT INTO step_run (item_id, step_index, agent, status, provider, model, ended_at) VALUES ('HZ-9001', 3, 'eng', ?, ?, ?, ?)")
  run.run('done', 'claude', 'claude-opus-5-5', '2026-12-16 09:00:00')
  run.run('done', 'claude', 'claude-opus-5-5', '2026-12-16 10:02:00')
  run.run('cancelled', 'claude', 'claude-opus-5-5', '2026-12-16 11:00:00')
  run.run('done', 'muse', 'muse-spark-1.3', '2026-12-15 08:00:00')
  run.run('done', 'claude', null, '2026-12-16 12:00:00')
  const last = store.lastRunByModel()
  assert.deepEqual(Object.fromEntries(last), {
    'claude:claude-opus-5-5': '2026-12-16T10:02:00.000Z',
    'muse:muse-spark-1.3': '2026-12-15T08:00:00.000Z',
  })
  const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_step_run_model_done'").get()
  assert.equal(index?.name, 'idx_step_run_model_done')
})
