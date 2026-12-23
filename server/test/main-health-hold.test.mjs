// HZ-1074 metric 2 and guardrails 1-3: while a repo's main is red, its new
// implement steps are held (store.dispatchHold kind main_red) and never
// dispatched; another repo's dispatch as normal; a later commit that is green
// — or whose check could not run — wakes them on that same tick. A run in
// flight, a non-implement step and an item with no repo are never held. The
// owner's release, per item or per repo, is logged and lets the item go,
// until the next red commit. Runs the real orchestrator in mock mode (no
// FARM_URL), so a dispatch is a real step_run row; only the check run itself
// is stubbed (mainHealth.startMainHealth's `check`).

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-main-health-hold-')), 'test.db')
process.env.MOCK_STEP_LATENCY_MS = '5000'
delete process.env.FARM_URL
delete process.env.GITHUB_WEBHOOK_SECRET
delete process.env.MAIN_CHECK_ENABLED

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { buildApp } = await import('../src/app.js')
const { IMPLEMENT_STEP_INDEX } = await import('../../domain/js/lifecycle.js')
const orchestrator = await import('../src/orchestrator.js')
const mainHealth = await import('../src/mainHealth.js')
const mainChecks = await import('../src/mainChecks.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: orchestrator.kick, cancel: () => {}, pause: () => {}, waitReason: () => null })

const X = 'acme/red-repo'
const Y = 'acme/green-repo'
const { id: projectX } = store.createProject('Main health X')
const { id: projectY } = store.createProject('Main health Y')
assert.ok(store.addRepoToProject(projectX, X).ok)
assert.ok(store.addRepoToProject(projectY, Y).ok)
store.setProjectEnabled(projectX, true)
store.setProjectEnabled(projectY, true)

const sha = (c) => c.repeat(40)
const lines = []
const log = { info: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) }
// The stubbed check run: the next result per sha, else green.
const results = new Map()
const checked = []
mainHealth.startMainHealth(log, {
  check: async (repo, { sha: s }) => {
    checked.push(`${repo}@${s}`)
    return results.get(s) ?? { ok: true, sha: s }
  },
})

const app = buildApp({ logger: false })
const owner = loginFixtureUser(auth, config)
const alice = loginFixtureUser(auth, config, { email: 'alice@example.com', name: 'Alice Member', role: 'member' })
db.prepare('INSERT OR IGNORE INTO project_member (project_id, user_id) VALUES (?, ?)').run(projectX, alice.user.id)

const insertItem = db.prepare("INSERT INTO work_item (id, title, priority, cursor, repo, project_id) VALUES (?, ?, 'Medium', ?, ?, ?)")
const runsOf = (id) => db.prepare('SELECT COUNT(*) AS n FROM step_run WHERE item_id = ?').get(id).n
const eventsOf = (id) => db.prepare('SELECT text FROM event WHERE item_id = ? ORDER BY id').all(id).map((r) => r.text)
const releases = () => db.prepare('SELECT * FROM main_hold_release ORDER BY id').all()
const holdOf = (id) => store.dispatchHold(store.getItem(id))

// main at `s` checks red on `repo`, through the real mainHealth path.
async function checkMain(repo, s, result) {
  if (result) results.set(s, result)
  mainHealth.noteMainHead(repo, s)
  await mainHealth.whenIdleForTest()
}
const RED = (tests = ['board.stale.test.js › hides items older than 30 days', 'farm/test_steps.py::test_schema']) => ({
  ok: false,
  reason: 'checks_failed',
  failingCheck: 'npm test',
  failedTests: tests,
})

beforeEach(() => {
  db.prepare('DELETE FROM main_hold_release').run()
  db.prepare('DELETE FROM main_check').run()
  results.clear()
  checked.length = 0
})

test('metric 2: repo X red holds X’s new implement step with "main is red"; repo Y’s dispatches', async () => {
  insertItem.run('MH-X1', 'On the red repo', IMPLEMENT_STEP_INDEX, X, projectX)
  insertItem.run('MH-Y1', 'On another repo', IMPLEMENT_STEP_INDEX, Y, projectY)
  await checkMain(X, sha('1'), RED())

  const hold = holdOf('MH-X1')
  assert.equal(hold.kind, 'main_red')
  assert.match(hold.message, /^main is red at 1111111: board\.stale\.test\.js › hides items older than 30 days fails and 1 more$/)
  assert.equal(hold.sha, sha('1'))
  assert.deepEqual(hold.failingTests, ['board.stale.test.js › hides items older than 30 days', 'farm/test_steps.py::test_schema'])

  orchestrator.kick('MH-X1')
  orchestrator.kick('MH-Y1')
  assert.equal(runsOf('MH-X1'), 0, 'the red repo’s implement step is not dispatched')
  assert.equal(runsOf('MH-Y1'), 1, 'another repo’s implement step dispatches as normal')
  assert.equal(holdOf('MH-Y1'), null)

  // The board's item reads the same derivation (HZ-802).
  assert.equal(store.itemViewById('MH-X1').notDispatched.kind, 'main_red')
  assert.ok(store.notDispatchedItems().some((n) => n.itemId === 'MH-X1' && n.kind === 'main_red'))
  assert.ok(lines.some((l) => l.startsWith(`main red at 1111111 on ${X}`)))
})

for (const [label, result] of [
  ['green', { ok: true }],
  ['a check that could not run (error)', { ok: false, reason: 'timed_out', detail: 'no result within the checks budget' }],
]) {
  test(`metric 2: a held item dispatches on the tick a newer commit ends ${label}`, async () => {
    const id = label === 'green' ? 'MH-NEXT-G' : 'MH-NEXT-E'
    insertItem.run(id, 'Held, then released by main', IMPLEMENT_STEP_INDEX, X, projectX)
    await checkMain(X, sha('2'), RED())
    orchestrator.kick(id)
    assert.equal(runsOf(id), 0)

    await checkMain(X, sha('3'), { ...result, sha: sha('3') })
    assert.equal(mainChecks.mainRedOf(X), null)
    assert.equal(runsOf(id), 1, 'dispatched with no further kick — mainHealth woke it')
    assert.equal(holdOf(id), null)
  })
}

test('guardrail 1: a run in flight, a non-implement step and an item with no repo are never held', async () => {
  insertItem.run('MH-FLIGHT', 'Already running', IMPLEMENT_STEP_INDEX, X, projectX)
  insertItem.run('MH-PLAN', 'At a planning step', 0, X, projectX)
  insertItem.run('MH-NOREPO', 'No repo', IMPLEMENT_STEP_INDEX, null, null)
  assert.notEqual(0, IMPLEMENT_STEP_INDEX)
  await checkMain(X, sha('4'), RED())

  assert.equal(store.dispatchHold(store.getItem('MH-FLIGHT'), { inFlight: true }), null)
  assert.equal(holdOf('MH-PLAN'), null)
  assert.equal(holdOf('MH-NOREPO'), null)
})

test('guardrail 2: only a failing check holds — every check that could not run records error and holds nothing', async () => {
  insertItem.run('MH-ERR', 'Never held by an error', IMPLEMENT_STEP_INDEX, X, projectX)
  const reasons = ['timed_out', 'slot_wait_expired', 'crash', 'no_hub', 'no_checks_detected']
  for (const [i, reason] of reasons.entries()) {
    const s = sha(String.fromCharCode(97 + i)) // a..e
    await checkMain(X, s, { ok: false, reason, detail: 'could not run' })
    const row = db.prepare('SELECT state, reason FROM main_check WHERE repo = ? AND sha = ?').get(X, s)
    assert.deepEqual({ ...row }, { state: 'error', reason }, reason)
    assert.equal(mainChecks.mainRedOf(X), null, reason)
    assert.equal(holdOf('MH-ERR'), null, reason)
  }
})

test('guardrail 2: a lint failure naming no test is red, and the hold names the failing command', async () => {
  insertItem.run('MH-LINT', 'Held by lint', IMPLEMENT_STEP_INDEX, X, projectX)
  await checkMain(X, sha('5'), { ok: false, reason: 'checks_failed', failingCheck: 'npm run lint', failedTests: [] })
  assert.equal(holdOf('MH-LINT').message, 'main is red at 5555555: npm run lint fails')
  const state = mainChecks.mainStateOf(X)
  assert.equal(state.state, 'red')
  assert.equal(state.failingCheck, 'npm run lint')
  assert.deepEqual(state.failingTests, [])
})

test('guardrail 3: item release lets P go while Q stays held; a repo release lets both go until a new red commit holds both again', async () => {
  insertItem.run('MH-P', 'Released item', IMPLEMENT_STEP_INDEX, X, projectX)
  insertItem.run('MH-Q', 'Still held', IMPLEMENT_STEP_INDEX, X, projectX)
  await checkMain(X, sha('6'), RED())

  const res = await app.inject({ method: 'POST', url: '/api/items/MH-P/main-hold/release', payload: {}, headers: { cookie: owner.cookie, 'x-human-key': owner.pin } })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.deepEqual({ itemId: body.release.itemId, repo: body.release.repo, sha: body.release.sha, by: body.release.by }, { itemId: 'MH-P', repo: X, sha: sha('6'), by: 'Fixture User' })
  assert.equal(runsOf('MH-P'), 1, 'the released item dispatches at once')
  assert.equal(holdOf('MH-Q').kind, 'main_red', 'another item on the same repo stays held')
  assert.ok(eventsOf('MH-P').includes('Main-red hold released by Fixture User at 6666666'))
  assert.equal(releases().length, 1)

  // The same item again: nothing holds it now.
  const again = await app.inject({ method: 'POST', url: '/api/items/MH-P/main-hold/release', payload: {}, headers: { cookie: owner.cookie, 'x-human-key': owner.pin } })
  assert.equal(again.statusCode, 409)
  assert.equal(again.json().error, 'not_held_by_main')

  const repoRes = await app.inject({ method: 'POST', url: `/api/repos/${X}/main-hold/release`, payload: {}, headers: { cookie: owner.cookie, 'x-human-key': owner.pin } })
  assert.equal(repoRes.statusCode, 200, repoRes.body)
  assert.equal(repoRes.json().release.itemId, null)
  assert.equal(runsOf('MH-Q'), 1, 'the repo release dispatches the held item')
  assert.ok(eventsOf('MH-Q').includes(`Main-red hold released for ${X} by Fixture User at 6666666`))
  assert.equal(releases().length, 2)
  assert.equal(mainChecks.mainStateOf(X).released, true)

  // A new red commit holds both again (neither is running in this check:
  // their mock runs are cleared as a finished attempt would be).
  db.prepare("UPDATE step_run SET status = 'done' WHERE item_id IN ('MH-P', 'MH-Q')").run()
  await checkMain(X, sha('7'), RED())
  assert.equal(holdOf('MH-P').kind, 'main_red')
  assert.equal(holdOf('MH-Q').kind, 'main_red')
})

test('guardrail 3: the release routes answer 403 to a non-owner, 409 when nothing is held, 404 for an unknown item or repo', async () => {
  insertItem.run('MH-AUTH', 'Held', IMPLEMENT_STEP_INDEX, X, projectX)
  insertItem.run('MH-FREE', 'Not held', IMPLEMENT_STEP_INDEX, Y, projectY)
  await checkMain(X, sha('8'), RED())
  const as = (who) => ({ cookie: who.cookie, 'x-human-key': who.pin })
  const post = (url, who = owner) => app.inject({ method: 'POST', url, payload: {}, headers: as(who) })

  assert.equal((await post('/api/items/MH-AUTH/main-hold/release', alice)).statusCode, 403)
  assert.equal((await post(`/api/repos/${X}/main-hold/release`, alice)).statusCode, 403)
  assert.equal(releases().length, 0, 'a refused release writes nothing')

  const notHeld = await post('/api/items/MH-FREE/main-hold/release')
  assert.equal(notHeld.statusCode, 409)
  assert.equal(notHeld.json().error, 'not_held_by_main')
  const notRed = await post(`/api/repos/${Y}/main-hold/release`)
  assert.equal(notRed.statusCode, 409)
  assert.equal(notRed.json().error, 'main_not_red')
  assert.equal((await post('/api/items/MH-NOPE/main-hold/release')).statusCode, 404)
  assert.equal((await post('/api/repos/acme/not-connected/main-hold/release')).statusCode, 404)
})

test('GET /api/main-health: 401 signed out; lists only red repos; hides repos of projects the viewer is not in', async () => {
  await checkMain(X, sha('9'), RED(['only › test']))
  await checkMain(Y, sha('0'), RED(['other › test']))

  assert.equal((await app.inject({ method: 'GET', url: '/api/main-health' })).statusCode, 401)

  const ownerView = (await app.inject({ method: 'GET', url: '/api/main-health', headers: { cookie: owner.cookie } })).json()
  assert.deepEqual(ownerView.repos.map((r) => r.repo).sort(), [Y, X].sort())
  const x = ownerView.repos.find((r) => r.repo === X)
  assert.deepEqual({ state: x.state, sha: x.sha, failingTests: x.failingTests, failingCheck: x.failingCheck }, { state: 'red', sha: sha('9'), failingTests: ['only › test'], failingCheck: 'npm test' })

  // Farm health's row links the commit from links.js; the UI never builds it.
  const row = mainHealth.mainStates().find((r) => r.repo === X)
  assert.equal(row.commitUrl, `https://github.com/${X}/commit/${sha('9')}`)

  const aliceView = (await app.inject({ method: 'GET', url: '/api/main-health', headers: { cookie: alice.cookie } })).json()
  assert.deepEqual(aliceView.repos.map((r) => r.repo), [X], 'Y is in a project Alice is not in')

  await checkMain(X, sha('f'), { ok: true })
  const green = (await app.inject({ method: 'GET', url: '/api/main-health', headers: { cookie: owner.cookie } })).json()
  assert.deepEqual(green.repos.map((r) => r.repo), [Y], 'a green repo is absent')
})
