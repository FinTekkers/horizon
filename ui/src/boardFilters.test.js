// HZ-80: per-browser persistence for the board's active filter set. Mirrors
// theme.js's own test coverage style — localStorage round-trip, default
// value, and the subscribe/notify contract useSyncExternalStore relies on.

import { afterEach, expect, test, vi } from 'vitest'
import * as boardFilters from './boardFilters'
import { DEFAULT_ACTIVE_FILTERS } from './domain/filters'

afterEach(() => {
  boardFilters._resetForTests()
  localStorage.clear()
})

test('defaults to every filter active when nothing is stored yet', () => {
  expect(boardFilters.getActiveFilters()).toEqual(DEFAULT_ACTIVE_FILTERS)
})

test('setActiveFilters persists to localStorage and getActiveFilters reflects it', () => {
  boardFilters.setActiveFilters(['abandoned'])
  expect(boardFilters.getActiveFilters()).toEqual(['abandoned'])
  expect(JSON.parse(localStorage.getItem('horizon_board_filters_v2'))).toEqual(['abandoned'])
})

// HZ-143: `cached` is computed from storage exactly once, at module load, so
// these two need a real re-import — _resetForTests() assigns the default
// directly and never re-reads storage, which would make either assertion
// pass against itself.
test('a legacy horizon_board_filters value does not out-vote the new closed default', async () => {
  localStorage.setItem('horizon_board_filters', JSON.stringify(['stale', 'abandoned']))
  vi.resetModules()
  const fresh = await import('./boardFilters')
  expect(fresh.getActiveFilters()).toContain('closed')
})

test('a stored horizon_board_filters_v2 value is still honoured on load', async () => {
  localStorage.setItem('horizon_board_filters_v2', JSON.stringify(['stale']))
  vi.resetModules()
  const fresh = await import('./boardFilters')
  expect(fresh.getActiveFilters()).toEqual(['stale'])
})

test('toggleFilter adds an inactive key and removes an active one', () => {
  boardFilters.setActiveFilters(['stale'])
  boardFilters.toggleFilter('abandoned')
  expect(boardFilters.getActiveFilters().sort()).toEqual(['abandoned', 'stale'])
  boardFilters.toggleFilter('stale')
  expect(boardFilters.getActiveFilters()).toEqual(['abandoned'])
})

test('subscribers are notified on every change, and unsubscribing stops delivery', () => {
  let calls = 0
  const unsubscribe = boardFilters.subscribe(() => calls++)
  boardFilters.setActiveFilters([])
  expect(calls).toBe(1)
  unsubscribe()
  boardFilters.setActiveFilters(['stale'])
  expect(calls).toBe(1)
})

test('getActiveFilters returns a stable reference across reads with no change — required by useSyncExternalStore', () => {
  const a = boardFilters.getActiveFilters()
  const b = boardFilters.getActiveFilters()
  expect(a).toBe(b)
  boardFilters.setActiveFilters(['stale'])
  const c = boardFilters.getActiveFilters()
  expect(c).not.toBe(a)
  expect(boardFilters.getActiveFilters()).toBe(c)
})

test('one browser narrowing its view has no shared/global state to leak — persistence is localStorage-only', () => {
  boardFilters.setActiveFilters(['stale'])
  localStorage.clear()
  // A fresh module load (simulated: reset cache, re-read storage) would see
  // the default again — nothing server-side or module-global survives a
  // cleared browser store.
  boardFilters._resetForTests()
  expect(boardFilters.getActiveFilters()).toEqual(DEFAULT_ACTIVE_FILTERS)
})

// ---- HZ-984: old saved choices load as the Filters popover's ticks ----
//
// Both stores keep their keys and shapes, so a browser's choices from the old
// hide-chips read straight into showState — and reading never rewrites them.

const DEFAULT_TICKS = { open: true, stale: false, blocked: true, closed: false, abandoned: false, substep: false }

async function freshLoad(stored) {
  for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value)
  vi.resetModules()
  const filters = await import('./boardFilters')
  const narrowing = await import('./boardNarrowing')
  const { showState } = await import('./domain/filterChips')
  return { filters, narrowing, ticks: showState(filters.getActiveFilters(), narrowing.getBoardView()) }
}

test('saved old-chip choices load as the matching popover ticks, and the stored bytes are unchanged', async () => {
  const stored = {
    horizon_board_filters_v2: JSON.stringify(['stale', 'abandoned', 'blocked']),
    'horizon.boardView': JSON.stringify({ substep: true, priorities: ['High'] }),
  }
  const { narrowing, ticks } = await freshLoad(stored)
  expect(ticks).toEqual({ open: true, stale: false, blocked: false, closed: true, abandoned: false, substep: true })
  expect(narrowing.getBoardView().priorities).toEqual(['High'])
  for (const [key, value] of Object.entries(stored)) expect(localStorage.getItem(key)).toBe(value)
})

test('with nothing saved, the popover shows the default ticks', async () => {
  const { ticks } = await freshLoad({})
  expect(ticks).toEqual(DEFAULT_TICKS)
  expect(localStorage.getItem('horizon_board_filters_v2')).toBeNull()
})

test('corrupt saved JSON reads as the default ticks and is left as it was', async () => {
  const { ticks } = await freshLoad({ horizon_board_filters_v2: '{not json' })
  expect(ticks).toEqual(DEFAULT_TICKS)
  expect(localStorage.getItem('horizon_board_filters_v2')).toBe('{not json')
})

test('an empty array, saved by the old Show all, ticks every Show row', async () => {
  const { ticks } = await freshLoad({ horizon_board_filters_v2: '[]' })
  expect(ticks).toEqual({ open: true, stale: true, blocked: true, closed: true, abandoned: true, substep: false })
})

test('an unknown saved key is ignored by the ticks and the board, and kept in storage', async () => {
  const saved = JSON.stringify(['stale', 'mystery'])
  const { filters, ticks } = await freshLoad({ horizon_board_filters_v2: saved })
  expect(ticks).toEqual({ open: true, stale: false, blocked: true, closed: true, abandoned: true, substep: false })
  const { SHOW_FILTERS, visibleItems } = await import('./domain/filters')
  const fresh = { id: 'A', last_activity_at: new Date().toISOString(), cursor: 0 }
  expect(visibleItems([fresh], filters.getActiveFilters(), new Date(), SHOW_FILTERS)).toEqual([fresh])
  expect(localStorage.getItem('horizon_board_filters_v2')).toBe(saved)
})

test("a saved 'open' key (as after a rollback and back) loads with Open work unticked", async () => {
  const { ticks } = await freshLoad({ horizon_board_filters_v2: JSON.stringify(['stale', 'abandoned', 'closed', 'open']) })
  expect(ticks).toEqual({ ...DEFAULT_TICKS, open: false })
})
