// HZ-990 metric 5: the approval dialog shows the set's content-loss flags
// (HZ-989) before the PIN field accepts input — disabled while the set loads,
// disabled when it fails to load, and disabled until the owner ticks that they
// have read the flags. Then one PIN approves and applies; a wrong PIN applies
// nothing. The panel's Retry applies what is left with no PIN.

import { afterEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen, within, fireEvent, waitFor } from '@testing-library/react'

const api = vi.hoisted(() => ({
  getChangeSet: vi.fn(),
  getPlanChangeSets: vi.fn(),
  approveChangeSet: vi.fn(),
  applyChangeSet: vi.fn(),
}))
vi.mock('../api', () => api)

import ChangeSetPanel, { ChangeSetDialog } from './ChangeSetDialog'

afterEach(() => {
  cleanup()
  for (const fn of Object.values(api)) fn.mockReset()
})

const HASH = 'a41f'.padEnd(60, '0') + '9c02'
const SET = {
  planId: 'PL-981',
  revision: 3,
  setHash: HASH,
  latest: true,
  lines: [
    { key: '0:edit:HZ-990', type: 'edit', item: 'HZ-990', title: 'One-PIN approval', fields: ['metric'], target: null },
    { key: '1:edit:HZ-989', type: 'edit', item: 'HZ-989', title: 'Flag content loss', fields: ['guardrails'], target: null },
    { key: '2:edit:HZ-986', type: 'edit', item: 'HZ-986', title: 'Plan inventory', fields: ['desc'], target: null },
    { key: '3:send_back:HZ-986', type: 'send_back', item: 'HZ-986', title: 'Plan inventory', fields: [], target: 'Draft implementation plan' },
    { key: '4:follow_up:HZ-984', type: 'follow_up', item: 'HZ-984', title: 'Golden cases', fields: [], target: null },
    { key: '5:edit:HZ-983', type: 'edit', item: 'HZ-983', title: 'Gate panel', fields: ['metric'], target: null },
  ],
  flags: [{ item: 'HZ-989', field: 'guardrails', kind: 'reference' }],
  handEdited: ['HZ-986'],
  leftForLater: 0,
  ttlMinutes: 15,
  approval: null,
  result: null,
}
const RESULT = { steps: [], applied: ['HZ-990'], skipped: [], failed: [], done: true }

const pinField = () => screen.getByLabelText('Gate PIN')
const renderDialog = (props = {}) => {
  const onApplied = vi.fn()
  const onClose = vi.fn()
  render(<ChangeSetDialog planId="PL-981" setHash={HASH} onApplied={onApplied} onClose={onClose} {...props} />)
  return { onApplied, onClose }
}

test('the PIN field is disabled while the set loads; the flags are on screen before it takes input', async () => {
  let resolve
  api.getChangeSet.mockReturnValue(new Promise((r) => (resolve = r)))
  renderDialog()
  expect(screen.getByRole('dialog', { name: 'Approve change set' })).toBeTruthy()
  expect(pinField().disabled).toBe(true)
  expect(screen.queryByRole('region', { name: 'Content-loss flags' })).toBeNull()

  resolve(SET)
  const flags = await screen.findByRole('region', { name: 'Content-loss flags' })
  expect(within(flags).getByText(/guardrails loses a reference value/)).toBeTruthy()
  const lines = within(screen.getByRole('list', { name: 'Changes' })).getAllByRole('listitem')
  expect(lines).toHaveLength(6)
  expect(within(lines[1]).getByText('Content loss: guardrails loses a reference value')).toBeTruthy()
  expect(within(lines[2]).getByText(/Will be skipped/)).toBeTruthy()
  expect(pinField().disabled).toBe(true)

  fireEvent.click(screen.getByRole('checkbox', { name: 'I have read the 1 content-loss flag' }))
  expect(pinField().disabled).toBe(false)
  expect(screen.getByRole('region', { name: 'Content-loss flags' })).toBeTruthy()
  // The skipped item's two lines are not counted.
  expect(screen.getByRole('button', { name: 'Apply 4 changes' })).toBeTruthy()
  expect(screen.getByText('This PIN applies this one set, once. It is never a standing approval.')).toBeTruthy()
  expect(screen.getByText('If the set is not applied within 15 min, the approval expires.')).toBeTruthy()
})

test('when the set cannot be loaded the PIN stays disabled and an error shows', async () => {
  api.getChangeSet.mockRejectedValue(new Error('network'))
  renderDialog()
  expect((await screen.findByRole('alert')).textContent).toMatch(/content-loss flags could not be loaded/)
  expect(pinField().disabled).toBe(true)
  expect(screen.getByRole('button', { name: /^Apply/ }).disabled).toBe(true)
})

test('one PIN approves exactly this set at its revision, then the set is applied with no second PIN', async () => {
  api.getChangeSet.mockResolvedValue({ ...SET, flags: [] })
  api.approveChangeSet.mockResolvedValue({ approval: { id: 1 } })
  api.applyChangeSet.mockResolvedValue(RESULT)
  const { onApplied } = renderDialog()
  await screen.findByText('No content-loss flags in this set.')
  expect(screen.queryByRole('checkbox')).toBeNull()
  fireEvent.change(pinField(), { target: { value: '4821' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply 4 changes' }))
  await waitFor(() => expect(onApplied).toHaveBeenCalledWith({ result: RESULT, error: null }))
  expect(api.approveChangeSet).toHaveBeenCalledWith('PL-981', HASH, { revision: 3, pin: '4821' })
  expect(api.applyChangeSet).toHaveBeenCalledWith('PL-981', HASH)
})

test('a wrong PIN says so and applies nothing', async () => {
  api.getChangeSet.mockResolvedValue({ ...SET, flags: [] })
  api.approveChangeSet.mockRejectedValue(new Error('human_gate_key_required'))
  const { onApplied } = renderDialog()
  await screen.findByText('No content-loss flags in this set.')
  fireEvent.change(pinField(), { target: { value: '0000' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply 4 changes' }))
  expect((await screen.findByRole('alert')).textContent).toBe('PIN incorrect. Nothing was approved.')
  expect(api.applyChangeSet).not.toHaveBeenCalled()
  expect(onApplied).not.toHaveBeenCalled()
  expect(pinField().value).toBe('')
})

test('after a partial failure the panel offers Retry, which applies the rest with no PIN', async () => {
  const stopped = {
    ...SET,
    approval: { state: 'live', mine: true, approver: 'Owner', approvedAt: '2026-12-04T10:21:00Z', expiresAt: '2026-12-04T10:36:00Z' },
    result: {
      steps: [
        { key: '0:edit:HZ-990', type: 'edit', item: 'HZ-990', status: 'done', detail: null, childId: null },
        { key: '1:edit:HZ-989', type: 'edit', item: 'HZ-989', status: 'failed', detail: 'GitHub returned 502', childId: null },
        { key: '4:follow_up:HZ-984', type: 'follow_up', item: 'HZ-984', status: 'pending', detail: null, childId: null },
      ],
      done: false,
    },
  }
  api.getPlanChangeSets.mockResolvedValue([{ contentHash: HASH }])
  api.getChangeSet.mockResolvedValue(stopped)
  api.applyChangeSet.mockResolvedValue(RESULT)
  render(<ChangeSetPanel planId="PL-981" refreshKey={3} />)
  const result = await screen.findByRole('list', { name: 'Apply result' })
  expect(within(result).getByText(/GitHub returned 502/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Review change set' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry remaining 2' }))
  await waitFor(() => expect(api.applyChangeSet).toHaveBeenCalledWith('PL-981', HASH))
  expect(api.approveChangeSet).not.toHaveBeenCalled()
})
