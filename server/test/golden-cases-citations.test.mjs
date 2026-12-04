// HZ-1002: a golden case may cite a FinTekkers knowledge document by its
// registry id (fk-day-counts#terms), its short name (day-counts#terms) or its
// full knowledge-library slug. The first gate resolves all three to the same
// registered, indexed doc, serves and stores the full slug only, and refuses
// an unknown doc or section naming the doc and listing its sections.
//
// - Metric 1: the three forms pass through the real approve route and are
//   stored as the full slug, with the hash the approver was served.
// - Metric 2: an unknown section or doc is refused through the same route.
// - Metric 3: citableDocsField lists every registered, indexed doc of the real
//   registry, and every name it lists resolves (the round trip).
// - Metric 5: VS-186's golden cases (fixtures/hz-1002-vs186.md) pass unchanged.
// - Guardrails: an unregistered doc is refused though indexed; a project with
//   no registry keeps its text, hash and errors; an ambiguous name is refused
//   listing both candidates; a full-slug set keeps the hash main gave it.
//
// Runs against the REAL farm tree (no HORIZON_FARM_DIR override), so the
// committed quant_resources.json is what is read.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'
import { DOC_NAMES, LIBRARY_REPO, extractedSectionIds, pdfPath } from './helpers/fintekkersKnowledge.mjs'

globalThis.fetch = async () => {
  throw new Error('golden-cases-citations test: no network')
}
process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-hz1002-citations-')), 'test.db')
delete process.env.HORIZON_FARM_DIR
for (const key of ['GITHUB_WEBHOOK_SECRET', 'FARM_URL', 'GITHUB_TOKEN', 'HORIZON_REPO', 'WA_NOTIFY_ENABLED']) delete process.env[key]
process.env.MOCK_STEP_LATENCY_MS = String(60 * 60 * 1000)

const REPO_ROOT = join(import.meta.dirname, '../..')
const REGISTRY = JSON.parse(readFileSync(join(REPO_ROOT, 'farm/projects/fintekkers/quant_resources.json'), 'utf8'))
const VS186 = readFileSync(new URL('./fixtures/hz-1002-vs186.md', import.meta.url), 'utf8')

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const golden = await import('../src/goldenCases.js')
const quant = await import('../src/quantResources.js')
const { knowledgeSlug } = await import('../src/knowledgeDocs.js')
const { requiredStepIndex, stepKeyAt } = await import('../../domain/js/lifecycle.js')

store.purgeDemoItems()
const app = buildApp({ logger: false })
const { cookie, pin } = loginFixtureUser(auth, config)
await app.ready()

const GATE = requiredStepIndex('Approve & prioritize this work')
const SNAPSHOT = JSON.stringify([
  { id: 'quant-golden-cases', label: 'Quant golden cases', kind: 'opening', anchor: 1, persona: 'quant', output: 'golden_cases', applies: { repos: [], labels: ['quant'] } },
])
const SUBSTEP = { id: 'quant-golden-cases', label: 'Quant golden cases', output: 'golden_cases', persona: 'quant' }
const projectOf = (name) =>
  db.prepare('SELECT id FROM project WHERE name = ?').get(name)?.id ??
  Number(db.prepare('INSERT INTO project (name, enabled, definitions_enabled) VALUES (?, 1, 1)').run(name).lastInsertRowid)
const fintekkers = projectOf('FinTekkers')
const horizon = projectOf('Horizon')
db.prepare('UPDATE project SET definitions_enabled = 1 WHERE id IN (?, ?)').run(fintekkers, horizon)

const insertDoc = db.prepare(
  "INSERT INTO knowledge_doc (project_id, slug, repo, path, source_sha, status, sections_json, extracted_at) VALUES (?, ?, ?, ?, 'abc', 'extracted', ?, datetime('now'))",
)
const indexDoc = (projectId, repo, path, sectionIds) =>
  insertDoc.run(projectId, knowledgeSlug(repo, path), repo, path, JSON.stringify(sectionIds.map((id, i) => ({ id, title: `${i + 1} ${id}`, page: i + 1 }))))

// The four FinTekkers documents with the sections the real extract job
// indexes, plus two registered papers — one with a dot in its file stem. The
// other papers (paper-ore-2026-methods among them) are registered but not
// indexed.
const SECTIONS = extractedSectionIds()
for (const name of DOC_NAMES) indexDoc(fintekkers, LIBRARY_REPO, pdfPath(name), SECTIONS[name])
const PAPERS = { 'paper-nelson-1987-parsimonious-yield-curves': ['introduction', 'the-model'], 'paper-isda-2026-simm-v2-9-methodology': ['general-provisions', 'delta-margin'] }
const byId = Object.fromEntries(REGISTRY.resources.map((r) => [r.id, r]))
for (const [id, sections] of Object.entries(PAPERS)) indexDoc(fintekkers, byId[id].library.repo, byId[id].library.path, sections)
// Indexed in FinTekkers but in no registry: only the registry can refuse it.
indexDoc(fintekkers, 'FinTekkers/docs', 'notes/stray.pdf', ['terms'])
// Horizon has no registry: its own doc, cited by its slug as before.
insertDoc.run(horizon, 'bond-math', 'FinTekkers/docs', 'specs/bond math.pdf', JSON.stringify([{ id: 'accrual', title: '2.1 Accrual', page: 4 }]))

const DAY = knowledgeSlug(LIBRARY_REPO, pdfPath('day-counts'))
const SETTLEMENT = knowledgeSlug(LIBRARY_REPO, pdfPath('settlement'))
const INDEXED_ROWS = db
  .prepare("SELECT slug, sections_json FROM knowledge_doc WHERE project_id = ? AND status = 'extracted'")
  .all(fintekkers)
  .map((r) => ({ slug: r.slug, sections: JSON.parse(r.sections_json) }))

const kase = (id, source) => ({ id, inputs: { days: 91 }, measure: 'day_count', expected: 91, tolerance: { abs: 0 }, source })
function seed(id, projectId, artifactOrCases) {
  const artifact = typeof artifactOrCases === 'string' ? artifactOrCases : '```json golden-cases\n' + JSON.stringify({ cases: artifactOrCases }) + '\n```'
  db.prepare("INSERT INTO work_item (id, title, priority, cursor, kind, project_id, substeps_json, metric) VALUES (?, ?, 'High', ?, 'change', ?, ?, '1. Values match.')").run(id, `Item ${id}`, GATE, projectId, SNAPSHOT)
  db.prepare("INSERT INTO step_run (item_id, step_index, substep_id, attempt, agent, status, artifact) VALUES (?, 1, 'quant-golden-cases', 1, 'QA', 'done', ?)").run(id, artifact)
}
const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
const view = async (id) => (await app.inject({ method: 'GET', url: '/api/items?v=2', headers: { cookie } })).json().items.find((it) => it.id === id)
const approve = (id, goldenHash) =>
  app.inject({ method: 'POST', url: `/api/items/${id}/move`, headers: { cookie, 'x-human-key': pin }, payload: { action: 'approve', from: stepKeyAt(GATE), goldenHash } })
const setRow = (id) => db.prepare('SELECT * FROM golden_case_set WHERE item_id = ?').get(id)

// ---- metric 1: three forms, one stored form ----

test('the resolver maps the registry id, the short name and the full slug to the same full slug', () => {
  const docs = quant.citableDocs('FinTekkers', INDEXED_ROWS)
  for (const source of ['fk-day-counts#terms', 'day-counts#terms', `${DAY}#terms`]) assert.deepEqual(quant.resolveCitation(docs, source), { source: `${DAY}#terms` }, source)
})

test('route journey: all three forms are served as the full slug, approved with the served hash and stored as the full slug', async () => {
  seed('VS-1', fintekkers, [kase('by-id', 'fk-day-counts#terms'), kase('by-name', 'day-counts#terms'), kase('by-slug', `${DAY}#terms`)])
  const { goldenCases } = await view('VS-1')
  assert.deepEqual(goldenCases.errors, [])
  assert.deepEqual(
    goldenCases.cases.map((c) => [c.source, c.sourceIndexed, c.sourceTitle]),
    Array(3).fill([`${DAY}#terms`, true, '1 terms']),
  )
  const res = await approve('VS-1', goldenCases.hash)
  assert.equal(res.statusCode, 200, res.body)
  const stored = setRow('VS-1')
  assert.equal(stored.hash, goldenCases.hash)
  assert.deepEqual(
    JSON.parse(stored.cases_json).map((c) => c.source),
    Array(3).fill(`${DAY}#terms`),
  )
  assert.equal(golden.hashOf(JSON.parse(stored.cases_json)), stored.hash)
  const after = (await view('VS-1')).goldenCases
  assert.equal(after.approved, true)
  assert.deepEqual(
    after.cases.map((c) => c.source),
    Array(3).fill(`${DAY}#terms`),
  )
})

// ---- metric 2: refusals that say what to cite ----

test('day-counts#nope and nodoc#terms are refused at the gate, each with its own message, and no row is written', async () => {
  const sectionsLine = SECTIONS['day-counts'].join(', ')
  seed('VS-2', fintekkers, [kase('ok', 'day-counts#terms'), kase('bad-section', 'day-counts#nope'), kase('bad-doc', 'nodoc#terms')])
  const { goldenCases } = await view('VS-2')
  assert.deepEqual(goldenCases.errors, [
    `case "bad-section": source day-counts#nope: fk-day-counts (day-counts) has no section "nope"; its sections: ${sectionsLine}`,
    'case "bad-doc": source nodoc#terms is not in quant_resources.json',
  ])
  assert.equal(SECTIONS['day-counts'].length, 8)
  for (const id of SECTIONS['day-counts']) assert.match(goldenCases.errors[0], new RegExp(`\\b${id}\\b`))
  const res = await approve('VS-2', goldenCases.hash)
  assert.equal(res.statusCode, 409, res.body)
  assert.equal(res.json().error, 'golden_cases_invalid')
  assert.deepEqual(res.json().errors, goldenCases.errors)
  assert.equal(setRow('VS-2'), undefined)
  assert.equal(row('VS-2').cursor, GATE)
})

test('a registered doc that is not indexed gets one error, not two', async () => {
  seed('VS-3', fintekkers, [kase('unindexed', 'ore-2026-methods#scope')])
  const { goldenCases } = await view('VS-3')
  assert.deepEqual(goldenCases.errors, ['case "unindexed": source ore-2026-methods#scope: paper-ore-2026-methods is in quant_resources.json but not in the knowledge index'])
})

// ---- metric 3: the documents the prompt lists ----

const expectedDocs = () =>
  REGISTRY.resources
    .filter((r) => r.library && INDEXED_ROWS.some((d) => d.slug === knowledgeSlug(r.library.repo, r.library.path)))
    .map((r) => r.id)

test('citableDocsField lists every registered, indexed doc of the real registry with its id, short name and sections', () => {
  seed('VS-4', fintekkers, [kase('ok', 'day-counts#terms')])
  const { citable_docs: docs } = golden.citableDocsField(row('VS-4'), SUBSTEP)
  assert.deepEqual(
    docs.map((d) => d.id),
    expectedDocs(),
  )
  assert.equal(docs.length, 6)
  const day = docs.find((d) => d.id === 'fk-day-counts')
  assert.equal(day.short_name, 'day-counts')
  assert.deepEqual(
    day.sections.map((s) => s.id),
    SECTIONS['day-counts'],
  )
  assert.deepEqual(day.sections[0], { id: 'terms', title: '1 terms' })
  assert.equal(docs.find((d) => d.id === 'paper-isda-2026-simm-v2-9-methodology').short_name, 'isda-2026-simm-v2-9-methodology')
  assert.ok(!docs.some((d) => d.id === 'paper-ore-2026-methods'), 'a registered doc that is not indexed is not listed')
  assert.deepEqual(golden.citableDocsField(row('VS-4'), { id: 'audit', output: 'findings' }), {})
  assert.deepEqual(golden.citableDocsField(row('VS-4'), null), {})
})

test('round trip: every id and short name the prompt lists, with each of its sections, passes the gate resolver', () => {
  seed('VS-5', fintekkers, [kase('ok', 'day-counts#terms')])
  const docs = quant.citableDocs('FinTekkers', INDEXED_ROWS)
  for (const entry of golden.citableDocsField(row('VS-5'), SUBSTEP).citable_docs) {
    for (const section of entry.sections) {
      const byIdForm = quant.resolveCitation(docs, `${entry.id}#${section.id}`)
      const byName = quant.resolveCitation(docs, `${entry.short_name}#${section.id}`)
      assert.ok(byIdForm.source, `${entry.id}#${section.id}: ${byIdForm.error}`)
      assert.equal(byName.source, byIdForm.source, `${entry.short_name}#${section.id}: ${byName.error}`)
    }
  }
})

// ---- metric 5: VS-186's cases, resubmitted unchanged ----

test('VS-186’s golden cases, citing day-counts#… and settlement#…, pass the gate and are stored as full slugs', () => {
  seed('VS-186', fintekkers, VS186)
  const pending = golden.pendingGoldenCases(row('VS-186'))
  assert.deepEqual(pending.errors, [])
  assert.equal(pending.cases.length, 11)
  const checked = golden.checkGoldenApproval(row('VS-186'), pending.hash)
  assert.ok(checked.set, JSON.stringify(checked))
  const byCase = Object.fromEntries(checked.set.cases.map((c) => [c.id, c.source]))
  assert.equal(byCase['tbill-ratable-26wk-day91'], `${DAY}#terms`)
  assert.equal(byCase['tbill-ratable-leap-day-dated'], `${DAY}#edge-cases`)
  assert.equal(byCase['tbill-settlement-lag-t1'], `${SETTLEMENT}#settlement-examples`)
})

// ---- guardrails ----

test('guardrail 1: a short name of an indexed doc that is not registered is refused', async () => {
  seed('VS-6', fintekkers, [kase('stray', 'stray#terms')])
  const { goldenCases } = await view('VS-6')
  assert.deepEqual(goldenCases.errors, ['case "stray": source stray#terms is not in quant_resources.json'])
  assert.equal(goldenCases.cases[0].source, 'stray#terms', 'an unresolved source keeps the agent’s text')
})

test('guardrail 2: a project with no registry keeps its text, its hash and the index error, and gets no citable_docs', async () => {
  const accrual = { id: 'accrual', inputs: { days: 30 }, measure: 'accrued', expected: 4166.67, tolerance: { abs: 0.01 }, source: 'bond-math#accrual' }
  seed('HO-1', horizon, [accrual])
  const pending = golden.pendingGoldenCases(row('HO-1'))
  assert.deepEqual(pending.cases, [accrual])
  // The hash main gives this set: a literal, not recomputed here.
  assert.equal(pending.hash, 'fabec41fe8eb6351f9568b85672e6bc5768235cf4d730604144a8674c2272aa5')
  assert.deepEqual(golden.citableDocsField(row('HO-1'), SUBSTEP), {})
  seed('HO-2', horizon, [{ ...accrual, source: 'bond-math#missing' }])
  assert.deepEqual((await view('HO-2')).goldenCases.errors, ['case "accrual": source bond-math#missing is not in the knowledge index'])
})

test('guardrail 3: a name that matches two docs — a shared stem, or one doc’s id and another’s short name — is refused listing both', () => {
  const resource = (id, path) => ({
    id,
    name: id,
    kind: 'knowledge_doc',
    location: `${id}.md`,
    licence: 'own',
    use: 'read_and_copy',
    status: 'available',
    authoritative_for: ['x'],
    library: { repo: 'FinTekkers/docs', path },
  })
  const registry = {
    version: 1,
    store: { repo: 'FinTekkers/quant-library', path: '/opt/quant-resources', sha: 'a'.repeat(40) },
    readers: ['quant'],
    resources: [resource('doc-one', 'one/a.pdf'), resource('doc-two', 'two/a.pdf'), resource('zeta', 'z/zeta-notes.pdf'), resource('doc-four', 'four/zeta.pdf')],
  }
  const read = quant.deps.readFile
  try {
    quant.deps.readFile = () => JSON.stringify(registry)
    const indexed = registry.resources.map((r) => ({ slug: knowledgeSlug(r.library.repo, r.library.path), sections: [{ id: 's', title: 'S' }] }))
    const docs = quant.citableDocs('FinTekkers', indexed)
    assert.deepEqual(quant.resolveCitation(docs, 'a#s'), { error: 'source a#s is ambiguous: it matches doc-one (a), doc-two (a); cite it by its full slug' })
    assert.deepEqual(quant.resolveCitation(docs, 'zeta#s'), { error: 'source zeta#s is ambiguous: it matches zeta (zeta-notes), doc-four (zeta); cite it by its full slug' })
    assert.deepEqual(quant.resolveCitation(docs, 'doc-one#s'), { source: `${indexed[0].slug}#s` })
  } finally {
    quant.deps.readFile = read
  }
})

test('guardrail 4: a full-slug FinTekkers set is unchanged and keeps the hash main gives it', async () => {
  seed('VS-7', fintekkers, [kase('full-slug', `${DAY}#terms`)])
  const pending = golden.pendingGoldenCases(row('VS-7'))
  assert.deepEqual(pending.cases, [kase('full-slug', `${DAY}#terms`)])
  assert.equal(pending.hash, 'e35d719b62ab652c28596cfca778afe8aee235cc23fe9fc4209e7e999d07578e')
  const { goldenCases } = await view('VS-7')
  assert.equal(goldenCases.hash, pending.hash)
  assert.deepEqual(goldenCases.errors, [])
})
