// HZ-1047: server/scripts/backfill-muse-usage.mjs fills past Muse runs' tokens
// and turns from the farm's usage.jsonl — only empty Muse rows whose
// command_id matches, never a cost, never another provider's row, and a
// second run changes nothing.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scratch = mkdtempSync(join(tmpdir(), 'horizon-muse-usage-backfill-'))
process.env.HORIZON_DB = join(scratch, 'test.db')
process.env.HOME = join(scratch, 'home')

const { db } = await import('../src/db.js')

const SCRIPT = fileURLToPath(new URL('../scripts/backfill-muse-usage.mjs', import.meta.url))
const COLUMNS = 'provider, command_id, agent_run, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns'

db.prepare("INSERT INTO work_item (id, title, priority, cursor) VALUES ('MB-1', 'Muse backfill', 'Medium', 3)").run()
function stepRun(provider, commandId, figures = [null, null, null, null, null], agentRun = 1, turns = null) {
  return db
    .prepare(
      `INSERT INTO step_run (item_id, step_index, attempt, agent, status, provider, command_id, agent_run,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns)
       VALUES ('MB-1', 1, 1, 'Eng', 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(provider, commandId, agentRun, ...figures, turns).lastInsertRowid
}
const cmd1 = stepRun('muse', 'cmd-1')
const cmd2 = stepRun('muse', 'cmd-2')
const cmd3 = stepRun('muse', 'cmd-3', [500, 50, 0, 0, null], 1, 2)
const claude = stepRun('claude', 'cmd-1', [null, null, null, null, null])
const rows = () => Object.fromEntries([cmd1, cmd2, cmd3, claude].map((id) => [id, db.prepare(`SELECT ${COLUMNS} FROM step_run WHERE id = ?`).get(id)]))

// The farm's output: cmd-1 and cmd-3 have log records, cmd-2 has none. One
// bad line, and a line carrying a cost that must never be written.
const usageFile = join(scratch, 'usage.jsonl')
writeFileSync(
  usageFile,
  [
    { command_id: 'cmd-1', input_tokens: 8000, output_tokens: 600, cache_read_tokens: 4000, cache_write_tokens: 0, num_turns: 3, cost_usd: 9.99 },
    { command_id: 'cmd-3', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, num_turns: 1 },
    { command_id: 'cmd-9', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, num_turns: 1 },
  ]
    .map((line) => JSON.stringify(line))
    .concat(['{"command_id": "cmd-2", "input_tokens": -1}', 'not json'])
    .join('\n') + '\n',
)

function backfill(...flags) {
  const out = spawnSync(process.execPath, [SCRIPT, '--from', usageFile, ...flags], { env: { ...process.env }, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const lines = out.stdout.trim().split('\n')
  assert.equal(lines.length, 1, out.stdout)
  return JSON.parse(lines[0])
}

test('--dry-run counts 2 candidates, 1 match, fills nothing and writes nothing', () => {
  const before = rows()
  const report = backfill('--dry-run')
  assert.deepEqual(
    { candidates: report.candidates, matched: report.matched, filled: report.filled, bad: report.bad },
    { candidates: 2, matched: 1, filled: 0, bad: 2 },
  )
  assert.deepEqual(report.filled_ids, [])
  assert.deepEqual(rows(), before)
})

test('a real run fills only cmd-1, with its cost NULL; a second run fills nothing', () => {
  const before = rows()
  const report = backfill()
  assert.equal(report.candidates, 2)
  assert.equal(report.matched, 1)
  assert.equal(report.filled, 1)
  assert.deepEqual(report.filled_ids, [Number(cmd1)])
  const after = rows()
  assert.deepEqual(after[cmd1], {
    provider: 'muse',
    command_id: 'cmd-1',
    agent_run: 1,
    input_tokens: 8000,
    output_tokens: 600,
    cache_read_tokens: 4000,
    cache_write_tokens: 0,
    cost_usd: null,
    num_turns: 3,
  })
  // cmd-2 had no log line, cmd-3 was already filled, the Claude row shares
  // cmd-1's id but is another provider's: all untouched.
  for (const id of [cmd2, cmd3, claude]) assert.deepEqual(after[id], before[id])

  const again = backfill()
  assert.deepEqual({ candidates: again.candidates, matched: again.matched, filled: again.filled }, { candidates: 1, matched: 0, filled: 0 })
  assert.deepEqual(rows(), after)
})

test('a row with turns already recorded keeps them', () => {
  const id = stepRun('muse', 'cmd-7', [null, null, null, null, null], 1, 11)
  const file = join(scratch, 'turns.jsonl')
  writeFileSync(file, JSON.stringify({ command_id: 'cmd-7', input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, num_turns: 2 }) + '\n')
  const out = spawnSync(process.execPath, [SCRIPT, '--from', file], { env: { ...process.env }, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const row = db.prepare('SELECT input_tokens, num_turns, cost_usd FROM step_run WHERE id = ?').get(id)
  assert.deepEqual({ ...row }, { input_tokens: 5, num_turns: 11, cost_usd: null })
})

test('--help states the retried-run limit', () => {
  const out = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(out.status, 0)
  assert.match(out.stdout, /retried inside the farm/)
  assert.match(out.stdout, /cost stays NULL/)
})
