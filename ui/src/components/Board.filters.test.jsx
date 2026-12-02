// HZ-80: the board's staleness/abandoned filters, plus HZ-143's closed and
// HZ-669's blocked filters. HZ-984 moved every one of them behind one Filters
// button, where "on" always means show: the header holds only Waiting on me,
// Filters · n, Sort and + New work item; the popover's "Show" checklist
// replaces the hide-chips, and active choices show as one row of removable
// chips with Clear.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, fireEvent, within } from '@testing-library/react'
import * as boardFilters from '../boardFilters'
import * as boardNarrowing from '../boardNarrowing'
// Derived, never hardcoded — see filters.test.js for the same note.
import { STEPS } from '../../../domain/js/lifecycle.js'
import { DEFAULT_ACTIVE_FILTERS, SHOW_FILTERS, visibleItems } from '../domain/filters'
import { DEFAULT_VIEW, isWaitingOnMe, narrowItems, planPool } from '../domain/narrowing'
import { choosePlan, filtersButton, openFilters, popoverChip, showRow, toggleShow } from './boardTestUtils'

import Board from './Board'

afterEach(() => {
  cleanup()
  boardFilters._resetForTests()
  boardNarrowing._resetForTests()
})

const noop = () => {}

function item(id, overrides = {}) {
  return {
    id,
    title: `Work item ${id}`,
    priority: 'Medium',
    cursor: 0,
    issue: null,
    pr: null,
    paused: false,
    rejected: false,
    personas: { eng: 'fullstack' },
    last_activity_at: new Date().toISOString(),
    ...overrides,
  }
}

function daysAgoIso(n) {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString()
}

function closedItem(id, overrides = {}) {
  return item(id, { cursor: STEPS.length, ...overrides })
}

const AUDIT = { id: 'impl-audit', label: 'Audit the change', anchor: 11 }

function renderBoard(items, props = {}) {
  return render(<Board items={items} onOpen={noop} onOpenPlan={noop} onApprove={noop} onReject={noop} onTogglePause={noop} onNewItem={noop} {...props} />)
}

const cardIds = (container) => [...container.querySelectorAll('.card .card__id')].map((el) => el.textContent).sort()
const chipLabels = (container) => [...container.querySelectorAll('.board__chip .board__chip-label')].map((el) => el.textContent)
const head = (container) => within(container.querySelector('.board__head'))
const rowCount = (label) => Number(showRow(label).closest('label').querySelector('.filters-pop__count').textContent)

// ---- the header (metric line 1) ----

test('the header holds only Waiting on me, Filters, Sort and + New work item', () => {
  const { container } = renderBoard([item('A'), closedItem('C1'), item('S1', { last_activity_at: daysAgoIso(45) })])
  const names = head(container)
    .getAllByRole('button')
    .map((b) => b.textContent)
  expect(names).toEqual(['Waiting on me · 0', 'Filters', 'Sort: Longest wait', '+ New work item'])
})

test('none of the removed controls render outside the popover: no hide-chips, no Hiding note, no Show all, no Priority or Kind row', () => {
  const { container, queryByRole, queryByText } = renderBoard([item('A'), closedItem('C1'), item('S1', { last_activity_at: daysAgoIso(45) })])
  for (const name of [/^Stale/, /^Abandoned/, /^Closed/, /^Blocked/]) expect(queryByRole('button', { name })).toBeNull()
  expect(queryByText(/Hiding \d+/)).toBeNull()
  expect(queryByRole('button', { name: 'Show all' })).toBeNull()
  expect(queryByRole('group', { name: 'Priority' })).toBeNull()
  expect(queryByRole('group', { name: 'Kind' })).toBeNull()
  // The old class hooks are gone too.
  for (const sel of ['.board__filter-chip', '.board__hidden-note', '.board__narrow', '.board__filterbar-count']) {
    expect(container.querySelector(sel)).toBeNull()
  }
})

test('Waiting on me · n counts the items waiting on me; X of Y open items counts open work shown and in all', () => {
  const items = [
    item('W-1', { waiting_since: daysAgoIso(1) }),
    item('W-2', { waiting_since: daysAgoIso(2), priority: 'High' }),
    item('FREE', { priority: 'High' }),
    closedItem('C1', { waiting_since: daysAgoIso(1) }),
    item('AB-1', { abandoned_at: daysAgoIso(1) }),
  ]
  const { container, getByRole } = renderBoard(items)
  expect(getByRole('button', { name: /^Waiting on me/ }).textContent).toBe(`Waiting on me · ${items.filter(isWaitingOnMe).length}`)
  expect(container.querySelector('.board__meta').textContent).toBe('3 of 3 open items')

  fireEvent.click(popoverChip('Priority', 'High'))
  expect(container.querySelector('.board__meta').textContent).toBe('2 of 3 open items')
  // Showing closed work adds cards, not open items.
  toggleShow('Closed')
  expect(container.querySelector('.board__meta').textContent).toBe('2 of 3 open items')
})

test('Filters · n equals the number of chips at 0, 1 and 2 choices', () => {
  const { container } = renderBoard([item('A', { priority: 'High' }), closedItem('C1')])
  expect(filtersButton().textContent).toBe('Filters')
  expect(container.querySelectorAll('.board__chip')).toHaveLength(0)

  toggleShow('Closed')
  expect(filtersButton().textContent).toBe('Filters · 1')
  expect(container.querySelectorAll('.board__chip')).toHaveLength(1)

  fireEvent.click(popoverChip('Priority', 'High'))
  expect(filtersButton().textContent).toBe('Filters · 2')
  expect(container.querySelectorAll('.board__chip')).toHaveLength(2)
})

test('Waiting on me is a header toggle, never a chip', () => {
  const { container, getByRole } = renderBoard([item('W-1', { waiting_since: daysAgoIso(1) })])
  fireEvent.click(getByRole('button', { name: /^Waiting on me/ }))
  expect(getByRole('button', { name: /^Waiting on me/ }).getAttribute('aria-pressed')).toBe('true')
  expect(container.querySelectorAll('.board__chip')).toHaveLength(0)
  expect(filtersButton().textContent).toBe('Filters')
})

// ---- each popover choice (metric line 2) ----

// No item is in two of the stale, blocked, closed, abandoned and sub-step
// buckets, so each row's count is exactly the cards it adds or removes.
// Open work covers every item that is neither closed nor abandoned, so it
// necessarily overlaps stale and blocked; its case drops the stale item,
// which the default board already hides.
const FIXTURE = [
  item('FRESH-A', { priority: 'High' }),
  item('FRESH-B', { priority: 'Low' }),
  item('STALE-1', { last_activity_at: daysAgoIso(45) }),
  item('BLOCKED-1', { blocked: true }),
  closedItem('CLOSED-1'),
  item('ABANDONED-1', { abandoned_at: daysAgoIso(1) }),
  item('SUB-1', { cursor: 11, substeps: [AUDIT], substep_cursor: 'impl-audit' }),
]

const toggled = (keys, key) => (keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key])
// The oracle: the domain functions the board uses, never the UI under test.
const expectedIds = (items, keys, view = DEFAULT_VIEW) =>
  narrowItems(visibleItems(planPool(items, view.plan), keys, new Date(), SHOW_FILTERS), view)
    .map((it) => it.id)
    .sort()

test.each([
  ['Open work', 'open', FIXTURE.filter((it) => it.id !== 'STALE-1'), false],
  ['Stale 30+ days', 'stale', FIXTURE, true],
  ['Blocked by a dependency', 'blocked', FIXTURE, false],
  ['Closed', 'closed', FIXTURE, true],
  ['Abandoned', 'abandoned', FIXTURE, true],
])('the %s row filters like the control it replaces, and its count is the cards it changes', (label, key, items, adds) => {
  const { container } = renderBoard(items)
  expect(cardIds(container)).toEqual(expectedIds(items, DEFAULT_ACTIVE_FILTERS))
  // Ticked means shown: the hide key is off.
  expect(showRow(label).checked).toBe(!DEFAULT_ACTIVE_FILTERS.includes(key))
  const count = rowCount(label)
  const before = cardIds(container).length

  toggleShow(label)
  expect(showRow(label).checked).toBe(DEFAULT_ACTIVE_FILTERS.includes(key))
  expect(cardIds(container)).toEqual(expectedIds(items, toggled(DEFAULT_ACTIVE_FILTERS, key)))
  expect(cardIds(container).length - before).toBe(adds ? count : -count)
  expect(count).toBeGreaterThan(0)
})

test('the Only at a sub-step row narrows to items at one, and its count is the cards it removes', () => {
  const { container } = renderBoard(FIXTURE)
  expect(showRow('Only at a sub-step').checked).toBe(false)
  const count = rowCount('Only at a sub-step')
  const before = cardIds(container).length

  toggleShow('Only at a sub-step')
  expect(cardIds(container)).toEqual(expectedIds(FIXTURE, DEFAULT_ACTIVE_FILTERS, { ...DEFAULT_VIEW, substep: true }))
  expect(cardIds(container)).toEqual(['SUB-1'])
  expect(before - cardIds(container).length).toBe(count)
})

test('Priority, Kind and Plan in the popover narrow the board as narrowItems does', () => {
  const items = [
    ...FIXTURE,
    item('TASK-1', { kind: 'task', priority: 'High' }),
    item('PLANNED', { spawnedBy: { id: 'P-1', title: 'A plan' } }),
    closedItem('PLANNED-C', { spawnedBy: { id: 'P-1', title: 'A plan' } }),
  ]
  const { container } = renderBoard(items, { planProgress: [{ id: 'P-1', kind: 'plan', title: 'A plan' }] })

  fireEvent.click(popoverChip('Priority', 'High'))
  expect(cardIds(container)).toEqual(expectedIds(items, DEFAULT_ACTIVE_FILTERS, { ...DEFAULT_VIEW, priorities: ['High'] }))
  fireEvent.click(popoverChip('Priority', 'High'))

  fireEvent.click(popoverChip('Kind', 'Task'))
  expect(cardIds(container)).toEqual(expectedIds(items, DEFAULT_ACTIVE_FILTERS, { ...DEFAULT_VIEW, kinds: ['task'] }))
  expect(cardIds(container)).toEqual(['TASK-1'])
  fireEvent.click(popoverChip('Kind', 'Task'))

  choosePlan('P-1')
  expect(cardIds(container)).toEqual(expectedIds(items, DEFAULT_ACTIVE_FILTERS, { ...DEFAULT_VIEW, plan: 'P-1' }))
  expect(cardIds(container)).toEqual(['PLANNED'])
})

test('an item that is both stale and abandoned stays hidden until both rows are ticked — filters combine, not override', () => {
  const { queryByText } = renderBoard([item('BOTH-1', { last_activity_at: daysAgoIso(60), abandoned_at: daysAgoIso(60) })])
  toggleShow('Stale 30+ days')
  expect(queryByText('Work item BOTH-1')).toBeNull() // still caught by 'abandoned'
  toggleShow('Abandoned')
  expect(queryByText('Work item BOTH-1')).toBeTruthy()
})

test('the Review column count includes a closed item only once Closed is ticked', () => {
  const { container } = renderBoard([item('A'), closedItem('C1')])
  const review = [...container.querySelectorAll('.col')].find((col) => col.querySelector('.col__name').textContent === 'Review')
  expect(review.querySelector('.col__count').textContent).toBe('0')
  toggleShow('Closed')
  expect(review.querySelector('.col__count').textContent).toBe('1')
})

test('the popover closes on Done and on Escape, and focus returns to the Filters button', () => {
  const { queryByRole } = renderBoard([item('A')])
  fireEvent.click(openFilters().getByRole('button', { name: 'Done' }))
  expect(queryByRole('dialog', { name: 'Filters' })).toBeNull()
  expect(document.activeElement).toBe(filtersButton())

  openFilters()
  expect(filtersButton().getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(queryByRole('dialog', { name: 'Filters' })).toBeNull()
  expect(document.activeElement).toBe(filtersButton())
})

// ---- chips, Clear and Reset (metric line 3) ----

const PLANS = [{ id: 'P-1', kind: 'plan', title: 'A plan' }]
function chipBoard() {
  const fromP = { spawnedBy: { id: 'P-1', title: 'A plan' } }
  const items = [
    item('W-HIGH', { priority: 'High', waiting_since: daysAgoIso(1), kind: 'change', ...fromP }),
    item('W-LOW', { priority: 'Low', waiting_since: daysAgoIso(1), ...fromP }),
    closedItem('C-HIGH', { priority: 'High', ...fromP }),
    item('HIGH', { priority: 'High' }),
    item('HELD', { priority: 'High', blocked: true, ...fromP }),
    item('SUB-1', { priority: 'High', cursor: 11, substeps: [AUDIT], substep_cursor: 'impl-audit', ...fromP }),
  ]
  return renderBoard(items, { planProgress: PLANS })
}

// One choice off the default of each type.
function chooseAll() {
  toggleShow('Closed')
  toggleShow('Blocked by a dependency')
  toggleShow('Only at a sub-step')
  fireEvent.click(popoverChip('Priority', 'High'))
  fireEvent.click(popoverChip('Kind', 'Change'))
  choosePlan('P-1')
}

const ALL_CHIPS = ['Showing closed', 'Hiding blocked', 'Priority: High', 'Kind: Change', 'Plan: P-1', 'Only at a sub-step']

test('the default board shows no chips, no Filters count and no Clear', () => {
  const { container, queryByRole } = chipBoard()
  expect(container.querySelectorAll('.board__chip')).toHaveLength(0)
  expect(queryByRole('group', { name: 'Active filters' })).toBeNull()
  expect(queryByRole('button', { name: 'Clear' })).toBeNull()
  expect(filtersButton().textContent).toBe('Filters')
})

test('each non-default choice shows one removable chip, counted by Filters · n', () => {
  const { container } = chipBoard()
  chooseAll()
  expect(chipLabels(container)).toEqual(ALL_CHIPS)
  expect(filtersButton().textContent).toBe(`Filters · ${ALL_CHIPS.length}`)
  expect(cardIds(container)).toEqual(['SUB-1'])
})

test.each([
  ['Showing closed', (s) => expect(s.keys).toEqual(expect.arrayContaining(['closed']))],
  ['Hiding blocked', (s) => expect(s.keys).not.toContain('blocked')],
  ['Priority: High', (s) => expect(s.view.priorities).toEqual([])],
  ['Kind: Change', (s) => expect(s.view.kinds).toEqual([])],
  ['Plan: P-1', (s) => expect(s.view.plan).toBeNull()],
  ['Only at a sub-step', (s) => expect(s.view.substep).toBe(false)],
])('removing the %s chip clears only its own choice', (label, check) => {
  const { container, getByRole } = chipBoard()
  chooseAll()
  fireEvent.click(getByRole('button', { name: `Remove ${label} filter` }))
  expect(chipLabels(container)).toEqual(ALL_CHIPS.filter((c) => c !== label))
  expect(filtersButton().textContent).toBe(`Filters · ${ALL_CHIPS.length - 1}`)
  check({ keys: boardFilters.getActiveFilters(), view: boardNarrowing.getBoardView() })
})

test.each([
  ['Reset to open work', () => fireEvent.click(openFilters().getByRole('button', { name: 'Reset to open work' }))],
  ['Clear', (getByRole) => fireEvent.click(within(getByRole('group', { name: 'Active filters' })).getByRole('button', { name: 'Clear' }))],
])('%s restores the default board in both stores and keeps Waiting on me and Sort', (_name, reset) => {
  const utils = chipBoard()
  const defaultIds = cardIds(utils.container)
  fireEvent.click(utils.getByRole('button', { name: /^Sort/ }))
  chooseAll()
  toggleShow('Open work')
  fireEvent.click(utils.getByRole('button', { name: /^Waiting on me/ }))

  reset(utils.getByRole)
  expect(utils.container.querySelectorAll('.board__chip')).toHaveLength(0)
  expect(filtersButton().textContent).toBe('Filters')
  expect(boardFilters.getActiveFilters()).toEqual(DEFAULT_ACTIVE_FILTERS)
  expect(JSON.parse(localStorage.getItem('horizon_board_filters_v2'))).toEqual(DEFAULT_ACTIVE_FILTERS)
  const kept = { ...DEFAULT_VIEW, waiting: true, sortDir: 'newest' }
  expect(boardNarrowing.getBoardView()).toEqual(kept)
  expect(JSON.parse(localStorage.getItem('horizon.boardView'))).toEqual(kept)

  fireEvent.click(utils.getByRole('button', { name: /^Waiting on me/ }))
  expect(cardIds(utils.container)).toEqual(defaultIds)
})

test('removing the only chip restores the default board', () => {
  const { container, getByRole, queryByRole } = renderBoard([item('A'), closedItem('C1')])
  toggleShow('Closed')
  expect(cardIds(container)).toEqual(['A', 'C1'])
  fireEvent.click(getByRole('button', { name: 'Remove Showing closed filter' }))
  expect(cardIds(container)).toEqual(['A'])
  expect(queryByRole('group', { name: 'Active filters' })).toBeNull()
})

// ---- empty states (guardrail 1: filtering stays as it is) ----

test('no items at all renders a distinct explanation from "all items filtered out"', () => {
  const { getByText, queryByText } = renderBoard([])
  expect(getByText('No work items yet.')).toBeTruthy()
  expect(queryByText(/hidden by the active filters/)).toBeNull()
})

test('every item hidden renders an explanation, and its Show all reveals them', () => {
  const items = [item('STALE-1', { last_activity_at: daysAgoIso(45) }), closedItem('C1')]
  const { getByText, getByRole, container } = renderBoard(items)
  expect(getByText(/All 2 items are hidden by the active filters/)).toBeTruthy()
  fireEvent.click(getByRole('button', { name: 'Show all' }))
  expect(cardIds(container)).toEqual(['C1', 'STALE-1'])
})

test('with a Plan chosen, the empty-state Show all shows every item it filed, closed ones too, and keeps the Plan', () => {
  const fromP = { spawnedBy: { id: 'P-1', title: 'A plan' } }
  const items = [item('PO', fromP), closedItem('PC', fromP), item('OTHER')]
  const { container, getByRole, getByText } = renderBoard(items, { planProgress: PLANS })
  choosePlan('P-1')
  toggleShow('Open work')
  expect(getByText(/All 2 items are hidden by the active filters/)).toBeTruthy()

  fireEvent.click(getByRole('button', { name: 'Show all' }))
  expect(cardIds(container)).toEqual(['PC', 'PO'])
  expect(boardNarrowing.getBoardView().plan).toBe('P-1')
  expect(chipLabels(container)).toContain('Plan: P-1')
})

test('unticking Open work alone until the board is empty can be recovered from the empty state', () => {
  const { container, getByRole, getByText } = renderBoard([item('A'), item('B')])
  toggleShow('Open work')
  expect(cardIds(container)).toEqual([])
  expect(getByText(/All 2 items are hidden by the active filters/)).toBeTruthy()
  fireEvent.click(getByRole('button', { name: 'Show all' }))
  expect(cardIds(container)).toEqual(['A', 'B'])
})
