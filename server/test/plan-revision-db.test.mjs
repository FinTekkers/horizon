// HZ-988 metric 3: plan_revision is append-only. A raw UPDATE or DELETE
// raises the table's trigger error, and the row re-reads unchanged.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-plan-revision-db-')), 'test.db')
delete process.env.GITHUB_WEBHOOK_SECRET
delete process.env.FARM_URL

const { db } = await import('../src/db.js')

db.prepare("INSERT INTO work_item (id, title, priority, cursor, kind) VALUES ('PRD-1', 'A Plan', 'High', 0, 'plan')").run()
const id = Number(
  db
    .prepare(
      `INSERT INTO plan_revision (item_id, revision, outcome, changes_json, metric, guardrails, diff_json, created_by)
       VALUES ('PRD-1', 1, 'The outcome.', '["One"]', '1. A metric.', '- A guardrail.', '{}', 'Plan Owner')`,
    )
    .run().lastInsertRowid,
)
const row = () => db.prepare('SELECT * FROM plan_revision WHERE id = ?').get(id)
const original = row()

for (const [name, sql] of [
  ['UPDATE', "UPDATE plan_revision SET metric = 'rewritten' WHERE id = ?"],
  ['DELETE', 'DELETE FROM plan_revision WHERE id = ?'],
]) {
  test(`a raw ${name} on plan_revision aborts and leaves the row unchanged`, () => {
    assert.throws(() => db.prepare(sql).run(id), /plan_revision is append-only/)
    assert.deepEqual(row(), original)
  })
}
