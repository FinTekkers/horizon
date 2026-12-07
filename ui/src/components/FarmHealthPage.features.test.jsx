// HZ-1021 metric 1, on the page: Farm health's Features card, drawn by the
// whole FarmHealthPage from a snapshot shaped like GET /api/admin/farm-health's
// (the mock API's fixture, with its features replaced per case). One row per
// entry, found by its visible reason; each shows its state, the switch name
// and its home; and the card holds no control at all.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, within, screen } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'

afterEach(cleanup)

const ROW = { process: 'farmd', home: '/etc/horizon/farm.env', offState: 'fallback', whenOff: 'Design rounds draw Horizon pages' }
const ON = { ...ROW, id: 'design_backend', name: 'Design rounds tool', state: 'on', reason: 'drawing with `studio`', switch: 'FARM_DESIGN_BACKEND' }
const OFF = {
  ...ROW,
  id: 'muse_agent',
  name: 'Muse as default agent',
  process: 'server',
  state: 'off',
  reason: '`HORIZON_DEFAULT_AGENT` is not set',
  switch: 'HORIZON_DEFAULT_AGENT',
  home: '/etc/horizon/server.env',
  offState: 'hidden',
  whenOff: 'Claude stays the default agent',
}

async function renderFeatures(features) {
  const data = { ...(await getFarmHealth()), features }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Features' })
}

const rowWith = (section, text) => within(section).getAllByRole('listitem').find((li) => li.textContent.includes(text))

test('metric 1: an on row and an off row each show their state, reason, switch and home', async () => {
  const section = await renderFeatures([ON, OFF])
  expect(within(section).getAllByRole('listitem')).toHaveLength(2)
  expect(section.textContent).toContain('1 of 2 on')

  const on = rowWith(section, 'drawing with studio')
  expect(on).toBeTruthy()
  expect(within(on).getByText('on', { exact: true })).toBeTruthy()
  expect(within(on).getByText('FARM_DESIGN_BACKEND')).toBeTruthy()
  expect(within(on).getByText('/etc/horizon/farm.env')).toBeTruthy()
  expect(on.textContent).toContain('Read by farmd')
  expect(on.textContent).toContain('Design rounds draw Horizon pages')

  const off = rowWith(section, 'HORIZON_DEFAULT_AGENT is not set')
  expect(off).toBeTruthy()
  expect(within(off).getByText('off', { exact: true })).toBeTruthy()
  expect(within(off).getAllByText('HORIZON_DEFAULT_AGENT').length).toBeGreaterThan(0)
  expect(within(off).getByText('/etc/horizon/server.env')).toBeTruthy()
  expect(off.textContent).toContain('Read by the server')
})

test('metric 1: the Features card has no input, button or switch', async () => {
  const section = await renderFeatures([ON, OFF])
  expect(section.querySelectorAll('input, button, select, textarea, [role="switch"], [role="checkbox"]')).toHaveLength(0)
})

test('a check that failed reads off in amber, a plain off is muted', async () => {
  const section = await renderFeatures([{ ...ON, state: 'off', reason: 'detect() raised an error' }, OFF])
  expect(rowWith(section, 'raised an error').querySelector('.farm-health__tag--amber')).toBeTruthy()
  expect(rowWith(section, 'is not set').querySelector('.farm-health__tag--muted')).toBeTruthy()
})

test('a reading from an older server with no features key shows no card', async () => {
  const data = { ...(await getFarmHealth()) }
  delete data.features
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  expect(screen.queryByRole('region', { name: 'Features' })).toBeNull()
})
