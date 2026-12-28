// HZ-1139: run the Playwright suite as three `--shard` parts at once, each
// with its own server, browser, run key and report subfolder. `e2e/package.json`
// `test` calls this after the node unit tests; `node run-shards.mjs <specs>`
// with spec names runs just those, in one plain unsharded run.
//
// Each part keeps `workers: 1`, so cross-spec state assumptions stay true.
// The parts stay in this process's group (never `detached`), so the farm's
// timeout kill (`os.killpg` in farm/checks.py) still reaches them; SIGINT and
// SIGTERM are also forwarded to each part below.

import { spawn as nodeSpawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const E2E_DIR = dirname(fileURLToPath(import.meta.url))
export const PLAYWRIGHT_BIN = join(E2E_DIR, 'node_modules', '.bin', 'playwright')
export const TOTAL = 3

// `playwright test` options that take a value: the next arg belongs to the
// flag, so neither is a spec name. `--opt=value` never consumes. Anything
// unknown is treated as a boolean flag — a value after it then reads as a
// spec name and the run goes unsharded, which is only slower, never wrong.
const VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '-g',
  '--grep',
  '--grep-invert',
  '--ignore-snapshots',
  '--max-failures',
  '--only-changed',
  '--output',
  '--project',
  '--reporter',
  '--retries',
  '--shard',
  '--timeout',
  '--global-timeout',
  '--trace',
  '--tsconfig',
  '--ui-port',
  '--update-snapshots',
  '--update-source-method',
  '--workers',
])

// True when argv names spec files, i.e. any positional arg.
export function namesSpecs(argv) {
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--') return i + 1 < argv.length
    if (arg.startsWith('-') && arg.length > 1) {
      const name = arg.split('=')[0]
      i += VALUE_FLAGS.has(name) && !arg.includes('=') ? 2 : 1
      continue
    }
    return true
  }
  return false
}

const hasOwnShard = (argv) => argv.some((arg) => arg === '--shard' || arg.startsWith('--shard='))

// One part's env: its own run key (the current default plus `#shard-N`, so
// two worktrees never share one and neither do two parts), its own report
// subfolder when a report dir is set, and bumped explicit ports.
export function shardEnv(baseEnv, n) {
  const runKey = baseEnv.HORIZON_E2E_RUN_KEY || process.cwd()
  const env = { ...baseEnv, HORIZON_E2E_RUN_KEY: `${runKey}#shard-${n}` }
  if (baseEnv.HORIZON_TEST_REPORT_DIR) env.HORIZON_TEST_REPORT_DIR = join(baseEnv.HORIZON_TEST_REPORT_DIR, `shard-${n}`)
  for (const key of ['HORIZON_E2E_SERVER_PORT', 'HORIZON_E2E_UI_PORT']) {
    const port = Number(baseEnv[key])
    if (baseEnv[key] !== undefined && baseEnv[key] !== '' && Number.isInteger(port)) env[key] = String(port + n - 1)
  }
  return env
}

// One part's args. `--output` per part: Playwright wipes `outputDir` when it
// starts, so a shared folder would let one part delete another's traces.
export function shardArgs(n, total, extra = []) {
  return ['test', `--shard=${n}/${total}`, `--output=test-results/shard-${n}`, ...extra]
}

// Runs the suite and resolves with the exit code: 0 only if every part exits
// 0. `spawn`, `command`, `cwd` and `write` are injectable for tests.
export function runShards({ total = TOTAL, argv = [], env = process.env, spawn = nodeSpawn, command = PLAYWRIGHT_BIN, cwd = E2E_DIR, write = (s) => process.stdout.write(s) } = {}) {
  if (namesSpecs(argv) || hasOwnShard(argv)) {
    return new Promise((resolve) => {
      const child = spawn(command, ['test', ...argv], { env, cwd, stdio: 'inherit' })
      child.on('error', () => resolve(1))
      child.on('close', (code, signal) => resolve(code === 0 && signal === null ? 0 : 1))
    })
  }
  return new Promise((resolve) => {
    const parts = []
    let settled = 0
    let signum = null
    const finish = () => {
      if (++settled < parts.length) return
      process.removeListener('SIGINT', onSigint)
      process.removeListener('SIGTERM', onSigterm)
      const failed = parts.filter((part) => part.failed)
      for (const part of [...parts.filter((p) => !p.failed), ...failed]) write(part.output + `\n--- e2e shard ${part.n}/${total}: ${part.failed ? `FAIL (${part.status})` : 'pass'} ---\n`)
      resolve(signum !== null ? 128 + signum : failed.length > 0 ? 1 : 0)
    }
    // One handler per signal: process delivers none of them an argument.
    const onSignal = (signal) => {
      signum = signal === 'SIGINT' ? 2 : 15
      for (const part of parts) if (!part.done) part.child.kill(signal)
    }
    const onSigint = () => onSignal('SIGINT')
    const onSigterm = () => onSignal('SIGTERM')
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    for (let n = 1; n <= total; n++) {
      const part = { n, output: '', failed: true, done: false, status: 'never started', child: null }
      parts.push(part)
      // Same group as this process (no `detached`): the farm's killpg and an
      // operator's Ctrl-C reach the parts, and the forwarding above finishes it.
      const child = spawn(command, shardArgs(n, total, argv), { env: shardEnv(env, n), cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      part.child = child
      child.stdout.on('data', (chunk) => (part.output += chunk))
      child.stderr.on('data', (chunk) => (part.output += chunk))
      child.on('error', (err) => {
        part.output += String(err?.message ?? err)
        part.status = 'spawn failed'
        part.done = true
        finish()
      })
      child.on('close', (code, signal) => {
        if (part.done) return
        part.done = true
        part.failed = code !== 0 || signal !== null
        part.status = signal !== null ? `killed by ${signal}` : `exit ${code}`
        finish()
      })
    }
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // exitCode, not process.exit: the latter can cut buffered stdout short when
  // piped, and nothing is left running here once the parts have closed.
  process.exitCode = await runShards({ argv: process.argv.slice(2) })
}
