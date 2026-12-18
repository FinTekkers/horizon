// HZ-1061: the Agent screen's thread comes from the server's stored history.
// On mount every horizon.agent.* key older builds wrote is removed and none
// is ever written; a thread still loading for project A never renders once
// the screen shows project B.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'

vi.mock('../api', () => ({
  createAgentPlan: vi.fn(),
  getAgentHistory: vi.fn(),
  getAgentTurn: vi.fn(),
  sendAgentMessage: vi.fn(),
}))
vi.mock('./ChangeSetDialog', () => ({ ChangeSetDialog: () => null }))

import { getAgentHistory, getAgentTurn, sendAgentMessage } from '../api'
import AgentConversation from './AgentConversation'

const FIELDS = { title: '', outcome: '', metric: '', guardrails: '', repo: '' }
const view = (project) => (
  <AgentConversation
    project={project}
    plan={null}
    pendingSet={null}
    drafting={false}
    fields={FIELDS}
    onFieldsChange={() => {}}
    onStartDraft={() => {}}
    onCreated={() => {}}
    onPlanChanged={() => {}}
    isOwner
  />
)
const turn = (turnId, text, reply) => ({ turnId, text, status: 'done', reply, notes: [], changeSetId: null, error: null, at: '2026-12-18 10:00:00' })
const A = { id: 1, name: 'Alpha', repos: [] }
const B = { id: 2, name: 'Bravo', repos: [] }

beforeEach(() => {
  sessionStorage.clear()
  getAgentTurn.mockReset()
  sendAgentMessage.mockReset()
  getAgentHistory.mockReset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('mount removes every horizon.agent.* key, keeps other keys, and never calls sessionStorage.setItem', async () => {
  sessionStorage.setItem('horizon.agent.1', '[{"kind":"turn","turnId":"t_old001","text":"old"}]')
  sessionStorage.setItem('horizon.agent.7', '[]')
  sessionStorage.setItem('horizon.other', 'keep')
  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  getAgentHistory.mockResolvedValue({ turns: [turn('t_hist0001', 'Stored question', 'Stored answer')] })

  render(view(A))

  expect(await screen.findByText('Stored question')).toBeTruthy()
  expect(screen.getByText('Stored answer')).toBeTruthy()
  expect(screen.queryByText('old')).toBeNull()
  expect(Object.keys(sessionStorage).filter((k) => k.startsWith('horizon.agent.'))).toEqual([])
  expect(sessionStorage.getItem('horizon.other')).toBe('keep')
  expect(setItem).not.toHaveBeenCalled()
  expect(getAgentHistory).toHaveBeenCalledWith(1)
})

test('switching from project A to B before A’s history resolves never renders A’s turns under B', async () => {
  let resolveA
  getAgentHistory.mockImplementation((projectId) =>
    projectId === 1 ? new Promise((resolve) => (resolveA = resolve)) : Promise.resolve({ turns: [turn('t_bravo001', 'Bravo question', 'Bravo answer')] }),
  )
  const { rerender } = render(view(A))
  rerender(view(B))
  expect(await screen.findByText('Bravo question')).toBeTruthy()

  await act(async () => resolveA({ turns: [turn('t_alpha001', 'Alpha secret question', 'Alpha secret answer')] }))

  expect(screen.queryByText('Alpha secret question')).toBeNull()
  expect(screen.queryByText('Alpha secret answer')).toBeNull()
  expect(screen.getByText('Bravo question')).toBeTruthy()
})

test('a failed history read shows an error, not an empty thread that looks real', async () => {
  getAgentHistory.mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }))
  render(view(A))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be loaded/)
})
