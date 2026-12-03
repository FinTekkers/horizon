// HZ-987 metric line 5: two Plans whose children come only from item_spawn
// `filed` rows — open, closed, abandoned, and one held at Implement by a
// blocking ask (startHold) — plus a Task, a failed spawn row and an item
// nothing filed. plan-members.test.mjs builds it and compares planProgress,
// spawnFields and spawnParents with fixtures/plan-progress-spawn-only.json,
// captured from this same builder before plan_member existed.

import { IMPLEMENT_STEP_INDEX, endIndex, firstStepIndex } from '../../../domain/js/lifecycle.js'

export const SPAWN_ONLY_IDS = ['SP-1', 'SP-2', 'ST-1', 'SPA-1', 'SPA-2', 'SPA-3', 'SPA-4', 'SPB-1', 'SPB-2', 'STA-1', 'SPC-1', 'SU-1']

export function buildSpawnOnlyFixture(db) {
  const insertItem = db.prepare(
    'INSERT INTO work_item (id, title, priority, cursor, kind, paused, abandoned_at, metric, guardrails) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  let seq = 0
  const insertSpawn = db.prepare(
    "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, 'plan:file', ?, 'change', '{}', ?, ?, 'test')",
  )
  const working = firstStepIndex('change') + 1
  const item = (id, { cursor = working, kind = 'change', paused = 0, abandoned = null } = {}) =>
    insertItem.run(id, `${id} title`, 'Medium', cursor, kind, paused, abandoned, `1. ${id} metric`, `- ${id} guardrail`)
  const file = (parent, children, status = 'filed') => {
    for (const child of children) insertSpawn.run(parent, ++seq, child, status)
  }

  item('SP-1', { kind: 'plan', cursor: firstStepIndex('plan') })
  item('SPA-1')
  item('SPA-2', { cursor: endIndex('change') })
  item('SPA-3', { abandoned: '2026-11-20 10:00:00' })
  item('SPA-4', { cursor: IMPLEMENT_STEP_INDEX })
  file('SP-1', ['SPA-1', 'SPA-2', 'SPA-3', 'SPA-4'])
  // SPA-4 is held at Implement by an open blocking ask.
  const runId = db
    .prepare("INSERT INTO step_run (item_id, step_index, attempt, agent, status, output) VALUES ('SPA-4', ?, 1, 'Architect', 'done', 'x')")
    .run(IMPLEMENT_STEP_INDEX - 1).lastInsertRowid
  db.prepare(
    "INSERT INTO ask (item_id, step_run_id, step_index, kind, status, draft_json, why) VALUES ('SPA-4', ?, ?, 'blocking', 'open', ?, 'needs it first')",
  ).run(runId, IMPLEMENT_STEP_INDEX - 1, JSON.stringify({ title: 'Prerequisite', outcome: 'o', metric: '1. a', guardrails: '1. g' }))

  item('SP-2', { kind: 'plan', cursor: endIndex('plan') })
  item('SPB-1', { cursor: endIndex('change') })
  item('SPB-2', { paused: 1 })
  file('SP-2', ['SPB-1', 'SPB-2'])

  item('ST-1', { kind: 'task', cursor: firstStepIndex('task') })
  item('STA-1')
  file('ST-1', ['STA-1'])
  // A failed spawn row files nothing.
  item('SPC-1')
  file('ST-1', ['SPC-1'], 'failed')
  item('SU-1')
}

// What metric line 5 pins, from the store and the board snapshot. Only the
// fixture's own ids, so other rows in the same database stay out of it.
export function captureSpawnOnly({ store, snapshot }) {
  const mine = new Set(SPAWN_ONLY_IDS)
  const spawnFields = Object.fromEntries(SPAWN_ONLY_IDS.map((id) => [id, store.spawnFields(id)]))
  const spawnParents = [...store.spawnParents()].filter(([id]) => mine.has(id)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const planProgress = snapshot({ scope: 'enabled', stepOutputs: false }).planProgress.filter((p) => mine.has(p.id))
  return { spawnFields, spawnParents, planProgress }
}
