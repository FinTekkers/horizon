// HZ-1084: the daily full run. Item checks run only the suites their diff can
// affect (farm/suite_select.py, checks-map.json), so once a day, off-peak,
// main runs every suite: `python -m farm.validate ... --full-suite --no-wait`
// in the Validate run's scratch worktree, under the farm's check-slot limiter.
// A map that let a regression through shows up here within a day, on
// /api/farm/health's fullSuiteRuns (farmHealth.js) with the failed suites and
// the merges since the last green run.
//
// It never competes with an item's checks. It starts only inside the window
// (config.fullSuiteWindow, default 02-05 UTC), only when farmd's /farm/status
// shows no check slot held and no run waiting for one, one run at a time, and
// farm/validate.py's --no-wait then refuses a busy slot rather than queue for
// it. A refused run ("slot_busy") stores nothing, so the next tick retries;
// a repo with no checks-map.json ("no_map") is not opted in and is skipped
// for the rest of the window. At most one run per repo per window.
//
// Off with FULL_SUITE_RUN=off. The timer ticks every TICK_MS and never at
// boot, so a server started for a test never spawns a run.

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { forRepo } from './backends/index.js'
import { redact } from './caretakerRules.js'
import { FARM_URL, fullSuiteRunEnabled, fullSuiteWindow } from './config.js'
import { listTargets } from './deployTargets.js'
import { farmFetch } from './orchestrator.js'
import * as premerge from './premerge.js'
import { sqlTime } from './sqlTime.js'
import * as store from './store.js'

export const TICK_MS = 15 * 60_000
export const RUN_TIMEOUT_MS = 40 * 60_000
const FARM_STATUS_TIMEOUT_MS = 5_000
const REAP_TIMEOUT_MS = 60_000
const DETAIL_MAX = 2000
const SHA_RE = /^[0-9a-f]{40}$/
const FARM_DIR = process.env.HORIZON_FARM_DIR || path.resolve(import.meta.dirname, '../../farm')
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

// The test seam, replaceable one by one (projectValidate.deps' pattern).
export const deps = {
  repos: () => store.listRepos({ backend: 'github' }).map((r) => r.repo),
  checkCommands: (repo) => store.getRepoCheckCommands(repo),
  mainSha: (repo) => forRepo(repo).vcs.getBranchSha(repo, forRepo(repo).vcs.defaultBranchOf(repo)),
  farmStatus: () => (FARM_URL ? farmFetch('/farm/status', undefined, { timeoutMs: FARM_STATUS_TIMEOUT_MS }) : Promise.resolve(null)),
  spawn: (args, opts) => premerge.runner.spawn(args, opts),
  forbidden: () => [
    ...listTargets()
      .map((target) => target.repoDir)
      .filter((dir) => typeof dir === 'string' && dir),
    path.join(homedir(), '.horizon'),
  ],
}

// The start (ms) of the window `at` is in, or null outside it. A window
// whose end hour is before its start wraps past midnight.
export function windowStart(at, { startHour, endHour }) {
  const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  const hour = at.getUTCHours()
  if (startHour < endHour) return hour >= startHour && hour < endHour ? day + startHour * HOUR_MS : null
  if (hour >= startHour) return day + startHour * HOUR_MS
  if (hour < endHour) return day - DAY_MS + startHour * HOUR_MS
  return null
}

export const inWindow = (at, spec) => windowStart(at, spec) !== null

// Whether farmd says every check slot is free and nobody waits for one. An
// unreachable farm is not free: nothing starts on a guess.
async function slotsFree() {
  let status = null
  try {
    status = await deps.farmStatus()
  } catch {
    return false
  }
  const checks = status?.checks
  if (!checks || typeof checks !== 'object') return false
  const held = Array.isArray(checks.holders) ? checks.holders.length : Number(checks.busy) || 0
  const waiting = Array.isArray(checks.waiting) ? checks.waiting.length : 0
  return held === 0 && waiting === 0
}

let active = false
// `${repo}@${window start}` for repos found to have no map this window.
const notOptedIn = new Set()

export function resetForTest() {
  active = false
  notOptedIn.clear()
}

const scrubbed = (text) => {
  const out = redact(String(text ?? ''), { oneLine: false })
  return out.length > DETAIL_MAX ? `${out.slice(0, DETAIL_MAX - 1)}…` : out
}

function parseResult(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || '').trim())
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const strings = (list) => (Array.isArray(list) ? list.filter((v) => typeof v === 'string') : [])
const merges = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((m) => m && typeof m.sha === 'string')
    .map((m) => ({ sha: m.sha, subject: typeof m.subject === 'string' ? m.subject : '' }))

// One repo's run. Resolves { repo, outcome } — outcome 'pass' | 'fail' |
// 'error' for a stored run, or 'slot_busy' / 'no_map' / 'no_sha' for none.
async function runRepo(repo, configured, windowKey, log, now) {
  const mainSha = await deps.mainSha(repo)
  if (!SHA_RE.test(String(mainSha || ''))) return { repo, outcome: 'no_sha' }
  const lastGreen = store.lastGreenFullSuiteRun(repo)
  const runId = `full-${sqlTime(now()).slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex')}`
  const args = ['-m', 'farm.validate', repo, runId, mainSha, '--timeout-s', String(Math.floor(RUN_TIMEOUT_MS / 1000))]
  const forbid = deps.forbidden()
  for (const root of forbid) args.push('--forbid', root)
  args.push('--check-commands', JSON.stringify(configured), '--full-suite', '--no-wait')
  if (SHA_RE.test(String(lastGreen?.mainSha || ''))) args.push('--log-since', lastGreen.mainSha)

  const id = store.startFullSuiteRun({ repo, mainSha, startedAt: sqlTime(now()) })
  const began = now()
  const cwd = path.dirname(FARM_DIR)
  const out = await deps.spawn(args, { cwd, timeoutMs: RUN_TIMEOUT_MS, env: premerge.childEnv(RUN_TIMEOUT_MS, runId) })
  const seconds = Math.round((now() - began) / 1000)
  if (out.timedOut) {
    const reapArgs = ['-m', 'farm.validate', repo, runId, '--reap-only']
    for (const root of forbid) reapArgs.push('--forbid', root)
    Promise.resolve()
      .then(() => deps.spawn(reapArgs, { cwd, timeoutMs: REAP_TIMEOUT_MS, env: premerge.childEnv(REAP_TIMEOUT_MS) }))
      .catch(() => {})
  }
  const parsed = out.timedOut ? null : parseResult(out.stdout)
  if (parsed?.reason === 'slot_busy' || parsed?.reason === 'no_map') {
    store.discardFullSuiteRun(id)
    if (parsed.reason === 'no_map') notOptedIn.add(`${repo}@${windowKey}`)
    log?.info?.({ repo, reason: parsed.reason }, 'full suite run: not started')
    return { repo, outcome: parsed.reason }
  }
  const failedSuites = strings(parsed?.failed_suites)
  let outcome = 'error'
  if (parsed?.ok === true && out.code === 0) outcome = 'pass'
  else if (parsed?.reason === 'checks_failed' || failedSuites.length) outcome = 'fail'
  let detail = null
  if (out.timedOut) detail = `timed out after ${Math.round(RUN_TIMEOUT_MS / 60_000)} min`
  else if (out.error) detail = `could not start: ${out.error.message ?? out.error}`
  else if (!parsed) detail = `exited ${out.code} without a result: ${String(out.stderr || '').trim().split('\n').slice(-5).join('\n')}`
  else if (outcome !== 'pass') detail = `${parsed.reason || 'failed'}: ${parsed.detail || ''}`.trim()
  store.finishFullSuiteRun(id, { outcome, failedSuites, merges: merges(parsed?.merges), seconds, detail: detail && scrubbed(detail) })
  log?.[outcome === 'pass' ? 'info' : 'warn']?.({ repo, outcome, failedSuites, seconds }, 'full suite run')
  return { repo, outcome }
}

// One look: starts at most one run. Resolves what runRepo did, or null when
// nothing was due. Never throws.
export async function tick(log, { now = Date.now } = {}) {
  if (active || !fullSuiteRunEnabled()) return null
  const start = windowStart(new Date(now()), fullSuiteWindow())
  if (start === null) return null
  const windowKey = sqlTime(start)
  active = true
  try {
    for (const repo of deps.repos()) {
      if (notOptedIn.has(`${repo}@${windowKey}`)) continue
      const configured = deps.checkCommands(repo)
      if (!configured || store.fullSuiteRanSince(repo, windowKey)) continue
      if (!(await slotsFree())) return { repo, outcome: 'slot_busy' }
      return await runRepo(repo, configured, windowKey, log, now)
    }
    return null
  } catch (err) {
    log?.error?.(`full suite run failed: ${scrubbed(err?.message ?? err)}`)
    return null
  } finally {
    active = false
  }
}

export function init(log, { setTimer = setInterval, now = Date.now } = {}) {
  const closed = store.closeUnfinishedFullSuiteRuns()
  if (closed) log?.warn?.({ closed }, 'full suite run: closed runs the last server left unfinished')
  const timer = setTimer(() => {
    tick(log, { now })
  }, TICK_MS)
  timer?.unref?.()
  return timer
}
