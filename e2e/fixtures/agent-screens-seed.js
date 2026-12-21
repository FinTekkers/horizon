// HZ-993: the rows behind the Agent screen's five stages — the `agent-*`
// screens in .horizon/screenshots.json and e2e/tests/84-agent-screen-shots.spec.js.
// One project, `atlas-web`, as on the design canvas, with a fixed id so the
// config's paths can name it, and three Plans:
//   AW-40  stage 3, Plan created: at its first gate, revision 1, three drafts
//          none of which is filed yet (all Held).
//   AW-50  stage 4, file a subset: at Approve & file with the same three
//          drafts, so File items opens the PIN sheet on them.
//   AW-60  stage 5, apply a change set: its drafts revise its three items
//          (AW-61..63) and two of them change, so revision 2's change set
//          proposes two edits. The set itself is built by the server's own
//          builder: AGENT_CHANGE_SET_PLAN is recorded after these rows.
// Stage 1 (empty) and stage 2 (drafting) need no rows beyond the project.
// HZ-1057: the `agent-turn-failed` screen is a second project, `atlas-api`,
// whose stored thread holds two failed turns with their cause codes: one the
// agent was not running for, and a No reply turn last, with its Retry.
// Every Plan sits at a gate and every item is paused, so nothing moves them:
// they go in before the server boots.

import { insertItem, insertSpawn } from './seed.js'
import { APPROVE_FILE_GATE_INDEX, firstStepIndex, stepIndexOf } from '../../domain/js/lifecycle.js'
import { filedText } from '../../domain/js/planDraft.js'

export const AGENT_PROJECT_ID = 993
export const AGENT_PROJECT = 'atlas-web'
export const AGENT_REPO = 'atlas/web'
export const CREATED_PLAN = 'AW-40'
export const FILE_PLAN = 'AW-50'
export const AGENT_CHANGE_SET_PLAN = 'AW-60'
export const MEMBERS = ['AW-61', 'AW-62', 'AW-63']
export const PLAN_TITLE = 'Checkout redesign'
export const FAILED_PROJECT_ID = 994
export const FAILED_PROJECT = 'atlas-api'
export const FAILED_TURNS = [
  ['t_aafailed01', 'Is the deploy of the export service finished?', 'agent_not_running', 'the project agent is not running; nothing was changed'],
  ['t_aafailed02', 'Why did the nightly export check fail?', 'no_reply', 'no reply within 600 s; nothing was changed'],
]
export const DRAFT_TITLES = ['One-page cart with inline quantity edits', 'Saved addresses on the account page', 'Address picker in checkout']

const FIRST_GATE = stepIndexOf('plan.approve-prioritize')
const OUTCOME = 'Shoppers check out on one page, with their saved addresses. The payment step stays as it is.'
const METRIC = '1. A shopper checks out on one page.\n2. A returning shopper picks a saved address.'
const GUARDRAILS = '- The payment step does not change.'
const lines = (title) => [`${title}: works on a phone.`, `${title}: works on a desktop.`, `${title}: has a test.`]

const draft = (n, title, outcome, overrides = {}) => ({
  id: `#${n}`,
  repo: AGENT_REPO,
  title,
  outcome,
  metric: lines(title),
  guardrails: ['The payment step does not change.', 'No new tracking.', 'Works in both themes.'],
  depends_on: [],
  must_also_cover: [],
  ...overrides,
})
const DRAFTS = [
  draft(1, DRAFT_TITLES[0], 'Replaces the 3-step cart with one page.'),
  draft(2, DRAFT_TITLES[1], 'Up to 5 addresses on the account page, one default.'),
  draft(3, DRAFT_TITLES[2], 'Checkout reads the saved addresses.', { depends_on: ['#2'] }),
]
const doc = (items) => JSON.stringify({ items, shared_guardrails: [], open_questions: [] })

function plan(db, id, cursor) {
  insertItem(db, { id, title: PLAN_TITLE, kind: 'plan', cursor, project_id: AGENT_PROJECT_ID, desc: OUTCOME, metric: METRIC, guardrails: GUARDRAILS })
}

function revision(db, id, n, changes) {
  db.prepare(
    `INSERT INTO plan_revision (item_id, revision, outcome, changes_json, metric, guardrails, diff_json, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', 'Admin', '2026-12-04 10:42:00')`,
  ).run(id, n, OUTCOME, JSON.stringify(changes), METRIC, GUARDRAILS)
}

export function seedAgentScreens(db) {
  db.prepare('INSERT INTO project (id, name, enabled) VALUES (?, ?, 1)').run(AGENT_PROJECT_ID, AGENT_PROJECT)
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(AGENT_PROJECT_ID, AGENT_REPO, 'AW')

  for (const [id, cursor] of [
    [CREATED_PLAN, FIRST_GATE],
    [FILE_PLAN, APPROVE_FILE_GATE_INDEX],
  ]) {
    plan(db, id, cursor)
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(id, doc(DRAFTS))
    revision(db, id, 1, DRAFT_TITLES)
  }

  // Stage 5: three filed items, and drafts that revise them. Revision 1 was
  // recorded before the drafts (no changes yet), so recording revision 2
  // builds a set with one edit per changed item.
  plan(db, AGENT_CHANGE_SET_PLAN, FIRST_GATE)
  MEMBERS.forEach((key, i) => {
    // Filed as File items files a draft, so an unchanged draft diffs to nothing.
    const text = filedText({ ...DRAFTS[i], depends_on: [] }, [], AGENT_CHANGE_SET_PLAN)
    insertItem(db, {
      id: key,
      title: DRAFTS[i].title,
      cursor: firstStepIndex('change'),
      repo: AGENT_REPO,
      paused: 1,
      project_id: AGENT_PROJECT_ID,
      desc: text.outcome,
      metric: text.metric,
      guardrails: text.guardrails,
    })
    insertSpawn(db, { parentId: AGENT_CHANGE_SET_PLAN, childId: key, requestKey: 'plan:file', seq: i + 1 })
  })
  const revised = [
    { ...DRAFTS[0], revises: MEMBERS[0] },
    { ...DRAFTS[1], revises: MEMBERS[1], outcome: 'Up to 3 addresses on the account page, one default.' },
    { ...DRAFTS[2], revises: MEMBERS[2], depends_on: [], metric: [...lines(DRAFT_TITLES[2]).slice(0, 2), 'Address picker: the default is picked first.'] },
  ]
  db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(AGENT_CHANGE_SET_PLAN, doc(revised))
  revision(db, AGENT_CHANGE_SET_PLAN, 1, [])

  db.prepare('INSERT INTO project (id, name, enabled) VALUES (?, ?, 1)').run(FAILED_PROJECT_ID, FAILED_PROJECT)
  const turn = db.prepare(
    "INSERT INTO project_agent_turn (project_id, channel, turn_id, kind, text, error_code, created_at) VALUES (?, 'web', ?, ?, ?, ?, '2026-12-04 10:42:00')",
  )
  for (const [turnId, text, code, error] of FAILED_TURNS) {
    turn.run(FAILED_PROJECT_ID, turnId, 'owner', text, null)
    turn.run(FAILED_PROJECT_ID, turnId, 'failed', error, code)
  }
}
