// HZ-1074: run each repo's checks once on every new main commit, and hold
// new implement dispatches on a repo while its main is red.
//
// Twice in one week main went red by direct push (which skips the pre-merge
// check) and stayed red for hours, while every item failed its checks on the
// same tests and was retried. Now:
//   - the GitHub poll hands each connected repo's main head here every tick
//     (github.js addMainHeadListener), and a PR merged into main arrives at
//     once through the signed webhook (app.js). Either way noteMainHead();
//   - a commit is checked at most once: main_check's (repo, sha) row is
//     claimed before the run (mainChecks.js), so poll and webhook delivering
//     the same commit spawn one run;
//   - one run per repo at a time. Heads arriving meanwhile queue; when the run
//     ends only the newest queued head runs, and any it replaced is recorded
//     `superseded` and never runs;
//   - only a failing check (reason checks_failed) records `red`. A timeout, a
//     slot or memory wait that expired, no hub, no commands, a crash — every
//     check that could not run — records `error`, which never holds;
//   - store.dispatchHold reads the result (kind main_red) for new implement
//     dispatches on that repo only; a running step is never touched. When a
//     later commit's check ends anything but red, the repo's held items are
//     kicked, so they dispatch at once.
// GitHub repos only, as autoResolve.js (HO-879). The checks queue for a
// capacity slot like every other run (farm/check_slots.py).

import * as store from './store.js'
import { runMainCheck } from './premerge.js'
import { claimMainCheck, clearRunningMainChecks, finishMainCheck, hasMainCheck, mainRedOf, mainStateOf, supersedeMainCheck } from './mainChecks.js'
import { DEFAULT_BACKEND } from './backends/names.js'
import { repoLinks } from './links.js'
import { MAIN_CHECK_ENABLED, MAIN_CHECK_TIMEOUT_MS, PREMERGE_QUEUE_TIMEOUT_MS } from './config.js'

const SHA_RE = /^[0-9a-f]{40}$/
// mainChecks.js cuts `detail` from the front; an error ends the output.
const RED_DETAIL_CHARS = 2000

let log = null
let started = false
let unsubscribe = null
let runCheck = runMainCheck
let listRepos = () => store.listRepos({ backend: 'github' })

const running = new Map() // repo -> sha being checked
const queued = new Map() // repo -> the newest head waiting for that run to end
const runs = new Set() // in-flight run promises (tests)

// `subscribe(fn)` wires the poll's per-repo head to noteMainHead and returns
// the unsubscribe (server.js passes backends' addMainHeadListener). A run the
// last process left `running` is deleted, so the poll's first tick checks
// that head again, once, to the end.
export function startMainHealth(logger, { subscribe = null, repos = null, check = null } = {}) {
  log = logger
  if (repos) listRepos = repos
  if (check) runCheck = check
  if (started) return
  started = true
  const cleared = clearRunningMainChecks()
  if (cleared > 0) log?.info(`main check: ${cleared} run(s) left unfinished by the last restart will run again`)
  if (subscribe) unsubscribe = subscribe(noteMainHead)
}

// Queues `sha` (main's head on `repo`) for its one check. A no-op before
// startMainHealth, with MAIN_CHECK_ENABLED off, for a repo that is not a
// connected GitHub repo, and for a commit already checked or queued.
export function noteMainHead(repo, sha) {
  if (!started || !MAIN_CHECK_ENABLED || !SHA_RE.test(sha || '')) return
  if (running.get(repo) === sha || queued.get(repo) === sha || hasMainCheck(repo, sha)) return
  if (!connected(repo)) return
  if (running.has(repo)) {
    const replaced = queued.get(repo)
    if (replaced && supersedeMainCheck(repo, replaced)) log?.info(`main check ${repo}: ${replaced.slice(0, 7)} superseded by ${sha.slice(0, 7)}`)
    queued.set(repo, sha)
    return
  }
  start(repo, sha)
}

function connected(repo) {
  try {
    return listRepos().some((r) => r.repo === repo)
  } catch {
    return false
  }
}

function start(repo, sha) {
  if (!claimMainCheck(repo, sha)) return
  running.set(repo, sha)
  const run = checkOne(repo, sha)
    .catch((err) => log?.warn(`main check ${repo}: run stopped (${err?.name || 'error'})`))
    .finally(() => {
      runs.delete(run)
      running.delete(repo)
      const next = queued.get(repo)
      queued.delete(repo)
      if (next) noteMainHead(repo, next)
    })
  runs.add(run)
}

// premerge.js's result as a main_check outcome: checks_failed is red, every
// other failure is a check that could not run. A red keeps the end of the
// check's output (already redacted by farm/checks.py) as its row's detail: a
// command can exit non-zero with every test passed, and then nothing else
// says why.
export function outcomeOf(result) {
  if (result?.ok === true) return { state: 'green' }
  if (result?.reason === 'checks_failed') {
    return { state: 'red', reason: result.reason, failingCheck: result.failingCheck ?? null, failingTests: result.failedTests ?? [], detail: result.tail?.slice(-RED_DETAIL_CHARS) ?? null }
  }
  return { state: 'error', reason: result?.reason || 'crash', detail: result?.detail ?? null }
}

async function checkOne(repo, sha) {
  const short = sha.slice(0, 7)
  log?.info(`main check ${repo}: running the checks on ${short}`)
  let result
  try {
    result = await runCheck(repo, {
      sha,
      timeoutMs: MAIN_CHECK_TIMEOUT_MS,
      queueTimeoutMs: PREMERGE_QUEUE_TIMEOUT_MS,
      checkCommands: store.getRepoCheckCommands(repo),
      testEnvFile: store.getRepoTestEnvFile(repo),
    })
  } catch (err) {
    result = { ok: false, reason: 'crash', detail: err?.message ?? String(err) }
  }
  const wasRed = !!mainRedOf(repo)
  const outcome = outcomeOf(result)
  if (!finishMainCheck(repo, sha, outcome)) return
  if (outcome.state === 'red') {
    log?.warn(`main red at ${short} on ${repo}: ${store.mainRedText(outcome)} — new implement steps on ${repo} are held`)
  } else if (outcome.state === 'error') {
    log?.warn(`main check ${repo}: could not run on ${short} (${outcome.reason}) — nothing is held for it`)
  } else {
    log?.info(`main check ${repo}: green at ${short}`)
  }
  if (wasRed && !mainRedOf(repo)) {
    const kicked = store.kickMainHeld(repo)
    log?.info(`main check ${repo}: no longer red — ${kicked.length} implement item(s) woken`)
  }
  store.notifyChange()
}

// The web link to `sha` on a GitHub repo, built in links.js (HO-879), or null.
const commitUrlOf = (repo, sha) => {
  const { url } = repoLinks(DEFAULT_BACKEND, repo)
  return url && sha ? `${url}/commit/${sha}` : null
}

// Farm health's Main branch rows: every connected GitHub repo, with how many
// implement steps its red main holds and the link to its checked commit.
export function mainStates() {
  let repos = []
  try {
    repos = listRepos()
  } catch {
    return []
  }
  return repos.map(({ repo }) => {
    const state = mainStateOf(repo)
    return { ...state, commitUrl: commitUrlOf(repo, state.sha), held: state.state === 'red' ? store.mainHeldItemIds(repo).length : 0 }
  })
}

// ---- test-only ----

export async function whenIdleForTest() {
  while (runs.size > 0) await Promise.all([...runs])
}

export function resetForTest() {
  running.clear()
  queued.clear()
  unsubscribe?.()
  unsubscribe = null
  started = false
  runCheck = runMainCheck
  listRepos = () => store.listRepos({ backend: 'github' })
}
