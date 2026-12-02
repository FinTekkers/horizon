// HZ-984: filterChips is the only show/hide translator for the Filters
// popover. On always means show; a chip appears only for a choice off the
// default board, worded as what it does to the board.

import { expect, test } from 'vitest'
import { DEFAULT_ACTIVE_FILTERS, FILTERS } from './filters'
import { DEFAULT_VIEW, validView } from './narrowing'
import { DEFAULT_SHOW_FILTERS, SHOW_ROWS, activeChips, chipPatch, showState } from './filterChips'

test('the default board gives no chips', () => {
  expect(activeChips(DEFAULT_VIEW, DEFAULT_SHOW_FILTERS)).toEqual([])
  expect(DEFAULT_SHOW_FILTERS).toEqual(DEFAULT_ACTIVE_FILTERS)
})

test('a default-on hide filter turned off reads Showing; a default-off one turned on reads Hiding', () => {
  const keys = ['open', 'blocked']
  expect(activeChips(DEFAULT_VIEW, keys).map((c) => c.label)).toEqual([
    'Hiding open work',
    'Showing stale',
    'Showing abandoned',
    'Showing closed',
    'Hiding blocked',
  ])
})

test('Waiting on me is never a chip, and has no chip to remove', () => {
  expect(activeChips(validView({ waiting: true }), DEFAULT_SHOW_FILTERS)).toEqual([])
  expect(chipPatch('waiting')).toBeNull()
})

test('narrowing chips keep their wording; the sub-step chip matches its popover row', () => {
  const view = validView({ priorities: ['High'], kinds: ['task'], plan: 'P-1', substep: true })
  expect(activeChips(view, DEFAULT_SHOW_FILTERS).map((c) => c.label)).toEqual(['Priority: High', 'Kind: Task', 'Plan: P-1', 'Only at a sub-step'])
  expect(SHOW_ROWS.find((r) => r.key === 'substep').label).toBe('Only at a sub-step')
})

test('showState ticks a hide row when its key is off, and the sub-step row from the view', () => {
  expect(showState(DEFAULT_ACTIVE_FILTERS, DEFAULT_VIEW)).toEqual({ open: true, stale: false, blocked: true, closed: false, abandoned: false, substep: false })
  expect(showState(['open'], validView({ substep: true }))).toEqual({ open: false, stale: true, blocked: true, closed: true, abandoned: true, substep: true })
})

test('the Show rows are in the design order, and every hide row is a known filter', () => {
  expect(SHOW_ROWS.map((r) => r.label)).toEqual(['Open work', 'Stale 30+ days', 'Blocked by a dependency', 'Closed', 'Abandoned', 'Only at a sub-step'])
  const known = ['open', ...FILTERS.map((f) => f.key)]
  for (const r of SHOW_ROWS.filter((row) => row.key !== 'substep')) expect(known).toContain(r.key)
})

test('removing a hide chip toggles its key back; a narrowing chip clears its field', () => {
  expect(chipPatch('hide:closed')).toEqual({ hide: 'closed' })
  expect(chipPatch('hide:open')).toEqual({ hide: 'open' })
  expect(chipPatch('plan')).toEqual({ view: { plan: null } })
})
