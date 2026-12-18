// HZ-1046 metric 5, on the page: Farm health's Agent models section, drawn by
// the whole FarmHealthPage from the mock API's reading with its models block
// replaced per case.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, within, screen } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'

afterEach(cleanup)

const MUSE_OFF = 'Muse is off: FARM_MUSE_BIN does not resolve to a runnable binary'
const model = (id, label, extra = {}) => ({ id, label, selectable: true, default: false, limitedUntil: null, lastRanAt: null, ...extra })
const provider = (name, label, farm, server, models) => ({ name, label, farm, server, models })
const ON = { state: 'on', reason: null }
const rung = (provider, model, label, state, extra = {}) => ({ provider, model, label, state, reason: null, until: null, usedNow: false, ...extra })

const MODELS = {
  status: 'ok',
  chainSkip: { server: true, farm: true },
  providers: [
    provider('claude', 'Claude', ON, ON, [
      model('claude-opus-5-5', 'Opus 5.5', { default: true, lastRanAt: '2026-12-16T10:31:00Z' }),
      model('claude-sonnet-5-5', 'Sonnet 5.5', { limitedUntil: '2026-12-16T14:00:00Z' }),
      model('claude-sonnet-5', 'Sonnet 5 (concierge)', { selectable: false }),
    ]),
    provider('muse', 'Muse', { state: 'off', reason: MUSE_OFF }, { state: 'off', reason: 'listed in HORIZON_PROVIDERS_OFF' }, [model('muse-spark-1.3', 'Spark 1.3')]),
  ],
  dispatchChain: [
    rung('muse', 'muse-spark-1.3', 'Muse · Spark 1.3', 'skipped', { reason: 'listed in HORIZON_PROVIDERS_OFF' }),
    rung('claude', 'claude-opus-5-5', 'Claude · Opus 5.5', 'ready', { usedNow: true }),
    rung('claude', 'claude-sonnet-5-5', 'Claude · Sonnet 5.5', 'limited', { until: '2026-12-16T14:00:00Z' }),
  ],
  modelFallback: [
    { provider: 'claude', model: 'claude-opus-5-5', label: 'Claude · Opus 5.5', state: 'ready' },
    { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Claude · Sonnet 5.5', state: 'ready' },
  ],
}

async function renderModels(models) {
  const data = { ...(await getFarmHealth()), models }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Agent models' })
}

const card = (section, name) => within(section).getByTestId(`farm-health-provider-${name}`)
const ladder = (section, name) => within(section).getByRole('list', { name })

test('the section sits above Design steps and reads chain skip for both views', async () => {
  const section = await renderModels(MODELS)
  const sections = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
  expect(sections.indexOf('Agent models')).toBe(sections.indexOf('Design steps') - 1)
  expect(within(section).getByTestId('farm-health-chain-skip').textContent).toBe('Server: Chain skip onFarmd: Chain skip on')
})

test('a provider both views run reads green; one off on farmd reads red with its reason', async () => {
  const section = await renderModels(MODELS)
  expect(within(card(section, 'claude')).getByText('Can run here').className).toContain('--green')
  const muse = within(card(section, 'muse')).getByText(`Off on this box: ${MUSE_OFF}`)
  expect(muse.className).toContain('--red')
  expect(card(section, 'muse').textContent).toContain('Server: off (listed in HORIZON_PROVIDERS_OFF)')
})

test('a provider off on the server only reads amber; a farmd that did not answer reads unknown', async () => {
  const off = { state: 'off', reason: 'listed in HORIZON_PROVIDERS_OFF' }
  let section = await renderModels({ ...MODELS, providers: [provider('muse', 'Muse', ON, off, [])] })
  expect(within(card(section, 'muse')).getByText('Off on the server only').className).toContain('--amber')
  cleanup()
  section = await renderModels({ ...MODELS, status: 'unknown', providers: [provider('claude', 'Claude', { state: null, reason: null }, ON, [])] })
  expect(within(card(section, 'claude')).getByText('Farm view unknown').className).toContain('--muted')
})

test('the models table: selectable, default, usage limit and last ran', async () => {
  const section = await renderModels(MODELS)
  const rows = within(card(section, 'claude')).getAllByRole('row').slice(1)
  expect(rows.map((r) => [...r.querySelectorAll('td')].map((td) => td.textContent))).toEqual([
    ['Opus 5.5claude-opus-5-5', 'Yes', 'Yes', '—', '16 Dec, 10:31 UTC'],
    ['Sonnet 5.5claude-sonnet-5-5', 'Yes', '—', 'until 16 Dec, 14:00 UTC', '—'],
    ['Sonnet 5 (concierge)claude-sonnet-5', 'No', '—', '—', '—'],
  ])
})

test('the dispatch order marks the used-now rung and says why each other rung is passed', async () => {
  const section = await renderModels(MODELS)
  const rungs = within(ladder(section, 'Dispatch (implement step)')).getAllByRole('listitem')
  expect(rungs.map((li) => [li.dataset.state, li.querySelector('.farm-health__rung-state').textContent])).toEqual([
    ['skipped', 'Skipped: Muse is off on the server and chain skip is on'],
    ['ready', 'Used now'],
    ['limited', 'Usage limit until 16 Dec, 14:00 UTC'],
  ])
  expect(rungs[1].className).toContain('farm-health__rung--used')
  expect(rungs.filter((li) => li.className.includes('--used'))).toHaveLength(1)
  const refusal = within(ladder(section, 'After a model-unavailable refusal')).getAllByRole('listitem')
  expect(refusal.map((li) => li.querySelector('.farm-health__rung-state').textContent)).toEqual(['Start: default provider and model', 'Then'])
  expect(section.textContent).toContain('Muse left out: farmd drops off providers while chain skip is on.')
})

test('a farm-off rung says farmd would refuse it; the two views disagreeing on chain skip is said', async () => {
  const section = await renderModels({
    ...MODELS,
    chainSkip: { server: false, farm: true },
    dispatchChain: [rung('muse', 'muse-spark-1.3', 'Muse · Spark 1.3', 'farm-off', { reason: MUSE_OFF }), rung('claude', 'claude-opus-5-5', 'Claude · Opus 5.5', 'ready', { usedNow: true })],
    modelFallback: [{ provider: 'muse', model: 'muse-spark-1.3', label: 'Muse · Spark 1.3', state: 'farm-off' }],
  })
  const first = within(ladder(section, 'Dispatch (implement step)')).getAllByRole('listitem')[0]
  expect(first.className).toContain('farm-health__rung--farm-off')
  expect(first.textContent).toContain('Off on farmd: the server would send the step here and farmd would refuse it')
  expect(within(ladder(section, 'After a model-unavailable refusal')).getByRole('listitem').textContent).toContain('Off on farmd')
  expect(within(section).getByTestId('farm-health-chain-skip').textContent).toBe('Server and farmd disagree on HORIZON_CHAIN_SKIP_UNAVAILABLEServer: off · Farmd: on')
})

test('every rung skipped: no rung is used now, and items pause', async () => {
  const section = await renderModels({
    ...MODELS,
    dispatchChain: MODELS.dispatchChain.map((r) => ({ ...r, state: 'skipped', usedNow: false })),
  })
  expect(within(ladder(section, 'Dispatch (implement step)')).getAllByRole('listitem').every((li) => li.dataset.state === 'skipped')).toBe(true)
  expect(within(section).getByText('No provider can run this step here; items pause.')).toBeTruthy()
})

test("unknown: farmd's part says so, the dispatch order still renders, and the page does not break", async () => {
  const section = await renderModels({
    ...MODELS,
    status: 'unknown',
    chainSkip: { server: false, farm: null },
    providers: MODELS.providers.map((p) => ({ ...p, farm: { state: null, reason: null } })),
    modelFallback: [],
  })
  expect(section.textContent).toContain("Model status unknown. Couldn't load providers from the farm. The rest of Farm health is unaffected.")
  expect(within(ladder(section, 'Dispatch (implement step)')).getAllByRole('listitem')).toHaveLength(3)
  expect(within(section).getByText('Unknown until farmd answers.')).toBeTruthy()
  expect(within(section).getByTestId('farm-health-chain-skip').textContent).toBe('Server: Chain skip offFarmd: —')
  expect(screen.getByRole('region', { name: 'Design steps' })).toBeTruthy()
})

test('a reading with no models block (an older server) shows no section', async () => {
  const data = await getFarmHealth()
  delete data.models
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  expect(screen.queryByRole('region', { name: 'Agent models' })).toBeNull()
  expect(screen.getByRole('region', { name: 'Design steps' })).toBeTruthy()
})
