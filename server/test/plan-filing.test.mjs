// HZ-449 metrics 2-4 and guardrails 2-3: approving a Plan's Approve & file
// (with the gate PIN) runs File items, which files every draft as a real
// GitHub issue through spawn.js, in dependency order, with each `#n` in text
// and dependencies rewritten to the real key. A filing that fails part-way
// keeps what it filed and its retry files only the rest; a second kick or a
// restart mid-filing files no duplicate. After filing the draft is not
// editable, and File items' output links every filed key.
//
// Driven through the real Fastify app and orchestrator on a stateful GitHub
// stub. Its own file because config.js reads the environment at import time.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureToken, loginFixtureUser } from './helpers/session.mjs'
import { splitGithubStub } from './helpers/splitGithubStub.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-filing-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
process.env.GITHUB_TOKEN = 'ghp_TEST_SENTINEL'
process.env.HORIZON_UI_URL = 'https://horizon.test'
for (const key of ['GITHUB_WEBHOOK_SECRET', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED']) delete process.env[key]

const stub = splitGithubStub()
stub.hooks.keepLabels = true
globalThis.fetch = stub.fetch

const { db } = await import('../src/db.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const planDraft = await import('../src/planDraft.js')
const { filedMap } = await import('../src/planFiling.js')
const { titleTestHooks } = await import('../src/trackerTitles.js')
const { priorityLabelName } = await import('../src/priorityLabels.js')
const { buildApp } = await import('../src/app.js')
const { STEPS, kindStepIndex, stepKeyAt, APPROVE_FILE_GATE_INDEX, PLAN_DRAFT_STEP_INDEX } = await import('../../domain/js/lifecycle.js')

const app = buildApp({ logger: false })
await app.ready()
await orchestrator.init({ info() {}, warn() {}, error() {} })
await new Promise((r) => setTimeout(r, 50))

after(async () => {
  for (const { item_id } of db.prepare("SELECT DISTINCT item_id FROM step_run WHERE status = 'active'").all()) orchestrator.cancel(item_id)
  await app.close()
})

// This spec's own PIN, never one an earlier file set.
const PIN = 'f1le-PIN-hz449-zq'
const owner = loginFixtureUser(auth, config, { email: 'filer@example.com', name: 'Plan Filer' })
{
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(PIN, salt, 32)
  db.prepare('UPDATE user SET gate_pin_hash = ? WHERE id = ?').run(`${salt.toString('hex')}:${hash.toString('hex')}`, owner.user.id)
}

const FILE_ITEMS = kindStepIndex('File items', 'plan')
const REVIEW_CLOSE = kindStepIndex('Review & close', 'plan')
const [ALPHA, BETA, USERS] = ['acme/alpha', 'acme/beta', 'acme/users']

const projectId = Number(db.prepare("INSERT INTO project (name, enabled, autopilot) VALUES ('Roadmap', 1, 'on')").run().lastInsertRowid)
for (const [repo, prefix] of [
  [ALPHA, 'AL'],
  [BETA, 'BE'],
  [USERS, 'US'],
]) {
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(projectId, repo, prefix)
}
// An existing item a draft depends on and names: filing never touches it.
db.prepare(
  "INSERT INTO work_item (id, title, priority, desc, cursor, repo, issue, project_id) VALUES ('US-216', 'Existing users API', 'Low', 'Already here.', 3, ?, 216, ?)",
).run(USERS, projectId)
stub.addIssue(USERS, { number: 216, title: 'Existing users API' })

const lines = (prefix) => [1, 2, 3].map((n) => `${prefix} line ${n}.`)
const draft = (id, repo, title, dependsOn, extra = {}) => ({
  id,
  repo,
  title,
  outcome: `${title}, done well.`,
  metric: lines(`${title} metric`),
  guardrails: lines(`${title} guardrail`),
  depends_on: dependsOn,
  must_also_cover: [],
  ...extra,
})
// Eight drafts over three repos, in display order. #6 names #3 in its text
// only, so it is filed after #3 although it is listed first.
const DOC = {
  items: [
    draft('#1', ALPHA, 'Lay the schema', []),
    draft('#2', BETA, 'Read the schema', ['#1'], { outcome: 'Reads what #1 lays down, through acme/alpha#7.' }),
    draft('#6', USERS, 'Users page', [], { outcome: 'Shows what #3 serves.', must_also_cover: ['the empty state'] }),
    draft('#3', USERS, 'Users endpoint', ['US-216'], { outcome: 'Extends US-216.', priority: 'Critical', lane: 'trivial' }),
    draft('#4', ALPHA, 'Join them', ['#2', '#3']),
    draft('#5', BETA, 'Backfill run', ['#4'], { kind: 'task', priority: 'Low' }),
    draft('#7', ALPHA, 'Wire it up', ['#5', '#6']),
    draft('#8', BETA, 'Next roadmap', ['#7'], { kind: 'plan' }),
  ],
  shared_guardrails: ['No new runtime dependency.'],
  open_questions: [],
}
const FILING_ORDER = ['#1', '#2', '#3', '#6', '#4', '#5', '#7', '#8']

let nextPlan = 90
function draftedPlan(doc = DOC, { local = false } = {}) {
  const issue = nextPlan++
  const id = `AL-${issue}`
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, kind, project_id, repo, issue) VALUES (?, ?, 'High', ?, 'plan', ?, ?, ?)",
  ).run(id, `Plan ${id}`, PLAN_DRAFT_STEP_INDEX, projectId, local ? null : ALPHA, local ? null : issue)
  const saved = planDraft.ingestDraft(store.getItem(id), null, doc, 'PM')
  assert.equal(saved.ok, true, JSON.stringify(saved))
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, id)
  return id
}

const approve = (id, pin = PIN, payload = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/items/${id}/move`,
    headers: { cookie: owner.cookie, ...(pin ? { 'x-human-key': pin } : {}) },
    payload: { action: 'approve', from: stepKeyAt(APPROVE_FILE_GATE_INDEX), ...payload },
  })
const putDraft = (id, body) =>
  app.inject({ method: 'PUT', url: `/api/items/${id}/plan-draft`, headers: { cookie: owner.cookie, 'x-human-key': PIN }, payload: body })
const getDraft = (id) => app.inject({ method: 'GET', url: `/api/items/${id}/plan-draft`, headers: { cookie: owner.cookie } })

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}
const cursorOf = (id) => store.getItem(id).cursor
const keysOf = (id) => Object.fromEntries(Object.entries(filedMap(id)).map(([n, e]) => [n, e.key]))
const marker = (id) => `horizon-spawned-by: ${id} key=plan-file `
const planIssues = (id) => [ALPHA, BETA, USERS].flatMap((repo) => stub.repoIssues(repo).filter((i) => i.body.includes(marker(id))))
const planCreates = (id) => stub.creates().filter((c) => c.body.body.includes(marker(id)))
const filingRuns = (id) => db.prepare('SELECT status FROM step_run WHERE item_id = ? AND step_index = ? ORDER BY id').all(id, FILE_ITEMS)
const depsOf = (id) => db.prepare('SELECT depends_on_id FROM work_item_dependency WHERE item_id = ? ORDER BY depends_on_id').all(id).map((r) => r.depends_on_id)
const byId = new Map(DOC.items.map((d) => [d.id, d]))

let filedPlan
let filedKeys

test('an 8-draft Plan over 3 repos files every draft in dependency order, with every #n rewritten, while other items are created', async () => {
  const id = draftedPlan()
  // Other issues and local items appear between the filing's GitHub calls.
  let others = 0
  stub.hooks.beforeCreate = async (repo) => {
    const other = stub.addIssue(repo, { title: `Concurrent ${++others}` })
    store.upsertFromGithub(other, repo)
    await new Promise((r) => setTimeout(r, 1))
  }
  try {
    const res = await approve(id)
    assert.equal(res.statusCode, 200, res.body)
    await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  } finally {
    stub.hooks.beforeCreate = null
  }
  assert.ok(others >= 8)

  const keys = keysOf(id)
  assert.deepEqual(Object.keys(keys).sort(), [...FILING_ORDER].sort())
  assert.deepEqual(filingRuns(id), [{ status: 'done' }])
  // Filed in dependency order: the spawn rows' insertion order.
  const order = db.prepare("SELECT seq FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file' ORDER BY id").all(id)
  assert.deepEqual(
    order.map((r) => `#${r.seq}`),
    FILING_ORDER,
  )

  const creates = planCreates(id)
  assert.equal(creates.length, 8)
  for (const [i, local] of FILING_ORDER.entries()) {
    const d = byId.get(local)
    const key = keys[local]
    const child = store.getItem(key)
    assert.equal(child.repo, d.repo, `${local} filed in the wrong repo`)
    // Each item's dependencies became edges to the real keys, all filed first.
    const expected = d.depends_on.map((dep) => keys[dep] ?? dep).sort()
    assert.deepEqual(depsOf(key), expected, `${local}'s edges`)
    for (const dep of d.depends_on.filter((dep) => dep.startsWith('#'))) assert.ok(FILING_ORDER.indexOf(dep) < i, `${local} filed before ${dep}`)
    // Its issue names the Plan and carries no plan-local id.
    const body = creates.find((c) => c.path === `/repos/${d.repo}/issues` && c.body.title === d.title).body.body
    assert.match(body, new RegExp(`Filed by Plan ${id}\\.`))
    assert.doesNotMatch(body, /(?<![\w/.-])#[1-9]/, `${local}'s issue still names a plan-local id`)
    assert.match(child.desc, new RegExp(`Filed by Plan ${id}`))
    assert.equal(child.kind, d.kind ?? 'change')
    assert.equal(child.lane, d.lane ?? null)
    assert.equal(child.priority, d.priority ?? 'High')
  }
  // Text references became real keys; a real key and owner/repo#n stayed.
  assert.match(store.getItem(keys['#2']).desc, new RegExp(`Reads what ${keys['#1']} lays down, through acme/alpha#7\\.`))
  assert.match(store.getItem(keys['#6']).desc, new RegExp(`Shows what ${keys['#3']} serves\\.\\n\\n\\*\\*Must also cover\\*\\*\\n- the empty state`))
  assert.match(store.getItem(keys['#3']).desc, /^Extends US-216\./)
  // The shared guardrail is on every item, after its own.
  assert.match(store.getItem(keys['#4']).guardrails, /Join them guardrail line 3\.\n- No new runtime dependency\./)
  // US-216 is untouched: no write to its issue, no new edge from it.
  const existing = store.getItem('US-216')
  assert.deepEqual([existing.title, existing.desc, existing.priority, existing.cursor], ['Existing users API', 'Already here.', 'Low', 3])
  assert.deepEqual(depsOf('US-216'), [])
  assert.deepEqual(stub.calls.filter((c) => c.method !== 'GET' && c.path.startsWith(`/repos/${USERS}/issues/216`)), [])
  // The Plan does not wait on what it filed.
  assert.deepEqual(depsOf(id), [])
  filedPlan = id
  filedKeys = keys
})

test('every filed issue carries exactly the labels its draft asked for', () => {
  const creates = planCreates(filedPlan)
  for (const d of DOC.items) {
    const create = creates.find((c) => c.path === `/repos/${d.repo}/issues` && c.body.title === d.title)
    const expected = [priorityLabelName(d.priority ?? 'High'), ...(d.kind && d.kind !== 'change' ? [d.kind] : []), ...(d.lane ? [d.lane] : [])]
    assert.deepEqual([...create.body.labels].sort(), expected.sort(), `${d.id}'s labels`)
  }
})

test("File items' output links every filed key, and the Review & close card shows it", () => {
  const { output } = db.prepare('SELECT output FROM step_run WHERE item_id = ? AND step_index = ?').get(filedPlan, FILE_ITEMS)
  for (const local of FILING_ORDER) {
    const key = filedKeys[local]
    assert.ok(output.includes(`- ${local} → [${key}](https://horizon.test/${key.toLowerCase()})`), `${key} is not linked:\n${output}`)
  }
  assert.equal(store.listItems().find((it) => it.id === filedPlan).stepOutputs[FILE_ITEMS].output, output)
})

test('after filing the draft is read-only: GET maps every #n, and PUT is refused with 409 not_editable — also after a send-back', async () => {
  const read = (await getDraft(filedPlan)).json()
  assert.equal(read.editable, false)
  for (const local of FILING_ORDER) assert.deepEqual(read.filed[local], { key: filedKeys[local], status: 'filed' })
  const edited = structuredClone(DOC)
  edited.items[0].title = 'Lay the schema again'
  const refused = await putDraft(filedPlan, { base_version: read.version, doc: edited })
  assert.equal(refused.statusCode, 409)
  assert.deepEqual(refused.json(), { error: 'not_editable' })
  // Back inside the edit window, a filed Plan still refuses.
  orchestrator.cancel(filedPlan)
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, filedPlan)
  const again = await putDraft(filedPlan, { base_version: read.version, doc: edited })
  assert.deepEqual([again.statusCode, again.json()], [409, { error: 'not_editable' }])
  assert.equal(planDraft.currentDraft(filedPlan).version, read.version)
})

test('a filing that fails at draft #5 keeps #1-#4 and their keys; the retry files only the rest — 8 items, no duplicates', async () => {
  const id = draftedPlan()
  stub.hooks.afterCreate = () => {
    if (planCreates(id).length === 5) stub.hooks.createStatus[BETA] = 502 // #1, #2, #3, #6, #4 filed; #5 is next
  }
  try {
    assert.equal((await approve(id)).statusCode, 200)
    await until(() => store.getItem(id).paused, 'the failed filing to pause the Plan')
  } finally {
    stub.hooks.afterCreate = null
    delete stub.hooks.createStatus[BETA]
  }
  assert.equal(cursorOf(id), FILE_ITEMS)
  const first = filedMap(id)
  assert.equal(first['#5'].status, 'failed')
  assert.match(first['#5'].error, /GitHub returned 502/)
  const firstKeys = keysOf(id)
  for (const local of ['#1', '#2', '#3', '#4', '#6']) assert.equal(first[local].status, 'filed')

  assert.equal(store.setPaused(id, false).ok, true)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'the retry to finish')
  const keys = keysOf(id)
  assert.equal(Object.keys(keys).length, 8)
  assert.ok(Object.values(filedMap(id)).every((e) => e.status === 'filed' && e.key))
  for (const local of ['#1', '#2', '#3', '#4', '#6']) assert.equal(keys[local], firstKeys[local], `${local} got a new key`)
  assert.equal(planIssues(id).length, 8, 'exactly 8 issues')
  assert.equal(new Set(Object.values(keys)).size, 8, 'no duplicate key')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file'").get(id).n, 8)
  assert.deepEqual(depsOf(keys['#5']), [keys['#4']])
  assert.deepEqual(
    filingRuns(id).map((r) => r.status),
    ['cancelled', 'done'],
  )
})

test('a second kick while File items is filing is a no-op: one run, 8 issues', async () => {
  const id = draftedPlan()
  let release
  const held = new Promise((r) => (release = r))
  stub.hooks.beforeCreate = async () => {
    if (planCreates(id).length === 1) await held
  }
  try {
    assert.equal((await approve(id)).statusCode, 200)
    await until(() => planCreates(id).length === 1, 'the second create to start')
    orchestrator.kick(id)
    orchestrator.kick(id)
    assert.deepEqual(filingRuns(id), [{ status: 'active' }])
    release()
    await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  } finally {
    stub.hooks.beforeCreate = null
  }
  assert.deepEqual(filingRuns(id), [{ status: 'done' }])
  assert.equal(planIssues(id).length, 8)
})

test('a restart mid-filing re-runs File items and files no duplicate, even of an issue created just before it', async () => {
  const id = draftedPlan()
  // The first run stops after three drafts…
  stub.hooks.afterCreate = () => {
    if (planCreates(id).length === 3) stub.hooks.createStatus[USERS] = 500 // #6 is next
  }
  try {
    assert.equal((await approve(id)).statusCode, 200)
    await until(() => store.getItem(id).paused, 'the first run to stop')
  } finally {
    stub.hooks.afterCreate = null
    delete stub.hooks.createStatus[USERS]
  }
  // …and the database is left as a crash would leave it: #6's issue exists on
  // GitHub but its row still says 'filing', and the run is still active.
  const row = db.prepare("SELECT * FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file' AND seq = 6").get(id)
  const payload = JSON.parse(row.payload_json)
  stub.addIssue(USERS, { title: payload.title, body: `Already created.\n\n<!-- ${marker(id)}seq=6 -->` })
  db.prepare("UPDATE item_spawn SET status = 'filing', error = NULL WHERE id = ?").run(row.id)
  db.prepare('UPDATE work_item SET paused = 0, paused_at = NULL WHERE id = ?').run(id)
  db.prepare("INSERT INTO step_run (item_id, step_index, attempt, agent, status) VALUES (?, ?, 2, 'Horizon', 'active')").run(id, FILE_ITEMS)
  // An agent run elsewhere is not a server step's: a restart leaves it alone.
  const other = db.prepare("INSERT INTO step_run (item_id, step_index, attempt, agent, status) VALUES ('US-216', 3, 1, 'PM', 'active')").run().lastInsertRowid

  // What boot does: close the server step's run, then resume the item.
  assert.equal(orchestrator.closeOrphanedServerRuns(), 1)
  assert.equal(db.prepare('SELECT status FROM step_run WHERE id = ?').get(other).status, 'active')
  db.prepare("UPDATE step_run SET status = 'cancelled' WHERE id = ?").run(other)
  orchestrator.kick(id)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'the re-run to finish')
  assert.equal(planIssues(id).length, 8, 'exactly 8 issues')
  assert.equal(planCreates(id).length, 8 + 1 - 1, 'one create per draft, plus the failed one, less the one the crash made')
  assert.deepEqual(
    filingRuns(id).map((r) => r.status),
    ['cancelled', 'cancelled', 'done'],
  )
})

// HZ-991: an out-of-scope draft no longer stops filing (the old line 52). It
// is held, as is each draft that names it; the rest file.
test('a draft in a repo outside the Plan’s scope is held with the drafts that need it, and the in-scope rest file', async () => {
  const id = draftedPlan()
  store.setScopeRepos(id, [ALPHA, USERS])
  assert.equal((await approve(id)).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.deepEqual(Object.keys(keysOf(id)).sort(), ['#1', '#3', '#6'])
  assert.equal(stub.repoIssues(BETA).filter((i) => i.body.includes(marker(id))).length, 0, 'an issue was created in acme/beta')
  const holds = db.prepare('SELECT seq, reason, project_id FROM plan_hold WHERE plan_id = ? ORDER BY seq').all(id)
  assert.deepEqual(holds, [
    { seq: 2, reason: 'out_of_scope', project_id: null },
    { seq: 4, reason: 'needs_held', project_id: null },
    { seq: 5, reason: 'out_of_scope', project_id: null },
    { seq: 7, reason: 'needs_held', project_id: null },
    { seq: 8, reason: 'out_of_scope', project_id: null },
  ])
})

test('Approve & file without the PIN is refused on Autopilot and files nothing', async () => {
  const id = draftedPlan()
  const before = stub.creates().length
  const res = await approve(id, null)
  assert.equal(res.statusCode, 401)
  assert.equal(cursorOf(id), APPROVE_FILE_GATE_INDEX)
  assert.equal(stub.creates().length, before)
  assert.equal(STEPS[APPROVE_FILE_GATE_INDEX].humanOnly, true)
})

// ---- HZ-642: one Autopilot choice for every item the Plan files ----

const OFF_LABEL = 'autopilot-off'
const hasOffLabel = (create) => (create.body.labels || []).includes(OFF_LABEL)
const autopilotOffOf = (key) => db.prepare('SELECT autopilot_off FROM work_item WHERE id = ?').get(key).autopilot_off
const fileApprovals = (id) =>
  db
    .prepare("SELECT decision, filed_autopilot FROM gate_decision WHERE item_id = ? AND step_index = ? ORDER BY id")
    .all(id, APPROVE_FILE_GATE_INDEX)
const spawnRows = (id) => db.prepare("SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file'").get(id).n

// The Plan back at Approve & file through a real send-back: the filing run is
// cancelled and the cursor put back at the gate (as the read-only test above
// does), then the gate's send-back returns it to Draft items, and the
// redrafted Plan returns to the gate. HZ-712 retired the send-back HTTP route;
// gateActions.sendBack is the path it ran, and it records the rejected
// gate_decision row the choice history below counts.
async function sendBackToGate(id) {
  orchestrator.cancel(id)
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, id)
  const res = await app.gateActions.sendBack(id, { feedback: 'Not yet.', targetStepIndex: PLAN_DRAFT_STEP_INDEX }, owner.user.name)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(cursorOf(id), PLAN_DRAFT_STEP_INDEX)
  orchestrator.cancel(id)
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(APPROVE_FILE_GATE_INDEX, id)
}

test('HZ-642 metric 1: approving with "Off for these items" files every item with the autopilot-off label and autopilot_off = 1', async () => {
  const id = draftedPlan()
  const res = await approve(id, PIN, { filedAutopilot: 'off' })
  assert.equal(res.statusCode, 200, res.body)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.deepEqual(fileApprovals(id), [{ decision: 'approved', filed_autopilot: 'off' }])
  const creates = planCreates(id)
  assert.equal(creates.length, 8)
  for (const create of creates) assert.ok(hasOffLabel(create), `${create.body.title} was filed without ${OFF_LABEL}`)
  const keys = keysOf(id)
  for (const local of FILING_ORDER) assert.equal(autopilotOffOf(keys[local]), 1, `${local} imported with Autopilot on`)
})

test('HZ-642 metric 2: approving with "Project default" files every item without the label and autopilot_off = 0', async () => {
  const id = draftedPlan()
  const res = await approve(id, PIN, { filedAutopilot: 'default' })
  assert.equal(res.statusCode, 200, res.body)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.deepEqual(fileApprovals(id), [{ decision: 'approved', filed_autopilot: 'default' }])
  const creates = planCreates(id)
  assert.equal(creates.length, 8)
  for (const create of creates) assert.ok(!hasOffLabel(create), `${create.body.title} was filed with ${OFF_LABEL}`)
  const keys = keysOf(id)
  for (const local of FILING_ORDER) assert.equal(autopilotOffOf(keys[local]), 0)
})

test('HZ-642 metric 3: the choice is saved with each approval; after a send-back the re-approval files with its own choice', async () => {
  const id = draftedPlan()
  // The first approval holds every draft (HZ-991), so nothing is filed.
  assert.equal((await approve(id, PIN, { filedAutopilot: 'off', filedSubset: [] })).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'the first filing to finish')
  assert.equal(spawnRows(id), 0, 'the old choice was frozen into a filing row')

  await sendBackToGate(id)
  assert.equal((await approve(id, PIN, { filedAutopilot: 'default' })).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'the re-approved filing to finish')

  // Both approvals keep their own choice; the newest one filed the items.
  assert.deepEqual(fileApprovals(id), [
    { decision: 'approved', filed_autopilot: 'off' },
    { decision: 'rejected', filed_autopilot: null },
    { decision: 'approved', filed_autopilot: 'default' },
  ])
  const creates = planCreates(id)
  assert.equal(creates.length, 8)
  for (const create of creates) assert.ok(!hasOffLabel(create), `${create.body.title} was filed with the old choice`)
  const keys = keysOf(id)
  for (const local of FILING_ORDER) assert.equal(autopilotOffOf(keys[local]), 0)
})

test('HZ-642: items filed before a send-back are never relabelled by a re-approval with the other choice', async () => {
  const id = draftedPlan()
  stub.hooks.afterCreate = () => {
    if (planCreates(id).length === 5) stub.hooks.createStatus[BETA] = 502 // #1, #2, #3, #6, #4 filed; #5 fails
  }
  try {
    assert.equal((await approve(id, PIN, { filedAutopilot: 'off' })).statusCode, 200)
    await until(() => store.getItem(id).paused, 'the failed filing to pause the Plan')
  } finally {
    stub.hooks.afterCreate = null
    delete stub.hooks.createStatus[BETA]
  }
  const early = ['#1', '#2', '#3', '#6', '#4']
  const firstKeys = keysOf(id)
  const earlyIssues = early.map((local) => store.getItem(firstKeys[local]))
  for (const child of earlyIssues) assert.equal(child.autopilot_off, 1)
  // HZ-1066: the first filing's title renames land before the send-back.
  await titleTestHooks.settled()
  const callsBefore = stub.calls.length

  await sendBackToGate(id)
  assert.equal((await approve(id, PIN, { filedAutopilot: 'default' })).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'the re-approved filing to finish')

  const keys = keysOf(id)
  for (const local of early) assert.equal(keys[local], firstKeys[local], `${local} was filed again`)
  // No label add, edit or removal on an issue filed before the send-back…
  const later = stub.calls.slice(callsBefore).filter((c) => c.method !== 'GET')
  for (const child of earlyIssues) {
    const issuePath = `/repos/${child.repo}/issues/${child.issue}`
    assert.deepEqual(
      later.filter((c) => c.path === issuePath || c.path.startsWith(`${issuePath}/`)),
      [],
      `${child.id}'s issue was written to`,
    )
    assert.equal(autopilotOffOf(child.id), 1, `${child.id} lost its Autopilot-off label`)
  }
  // …#5 keeps the choice its failed row froze, and the rest file with the new one.
  assert.equal(autopilotOffOf(keys['#5']), 1)
  for (const local of ['#7', '#8']) assert.equal(autopilotOffOf(keys[local]), 0)
  // US-216 stays untouched.
  assert.deepEqual(stub.calls.filter((c) => c.method !== 'GET' && c.path.startsWith(`/repos/${USERS}/issues/216`)), [])
})

for (const mode of ['off', 'shadow']) {
  test(`HZ-642: in the ${mode} project a posted "off" is stored as "default", logged, and files no label`, async () => {
    const id = draftedPlan()
    db.prepare('UPDATE project SET autopilot = ? WHERE id = ?').run(mode, projectId)
    try {
      assert.equal((await approve(id, PIN, { filedAutopilot: 'off' })).statusCode, 200)
    } finally {
      db.prepare("UPDATE project SET autopilot = 'on' WHERE id = ?").run(projectId)
    }
    await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
    assert.deepEqual(fileApprovals(id), [{ decision: 'approved', filed_autopilot: 'default' }])
    const events = db.prepare('SELECT text FROM event WHERE item_id = ?').all(id).map((e) => e.text)
    assert.ok(
      events.some((text) => text.includes(`Autopilot is ${mode} for this project`)),
      `no downgrade event: ${events.join(' | ')}`,
    )
    assert.ok(planCreates(id).every((create) => !hasOffLabel(create)))
  })
}

test('HZ-642: a Plan filed as local items (no GitHub repo) with "Off" files every item with autopilot_off = 1', async () => {
  const id = draftedPlan(DOC, { local: true })
  const before = stub.creates().length
  assert.equal((await approve(id, PIN, { filedAutopilot: 'off' })).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.equal(stub.creates().length, before, 'a local Plan created a GitHub issue')
  const keys = keysOf(id)
  assert.equal(Object.keys(keys).length, 8)
  for (const local of FILING_ORDER) {
    assert.match(keys[local], /^LOC-\d+$/)
    assert.equal(autopilotOffOf(keys[local]), 1, `${local} was filed with Autopilot on`)
  }
})

// ---- HZ-991: file some, hold the rest ----

// A second project, Market Data, owns acme/fx. A Roadmap Plan's draft there
// is held for Market Data and never filed.
const FX = 'acme/fx'
const marketId = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Market Data', 1)").run().lastInsertRowid)
db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(marketId, FX, 'FX')
const DOC_FX = { ...DOC, items: [...DOC.items, draft('#9', FX, 'Publish the FX snapshot', [])] }

const holdRows = (id) =>
  db.prepare('SELECT seq, draft_version, reason, state, project_id, created_by FROM plan_hold WHERE plan_id = ? ORDER BY seq, id').all(id)
const spawnSeqRows = (id, seq) => db.prepare("SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file' AND seq = ?").get(id, seq).n
const workItemsIn = (repo) => db.prepare('SELECT COUNT(*) AS n FROM work_item WHERE repo = ?').get(repo).n
const lastFileApproval = (id) =>
  db.prepare("SELECT filed_subset FROM gate_decision WHERE item_id = ? AND step_index = ? AND decision = 'approved' ORDER BY id DESC LIMIT 1").get(id, APPROVE_FILE_GATE_INDEX)
const fileHeldReq = (id, seqs, headers = { cookie: owner.cookie, 'x-human-key': PIN }) =>
  app.inject({ method: 'POST', url: `/api/items/${id}/held/file`, headers, payload: { seqs } })
const handOff = (id, seq, headers = { cookie: owner.cookie, 'x-human-key': PIN }) =>
  app.inject({ method: 'POST', url: `/api/items/${id}/held/${seq}/hand-off`, headers, payload: {} })
const heldIds = (id) => (store.spawnFields(id).heldDrafts ?? []).map((h) => h.draft)

let subsetPlan

test('HZ-991 metric 1: one Approve & file with one PIN, choosing 3 of 8, files exactly those 3 and holds the other 5 with their text', async () => {
  const id = draftedPlan()
  const res = await approve(id, PIN, { filedSubset: [1, 2, 3] })
  assert.equal(res.statusCode, 200, res.body)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.deepEqual(Object.keys(keysOf(id)).sort(), ['#1', '#2', '#3'])
  assert.equal(spawnRows(id), 3)
  assert.equal(planIssues(id).length, 3)
  assert.equal(lastFileApproval(id).filed_subset, '[1,2,3]')
  const version = planDraft.currentDraft(id).version
  assert.deepEqual(
    holdRows(id).map((h) => [h.seq, h.reason, h.state, h.draft_version]),
    [4, 5, 6, 7, 8].map((seq) => [seq, 'not_chosen', 'held', version]),
  )
  // The Plan's item list: 3 filed members, and the 5 held drafts with their titles, never counted as members.
  const fields = store.spawnFields(id)
  assert.equal(fields.spawned.length, 3)
  assert.deepEqual(
    fields.heldDrafts.map((h) => [h.draft, h.title, h.state]),
    ['#4', '#5', '#6', '#7', '#8'].map((n) => [n, byId.get(n).title, 'held']),
  )
  assert.deepEqual(fields.heldDrafts.find((h) => h.draft === '#4').dependsOn, [`#2 → ${keysOf(id)['#2']}`, `#3 → ${keysOf(id)['#3']}`])
  assert.equal(store.listItems().find((it) => it.id === id).heldDrafts.length, 5)
  const read = (await getDraft(id)).json()
  assert.deepEqual(Object.keys(read.held), ['#4', '#5', '#6', '#7', '#8'])
  assert.deepEqual(read.held['#5'], { reason: 'not_chosen', state: 'held', projectId: null, projectName: null })
  subsetPlan = id
})

test('HZ-991 metric 2: File held files only the chosen held drafts; a repeat, and a double click, create no duplicate item_spawn row', async () => {
  const id = subsetPlan
  const first = await fileHeldReq(id, [6, 4])
  assert.equal(first.statusCode, 200, first.body)
  const keys = keysOf(id)
  assert.deepEqual(first.json().filed, [
    { draft: '#6', key: keys['#6'] },
    { draft: '#4', key: keys['#4'] },
  ])
  assert.deepEqual(first.json().alreadyFiled, [])
  assert.equal(spawnRows(id), 5)
  assert.deepEqual(depsOf(keys['#4']), [keys['#2'], keys['#3']].sort())
  assert.deepEqual(heldIds(id), ['#5', '#7', '#8'])

  const again = await fileHeldReq(id, [6, 4])
  assert.equal(again.statusCode, 200, again.body)
  assert.deepEqual(again.json(), { ok: true, filed: [], alreadyFiled: ['#6', '#4'] })
  assert.equal(spawnRows(id), 5)

  // Two clicks at once: one item_spawn row for #5.
  const both = await Promise.all([fileHeldReq(id, [5]), fileHeldReq(id, [5])])
  assert.deepEqual(both.map((r) => r.statusCode), [200, 200], both.map((r) => r.body).join(' | '))
  assert.equal(spawnSeqRows(id, 5), 1)
  assert.equal(planIssues(id).length, 6)
  assert.deepEqual(heldIds(id), ['#7', '#8'])
})

test('HZ-991: File held refuses a draft filed at approval, one that needs a held draft, and a Plan not yet approved — writing nothing', async () => {
  const id = subsetPlan
  const before = spawnRows(id)
  const filed = await fileHeldReq(id, [1])
  assert.deepEqual([filed.statusCode, filed.json().error], [400, 'not_held'])
  const needs = await fileHeldReq(id, [8])
  assert.equal(needs.statusCode, 400)
  assert.deepEqual([needs.json().error, needs.json().needs], ['subset_needs_dependency', ['#7']])
  assert.equal(spawnRows(id), before)
  const unapproved = draftedPlan()
  const early = await fileHeldReq(unapproved, [1])
  assert.deepEqual([early.statusCode, early.json().error], [409, 'not_filed_yet'])
  assert.equal(spawnRows(unapproved), 0)
})

test('HZ-991: after a send-back re-versions the draft, an old hold is stale — File held answers 400 not_held', async () => {
  const id = draftedPlan()
  assert.equal((await approve(id, PIN, { filedSubset: [] })).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.equal(spawnRows(id), 0)
  assert.equal(heldIds(id).length, 8)
  await sendBackToGate(id)
  const read = (await getDraft(id)).json()
  const edited = structuredClone(read.doc)
  edited.items[0].title = 'Lay the schema, take two'
  assert.equal((await putDraft(id, { base_version: read.version, doc: edited })).statusCode, 200)
  const stale = await fileHeldReq(id, [1])
  assert.deepEqual([stale.statusCode, stale.json().error], [400, 'not_held'])
  assert.deepEqual(heldIds(id), [])
  assert.equal(spawnRows(id), 0)
})

let fxPlan

test('HZ-991 metric 3: a draft for another project is held and tagged with it; nothing is filed there and the in-scope drafts still file', async () => {
  const id = draftedPlan(DOC_FX)
  const res = await approve(id)
  assert.equal(res.statusCode, 200, res.body)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.deepEqual(Object.keys(keysOf(id)).sort(), [...FILING_ORDER].sort())
  assert.deepEqual(
    holdRows(id).map((h) => [h.seq, h.reason, h.state, h.project_id]),
    [[9, 'other_project', 'held', marketId]],
  )
  assert.equal(workItemsIn(FX), 0)
  assert.equal(stub.repoIssues(FX).length, 0)
  const [held] = store.spawnFields(id).heldDrafts
  assert.deepEqual([held.draft, held.projectId, held.projectName], ['#9', marketId, 'Market Data'])
  assert.deepEqual((await getDraft(id)).json().outside, { '#9': { reason: 'other_project', projectId: marketId, projectName: 'Market Data' } })
  fxPlan = id
})

test('HZ-991 guardrail 2: an other-project draft is never filed through File held, before or after Hand off, and Hand off offers it to that project', async () => {
  const id = fxPlan
  const before = await fileHeldReq(id, [9])
  assert.deepEqual([before.statusCode, before.json().error], [400, 'other_project'])
  // A Roadmap member outside Market Data can't hand its text over there.
  const member = loginFixtureUser(auth, config, { email: 'roadmap-only@example.com', name: 'Roadmap Only', role: 'member' })
  db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(projectId, member.user.id)
  const salt = crypto.randomBytes(16)
  db.prepare('UPDATE user SET gate_pin_hash = ? WHERE id = ?').run(`${salt.toString('hex')}:${crypto.scryptSync(PIN, salt, 32).toString('hex')}`, member.user.id)
  const refused = await handOff(id, 9, { cookie: member.cookie, 'x-human-key': PIN })
  assert.deepEqual([refused.statusCode, refused.json().error], [403, 'not_a_project_member'])
  assert.equal(store.spawnFields(id).heldDrafts[0].state, 'held')
  const off = await handOff(id, 9)
  assert.equal(off.statusCode, 200, off.body)
  assert.deepEqual(off.json(), { ok: true, draft: '#9', projectId: marketId })
  assert.equal((await handOff(id, 9)).json().alreadyHandedOff, true)
  const after = await fileHeldReq(id, [9])
  assert.deepEqual([after.statusCode, after.json().error], [400, 'other_project'])
  assert.equal(workItemsIn(FX), 0)
  assert.equal(store.spawnFields(id).heldDrafts[0].state, 'handed_off')
  // Offered to Market Data's Plans (title, outcome and repo), never to Roadmap's.
  const offer = { plan: id, draft: '#9', title: 'Publish the FX snapshot', outcome: 'Publish the FX snapshot, done well.', repo: FX }
  assert.deepEqual(store.handedOffTo(marketId), [offer])
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, kind, project_id) VALUES ('FX-1', 'FX roadmap', 'High', 0, 'plan', ?)").run(marketId)
  assert.deepEqual(orchestrator.planScopeField(store.getItem('FX-1')).plan_scope.handed_off, [offer])
  assert.equal(Object.hasOwn(orchestrator.planScopeField(store.getItem(id)).plan_scope, 'handed_off'), false)
  // A not-chosen hold is no other project's.
  const notOther = await handOff(subsetPlan, 7)
  assert.deepEqual([notOther.statusCode, notOther.json().error], [400, 'not_other_project'])
})

test('HZ-991: Approve & file refuses a subset with an unknown or other-project draft, or one that needs a held draft — nothing is written', async () => {
  const id = draftedPlan(DOC_FX)
  for (const [subset, error, extra] of [
    [[1, 12], 'bad_subset', { draft: '#12' }],
    [[1, 9], 'bad_subset', { draft: '#9' }],
    [[2], 'subset_needs_dependency', { draft: '#2', needs: ['#1'] }],
  ]) {
    const res = await approve(id, PIN, { filedSubset: subset })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error, error)
    for (const [field, value] of Object.entries(extra)) assert.deepEqual(res.json()[field], value)
  }
  assert.equal(cursorOf(id), APPROVE_FILE_GATE_INDEX)
  assert.equal(lastFileApproval(id), undefined)
  assert.deepEqual(holdRows(id), [])
})

test('HZ-991 metric 5: Approve & file with no subset stores none, holds nothing and files every in-scope draft', async () => {
  const id = draftedPlan()
  assert.equal((await approve(id)).statusCode, 200)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.equal(lastFileApproval(id).filed_subset, null)
  assert.deepEqual(holdRows(id), [])
  assert.equal(spawnRows(id), 8)
  assert.equal(Object.hasOwn(store.spawnFields(id), 'heldDrafts'), false)
})

// HZ-1051: a token is 403 human_session_required; a session without the PIN stays 401.
test('HZ-991 guardrail 1: an API token gets 403 on File held, Hand off and an Approve & file with a subset, and writes no row', async () => {
  const token = loginFixtureToken(auth, owner.user)
  const id = draftedPlan()
  const holdsBefore = db.prepare('SELECT COUNT(*) AS n FROM plan_hold').get().n
  const moved = await app.inject({
    method: 'POST',
    url: `/api/items/${id}/move`,
    headers: { ...token.headers, 'x-human-key': PIN },
    payload: { action: 'approve', from: stepKeyAt(APPROVE_FILE_GATE_INDEX), filedSubset: [1] },
  })
  assert.equal(moved.statusCode, 403)
  assert.equal(cursorOf(id), APPROVE_FILE_GATE_INDEX)
  assert.equal(lastFileApproval(id), undefined)
  assert.equal((await fileHeldReq(subsetPlan, [7], { ...token.headers, 'x-human-key': PIN })).statusCode, 403)
  assert.equal((await handOff(fxPlan, 9, { ...token.headers, 'x-human-key': PIN })).statusCode, 403)
  assert.equal((await fileHeldReq(subsetPlan, [7], { cookie: owner.cookie })).statusCode, 401, 'a session without the PIN')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plan_hold').get().n, holdsBefore)
  assert.deepEqual(heldIds(subsetPlan), ['#7', '#8'])
})

test('HZ-991 guardrail 4: a Plan approved before holds existed, with an other-project draft, files its in-scope drafts and changes no stored row', async () => {
  const id = draftedPlan(DOC_FX)
  // Approved by an older build: an approved row with no filed_subset and no hold, the cursor at File items.
  const approval = Number(
    db
      .prepare("INSERT INTO gate_decision (item_id, step_index, decision, notes, decided_by, filed_autopilot) VALUES (?, ?, 'approved', '', 'Old build', 'default')")
      .run(id, APPROVE_FILE_GATE_INDEX).lastInsertRowid,
  )
  const snapshot = () => ({
    spawn: db.prepare('SELECT * FROM item_spawn ORDER BY id').all(),
    drafts: db.prepare('SELECT * FROM plan_draft ORDER BY item_id, version').all(),
  })
  const before = snapshot()
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(FILE_ITEMS, id)
  orchestrator.kick(id)
  await until(() => cursorOf(id) === REVIEW_CLOSE, 'File items to finish')
  assert.equal(spawnRows(id), 8)
  assert.equal(workItemsIn(FX), 0)
  assert.deepEqual(holdRows(id).map((h) => [h.seq, h.reason, h.project_id, h.created_by]), [[9, 'other_project', marketId, 'Horizon']])
  assert.equal(db.prepare('SELECT approval_id FROM plan_hold WHERE plan_id = ?').get(id).approval_id, approval)
  const after = snapshot()
  assert.deepEqual(after.drafts, before.drafts)
  assert.deepEqual(after.spawn.slice(0, before.spawn.length), before.spawn)
})
