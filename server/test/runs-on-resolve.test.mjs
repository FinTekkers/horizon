// HZ-1035: what each eligible step runs on resolves as the item's own choice
// → the project's step override → the project default → the farm default.
// The item's `runsOn` (itemViewById) must equal both the value written out
// here and what a real dispatch sends the farm. Admin's farm-default label is
// the real farm default, and today's per-step rows resolve unchanged.
//
// Its own file because config.js reads the environment at import time.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-runs-on-resolve-')), 'test.db')
process.env.FARM_URL = 'http://farm.test'
process.env.FARM_RUN_STATE_POLL_MS = String(60 * 60 * 1000)
delete process.env.GITHUB_WEBHOOK_SECRET

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const orchestrator = await import('../src/orchestrator.js')
const appModule = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { chainHead } = await import('../src/usageLimits.js')
const { STEPS, ITEM_KINDS } = await import('../../domain/js/lifecycle.js')
const { PROVIDERS, choiceValues, modelLabel } = await import('../../domain/js/providers.js')

store.purgeDemoItems()

const dispatches = []
globalThis.fetch = async (url, opts = {}) => {
  const reply = (status, data) => ({ ok: status < 300, status, json: async () => data })
  if (String(url).startsWith('http://farm.test')) {
    dispatches.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null })
    if (String(url).includes('/runs/status')) return reply(200, { states: {} })
    if (String(url).endsWith('/farm/status')) return reply(200, { status: 'running' })
    return reply(200, {})
  }
  return reply(200, [])
}
orchestrator.init({ info: () => {}, warn: () => {} })

const app = appModule.buildApp({ logger: false })
const alice = loginFixtureUser(auth, config)
await app.ready()
after(() => app.close())

// Eligibility comes from the domain table, never a list kept here.
const ELIGIBLE = STEPS.flatMap((step, index) => (step.kind === 'agent' && step.providerOverrideEligible ? [index] : []))
const kindOf = (index) => STEPS[index].itemKind ?? 'change'
const MUSE_MODEL = choiceValues().find((value) => value.startsWith('muse:'))
const CLAUDE_MODEL = choiceValues().find((value) => value.startsWith('claude:'))
const providerLabel = (name) => PROVIDERS.find((p) => p.name === name).label

// One item of each kind per project, parked on its kind's first eligible step.
const insertItem = db.prepare(
  "INSERT INTO work_item (id, title, priority, cursor, kind, repo, project_id, provider_choices_json) VALUES (?, 'Runs on', 'Medium', ?, ?, ?, ?, ?)",
)
function projectWithItems(name, { runsOnDefault = null, overrides = null, itemChoices = null } = {}) {
  const { id } = store.createProject(name)
  store.setProjectEnabled(id, true)
  const repo = `org/${name.toLowerCase().replace(/\W+/g, '-')}`
  store.addRepoToProject(id, repo)
  db.prepare('UPDATE project SET runs_on_default = ?, provider_defaults_json = ? WHERE id = ?').run(
    runsOnDefault,
    overrides ? JSON.stringify(overrides) : null,
    id,
  )
  const items = {}
  for (const kind of ITEM_KINDS) {
    const first = ELIGIBLE.find((index) => kindOf(index) === kind)
    if (first === undefined) continue
    items[kind] = `${name.replace(/\W+/g, '').toUpperCase()}-${kind}`
    insertItem.run(items[kind], first, kind, repo, id, itemChoices ? JSON.stringify(itemChoices) : null)
  }
  return { id, items }
}

// The map the farm is sent for the item: one real dispatch of its current step.
async function dispatchedChoices(itemId) {
  const sentFor = () => dispatches.filter((d) => d.url.endsWith('/steps/run') && d.body?.item?.id === itemId)
  orchestrator.kick(itemId)
  for (let i = 0; i < 200 && sentFor().length === 0; i++) await sleep(10)
  assert.equal(sentFor().length, 1, `one dispatch for ${itemId}`)
  orchestrator.cancel(itemId)
  return sentFor()[0].body.item.providerChoices
}

// The expected value, written out: a stored value names its provider and,
// when composite, its model; a bare one or nothing takes chainHead's model.
function expected(value, source, index) {
  const farm = chainHead(null, STEPS[index])
  if (value === null) return { value: 'default', provider: farm.provider, model: farm.model, source }
  const [provider, model] = value.split(':')
  return { value, provider, model: model ?? chainHead(provider, STEPS[index]).model, source }
}

async function assertResolves(project, want) {
  for (const [kind, itemId] of Object.entries(project.items)) {
    const runsOn = store.itemViewById(itemId).runsOn
    const steps = ELIGIBLE.filter((index) => kindOf(index) === kind)
    assert.deepEqual(Object.keys(runsOn).map(Number), steps, `${kind}: one entry per eligible step of the kind, and no other`)
    const sent = await dispatchedChoices(itemId)
    for (const index of steps) {
      const { value, source } = want(index)
      const { label, ...got } = runsOn[index]
      assert.deepEqual(got, expected(value, source, index), `${kind} step ${index}`)
      assert.equal(label, `${providerLabel(got.provider)} · ${modelLabel(got.provider, got.model)}`)
      // What dispatch picks from the map it really sends.
      const head = chainHead(sent[index] ?? null, STEPS[index])
      assert.deepEqual({ provider: head.provider, model: head.model }, { provider: got.provider, model: got.model }, `dispatch ${kind} step ${index}`)
    }
  }
}

test('sanity: every kind has eligible steps, deploy and the gates have none', () => {
  assert.ok(MUSE_MODEL && CLAUDE_MODEL)
  for (const kind of ITEM_KINDS) assert.ok(ELIGIBLE.some((index) => kindOf(index) === kind), kind)
  for (const index of ELIGIBLE) assert.equal(STEPS[index].kind, 'agent')
})

// ---- metric 4: step override → project default → farm default ----

test('neither set: every eligible step runs on the farm default', async () => {
  const project = projectWithItems('Neither')
  await assertResolves(project, () => ({ value: null, source: 'farm' }))
})

test('project default only: every eligible step runs on it', async () => {
  const project = projectWithItems('Default only', { runsOnDefault: MUSE_MODEL })
  await assertResolves(project, () => ({ value: MUSE_MODEL, source: 'project' }))
})

test('step overrides set: an overridden step runs on its override, every other on the project default', async () => {
  // Every other eligible step overridden, of every kind.
  const overrides = Object.fromEntries(ELIGIBLE.filter((_, n) => n % 2 === 0).map((index) => [index, CLAUDE_MODEL]))
  const project = projectWithItems('Overrides', { runsOnDefault: 'muse', overrides })
  await assertResolves(project, (index) =>
    Object.hasOwn(overrides, index) ? { value: CLAUDE_MODEL, source: 'step' } : { value: 'muse', source: 'project' },
  )
})

test("an item's own choice wins over all three", async () => {
  const step = ELIGIBLE.find((index) => kindOf(index) === 'change')
  const project = projectWithItems('Item wins', {
    runsOnDefault: 'claude',
    overrides: { [step]: CLAUDE_MODEL },
    itemChoices: { [step]: MUSE_MODEL },
  })
  const runsOn = store.itemViewById(project.items.change).runsOn
  assert.equal(runsOn[step].source, 'item')
  assert.equal(runsOn[step].value, MUSE_MODEL)
  const sent = await dispatchedChoices(project.items.change)
  assert.equal(sent[step], MUSE_MODEL)
})

test('runsOn is on the single-item view only, never the board snapshot', async () => {
  const project = projectWithItems('Snapshot', { runsOnDefault: 'muse' })
  const board = (await app.inject({ method: 'GET', url: '/api/items?v=2', headers: { cookie: alice.cookie } })).json()
  const onBoard = board.items.find((item) => item.id === project.items.change)
  assert.ok(onBoard, 'the item is on the board')
  assert.equal(Object.hasOwn(onBoard, 'runsOn'), false)
  assert.equal(onBoard.projectRunsOnDefault, 'muse')
  assert.ok(store.itemViewById(project.items.change).runsOn)
})

// ---- metric 3: the farm-default label is the real farm default ----

test('runsOnFarmDefault names the default provider and the model chainHead picks for every eligible step', async () => {
  const heads = ELIGIBLE.map((index) => chainHead(null, STEPS[index]))
  const models = [...new Set(heads.map((head) => head.model))]
  const provider = heads[0].provider
  const want =
    models.length === 1
      ? { value: `${provider}:${models[0]}`, label: `${providerLabel(provider)} · ${modelLabel(provider, models[0])}` }
      : { value: provider, label: `${providerLabel(provider)} · per-step model` }
  const res = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: alice.cookie } })
  for (const project of res.json().projects) {
    assert.equal(project.runsOnFarmDefault.value, want.value, project.name)
    assert.equal(project.runsOnFarmDefault.label, want.label, project.name)
  }
  // The board's projects stay as they were: no farm-default field.
  assert.equal(Object.hasOwn(store.listProjects()[0], 'runsOnFarmDefault'), false)
})

test('when eligible steps run different models, the label says per-step model', () => {
  const [provider] = PROVIDERS.map((p) => p.name)
  const ids = PROVIDERS[0].models.map((m) => m.id)
  const mixed = store.farmDefaultRunsOn([
    { provider, model: ids[0] },
    { provider, model: ids[1] },
  ])
  assert.deepEqual(mixed, {
    value: provider,
    label: `${providerLabel(provider)} · per-step model`,
    providerLabel: providerLabel(provider),
    modelLabel: 'per-step model',
  })
})

// ---- metric 5: today's per-step rows, no project default, resolve unchanged ----

test('today’s rows with a NULL default: the two-argument merge deep-equals the three-argument one', () => {
  const overrides = { [ELIGIBLE[0]]: 'muse', [ELIGIBLE[3]]: CLAUDE_MODEL }
  const { id } = projectWithItems('Today', { overrides })
  const row = db.prepare('SELECT * FROM project WHERE id = ?').get(id)
  assert.equal(row.runs_on_default, null)
  const projectDefaults = store.providerDefaultsFromRow(row)
  for (const itemChoices of [{}, { [ELIGIBLE[1]]: 'claude' }, { [ELIGIBLE[0]]: CLAUDE_MODEL }]) {
    const today = store.resolveStepProviders(itemChoices, projectDefaults)
    assert.deepEqual(store.resolveStepProviders(itemChoices, projectDefaults, null), today)
    assert.deepEqual(store.resolveStepProviders(itemChoices, projectDefaults, store.runsOnDefaultFromRow(row)), today)
  }
  assert.deepEqual(store.listProjects().find((p) => p.id === id).providerDefaults, overrides)
})
