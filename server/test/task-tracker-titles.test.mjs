// HZ-1066 on Tasks: every Task Horizon files ends titled `<id>: <title>` after
// exactly one POST /api/farm/tasks/{n}/title, while work_item.title stays plain.
//
// Driven from each filing path's real entry point — the POST /api/items route,
// Plan filing (planFiling.fileDrafts), a split (split.fileApprovedSplit), a
// spawn (spawn.spawnItems) and an import (importProject) — against the real sl
// Tracker adapter, with farmd stubbed by helpers/farmTasksStub.mjs. Also: no
// rename for a Task Horizon did not file, a failed or hung rename never
// failing filing or the poll, and a log that carries only the id and a code.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFarmTasksStub } from './helpers/farmTasksStub.mjs'
import { loginFixtureUser } from './helpers/session.mjs'
import { TARGET_REPO, seedImport } from './helpers/importFixture.mjs'

const SECRET = 'TOKEN_SENTINEL_hz1066_farm'
const BODY_SENTINEL = 'BODY_SENTINEL_hz1066'
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-task-titles-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_SHARED_SECRET = SECRET
for (const key of ['FARM_HOME', 'HORIZON_REPO', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'HORIZON_TEST_HOOKS']) delete process.env[key]

const printed = []
for (const level of ['log', 'info', 'warn', 'error']) {
  const real = console[level].bind(console)
  console[level] = (...args) => {
    printed.push(args.map(String).join(' '))
    if (level !== 'warn') real(...args)
  }
}
const pollLog = { info: (m) => printed.push(String(m)), warn: (m) => printed.push(String(m)), error() {}, debug() {} }

const stub = createFarmTasksStub({ secret: SECRET })
let titleHangs = false
const realFetch = globalThis.fetch
globalThis.fetch = (input, init = {}) =>
  titleHangs && String(input).endsWith('/title') ? new Promise(() => {}) : stub.fetch(input, init)

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const lifecycle = await import('../../domain/js/lifecycle.js')
const planDraft = await import('../src/planDraft.js')
const { fileDrafts } = await import('../src/planFiling.js')
const { fileApprovedSplit, recordProposedSplit, DESIGN_GATE_INDEX } = await import('../src/split.js')
const { spawnItems } = await import('../src/spawn.js')
const { importProject } = await import('../src/importProject.js')
const { buildApp } = await import('../src/app.js')
const { forRepo } = await import('../src/backends/index.js')
const { RETRY_HOLD_MS, titleTestHooks } = await import('../src/trackerTitles.js')
const { APPROVE_FILE_GATE_INDEX, PLAN_DRAFT_STEP_INDEX, firstStepIndex } = lifecycle

store.purgeDemoItems()
const app = buildApp({ logger: false })
await app.ready()
const { pin, cookie } = loginFixtureUser(auth, config)

let now = Date.parse('2026-12-19T10:00:00Z')
titleTestHooks.setClock(() => now)

after(async () => {
  titleTestHooks.setClock(null)
  titleTestHooks.setAttemptLimitMs(null)
  globalThis.fetch = realFetch
  await app.close()
})

const REPO = 'acme/titles-sl'
const projectId = store.createProject('HZ-1066 Task titles').id
assert.equal(store.addRepoToProject(projectId, REPO, 'sl').ok, true)
const PREFIX = store.findRepo(REPO).prefix
// GitHub source → sl target (acme/new-app), for the import.
const imported = seedImport({ db, store, auth, config, lifecycle, tag: 'hz1066' })

const settle = () => titleTestHooks.settled()
const row = (id) => db.prepare('SELECT title, title_code_pending, repo, task_id FROM work_item WHERE id = ?').get(id)
const titleCalls = (number) => stub.callsTo('title').filter((c) => c.path === `/api/farm/tasks/${number}/title`)
const taskOf = (id) => stub.tasks.get(Number(row(id).task_id))
const pollResult = async (repo) => {
  const { at, ...rest } = await forRepo(repo).tracker.pollRepo(repo, pollLog)
  assert.equal(typeof at, 'string')
  return rest
}

async function newItem(title) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/items',
    headers: { cookie, 'x-human-key': pin },
    payload: { title, outcome: 'The item files and is renamed.', metric: 'One line of metric text.', guardrails: 'No guardrail broken here.', priority: 'Medium', repo: REPO },
  })
  assert.equal(res.statusCode, 200, res.body)
  return res.json().id
}

// An item on REPO backed by a Task the stub holds, at `cursor`.
function seedItem(id, title, cursor, kind = 'change') {
  const number = 800 + Number(id.split('-').pop().replace(/\D/g, '') || 0)
  stub.tasks.set(number, { number, url: `stub://${REPO}/tasks/${number}`, title, body: '', labels: [], state: 'open', repo: REPO })
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, kind, project_id, repo, task_id, backend) VALUES (?, ?, 'Medium', ?, ?, ?, ?, ?, 'sl')",
  ).run(id, title, cursor, kind, projectId, REPO, String(number))
  return store.getItem(id)
}

async function viaPlanFiling(title) {
  const plan = seedItem(`${PREFIX}-S91`, 'A Plan', PLAN_DRAFT_STEP_INDEX, 'plan')
  const lines = (p) => [1, 2, 3].map((n) => `${p} line ${n}.`)
  const doc = {
    items: [{ id: '#1', repo: REPO, title, outcome: 'Filed by the Plan.', metric: lines('Metric'), guardrails: lines('Guardrail'), depends_on: [], must_also_cover: [] }],
    shared_guardrails: [],
    open_questions: [],
  }
  assert.equal(planDraft.ingestDraft(plan, null, doc, 'PM').ok, true)
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, plan.id)
  return (await fileDrafts(store.getItem(plan.id))).filed[0].key
}

async function viaSplit(title) {
  const source = seedItem(`${PREFIX}-S92`, 'Split source', DESIGN_GATE_INDEX)
  recordProposedSplit(source.id, 1, { repo: REPO, title, description: 'The follow-up.', metric: '1. Done.', guardrails: '1. Safe.' })
  const filed = await fileApprovedSplit(store.getItem(source.id))
  assert.ok(filed.target, JSON.stringify(filed))
  return filed.target
}

async function viaSpawn(title) {
  const parent = seedItem(`${PREFIX}-S93`, 'Spawn parent', firstStepIndex('change'))
  const filed = await spawnItems(parent, [{ title, outcome: 'Spawned.', metric: '1. Done.', guardrails: '1. Safe.' }], { requestKey: 'test:hz-1066', kind: 'change' })
  assert.ok(filed.ok, JSON.stringify(filed))
  return filed.children[0]
}

async function viaImport() {
  const result = await importProject({ sourceProjectId: imported.source, targetProjectId: imported.target, who: 'Owner', trackerFor: (r) => forRepo(r).tracker })
  assert.equal(result.ok, true, JSON.stringify(result))
  return db
    .prepare('SELECT id, title FROM work_item WHERE project_id = ? AND task_id IS NOT NULL ORDER BY id')
    .all(imported.target)
}

// ---- metric 2: five paths, one title POST each, title stays plain ----

const filed = {}

test('metric 2: each filing path ends with its Task titled `<id>: <title>` after one POST …/title', async () => {
  filed['new item'] = { id: await newItem('Add paging'), title: 'Add paging' }
  filed.plan = { id: await viaPlanFiling('Plan child'), title: 'Plan child' }
  filed.split = { id: await viaSplit('Split follow-up'), title: 'Split follow-up' }
  filed.spawn = { id: await viaSpawn('Spawned child'), title: 'Spawned child' }
  const copies = await viaImport()
  assert.equal(copies.length, 2)
  copies.forEach((copy, n) => (filed[`import ${n}`] = copy))
  await settle()
  for (const [path, { id, title }] of Object.entries(filed)) {
    const number = row(id).task_id
    const posts = titleCalls(number)
    assert.equal(posts.length, 1, `${path}: one title POST`)
    assert.deepEqual(posts[0].body, { repo: row(id).repo, title: `${id}: ${title}` }, `${path}: the repo and title only`)
    assert.equal(posts[0].secretOk, true)
    assert.equal(taskOf(id).title, `${id}: ${title}`, `${path}: the Task is renamed`)
    assert.equal(row(id).title, title, `${path}: the item's title is plain`)
    assert.equal(row(id).title_code_pending, 0, path)
  }
})

test('metric 2: after the next sync each title is still plain and no second POST is made', async () => {
  const before = stub.callsTo('title').length
  for (const repo of [REPO, TARGET_REPO]) await forRepo(repo).tracker.pollRepo(repo, pollLog)
  await settle()
  assert.equal(stub.callsTo('title').length, before)
  for (const { id, title } of Object.values(filed)) {
    assert.equal(row(id).title, title)
    assert.equal(titleCalls(row(id).task_id).length, 1)
  }
})

// ---- metric 5 + guardrail 2: a Task Horizon did not file is never renamed ----

test('metric 5: a Task filed before this change, a hand-opened Task and a hand-coded Task get no title call across pollRepo', async () => {
  const earlier = seedItem(`${PREFIX}-S94`, 'Filed long ago', firstStepIndex('change'))
  stub.tasks.set(951, { number: 951, url: `stub://${REPO}/tasks/951`, title: 'Opened by hand', body: '', labels: [], state: 'open', repo: REPO })
  stub.tasks.set(952, { number: 952, url: `stub://${REPO}/tasks/952`, title: `${PREFIX}-952: Typed with a code`, body: '', labels: [], state: 'open', repo: REPO })
  now += RETRY_HOLD_MS + 1
  const before = stub.callsTo('title').length
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  await settle()
  assert.equal(stub.callsTo('title').length, before, 'no rename at all')
  for (const number of [Number(earlier.task_id), 951, 952]) assert.equal(titleCalls(number).length, 0)
  assert.equal(stub.tasks.get(951).title, 'Opened by hand')
  assert.equal(row(earlier.id).title_code_pending, 0)
})

// ---- guardrails 3 and 4: failed or hung renames, and the log ----

test('guardrail 3: a failed or never-returning rename never fails filing, recordFiled or pollRepo; guardrail 4: the log has the id and a code only', async () => {
  now += RETRY_HOLD_MS + 1
  const baseline = await pollResult(REPO)
  assert.deepEqual(baseline, { status: 200, changed: 0, error: null })

  stub.failNext('title', 500, { error: BODY_SENTINEL })
  const refused = await newItem('Refused rename')
  await settle()
  assert.equal(row(refused).title_code_pending, 1)
  const lines = printed.filter((l) => l.includes('retitle'))
  assert.ok(lines.includes(`retitle ${refused} failed: status_500`), lines.join('\n'))
  const all = printed.join('\n')
  assert.ok(!all.includes(BODY_SENTINEL), 'no response body is logged')
  assert.ok(!all.includes(SECRET), 'no secret is logged')
  assert.ok(!lines.some((l) => l.includes('Refused rename')), 'no title is logged')

  titleTestHooks.setAttemptLimitMs(50)
  try {
    titleHangs = true
    const hung = await newItem('Never answered')
    const recorded = store.recordFiled(stub.tasks.get(Number(row(hung).task_id)), REPO)
    assert.ok(!(recorded instanceof Promise), 'recordFiled stays synchronous')
    assert.equal(recorded.id, hung)
    await settle()
    assert.equal(row(hung).title_code_pending, 1)
    assert.ok(printed.includes(`retitle ${hung} failed: timed_out`))

    now += RETRY_HOLD_MS + 1
    assert.deepEqual(await pollResult(REPO), baseline, 'a hung rename leaves the poll result as it was')
    titleHangs = false
    stub.failNext('title', 500, { error: BODY_SENTINEL })
    stub.failNext('title', 500, { error: BODY_SENTINEL })
    now += RETRY_HOLD_MS + 1
    assert.deepEqual(await pollResult(REPO), baseline, 'a refused rename leaves the poll result as it was')
    assert.equal(row(hung).title_code_pending, 1)
  } finally {
    titleHangs = false
    titleTestHooks.setAttemptLimitMs(null)
  }
  now += RETRY_HOLD_MS + 1
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  assert.equal(row(refused).title_code_pending, 0)
  assert.equal(taskOf(refused).title, `${refused}: Refused rename`)
  assert.deepEqual(stub.strays, [])
})
