// HZ-1056 metric 4, on the page: the Agent card shows the agent's effective
// commit against the deployed one, with a Match flag, and is hidden when the
// reading has no agent block (farmd down, or older than HZ-1056). The web
// agent and the WhatsApp concierge are separate processes, a row each.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, within, screen } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'

afterEach(cleanup)

const DEPLOYED = '7f3d1b0c2e4a6b8d0f1e3c5a7b9d2f4e6a8c0b1d'
const OLDER = 'a41c9e2d4f6b8a0c2e4d6f8b0a2c4e6d8f0b2a4c'
const proc = (over = {}) => ({ state: 'current', commit: DEPLOYED, startedCommit: DEPLOYED, deployedCommit: DEPLOYED, match: true, ...over })
const agent = (over = {}) => ({ ...proc(), whatsapp: proc(), drainStartedAt: null, drainLimitS: 600, ...over })

async function renderAgent(block) {
  const data = { ...(await getFarmHealth()), agent: block }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.queryByRole('region', { name: 'Agent' })
}

test('on the deployed commit: the badge, the short commit and Match on both rows', async () => {
  const card = await renderAgent(agent())
  expect(within(card).getByText('On the deployed commit')).toBeTruthy()
  expect(within(card).getAllByText('Match', { exact: true })).toHaveLength(2)
  expect(within(card).getAllByText('7f3d1b0').length).toBeGreaterThan(0)
  expect(within(card).queryByText('No match')).toBeNull()
})

test('kept through a deploy that changed no agent code: names the commit it started on', async () => {
  const card = await renderAgent(agent({ startedCommit: OLDER, whatsapp: null }))
  expect(within(card).getByText('On the deployed commit')).toBeTruthy()
  expect(within(card).getAllByText('a41c9e2').length).toBe(1)
  expect(within(card).getByText('Off')).toBeTruthy()
  expect(within(card).getByText('Not configured. Nothing to relaunch.')).toBeTruthy()
})

test('behind the deploy reads Stale and No match', async () => {
  const behind = proc({ commit: OLDER, startedCommit: OLDER, match: false })
  const card = await renderAgent(agent({ ...behind, whatsapp: behind }))
  expect(within(card).getByText('Stale')).toBeTruthy()
  expect(within(card).getAllByText('No match')).toHaveLength(2)
})

test('each process has its own row: a draining WhatsApp concierge beside a matching web agent', async () => {
  const card = await renderAgent(agent({ whatsapp: proc({ state: 'draining', commit: OLDER, startedCommit: OLDER, match: false }) }))
  expect(within(card).getByText('Relaunch pending')).toBeTruthy()
  expect(within(card).getAllByText('Match', { exact: true })).toHaveLength(1)
  expect(within(card).getAllByText('No match')).toHaveLength(1)
  expect(within(card).getByText('a41c9e2')).toBeTruthy()
  expect(within(card).getByText('Taking no new turns')).toBeTruthy()
})

test('draining reads Relaunch pending with the drain clock; not running reads Not running', async () => {
  const card = await renderAgent(agent({ state: 'draining', commit: OLDER, match: false, drainStartedAt: new Date(Date.now() - 41_000).toISOString() }))
  expect(within(card).getByText('Relaunch pending')).toBeTruthy()
  expect(within(card).getByText(/^0:4\d of 10:00$/)).toBeTruthy()
  cleanup()
  const down = await renderAgent(agent({ state: 'not_running', commit: null, match: false, whatsapp: null }))
  expect(within(down).getAllByText('Not running').length).toBeGreaterThan(0)
})

test('no agent block: no card', async () => {
  expect(await renderAgent(null)).toBeNull()
})
