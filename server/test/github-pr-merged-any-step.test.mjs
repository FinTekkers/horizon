// HZ-1048 metric line 2: a PR merged on GitHub before its item reaches Accept
// the code — seen by the real poll tick's closed-PR read or the real signed
// webhook — records merged_at and one event at once, releases the items that
// depend on it, and leaves the cursor and any running step alone. The gate is
// then approved as GitHub by the existing path when the item gets there, with
// one more event. Same whatever the Autopilot setting. See
// helpers/prWatchHarness.mjs.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setupPrWatch } from './helpers/prWatchHarness.mjs'

const h = await setupPrWatch('github-pr-merged-any-step')
const { db, store, gh, lifecycle } = h
const { ACCEPT_GATE_INDEX, REVIEW_STEP_INDEX, IMPLEMENT_STEP_INDEX, STEPS, isImplementBlocked } = lifecycle

beforeEach(() => h.reset())

const MERGED_AT = '2026-12-18T09:00:00Z'
const mergedOnGithub = (pr) => gh.closed.unshift({ number: pr, state: 'closed', merged_at: MERGED_AT })
const earlyText = (pr) =>
  `PR #${pr} was merged on GitHub while the item was at ${STEPS[REVIEW_STEP_INDEX].label}; Accept the code will be approved when it gets there`
const gateText = (pr) => `PR #${pr} was merged on GitHub — code accepted`
const dependentHeld = (id) => isImplementBlocked(store.blockersOf(id))
// A real blocker link, as addDependency writes it (that route also checks the
// project is enabled, which the 'off' fixture project is not).
const dependsOn = (id, blocker) =>
  db.prepare("INSERT INTO work_item_dependency (item_id, depends_on_id, created_by) VALUES (?, ?, 'test')").run(id, blocker)
const gateDecisions = (id) => db.prepare('SELECT decided_by FROM gate_decision WHERE item_id = ?').all(id).map((r) => r.decided_by)

// The item reaches Accept the code (its review finished as usual) and GitHub
// now reads its PR as merged.
const reachGate = (id, pr) => {
  db.prepare('UPDATE work_item SET cursor = ? WHERE id = ?').run(ACCEPT_GATE_INDEX, id)
  gh.prs.set(pr, { state: 'closed', merged: true, mergeable: null })
}

async function mergedAtReview(id, pr, itemOpts, { viaWebhook = false } = {}) {
  h.insertItem(id, { pr, cursor: REVIEW_STEP_INDEX, ...itemOpts })
  const dep = `${id}-DEP`
  h.insertItem(dep, { cursor: IMPLEMENT_STEP_INDEX, autopilot: itemOpts.autopilot })
  dependsOn(dep, id)
  assert.equal(dependentHeld(dep), true, 'held before the merge')

  mergedOnGithub(pr)
  if (viaWebhook) assert.equal((await h.mergeWebhook(pr)).statusCode, 204)
  await h.pollTick()
  await h.pollTick()

  const row = h.row(id)
  assert.ok(row.merged_at, 'merged_at recorded')
  assert.equal(row.cursor, REVIEW_STEP_INDEX, 'the cursor never moves before the gate')
  assert.deepEqual(h.githubEvents(id), [earlyText(pr)], 'exactly one event, webhook and poll together')
  assert.equal(dependentHeld(dep), false, 'the dependent is released')
  assert.deepEqual(gateDecisions(id), [])

  reachGate(id, pr)
  await h.pollTick()
  await h.pollTick()
  assert.ok(h.row(id).cursor > ACCEPT_GATE_INDEX, 'Accept the code approved')
  assert.deepEqual(gateDecisions(id), ['GitHub'])
  assert.deepEqual(h.githubEvents(id), [earlyText(pr), gateText(pr)], 'two events in total')
}

test('metric 2: merged at review — merged_at, one event, dependent released, then the gate approved as GitHub (Autopilot on)', async () => {
  await mergedAtReview('MG-ON', 201, { autopilot: 'on' })
})

test('metric 2: the same with the project’s Autopilot off', async () => {
  await mergedAtReview('MG-OFF', 202, { autopilot: 'off' })
})

test('metric 2: the same with the item’s autopilot-off label', async () => {
  await mergedAtReview('MG-LABEL', 203, { autopilot: 'on', autopilotOff: true })
})

test('metric 2: a webhook then the poll write one event', async () => {
  await mergedAtReview('MG-HOOK', 204, { autopilot: 'on' }, { viaWebhook: true })
})

test('a merge before the gate leaves a running step running and the cursor where it is', async () => {
  h.insertItem('MG-RUN', { pr: 211, cursor: REVIEW_STEP_INDEX })
  const runId = db
    .prepare("INSERT INTO step_run (item_id, step_index, agent, status) VALUES ('MG-RUN', ?, ?, 'active')")
    .run(REVIEW_STEP_INDEX, STEPS[REVIEW_STEP_INDEX].agent).lastInsertRowid
  mergedOnGithub(211)
  await h.pollTick()
  assert.ok(h.row('MG-RUN').merged_at)
  assert.equal(h.row('MG-RUN').cursor, REVIEW_STEP_INDEX)
  assert.equal(db.prepare('SELECT status FROM step_run WHERE id = ?').get(runId).status, 'active')
})

test('an imported item is never written: no merged_at, no event, its dependent stays held', async () => {
  h.insertItem('MG-IMP', { pr: 221, cursor: REVIEW_STEP_INDEX })
  h.insertItem('MG-IMP-DEP', { cursor: IMPLEMENT_STEP_INDEX })
  dependsOn('MG-IMP-DEP', 'MG-IMP')
  db.prepare("INSERT INTO item_import (source_item_id, source_project_id, target_project_id, closed, created_by) VALUES ('MG-IMP', ?, ?, 0, 'test')").run(
    h.projects.on,
    h.projects.off,
  )
  mergedOnGithub(221)
  await h.pollTick()
  assert.equal((await h.mergeWebhook(221)).statusCode, 204)
  assert.equal(h.row('MG-IMP').merged_at, null)
  assert.deepEqual(h.events('MG-IMP'), [])
  assert.equal(dependentHeld('MG-IMP-DEP'), true)
})

test('a PR closed without merging before the gate changes nothing', async () => {
  h.insertItem('MG-CLOSED', { pr: 231, cursor: REVIEW_STEP_INDEX })
  gh.closed.unshift({ number: 231, state: 'closed', merged_at: null })
  await h.pollTick()
  await h.webhook('pull_request', { action: 'closed', pull_request: { number: 231, merged: false, state: 'closed', base: { ref: 'main' } } })
  const row = h.row('MG-CLOSED')
  assert.deepEqual([row.cursor, row.merged_at], [REVIEW_STEP_INDEX, null])
  assert.deepEqual(h.events('MG-CLOSED'), [])
})

test('an abandoned item, or a merged PR that is not the item’s, writes nothing', async () => {
  h.insertItem('MG-ABANDONED', { pr: 241, cursor: REVIEW_STEP_INDEX, abandoned: true })
  h.insertItem('MG-OTHER', { pr: 242, cursor: REVIEW_STEP_INDEX })
  mergedOnGithub(241)
  mergedOnGithub(243)
  await h.pollTick()
  assert.equal((await h.mergeWebhook(241)).statusCode, 204)
  assert.equal(store.recordMergedOnGithub('MG-OTHER', 243), false)
  for (const id of ['MG-ABANDONED', 'MG-OTHER']) {
    assert.equal(h.row(id).merged_at, null, id)
    assert.deepEqual(h.events(id), [], id)
  }
})

test('the closed-PR list is read once per repo per tick, conditionally; a 304 writes nothing', async () => {
  h.insertItem('MG-304-A', { pr: 251, cursor: REVIEW_STEP_INDEX })
  h.insertItem('MG-304-B', { pr: 252, cursor: IMPLEMENT_STEP_INDEX })
  await h.pollTick()
  const closedReads = () => gh.calls.filter((c) => c.path.includes('/pulls?state=closed'))
  assert.equal(closedReads().length, 1)
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n
  const before = changes()
  gh.calls.length = 0
  await h.pollTick()
  assert.equal(closedReads().length, 1)
  assert.ok(closedReads()[0].ifNoneMatch, 'sent with the stored ETag')
  assert.equal(changes(), before, 'the 304 tick wrote nothing')
})
