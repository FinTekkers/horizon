// HZ-1045: the `ui` flag's one writer, uiWork.js applyUiChange, and what it
// does to "Design the screens" on the farm path (completeFarmRun).
//
// - Metric 2: the outcome step (step 0) answering `ui_change: true` attaches the
//   ui-only design sub-step before step 1, step 1 is not asked for the
//   design_needed verdict, and the round's brief is the agent's reason.
//   Anything but a real `true`, or a stale run, changes nothing.
// - Metric 3: removal before the anchor finished, mid-round, after the round
//   and past the first gate; one event per change, none on a repeat.
// - Guardrail 1: the snapshot only grows and substep_cursor never moves.
// - Guardrail 2: a sub-step matched by repo as well is never skipped by it.
// - Guardrail 4: the agent's label write failing keeps the flag, and a sync
//   keeps an agent's flag until it has seen the label.
//
// The projects' steps.json files live in a temp HORIZON_FARM_DIR; GitHub and
// the farm are one stubbed fetch.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const farmDir = mkdtempSync(join(tmpdir(), 'horizon-ui-work-farm-'))
process.env.HORIZON_FARM_DIR = farmDir
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-ui-work-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
process.env.FARM_RECOVERY_POLL_MS = String(60 * 60 * 1000)
for (const key of ['FARM_STEP_INDEXES', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'HORIZON_REPO']) delete process.env[key]

const METRIC = 1
const UI_DESIGN = { id: 'design-screens', label: 'Design the screens', kind: 'opening', anchor: METRIC, output: 'design', applies: { labels: ['ui'] } }
function writeSteps(slug, substeps) {
  mkdirSync(join(farmDir, 'projects', slug), { recursive: true })
  writeFileSync(join(farmDir, 'projects', slug, 'steps.json'), JSON.stringify({ substeps }))
}
writeSteps('ui-work', [UI_DESIGN])
writeSteps('mixed', [{ ...UI_DESIGN, applies: { labels: ['ui'], repos: ['Acme/mixed'] } }])

// The issue GitHub hands back after a label write.
const readBack = (number) => ({ number, title: `Item ${number}`, body: 'Ship it.', state: 'open', labels: [{ name: 'ui' }] })

const posts = []
let ghCalls = []
let labelFail = false
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts = {}) => {
  const body = opts?.body ? JSON.parse(opts.body) : null
  const reply = (status, json = {}) => ({ ok: status < 300, status, json: async () => json, text: async () => JSON.stringify(json) })
  if (String(url).startsWith('http://farm.test')) {
    if (String(url).includes('/steps/run')) posts.push(body)
    return reply(200, String(url).endsWith('/farm/status') ? { status: 'running' } : {})
  }
  const path = String(url).replace('https://api.github.com', '')
  ghCalls.push({ method: opts.method || 'GET', path, body })
  if (labelFail) return reply(500, { message: 'boom' })
  const issue = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(path)
  if (issue) return reply(200, readBack(Number(issue[1])))
  return reply(201)
}
after(() => {
  globalThis.fetch = realFetch
})

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const uiWork = await import('../src/uiWork.js')
const { encodePending, recordRound } = await import('../src/designRounds.js')
const { approveCanvas, designApprovable, pendingCanvas } = await import('../src/designSpec.js')
const { requiredStepIndex } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })

const GUARDRAILS = requiredStepIndex('Set guardrails')
const FIRST_GATE = requiredStepIndex('Approve & prioritize this work')
const OPTIONS = requiredStepIndex('Plan options & trade-offs (pros / cons)')
const GOLDEN = { id: 'golden-cases', label: 'Golden test cases', kind: 'opening', anchor: METRIC, persona: null, output: 'golden_cases', applies: { labels: ['valuation'], repos: [], paths: [] } }
// The design entry as validateSubsteps normalizes it into a snapshot.
const SNAP_DESIGN = { ...UI_DESIGN, persona: null, applies: { labels: ['ui'], repos: [], paths: [] } }

const projects = {}
for (const [name, repo, backend] of [
  ['UI work', 'Acme/ui-work', 'github'],
  ['Mixed', 'Acme/mixed', 'github'],
  ['Plain', 'Acme/plain', 'github'],
  ['Sl work', 'Acme/sl-work', 'sl'],
]) {
  const project = store.createProject(name)
  assert.ok(project.ok)
  assert.ok(store.addRepoToProject(project.id, repo, backend).ok)
  db.prepare('UPDATE project SET enabled = 1 WHERE id = ?').run(project.id)
  projects[repo] = project.id
}

let nextIssue = 100
// One item row, inserted as it would be at intake, at `cursor`.
function insertItem({ repo = 'Acme/ui-work', cursor = 0, ui = 0, uiSource = null, labelSeen = ui, substeps = null, substepCursor = null, pending = null, slTask = false } = {}) {
  const number = nextIssue++
  const prefix = db.prepare('SELECT prefix FROM project_repo WHERE repo = ?').get(repo).prefix
  const id = `${prefix}-${number}`
  db.prepare(
    `INSERT INTO work_item (id, title, priority, cursor, project_id, repo, issue, task_id, backend, desc, metric, guardrails, substeps_json, substep_cursor, substep_pending_json, ui, ui_source, ui_label_seen)
     VALUES (?, ?, 'Medium', ?, ?, ?, ?, ?, ?, 'Ship it.', '1. m', 'Tests pass.', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    `Item ${number}`,
    cursor,
    projects[repo],
    repo,
    slTask ? null : number,
    slTask ? String(number) : null,
    slTask ? 'sl' : 'github',
    substeps && JSON.stringify(substeps),
    substepCursor,
    pending,
    ui,
    uiSource,
    labelSeen ? 1 : 0,
  )
  return { id, number, repo }
}
const sync = ({ number, repo }, labels) => store.upsertFromGithub({ number, title: `Item ${number}`, body: 'Ship it.', state: 'open', labels: labels.map((name) => ({ name })) }, repo)

const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
const runs = (id) => db.prepare('SELECT id, step_index, substep_id, status FROM step_run WHERE item_id = ? ORDER BY id').all(id)
const activeRun = (id) => runs(id).find((r) => r.status === 'active')
const rounds = (id) => db.prepare('SELECT round, kind, brief, run_id FROM substep_round WHERE item_id = ? ORDER BY round').all(id)
const texts = (id) => db.prepare('SELECT text FROM event WHERE item_id = ? ORDER BY id').all(id).map((e) => e.text)
// The ui change events, not the existing skip text a removal can lead to.
const uiEvents = (id) => texts(id).filter((t) => /UI work|ui label/.test(t) && !t.startsWith('Skipped “'))
const uiLabelCalls = () => ghCalls.filter((c) => c.path.includes('/labels') && (c.body?.name === 'ui' || c.body?.labels?.includes('ui') || c.path.endsWith('/labels/ui')))
const snapshotIds = (id) => (row(id).substeps_json == null ? [] : JSON.parse(row(id).substeps_json).map((s) => s.id))

async function waitFor(what, predicate, ms = 3000) {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
async function nextPost(id, count) {
  const mine = () => posts.filter((p) => p.item.id === id)
  await waitFor(`${id}: post ${count}`, () => mine().length >= count)
  return mine()[count - 1]
}

// ---- metric 2: the agent adds it ----

test('metric 2: the outcome step answering ui_change: true attaches the design before step 1, which is not asked the verdict', async () => {
  const item = insertItem()
  orchestrator.kick(item.id)
  const outcomeTask = await nextPost(item.id, 1)
  assert.equal(outcomeTask.ui_verdict, true, 'the outcome step is asked')
  assert.equal(Object.hasOwn(outcomeTask, 'design_verdict'), false)

  await orchestrator.completeFarmRun(activeRun(item.id).id, {
    summary: 'refined the outcome',
    artifacts: { ui_change: true, ui_reason: 'adds a filter to the Board' },
  })
  const after0 = row(item.id)
  assert.deepEqual([after0.ui, after0.ui_source, after0.ui_reason, after0.ui_label_seen], [1, 'agent', 'adds a filter to the Board', 0])
  assert.deepEqual(snapshotIds(item.id), ['design-screens'], 'attached before step 1 is dispatched')
  assert.deepEqual(uiEvents(item.id), ['marked this item as UI work: adds a filter to the Board — added “Design the screens”'])
  // The label write is best effort and not awaited.
  await waitFor('the ui label on the issue', () =>
    ghCalls.some((c) => c.method === 'POST' && c.path === `/repos/${item.repo}/issues/${item.number}/labels` && c.body?.labels?.[0] === 'ui'),
  )

  const metricTask = await nextPost(item.id, 2)
  assert.equal(metricTask.step.index, METRIC)
  assert.equal(Object.hasOwn(metricTask, 'design_verdict'), false, 'the flag is the classification')
  assert.equal(Object.hasOwn(metricTask, 'ui_verdict'), false)
  await orchestrator.completeFarmRun(activeRun(item.id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric' } })

  assert.deepEqual([row(item.id).cursor, row(item.id).substep_cursor], [METRIC, 'design-screens'], 'the design runs')
  const designTask = await nextPost(item.id, 3)
  assert.equal(designTask.substep.id, 'design-screens')
  assert.equal(designTask.design_round.brief, 'Marked as UI work: adds a filter to the Board')
  orchestrator.cancel(item.id)
})

test('metric 2: ui_change false, missing or "yes" attaches nothing and writes no event', async () => {
  for (const artifacts of [{ ui_change: false, ui_reason: 'server only' }, {}, { ui_change: 'yes', ui_reason: 'x' }]) {
    const item = insertItem()
    orchestrator.kick(item.id)
    assert.equal((await nextPost(item.id, 1)).ui_verdict, true)
    const calls = uiLabelCalls().length
    await orchestrator.completeFarmRun(activeRun(item.id).id, { summary: 'refined the outcome', artifacts })
    assert.deepEqual([row(item.id).ui, row(item.id).ui_source, row(item.id).substeps_json], [0, null, null], JSON.stringify(artifacts))
    assert.deepEqual(uiEvents(item.id), [])
    assert.equal(uiLabelCalls().length, calls, 'no label call')
    orchestrator.cancel(item.id)
  }
})

test('metric 2: a stale outcome-step run changes nothing', async () => {
  const item = insertItem()
  orchestrator.kick(item.id)
  await nextPost(item.id, 1)
  const runId = activeRun(item.id).id
  orchestrator.cancel(item.id, 'superseded')
  const result = await orchestrator.completeFarmRun(runId, { summary: 'late', artifacts: { ui_change: true, ui_reason: 'late' } })
  assert.equal(result?.stale, true)
  assert.deepEqual([row(item.id).ui, row(item.id).substeps_json], [0, null])
  assert.deepEqual(uiEvents(item.id), [])
})

test('metric 2: ui_verdict is on no task when the flag would add nothing', async () => {
  const plain = insertItem({ repo: 'Acme/plain' })
  const flagged = insertItem({ ui: 1, uiSource: 'intake', substeps: [SNAP_DESIGN] })
  for (const item of [plain, flagged]) {
    orchestrator.kick(item.id)
    const task = await nextPost(item.id, 1)
    assert.equal(Object.hasOwn(task, 'ui_verdict'), false, item.id)
    orchestrator.cancel(item.id)
  }
  assert.deepEqual(uiWork.uiTaskFields(row(plain.id), 0, null), {})
  assert.deepEqual(uiWork.uiTaskFields(row(insertItem().id), METRIC, null), {}, 'only the outcome step')
})

// ---- "already finished": a late add at and after the anchor ----

test('metric 2: added while the anchor runs, it runs at the anchor; added after it finished, it gets one skip round', async () => {
  const running = insertItem({ cursor: METRIC })
  orchestrator.kick(running.id)
  const metricTask = await nextPost(running.id, 1)
  assert.equal(Object.hasOwn(metricTask, 'design_verdict'), false)
  sync(running, ['ui'])
  assert.deepEqual(snapshotIds(running.id), ['design-screens'])
  assert.deepEqual(rounds(running.id), [], 'no skip: the anchor has not finished')
  assert.deepEqual(uiEvents(running.id), ['ui label added'])
  await orchestrator.completeFarmRun(activeRun(running.id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric' } })
  assert.deepEqual([row(running.id).cursor, row(running.id).substep_cursor], [METRIC, 'design-screens'])
  assert.equal(JSON.parse(row(running.id).substep_pending_json).brief, 'Marked as UI work (no reason given)')
  orchestrator.cancel(running.id)

  const late = insertItem({ cursor: FIRST_GATE })
  const result = uiWork.applyUiChange(late.id, { ui: true, source: 'owner', who: 'You' })
  assert.deepEqual(result, { ok: true, changed: true, effect: 'added' })
  assert.deepEqual(snapshotIds(late.id), ['design-screens'])
  assert.deepEqual(rounds(late.id).map((r) => [r.kind, r.brief]), [['skip', 'Marked as UI work after “Define how we measure success” finished']])
  assert.deepEqual(uiEvents(late.id), ['marked this item as UI work'])
})

// ---- metric 3: removal at four timings ----

test('metric 3: removed before the anchor finished, the design is skipped as not UI work and the item goes on', async () => {
  const item = insertItem({ cursor: METRIC, ui: 1, uiSource: 'intake', substeps: [SNAP_DESIGN] })
  orchestrator.kick(item.id)
  assert.equal(Object.hasOwn(await nextPost(item.id, 1), 'design_verdict'), false)
  sync(item, [])
  assert.deepEqual([row(item.id).ui, row(item.id).ui_source], [0, 'github'])
  assert.deepEqual(rounds(item.id), [])
  await orchestrator.completeFarmRun(activeRun(item.id).id, { summary: 'set the metric', artifacts: { artifact_md: '## Metric' } })
  assert.equal(row(item.id).cursor, GUARDRAILS)
  assert.deepEqual(rounds(item.id).map((r) => [r.kind, r.brief]), [['skip', 'Not UI work (no ui label)']])
  assert.ok(texts(item.id).includes('Skipped “Design the screens”: Not UI work (no ui label)'))
  assert.deepEqual(uiEvents(item.id), ['ui label removed'])
  orchestrator.cancel(item.id)
})

test('metric 3: removed while the design runs, the round finishes as a skip and the gate needs no canvas', async () => {
  for (const [how, reason] of [
    ['owner', 'only the API changes'],
    ['github', '(no reason given)'],
  ]) {
    const item = insertItem({
      cursor: METRIC,
      ui: 1,
      uiSource: 'intake',
      substeps: [SNAP_DESIGN],
      substepCursor: 'design-screens',
      pending: encodePending({ brief: 'Marked as UI work: x' }),
    })
    orchestrator.kick(item.id)
    assert.equal((await nextPost(item.id, 1)).substep.id, 'design-screens')
    if (how === 'owner') uiWork.applyUiChange(item.id, { ui: false, source: 'owner', reason, who: 'You' })
    else sync(item, [])
    assert.deepEqual(rounds(item.id), [], 'the running round is not cancelled')
    assert.ok(activeRun(item.id))
    const runId = activeRun(item.id).id
    await orchestrator.completeFarmRun(runId, { summary: 'drew it', artifacts: { artifact_md: 'Screens.\n\nwhat_changed: drew it' } })
    assert.deepEqual(rounds(item.id).map((r) => [r.kind, r.brief, r.run_id]), [['skip', `ui label removed while the design ran: ${reason}`, runId]])
    assert.equal(row(item.id).cursor, GUARDRAILS)
    assert.equal(pendingCanvas(store.getItem(item.id)), null)
    assert.equal(designApprovable(store.getItem(item.id)), true)
    orchestrator.cancel(item.id)
  }
})

test('metric 3: removed after the round, before the first gate, one skip round makes the design approvable', () => {
  const item = insertItem({ cursor: FIRST_GATE, ui: 1, uiSource: 'agent', substeps: [SNAP_DESIGN] })
  recordRound(item.id, 'design-screens', { kind: 'run', brief: 'Marked as UI work: x' })
  assert.equal(designApprovable(store.getItem(item.id)), false)
  const before = texts(item.id).length
  const result = uiWork.applyUiChange(item.id, { ui: false, source: 'owner', reason: 'server only', who: 'You' })
  assert.deepEqual(result, { ok: true, changed: true, effect: 'removed' })
  assert.deepEqual(rounds(item.id).map((r) => [r.kind, r.brief]), [['run', 'Marked as UI work: x'], ['skip', 'ui label removed: server only']])
  assert.equal(designApprovable(store.getItem(item.id)), true)
  assert.deepEqual(texts(item.id).slice(before), ['marked this item as not UI work: server only', 'Skipped “Design the screens”: ui label removed: server only'])
  assert.equal(row(item.id).ui_reason, 'server only')
})

test('metric 3: past the first gate only work_item.ui follows the label', () => {
  const approved = insertItem({ cursor: OPTIONS, ui: 1, uiSource: 'intake', substeps: [SNAP_DESIGN] })
  recordRound(approved.id, 'design-screens', { kind: 'run', brief: 'Marked as UI work: x' })
  approveCanvas(approved.id, { url: 'https://example.test/canvas', runId: null }, 'Admin')
  const spec = () => db.prepare('SELECT * FROM design_spec WHERE item_id = ?').get(approved.id)
  const before = { snapshot: row(approved.id).substeps_json, rounds: rounds(approved.id), spec: spec(), cursor: row(approved.id).substep_cursor }
  sync(approved, [])
  assert.deepEqual([row(approved.id).ui, row(approved.id).ui_source], [0, 'github'])
  assert.deepEqual(
    { snapshot: row(approved.id).substeps_json, rounds: rounds(approved.id), spec: spec(), cursor: row(approved.id).substep_cursor },
    before,
  )
  assert.deepEqual(uiEvents(approved.id), ['ui label removed after the first gate; the design is unchanged'])

  const unflagged = insertItem({ cursor: OPTIONS })
  sync(unflagged, ['ui'])
  assert.deepEqual([row(unflagged.id).ui, row(unflagged.id).substeps_json], [1, null])
  assert.deepEqual(rounds(unflagged.id), [])
  assert.deepEqual(uiEvents(unflagged.id), ['ui label added after the first gate; the design is unchanged'])
})

test('metric 3: every change writes one event, and the same value again writes none', () => {
  const item = insertItem({ cursor: 0 })
  assert.deepEqual(uiWork.applyUiChange(item.id, { ui: true, source: 'owner', who: 'You' }).changed, true)
  assert.deepEqual(uiWork.applyUiChange(item.id, { ui: true, source: 'github', who: 'GitHub' }), { ok: true, changed: false, effect: 'unchanged' })
  assert.deepEqual(uiWork.applyUiChange(item.id, { ui: false, source: 'owner', reason: 'no', who: 'You' }).changed, true)
  assert.deepEqual(uiWork.applyUiChange(item.id, { ui: false, source: 'owner', reason: 'no', who: 'You' }).changed, false)
  assert.deepEqual(uiEvents(item.id), ['marked this item as UI work', 'marked this item as not UI work: no'])
  // Added, removed and added again before the anchor: the entry is there once.
  uiWork.applyUiChange(item.id, { ui: true, source: 'owner', who: 'You' })
  assert.deepEqual(snapshotIds(item.id), ['design-screens'])
  assert.deepEqual(uiWork.applyUiChange(item.id, { ui: 'yes', source: 'owner', who: 'You' }), { error: 'bad_ui' })
})

// ---- guardrails ----

test('guardrail 1: an add appends after the snapshot and never moves substep_cursor', () => {
  const item = insertItem({ cursor: METRIC, substeps: [GOLDEN], substepCursor: 'golden-cases' })
  const before = row(item.id).substeps_json
  uiWork.applyUiChange(item.id, { ui: true, source: 'github', who: 'GitHub' })
  const after = row(item.id).substeps_json
  assert.ok(after.startsWith(before.slice(0, -1)), 'the old entries are kept byte for byte, in order')
  assert.deepEqual(snapshotIds(item.id), ['golden-cases', 'design-screens'])
  assert.equal(row(item.id).substep_cursor, 'golden-cases')
  // The anchor's run already finished (the item is in its next sub-step).
  assert.deepEqual(rounds(item.id).map((r) => r.kind), ['skip'])
  // Removing it takes nothing out.
  uiWork.applyUiChange(item.id, { ui: false, source: 'owner', reason: 'no', who: 'You' })
  assert.equal(row(item.id).substeps_json, after)
  assert.equal(row(item.id).substep_cursor, 'golden-cases')
})

test('guardrail 2: a sub-step matched by repo as well keeps the verdict and is never skipped by the flag', async () => {
  const item = insertItem({ repo: 'Acme/mixed', cursor: METRIC, ui: 1, uiSource: 'intake', substeps: [{ ...SNAP_DESIGN, applies: { labels: ['ui'], repos: ['Acme/mixed'], paths: [] } }] })
  assert.equal(uiWork.isUiOnly(JSON.parse(row(item.id).substeps_json)[0], store.getItem(item.id)), false)
  orchestrator.kick(item.id)
  assert.equal((await nextPost(item.id, 1)).design_verdict, true)
  sync(item, [])
  assert.equal(row(item.id).ui, 0)
  await orchestrator.completeFarmRun(activeRun(item.id).id, { summary: 'set the metric', artifacts: { artifact_md: 'design_needed: yes — a new panel' } })
  assert.deepEqual([row(item.id).cursor, row(item.id).substep_cursor], [METRIC, 'design-screens'], 'the verdict decided, not the flag')
  assert.deepEqual(rounds(item.id), [])
  orchestrator.cancel(item.id)
})

test('guardrail 4: a failed label write keeps the flag with one warning, and a sync keeps it until the label was seen', async () => {
  const item = insertItem()
  orchestrator.kick(item.id)
  await nextPost(item.id, 1)
  labelFail = true
  try {
    await orchestrator.completeFarmRun(activeRun(item.id).id, { summary: 'refined', artifacts: { ui_change: true, ui_reason: 'adds a page' } })
    await waitFor('the warning event', () => texts(item.id).some((t) => t.startsWith('could not add the ui label')))
  } finally {
    labelFail = false
  }
  orchestrator.cancel(item.id)
  assert.deepEqual(
    texts(item.id).filter((t) => t.startsWith('could not add the ui label')),
    ['could not add the ui label to the issue (GitHub returned 500 creating the ui label); the item is still UI work'],
  )
  assert.equal(row(item.id).ui, 1)

  sync(item, [])
  assert.deepEqual([row(item.id).ui, row(item.id).ui_source, row(item.id).ui_label_seen], [1, 'agent', 0], 'never seen: kept')
  sync(item, ['ui'])
  assert.deepEqual([row(item.id).ui, row(item.id).ui_label_seen], [1, 1])
  sync(item, [])
  assert.deepEqual([row(item.id).ui, row(item.id).ui_source], [0, 'github'], 'seen, then removed: a person removed it')
  assert.deepEqual(uiEvents(item.id).filter((t) => t.startsWith('ui label')), ['ui label removed'])
})

test('guardrail 4: ui_change true on an sl item sets the flag and the run completes', async () => {
  const item = insertItem({ repo: 'Acme/sl-work', slTask: true })
  orchestrator.kick(item.id)
  await nextPost(item.id, 1)
  const runId = activeRun(item.id).id
  const calls = uiLabelCalls().length
  await orchestrator.completeFarmRun(runId, { summary: 'refined', artifacts: { ui_change: true, ui_reason: 'adds a page' } })
  assert.equal(db.prepare('SELECT status FROM step_run WHERE id = ?').get(runId).status, 'done')
  assert.deepEqual([row(item.id).ui, row(item.id).ui_source], [1, 'agent'])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(uiLabelCalls().length, calls, 'no label call for an sl item')
  assert.ok(!texts(item.id).some((t) => t.startsWith('could not add the ui label')))
  orchestrator.cancel(item.id)
})
