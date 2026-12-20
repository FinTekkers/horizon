// HZ-1084: the daily full run (fullSuiteRun.js). Item checks run only the
// suites their diff can affect; once a day, off-peak, main runs every suite
// through farm/validate.py --full-suite, and a red run reaches Farm health's
// payload with the failed suites and the merges since the last green run.
// It never competes with item checks: it starts only in the window, only
// when no check slot is held or waited for, and at most once per window.
//
// Every external dependency is a stub on `deps`; globalThis.fetch throws.

import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-full-suite-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL', 'FULL_SUITE_RUN', 'FULL_SUITE_WINDOW_UTC']) delete process.env[key]

const realFetch = globalThis.fetch
globalThis.fetch = () => {
  throw new Error('test reached the network: stub this dependency')
}
after(() => {
  globalThis.fetch = realFetch
})

const fsr = await import('../src/fullSuiteRun.js')
const store = await import('../src/store.js')
const farmHealth = await import('../src/farmHealth.js')
const { db } = await import('../src/db.js')

const REPO = 'FinTekkers/horizon'
const MAIN = '1aa9f9ec'.repeat(5)
const GREEN = '01c4d2a7'.repeat(5)
// 03:00 UTC: inside the default 02-05 window.
const IN_WINDOW = Date.UTC(2026, 11, 20, 3, 0, 0)
const OUT_OF_WINDOW = Date.UTC(2026, 11, 20, 14, 0, 0)
const FREE = { checks: { limit: 2, busy: 0, holders: [], waiting: [] } }
const ORIGINAL_DEPS = { ...fsr.deps }

let spawns
let status
let result

function validateResult(body, code = 1) {
  return { code, stdout: `${JSON.stringify(body)}\n`, stderr: '', timedOut: false }
}

beforeEach(() => {
  db.prepare('DELETE FROM full_suite_run').run()
  fsr.resetForTest()
  delete process.env.FULL_SUITE_RUN
  spawns = []
  status = FREE
  result = validateResult({ ok: true, failed_suites: [], merges: [] }, 0)
  Object.assign(fsr.deps, ORIGINAL_DEPS, {
    repos: () => [REPO],
    checkCommands: () => ({ install: 'npm ci', test: 'npm test --silent\npython -m pytest -q', lint: null, e2e: 'npm run test:e2e', screenshots: null }),
    mainSha: async () => MAIN,
    farmStatus: async () => status,
    forbidden: () => ['/srv/checkouts/horizon'],
    spawn: async (args, opts) => {
      spawns.push({ args, opts })
      return result
    },
  })
})

const tick = (at = IN_WINDOW) => fsr.tick(null, { now: () => at })
const rows = () => db.prepare('SELECT * FROM full_suite_run ORDER BY id').all()

test('metric 4: a failing full run stores its failed suites and merges, and Farm health returns them', async () => {
  const green = store.startFullSuiteRun({ repo: REPO, mainSha: GREEN, startedAt: '2026-12-19 03:00:00' })
  store.finishFullSuiteRun(green, { outcome: 'pass', seconds: 1400 })
  result = validateResult({
    ok: false,
    reason: 'checks_failed',
    detail: 'npm test failed',
    failed_suites: ['e2e', 'pytest'],
    merges: [{ sha: MAIN, subject: 'HZ-1047: Record tokens' }],
  })

  const outcome = await tick()
  assert.deepEqual(outcome, { repo: REPO, outcome: 'fail' })

  assert.equal(spawns.length, 1)
  const { args, opts } = spawns[0]
  assert.deepEqual(args.slice(0, 3), ['-m', 'farm.validate', REPO])
  assert.match(args[3], /^full-20261220-[0-9a-f]{6}$/)
  assert.equal(args[4], MAIN)
  for (const flag of ['--full-suite', '--no-wait']) assert.ok(args.includes(flag), flag)
  assert.equal(args[args.indexOf('--log-since') + 1], GREEN)
  assert.deepEqual(JSON.parse(args[args.indexOf('--check-commands') + 1]).test, 'npm test --silent\npython -m pytest -q')
  assert.equal(args[args.indexOf('--forbid') + 1], '/srv/checkouts/horizon')
  assert.equal(opts.timeoutMs, fsr.RUN_TIMEOUT_MS)

  const stored = rows().at(-1)
  assert.equal(stored.outcome, 'fail')
  assert.deepEqual(JSON.parse(stored.failed_suites), ['e2e', 'pytest'])
  assert.deepEqual(JSON.parse(stored.merges), [{ sha: MAIN, subject: 'HZ-1047: Record tokens' }])

  // Farm health reads the store through its default deps.
  const latest = farmHealth.defaultDeps.fullSuiteRuns()
  const body = farmHealth.toPublic({ fullSuiteRuns: latest })
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/
  const [run] = body.fullSuiteRuns
  assert.equal(body.fullSuiteRuns.length, 1)
  assert.match(run.finishedAt, iso)
  assert.match(run.lastGreen.finishedAt, iso)
  assert.deepEqual({ ...run, finishedAt: null, lastGreen: { ...run.lastGreen, finishedAt: null } }, {
    repo: REPO,
    outcome: 'fail',
    mainSha: MAIN,
    finishedAt: null,
    failedSuites: ['e2e', 'pytest'],
    lastGreen: { mainSha: GREEN, finishedAt: null },
    mergesSinceGreen: [{ sha: MAIN, subject: 'HZ-1047: Record tokens' }],
  })
  assert.ok(!JSON.stringify(body).includes('npm test failed'), 'the detail stays out of the payload')
})

test('metric 4: with no run yet, Farm health returns an empty list and a first red run has no lastGreen', async () => {
  assert.deepEqual(farmHealth.toPublic({}).fullSuiteRuns, [])
  result = validateResult({ ok: false, reason: 'checks_failed', failed_suites: ['server'] })
  await tick()
  const [run] = farmHealth.toPublic({ fullSuiteRuns: store.latestFullSuiteRuns() }).fullSuiteRuns
  assert.equal(run.lastGreen, null)
  assert.deepEqual(run.failedSuites, ['server'])
  assert.ok(!spawns[0].args.includes('--log-since'))
})

test('metric 4: a green run is stored as pass, a crash as error', async () => {
  await tick()
  assert.equal(rows().at(-1).outcome, 'pass')
  db.prepare('DELETE FROM full_suite_run').run()
  result = { code: 1, stdout: '', stderr: 'Traceback: boom', timedOut: false }
  await tick()
  assert.equal(rows().at(-1).outcome, 'error')
  assert.match(rows().at(-1).detail, /without a result/)
})

test('guardrail 4: no spawn outside the window, when switched off, while a slot is held or waited for, or twice in one window', async () => {
  assert.equal(await tick(OUT_OF_WINDOW), null)

  process.env.FULL_SUITE_RUN = 'off'
  assert.equal(await tick(), null)
  delete process.env.FULL_SUITE_RUN

  status = { checks: { limit: 2, busy: 1, holders: [{ slot: 0, item_id: 'HZ-7' }], waiting: [] } }
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'slot_busy' })
  status = { checks: { limit: 2, busy: 0, holders: [], waiting: [{ run_id: 9, caller: 'premerge' }] } }
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'slot_busy' })
  fsr.deps.farmStatus = async () => {
    throw new Error('farm unreachable')
  }
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'slot_busy' })
  assert.equal(spawns.length, 0)
  assert.equal(rows().length, 0)

  fsr.deps.farmStatus = async () => FREE
  await tick()
  await tick(IN_WINDOW + 30 * 60_000)
  assert.equal(spawns.length, 1, 'one run per window')
})

test("guardrail 4: validate's slot_busy stores nothing, so the next tick retries; no_map skips the repo for the window", async () => {
  result = validateResult({ ok: false, reason: 'slot_busy', detail: 'no capacity slot after 0s (limit 2)' })
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'slot_busy' })
  assert.equal(rows().length, 0)
  result = validateResult({ ok: true, failed_suites: [] }, 0)
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'pass' })
  assert.equal(spawns.length, 2)

  db.prepare('DELETE FROM full_suite_run').run()
  fsr.resetForTest()
  spawns = []
  result = validateResult({ ok: false, reason: 'no_map', detail: 'no checks-map.json on main' })
  assert.deepEqual(await tick(), { repo: REPO, outcome: 'no_map' })
  assert.equal(await tick(), null)
  assert.equal(spawns.length, 1)
  assert.equal(rows().length, 0)
})

test('the window: start inclusive, end exclusive, and a window across midnight', () => {
  const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 20, h, m))
  const spec = { startHour: 2, endHour: 5 }
  assert.equal(fsr.inWindow(at(1, 59), spec), false)
  assert.equal(fsr.inWindow(at(2), spec), true)
  assert.equal(fsr.inWindow(at(4, 59), spec), true)
  assert.equal(fsr.inWindow(at(5), spec), false)
  const wrap = { startHour: 22, endHour: 2 }
  assert.equal(fsr.windowStart(at(23), wrap), Date.UTC(2026, 11, 20, 22))
  assert.equal(fsr.windowStart(at(1), wrap), Date.UTC(2026, 11, 19, 22))
  assert.equal(fsr.inWindow(at(3), wrap), false)
})

test('boot closes a run the last server left unfinished as an error', () => {
  store.startFullSuiteRun({ repo: REPO, mainSha: MAIN })
  let armed = null
  fsr.init(null, { setTimer: (fn, ms) => (armed = ms) })
  assert.equal(armed, fsr.TICK_MS)
  const [row] = rows()
  assert.equal(row.outcome, 'error')
  assert.equal(row.detail, 'server restarted')
  assert.equal(spawns.length, 0, 'boot never starts a run')
})
