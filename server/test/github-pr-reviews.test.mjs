// HZ-1048 metric line 1: GitHub reviews on an item's PR are recorded on the
// item — through the real signed webhook and the real poll tick — with one
// event per change, whatever the Autopilot setting. Plus the decision rule
// (prReviewDecision), the item API field the header reads, and the
// guardrails: a review never moves an item or merges, an imported item is
// never written, the webhook always answers 204 and never awaits the re-read,
// and the signature check is unchanged. See helpers/prWatchHarness.mjs.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setupPrWatch, REPO, TOKEN } from './helpers/prWatchHarness.mjs'

const h = await setupPrWatch('github-pr-reviews')
const { db, github, settings, gh, lifecycle } = h
const { ACCEPT_GATE_INDEX, REVIEW_STEP_INDEX } = lifecycle

beforeEach(() => h.reset())

// ---- the decision rule ----

const r = (id, login, state, at, type = 'User') => ({ id, user: { login, type }, state, submitted_at: at })
const T = (hour) => `2026-12-18T${String(hour).padStart(2, '0')}:00:00Z`
const decide = (reviews, ourLogin = 'horizon-bot') => github.prReviewDecision(reviews, { ourLogin })

test('prReviewDecision: no reviews, or only comments and pending ones, is no decision', () => {
  const none = { state: null, by: null, reviewId: null, at: null }
  assert.deepEqual(decide([]), none)
  assert.deepEqual(decide(undefined), none)
  assert.deepEqual(decide([r(1, 'alice', 'COMMENTED', T(1)), r(2, 'bob', 'PENDING', null)]), none)
})

test('prReviewDecision: each reviewer’s newest deciding review counts; a later comment changes nothing', () => {
  assert.deepEqual(decide([r(1, 'alice', 'CHANGES_REQUESTED', T(1)), r(2, 'alice', 'APPROVED', T(2))]), {
    state: 'approved',
    by: 'alice',
    reviewId: 2,
    at: T(2),
  })
  assert.equal(decide([r(1, 'alice', 'APPROVED', T(1)), r(2, 'alice', 'CHANGES_REQUESTED', T(2))]).state, 'changes_requested')
  assert.equal(decide([r(1, 'alice', 'APPROVED', T(1)), r(2, 'alice', 'COMMENTED', T(2))]).state, 'approved')
  // Out of order in the list: the time decides, not the position.
  assert.equal(decide([r(2, 'alice', 'APPROVED', T(2)), r(1, 'alice', 'CHANGES_REQUESTED', T(1))]).state, 'approved')
})

test('prReviewDecision: across reviewers a request for changes wins, naming the newest one', () => {
  const d = decide([r(1, 'alice', 'APPROVED', T(3)), r(2, 'bob', 'CHANGES_REQUESTED', T(1)), r(3, 'carol', 'CHANGES_REQUESTED', T(2))])
  assert.deepEqual(d, { state: 'changes_requested', by: 'carol', reviewId: 3, at: T(2) })
  assert.deepEqual(decide([r(1, 'alice', 'APPROVED', T(1)), r(2, 'bob', 'APPROVED', T(2))]), { state: 'approved', by: 'bob', reviewId: 2, at: T(2) })
})

test('prReviewDecision: a dismissed review counts for nothing, and another reviewer’s approval stands', () => {
  assert.deepEqual(decide([r(1, 'alice', 'APPROVED', T(1)), r(2, 'bob', 'DISMISSED', T(2))]), { state: 'approved', by: 'alice', reviewId: 1, at: T(1) })
  assert.equal(decide([r(1, 'alice', 'DISMISSED', T(1))]).state, null)
  // A dismissal is the reviewer's newest review: their older approval is gone too.
  assert.equal(decide([r(1, 'alice', 'APPROVED', T(1)), r(2, 'alice', 'DISMISSED', T(2))]).state, null)
})

test('prReviewDecision: reviews by a Bot or by our own token login are ignored', () => {
  assert.equal(decide([r(1, 'ci[bot]', 'CHANGES_REQUESTED', T(1), 'Bot')]).state, null)
  assert.equal(decide([r(1, 'horizon-bot', 'CHANGES_REQUESTED', T(1))]).state, null)
  assert.deepEqual(decide([r(1, 'horizon-bot', 'CHANGES_REQUESTED', T(2)), r(2, 'alice', 'APPROVED', T(1))]).by, 'alice')
  // With no login known, only the Bot rule applies.
  assert.equal(decide([r(1, 'horizon-bot', 'APPROVED', T(1))], null).state, 'approved')
})

// ---- metric line 1, end to end ----

const settleWebhook = async (res) => {
  assert.equal(res.statusCode, 204)
  await h.settle()
}

async function reviewJourney(id, pr, itemOpts) {
  h.insertItem(id, { pr, cursor: REVIEW_STEP_INDEX, ...itemOpts })
  const alice = h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')
  gh.reviews.set(pr, [alice])
  await settleWebhook(await h.reviewWebhook(pr, 'submitted', { id: alice.id, state: 'approved' }))
  assert.equal(h.row(id).pr_review_state, 'approved')
  assert.deepEqual(h.githubEvents(id), [`PR #${pr} was approved on GitHub by @alice`])

  // The same delivery again, then three poll ticks over the same list.
  await settleWebhook(await h.reviewWebhook(pr, 'submitted', { id: alice.id, state: 'approved' }))
  for (let i = 0; i < 3; i++) await h.pollTick()
  assert.equal(h.githubEvents(id).length, 1, 'a replay and three ticks add no event')

  const bob = h.review('bob', 'CHANGES_REQUESTED', '2026-12-18T11:00:00Z')
  gh.reviews.set(pr, [alice, bob])
  await settleWebhook(await h.reviewWebhook(pr, 'submitted', { id: bob.id, state: 'changes_requested' }))
  assert.equal(h.row(id).pr_review_state, 'changes_requested')
  assert.equal(h.row(id).pr_review_by, 'bob')
  assert.deepEqual(h.githubEvents(id).slice(1), [`@bob requested changes on PR #${pr} on GitHub`])

  // GitHub dismisses a review in place: same id and time, state DISMISSED.
  gh.reviews.set(pr, [alice, { ...bob, state: 'DISMISSED' }])
  await settleWebhook(await h.reviewWebhook(pr, 'dismissed', { id: bob.id, state: 'dismissed' }))
  const row = h.row(id)
  assert.deepEqual([row.pr_review_state, row.pr_review_by, row.pr_review_id, row.pr_review_at], ['approved', 'alice', alice.id, alice.submitted_at])
  assert.deepEqual(h.githubEvents(id).slice(2), [`PR #${pr} was approved on GitHub by @alice`], 'the first approval stands again')
  assert.equal(h.githubEvents(id).length, 3)
  assert.equal(row.cursor, REVIEW_STEP_INDEX, 'a review never moves the item')
}

test('metric 1: approve, replay + 3 ticks, changes requested, dismissal — one event per change (Autopilot on)', async () => {
  await reviewJourney('RV-ON', 101, { autopilot: 'on' })
})

test('metric 1: the same with the project’s Autopilot off', async () => {
  await reviewJourney('RV-OFF', 102, { autopilot: 'off' })
})

test('metric 1: the same with the item’s autopilot-off label', async () => {
  await reviewJourney('RV-LABEL', 103, { autopilot: 'on', autopilotOff: true })
})

test('metric 1: reviews by a Bot or the github_login account never change the state', async () => {
  settings.setSetting('github_login', 'horizon-token-user')
  try {
    h.insertItem('RV-BOT', { pr: 111 })
    gh.reviews.set(111, [
      h.review('ci[bot]', 'CHANGES_REQUESTED', '2026-12-18T10:00:00Z', { user: { login: 'ci[bot]', type: 'Bot' } }),
      h.review('horizon-token-user', 'APPROVED', '2026-12-18T10:05:00Z'),
    ])
    await settleWebhook(await h.reviewWebhook(111))
    await h.pollTick()
    assert.equal(h.row('RV-BOT').pr_review_state, null)
    assert.deepEqual(h.githubEvents('RV-BOT'), [])
  } finally {
    settings.setSetting('github_login', '')
  }
})

test('a review for a PR number that is not the item’s writes nothing', async () => {
  h.insertItem('RV-PR', { pr: 121 })
  gh.reviews.set(122, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  await settleWebhook(await h.reviewWebhook(122))
  assert.equal(h.store.recordPrReview('RV-PR', 122, { state: 'approved', by: 'alice', reviewId: 1, at: null }), false)
  assert.equal(h.row('RV-PR').pr_review_state, null)
  assert.deepEqual(h.events('RV-PR'), [])
})

test('a 304 on the reviews read writes nothing to work_item or event', async () => {
  h.insertItem('RV-304', { pr: 131 })
  gh.reviews.set(131, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  await h.pollTick()
  assert.equal(h.githubEvents('RV-304').length, 1)
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n
  const before = changes()
  assert.equal(await github.refreshPrReviews('RV-304', REPO, 131), false)
  const read = gh.calls.filter((c) => c.path.endsWith('/pulls/131/reviews?per_page=100')).at(-1)
  assert.ok(read.ifNoneMatch, 'the read was conditional')
  assert.equal(changes(), before, 'nothing written')
})

// ---- the field the item header reads ----

test('GET /api/items returns pr_review { state, by, at }, and no pr_review with no review', async () => {
  h.insertItem('RV-API', { pr: 141 })
  h.insertItem('RV-NONE', { pr: 142 })
  const bob = h.review('bob', 'CHANGES_REQUESTED', '2026-12-18T12:30:00Z')
  gh.reviews.set(141, [bob])
  await settleWebhook(await h.reviewWebhook(141))
  await h.pollTick()
  assert.deepEqual((await h.apiItem('RV-API')).pr_review, { state: 'changes_requested', by: 'bob', at: '2026-12-18T12:30:00Z' })
  assert.ok(!Object.hasOwn(await h.apiItem('RV-NONE'), 'pr_review'), 'an item with no review reads as before')
})

// ---- guardrails ----

test('an approval at Accept the code with Autopilot off moves nothing, decides no gate and merges nothing', async () => {
  h.insertItem('RV-GATE', { pr: 151, cursor: ACCEPT_GATE_INDEX, autopilot: 'off' })
  gh.reviews.set(151, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  await settleWebhook(await h.reviewWebhook(151))
  await h.pollTick()
  const row = h.row('RV-GATE')
  assert.equal(row.pr_review_state, 'approved')
  assert.equal(row.cursor, ACCEPT_GATE_INDEX)
  assert.equal(row.merged_at, null)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM gate_decision WHERE item_id = 'RV-GATE'").get().n, 0)
  assert.deepEqual(gh.calls.filter((c) => c.method !== 'GET'), [], 'nothing but reads reached GitHub')
})

test('an imported item is never written by a review', async () => {
  h.insertItem('RV-IMP', { pr: 161 })
  db.prepare("INSERT INTO item_import (source_item_id, source_project_id, target_project_id, closed, created_by) VALUES ('RV-IMP', ?, ?, 0, 'test')").run(
    h.projects.on,
    h.projects.off,
  )
  gh.reviews.set(161, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  await settleWebhook(await h.reviewWebhook(161))
  await h.pollTick()
  assert.equal(h.row('RV-IMP').pr_review_state, null)
  assert.deepEqual(h.events('RV-IMP'), [])
})

test('the webhook answers 204 when the re-read fails or rejects, and for an unknown PR; the failure is only logged', async () => {
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    h.insertItem('RV-FAIL', { pr: 171 })
    gh.fail = [{ re: /\/pulls\/171\/reviews/, status: 500 }]
    await settleWebhook(await h.reviewWebhook(171))
    gh.fail = [{ re: /\/pulls\/171\/reviews/, status: 'throw' }]
    await settleWebhook(await h.reviewWebhook(171))
    await settleWebhook(await h.reviewWebhook(999))
    assert.deepEqual(unhandled, [])
    assert.ok(h.lines.some((l) => l.includes(REPO) && l.includes('PR #171') && l.includes('500')), h.lines.join('\n'))
    assert.ok(!h.lines.some((l) => l.includes(TOKEN)), 'no log line carries the token')
    assert.equal(gh.calls.filter((c) => c.path.includes('/pulls/999/')).length, 0, 'an unknown PR reads nothing')
    assert.deepEqual(h.events('RV-FAIL'), [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('a pull_request_review with a bad signature gets 401 and reads nothing', async () => {
  h.insertItem('RV-SIG', { pr: 181 })
  gh.reviews.set(181, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  const res = await h.reviewWebhook(181, 'submitted', {}, { signature: 'sha256=' + '0'.repeat(64) })
  assert.equal(res.statusCode, 401)
  assert.equal(res.json().error, 'bad_signature')
  await h.settle()
  assert.deepEqual(gh.calls, [])
  assert.equal(h.row('RV-SIG').pr_review_state, null)
})

test('a new PR number clears the stored review (orchestrator’s PR write)', async () => {
  h.insertItem('RV-NEW', { pr: 191 })
  gh.reviews.set(191, [h.review('alice', 'APPROVED', '2026-12-18T10:00:00Z')])
  await h.pollTick()
  assert.equal(h.row('RV-NEW').pr_review_state, 'approved')
  // The UPDATE the implement step runs after createPrFromBranch, verbatim shape.
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/orchestrator.js', import.meta.url), 'utf8')
  const sql = /db\.prepare\(\s*`(UPDATE work_item SET pr = \?, pr_url = \?,[\s\S]*?)`/.exec(source)[1]
  db.prepare(sql).run(191, 'u', 191, 191, 191, 191, 191, 'RV-NEW')
  assert.equal(h.row('RV-NEW').pr_review_state, 'approved', 'the same PR keeps its review')
  db.prepare(sql).run(192, 'u', 192, 192, 192, 192, 192, 'RV-NEW')
  const row = h.row('RV-NEW')
  assert.deepEqual([row.pr, row.pr_review_state, row.pr_review_by, row.pr_review_id, row.pr_review_at], [192, null, null, null, null])
  assert.ok(!Object.hasOwn(await h.apiItem('RV-NEW'), 'pr_review'))
})
