// HZ-1024: with HORIZON_CHAIN_SKIP_UNAVAILABLE set, stepChain() drops every
// provider domain/js/providerRegistry.js reads off (HORIZON_PROVIDERS_OFF), and
// logs each skip once. None left pauses the item before any run is written.
// Unset, nothing changes. The farm is a stubbed fetch and the clock is
// node:test's mock.timers, as in orchestrator-usage-limit.test.mjs.

import { test, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-chain-skip-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_QUEUE_TIMEOUT_MS = String(30 * 86_400_000)
process.env.FARM_STEP_TIMEOUT_MS = String(30 * 86_400_000)

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { IMPLEMENT_STEP_INDEX, DEPLOY_STEP_INDEX, ACCEPT_GATE_INDEX, EXECUTE_STEP_INDEX, PREFLIGHT_STEP_INDEX } = await import('../../domain/js/lifecycle.js')
const orchestrator = await import('../src/orchestrator.js')
const { REASON } = await import('../../domain/js/reasons.js')
const { FALLBACK_CHAIN } = await import('../../domain/js/providers.js')
const { pauseReason } = await import('../../ui/src/domain/pauseReason.js')

store.purgeDemoItems()

const NOW = Date.parse('2026-12-08T12:00:00Z')
const HOUR = 3_600_000
const SKIP_ENV = 'HORIZON_CHAIN_SKIP_UNAVAILABLE'
const OFF_ENV = 'HORIZON_PROVIDERS_OFF'
const PLANTED = { FARM_MUSE_BIN: '/tmp/hz1024-secret-bin', GITHUB_TOKEN: 'ghp_hz1024dummytoken' }

const dispatched = []
globalThis.fetch = async (url, opts) => {
  if (String(url).endsWith('/steps/run')) dispatched.push(JSON.parse(opts.body))
  return { ok: true, json: async () => ({}) }
}

let warnings = []
beforeEach(() => {
  delete process.env[SKIP_ENV]
  delete process.env[OFF_ENV]
  warnings = []
  mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
})
afterEach(() => {
  mock.restoreAll()
  mock.timers.reset()
  delete process.env[SKIP_ENV]
  delete process.env[OFF_ENV]
  for (const name of Object.keys(PLANTED)) delete process.env[name]
})

function setEnv(skip, off) {
  if (skip === undefined) delete process.env[SKIP_ENV]
  else process.env[SKIP_ENV] = skip
  if (off === undefined) delete process.env[OFF_ENV]
  else process.env[OFF_ENV] = off
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

function newItem(id, cursor = IMPLEMENT_STEP_INDEX, choices = null, kind = 'change') {
  db.prepare('INSERT INTO work_item (id, title, priority, cursor, kind, provider_choices_json) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    `Chain skip ${id}`,
    'Medium',
    cursor,
    kind,
    choices ? JSON.stringify(choices) : null,
  )
  db.prepare('DELETE FROM model_limit').run()
  return store.getItem(id)
}

const activeRun = (id) => db.prepare("SELECT * FROM step_run WHERE item_id = ? AND status = 'active'").get(id)
const runs = (id) => db.prepare('SELECT * FROM step_run WHERE item_id = ? ORDER BY id').all(id)
const sent = (id) => dispatched.filter((d) => d.item.id === id)
// The board's item view: getItem's row carries no events, this one does.
const viewOf = (id) => store.listItems().find((it) => it.id === id)
const skipLines = () => warnings.filter((w) => w.startsWith('chain skip:'))
const entryOf = (key) => ({ provider: key.slice(0, key.indexOf(':')), model: key.slice(key.indexOf(':') + 1) })
const keys = (chain) => chain.map((e) => `${e.provider}:${e.model}`)

function limitActive(id) {
  const run = activeRun(id)
  const resetAt = new Date(Date.now() + HOUR).toISOString()
  return orchestrator.failFarmRun(run.id, `429 quota exhausted until ${resetAt}`, REASON.USAGE_LIMITED, null, { ...entryOf(run.runs_on), reset_at: resetAt })
}

test('metric 1: flag set, Muse off, "Runs on" claude, every model usage-limited — starts on claude, never calls Muse, logs one skip', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  setEnv('1', 'muse')
  Object.assign(process.env, PLANTED)
  newItem('CS-1', IMPLEMENT_STEP_INDEX, { [IMPLEMENT_STEP_INDEX]: 'claude' })
  orchestrator.kick('CS-1')
  await settle()
  while (activeRun('CS-1')) {
    limitActive('CS-1')
    await settle()
  }

  const ranOn = runs('CS-1').map((r) => r.runs_on)
  assert.match(ranOn[0], /^claude:/, 'the owner’s "Runs on" goes first')
  assert.equal(ranOn.filter((k) => k === 'muse:muse-spark-1.3').length, 0, 'zero calls to Muse')
  assert.ok(ranOn.length >= 2, 'the usage-limit fallback really ran')
  assert.equal(sent('CS-1').length, ranOn.length)
  assert.ok(store.getItem('CS-1').usage_wait_until, 'every model it may run on is limited: it waits')

  const lines = skipLines()
  assert.equal(lines.length, 1, `exactly one skip line, got ${JSON.stringify(lines)}`)
  assert.match(lines[0], /skipped muse \(listed in HORIZON_PROVIDERS_OFF\)/)
  // Guardrail 4: env variable names only — no planted value, no path.
  for (const value of Object.values(PLANTED)) assert.ok(!lines[0].includes(value), `skip line leaks ${value}`)
  assert.ok(!lines[0].includes('/'), 'skip line names no path')
  // Guardrail 2: a skip is only logged — no item event.
  const events = db.prepare('SELECT text FROM event WHERE item_id = ?').all('CS-1').map((e) => e.text)
  assert.ok(!events.some((t) => /skip|muse/i.test(t)), `no event names the skip: ${JSON.stringify(events)}`)
  assert.equal(store.getItem('CS-1').paused, false)
  orchestrator.cancel('CS-1')
})

test('metric 2: flag unset, Muse off, "Runs on" Muse — the chain is today’s fallbackChain, Muse first, no skip lines', () => {
  setEnv(undefined, 'muse')
  const item = newItem('CS-2', IMPLEMENT_STEP_INDEX, { [IMPLEMENT_STEP_INDEX]: 'muse:muse-spark-1.3' })
  assert.deepEqual(orchestrator.stepChain(item, IMPLEMENT_STEP_INDEX), FALLBACK_CHAIN)
  assert.equal(FALLBACK_CHAIN[0].provider, 'muse')
  assert.deepEqual(skipLines(), [])
})

test('guardrail 1: flag unset, Muse off, no "Runs on" — the default chain is the same as with both unset', () => {
  for (const [id, cursor] of [
    ['CS-G1', IMPLEMENT_STEP_INDEX],
    ['CS-G1D', DEPLOY_STEP_INDEX],
  ]) {
    const item = newItem(id, cursor)
    setEnv(undefined, undefined)
    const baseline = orchestrator.stepChain(item, cursor)
    setEnv(undefined, 'muse')
    assert.deepEqual(orchestrator.stepChain(item, cursor), baseline, id)
  }
  assert.deepEqual(skipLines(), [])
})

test('metric 3: flag set, every provider on — the same chain as with the flag unset', () => {
  const cases = [
    ['CS-3a', IMPLEMENT_STEP_INDEX, null],
    ['CS-3b', IMPLEMENT_STEP_INDEX, { [IMPLEMENT_STEP_INDEX]: 'claude' }],
    ['CS-3c', IMPLEMENT_STEP_INDEX, { [IMPLEMENT_STEP_INDEX]: 'muse:muse-spark-1.3' }],
    ['CS-3d', DEPLOY_STEP_INDEX, null],
  ]
  for (const [id, cursor, choices] of cases) {
    const item = newItem(id, cursor, choices)
    setEnv(undefined, undefined)
    const unset = orchestrator.stepChain(item, cursor)
    setEnv('1', undefined)
    assert.deepEqual(orchestrator.stepChain(item, cursor), unset, id)
    setEnv('1', 'nonesuch')
    assert.deepEqual(orchestrator.stepChain(item, cursor), unset, `${id}: an unknown name is on`)
  }
  assert.deepEqual(skipLines(), [])
})

test('metric 4: every entry off, or a providerLocked step’s one provider off — stepChain throws, never returns []', () => {
  setEnv('1', 'claude,muse')
  const all = newItem('CS-4a')
  assert.throws(
    () => orchestrator.stepChain(all, IMPLEMENT_STEP_INDEX),
    (err) => {
      assert.ok(err instanceof orchestrator.ProvidersUnavailableError)
      assert.deepEqual([...new Set(err.skipped.map((s) => s.entry.provider))].sort(), ['claude', 'muse'])
      assert.equal(err.skipped.length, 3, 'every chain entry is named')
      assert.match(err.message, /claude/)
      assert.match(err.message, /muse/)
      return true
    },
  )

  setEnv('1', 'claude')
  const locked = newItem('CS-4b', DEPLOY_STEP_INDEX)
  assert.throws(
    () => orchestrator.stepChain(locked, DEPLOY_STEP_INDEX),
    (err) => {
      assert.ok(err instanceof orchestrator.ProvidersUnavailableError)
      assert.deepEqual(err.skipped.map((s) => s.entry.provider), ['claude'], 'the locked step never reaches another provider')
      assert.match(err.message, /claude/)
      return true
    },
  )
})

test('metric 4: the same two cases through kick() — paused, no run, no dispatch, and the banner names the reason', async () => {
  for (const [id, cursor, off] of [
    ['CS-5a', IMPLEMENT_STEP_INDEX, 'claude,muse'],
    ['CS-5b', DEPLOY_STEP_INDEX, 'claude'],
  ]) {
    setEnv('1', off)
    newItem(id, cursor)
    orchestrator.kick(id)
    await settle()
    const item = viewOf(id)
    assert.equal(item.paused, true, `${id} pauses`)
    assert.equal(runs(id).length, 0, `${id}: no step_run row`)
    assert.equal(sent(id).length, 0, `${id}: no provider call`)
    const why = pauseReason(item)
    assert.equal(why.category, REASON.PROVIDERS_UNAVAILABLE, `${id}: ${JSON.stringify(why)}`)
    assert.equal(why.label, 'No provider this box can run')

    // A second kick of the paused item writes nothing more.
    const events = item.events.length
    orchestrator.kick(id)
    await settle()
    assert.equal(runs(id).length, 0)
    assert.equal(viewOf(id).events.length, events)
  }
})

test('metric 4: flag set, every provider off — gate, job and code-run steps dispatch as they do today', async () => {
  const outcome = (id) => {
    const item = viewOf(id)
    return { runs: runs(id).length, paused: item.paused, held: item.events.some((e) => e.text.includes(`(${REASON.PROVIDERS_UNAVAILABLE})`)) }
  }
  for (const [name, cursor, kind] of [
    ['gate', ACCEPT_GATE_INDEX, 'change'],
    ['job', EXECUTE_STEP_INDEX, 'task'],
    ['code-run', PREFLIGHT_STEP_INDEX, 'task'],
  ]) {
    setEnv(undefined, undefined)
    newItem(`CS-6-${name}-today`, cursor, null, kind)
    orchestrator.kick(`CS-6-${name}-today`)
    await settle()
    const today = outcome(`CS-6-${name}-today`)

    setEnv('1', 'claude,muse')
    newItem(`CS-6-${name}`, cursor, null, kind)
    orchestrator.kick(`CS-6-${name}`)
    await settle()
    const skipped = outcome(`CS-6-${name}`)
    assert.equal(skipped.held, false, `${name}: never held for providers`)
    assert.deepEqual(skipped, today, `${name}: the same as with the flag unset`)
    orchestrator.cancel(`CS-6-${name}-today`)
    orchestrator.cancel(`CS-6-${name}`)
  }
  assert.deepEqual(skipLines(), [])
})
