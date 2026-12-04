// HZ-990: applying an approved change set (server/src/changeSetApply.js)
// against the real DB, with a stub tracker standing in for GitHub, a send-back
// that runs the real store.requestChanges, and the real spawnItems. Covers the
// set binding (nothing changes on a refusal), the skip rule for hand edits,
// the event line, GitHub-before-DB, and retry after each kind of partial
// failure. The PIN and session rules are in change-set-api.test.mjs.

import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-change-set-apply-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'FARM_STEP_INDEXES', 'WA_POLL_ENABLED', 'WA_NOTIFY_ENABLED', 'CHANGE_SET_APPROVAL_TTL_MIN']) {
  delete process.env[key]
}

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { spawnItems } = await import('../src/spawn.js')
const approvals = await import('../src/changeSetApproval.js')
const { applyChangeSet, changedByText, sendBackNote, EDITED_SINCE_PROPOSAL } = await import('../src/changeSetApply.js')
const { spliceIssueSections } = await import('../src/trackerText.js')
const { REPO, bodyOf, handEdit, makeChangeSetPlan, reviseAgain } = await import('./helpers/changeSetFixture.mjs')

store.purgeDemoItems()

const USER = 'user-owner'
const APPROVER = 'Plan Owner'
const T0 = Date.UTC(2026, 11, 4, 10, 20)
approvals.setClockForTests(() => T0)

// No real GitHub call may happen: every fetch is recorded and refused.
const realFetch = globalThis.fetch
const liveCalls = []
globalThis.fetch = async (url) => {
  liveCalls.push(String(url))
  throw new Error('no network in this test')
}
after(() => {
  globalThis.fetch = realFetch
  approvals.setClockForTests(null)
})
beforeEach(() => {
  liveCalls.length = 0
})

// GitHub, as a map of issue number -> issue. `failing` holds items whose next
// PATCH fails with a 502; `onPatch` runs after a PATCH lands.
function stubTracker({ onPatch = null } = {}) {
  const issues = new Map()
  const calls = []
  const failing = new Set()
  const tracker = {
    async getIssueBody(item) {
      calls.push(['get', item.id])
      return issues.get(item.issue).body
    },
    async patchIssueBodySections(item, sections) {
      calls.push(['patch', item.id, store.getItem(item.id).desc + store.getItem(item.id).metric + store.getItem(item.id).guardrails])
      if (failing.delete(item.id)) throw new Error(`GitHub returned 502 updating issue #${item.issue}`)
      const issue = issues.get(item.issue)
      const spliced = spliceIssueSections(issue.body, sections)
      if (!spliced.ok) throw Object.assign(new Error(spliced.detail), { code: spliced.code })
      issue.body = spliced.body
      calls.push(['patched', item.id])
      onPatch?.(item, { ...issue })
      return { ...issue }
    },
  }
  return {
    tracker,
    calls,
    issues,
    failNextPatch: (id) => failing.add(id),
    seed(item) {
      issues.set(item.issue, { number: item.issue, title: item.title, body: bodyOf(item), state: 'open', labels: [] })
    },
    patched: (id) => calls.filter((c) => c[0] === 'patched' && c[1] === id).length,
  }
}

// The real send-back path (store.requestChanges, as app.js performSendBack),
// counted; `fail` answers an error on the next call instead.
function stubGateActions({ fail = 0, crashAfter = 0 } = {}) {
  const calls = []
  let failsLeft = fail
  let crashesLeft = crashAfter
  return {
    calls,
    gateActions: {
      async sendBack(id, opts, actor) {
        calls.push([id, opts, actor])
        if (failsLeft-- > 0) return { error: 'review_cycle_cap' }
        const result = store.requestChanges(id, opts.target, opts.feedback, actor, opts.targetStepIndex ?? null, null, { proof: opts.proof })
        if (crashesLeft-- > 0) throw new Error('process died after the send-back')
        return result
      },
    },
  }
}

function setup({ github = true, onPatch = null, sendBack = {} } = {}) {
  const plan = makeChangeSetPlan({ github })
  const gh = stubTracker({ onPatch })
  if (github) for (const key of Object.values(plan.keys)) gh.seed(store.getItem(key))
  const gate = stubGateActions(sendBack)
  const deps = { trackerFor: () => gh.tracker, gateActions: gate.gateActions, spawnItems, proof: null }
  const approve = () =>
    approvals.approve({ planId: plan.planId, setHash: plan.setHash, revision: plan.revision, userId: USER, approver: APPROVER })
  const run = () => applyChangeSet({ planId: plan.planId, setHash: plan.setHash, userId: USER }, deps)
  return { ...plan, gh, gate, deps, approve, run }
}

const itemFields = (id) => {
  const it = store.getItem(id)
  return { desc: it.desc, metric: it.metric, guardrails: it.guardrails }
}
const changedEvents = (id) => db.prepare("SELECT text FROM event WHERE item_id = ? AND text LIKE 'Changed by Plan %' ORDER BY id").all(id).map((r) => r.text)
const spawnRows = (s) => db.prepare('SELECT * FROM item_spawn WHERE parent_id = ? AND request_key = ?').all(s.planId, `change-set:${s.setHash}`)
const feedbackRows = (id, note) => db.prepare('SELECT * FROM feedback WHERE item_id = ? AND message = ?').all(id, note)
const sendBackAction = (s) => s.content.actions.find((a) => a.type === 'send_back')

function snapshot() {
  const tables = ['work_item', 'change_set_apply_step', 'change_set_approval', 'item_spawn', 'event', 'gate_decision', 'feedback']
  return Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all())]))
}

test('M1/R3: an approval of one set cannot apply a superseded or modified set — nothing changes, no tracker call', async () => {
  const s = setup()
  assert.ok(s.approve().approval)
  reviseAgain(s.planId)
  const before = snapshot()
  assert.deepEqual(await s.run(), { error: 'set_changed' })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(s.gh.calls, [])
  assert.equal(approvals.liveApproval(s.planId, s.setHash, USER).approval?.consumed_at_ms, null)

  // A stored set whose content no longer hashes to its hash.
  const t = setup()
  assert.ok(t.approve().approval)
  db.exec('DROP TRIGGER plan_change_set_no_update')
  try {
    const row = db.prepare('SELECT id, content_json FROM plan_change_set WHERE content_hash = ?').get(t.setHash)
    const tampered = JSON.parse(row.content_json)
    tampered.actions[0].diffs.metric.push({ op: 'add', text: 'A line nobody approved.' })
    db.prepare('UPDATE plan_change_set SET content_json = ? WHERE id = ?').run(JSON.stringify(tampered), row.id)
  } finally {
    db.exec(`CREATE TRIGGER plan_change_set_no_update BEFORE UPDATE ON plan_change_set
      BEGIN SELECT RAISE(ABORT, 'plan_change_set is append-only'); END`)
  }
  const beforeTampered = snapshot()
  assert.deepEqual(await t.run(), { error: 'set_changed' })
  assert.deepEqual(snapshot(), beforeTampered)
  assert.deepEqual(t.gh.calls, [])
})

test('M3/R11: a hand-edited item is skipped, named and unchanged; each applied edit gets the exact event line; GitHub is written before the DB', async () => {
  const s = setup()
  handEdit(s.keys.a, 'metric', '1. Rewritten by hand after the proposal.', s.gh)
  const handA = itemFields(s.keys.a)
  s.approve()
  const result = await s.run()
  assert.equal(result.done, true)
  assert.deepEqual(result.skipped, [{ itemId: s.keys.a, type: 'edit', reason: EDITED_SINCE_PROPOSAL }])
  assert.deepEqual(result.applied, [s.keys.b, s.keys.c, s.keys.d])
  assert.deepEqual(itemFields(s.keys.a), handA)
  assert.equal(s.gh.patched(s.keys.a), 0)
  assert.deepEqual(changedEvents(s.keys.a), [])

  const line = (fields) => changedByText({ planId: s.planId, revision: s.revision, approver: APPROVER, approvedAtMs: T0, fields })
  assert.equal(line(['guardrails']), `Changed by Plan ${s.planId} revision ${s.revision}, approved by Plan Owner at 2026-12-04 10:20 UTC. Fields: guardrails.`)
  assert.deepEqual(changedEvents(s.keys.b), [line(['guardrails'])])
  assert.deepEqual(changedEvents(s.keys.c), [line(['desc'])])
  assert.deepEqual(changedEvents(s.keys.d), [], 'a follow-up edits nothing on the shipped item')

  // G2: each PATCH saw the DB copy still at its baseline, and the DB now
  // reads what GitHub holds — through the tracker stub, never github.js.
  for (const key of [s.keys.b, s.keys.c]) {
    const patch = s.gh.calls.find((c) => c[0] === 'patch' && c[1] === key)
    const base = store.getItem(key)
    assert.notEqual(patch[2], base.desc + base.metric + base.guardrails)
    assert.deepEqual(itemFields(key), store.parseIssueBody(s.gh.issues.get(base.issue).body))
  }
  assert.ok(!itemFields(s.keys.b).guardrails.includes('CHANGE_SET_FIXTURE'))
  assert.match(itemFields(s.keys.c).desc, /narrower now/)
  assert.deepEqual(liveCalls, [])

  // The send-back and the follow-up ran once each.
  assert.equal(feedbackRows(s.keys.c, sendBackNote(sendBackAction(s), s.setHash)).length, 1)
  assert.equal(spawnRows(s).length, 1)
})

test('R13: a webhook that syncs our own GitHub edit before the DB write counts as applied, not skipped', async () => {
  const s = setup({ onPatch: (item, issue) => store.upsertFromGithub(issue, REPO) })
  s.approve()
  const result = await s.run()
  assert.equal(result.done, true)
  assert.deepEqual(result.skipped, [])
  assert.equal(changedEvents(s.keys.a).length, 1)
  assert.match(itemFields(s.keys.a).metric, /sharper/)
})

test('M4: GitHub fails on the 2nd of 3 edits; the retry applies only the rest, and a retry after the full apply applies nothing', async () => {
  const s = setup()
  s.gh.failNextPatch(s.keys.b)
  s.approve()
  const first = await s.run()
  assert.equal(first.done, false)
  assert.deepEqual(first.applied, [s.keys.a])
  assert.deepEqual(first.failed.map((f) => f.itemId), [s.keys.b])
  assert.deepEqual(first.steps.map((x) => x.status), ['done', 'failed', 'pending', 'pending', 'pending'])
  assert.equal(itemFields(s.keys.b).guardrails.includes('CHANGE_SET_FIXTURE'), true, 'the DB was not written for the failed item')

  const second = await s.run()
  assert.equal(second.done, true)
  for (const key of [s.keys.a, s.keys.b, s.keys.c]) {
    assert.equal(s.gh.patched(key), 1, `${key} was PATCHed once`)
    assert.equal(changedEvents(key).length, 1, `${key} has one event`)
  }
  assert.equal(s.gate.calls.length, 1)
  assert.equal(spawnRows(s).length, 1)

  // R20: the approval is consumed; a third call changes nothing.
  const calls = s.gh.calls.length
  const before = snapshot()
  assert.deepEqual(await s.run(), { error: 'approval_consumed' })
  assert.equal(s.gh.calls.length, calls)
  assert.equal(s.gate.calls.length, 1)
  assert.deepEqual(snapshot(), before)
})

test('R18: the GitHub write went through but the DB write failed; the retry sends no second PATCH', async () => {
  const s = setup()
  db.exec(`CREATE TEMP TRIGGER block_db_write BEFORE UPDATE OF desc, metric, guardrails ON work_item WHEN OLD.id = '${s.keys.a}'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  s.approve()
  let first
  try {
    first = await s.run()
  } finally {
    db.exec('DROP TRIGGER temp.block_db_write')
  }
  assert.equal(first.done, false)
  assert.deepEqual(first.failed.map((f) => f.itemId), [s.keys.a])
  assert.equal(s.gh.patched(s.keys.a), 1)
  assert.doesNotMatch(itemFields(s.keys.a).metric, /sharper/)

  const second = await s.run()
  assert.equal(second.done, true)
  assert.equal(s.gh.patched(s.keys.a), 1, 'no second PATCH')
  assert.match(itemFields(s.keys.a).metric, /sharper/)
  assert.equal(changedEvents(s.keys.a).length, 1)
})

test('R15: the send-back fails, then the retry sends it back exactly once', async () => {
  const s = setup({ sendBack: { fail: 1 } })
  s.approve()
  const first = await s.run()
  assert.equal(first.done, false)
  assert.deepEqual(first.failed.map((f) => [f.itemId, f.type]), [[s.keys.c, 'send_back']])
  const note = sendBackNote(sendBackAction(s), s.setHash)
  assert.equal(feedbackRows(s.keys.c, note).length, 0)

  assert.equal((await s.run()).done, true)
  assert.equal(feedbackRows(s.keys.c, note).length, 1)
  assert.equal(s.gate.calls.length, 2)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM gate_decision WHERE item_id = ? AND decision = 'rejected'").get(s.keys.c).n, 1)
})

test('R16: the follow-up fails, then the retry files exactly one item_spawn row', async () => {
  const s = setup()
  db.exec(`CREATE TEMP TRIGGER block_follow_up BEFORE INSERT ON work_item WHEN NEW.title LIKE 'Follow-up to ${s.keys.d}%'
    BEGIN SELECT RAISE(ABORT, 'forced'); END`)
  s.approve()
  let first
  try {
    first = await s.run()
  } finally {
    db.exec('DROP TRIGGER temp.block_follow_up')
  }
  assert.equal(first.done, false)
  assert.deepEqual(first.failed.map((f) => [f.itemId, f.type]), [[s.keys.d, 'follow_up']])
  assert.equal(spawnRows(s).length, 1)
  assert.equal(spawnRows(s)[0].status, 'failed')

  const second = await s.run()
  assert.equal(second.done, true)
  const rows = spawnRows(s)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'filed')
  assert.equal(second.steps.find((x) => x.type === 'follow_up').childId, rows[0].child_id)
  assert.match(store.getItem(rows[0].child_id).title, new RegExp(`^Follow-up to ${s.keys.d}: `))
})

test('R17: a send-back step left running by a crash after the call finishes on retry with no second call', async () => {
  const s = setup({ sendBack: { crashAfter: 1 } })
  s.approve()
  const first = await s.run()
  assert.equal(first.done, false)
  db.prepare("UPDATE change_set_apply_step SET status = 'running' WHERE set_hash = ? AND action = 'send_back'").run(s.setHash)

  const second = await s.run()
  assert.equal(second.done, true)
  assert.equal(s.gate.calls.length, 1, 'no second send-back')
  assert.equal(feedbackRows(s.keys.c, sendBackNote(sendBackAction(s), s.setHash)).length, 1)
  assert.equal(second.steps.find((x) => x.type === 'send_back').status, 'done')
})

test('R19: an issue body edited by hand before the retry (stale_body) marks the item skipped, and the apply completes', async () => {
  const s = setup()
  s.gh.failNextPatch(s.keys.b)
  s.approve()
  assert.equal((await s.run()).done, false)
  const issue = s.gh.issues.get(store.getItem(s.keys.b).issue)
  issue.body = issue.body.replace('`CHANGE_SET_FIXTURE` stays set.', 'Edited on GitHub by hand.')
  const dbB = itemFields(s.keys.b)

  const second = await s.run()
  assert.equal(second.done, true)
  assert.deepEqual(second.skipped, [{ itemId: s.keys.b, type: 'edit', reason: EDITED_SINCE_PROPOSAL }])
  assert.deepEqual(itemFields(s.keys.b), dbB)
  assert.deepEqual(changedEvents(s.keys.b), [])
  assert.equal(approvals.latestApproval(s.planId, s.setHash).consumed_at_ms, T0)
})

test('an item with no GitHub issue has only its DB copy written; a hand-edited send-back target is skipped with its edit', async () => {
  const s = setup({ github: false })
  handEdit(s.keys.c, 'desc', 'C rewritten by hand.')
  s.approve()
  const result = await s.run()
  assert.equal(result.done, true)
  assert.deepEqual(result.skipped, [
    { itemId: s.keys.c, type: 'edit', reason: EDITED_SINCE_PROPOSAL },
    { itemId: s.keys.c, type: 'send_back', reason: EDITED_SINCE_PROPOSAL },
  ])
  assert.deepEqual(s.gh.calls, [])
  assert.equal(s.gate.calls.length, 0)
  assert.match(itemFields(s.keys.a).metric, /sharper/)
})
