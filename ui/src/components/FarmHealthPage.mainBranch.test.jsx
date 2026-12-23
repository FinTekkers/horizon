// HZ-1074 metric 3, Farm health: the Main branch card lists each connected
// repo. A red repo shows the breaking commit, its failing tests, how many
// implement steps it holds and Release repo; a check that could not run reads
// Not checked and holds nothing; once main is green the red state is gone.

import { expect, test, afterEach, vi } from 'vitest'
import { render, cleanup, within, screen, act, fireEvent } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'

afterEach(cleanup)

const SHA = '4c1e9a7d0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const NEXT = 'b82d0f3c0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const branch = (extra) => ({
  repo: 'FinTekkers/horizon',
  state: 'green',
  sha: NEXT,
  reason: null,
  detail: null,
  failingTests: [],
  failingCheck: null,
  checkedAt: '2026-12-18T09:12:00Z',
  checking: null,
  held: 0,
  released: false,
  ...extra,
})
const COMMIT_URL = `https://git.example/FinTekkers/horizon/commit/${SHA}`
const RED = branch({
  state: 'red',
  sha: SHA,
  commitUrl: COMMIT_URL,
  failingTests: ['board.stale.test.js › hides items older than 30 days', 'farm/test_steps.py::test_steps_json_matches_schema'],
  failingCheck: 'npm test',
  checking: { sha: NEXT, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() },
  held: 2,
})
const LEDGER = branch({ repo: 'FinTekkers/ledger-api', sha: 'e07b512c0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f' })

async function page(mainBranches, extra = {}, onReleaseMainRepo = vi.fn(() => Promise.resolve({ ok: true }))) {
  const data = { ...(await getFarmHealth()), mainBranches, ...extra }
  const ui = (d) => <FarmHealthPage health={{ data: d, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} onReleaseMainRepo={onReleaseMainRepo} />
  const view = render(ui(data))
  return { ...view, data, ui, onReleaseMainRepo, card: () => screen.getByRole('region', { name: 'Main branch' }) }
}
const rowOf = (card, repo) => card.querySelector(`tr[data-repo="${repo}"]`)

test('red, then green: the commit, the failing tests, the held count and Release repo — then gone', async () => {
  const red = { state: 'red', reason: 'main is red on FinTekkers/horizon. 2 implement steps are held until it passes.' }
  const { card, rerender, ui, data, onReleaseMainRepo } = await page([RED, LEDGER], red)
  expect(within(card()).getByText('1 red · 1 green')).toBeTruthy()
  const row = rowOf(card(), 'FinTekkers/horizon')
  expect(row.dataset.state).toBe('red')
  expect(within(row).getByText('Red')).toBeTruthy()
  expect(within(row).getByRole('link', { name: '4c1e9a7' }).getAttribute('href')).toBe(COMMIT_URL)
  expect(within(row).getByText('board.stale.test.js › hides items older than 30 days')).toBeTruthy()
  expect(within(row).getByText('farm/test_steps.py::test_steps_json_matches_schema')).toBeTruthy()
  expect(row.querySelector('[data-label="Held"]').textContent).toBe('2')
  expect(row.textContent).toContain('Checking b82d0f3, started 4 min ago')
  const overall = () => screen.getByRole('region', { name: 'Overall' })
  expect(overall().textContent).toContain('main is red on FinTekkers/horizon. 2 implement steps are held')

  await act(async () => {
    fireEvent.click(within(row).getByRole('button', { name: 'Release repo' }))
  })
  expect(onReleaseMainRepo).toHaveBeenCalledWith('FinTekkers/horizon')
  expect(rowOf(card(), 'FinTekkers/ledger-api').querySelector('button')).toBeNull()

  rerender(ui({ ...data, state: 'green', reason: 'All good', mainBranches: [branch({ commitUrl: `https://git.example/FinTekkers/horizon/commit/${NEXT}` }), LEDGER] }))
  expect(within(card()).getByText('2 green')).toBeTruthy()
  const green = rowOf(card(), 'FinTekkers/horizon')
  expect(green.dataset.state).toBe('green')
  expect(within(green).getByRole('link', { name: 'b82d0f3' })).toBeTruthy()
  expect(card().textContent).not.toContain('board.stale.test.js')
  expect(within(card()).queryByRole('button', { name: 'Release repo' })).toBeNull()
  expect(overall().textContent).not.toContain('main is red')
})

test('a lint failure naming no test shows the failing command', async () => {
  const { card } = await page([branch({ state: 'red', sha: SHA, failingCheck: 'npm run lint', held: 1 })])
  expect(within(rowOf(card(), 'FinTekkers/horizon')).getByText('npm run lint fails')).toBeTruthy()
})

test('a check that could not run reads Not checked, holds nothing and offers no release', async () => {
  const { card } = await page([branch({ state: 'error', sha: SHA, reason: 'timed_out' })])
  const row = rowOf(card(), 'FinTekkers/horizon')
  expect(within(row).getByText('Not checked')).toBeTruthy()
  expect(row.textContent).toContain('The check run did not finish (timed_out). Nothing is held for it.')
  expect(row.querySelector('[data-label="Held"]').textContent).toBe('—')
  expect(within(row).queryByRole('button', { name: 'Release repo' })).toBeNull()
})

test('a released red repo says so and offers no second release', async () => {
  const { card } = await page([{ ...RED, released: true }])
  const row = rowOf(card(), 'FinTekkers/horizon')
  expect(row.textContent).toContain('Released by the owner')
  expect(within(row).queryByRole('button', { name: 'Release repo' })).toBeNull()
})
