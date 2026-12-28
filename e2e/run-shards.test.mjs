// HZ-1139: tests for run-shards.mjs — the three `--shard` parts behind
// `npm run test:e2e`. Stub-spawn cases pin the args, env and signal rules;
// the last two cases run the real `playwright` (the browser-free
// reporter-fixture, and `--list` against the real config, which starts no
// webServer).
//
// Plain node:test, run outside Playwright's test runner (same pattern as
// jsonl-reporter.test.mjs) — see package.json's "test" script.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runShards, shardEnv, shardArgs, namesSpecs, PLAYWRIGHT_BIN, TOTAL } from './run-shards.mjs'

const E2E = dirname(fileURLToPath(import.meta.url))
const FIXTURE_CONFIG = join(E2E, 'reporter-fixture', 'playwright.config.js')

const temps = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'hz1139-shards-'))
  temps.push(dir)
  return dir
}
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function stubSpawn() {
  const calls = []
  const children = []
  const spawnFn = (command, args, options) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = []
    child.kill = (signal) => {
      child.killed.push(signal)
      return true
    }
    calls.push({ command, args, options })
    children.push(child)
    return child
  }
  return { calls, children, spawn: spawnFn }
}

function close(child, code, { signal = null, stdout = '', stderr = '' } = {}) {
  if (stdout) child.stdout.emit('data', stdout)
  if (stderr) child.stderr.emit('data', stderr)
  child.emit('close', code, signal)
}

test('shardEnv: each part gets its own run key, report subfolder and ports', () => {
  const base = { HORIZON_TEST_REPORT_DIR: '/tmp/rep', HORIZON_E2E_SERVER_PORT: '4000', HORIZON_E2E_UI_PORT: '5000' }
  const one = shardEnv(base, 1)
  const two = shardEnv(base, 2)
  assert.equal(one.HORIZON_E2E_RUN_KEY, `${process.cwd()}#shard-1`)
  assert.equal(two.HORIZON_E2E_RUN_KEY, `${process.cwd()}#shard-2`)
  assert.equal(one.HORIZON_TEST_REPORT_DIR, join('/tmp/rep', 'shard-1'))
  assert.equal(two.HORIZON_TEST_REPORT_DIR, join('/tmp/rep', 'shard-2'))
  assert.equal(one.HORIZON_E2E_SERVER_PORT, '4000')
  assert.equal(two.HORIZON_E2E_SERVER_PORT, '4001')
  assert.equal(two.HORIZON_E2E_UI_PORT, '5001')
  assert.equal(shardEnv({ HORIZON_E2E_RUN_KEY: '/some/worktree' }, 3).HORIZON_E2E_RUN_KEY, '/some/worktree#shard-3')
  assert.ok(!('HORIZON_TEST_REPORT_DIR' in shardEnv({}, 1)))
  assert.ok(!('HORIZON_E2E_SERVER_PORT' in shardEnv({}, 1)))
  assert.equal(shardEnv({ HORIZON_E2E_SERVER_PORT: 'abc' }, 2).HORIZON_E2E_SERVER_PORT, 'abc')
})

test('shardArgs: shard flag, per-part output dir, then the extra args', () => {
  assert.deepEqual(shardArgs(2, 3, ['-c', 'cfg']), ['test', '--shard=2/3', '--output=test-results/shard-2', '-c', 'cfg'])
})

test('namesSpecs: options are not spec names, positionals are', () => {
  assert.equal(namesSpecs([]), false)
  assert.equal(namesSpecs(['-c', 'cfg']), false)
  assert.equal(namesSpecs(['--grep', 'x']), false)
  assert.equal(namesSpecs(['--grep=x']), false)
  assert.equal(namesSpecs(['-c', FIXTURE_CONFIG, '--grep', 'shard selection']), false)
  assert.equal(namesSpecs(['tests/47-main-red-hold.spec.js']), true)
  assert.equal(namesSpecs(['-c', 'cfg', 'tests/47-main-red-hold.spec.js']), true)
  assert.equal(namesSpecs(['--', '-c']), true)
  assert.equal(namesSpecs(['--']), false)
})

test('three parts start at once, isolated, in this process group, and all passing exits 0', async () => {
  const stub = stubSpawn()
  const writes = []
  const done = runShards({ argv: ['--grep', 'x'], env: { HORIZON_TEST_REPORT_DIR: '/tmp/rep' }, spawn: stub.spawn, write: (s) => writes.push(s) })
  assert.equal(stub.calls.length, TOTAL)
  for (const [i, call] of stub.calls.entries()) {
    assert.equal(call.command, PLAYWRIGHT_BIN)
    assert.deepEqual(call.args, ['test', `--shard=${i + 1}/${TOTAL}`, `--output=test-results/shard-${i + 1}`, '--grep', 'x'])
    assert.ok(!('detached' in call.options), 'a detached part would escape the farm timeout kill')
    assert.equal(call.options.env.HORIZON_E2E_RUN_KEY, `${process.cwd()}#shard-${i + 1}`)
    assert.equal(call.options.env.HORIZON_TEST_REPORT_DIR, join('/tmp/rep', `shard-${i + 1}`))
  }
  stub.children.forEach((child, i) => close(child, 0, { stdout: `part-${i + 1}-ok\n` }))
  assert.equal(await done, 0)
  assert.equal(writes.length, TOTAL)
  assert.match(writes.join(''), /part-1-ok/)
})

test('one failing part exits non-zero and its output is printed last', async () => {
  const stub = stubSpawn()
  const writes = []
  const done = runShards({ spawn: stub.spawn, write: (s) => writes.push(s) })
  close(stub.children[0], 0, { stdout: 'one-ok\n' })
  close(stub.children[2], 0, { stdout: 'three-ok\n' })
  close(stub.children[1], 1, { stdout: 'two-boom\n', stderr: 'two-err\n' })
  assert.equal(await done, 1)
  const out = writes.join('')
  assert.ok(out.indexOf('two-boom') > out.indexOf('one-ok') && out.indexOf('two-boom') > out.indexOf('three-ok'))
  assert.ok(out.includes('two-err'))
  const headers = [...out.matchAll(/--- e2e shard \d\/3: (pass|FAIL \(exit \d+\))/g)].map((m) => m[1])
  assert.deepEqual(headers, ['pass', 'pass', 'FAIL (exit 1)'])
})

test('a part killed by a signal counts as failed', async () => {
  const stub = stubSpawn()
  const done = runShards({ spawn: stub.spawn, write: () => {} })
  stub.children.forEach((child) => close(child, null, { signal: 'SIGTERM' }))
  assert.equal(await done, 1)
})

test('naming spec files runs one plain run with the default env', async () => {
  const stub = stubSpawn()
  const env = { PATH: '/bin' }
  const done = runShards({ argv: ['tests/47-main-red-hold.spec.js'], env, spawn: stub.spawn, write: () => {} })
  assert.equal(stub.calls.length, 1)
  assert.deepEqual(stub.calls[0].args, ['test', 'tests/47-main-red-hold.spec.js'])
  assert.equal(stub.calls[0].options.env, env)
  assert.ok(!('HORIZON_E2E_RUN_KEY' in stub.calls[0].options.env))
  assert.equal(stub.calls[0].options.stdio, 'inherit')
  close(stub.children[0], 0)
  assert.equal(await done, 0)
})

test('an explicit --shard is passed through in one run, not double-sharded', async () => {
  const stub = stubSpawn()
  const done = runShards({ argv: ['--shard=2/3'], spawn: stub.spawn, write: () => {} })
  assert.equal(stub.calls.length, 1)
  assert.deepEqual(stub.calls[0].args, ['test', '--shard=2/3'])
  close(stub.children[0], 0)
  assert.equal(await done, 0)
})

test('SIGTERM is forwarded to all three parts', async () => {
  const stub = stubSpawn()
  const before = process.listenerCount('SIGTERM')
  const done = runShards({ spawn: stub.spawn, write: () => {} })
  process.emit('SIGTERM')
  for (const child of stub.children) assert.deepEqual(child.killed, ['SIGTERM'])
  stub.children.forEach((child) => close(child, null, { signal: 'SIGTERM' }))
  assert.equal(await done, 128 + 15)
  assert.equal(process.listenerCount('SIGTERM'), before)
})

test('a real three-part run keeps the failure in its own part', async () => {
  const root = tempDir()
  const reportDir = join(root, 'report')
  const writes = []
  const code = await runShards({
    argv: ['-c', FIXTURE_CONFIG, '--grep', 'shard selection'],
    env: { ...process.env, HORIZON_TEST_REPORT_DIR: reportDir },
    cwd: root,
    write: (s) => writes.push(s),
  })
  assert.equal(code, 1)
  const read = (n, name) => {
    const path = join(reportDir, `shard-${n}`, name)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }
  const withFailure = [1, 2, 3].filter((n) => read(n, 'e2e.jsonl').includes('shard selection b fails'))
  assert.deepEqual(withFailure.length, 1)
  assert.ok(read(withFailure[0], 'e2e.xml').includes('shard selection b fails'))
  const finished = [1, 2, 3].flatMap((n) =>
    read(n, 'e2e.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((line) => line.event === 'finished')
      .map((line) => line.name),
  )
  assert.deepEqual(finished.sort(), ['shard selection a passes', 'shard selection b fails', 'shard selection c passes'])
  const headers = [...writes.join('').matchAll(/--- e2e shard \d\/3: (pass|FAIL \(exit \d+\)|FAIL \(killed by [A-Z]+\))/g)].map((m) => m[1])
  assert.deepEqual(headers.filter((h) => h === 'pass').length, 2)
  assert.match(headers[headers.length - 1], /^FAIL/)
  for (let n = 1; n <= 3; n++) assert.ok(existsSync(join(root, 'test-results', `shard-${n}`)), `shard-${n} output folder is gone`)
})

function listTests(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(PLAYWRIGHT_BIN, ['test', '--list', '--reporter=list', ...args], { cwd: E2E, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))))
  })
}

test('the three shards list every spec exactly once', async () => {
  const parse = (out) =>
    out
      .split('\n')
      .filter((line) => line.startsWith('  ['))
      .map((line) => line.trim())
  const [full, ...shards] = await Promise.all([listTests([]), listTests(['--shard=1/3']), listTests(['--shard=2/3']), listTests(['--shard=3/3'])])
  const fullTests = parse(full)
  assert.ok(fullTests.length > 100, `only ${fullTests.length} tests listed`)
  for (const shard of shards) assert.ok(parse(shard).length > 0, 'a shard lists no tests')
  const union = shards.flatMap(parse)
  assert.deepEqual([...new Set(union)].sort(), [...new Set(fullTests)].sort())
  assert.equal(union.length, fullTests.length)
})
