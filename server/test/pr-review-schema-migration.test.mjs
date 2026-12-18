// HZ-1048 guardrail 4: the schema change only adds nullable work_item
// columns. A database from before HZ-1048 (none of the five columns) boots
// twice: it gains all five as nullable with NULL on every old row, no other
// column or row changes, and the second boot changes nothing.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const DB_MODULE = fileURLToPath(new URL('../src/db.js', import.meta.url))
const NEW_COLUMNS = ['pr_review_state', 'pr_review_by', 'pr_review_id', 'pr_review_at', 'pr_conflict_noted_at']

// Each boot is its own process, the way the server opens the DB.
function boot(path) {
  const env = { ...process.env, HORIZON_DB: path }
  delete env.HORIZON_REPO
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(DB_MODULE)})`], { env, timeout: 60_000 })
}

const columns = (db) => db.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('work_item') ORDER BY cid").all()

// The database as the previous release left it, with two items.
function previousReleaseDb() {
  const path = join(mkdtempSync(join(tmpdir(), 'horizon-pr-review-migration-')), 'test.db')
  boot(path)
  const db = new Database(path)
  for (const column of NEW_COLUMNS) db.exec(`ALTER TABLE work_item DROP COLUMN ${column}`)
  const item = db.prepare("INSERT INTO work_item (id, title, priority, repo, pr, pr_mergeable) VALUES (?, ?, 'Medium', 'acme/one', ?, ?)")
  item.run('ON-1', 'One', 11, 0)
  item.run('ON-2', 'Two', 12, 1)
  db.close()
  return path
}

test('guardrail 4: an older database gains the five nullable columns, NULL on every old row, and nothing else changes', () => {
  const path = previousReleaseDb()
  const before = new Database(path, { readonly: true })
  const oldColumns = columns(before)
  const oldRows = before.prepare('SELECT * FROM work_item ORDER BY id').all()
  before.close()
  assert.ok(!oldColumns.some((c) => NEW_COLUMNS.includes(c.name)))

  boot(path)
  const after = new Database(path, { readonly: true })
  const added = columns(after).filter((c) => NEW_COLUMNS.includes(c.name))
  assert.deepEqual(added.map((c) => c.name).sort(), [...NEW_COLUMNS].sort())
  for (const c of added) assert.deepEqual([c.notnull, c.dflt_value], [0, null], `${c.name} is nullable with no default`)
  assert.deepEqual(columns(after).filter((c) => !NEW_COLUMNS.includes(c.name)), oldColumns, 'no existing column changed')
  const rows = after.prepare('SELECT * FROM work_item ORDER BY id').all()
  assert.deepEqual(
    rows,
    oldRows.map((row) => ({ ...row, ...Object.fromEntries(NEW_COLUMNS.map((c) => [c, null])) })),
    'old rows keep every value and read NULL in the new columns',
  )
  after.close()

  boot(path)
  const again = new Database(path, { readonly: true })
  assert.deepEqual(again.prepare('SELECT * FROM work_item ORDER BY id').all(), rows, 'a second boot changes nothing')
  again.close()
})
