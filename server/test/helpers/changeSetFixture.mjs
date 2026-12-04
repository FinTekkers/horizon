// HZ-990: a Plan with one built change set (HZ-989), for the apply tests.
// Four members, five steps:
//   A  not started — edit (success metric)
//   B  not started — edit (guardrails; drops a backticked value, so flagged)
//   C  in flight at Review before execution — edit (outcome) + send-back
//   D  shipped — follow-up
// Each call makes a fresh Plan with its own ids, so tests never share one.
// With `github: true` the members carry an issue on a connected repo, else
// they are local items with no tracker. The set is built through the real
// planRevision.createRevision and planChangeSet.buildChangeSet.
//
// Import AFTER the test has set HORIZON_DB: this file's imports load db.js.

import { db } from '../../src/db.js'
import * as store from '../../src/store.js'
import { createRevision } from '../../src/planRevision.js'
import { buildChangeSet } from '../../src/planChangeSet.js'
import { composeIssueBody } from '../../src/trackerText.js'
import { filedText } from '../../../domain/js/planDraft.js'
import { endIndex, firstStepIndex, stepIndexOf } from '../../../domain/js/lifecycle.js'

export const REPO = 'FinTekkers/change-set-fixture'
const SHARED = ['Applying a set edits only what it names.']
let projectId = null
let next = 100

function project() {
  if (projectId != null) return projectId
  projectId = Number(db.prepare("INSERT INTO project (name, enabled) VALUES ('Change sets', 1)").run().lastInsertRowid)
  db.prepare("INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, 'CS')").run(projectId, REPO)
  return projectId
}

const draft = (n, title, overrides = {}) => ({
  id: `#${n}`,
  repo: REPO,
  title,
  outcome: `${title}: true once it ships.`,
  metric: [`${title} one.`, `${title} two.`, `${title} three.`],
  guardrails: [`${title} rule one.`, `${title} rule two.`, `${title} rule three.`],
  depends_on: [],
  must_also_cover: [],
  ...overrides,
})

// The issue body GitHub holds for an item, in Horizon's section format.
export const bodyOf = (item) => composeIssueBody({ outcome: item.desc, metric: item.metric, guardrails: item.guardrails })

export function makeChangeSetPlan({ github = false, actor = 'Plan Owner' } = {}) {
  const pid = project()
  const base = next
  next += 10
  const planId = `CS-${base}`
  const keys = { a: `CS-${base + 1}`, b: `CS-${base + 2}`, c: `CS-${base + 3}`, d: `CS-${base + 4}` }
  const insert = db.prepare(
    `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, kind, project_id, repo, issue)
     VALUES (?, ?, 'High', ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insert.run(planId, `Change set Plan ${base}`, 'Decide what changes.', '1. A metric.', '- A guardrail.', 0, 'plan', pid, null, null)
  const drafts = {
    a: draft(1, `Member A ${base}`),
    b: draft(2, `Member B ${base}`, {
      guardrails: [`Member B ${base} rule one.`, '`CHANGE_SET_FIXTURE` stays set.', `Member B ${base} rule three.`],
    }),
    c: draft(3, `Member C ${base}`),
    d: draft(4, `Member D ${base}`),
  }
  const cursors = { a: firstStepIndex('change'), b: firstStepIndex('change'), c: stepIndexOf('change.review-before-exec'), d: endIndex('change') }
  for (const [k, d] of Object.entries(drafts)) {
    const text = filedText(d, SHARED, planId)
    const number = Number(keys[k].slice(3))
    insert.run(keys[k], d.title, text.outcome, text.metric, text.guardrails, cursors[k], 'change', pid, github ? REPO : null, github ? number : null)
    db.prepare(
      "INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by) VALUES (?, 'plan-file', ?, 'change', '{}', ?, 'filed', 'test')",
    ).run(planId, Number(d.id.slice(1)), keys[k])
  }
  db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(
    planId,
    JSON.stringify({
      items: [
        { ...drafts.a, revises: keys.a, metric: [`Member A ${base}, sharper.`, ...drafts.a.metric.slice(1)] },
        { ...drafts.b, revises: keys.b, guardrails: [drafts.b.guardrails[0], drafts.b.guardrails[2], `Member B ${base} rule four.`] },
        { ...drafts.c, revises: keys.c, outcome: `Member C ${base}: narrower now.` },
        { ...drafts.d, revises: keys.d, outcome: `Member D ${base}: no longer fits.` },
      ],
      shared_guardrails: SHARED,
      open_questions: [],
    }),
  )
  const { revision } = createRevision(planId, {}, actor)
  const built = buildChangeSet(planId, revision, actor)
  if (built.error) throw new Error(`fixture set not built: ${built.error}`)
  const content = JSON.parse(db.prepare('SELECT content_json FROM plan_change_set WHERE id = ?').get(built.id).content_json)
  return { planId, keys, revision, setHash: built.contentHash, content }
}

// Records a newer revision of the Plan, whose set supersedes the fixture's.
export function reviseAgain(planId, actor = 'Plan Owner') {
  const { revision } = createRevision(planId, { metric: `1. A newer metric ${Date.now()}.` }, actor)
  return buildChangeSet(planId, revision, actor)
}

// A hand edit made after the proposal: the DB copy (and, when given, the
// GitHub body) of `field` changes.
export function handEdit(id, field, text, tracker = null) {
  db.prepare(`UPDATE work_item SET ${field} = ? WHERE id = ?`).run(text, id)
  if (tracker) tracker.seed(store.getItem(id))
}
