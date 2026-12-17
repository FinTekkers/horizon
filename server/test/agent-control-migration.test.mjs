// HZ-1051: the Agent control marker's migration on a database from before it
// existed. Additive and defaulted OFF: every existing project reads 0, so a
// project that never had Agent control on refuses every agent setup write; a
// second boot changes nothing; the DB refuses any value but 0 or 1.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const DB_MODULE = fileURLToPath(new URL('../src/db.js', import.meta.url))

function env(path) {
  const out = { ...process.env, HORIZON_DB: path }
  delete out.HORIZON_REPO
  return out
}

// Each boot is its own process, the way the server opens the DB.
function boot(path) {
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(DB_MODULE)})`], {
    env: env(path),
    timeout: 60_000,
  })
}

const columnNames = (db) => db.prepare('PRAGMA table_info(project)').all().map((c) => c.name)

// A database as the previous release left it: the full schema minus the
// marker, with two projects.
function legacyDb() {
  const path = join(mkdtempSync(join(tmpdir(), 'horizon-agent-control-migration-')), 'test.db')
  boot(path)
  const db = new Database(path)
  db.exec('ALTER TABLE project DROP COLUMN agent_control')
  assert.ok(!columnNames(db).includes('agent_control'))
  db.prepare("INSERT INTO project (name) VALUES ('Legacy one')").run()
  db.prepare("INSERT INTO project (name) VALUES ('Legacy two')").run()
  db.close()
  return path
}

test('the migration adds agent_control as 0 on every existing project, a second boot changes nothing, and CHECK refuses 2', () => {
  const path = legacyDb()
  boot(path)
  let db = new Database(path)
  assert.ok(columnNames(db).includes('agent_control'))
  const rows = db.prepare("SELECT name, agent_control FROM project WHERE name LIKE 'Legacy%' ORDER BY id").all()
  assert.deepEqual(rows, [
    { name: 'Legacy one', agent_control: 0 },
    { name: 'Legacy two', agent_control: 0 },
  ])
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project'").get().sql
  db.close()

  boot(path)
  db = new Database(path)
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project'").get().sql, schema)
  assert.deepEqual(db.prepare("SELECT name, agent_control FROM project WHERE name LIKE 'Legacy%' ORDER BY id").all(), rows)
  assert.throws(() => db.prepare("UPDATE project SET agent_control = 2 WHERE name = 'Legacy one'").run(), /CHECK constraint failed/)
  assert.equal(db.prepare("SELECT agent_control FROM project WHERE name = 'Legacy one'").get().agent_control, 0)
  db.close()
})
