// HZ-541: golden cases as an item's success criteria, approved at its first
// gate.
//
// A project's golden_cases sub-step (HZ-538's snapshot, an opening sub-step)
// writes the set into its artifact. At the first gate — Change "Approve &
// prioritize this work", Task "Approve & prioritize" — a human sees it as a
// table and approves the whole set with one action; the set is then copied
// into golden_case_set, and Draft implementation plan, Implement and Review
// refuse to run without it.
//
// Off unless both hold: the project's definitions switch (HZ-535) is on, and
// the item's snapshot has a golden_cases sub-step. Off, nothing here changes
// what an item serves, how its gates approve or how its steps run.
//
// Expected values only ever come from the approved row — never from a re-read
// of the sub-step's run, and never from the repo.

import { createHash } from 'node:crypto'
import { db } from './db.js'
import { hasNoProject } from './membership.js'
import { substepsOf } from '../../domain/js/substeps.js'
import { NO_BLOCK_ERROR, SEND_BACK_TEXT, extractGoldenCases, metricLineFor, parseSource } from '../../domain/js/goldenCases.js'
import { IMPLEMENT_STEP_INDEX, REVIEW_STEP_INDEX, kindStepIndex, requiredStepIndex } from '../../domain/js/lifecycle.js'
import { citableDocs, resolveCitation } from './quantResources.js'

export const GOLDEN_CASES_OUTPUT = 'golden_cases'
// The first gate of each item kind that has an opening sub-step.
export const FIRST_GATE_INDEXES = Object.freeze([
  requiredStepIndex('Approve & prioritize this work'),
  kindStepIndex('Approve & prioritize', 'task'),
])
// The steps that refuse to run without an approved set. v1 guards the Change
// steps only: a Task approves its set at gate 19, but guarding its Run plan
// and Execute is a follow-up item.
export const GUARDED_STEP_INDEXES = Object.freeze([requiredStepIndex('Draft implementation plan'), IMPLEMENT_STEP_INDEX, REVIEW_STEP_INDEX])
// The steps whose prompt asks for the set (farm/roles/golden_cases_addendum.md):
// Change "Define how we measure success", Task "How we'll verify", and Draft
// implementation plan. Only their /steps/run body carries golden_cases.
export const GOLDEN_PROMPT_STEP_INDEXES = Object.freeze([
  requiredStepIndex('Define how we measure success'),
  kindStepIndex("How we'll verify", 'task'),
  requiredStepIndex('Draft implementation plan'),
])
export const APPROVED_ARTIFACT_LABEL = 'Approved golden cases'
export const NOT_APPROVED_TEXT =
  'golden cases are not approved — approve the set at the first gate (“Approve & prioritize this work”), or send it back to the golden-cases sub-step'
// What an approver with no table in front of it (WhatsApp, Autopilot) is told.
export const APPROVE_IN_HORIZON_TEXT = 'golden cases need a human to approve in Horizon: open the item, check its golden cases and approve the set there'
export const CHANGED_TEXT = 'the golden cases changed since this page loaded — reload and check them again'

const selectProjectSwitch = db.prepare('SELECT definitions_enabled FROM project WHERE id = ?')
const selectProjectName = db.prepare('SELECT name FROM project WHERE id = ?')
// By sub-step id, like store.js's substepDoneRuns: the anchor is checked in JS.
const selectSubstepRuns = db.prepare(
  "SELECT id, step_index, artifact, output FROM step_run WHERE item_id = ? AND substep_id = ? AND status = 'done' ORDER BY id DESC",
)
// HZ-976: a run of any status — a failed run still means the sub-step ran.
const selectAnySubstepRun = db.prepare('SELECT 1 FROM step_run WHERE item_id = ? AND substep_id = ? LIMIT 1')
const selectApproved = db.prepare('SELECT * FROM golden_case_set WHERE item_id = ?')
const selectDocs = db.prepare("SELECT slug, repo, path, sections_json FROM knowledge_doc WHERE project_id = ? AND status = 'extracted'")
const insertApproved = db.prepare(
  'INSERT INTO golden_case_set (item_id, cases_json, hash, source_run_id, approved_by) VALUES (?, ?, ?, ?, ?)',
)
const deleteApproved = db.prepare('DELETE FROM golden_case_set WHERE item_id = ?')

export const hashOf = (cases) => createHash('sha256').update(JSON.stringify(cases), 'utf8').digest('hex')

// The item's golden_cases sub-step from its snapshot, or null.
export function goldenSubstep(item) {
  return substepsOf(item).find((s) => s.output === GOLDEN_CASES_OUTPUT) ?? null
}

// item is a work_item row or getItem() — either carries project_id and
// substeps_json.
export function goldenCasesRequired(item) {
  if (!item || hasNoProject(db, item.project_id) || !goldenSubstep(item)) return false
  return selectProjectSwitch.get(item.project_id)?.definitions_enabled === 1
}

// HZ-976: before HZ-976 no opening sub-step but design was ever entered, so
// an item could pass its golden-cases sub-step's anchor without it running —
// and can never get cases. True when the item uses golden cases, is past the
// anchor, the sub-step has no run of any status, and no set was approved.
export function goldenCasesStranded(item) {
  if (!goldenCasesRequired(item)) return false
  const sub = goldenSubstep(item)
  if (!(item.cursor > sub.anchor)) return false
  return !selectAnySubstepRun.get(item.id, sub.id) && !selectApproved.get(item.id)
}

// HZ-976: golden cases are asked for — at the first gate and by the guarded
// steps — unless the item is stranded (goldenCasesStranded).
export function goldenCasesEnforced(item) {
  return goldenCasesRequired(item) && !goldenCasesStranded(item)
}

// HZ-976: how the one event that records a waiver begins (store.js
// noteGoldenWaiver).
export const WAIVER_PREFIX = 'Golden cases waived:'

// The set the sub-step's newest done run wrote: { runId, cases, errors, hash },
// or null when it has no done run. HZ-1002: in a project with a quant resource
// registry each source that resolves is rewritten to its full slug before the
// hash, so the table, the hash the approver sees and the stored row hold one
// form. A full-slug source, and every source in a project with no registry,
// is left as written, so its hash is unchanged.
export function pendingGoldenCases(item) {
  const sub = goldenSubstep(item)
  const run = sub && selectSubstepRuns.all(item.id, sub.id).find((r) => r.step_index === sub.anchor)
  if (!run) return null
  const extracted = extractGoldenCases(run.artifact || run.output)
  const docs = extracted.cases.length ? projectDocs(item.project_id) : null
  const cases = docs ? extracted.cases.map((c) => ({ ...c, source: resolveCitation(docs, c.source).source ?? c.source })) : extracted.cases
  return { runId: run.id, cases, errors: extracted.errors, hash: cases.length ? hashOf(cases) : null }
}

export function approvedGoldenCases(itemId) {
  const row = selectApproved.get(itemId)
  if (!row) return null
  return { cases: JSON.parse(row.cases_json), hash: row.hash, approvedBy: row.approved_by, approvedAt: row.approved_at }
}

// The project's knowledge index in one query: slug -> { repo, path, sections }.
function indexedDocs(projectId) {
  const docs = new Map()
  for (const row of selectDocs.all(projectId)) {
    let sections = []
    try {
      sections = JSON.parse(row.sections_json)
    } catch {
      sections = []
    }
    docs.set(row.slug, { repo: row.repo, path: row.path, sections: Array.isArray(sections) ? sections : [] })
  }
  return docs
}

// HZ-1002: citableDocs() for the project, or null when it has no registry.
function projectDocs(projectId) {
  const indexed = [...indexedDocs(projectId)].map(([slug, doc]) => ({ slug, sections: doc.sections }))
  return citableDocs(selectProjectName.get(projectId)?.name, indexed)
}

// Every case's source against the project's knowledge index:
// [{ indexed, url, title, page }] in case order.
function resolveSources(projectId, cases) {
  const docs = indexedDocs(projectId)
  return cases.map((c) => {
    const ref = parseSource(c.source)
    const doc = ref && docs.get(ref.doc)
    const section = doc && doc.sections.find((s) => s?.id === ref.section)
    if (!section) return { indexed: false, url: null, title: null, page: null }
    const path = doc.path.split('/').map(encodeURIComponent).join('/')
    const page = Number.isInteger(section.page) ? section.page : null
    return {
      indexed: true,
      url: `https://github.com/${doc.repo}/blob/HEAD/${path}${page ? `#page=${page}` : ''}`,
      title: typeof section.title === 'string' ? section.title : ref.section,
      page,
    }
  })
}

// One error per case whose source is not indexed, in case order. HZ-972: in a
// project with a quant resource registry, a case whose citation does not
// resolve to a registry entry's indexed section is refused with
// resolveCitation()'s reason instead (HZ-1002). One project lookup per call;
// a project with no registry is unchanged.
function sourceErrors(projectId, cases, sources) {
  const docs = projectDocs(projectId)
  return cases.flatMap((c, i) => {
    const refused = docs && resolveCitation(docs, c.source).error
    if (refused) return [`case ${JSON.stringify(c.id)}: ${refused}`]
    return sources[i].indexed ? [] : [`case ${JSON.stringify(c.id)}: source ${c.source} is not in the knowledge index`]
  })
}

// HZ-1002: { citable_docs } for a golden_cases sub-step's /steps/run body —
// each registry document that is indexed, with its id, short name and
// sections — or {} for every other run and for a project with no registry
// or nothing indexed, so their bodies are unchanged.
export function citableDocsField(item, substep) {
  if (substep?.output !== GOLDEN_CASES_OUTPUT || !item) return {}
  const docs = (projectDocs(item.project_id) ?? []).filter((d) => d.sections)
  if (!docs.length) return {}
  return {
    citable_docs: docs.map((d) => ({
      id: d.id,
      short_name: d.shortName,
      sections: d.sections.filter((s) => typeof s?.id === 'string').map((s) => ({ id: s.id, title: typeof s.title === 'string' ? s.title : s.id })),
    })),
  }
}

// The approval check at a first gate, before anything is written. With an
// approved set already (a send-back that kept it brought the item back here),
// there is nothing to approve. Otherwise the pending set must be valid, every
// source indexed, and `goldenHash` the hash the approver was shown.
// { set } to store, {} for nothing to store, or { error, message }. HZ-1016:
// no done run, or one whose artifact has no block, tells the owner to send the
// sub-step back; the ids are unchanged.
export function checkGoldenApproval(item, goldenHash) {
  if (approvedGoldenCases(item.id)) return {}
  const pending = pendingGoldenCases(item)
  if (!pending || (!pending.cases.length && !pending.errors.length)) {
    return { error: 'golden_cases_missing', message: SEND_BACK_TEXT }
  }
  if (pending.errors[0] === NO_BLOCK_ERROR) return { error: 'golden_cases_invalid', message: SEND_BACK_TEXT, errors: pending.errors }
  const errors = pending.errors.length ? pending.errors : sourceErrors(item.project_id, pending.cases, resolveSources(item.project_id, pending.cases))
  if (errors.length) return { error: 'golden_cases_invalid', message: errors[0], errors }
  if (goldenHash == null) return { error: 'golden_cases_changed', message: APPROVE_IN_HORIZON_TEXT }
  if (goldenHash !== pending.hash) return { error: 'golden_cases_changed', message: CHANGED_TEXT }
  return { set: pending }
}

export function approveGoldenCases(itemId, set, actor) {
  insertApproved.run(itemId, JSON.stringify(set.cases), set.hash, set.runId, actor)
}

export function clearGoldenCases(itemId) {
  deleteApproved.run(itemId)
}

// The prior-artifact entry Draft implementation plan, Implement and Review are
// dispatched with, from the approved row only. null when the step is not
// guarded or the item has no approved set.
export function goldenCasesInput(itemId, stepIndex) {
  if (!GUARDED_STEP_INDEXES.includes(stepIndex)) return null
  const approved = approvedGoldenCases(itemId)
  if (!approved) return null
  return {
    label: APPROVED_ARTIFACT_LABEL,
    content: `${approved.cases.length} golden cases, approved by ${approved.approvedBy}. Each needs a test that meets its expected value within its tolerance; expected values come from here, never from the code under test.\n\n\`\`\`json golden-cases\n${JSON.stringify({ cases: approved.cases }, null, 2)}\n\`\`\``,
  }
}

// { goldenCases } for the item view, or {} so an item without the feature
// serves exactly the keys it did before.
export function goldenCasesFields(row) {
  if (!goldenCasesEnforced(row)) return {}
  const sub = goldenSubstep(row)
  const approved = approvedGoldenCases(row.id)
  const pending = approved ? null : pendingGoldenCases(row)
  const cases = approved ? approved.cases : (pending?.cases ?? [])
  const sources = resolveSources(row.project_id, cases)
  const errors = approved ? [] : pending ? (pending.errors.length ? pending.errors : sourceErrors(row.project_id, cases, sources)) : []
  return {
    goldenCases: {
      substepId: sub.id,
      gateIndex: FIRST_GATE_INDEXES.find((i) => i > sub.anchor) ?? null,
      hash: approved ? approved.hash : (pending?.hash ?? null),
      approved: !!approved,
      approvedBy: approved?.approvedBy ?? null,
      approvedAt: approved?.approvedAt ?? null,
      // The line farm/roles/golden_cases_addendum.md has the metric step mark.
      metricLine: metricLineFor(row.metric),
      errors,
      cases: cases.map((c, i) => ({
        ...c,
        sourceIndexed: sources[i].indexed,
        sourceUrl: sources[i].url,
        sourceTitle: sources[i].title,
        sourcePage: sources[i].page,
      })),
    },
  }
}
