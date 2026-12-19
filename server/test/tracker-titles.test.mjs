// HZ-1066 on GitHub: every issue Horizon files ends titled `<id>: <title>`
// after exactly one title-only PATCH, while work_item.title stays plain.
//
// Driven from each filing path's real entry point — the POST /api/items route,
// Plan filing (planFiling.fileDrafts), a split (split.fileApprovedSplit), a
// spawn (spawn.spawnItems) and an import (importProject) — against the real
// GitHub adapter, with api.github.com stubbed in memory. Also: the retry on a
// driven clock, the poll's error path, no rename for an issue Horizon did not
// file, a failed or hung rename never failing filing or the poll, and a log
// that carries only the id and a short code.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

const TOKEN = 'TOKEN_SENTINEL_hz1066'
const BODY_SENTINEL = 'BODY_SENTINEL_hz1066'
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-tracker-titles-')), 'test.db')
process.env.GITHUB_TOKEN = TOKEN
for (const key of ['FARM_URL', 'FARM_HOME', 'HORIZON_REPO', 'GITHUB_WEBHOOK_SECRET', 'HORIZON_TEST_HOOKS']) delete process.env[key]

// Every line the server prints, for the redaction checks.
const printed = []
for (const level of ['log', 'info', 'warn', 'error']) {
  const real = console[level].bind(console)
  console[level] = (...args) => {
    printed.push(args.map(String).join(' '))
    if (level !== 'warn') real(...args)
  }
}
const pollLog = { info: (m) => printed.push(String(m)), warn: (m) => printed.push(String(m)), error() {}, debug() {} }

// ---- api.github.com, in memory ----

const issues = new Map() // repo → Map(number → issue)
const calls = []
const github = { patchStatus: null, patchHangs: false, listThrows: false }
let nextNumber = 600
const repoIssues = (repo) => {
  if (!issues.has(repo)) issues.set(repo, new Map())
  return issues.get(repo)
}
const reply = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function addIssue(repo, { title, body = '', labels = [] }) {
  const number = nextNumber++
  const issue = { number, title, body, labels: labels.map((name) => ({ name })), state: 'open', html_url: `https://github.com/${repo}/issues/${number}` }
  repoIssues(repo).set(number, issue)
  return issue
}

const realFetch = globalThis.fetch
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = (init.method || 'GET').toUpperCase()
  const body = init.body ? JSON.parse(init.body) : null
  calls.push({ method, path: url.pathname, body, auth: new Headers(init.headers || {}).get('authorization') })
  if (url.hostname !== 'api.github.com') throw new Error(`no live call: ${url.href}`)
  const m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?$/.exec(url.pathname)
  if (m && method === 'POST' && !m[2]) return reply(201, addIssue(m[1], body))
  if (m && method === 'GET' && !m[2]) {
    if (github.listThrows) throw new TypeError('fetch failed')
    return reply(200, [...repoIssues(m[1]).values()].map((i) => ({ ...i })))
  }
  if (m && m[2]) {
    const issue = repoIssues(m[1]).get(Number(m[2]))
    if (!issue) return reply(404, { message: 'Not Found' })
    if (method === 'PATCH') {
      if (github.patchHangs) return new Promise(() => {})
      if (github.patchStatus) return reply(github.patchStatus, BODY_SENTINEL)
      Object.assign(issue, body)
    }
    return reply(200, { ...issue })
  }
  // Labels, comments and the mock PR's branch and commit calls.
  if (method === 'POST' && /\/pulls$/.test(url.pathname)) return reply(201, { number: 1, html_url: 'https://github.com/pr/1' })
  return reply(200, { default_branch: 'main', object: { sha: 'abc123' } })
}

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const planDraft = await import('../src/planDraft.js')
const { fileDrafts } = await import('../src/planFiling.js')
const { fileApprovedSplit, recordProposedSplit, DESIGN_GATE_INDEX } = await import('../src/split.js')
const { spawnItems } = await import('../src/spawn.js')
const { importProject } = await import('../src/importProject.js')
const { buildApp } = await import('../src/app.js')
const { forRepo } = await import('../src/backends/index.js')
const { createMockPr } = await import('../src/github.js')
const { RETRY_HOLD_MS, codedTitle, titleTestHooks } = await import('../src/trackerTitles.js')
const { APPROVE_FILE_GATE_INDEX, PLAN_DRAFT_STEP_INDEX, firstStepIndex } = await import('../../domain/js/lifecycle.js')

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

const REPO = 'acme/titles'
const projectId = store.createProject('HZ-1066 titles').id
assert.equal(store.addRepoToProject(projectId, REPO).ok, true)
const PREFIX = store.findRepo(REPO).prefix

// An sl source project and an empty GitHub target, for the import.
const SOURCE_REPO = 'acme/titles-old'
const IMPORT_REPO = 'acme/titles-new'
const sourceProject = store.createProject('HZ-1066 old').id
assert.equal(store.addRepoToProject(sourceProject, SOURCE_REPO, 'sl').ok, true)
const targetProject = store.createProject('HZ-1066 new').id
assert.equal(store.addRepoToProject(targetProject, IMPORT_REPO).ok, true)

const settle = () => titleTestHooks.settled()
const patchesTo = (repo, number) => calls.filter((c) => c.method === 'PATCH' && c.path === `/repos/${repo}/issues/${number}`)
const allPatches = () => calls.filter((c) => c.method === 'PATCH')
const row = (id) => db.prepare('SELECT title, title_code_pending, repo, issue FROM work_item WHERE id = ?').get(id)
const stubIssue = (id) => repoIssues(row(id).repo).get(row(id).issue)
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

async function viaPlanFiling(title) {
  const id = `${PREFIX}-PLAN`
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, kind, project_id, repo, issue) VALUES (?, 'A Plan', 'High', ?, 'plan', ?, ?, 90)").run(
    id,
    PLAN_DRAFT_STEP_INDEX,
    projectId,
    REPO,
  )
  const lines = (p) => [1, 2, 3].map((n) => `${p} line ${n}.`)
  const doc = {
    items: [{ id: '#1', repo: REPO, title, outcome: 'Filed by the Plan.', metric: lines('Metric'), guardrails: lines('Guardrail'), depends_on: [], must_also_cover: [] }],
    shared_guardrails: [],
    open_questions: [],
  }
  assert.equal(planDraft.ingestDraft(store.getItem(id), null, doc, 'PM').ok, true)
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, id)
  const result = await fileDrafts(store.getItem(id))
  return result.filed[0].key
}

async function viaSplit(title) {
  const source = addIssue(REPO, { title: 'Split source' })
  const id = `${PREFIX}-${source.number}`
  db.prepare('INSERT INTO work_item (id, title, priority, cursor, project_id, repo, issue) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    'Split source',
    'Medium',
    DESIGN_GATE_INDEX,
    projectId,
    REPO,
    source.number,
  )
  recordProposedSplit(id, 1, { repo: REPO, title, description: 'The follow-up.', metric: '1. Done.', guardrails: '1. Safe.' })
  const filed = await fileApprovedSplit(store.getItem(id))
  assert.ok(filed.target, JSON.stringify(filed))
  return filed.target
}

async function viaSpawn(title) {
  const parent = addIssue(REPO, { title: 'Spawn parent' })
  const id = `${PREFIX}-${parent.number}`
  db.prepare('INSERT INTO work_item (id, title, priority, cursor, project_id, repo, issue) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    'Spawn parent',
    'Medium',
    firstStepIndex('change'),
    projectId,
    REPO,
    parent.number,
  )
  const filed = await spawnItems(store.getItem(id), [{ title, outcome: 'Spawned.', metric: '1. Done.', guardrails: '1. Safe.' }], {
    requestKey: 'test:hz-1066',
    kind: 'change',
  })
  assert.ok(filed.ok, JSON.stringify(filed))
  return filed.children[0]
}

async function viaImport(title) {
  const sourcePrefix = store.findRepo(SOURCE_REPO).prefix
  db.prepare(
    "INSERT INTO work_item (id, title, priority, desc, metric, guardrails, task_id, repo, project_id, cursor, kind, backend) VALUES (?, ?, 'Medium', 'Old.', '1. Old.', '', '7', ?, ?, ?, 'change', 'sl')",
  ).run(`${sourcePrefix}-1`, title, SOURCE_REPO, sourceProject, firstStepIndex('change'))
  const result = await importProject({ sourceProjectId: sourceProject, targetProjectId: targetProject, who: 'Owner', trackerFor: (r) => forRepo(r).tracker })
  assert.equal(result.ok, true, JSON.stringify(result))
  return db.prepare('SELECT id FROM work_item WHERE project_id = ? AND repo = ?').get(targetProject, IMPORT_REPO).id
}

// ---- metric 1: five paths, one title-only PATCH each, title stays plain ----

const filedIds = {}

test('metric 1: each filing path ends with its issue titled `<id>: <title>` after one title-only PATCH', async () => {
  filedIds.newItem = await newItem('Add paging')
  filedIds.plan = await viaPlanFiling('Plan child')
  filedIds.split = await viaSplit('Split follow-up')
  filedIds.spawn = await viaSpawn('Spawned child')
  filedIds.import = await viaImport('Imported work')
  await settle()
  const titles = { newItem: 'Add paging', plan: 'Plan child', split: 'Split follow-up', spawn: 'Spawned child', import: 'Imported work' }
  for (const [path, id] of Object.entries(filedIds)) {
    const { repo, issue } = row(id)
    const patches = patchesTo(repo, issue)
    assert.equal(patches.length, 1, `${path}: one PATCH`)
    assert.deepEqual(patches[0].body, { title: `${id}: ${titles[path]}` }, `${path}: the PATCH carries the title only`)
    assert.equal(stubIssue(id).title, `${id}: ${titles[path]}`, `${path}: the issue is renamed`)
    assert.equal(row(id).title, titles[path], `${path}: the item's title is plain`)
    assert.equal(row(id).title_code_pending, 0, path)
  }
})

test('metric 1: after the next sync each title is still plain, no second PATCH is made, and a PR title is not double-coded', async () => {
  const before = allPatches().length
  for (const repo of [REPO, IMPORT_REPO]) await forRepo(repo).tracker.pollRepo(repo, pollLog)
  await settle()
  assert.equal(allPatches().length, before, 'the follow-up poll renames nothing')
  for (const id of Object.values(filedIds)) {
    assert.ok(stubIssue(id).title.startsWith(`${id}: `), 'the synced issue carries its code')
    assert.ok(!row(id).title.startsWith(`${id}: `), `${id}: work_item.title is plain after the sync`)
    assert.equal(patchesTo(row(id).repo, row(id).issue).length, 1)
  }
  const item = store.getItem(filedIds.newItem)
  await createMockPr(item)
  const pr = calls.findLast((c) => c.method === 'POST' && c.path === `/repos/${REPO}/pulls`)
  assert.equal(pr.body.title, `${item.id}: Add paging`)
})

// ---- metric 4 + guardrail 4: the retry, and what the log carries ----

test('metric 4: a failed rename stays pending, waits 30 minutes, then is retried once; the log has the id and a code only', async () => {
  github.patchStatus = 500
  const id = await newItem('Retry me')
  await settle()
  const { issue } = row(id)
  assert.equal(patchesTo(REPO, issue).length, 1)
  assert.equal(row(id).title_code_pending, 1, 'a failed rename leaves the flag set')
  assert.equal(stubIssue(id).title, 'Retry me')
  const lines = printed.filter((l) => l.includes('retitle'))
  assert.ok(lines.includes(`retitle ${id} failed: status_500`), lines.join('\n'))
  const all = printed.join('\n')
  assert.ok(!all.includes(BODY_SENTINEL), 'no response body is logged')
  assert.ok(!all.includes(TOKEN), 'no token is logged')
  assert.ok(!lines.some((l) => l.includes('Retry me')), 'no title is logged')

  github.patchStatus = null
  now += RETRY_HOLD_MS - 60_000
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  assert.equal(patchesTo(REPO, issue).length, 1, 'a poll inside the hold makes no call')
  assert.equal(row(id).title_code_pending, 1)

  now += 2 * 60_000
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  assert.equal(patchesTo(REPO, issue).length, 2, 'the first poll after the hold retries once')
  assert.equal(row(id).title_code_pending, 0)
  assert.equal(stubIssue(id).title, `${id}: Retry me`)
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  assert.equal(patchesTo(REPO, issue).length, 2)
  assert.equal(row(id).title, 'Retry me')
})

test('metric 4: when the issue list fetch throws, the retry still runs and the poll rethrows the original error', async () => {
  github.patchStatus = 502
  const id = await newItem('Poll error')
  await settle()
  github.patchStatus = null
  now += RETRY_HOLD_MS + 1
  github.listThrows = true
  try {
    await assert.rejects(() => forRepo(REPO).tracker.pollRepo(REPO, pollLog), (err) => err instanceof TypeError && err.message === 'fetch failed')
  } finally {
    github.listThrows = false
  }
  assert.equal(patchesTo(REPO, row(id).issue).length, 2)
  assert.equal(row(id).title_code_pending, 0)
})

// ---- metric 5 + guardrail 2: an issue Horizon did not file is never renamed ----

test('metric 5: an issue filed before this change and hand-opened issues get no PATCH across a full pollRepo', async () => {
  const earlier = addIssue(REPO, { title: 'Filed long ago' })
  db.prepare('INSERT INTO work_item (id, title, priority, cursor, project_id, repo, issue) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    `${PREFIX}-${earlier.number}`,
    'Filed long ago',
    'Medium',
    firstStepIndex('change'),
    projectId,
    REPO,
    earlier.number,
  )
  const byHand = addIssue(REPO, { title: 'Opened by hand' })
  const preCoded = addIssue(REPO, { title: 'Typed with a code' })
  preCoded.title = `${PREFIX}-${preCoded.number}: Typed with a code`
  now += RETRY_HOLD_MS + 1
  const before = allPatches().length
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  await settle()
  assert.equal(allPatches().length, before, 'no rename at all')
  for (const issue of [earlier, byHand, preCoded]) assert.equal(patchesTo(REPO, issue.number).length, 0)
  assert.equal(row(`${PREFIX}-${byHand.number}`).title_code_pending, 0, 'an ingested issue is not flagged')
  assert.equal(row(`${PREFIX}-${byHand.number}`).title, 'Opened by hand')
  assert.equal(row(`${PREFIX}-${preCoded.number}`).title, 'Typed with a code')
  assert.equal(stubIssue(`${PREFIX}-${preCoded.number}`).title, `${PREFIX}-${preCoded.number}: Typed with a code`)
})

// ---- guardrail 3: a failed or hung rename never fails filing or the poll ----

test('guardrail 3: a failed or never-returning rename never fails filing, recordFiled or pollRepo', async () => {
  now += RETRY_HOLD_MS + 1
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  const baseline = await pollResult(REPO)
  assert.deepEqual(baseline, { status: 200, changed: 0, error: null })

  titleTestHooks.setAttemptLimitMs(50)
  try {
    github.patchHangs = true
    const hung = await newItem('Never answered')
    const issue = addIssue(REPO, { title: 'Recorded directly' })
    const recorded = store.recordFiled(issue, REPO)
    assert.ok(!(recorded instanceof Promise), 'recordFiled stays synchronous')
    assert.equal(recorded.id, `${PREFIX}-${issue.number}`)
    await settle()
    assert.equal(row(hung).title_code_pending, 1)
    assert.ok(printed.includes(`retitle ${hung} failed: timed_out`))

    now += RETRY_HOLD_MS + 1
    assert.deepEqual(await pollResult(REPO), baseline, 'a hung rename leaves the poll result as it was')
    assert.equal(patchesTo(REPO, row(hung).issue).length, 2)

    github.patchHangs = false
    github.patchStatus = 503
    now += RETRY_HOLD_MS + 1
    assert.deepEqual(await pollResult(REPO), baseline, 'a refused rename leaves the poll result as it was')
    assert.equal(patchesTo(REPO, row(hung).issue).length, 3)
    assert.equal(row(hung).title_code_pending, 1)
  } finally {
    github.patchHangs = false
    github.patchStatus = null
    titleTestHooks.setAttemptLimitMs(null)
  }
  now += RETRY_HOLD_MS + 1
  await forRepo(REPO).tracker.pollRepo(REPO, pollLog)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_item WHERE title_code_pending = 1').get().n, 0)
})

test('helpers: codedTitle never double-codes, and a sync strips only the item\'s own code', () => {
  assert.equal(codedTitle('HZ-1', 'HZ-1: x'), 'HZ-1: x')
  assert.equal(codedTitle('HZ-1', 'HZ-12: x'), 'HZ-1: HZ-12: x')
  const issue = addIssue(REPO, { title: 'placeholder' })
  issue.title = `${PREFIX}-1: Someone else's code`
  store.upsertFromGithub({ ...issue }, REPO)
  assert.equal(row(`${PREFIX}-${issue.number}`).title, `${PREFIX}-1: Someone else's code`)
})
