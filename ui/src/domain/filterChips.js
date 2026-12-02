// HZ-601: the board's filter bar — one removable chip per filter that is
// narrowing the board, read from both stores (boardFilters' hide keys and
// boardNarrowing's view). "Filters · N" is the length of this list, so the
// count and the chips cannot drift apart.
//
// HZ-984: the Filters popover speaks "show", while boardFilters still stores
// HIDE keys. This module is the only place that translates between the two:
// showState() ticks the popover's checklist, and a hide filter's chip shows
// when it differs from its default — a default-on filter turned OFF reads
// "Showing closed", a default-off filter (`blocked`, `open`) turned ON reads
// "Hiding blocked". Removing either chip puts the filter back to its default.
// chipPatch is the only place that knows how each chip is cleared. Waiting on
// me is a header toggle with its own count, never a chip.

import { PRIORITIES } from '../../../domain/js/priorities.js'
import { DEFAULT_ACTIVE_FILTERS, SHOW_FILTERS, STALE_DAYS } from './filters'
import { KIND_OPTIONS } from './narrowing'

const HIDE_PREFIX = 'hide:'

// Reset to open work: the hide keys of the default board.
export const DEFAULT_SHOW_FILTERS = DEFAULT_ACTIVE_FILTERS

export const SUBSTEP_LABEL = 'Only at a sub-step'

// The popover's "Show" checklist, in the design's order. `substep` is the
// narrowing view's flag; every other row is a hide key, shown when it is off.
export const SHOW_ROWS = [
  { key: 'open', label: 'Open work' },
  { key: 'stale', label: `Stale ${STALE_DAYS}+ days` },
  { key: 'blocked', label: 'Blocked by a dependency' },
  { key: 'closed', label: 'Closed' },
  { key: 'abandoned', label: 'Abandoned' },
  { key: 'substep', label: SUBSTEP_LABEL },
]

// True means the row is ticked: for a hide key, its items are shown; for
// `substep`, the board is narrowed to items at a sub-step.
export function showState(activeFilterKeys, view) {
  const state = {}
  for (const row of SHOW_ROWS) {
    state[row.key] = row.key === 'substep' ? view.substep === true : !activeFilterKeys.includes(row.key)
  }
  return state
}

export function activeChips(view, activeFilterKeys, filters = SHOW_FILTERS) {
  const chips = filters
    .filter((f) => activeFilterKeys.includes(f.key) === Boolean(f.offByDefault))
    .map((f) => ({ key: `${HIDE_PREFIX}${f.key}`, label: `${f.offByDefault ? 'Hiding' : 'Showing'} ${f.noun}` }))
  if (view.priorities.length > 0) {
    chips.push({ key: 'priorities', label: `Priority: ${PRIORITIES.filter((p) => view.priorities.includes(p)).join(', ')}` })
  }
  if (view.kinds.length > 0) {
    chips.push({ key: 'kinds', label: `Kind: ${KIND_OPTIONS.filter((k) => view.kinds.includes(k.key)).map((k) => k.label).join(', ')}` })
  }
  if (view.plan != null) chips.push({ key: 'plan', label: `Plan: ${view.plan}` })
  if (view.substep) chips.push({ key: 'substep', label: SUBSTEP_LABEL })
  return chips
}

// What removing a chip does: `{ hide: key }` toggles that hide filter back to
// its default;
// `{ view: patch }` is a boardNarrowing.setBoardView patch. Null for a key no
// chip has.
export function chipPatch(key) {
  if (key.startsWith(HIDE_PREFIX)) return { hide: key.slice(HIDE_PREFIX.length) }
  if (key === 'priorities') return { view: { priorities: [] } }
  if (key === 'kinds') return { view: { kinds: [] } }
  if (key === 'plan') return { view: { plan: null } }
  if (key === 'substep') return { view: { substep: false } }
  return null
}
