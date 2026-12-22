// Owner, 9 Dec: the Parvati Real Estate project's own sub-step file,
// farm/projects/parvati-real-estate/steps.json, gives new
// ParvatiRealEstate/parvati-site items the "Design the screens" sub-step at
// anchor 1, as Horizon and FinTekkers ui-service items have it. An item made
// before the file keeps its snapshot.
//
// Runs against the REAL farm tree (no HORIZON_FARM_DIR override), like
// substeps-fintekkers.test.mjs, so the committed file is what is loaded. The
// DB is a temp file and fetch is a stub farm.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-parvati-substeps-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
process.env.FARM_RECOVERY_POLL_MS = String(60 * 60 * 1000)
delete process.env.HORIZON_FARM_DIR
for (const key of ['FARM_STEP_INDEXES', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'HORIZON_REPO']) delete process.env[key]

// /farm/status says running, so orchestrator.init's farm start settles at once
// instead of polling every 3 s until FARM_START_TIMEOUT_MS (5 min) runs out.
globalThis.fetch = async (url) => {
  const data = new URL(String(url)).pathname === '/farm/status' ? { status: 'running' } : { ok: true }
  return { ok: true, status: 200, json: async () => data }
}

const REPO = 'ParvatiRealEstate/parvati-site'

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const substeps = await import('../src/substeps.js')
const orchestrator = await import('../src/orchestrator.js')

store.purgeDemoItems()
orchestrator.init({ info: () => {}, warn: () => {}, error: () => {} })

const parvati = store.createProject('Parvati Real Estate')
db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(parvati.id, REPO, 'PS')

const snapshotIds = (id) => {
  const json = db.prepare('SELECT substeps_json FROM work_item WHERE id = ?').get(id).substeps_json
  return json === null ? null : JSON.parse(json).map((s) => s.id)
}
const sync = (number, title, body) => store.upsertFromGithub({ state: 'open', number, title, body, labels: [] }, REPO)

test('the committed file loads one opening "Design the screens" sub-step at anchor 1 for parvati-site', () => {
  const { substeps: loaded, errors } = substeps.loadSubsteps('Parvati Real Estate')
  assert.deepEqual(errors, [])
  assert.deepEqual(loaded, [
    {
      id: 'design-screens',
      label: 'Design the screens',
      kind: 'opening',
      anchor: 1,
      persona: null,
      output: 'design',
      applies: { labels: [], repos: [REPO], paths: [] },
    },
  ])
})

test('a new parvati-site item takes the design sub-step in its snapshot', () => {
  sync(101, 'Add a News page', 'A News link next to Neighbourhoods and four articles.')
  assert.deepEqual(snapshotIds('PS-101'), ['design-screens'])
})
