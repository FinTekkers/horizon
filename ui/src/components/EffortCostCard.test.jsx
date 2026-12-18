// HZ-1047: the Effort & cost card words an item's cost by formatCostOf — a
// dollar figure when every agent run was priced, "cost unknown" (with a note)
// when tokens were counted but some agent run had no price, and "cost not
// recorded" when nothing was recorded at all.

import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'

vi.mock('../api', () => ({ getItemStats: vi.fn() }))

import EffortCostCard from './EffortCostCard'

afterEach(() => cleanup())

const NOTE = 'Some runs used a provider with no price, so the total cost is unknown.'
const ITEM = { id: 'EC-1', cursor: 16, abandoned_at: null }
const NONE = { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, tokens: null, cost_usd: null }

function usage(cost_usd, input_tokens, output_tokens) {
  return { input_tokens, output_tokens, cache_read_tokens: 0, cache_write_tokens: 0, tokens: input_tokens + output_tokens, cost_usd }
}

function stats({ totals, implementation, phases }) {
  return {
    closed_at: '2026-12-18T10:00:00Z',
    totals: { ...totals, turns: null },
    implementation: { ...implementation, turns: 3, attempts: 1, fix_rounds: 0, wall_ms: 60_000 },
    phases,
    time: { elapsed_ms: 3_600_000, agent_ms: 60_000, waiting_ms: 0, checks_deploy_ms: 0, queued_ms: 0 },
    clarification: { none: true, review_cycles: 1 },
  }
}

async function renderCard(data) {
  render(<EffortCostCard item={ITEM} load={async () => ({ visible: true, stats: data })} />)
  return screen.findByRole('region', { name: 'Whole item' })
}

const costOf = (section) => within(section).getByText('Cost').nextElementSibling

test('an item with a priced and an unpriced run reads "cost unknown", with the note, and keeps its tokens', async () => {
  const whole = await renderCard(
    stats({
      totals: usage(null, 8000 + 1000, 600 + 600),
      implementation: usage(null, 8000, 600),
      phases: [
        { phase: 'Shape', ...usage(1.25, 500, 100) },
        { phase: 'Build', ...usage(null, 8000, 600) },
      ],
    }),
  )

  expect(costOf(whole).textContent).toBe('cost unknown')
  expect(costOf(whole).className).toBe('effort-card__unknown')
  expect(within(whole).getByText(NOTE)).toBeTruthy()
  expect(within(whole).getByText('Input tokens').nextElementSibling.textContent).toBe('9,000')
  expect(within(whole).getByText('Build').nextElementSibling.textContent).toBe('cost unknown · 8.6K tokens')
  expect(within(whole).getByText('Shape').nextElementSibling.textContent).toBe('$1.25 · 600 tokens')
  const impl = screen.getByRole('region', { name: 'Implementation' })
  expect(costOf(impl).textContent).toBe('cost unknown')
  expect(within(impl).queryByText(NOTE)).toBeNull()
})

test('a fully priced item still reads "$2.00" and shows no note', async () => {
  const whole = await renderCard(
    stats({ totals: usage(2, 1000, 200), implementation: usage(0.75, 400, 50), phases: [{ phase: 'Shape', ...usage(1.25, 600, 150) }] }),
  )

  expect(costOf(whole).textContent).toBe('$2.00')
  expect(costOf(whole).className).toBe('')
  expect(screen.queryByText(NOTE)).toBeNull()
})

test('an item with no recorded runs still reads "cost not recorded"', async () => {
  const whole = await renderCard(stats({ totals: NONE, implementation: NONE, phases: [{ phase: 'Shape', ...NONE }] }))

  expect(costOf(whole).textContent).toBe('cost not recorded')
  expect(screen.queryByText(NOTE)).toBeNull()
  expect(within(whole).getByText('Shape').nextElementSibling.textContent).toBe('none recorded')
})

test('an item whose only agent run reported no usage at all reads "cost not recorded", not "cost unknown"', async () => {
  // Flag 2: an all-NULL agent row (a call that raised) gives a null cost and
  // null tokens — nothing was recorded, so the wording stays as today.
  const whole = await renderCard(stats({ totals: NONE, implementation: NONE, phases: [] }))

  expect(costOf(whole).textContent).toBe('cost not recorded')
  expect(screen.queryByText(/cost unknown/)).toBeNull()
})
