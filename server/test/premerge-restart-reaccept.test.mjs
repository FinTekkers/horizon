// HZ-1075: a pre-merge check a server restart cut off never leaves its item
// looking busy. Each boot is its own node process on the same database FILE:
// the boot ends the orphaned pre-merge row (store.interruptOrphanedPremerge,
// as orchestrator.init does) and records it on the item, then the production
// caretaker boot (caretakerActor.init) presses Accept again for an item its
// own Accept had started — once per cut-off run, with no human action.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const ACTOR = fileURLToPath(new URL('../src/caretakerActor.js', import.meta.url))
const STORE = fileURLToPath(new URL('../src/store.js', import.meta.url))
const DB = fileURLToPath(new URL('../src/db.js', import.meta.url))
const PROJECT = 101

function run(path, script) {
  const env = { ...process.env, HORIZON_DB: path }
  for (const key of ['FARM_HOME', 'FARM_URL', 'HORIZON_REPO', 'GITHUB_TOKEN', 'CARETAKER_HOURLY_LIMIT', 'WA_NOTIFY_ENABLED', 'WA_APPROVER_JIDS']) delete env[key]
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
}

// One boot. approve(id) claims the pre-merge row the way performGateApproval
// does when `claims` lists the item, then never returns; `drain` items are
// then interrupted the way a deploy drain does before the restart.
function boot(path, { claims = [], drain = [] } = {}) {
  const script = `
    const store = await import(${JSON.stringify(STORE)})
    const moved = store.interruptOrphanedPremerge()
    const actor = await import(${JSON.stringify(ACTOR)})
    const calls = []
    const claims = ${JSON.stringify(claims)}
    const never = () => new Promise(() => {})
    const gateActions = {
      approve: (id) => {
        calls.push(id)
        if (claims.includes(id)) store.claimGateAction(id, 'premerge', { detail: 'running checks on main + PR', timeoutMs: 3600000, startedBy: 'human' })
        return never()
      },
      sendBack: never,
      resolveConflicts: never,
    }
    const silent = { info() {}, warn() {}, error() {} }
    const handle = actor.init(silent, { gateActions })
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
    handle.stop()
    const drained = store.interruptGateActionsForDeploy(${JSON.stringify(drain)}.map((itemId) => ({ itemId, kind: 'premerge' })))
    process.stdout.write(JSON.stringify({ moved, calls, drained: drained.map((r) => r.itemId) }))
    process.exit(0)`
  return JSON.parse(run(path, script))
}

function fixture() {
  const path = join(mkdtempSync(join(tmpdir(), 'horizon-premerge-restart-')), 'test.db')
  run(path, `await import(${JSON.stringify(DB)})`)
  const db = new Database(path)
  db.prepare("INSERT INTO project (id, name, enabled, autopilot) VALUES (?, 'Restarted', 1, 'on')").run(PROJECT)
  const item = db.prepare(
    `INSERT INTO work_item (id, title, priority, cursor, project_id, repo, pr, pr_mergeable) VALUES (?, 'fixture', 'High', 13, ${PROJECT}, 'Acme/r', ?, 1)`,
  )
  const review = db.prepare("INSERT INTO step_run (item_id, step_index, agent, status, output) VALUES (?, 12, 'review', 'done', 'passed')")
  return { path, db, item, review }
}

const STOPPED_TEXT = 'pre-merge checks were stopped: server restarted while the checks ran%'

test('a restart records a lost pre-merge check on the item, and the caretaker presses Accept again once', () => {
  const { path, db, item, review } = fixture()
  item.run('PR-cut', 1)
  review.run('PR-cut')
  db.close()

  // Boot 1: the caretaker presses Accept; its check is running when the server goes.
  const first = boot(path, { claims: ['PR-cut'] })
  assert.deepEqual(first.calls, ['PR-cut'])
  assert.deepEqual(first.moved, [])

  // Boot 2: the orphaned row ends now (not by its lease an hour on), is on
  // the item, and Accept is pressed again. This press is refused before it
  // claims a run, so the cut-off row stays the newest.
  const second = boot(path)
  assert.deepEqual(second.moved, ['PR-cut'])
  assert.deepEqual(second.calls, ['PR-cut'])

  const mid = new Database(path, { readonly: true })
  try {
    const row = mid.prepare("SELECT state, reason, finished_at FROM gate_action WHERE item_id = 'PR-cut' AND kind = 'premerge'").get()
    assert.equal(row.state, 'interrupted')
    assert.equal(row.reason, 'server restarted while the checks ran')
    assert.ok(row.finished_at)
    assert.equal(mid.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-cut' AND who = 'Horizon' AND text LIKE ?").get(STOPPED_TEXT).n, 1)
    assert.equal(mid.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-cut' AND text LIKE 'caretaker pressed Accept again%'").get().n, 1)
    assert.deepEqual(mid.prepare("SELECT action, outcome FROM caretaker_accept_action WHERE item_id = 'PR-cut'").all(), [{ action: 'accept', outcome: 'pending' }])
  } finally {
    mid.close()
  }

  // Boot 3: the same cut-off run is never pressed for twice; the caretaker stops on it.
  const third = boot(path)
  assert.deepEqual(third, { moved: [], calls: [], drained: [] })
  const check = new Database(path, { readonly: true })
  try {
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-cut' AND who = 'Horizon' AND text LIKE ?").get(STOPPED_TEXT).n, 1)
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-cut' AND who = 'Caretaker' AND text LIKE 'caretaker stopped%'").get().n, 1)
  } finally {
    check.close()
  }
})

test("a check the deploy drain interrupted is pressed again after the restart; a human's is only recorded", () => {
  const { path, db, item, review } = fixture()
  item.run('PR-drain', 2)
  review.run('PR-drain')
  item.run('PR-human', 3)
  const arrival = review.run('PR-human').lastInsertRowid
  // The owner pressed Accept on PR-human: no caretaker claim.
  db.prepare(
    `INSERT INTO gate_action (item_id, kind, state, run_token, epoch, started_at, deadline_at, started_by)
     VALUES ('PR-human', 'premerge', 'running', 't', ?, '2026-12-19T00:00:00Z', '2099-01-01T00:00:00Z', 'human')`,
  ).run(`0:${arrival}`)
  db.close()

  // Boot 1: the human's run from before this boot is recorded and ended, so
  // it no longer holds the project's one Accept; the caretaker presses
  // PR-drain, and the deploy drain interrupts that check before the restart.
  const first = boot(path, { claims: ['PR-drain'], drain: ['PR-drain'] })
  assert.deepEqual(first, { moved: ['PR-human'], calls: ['PR-drain'], drained: ['PR-drain'] })

  // Boot 2: PR-drain is pressed again; the human's item is left to them.
  const second = boot(path)
  assert.deepEqual(second, { moved: [], calls: ['PR-drain'], drained: [] })

  const third = boot(path)
  assert.deepEqual(third.calls, [])

  const check = new Database(path, { readonly: true })
  try {
    assert.equal(check.prepare("SELECT reason FROM gate_action WHERE item_id = 'PR-drain'").get().reason, 'server restarted for deploy')
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-drain' AND text LIKE 'caretaker pressed Accept again%'").get().n, 1)
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM event WHERE item_id = 'PR-human' AND who = 'Horizon' AND text LIKE ?").get(STOPPED_TEXT).n, 1)
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM caretaker_accept_action WHERE item_id = 'PR-human'").get().n, 0)
  } finally {
    check.close()
  }
})
