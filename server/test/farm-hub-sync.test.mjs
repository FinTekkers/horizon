// HZ-1103: a repo connected to a project gets its farm hub without a farmd
// restart. The connect route asks farmd (POST /farm/hubs/sync) to clone every
// internal project repo with no hub, without waiting and without changing its
// own reply. farmd here is a real HTTP server on loopback; GitHub is a fetch
// stub. A clone that fails on demand reaches the server as a farm step
// failure, which pauses the item with the repo named.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const farmCalls = []
let farmDown = false
const farm = http.createServer((req, res) => {
  if (farmDown) {
    req.socket.destroy()
    return
  }
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    farmCalls.push({ path: req.url, headers: req.headers, body: body ? JSON.parse(body) : null })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, started: [], in_flight: [], present: 0, skipped_tenant: 0 }))
  })
})
await new Promise((resolve) => farm.listen(0, '127.0.0.1', resolve))

const TOKEN = 'ghp-SENTINEL-hz1103'
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-hub-sync-')), 'test.db')
process.env.FARM_URL = `http://127.0.0.1:${farm.address().port}`
process.env.FARM_QUEUE_TIMEOUT_MS = '600000' // real timers must never fire here
process.env.FARM_STEP_TIMEOUT_MS = '600000'
process.env.GITHUB_TOKEN = TOKEN
delete process.env.GITHUB_WEBHOOK_SECRET

const { db } = await import('../src/db.js')
const { buildApp } = await import('../src/app.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const { STEPS, IMPLEMENT_STEP_INDEX } = await import('../../domain/js/lifecycle.js')
const { loginFixtureUser } = await import('./helpers/session.mjs')

store.purgeDemoItems()
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  const u = String(url)
  if (u.startsWith(process.env.FARM_URL)) return realFetch(url, opts)
  const repo = u.match(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/)
  if (repo && (opts?.method || 'GET') === 'GET') {
    return { ok: true, status: 200, json: async () => ({ full_name: repo[1], default_branch: 'main' }), headers: new Headers() }
  }
  return { ok: false, status: 404, json: async () => ({}), text: async () => '{}', headers: new Headers() }
}

const logs = []
const app = buildApp({ logger: { level: 'warn', stream: { write: (line) => logs.push(line) } } })
const { cookie } = loginFixtureUser(auth, config)
const { id: projectId } = store.createProject('Fintekkers')
assert.ok(store.addRepoToProject(projectId, 'FinTekkers/ledger').ok)
const { id: tenantId } = store.createProject('Acme', { isolation: 'tenant' })
assert.ok(store.addRepoToProject(tenantId, 'acme/site').ok)

const connect = (repo) =>
  app.inject({ method: 'POST', url: `/api/projects/${projectId}/repos`, headers: { cookie }, payload: { repo } })

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

test('metric 1: connecting a repo asks the farm to sync hubs with it, and the reply is unchanged', async () => {
  farmCalls.length = 0
  const res = await connect('FinTekkers/Valuation-bench')

  assert.equal(res.statusCode, 200, res.body)
  const reply = res.json()
  assert.deepEqual(Object.keys(reply).sort(), ['backend', 'defaultBranch', 'ok', 'prefix', 'repo', 'webhook'])
  assert.equal(reply.repo, 'FinTekkers/Valuation-bench')
  assert.equal(reply.defaultBranch, 'main')

  assert.ok(await until(() => farmCalls.some((c) => c.path === '/farm/hubs/sync')), 'the farm got /farm/hubs/sync')
  const call = farmCalls.find((c) => c.path === '/farm/hubs/sync')
  assert.equal(call.headers['x-farm-secret'], config.FARM_SHARED_SECRET)
  assert.deepEqual(call.body.projects, [
    {
      project: { id: projectId, name: 'Fintekkers', isolation: 'internal' },
      repos: [{ repo: 'FinTekkers/ledger' }, { repo: 'FinTekkers/Valuation-bench' }],
    },
  ])
  assert.ok(!JSON.stringify(call.body).includes(TOKEN), 'no token goes to the farm')
  assert.ok(!JSON.stringify(call.body).includes('acme/site'), 'a tenant project is left out')
})

test('metric 1: with the farm down the connect still succeeds, and the failure is logged as hub sync', async () => {
  farmDown = true
  logs.length = 0
  try {
    const res = await connect('FinTekkers/valuation-bench-private')
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().repo, 'FinTekkers/valuation-bench-private')
    assert.ok(await until(() => logs.some((line) => line.includes('hub sync:'))), 'the failed sync is logged')
  } finally {
    farmDown = false
  }
})

test('metric 4: a failed on-demand clone pauses the item, naming the repo', async () => {
  db.prepare('INSERT INTO work_item (id, title, priority, cursor) VALUES (?, ?, ?, ?)').run('LS-225', 'Inventory', 'Medium', IMPLEMENT_STEP_INDEX)
  const runId = db
    .prepare("INSERT INTO step_run (item_id, step_index, attempt, agent, status) VALUES (?, ?, 1, ?, 'active')")
    .run('LS-225', IMPLEMENT_STEP_INDEX, STEPS[IMPLEMENT_STEP_INDEX].agent).lastInsertRowid
  const error = 'could not provision a workspace for FinTekkers/Valuation-bench — clone failed'

  const res = await app.inject({
    method: 'POST',
    url: `/api/farm/steps/${runId}/fail`,
    headers: { 'x-farm-secret': config.FARM_SHARED_SECRET },
    payload: { error },
  })

  assert.equal(res.statusCode, 200, res.body)
  assert.equal(store.getItem('LS-225').paused, true)
  const pause = db.prepare("SELECT text FROM event WHERE item_id = ? AND text LIKE '%item paused%' ORDER BY id DESC").get('LS-225')
  assert.ok(pause, 'a pause event was written')
  assert.ok(pause.text.includes('FinTekkers/Valuation-bench'), pause.text)
  assert.ok(!pause.text.includes('has no workspace on this farm') && !pause.text.includes('restart the farm'), pause.text)
})

test.after(() => farm.close())
