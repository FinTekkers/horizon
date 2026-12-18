// HZ-1060: New conversation on the Agent screen. A reset the farm accepted
// puts a marker after the earlier turns and before the next one, in that
// order after a remount from sessionStorage too; the earlier turns stay. A
// refused reset shows why and leaves no marker.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, fireEvent, cleanup, screen, waitFor, within } from '@testing-library/react'

vi.mock('../api', () => ({
  createAgentPlan: vi.fn(),
  getAgentTurn: vi.fn(async (_projectId, turnId) => ({ turnId, status: 'done', reply: `Reply to ${turnId}.`, notes: [], changeSetId: null, error: null, rolledOverAt: null })),
  sendAgentMessage: vi.fn(async () => ({ turnId: 't_new001', status: 'pending' })),
  startNewAgentConversation: vi.fn(),
}))

import AgentConversation from './AgentConversation'
import { sendAgentMessage, startNewAgentConversation } from '../api'

const PROJECT = { id: 7, name: 'Horizon', repos: [] }
const FIELDS = { title: '', outcome: '', metric: '', guardrails: '', repo: '' }
const noop = () => {}
const EARLIER = [
  { kind: 'turn', turnId: 't_old001', text: 'What is blocked right now?' },
  { kind: 'turn', turnId: 't_old002', text: 'Send HZ-2044 back.' },
]

beforeEach(() => {
  sessionStorage.clear()
  sessionStorage.setItem(`horizon.agent.${PROJECT.id}`, JSON.stringify(EARLIER))
  vi.mocked(startNewAgentConversation).mockReset()
  vi.mocked(sendAgentMessage).mockClear()
})
afterEach(cleanup)

const mount = () =>
  render(
    <AgentConversation
      project={PROJECT}
      plan={null}
      pendingSet={null}
      drafting={false}
      fields={FIELDS}
      onFieldsChange={noop}
      onStartDraft={noop}
      onCreated={noop}
      onPlanChanged={noop}
      isOwner
    />,
  )

const marker = () => screen.queryByRole('separator', { name: /^New conversation/ })
const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

async function startOver() {
  await screen.findByText('Reply to t_old002.')
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  const dialog = screen.getByRole('dialog', { name: 'Start a new conversation?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Start new conversation' }))
}

function assertOrder() {
  const [oldOne, oldTwo, newTurn] = ['What is blocked right now?', 'Send HZ-2044 back.', 'Which items wait on me?'].map((t) => screen.getByText(t))
  const mark = marker()
  expect(mark).not.toBeNull()
  expect(before(oldOne, oldTwo)).toBe(true)
  expect(before(oldTwo, mark)).toBe(true)
  expect(before(mark, newTurn)).toBe(true)
}

test('metric 2: old turns, then the marker, then the next turn — and the same after a remount', async () => {
  vi.mocked(startNewAgentConversation).mockResolvedValue({ projectId: PROJECT.id, resetAt: 1766052000.12 })
  mount()
  await startOver()

  await waitFor(() => expect(marker()).not.toBeNull())
  expect(startNewAgentConversation).toHaveBeenCalledWith(PROJECT.id)
  // The earlier turns stay on the page, out of the agent's memory.
  expect(screen.getByLabelText(/^Earlier conversation/).textContent).toContain('What is blocked right now?')
  expect(screen.getByRole('button', { name: 'New conversation' }).disabled).toBe(true)

  fireEvent.change(screen.getByLabelText('Message the agent'), { target: { value: 'Which items wait on me?' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('Reply to t_new001.')
  assertOrder()

  cleanup()
  mount()
  await screen.findByText('Reply to t_new001.')
  assertOrder()
  expect(screen.getAllByRole('separator', { name: /^New conversation/ })).toHaveLength(1)
})

test('metric 2: a refused reset says the conversation was not reset and leaves no marker, even after a remount', async () => {
  vi.mocked(startNewAgentConversation).mockRejectedValue(Object.assign(new Error('farm unavailable'), { status: 503 }))
  mount()
  await startOver()

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('The conversation was not reset.')
  expect(alert.textContent).toContain('The project agent is not running right now.')
  expect(marker()).toBeNull()
  expect(screen.queryByRole('separator')).toBeNull()
  expect(screen.getByText('What is blocked right now?')).toBeTruthy()

  cleanup()
  mount()
  await screen.findByText('Reply to t_old002.')
  expect(screen.queryByRole('separator')).toBeNull()
})
