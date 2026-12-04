// HZ-988 metric 4 and guardrail 4: the Revisions panel lists a Plan's
// revisions newest first, each with its author, time and the fields it
// changed, old and new; revision 1 is the first revision, with no diff. A
// Plan with no revisions — every Plan from before this item — shows the
// empty state and offers Record revision 1, which sends {} and re-reads.

import { afterEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen, within, fireEvent } from '@testing-library/react'

const api = vi.hoisted(() => ({ getPlanRevisions: vi.fn(), createPlanRevision: vi.fn() }))
vi.mock('../api', () => api)

import PlanRevisions from './PlanRevisions'
import { lineDiff } from '../../../domain/js/planRevision.js'

afterEach(() => {
  cleanup()
  api.getPlanRevisions.mockReset()
  api.createPlanRevision.mockReset()
})

const ITEM = { id: 'PL-7', kind: 'plan' }
const R1 = {
  revision: 1,
  outcome: 'Reports ready by the next morning.',
  changes: ['Ledger close snapshot table', 'Nightly CSV export job'],
  metric: '1. Stored by 09:00 on day D+1.',
  guardrails: 'No manual export step.',
  diff: {},
  createdBy: 'Plan Owner',
  createdAt: '2026-11-27 16:30:00',
}
const R2 = {
  ...R1,
  revision: 2,
  outcome: 'Reports ready within 5 minutes of the close.',
  diff: { outcome: { old: R1.outcome, new: 'Reports ready within 5 minutes of the close.' } },
  createdBy: 'PM agent',
  createdAt: '2026-11-28 09:15:00',
}
const R3 = {
  ...R2,
  revision: 3,
  changes: ['Ledger close snapshot table', 'Report builder reads the close snapshot'],
  diff: { changes: { old: R1.changes, new: ['Ledger close snapshot table', 'Report builder reads the close snapshot'] } },
  createdBy: 'Dana Reviewer',
  createdAt: '2026-12-01 10:42:00',
}

const rows = () => within(screen.getByRole('list', { name: 'Plan revisions' })).getAllByRole('listitem').filter((li) => li.matches('.plan-revisions__item'))

test('three revisions render newest first, each with its author, time and field diff; r1 is the first revision', async () => {
  api.getPlanRevisions.mockResolvedValue([R3, R2, R1])
  render(<PlanRevisions item={ITEM} />)
  await screen.findByRole('list', { name: 'Plan revisions' })
  const [third, second, first] = rows()
  expect(rows().map((li) => li.querySelector('.plan-revisions__num').textContent)).toEqual(['r3', 'r2', 'r1'])

  const r3 = within(third)
  expect(r3.getByText('Dana Reviewer')).toBeTruthy()
  expect(third.querySelector('time').getAttribute('dateTime')).toBe(R3.createdAt)
  expect(third.querySelector('time').textContent).toMatch(/2026/)
  expect(r3.getAllByText('Changes list').length).toBeGreaterThan(0)
  expect(r3.getByText('against r2')).toBeTruthy()
  expect(r3.getByText('Nightly CSV export job').closest('del')).toBeTruthy()
  expect(r3.getByText('Report builder reads the close snapshot').closest('ins')).toBeTruthy()
  expect(r3.getByText('Ledger close snapshot table').closest('del, ins')).toBeNull()

  const r2 = within(second)
  expect(r2.getByText('PM agent')).toBeTruthy()
  expect(second.querySelector('time').getAttribute('dateTime')).toBe(R2.createdAt)
  expect(r2.getAllByText('Outcome').length).toBeGreaterThan(0)
  expect(r2.getByText('against r1')).toBeTruthy()
  expect(r2.getByText(R1.outcome).closest('del')).toBeTruthy()
  expect(r2.getByText(R2.outcome).closest('ins')).toBeTruthy()

  const r1 = within(first)
  expect(r1.getByText('Plan Owner')).toBeTruthy()
  expect(first.querySelector('time').getAttribute('dateTime')).toBe(R1.createdAt)
  expect(r1.getByText('First revision · 4 fields recorded')).toBeTruthy()
  expect(r1.getByText(/It has no diff/)).toBeTruthy()
  expect(first.querySelectorAll('del, ins')).toHaveLength(0)
  for (const label of ['Outcome', 'Changes list', 'Metric', 'Guardrails']) expect(r1.getByText(label)).toBeTruthy()
})

test('a Plan with no revisions shows the empty state and Record revision 1, which records {} and re-reads', async () => {
  api.getPlanRevisions.mockResolvedValueOnce([]).mockResolvedValueOnce([R1])
  api.createPlanRevision.mockResolvedValue({ created: true, revision: 1 })
  render(<PlanRevisions item={ITEM} />)
  expect(await screen.findByText('No revisions yet')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Record revision 1' }))
  expect(await screen.findByText('Revision 1 recorded. No item was edited.')).toBeTruthy()
  expect(api.createPlanRevision).toHaveBeenCalledWith('PL-7', {})
  expect(await screen.findByText('First revision · 4 fields recorded')).toBeTruthy()
  expect(api.getPlanRevisions).toHaveBeenCalledTimes(2)
})

test('a failed read says so and offers Try again', async () => {
  api.getPlanRevisions.mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValueOnce([R1])
  render(<PlanRevisions item={ITEM} />)
  expect(await screen.findByText(/revisions could not be loaded/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('First revision · 4 fields recorded')).toBeTruthy()
})

test('lineDiff keeps shared lines once and marks removed and added ones in order', () => {
  expect(lineDiff(['a', 'b', 'c'], ['a', 'c', 'd'])).toEqual([
    { op: 'eq', text: 'a' },
    { op: 'del', text: 'b' },
    { op: 'eq', text: 'c' },
    { op: 'add', text: 'd' },
  ])
})
