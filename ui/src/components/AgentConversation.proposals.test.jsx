// HZ-1055 guardrail 3: a reply's proposed action is data, not code. Its label
// (and every other string in it) renders as plain text, a click sends only
// the fields the item's own route already takes, and a type this screen does
// not know is not shown at all. The real-route journeys (owner click, stale
// refusal, PIN gate) are e2e/tests/08-agent-proposed-actions.spec.js.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, fireEvent, cleanup, screen, within, waitFor } from '@testing-library/react'

vi.mock('../api', () => ({
  createAgentPlan: vi.fn(),
  sendAgentMessage: vi.fn(),
  getAgentTurn: vi.fn(),
  getAgentHistory: vi.fn(),
  startNewAgentConversation: vi.fn(),
  setItemPriority: vi.fn(async () => ({ ok: true })),
  sendItemFeedback: vi.fn(async () => ({ ok: true, queued: true })),
  approveGate: vi.fn(async () => ({ ok: true })),
}))

import * as api from '../api'
import AgentConversation from './AgentConversation'

const PROJECT = { id: 7, name: 'Proposals Co', repos: [] }
const TURN_ID = 't_abcdef123'
const BASIS = { updatedAt: '2026-12-17 10:02:11' }
const EVIL = '<img src=x onerror="window.__pwned=1">'

// The stored thread holds the owner's message, its reply still open: the
// screen reads the turn, with its proposals, from the farm.
beforeEach(() => {
  api.getAgentHistory.mockResolvedValue({ turns: [{ turnId: TURN_ID, text: 'Bump HZ-12', status: 'pending', reply: null, notes: [], changeSetId: null, error: null }], resets: [] })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete window.__pwned
})

function renderWith(proposals) {
  api.getAgentTurn.mockResolvedValue({ turnId: TURN_ID, status: 'done', reply: 'Here is what I would do.', notes: [], changeSetId: null, proposals, error: null })
  render(
    <AgentConversation
      project={PROJECT}
      plan={null}
      pendingSet={null}
      drafting={false}
      fields={{ title: '', outcome: '', metric: '', guardrails: '', repo: '' }}
      onFieldsChange={() => {}}
      onStartDraft={() => {}}
      onCreated={() => {}}
      onPlanChanged={() => {}}
      isOwner
    />,
  )
  return screen.findByRole('region', { name: 'Proposed actions' })
}

test('a label, title and message that look like HTML render as text and run nothing', async () => {
  const card = await renderWith([
    { id: 'p1', type: 'feedback', itemId: 'HZ-12', title: EVIL, message: EVIL, label: EVIL, basis: BASIS },
  ])
  const button = within(card).getByRole('button', { name: EVIL })
  expect(button.textContent).toBe(EVIL)
  expect(card.querySelector('img')).toBeNull()
  expect(within(card).getAllByText(EVIL)).toHaveLength(3)
  expect(window.__pwned).toBeUndefined()
})

test('a click sends only the fields its route takes, plus the basis', async () => {
  const card = await renderWith([
    { id: 'p1', type: 'set_priority', itemId: 'HZ-12', title: 'Export', priority: 'High', fromPriority: 'Medium', label: 'Set priority High', basis: BASIS, url: '/api/admin', pin: '1234', senderJid: 'x' },
    { id: 'p2', type: 'feedback', itemId: 'HZ-12', title: 'Export', message: 'Keep the header row.', label: 'Send feedback', basis: BASIS, target: 'deploy', priority: 'Critical' },
  ])
  fireEvent.click(within(card).getByRole('button', { name: 'Set priority High' }))
  fireEvent.click(within(card).getByRole('button', { name: 'Send feedback' }))

  await waitFor(() => expect(within(card).getAllByRole('status')).toHaveLength(2))
  expect(api.setItemPriority.mock.calls).toEqual([['HZ-12', 'High', { ifUpdatedAt: BASIS.updatedAt }]])
  expect(api.sendItemFeedback.mock.calls).toEqual([['HZ-12', 'Keep the header row.', { ifUpdatedAt: BASIS.updatedAt }]])
  expect(within(card).getByText(/^Priority is High · set by you at/)).toBeTruthy()
})

test('a proposal of a type this screen does not know is not shown', async () => {
  const card = await renderWith([
    { id: 'p1', type: 'approve_gate', itemId: 'HZ-12', label: 'Approve it now', basis: BASIS },
    { id: 'p2', type: 'constructor', itemId: 'HZ-12', label: 'Prototype key', basis: BASIS },
    { id: 'p3', type: 'set_priority', itemId: 'HZ-12', priority: 'Low', label: 'Set priority Low', basis: BASIS },
  ])
  expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['Set priority Low'])
  expect(within(card).queryByText('Approve it now')).toBeNull()
  expect(within(card).queryByText('Prototype key')).toBeNull()
})

test('the route’s refusal shows on the row and the button stays locked', async () => {
  api.setItemPriority.mockRejectedValueOnce(Object.assign(new Error('item_changed'), { status: 409 }))
  const card = await renderWith([{ id: 'p1', type: 'set_priority', itemId: 'HZ-12', priority: 'High', label: 'Set priority High', basis: BASIS }])
  fireEvent.click(within(card).getByRole('button', { name: 'Set priority High' }))

  const alert = await within(card).findByRole('alert')
  expect(alert.textContent).toBe('Not done: the server refused it. HZ-12 is unchanged. HZ-12 changed after this was proposed')
  expect(within(card).getByRole('button', { name: 'Set priority High' }).disabled).toBe(true)
})

test('a gate offer opens that gate’s own approval and approves from the offered step', async () => {
  const card = await renderWith([
    { id: 'p1', type: 'open_gate', itemId: 'HZ-21', title: 'Filters', stepKey: 'change.approve-design', gateLabel: 'Approve design', label: 'Open approval…', basis: { ...BASIS, stepKey: 'change.approve-design' } },
  ])
  fireEvent.click(within(card).getByRole('button', { name: 'Open approval…' }))
  const dialog = screen.getByRole('alertdialog', { name: 'Approve this gate?' })
  expect(dialog.textContent).toContain('HZ-21 · Approve design')
  expect(api.approveGate).not.toHaveBeenCalled()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }))

  await waitFor(() => expect(api.approveGate.mock.calls).toEqual([['HZ-21', '', { from: 'change.approve-design' }]]))
  expect(await within(card).findByText(/^Approved · by you at/)).toBeTruthy()
})

test('the owner’s own click rebases the reply’s other proposals for that item, so they are not refused as stale', async () => {
  api.setItemPriority.mockResolvedValueOnce({ ok: true, updatedAt: '2026-12-17 10:05:00' })
  const card = await renderWith([
    { id: 'p1', type: 'set_priority', itemId: 'HZ-12', priority: 'High', label: 'Set priority High', basis: BASIS },
    { id: 'p2', type: 'feedback', itemId: 'HZ-12', message: 'Keep the header row.', label: 'Send feedback', basis: BASIS },
    { id: 'p3', type: 'feedback', itemId: 'HZ-13', message: 'Another item.', label: 'Send feedback', basis: BASIS },
  ])
  fireEvent.click(within(card).getByRole('button', { name: 'Set priority High' }))
  await within(card).findByText(/^Priority is High/)
  for (const button of within(card).getAllByRole('button', { name: 'Send feedback' })) fireEvent.click(button)

  await waitFor(() => expect(api.sendItemFeedback).toHaveBeenCalledTimes(2))
  expect(api.sendItemFeedback.mock.calls).toEqual([
    ['HZ-12', 'Keep the header row.', { ifUpdatedAt: '2026-12-17 10:05:00' }],
    ['HZ-13', 'Another item.', { ifUpdatedAt: BASIS.updatedAt }],
  ])
})
