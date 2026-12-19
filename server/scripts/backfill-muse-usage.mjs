#!/usr/bin/env node
// HZ-1047: the server half of the one-off Muse usage backfill. Fills the tokens
// and turns of past Muse runs from the usage.jsonl the farm half writes from
// Muse's session logs (python -m farm.tools.backfill_muse_usage -o usage.jsonl).
//
//   node server/scripts/backfill-muse-usage.mjs --from usage.jsonl --dry-run   counts only, writes nothing
//   node server/scripts/backfill-muse-usage.mjs --from usage.jsonl             fills the rows
//
// Uses the database at HORIZON_DB, like the server. A step_run row is filled
// only when provider = 'muse', its command_id matches a line, and
// input_tokens IS NULL: figures are never overwritten, another provider's rows
// are never touched, and a second run fills nothing. A filled row gets
// agent_run 1, the four token figures and num_turns (where it had none). Its
// cost stays NULL: Muse publishes no price, so its item's cost reads
// "unknown". Lines that are not a valid usage record are skipped and counted.
//
// Limit: step_run keeps only the command_id of the call that produced the
// reply. A run that retried inside the farm (a parse retry, a fix-loop turn)
// gets only that one call's tokens. Logs Muse deleted or rotated have no line,
// so those rows stay NULL.
//
// Prints one JSON line to stdout: { candidates, matched, filled, bad,
// filled_ids }. candidates are empty Muse rows with a command_id; matched are
// the input's command_ids that hit one; filled is 0 under --dry-run. Keep
// filled_ids: to undo the backfill, set the four token figures back to NULL on
// exactly those step_run ids (never by provider or cost, which would also
// clear runs recorded live). Afterwards run backfill-item-stats.mjs to refresh
// the stats comments.

import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  const source = readFileSync(new URL(import.meta.url), 'utf8')
  console.log(
    source
      .split('\n')
      .filter((line) => line.startsWith('//'))
      .map((line) => line.replace(/^\/\/ ?/, ''))
      .join('\n'),
  )
  process.exit(0)
}
const valueOf = (flag) => {
  const i = args.indexOf(flag)
  return i === -1 ? null : (args[i + 1] ?? null)
}
const dryRun = args.includes('--dry-run')
const from = valueOf('--from')
if (!from) {
  console.error('usage: backfill-muse-usage.mjs --from usage.jsonl [--dry-run]')
  process.exit(2)
}

const FIGURES = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']
const count = (value) => Number.isInteger(value) && value >= 0

// The line's command_id and figures, or null for a bad line. Reads own keys
// only, and never a cost.
function usageOf(text) {
  let line
  try {
    line = JSON.parse(text)
  } catch {
    return null
  }
  if (line === null || typeof line !== 'object' || Array.isArray(line)) return null
  const own = (key) => (Object.hasOwn(line, key) ? line[key] : undefined)
  const commandId = own('command_id')
  if (typeof commandId !== 'string' || !commandId.trim()) return null
  if (!FIGURES.every((key) => count(own(key)))) return null
  const turns = own('num_turns') ?? null
  if (turns !== null && !count(turns)) return null
  return { commandId, figures: FIGURES.map(own), turns }
}

const { db } = await import('../src/db.js')

const EMPTY_MUSE = "provider = 'muse' AND command_id IS NOT NULL AND input_tokens IS NULL"
const candidates = db.prepare(`SELECT COUNT(*) AS n FROM step_run WHERE ${EMPTY_MUSE}`).get().n
const findRows = db.prepare(`SELECT id FROM step_run WHERE ${EMPTY_MUSE} AND command_id = ?`)
const fill = db.prepare(
  `UPDATE step_run SET agent_run = 1, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
     cache_write_tokens = ?, cost_usd = NULL, num_turns = COALESCE(num_turns, ?)
   WHERE id = ? AND ${EMPTY_MUSE}`,
)

let bad = 0
const lines = []
for (const text of readFileSync(from, 'utf8').split('\n')) {
  if (!text.trim()) continue
  const usage = usageOf(text)
  if (usage) lines.push(usage)
  else bad += 1
}

const matchedIds = new Set()
const filledIds = []
db.transaction(() => {
  for (const { commandId, figures, turns } of lines) {
    const rows = findRows.all(commandId)
    if (rows.length > 0) matchedIds.add(commandId)
    if (dryRun) continue
    for (const { id } of rows) if (fill.run(...figures, turns, id).changes > 0) filledIds.push(id)
  }
})()

console.log(JSON.stringify({ candidates, matched: matchedIds.size, filled: filledIds.length, bad, filled_ids: filledIds }))
