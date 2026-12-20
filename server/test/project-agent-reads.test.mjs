// HZ-1063: the project agent's read-only reads (server/src/agentReads.js)
// through the real app. A failed item of project A answers its failed
// attempt with its run id and its failing check; the same ids under project
// B, and an unowned item, answer the empty shape. A 10,000-line run log
// comes back as at most 200 lines and 16 KB, and nothing out holds a token,
// a provider key, the farm secret or a fragment of a key the tail cut.
//
// farmd is a stub HTTP server on loopback serving /runs/:id/log?tail=.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let logBody = { content: '', next_offset: 0, active: false }
const farmCalls = []
const farmd = createServer((req, res) => {
  farmCalls.push(req.url)
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(logBody))
})
farmd.listen(0, '127.0.0.1')
await once(farmd, 'listening')

const GH_TOKEN = 'hz1063-seeded-github-token-value'
const FARM_SECRET = 'hz1063-farm-shared-secret'
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-reads-')), 'test.db')
process.env.FARM_URL = `http://127.0.0.1:${farmd.address().port}`
process.env.FARM_SHARED_SECRET = FARM_SECRET
process.env.GITHUB_TOKEN = GH_TOKEN
for (const key of ['GITHUB_WEBHOOK_SECRET', 'FARM_HOME', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const { tailLines } = await import('../src/agentReads.js')
const { stepIndexOf, STEPS } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })
const app = buildApp({ logger: false })
await app.ready()
after(async () => {
  await app.close()
  farmd.close()
})

const FARM = { 'x-farm-secret': FARM_SECRET }
const IMPLEMENT = stepIndexOf('change.implement')
const ANTHROPIC_KEY = 'sk-ant-api03-' + 'Q7w8E9r0T1y2U3i4O5p6A7s8D9f0'
const AWS_KEY = 'AKIA' + 'Z7Y6X5W4V3U2T1S0'
const CUT_KEY = 'sk-ant-api03-' + 'CUTKEYfragmentABCDEFGHIJKLMNOP'

const project = (name) => Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, 1)').run(name).lastInsertRowid)
const A = project('Reads Alpha')
const B = project('Reads Bravo')
const insertItem = db.prepare(
  "INSERT INTO work_item (id, title, priority, cursor, kind, project_id, repo) VALUES (?, ?, 'High', ?, 'change', ?, 'reads-org/alpha')",
)
insertItem.run('RDA-7', 'Alpha failed item', IMPLEMENT + 1, A)
insertItem.run('RDN-1', 'Unowned item', IMPLEMENT + 1, null)
const insertRun = db.prepare(
  `INSERT INTO step_run (item_id, step_index, attempt, agent, status, output, started_at, ended_at, substep_id)
   VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
)
const runOf = (itemId, attempt, output, substep = null) =>
  Number(insertRun.run(itemId, IMPLEMENT, attempt, STEPS[IMPLEMENT].agent, output, `2026-12-0${attempt} 10:00:00`, `2026-12-0${attempt} 11:00:00`, substep).lastInsertRowid)
runOf('RDA-7', 1, 'First try')
const FAILED_RUN = runOf('RDA-7', 2, `Checks failed with ${GH_TOKEN}`)
const UNOWNED_RUN = runOf('RDN-1', 1, 'Unowned try')
const insertResult = db.prepare(
  `INSERT INTO test_result (repo, item_id, run_id, source, check_run, command, suite, test, status, attempt, exit_code, created_at_ms)
   VALUES ('reads-org/alpha', ?, ?, 'implement', 'cr-1', ?, 'api', ?, ?, 1, ?, 1)`,
)
insertResult.run('RDA-7', FAILED_RUN, 'npm test', 'rejects bad PIN', 'fail', 1)
insertResult.run('RDA-7', FAILED_RUN, 'npm test', 'accepts good PIN', 'pass', 1)
insertResult.run('RDA-7', FAILED_RUN, 'pytest', 'all', 'pass', 0)
const insertEvent = db.prepare("INSERT INTO event (item_id, who, text, color, initials) VALUES (?, 'Farm', ?, 'blue', 'FA')")
insertEvent.run('RDA-7', `Checks failed; token ${GH_TOKEN} and key ${ANTHROPIC_KEY}`)
insertEvent.run('RDN-1', 'Unowned event')

const get = (url, headers = FARM) => app.inject({ method: 'GET', url, headers })
const READS = ['attempts', 'checks', 'events']
const EMPTY = {
  attempts: { attempts: [] },
  checks: { runId: null, checks: [], failingTests: [] },
  events: { events: [] },
}

// A 10,000-line log as farmd's tail read returns it: its first line is the
// back half of a key the seek cut, and it holds every secret shape.
function bigLog() {
  const lines = [CUT_KEY.slice(9)]
  for (let i = 1; i < 10_000; i++) lines.push(`[12:00:${String(i % 60).padStart(2, '0')}] line ${i} of the run`)
  lines[9_990] = `export GITHUB_TOKEN=${GH_TOKEN}`
  lines[9_991] = `ANTHROPIC_API_KEY=${ANTHROPIC_KEY} farm=${FARM_SECRET}`
  lines[9_992] = `aws ${AWS_KEY}`
  return `${lines.join('\n')}\n`
}

// ---- metric line 1 ----

test('metric 1: attempts and checks of a failed item return its failed attempt with its runId and the failing check', async () => {
  const attempts = await get(`/api/farm/projects/${A}/items/RDA-7/attempts`)
  assert.equal(attempts.statusCode, 200)
  const rows = attempts.json().attempts
  assert.deepEqual(rows.map((r) => [r.attempt, r.runId]), [[1, rows[0].runId], [2, FAILED_RUN]])
  assert.notEqual(rows[1].diff.status, 'ok')
  assert.ok(!attempts.body.includes(GH_TOKEN))

  const checks = await get(`/api/farm/projects/${A}/items/RDA-7/checks`)
  assert.equal(checks.statusCode, 200)
  const body = checks.json()
  assert.equal(body.runId, FAILED_RUN)
  assert.deepEqual(body.checks.find((c) => c.command === 'npm test'), { command: 'npm test', outcome: 'fail', exit: 1, noReport: false })
  assert.deepEqual(body.failingTests, [{ command: 'npm test', label: 'main', suite: 'api', file: null, test: 'rejects bad PIN', status: 'fail' }])
})

test('a substep row of an attempt is never that attempt\'s runId', async () => {
  const substep = runOf('RDA-7', 2, 'substep', 'some-substep')
  const rows = (await get(`/api/farm/projects/${A}/items/RDA-7/attempts`)).json().attempts
  assert.equal(rows.find((r) => r.attempt === 2).runId, FAILED_RUN)
  db.prepare('DELETE FROM step_run WHERE id = ?').run(substep)
})

// ---- metric line 2 ----

test("metric 2: project B's routes answer A's item and run with the empty shape", async () => {
  for (const name of READS) {
    const res = await get(`/api/farm/projects/${B}/items/RDA-7/${name}`)
    assert.deepEqual([res.statusCode, res.json()], [200, EMPTY[name]], name)
  }
  logBody = { content: bigLog(), next_offset: 1, active: false, start: 100 }
  farmCalls.length = 0
  const tail = await get(`/api/farm/projects/${B}/runs/${FAILED_RUN}/log-tail`)
  assert.deepEqual([tail.statusCode, tail.json()], [200, { runId: FAILED_RUN, itemId: null, lines: [], bytes: 0, truncated: false }])
  assert.deepEqual(farmCalls, [], 'no log was fetched for another project')
})

test('metric 2: an unowned item and its run answer empty on every route', async () => {
  for (const name of READS) {
    const res = await get(`/api/farm/projects/${A}/items/RDN-1/${name}`)
    assert.deepEqual([res.statusCode, res.json()], [200, EMPTY[name]], name)
  }
  const tail = await get(`/api/farm/projects/${A}/runs/${UNOWNED_RUN}/log-tail`)
  assert.deepEqual(tail.json(), { runId: UNOWNED_RUN, itemId: null, lines: [], bytes: 0, truncated: false })
})

test('every read refuses a caller without the farm secret', async () => {
  for (const url of [...READS.map((n) => `/api/farm/projects/${A}/items/RDA-7/${n}`), `/api/farm/projects/${A}/runs/${FAILED_RUN}/log-tail`]) {
    assert.equal((await get(url, {})).statusCode, 401, url)
  }
})

// ---- metric line 3 and guardrail 3 ----

test('metric 3: a 10,000-line log comes back as at most 200 lines and 16 KB, redacted', async () => {
  logBody = { content: bigLog(), next_offset: 1, active: false, start: 100 }
  farmCalls.length = 0
  const res = await get(`/api/farm/projects/${A}/runs/${FAILED_RUN}/log-tail`)
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.itemId, 'RDA-7')
  assert.ok(body.lines.length > 0 && body.lines.length <= 200, `${body.lines.length} lines`)
  const text = body.lines.join('\n')
  assert.equal(body.bytes, Buffer.byteLength(text, 'utf8'))
  assert.ok(body.bytes <= 16384, `${body.bytes} bytes`)
  assert.equal(body.truncated, true)
  assert.equal(body.lines.at(-1), '[12:00:39] line 9999 of the run')
  assert.deepEqual(farmCalls, [`/runs/${FAILED_RUN}/log?tail=65536`])
  assert.match(text, /\[redacted\]/)
  for (const secret of [GH_TOKEN, ANTHROPIC_KEY, AWS_KEY, FARM_SECRET]) assert.ok(!text.includes(secret), secret)
})

test('guardrail 3: a key the tail read cut in half leaves no fragment over 8 characters', async () => {
  const lines = [CUT_KEY.slice(9), 'line two', 'line three']
  logBody = { content: lines.join('\n'), next_offset: 1, active: false, start: 4096 }
  const body = (await get(`/api/farm/projects/${A}/runs/${FAILED_RUN}/log-tail`)).json()
  assert.deepEqual(body.lines, ['line two', 'line three'])
  const text = body.lines.join('\n')
  for (let i = 0; i + 9 <= CUT_KEY.length; i++) assert.ok(!text.includes(CUT_KEY.slice(i, i + 9)), CUT_KEY.slice(i, i + 9))
})

test('guardrail 3: events are redacted of tokens and provider keys', async () => {
  const res = await get(`/api/farm/projects/${A}/items/RDA-7/events`)
  const events = res.json().events
  assert.equal(events.length, 1)
  assert.match(events[0].text, /\[redacted\]/)
  for (const secret of [GH_TOKEN, ANTHROPIC_KEY]) assert.ok(!res.body.includes(secret), secret)
})

test('an unreachable farm is a 503 on log-tail', async () => {
  const saved = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed')
  }
  try {
    const res = await get(`/api/farm/projects/${A}/runs/${FAILED_RUN}/log-tail`)
    assert.deepEqual([res.statusCode, res.json()], [503, { error: 'farm unavailable' }])
  } finally {
    globalThis.fetch = saved
  }
})

test('metric 3: tailLines keeps multibyte lines and one long last line within 16 KB', () => {
  const euro = Array.from({ length: 1000 }, () => '€'.repeat(30)).join('\n')
  const a = tailLines(euro)
  assert.ok(a.lines.length <= 200)
  assert.ok(a.bytes <= 16384 && a.bytes === Buffer.byteLength(a.lines.join('\n')), `${a.bytes}`)
  assert.equal(a.truncated, true)

  const long = tailLines(`first\n${'€'.repeat(10_000)}`)
  assert.equal(long.lines.length, 1)
  assert.ok(long.bytes <= 16384 && long.bytes === Buffer.byteLength(long.lines[0]), `${long.bytes}`)
  assert.ok(!long.lines[0].includes('�'))
  assert.equal(long.truncated, true)

  assert.deepEqual(tailLines('a\nb\n'), { lines: ['a', 'b'], bytes: 3, truncated: false })
})
