// HZ-983 metric lines 1-2 and guardrails 1 and 4: GET /api/items/:id/attempts
// (server/src/attemptTimeline.js). The LM-522 seed copies the shape of that
// item's real rows on 28 Nov 2026 — a rule-blocked attempt 1 resumed and then
// paused, attempt 2 passed, an owner "move back" with notes (a feedback row
// with the implement step's key, no gate decision), attempt 3 failed review,
// the review's "cycle 1/3" feedback, attempt 4 passed — so its triggers and
// verdicts read approval, retry, owner send-back, review send-back 1/3 and no
// review, pass, fail, pass. A fix-pass send-back's cycle comes from its
// feedback text even when a recount disagrees. A queued attempt with no run
// row yet shows what it will be told. The route writes nothing and lets no
// output, artifact, sha, host path or token through.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'horizon-attempt-timeline-'))
process.env.HORIZON_DB = join(scratch, 'test.db')
process.env.HOME = join(scratch, 'home')
delete process.env.FARM_URL
delete process.env.GITHUB_WEBHOOK_SECRET
const TOKEN = 'hz983-seeded-github-token-value'
process.env.GITHUB_TOKEN = TOKEN

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const { githubTestHooks } = await import('../src/backends/index.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const { stepIndexOf, STEPS } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
const app = buildApp({ logger: false })
await app.ready()
after(() => {
  githubTestHooks.setCompareForTest(null)
  return app.close()
})
const admin = loginFixtureUser(auth, config, { email: config.ADMIN_EMAIL, name: 'Admin' })

const LM522 = JSON.parse(readFileSync(new URL('../../domain/fixtures/attempt-trajectory-lm522.json', import.meta.url), 'utf8'))
const IMPLEMENT = stepIndexOf('change.implement')
const REVIEW = stepIndexOf('change.auto-review')
const BEFORE_EXEC = stepIndexOf('change.review-before-exec')
const ACCEPT = stepIndexOf('change.accept-code')
const IMPL_KEY = 'change.implement'
const REPO = 'FinTekkers/ledger-models'
const GH_TOKEN_SHAPED = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'
const day = (time) => `2026-11-28 ${time}`

const projectId = db.prepare("INSERT INTO project (name) VALUES ('Attempts')").run().lastInsertRowid
let issueSeq = 0
function item(id, cursor, { reviewCycles = 0 } = {}) {
  db.prepare(
    "INSERT INTO work_item (id, title, priority, cursor, kind, project_id, repo, issue, review_cycle_count, lane) VALUES (?, ?, 'Medium', ?, 'change', ?, ?, ?, ?, NULL)",
  ).run(id, id, cursor, projectId, REPO, ++issueSeq, reviewCycles)
}
function run(itemId, stepIndex, { attempt = 1, status = 'done', output = null, blocked = 0, head = null, turns = null, started, ended = null }) {
  db.prepare(
    `INSERT INTO step_run (item_id, step_index, attempt, agent, status, output, artifact, rule_blocked, source_shas, num_turns, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(itemId, stepIndex, attempt, STEPS[stepIndex].agent ?? 'Review', status, output, 'ARTIFACT-SENTINEL full markdown', blocked, head ? JSON.stringify({ [REPO]: head }) : null, turns, started, ended)
}
const feedback = (itemId, { message, stepKey = null, created, delivered = created }) =>
  db.prepare("INSERT INTO feedback (item_id, target, message, source, step_key, created_at, delivered_at) VALUES (?, 'Eng', ?, 'ui', ?, ?, ?)").run(itemId, message, stepKey, created, delivered)
const decide = (itemId, stepIndex, decision, created, notes = '') =>
  db.prepare("INSERT INTO gate_decision (item_id, step_index, decision, notes, decided_by, created_at) VALUES (?, ?, ?, ?, 'Admin', ?)").run(itemId, stepIndex, decision, notes, created)

// ---- LM-522, from its real rows ----
const [, a2, a3, a4] = LM522.attempts
item('LM-522', ACCEPT)
decide('LM-522', BEFORE_EXEC, 'approved', day('14:16:44'))
feedback('LM-522', { message: 'LM-518 and LM-522 both change `docs/adr/settlement_convention.md`.', created: day('14:13:51'), delivered: day('14:16:44') })
run('LM-522', IMPLEMENT, { status: 'cancelled', blocked: 1, output: 'BLOCKED: stopped by a rule: “Guardrail: cite SIFMA sources”', started: day('14:16:44'), ended: day('14:17:59') })
run('LM-522', IMPLEMENT, { status: 'cancelled', started: day('15:24:45'), ended: day('15:27:31') })
run('LM-522', IMPLEMENT, {
  attempt: 2,
  output: `Added yield_convention as field 90 on ValuationRequestProto, per plan (see /home/ubuntu/.horizon-farm/workspaces/lm-522, ${TOKEN}). · 1 repo check(s) passed · opened PR #526`,
  head: a2.head,
  turns: 24,
  started: day('15:28:37'),
  ended: day('15:36:56'),
})
run('LM-522', REVIEW, { output: 'code review passed; QA review passed', started: day('15:37:01'), ended: day('15:37:53') })
feedback('LM-522', { message: `move yield_convention to BondInput ${GH_TOKEN_SHAPED}`, stepKey: IMPL_KEY, created: day('15:59:08') })
run('LM-522', IMPLEMENT, { attempt: 3, output: 'Moved yield_convention to BondInput = 3. · 1 repo check(s) passed', head: a3.head, turns: 34, started: day('15:59:08'), ended: day('16:09:17') })
run('LM-522', REVIEW, {
  attempt: 2,
  output: 'code review failed; QA review failed — The guardrail says the option is one field on `ValuationRequestProto`.',
  started: day('16:09:22'),
  ended: day('16:10:39'),
})
feedback('LM-522', {
  message: 'Automated review cycle 1/3 failed — fix and re-implement.\n\nCode review findings:\n- **proto/valuation/request.proto:114** — Guardrail: yield_convention belongs on ValuationRequestProto.',
  created: day('16:10:39'),
})
run('LM-522', IMPLEMENT, { attempt: 4, output: 'Moved yield_convention back to ValuationRequestProto = 90. · 1 repo check(s) passed', head: a4.head, turns: 39, started: day('16:10:39'), ended: day('16:19:03') })
run('LM-522', REVIEW, { attempt: 3, output: 'code review passed; QA review passed', started: day('16:19:08'), ended: day('16:20:03') })

const canned = (fileSet) => ({ mergeBase: LM522.mergeBase, files: fileSet.map(({ blobSha, ...f }) => ({ ...f, sha: blobSha })) })
const LM522_COMPARE = {
  [`main...${a2.head}`]: canned(a2.resultFiles),
  [`main...${a3.head}`]: canned(a3.resultFiles),
  [`main...${a4.head}`]: canned(a4.resultFiles),
  [`${a2.head}...${a3.head}`]: canned(a3.stepFiles),
  [`${a3.head}...${a4.head}`]: canned(a4.stepFiles),
}

const get = (id) => app.inject({ method: 'GET', url: `/api/items/${id}/attempts`, headers: { cookie: admin.cookie } })
async function attemptsOf(id) {
  const res = await get(id)
  assert.equal(res.statusCode, 200, res.body)
  return res.json().attempts
}

const tableCounts = () => Object.fromEntries(['step_run', 'gate_decision', 'feedback', 'event', 'work_item'].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]))

test('metric 1: LM-522 lists attempts 1-4 with their triggers, results and review verdicts', async () => {
  githubTestHooks.setCompareForTest(LM522_COMPARE)
  const rows = await attemptsOf('LM-522')
  assert.deepEqual(rows.map((r) => r.attempt), [1, 2, 3, 4])
  assert.deepEqual(rows.map((r) => r.trigger.kind), ['approval', 'retry', 'owner_send_back', 'review_send_back'])
  assert.equal(rows[0].trigger.label, STEPS[BEFORE_EXEC].label)
  assert.match(rows[2].trigger.reason, /^move yield_convention to BondInput/)
  assert.equal(rows[3].trigger.cycle, '1/3')
  assert.equal(rows[3].trigger.fixPass, false)
  assert.deepEqual(rows.map((r) => r.review.verdict), ['none', 'pass', 'fail', 'pass'])
  assert.match(rows[2].review.summary, /^code review failed; QA review failed — The guardrail says/)

  assert.equal(rows[0].state, 'stopped')
  assert.equal(rows[0].result, 'Stopped by a guardrail rule')
  assert.equal(rows[0].resumed, true, 'the rule-blocked run was resumed within attempt 1')
  assert.equal(rows[0].diff.status, 'no_code')
  assert.match(rows[1].result, /^Added yield_convention as field 90 on ValuationRequestProto, per plan/)
  assert.equal(rows[3].result, 'Moved yield_convention back to ValuationRequestProto = 90.')
  assert.deepEqual(rows.map((r) => r.turns), [null, 24, 34, 39])
  assert.equal(rows[1].durationMs, (8 * 60 + 19) * 1000)
})

test('metrics 3-4 through the route: attempt 4 reverts 3 (undoing the send-back) and matches 2', async () => {
  githubTestHooks.setCompareForTest(LM522_COMPARE)
  const rows = await attemptsOf('LM-522')
  assert.deepEqual(rows[3].reverts, { attempt: 3, restored: 8, changed: 8, undoesSendBack: true })
  assert.equal(rows[3].sameAs.attempt, 2)
  assert.deepEqual(rows[3].sameAs.files, a2.resultFiles.map((f) => f.filename))
  assert.equal(rows[2].reverts, null)
  assert.equal(rows[2].sameAs, null)
  assert.deepEqual(rows[3].diff, {
    status: 'ok',
    files: a4.stepFiles.map((f) => ({ name: f.filename, additions: f.additions, deletions: f.deletions })),
    fileCount: 3,
    truncatedFiles: 0,
  })
})

test('metric 2: each attempt lists what the one before it lacked — send-back reason, review findings', async () => {
  githubTestHooks.setCompareForTest(LM522_COMPARE)
  const rows = await attemptsOf('LM-522')
  assert.deepEqual(rows[0].inputs, [], 'attempt 1 has no earlier attempt to compare with')
  assert.equal(rows[1].noNewInput, true)
  assert.deepEqual(rows[2].inputs.map((i) => i.kind), ['send_back_reason'])
  assert.deepEqual(rows[3].inputs.map((i) => i.kind), ['review_findings'])
  assert.match(rows[3].inputs[0].text, /^Code review findings:\n- proto\/valuation\/request\.proto:114 — Guardrail/)
})

test('R4: a fix-pass send-back reads its cycle from the feedback text, not a recount', async () => {
  // One failed review run and a stored counter of 1: a recount would say 1/3.
  item('FP-1', ACCEPT, { reviewCycles: 1 })
  run('FP-1', IMPLEMENT, { output: 'First pass.', started: day('09:00:00'), ended: day('09:10:00') })
  run('FP-1', REVIEW, { output: 'code review failed; QA review passed — a.js:1 misses a guard', started: day('09:10:05'), ended: day('09:12:00') })
  feedback('FP-1', { message: 'Automated fix-pass review cycle 2/3 failed — fix only these findings.\n\n- **a.js:1** — add the guard', created: day('09:12:00') })
  run('FP-1', IMPLEMENT, { attempt: 2, output: 'Added the guard.', started: day('09:12:00'), ended: day('09:20:00') })
  const rows = await attemptsOf('FP-1')
  assert.equal(rows[1].trigger.kind, 'review_send_back')
  assert.equal(rows[1].trigger.cycle, '2/3')
  assert.equal(rows[1].trigger.fixPass, true)
  assert.equal(rows[0].review.verdict, 'fail')
  assert.deepEqual(rows[1].inputs, [{ kind: 'review_findings', text: '- a.js:1 — add the guard', at: day('09:12:00') }])
})

test('R2: a sent-back attempt with no run row yet is a queued row carrying all three inputs', async () => {
  item('Q-1', IMPLEMENT)
  run('Q-1', IMPLEMENT, { output: 'Added the settlement-date column.', started: day('10:00:00'), ended: day('10:20:00') })
  run('Q-1', REVIEW, { output: 'code review failed; QA review failed — header renamed', started: day('10:20:05'), ended: day('10:25:00') })
  feedback('Q-1', { message: 'Automated review cycle 1/3 failed — fix and re-implement.\n\nQA review findings:\n- **export.js:12** — header renamed', created: day('10:25:00'), delivered: null })
  feedback('Q-1', { message: 'Keep ISO dates, but don’t touch the header names.', created: day('10:30:00'), delivered: null })
  feedback('Q-1', { message: 'Rename nothing in the CSV header.', stepKey: IMPL_KEY, created: day('10:31:00'), delivered: null })
  const rows = await attemptsOf('Q-1')
  assert.equal(rows.length, 2)
  const queued = rows[1]
  assert.equal(queued.attempt, 2)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.result, 'Queued')
  assert.equal(queued.noNewInput, false)
  assert.deepEqual(
    queued.inputs.map((i) => [i.kind, i.text]),
    [
      ['review_findings', 'QA review findings:\n- export.js:12 — header renamed'],
      ['queued_feedback', 'Keep ISO dates, but don’t touch the header names.'],
      ['send_back_reason', 'Rename nothing in the CSV header.'],
    ],
  )
  assert.equal(queued.trigger.kind, 'owner_send_back', 'the latest send-back wins')
  assert.equal(rows[0].review.verdict, 'fail')
})

test('R2: a queued retry with nothing new says so', async () => {
  item('Q-2', IMPLEMENT)
  run('Q-2', IMPLEMENT, { status: 'cancelled', output: null, started: day('13:30:00'), ended: day('14:00:00') })
  const rows = await attemptsOf('Q-2')
  assert.deepEqual(rows.map((r) => [r.attempt, r.state]), [[1, 'stopped'], [2, 'queued']])
  assert.equal(rows[1].trigger.kind, 'retry')
  assert.equal(rows[1].noNewInput, true)
  assert.deepEqual(rows[1].inputs, [])
})

test('LS-246: the item view counts cancelled implement attempts, so a paused item keeps its timeline', () => {
  item('LS-X', IMPLEMENT)
  for (let attempt = 1; attempt <= 4; attempt++) {
    run('LS-X', IMPLEMENT, { attempt, status: 'cancelled', started: day(`1${attempt}:00:00`), ended: day(`1${attempt}:30:00`) })
  }
  db.prepare("UPDATE work_item SET paused = 1 WHERE id = 'LS-X'").run()
  const view = store.itemViewById('LS-X')
  assert.equal(view.activeRun, null)
  assert.equal(view.implementAttempts, 4)
  item('LS-Y', IMPLEMENT)
  assert.equal('implementAttempts' in store.itemViewById('LS-Y'), false, 'absent below 2, so other payloads are unchanged')
})

test('guardrail 1: the route writes nothing', async () => {
  githubTestHooks.setCompareForTest(LM522_COMPARE)
  const beforeCounts = tableCounts()
  const beforeItem = db.prepare('SELECT * FROM work_item WHERE id = ?').get('LM-522')
  for (const id of ['LM-522', 'FP-1', 'Q-1', 'Q-2']) await attemptsOf(id)
  assert.deepEqual(tableCounts(), beforeCounts)
  assert.deepEqual(db.prepare('SELECT * FROM work_item WHERE id = ?').get('LM-522'), beforeItem)
})

test('guardrail 4: no output, artifact, sha, host path or token reaches the response', async () => {
  githubTestHooks.setCompareForTest(LM522_COMPARE)
  const res = await get('LM-522')
  const body = res.body
  for (const forbidden of ['"output"', '"artifact"', 'source_shas', 'ARTIFACT-SENTINEL', '/home/', TOKEN, GH_TOKEN_SHAPED, a2.head, LM522.mergeBase, 'opened PR #526', '@@']) {
    assert.ok(!body.includes(forbidden), `the response carries ${forbidden}`)
  }
  const rows = res.json().attempts
  assert.match(rows[1].result, /\[path\]/)
  assert.match(rows[1].result, /\[redacted\]/)
  assert.match(rows[2].trigger.reason, /\[redacted\]$/)
})

test('GitHub failing leaves rows with "diff unavailable" and no flags; unknown items 404', async () => {
  githubTestHooks.setCompareForTest(Object.fromEntries(Object.keys(LM522_COMPARE).map((k) => [k, null])))
  const rows = await attemptsOf('LM-522')
  assert.deepEqual(rows.map((r) => r.diff.status), ['no_code', 'diff_unavailable', 'diff_unavailable', 'diff_unavailable'])
  assert.ok(rows.every((r) => r.reverts === null && r.sameAs === null))
  assert.deepEqual(rows.map((r) => r.trigger.kind), ['approval', 'retry', 'owner_send_back', 'review_send_back'])
  const missing = await get('NOPE-1')
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(missing.json(), { error: 'not_found' })
})
