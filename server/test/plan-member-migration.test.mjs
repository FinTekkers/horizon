// HZ-987 guardrail 4: plan_member is additive. A database from before it —
// today's schema with plan_member dropped, holding work_item, item_spawn and
// plan_draft rows — is booted through db.js. Those rows must come back
// identical, plan_member must exist and be empty, and a second boot must
// change nothing.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const dbPath = join(mkdtempSync(join(tmpdir(), 'horizon-plan-member-mig-')), 'test.db')

const dbModule = fileURLToPath(new URL('../src/db.js', import.meta.url))
const env = { ...process.env, HORIZON_DB: dbPath }
delete env.FARM_HOME
const boot = () =>
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(dbModule)})`], { env, stdio: 'pipe' })

const TABLES = ['work_item', 'item_spawn', 'plan_draft']
function read() {
  const conn = new Database(dbPath, { readonly: true })
  try {
    const rows = Object.fromEntries(TABLES.map((t) => [t, conn.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]))
    const schema = conn.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    const member = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plan_member'").get()
    const memberRows = member ? conn.prepare('SELECT COUNT(*) AS n FROM plan_member').get().n : null
    return { rows, schema, member, memberRows }
  } finally {
    conn.close()
  }
}

// Today's schema, then put back to the shape before HZ-987, with rows.
boot()
const old = new Database(dbPath)
old.exec(`
  DROP INDEX idx_plan_member_one_live;
  DROP INDEX idx_plan_member_item;
  DROP TABLE plan_member;
  INSERT INTO work_item (id, title, priority, cursor, kind, metric, guardrails) VALUES ('MG-1', 'A Plan', 'High', 0, 'plan', '1. m', '- g');
  INSERT INTO work_item (id, title, priority, cursor, kind) VALUES ('MG-2', 'Its child', 'Medium', 3, 'change');
  INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by, created_at, updated_at)
    VALUES ('MG-1', 'plan:file', 1, 'change', '{"title":"Its child"}', 'MG-2', 'filed', 'David', '2026-11-14 10:00:00', '2026-11-14 10:00:01');
  INSERT INTO plan_draft (item_id, version, doc_json, source, created_by, created_at)
    VALUES ('MG-1', 1, '{"items":[],"shared_guardrails":["frozen"],"open_questions":[]}', 'agent', 'pm', '2026-11-13 09:00:00');
`)
old.close()
const before = read()
assert.equal(before.member, undefined)

test('booting a pre-HZ-987 database leaves its rows identical and adds an empty plan_member', () => {
  boot()
  const after = read()
  assert.deepEqual(after.rows, before.rows)
  assert.ok(after.rows.item_spawn.length === 1 && after.rows.plan_draft.length === 1 && after.rows.work_item.length >= 2)
  assert.match(after.member.sql, /CREATE TABLE plan_member/)
  assert.equal(after.memberRows, 0)
})

test('a second boot changes nothing', () => {
  const first = read()
  boot()
  assert.deepEqual(read(), first)
})
