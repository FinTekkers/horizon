// HZ-1045 metric 1: filing as UI work. `uiFromLabels` reads the `ui` label;
// createIssue with `ui` makes the label first and files the issue with it in
// the same create call; without `ui` the labels sent are what they were. A
// label GitHub will not make (anything but 2xx or 422) files no issue, so
// POST /api/items answers 502 with no issue, no row and no event. Filed with
// it, the new row has ui = 1 and ui_source = 'intake', and one event says so.
//
// GitHub is a stubbed global fetch.

import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-ui-label-')), 'test.db')
for (const key of ['FARM_URL', 'GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'HORIZON_REPO']) delete process.env[key]

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const config = await import('../src/config.js')
const auth = await import('../src/auth.js')
const github = await import('../src/github.js')
const { buildApp } = await import('../src/app.js')
const { UI_LABEL, uiFromLabels } = await import('../src/uiLabel.js')
const { priorityLabelName } = await import('../src/priorityLabels.js')
const PRIORITY = priorityLabelName('Medium')

const REPO = 'Acme/ui-label'
store.purgeDemoItems()
const project = store.createProject('UI label')
assert.ok(project.ok)
assert.ok(store.addRepoToProject(project.id, REPO).ok)
db.prepare('UPDATE project SET enabled = 1 WHERE id = ?').run(project.id)

const app = buildApp({ logger: false })
const owner = loginFixtureUser(auth, config, { email: 'owner@example.com', name: 'Owner Example' })
await app.ready()
after(() => app.close())

let calls = []
let uiLabelStatus = 201
let nextNumber = 40
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET'
  const path = String(url).replace('https://api.github.com', '')
  const body = opts.body ? JSON.parse(opts.body) : null
  calls.push({ method, path, body })
  const reply = (status, json = {}) => ({ ok: status < 300, status, json: async () => json, text: async () => JSON.stringify(json) })
  if (method === 'POST' && path === `/repos/${REPO}/labels`) return reply(body.name === UI_LABEL ? uiLabelStatus : 201)
  if (method === 'POST' && path === `/repos/${REPO}/issues`) {
    const number = nextNumber++
    return reply(201, { number, title: body.title, body: body.body, state: 'open', html_url: `https://github.com/${REPO}/issues/${number}`, labels: body.labels.map((name) => ({ name })) })
  }
  return reply(200, {})
}
after(() => {
  globalThis.fetch = realFetch
})

beforeEach(() => {
  calls = []
  uiLabelStatus = 201
})

const issuePosts = () => calls.filter((c) => c.method === 'POST' && c.path === `/repos/${REPO}/issues`)
const uiLabelPosts = () => calls.filter((c) => c.method === 'POST' && c.path === `/repos/${REPO}/labels` && c.body.name === UI_LABEL)
const FIELDS = { title: 'Add a filter row', outcome: 'An owner can filter the board.', metric: 'The filter works.', guardrails: '', priority: 'Medium' }
const counts = () => ({
  items: db.prepare('SELECT COUNT(*) AS n FROM work_item').get().n,
  events: db.prepare('SELECT COUNT(*) AS n FROM event').get().n,
})

test('uiFromLabels: the ui label, as an object or a name, in any case; nothing else', () => {
  assert.equal(uiFromLabels([{ name: 'ui' }]), true)
  assert.equal(uiFromLabels([{ name: 'Medium' }, { name: 'UI' }]), true)
  assert.equal(uiFromLabels(['ui']), true)
  assert.equal(uiFromLabels([{ name: 'ui-review' }, { name: 'gui' }, 'autopilot-off']), false)
  assert.equal(uiFromLabels([]), false)
  assert.equal(uiFromLabels(undefined), false)
})

test('createIssue with ui makes the label first, then sends it in the one create call', async () => {
  await github.createIssue(REPO, { ...FIELDS, ui: true })
  assert.equal(issuePosts().length, 1)
  const made = calls.findIndex((c) => c.method === 'POST' && c.path === `/repos/${REPO}/labels` && c.body.name === UI_LABEL)
  assert.ok(made >= 0 && made < calls.indexOf(issuePosts()[0]), 'the label is made before the issue')
  assert.deepEqual(uiLabelPosts()[0].body, { name: 'ui', color: 'C5DEF5', description: 'Changes something a person sees or clicks' })
  assert.deepEqual(issuePosts()[0].body.labels, [PRIORITY, 'ui'])
})

test('createIssue without ui sends exactly the labels it did before, and makes no ui label', async () => {
  await github.createIssue(REPO, FIELDS)
  await github.createIssue(REPO, { ...FIELDS, ui: false })
  assert.deepEqual(issuePosts().map((c) => c.body.labels), [[PRIORITY], [PRIORITY]])
  assert.deepEqual(uiLabelPosts(), [])
})

test('createIssue: a 422 (the label exists) files the issue; any other refusal throws before it', async () => {
  uiLabelStatus = 422
  await github.createIssue(REPO, { ...FIELDS, ui: true })
  assert.equal(issuePosts().length, 1)
  for (const status of [403, 500]) {
    calls = []
    uiLabelStatus = status
    await assert.rejects(github.createIssue(REPO, { ...FIELDS, ui: true }), new RegExp(`"ui" label .*\\(${status}\\)`))
    assert.equal(issuePosts().length, 0, `${status}: no issue`)
  }
})

const create = (payload) => app.inject({ method: 'POST', url: '/api/items', headers: { cookie: owner.cookie }, payload })

test('POST /api/items with ui: true files the issue with the label; the row is ui = 1 from intake, with one event', async () => {
  const res = await create({ ...FIELDS, ui: true })
  assert.equal(res.statusCode, 200, res.body)
  const { id } = res.json()
  assert.equal(issuePosts().length, 1)
  assert.deepEqual(issuePosts()[0].body.labels, [PRIORITY, 'ui'])
  const row = db.prepare('SELECT ui, ui_source, ui_reason, ui_label_seen FROM work_item WHERE id = ?').get(id)
  assert.deepEqual(row, { ui: 1, ui_source: 'intake', ui_reason: null, ui_label_seen: 1 })
  const texts = db.prepare('SELECT text FROM event WHERE item_id = ?').all(id).map((e) => e.text)
  assert.deepEqual(texts, [`opened issue #${res.json().issue} as UI work (label ui)`])
  assert.equal(store.itemViewById(id).ui, true)
  assert.equal(store.itemViewById(id).uiSource, 'intake')
})

test('POST /api/items without ui sends the same labels as before and stores ui = 0', async () => {
  const res = await create(FIELDS)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(issuePosts()[0].body.labels, [PRIORITY])
  assert.deepEqual(uiLabelPosts(), [])
  const row = db.prepare('SELECT ui, ui_source FROM work_item WHERE id = ?').get(res.json().id)
  assert.deepEqual(row, { ui: 0, ui_source: null })
})

test('POST /api/items: a ui label GitHub will not make answers 502 with no issue, no row and no event', async () => {
  for (const status of [403, 500]) {
    calls = []
    uiLabelStatus = status
    const before = counts()
    const res = await create({ ...FIELDS, ui: true })
    assert.equal(res.statusCode, 502, res.body)
    assert.match(res.json().error, /ui/)
    assert.equal(issuePosts().length, 0)
    assert.deepEqual(counts(), before)
  }
})

test('demo mode: a local item stores the box as ticked', () => {
  const id = store.createLocalItem({ title: 'Local', outcome: 'An outcome here.', metric: 'm', priority: 'Medium', ui: true })
  assert.deepEqual(db.prepare('SELECT ui, ui_source FROM work_item WHERE id = ?').get(id), { ui: 1, ui_source: 'intake' })
})
