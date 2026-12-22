// HZ-1046 metric 5, on the page: a unit this host does not have reads "not
// installed" with a muted dot, and is left out of the Services count.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, within, screen } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'

afterEach(cleanup)

const row = (name, extra = {}) => ({ name, unit: name, detail: null, state: 'active', up: true, installed: true, ...extra })
const MISSING = { state: 'not-installed', up: false, installed: false }

async function renderServices(services) {
  const data = { ...(await getFarmHealth()), services }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Services' })
}

const item = (section, name) => within(section).getByText(name, { exact: true }).closest('li')

test('not-installed rows are counted apart, with a muted dot and "not installed"', async () => {
  const section = await renderServices([
    row('horizon-server'),
    row('horizon-farm'),
    row('fintekkers-ui', { state: 'inactive', up: false }),
    row('nginx', MISSING),
    row('earlyoom', MISSING),
  ])
  expect(section.querySelector('.farm-health__svc-count').textContent).toBe('2 of 3 up · 2 not installed')
  expect(section.querySelector('.farm-health__svc-count').className).toContain('--down')
  const nginx = item(section, 'nginx')
  expect(nginx.dataset.installed).toBe('false')
  expect(nginx.querySelector('.farm-health__dot').className).toContain('farm-health__dot--muted')
  expect(nginx.querySelector('.farm-health__service-detail').textContent).toBe('not installed')
  const ui = item(section, 'fintekkers-ui')
  expect(ui.dataset.installed).toBe('true')
  expect(ui.querySelector('.farm-health__dot').className).toContain('farm-health__dot--red')
  expect(ui.querySelector('.farm-health__service-detail').textContent).toBe('inactive')
  expect(within(section).getAllByRole('listitem')).toHaveLength(5)
})

test('every installed unit up reads all up, whatever is not installed', async () => {
  const section = await renderServices([row('horizon-server'), row('nginx', MISSING)])
  const count = section.querySelector('.farm-health__svc-count')
  expect(count.textContent).toBe('1 of 1 up · 1 not installed')
  expect(count.className).not.toContain('--down')
})

test('with every unit not installed the count reads 0 of 0 up', async () => {
  const section = await renderServices(['nginx', 'postgresql', 'whatsapp-bridge', 'earlyoom'].map((n) => row(n, MISSING)))
  expect(section.querySelector('.farm-health__svc-count').textContent).toBe('0 of 0 up · 4 not installed')
})

test('a reading with no installed key (an older server) counts every row as before', async () => {
  const section = await renderServices([{ name: 'nginx', unit: 'nginx', detail: null, state: 'inactive', up: false }, row('horizon-server')])
  expect(section.querySelector('.farm-health__svc-count').textContent).toBe('1 of 2 up')
  expect(item(section, 'nginx').querySelector('.farm-health__dot').className).toContain('--red')
})

// HZ-1078 metric 3: the Capacity slots tile warns with the count of check
// rounds that ran unthrottled in the last 24 h; 0 or no reading shows nothing.
async function renderUnthrottled(unthrottled24h) {
  const base = await getFarmHealth()
  const data = { ...base, capacity: { ...base.capacity, checks: { ...base.capacity.checks, unthrottled24h } } }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Capacity' })
}

test('3 unthrottled rounds show a warning with the count on the Capacity slots tile', async () => {
  const section = await renderUnthrottled(3)
  const warning = within(section).getByText('3 check rounds ran unthrottled in the last 24 h')
  expect(warning.className).toContain('farm-health__unthrottled--warn')
  expect(warning.closest('.farm-health__tile').textContent).toContain('Capacity slots')
})

test('1 unthrottled round reads in the singular', async () => {
  const section = await renderUnthrottled(1)
  expect(within(section).getByText('1 check round ran unthrottled in the last 24 h')).toBeTruthy()
})

test.each([0, null])('%s unthrottled rounds show no warning', async (count) => {
  const section = await renderUnthrottled(count)
  expect(within(section).queryByText(/ran unthrottled/)).toBeNull()
  expect(section.querySelector('.farm-health__unthrottled')).toBeNull()
})
