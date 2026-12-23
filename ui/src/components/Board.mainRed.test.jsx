// HZ-1074 metric 3, the Board: a repo whose main is red shows one line above
// the board — the breaking commit, its first failing test and how many
// implement steps it holds — and each held card reads "Held · main is red".
// Cards on another repo are unchanged. Once main is green the line and the
// card notes are gone.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent } from '@testing-library/react'
import { vi } from 'vitest'

vi.mock('../api', () => ({
  issueUrl: () => 'https://example.test/issue',
  issueLabel: (item) => `#${item.issue}`,
}))

import Board from './Board'
import { IMPLEMENT_STEP_INDEX } from '../../../domain/js/lifecycle.js'
import * as boardFilters from '../boardFilters'

afterEach(() => {
  cleanup()
  boardFilters._resetForTests()
})

const noop = () => {}
const SHA = '4c1e9a7d0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const RED = {
  repo: 'FinTekkers/horizon',
  state: 'red',
  sha: SHA,
  failingTests: ['board.stale.test.js › hides items older than 30 days', 'farm/test_steps.py::test_steps_json_matches_schema'],
  failingCheck: 'npm test',
  since: '2026-12-18T09:12:00Z',
}
const HOLD = { kind: 'main_red', message: 'main is red at 4c1e9a7: …', repo: RED.repo, sha: SHA, failingTests: RED.failingTests, failingCheck: 'npm test' }

function item(id, repo, extra = {}) {
  return {
    id,
    title: `Item ${id}`,
    priority: 'High',
    cursor: IMPLEMENT_STEP_INDEX,
    repo,
    issue: null,
    paused: false,
    rejected: false,
    abandoned_at: null,
    personas: { eng: 'fullstack' },
    activeRun: null,
    gateAction: null,
    state_since: null,
    blockedBy: [],
    dependents: [],
    ...extra,
  }
}

const board = (items, mainRed, onOpenFarmHealth = noop) => (
  <Board
    items={items}
    durationEstimates={null}
    onOpen={noop}
    onApprove={noop}
    onMove={noop}
    onAbandon={noop}
    onTogglePause={noop}
    onNewItem={noop}
    mainRed={mainRed}
    onOpenFarmHealth={onOpenFarmHealth}
  />
)
const cardOf = (container, id) => [...container.querySelectorAll('.card')].find((c) => c.querySelector('.card__id')?.textContent === id)

test('red: one banner line with the commit, the first failing test and the held count; held cards say so; another repo is unchanged', () => {
  const openFarmHealth = vi.fn()
  const red = [
    item('HZ-1077', RED.repo, { notDispatched: HOLD }),
    item('HZ-1079', RED.repo, { notDispatched: HOLD }),
    item('LD-212', 'FinTekkers/ledger-api'),
  ]
  const { container, rerender } = render(board(red, [RED], openFarmHealth))

  const banners = screen.getAllByTestId('main-red-banner')
  expect(banners).toHaveLength(1)
  const text = banners[0].textContent
  expect(text).toContain('main is red on FinTekkers/horizon')
  expect(text).toContain('4c1e9a7')
  expect(text).toContain('board.stale.test.js › hides items older than 30 days')
  expect(text).toContain('+1 more')
  expect(text).toContain('2 implement steps held')
  fireEvent.click(screen.getByRole('button', { name: 'Farm health' }))
  expect(openFarmHealth).toHaveBeenCalledTimes(1)

  for (const id of ['HZ-1077', 'HZ-1079']) expect(cardOf(container, id).querySelector('[data-testid="card-main-red"]').textContent).toBe('Held · main is red 4c1e9a7')
  expect(cardOf(container, 'LD-212').querySelector('[data-testid="card-main-red"]')).toBeNull()

  // Green: the repo leaves /api/main-health and the items lose the hold.
  rerender(board(red.map(({ notDispatched, ...rest }) => rest), []))
  expect(screen.queryByTestId('main-red-banner')).toBeNull()
  expect(container.querySelector('[data-testid="card-main-red"]')).toBeNull()
  expect(container.textContent).not.toContain('main is red')
})

test('a lint failure naming no test shows the failing command', () => {
  render(board([], [{ ...RED, failingTests: [], failingCheck: 'npm run lint' }]))
  const text = screen.getByTestId('main-red-banner').textContent
  expect(text).toContain('npm run lint fails')
  expect(text).toContain('0 implement steps held')
})
