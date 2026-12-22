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

// HZ-1058 metric 2, on the page: the Agent replies card shows the invalid
// reply count farmd reports, by its accessible name and its visible figure.
async function renderReplies(agentReplies) {
  const data = { ...(await getFarmHealth()), agentReplies }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Agent replies' })
}

const REPLIES = {
  count: 1,
  lastAt: '2026-12-18T10:04:11Z',
  updatedAt: '2026-12-18T10:04:11Z',
  windowDays: 7,
  turns: { web: 3, whatsapp: 1 },
  invalid: 1,
  failed: 0,
  events: [{ at: '2026-12-18T10:04:11Z', project: 'Horizon', channel: 'web', why: 'reply_missing', retryWhy: null, outcome: 'retry_valid' }],
}

test('metric 2: one invalid reply reads Invalid agent replies: 1, with its row, in amber', async () => {
  const section = await renderReplies(REPLIES)
  const fig = within(section).getByRole('group', { name: 'Invalid agent replies: 1' })
  expect(fig.textContent).toContain('Invalid replies')
  expect(fig.textContent).toContain('25.0% of turns')
  expect(within(section).getByText('1 retried').className).toContain('farm-health__tag--amber')
  const row = within(section).getAllByRole('row')[1]
  expect(row.textContent).toContain('18 Dec 10:04 UTC')
  expect(row.textContent).toContain('Horizon')
  expect(row.textContent).toContain('Web')
  expect(row.textContent).toContain('reply missing')
  expect(row.textContent).toContain('Retry valid')
  expect(section.querySelectorAll('input, button, select, textarea')).toHaveLength(0)
})

test('a failed turn reads red and names both tries; no invalid reply reads green with the window', async () => {
  const failed = { ...REPLIES, invalid: 2, failed: 1, events: [{ ...REPLIES.events[0], channel: 'whatsapp', retryWhy: 'reply_missing', outcome: 'turn_failed' }] }
  let section = await renderReplies(failed)
  expect(within(section).getByText('1 turn failed').className).toContain('farm-health__tag--red')
  expect(section.querySelector('.farm-health__design-why').textContent).toContain('reply missing (×2)')
  cleanup()
  section = await renderReplies({ ...REPLIES, count: 0, invalid: 0, events: [] })
  expect(within(section).getByText('All replies valid')).toBeTruthy()
  expect(within(section).getByRole('group', { name: 'Invalid agent replies: 0' }).textContent).toContain('no retries')
  expect(section.textContent).toContain('No reply broke the schema in the last 7 days.')
})

test('with no reading the card is Unknown, not measured', async () => {
  const section = await renderReplies(null)
  expect(within(section).getByText('Unknown')).toBeTruthy()
  expect(within(section).getByRole('group', { name: 'Invalid agent replies: not measured' })).toBeTruthy()
})
