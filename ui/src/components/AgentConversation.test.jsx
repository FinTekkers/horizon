// HZ-1057: a failed Agent-screen turn names its stored cause, and a No reply
// turn offers Retry once.
//   metric 1  each cause code shows its own message and code;
//   metric 2  no failed turn shows the generic "the agent hit an error";
//   metric 4  one Retry click sends the same text as a new turn and calls no
//             action route; a second click sends nothing;
//   guardrail 3  a turn stored before HZ-1057 (no code) shows its own text.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen, within, fireEvent, waitFor } from '@testing-library/react'

const api = vi.hoisted(() => ({
  createAgentPlan: vi.fn(),
  getAgentTurn: vi.fn(),
  sendAgentMessage: vi.fn(),
}))
vi.mock('../api', () => api)

import AgentConversation from './AgentConversation'
import { CAUSE_MESSAGES } from '../domain/agentTurnCauses'

const PROJECT = { id: 7, name: 'Lantern Labs', repos: [] }
const CODES = ['agent_not_running', 'snapshot_timeout', 'model_error', 'invalid_reply', 'no_reply']
const GENERIC = /the agent hit an error/i
const STORED_TEXT = {
  agent_not_running: 'the project agent is not running; nothing was changed',
  snapshot_timeout: 'the project snapshot timed out; nothing was changed',
  model_error: 'the model returned an error; nothing was changed',
  invalid_reply: "the agent's answer could not be read; nothing was changed",
  no_reply: 'no reply within 600 s; nothing was changed',
}

const failed = (turnId, errorCode, error = STORED_TEXT[errorCode]) => ({ turnId, projectId: PROJECT.id, status: 'failed', reply: null, notes: [], changeSetId: null, error, errorCode })
const pending = (turnId) => ({ turnId, projectId: PROJECT.id, status: 'pending', reply: null, notes: [], changeSetId: null, error: null, errorCode: null })

function seed(entries) {
  sessionStorage.setItem(`horizon.agent.${PROJECT.id}`, JSON.stringify(entries.map(([turnId, text]) => ({ kind: 'turn', turnId, text }))))
}

function serve(turns) {
  api.getAgentTurn.mockImplementation((projectId, turnId) => Promise.resolve(turns[turnId] ?? pending(turnId)))
}

function show({ isOwner = true } = {}) {
  return render(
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
      isOwner={isOwner}
    />,
  )
}

beforeEach(() => sessionStorage.clear())
afterEach(() => {
  cleanup()
  for (const fn of Object.values(api)) fn.mockReset()
})

test.each(CODES)('metric 1: a turn failed with %s shows its own message, its code and Nothing was changed', async (code) => {
  seed([['t_aaaaaa1', 'Why did the check fail on LL-214?']])
  serve({ t_aaaaaa1: failed('t_aaaaaa1', code) })
  show()

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText(CAUSE_MESSAGES[code].title)).toBeTruthy()
  expect(within(alert).getByText(CAUSE_MESSAGES[code].text)).toBeTruthy()
  expect(within(alert).getByText(code)).toBeTruthy()
  expect(within(alert).getByText('Nothing was changed.')).toBeTruthy()
  expect(alert.textContent).not.toMatch(GENERIC)
  // Only no_reply reads as No reply and offers Retry.
  if (code === 'no_reply') {
    expect(within(alert).getByText(/^No reply/)).toBeTruthy()
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy()
  } else {
    expect(within(alert).queryByText(/^No reply/)).toBeNull()
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull()
  }
})

test('metric 1: the five codes have five different messages', () => {
  expect(Object.keys(CAUSE_MESSAGES).sort()).toEqual([...CODES].sort())
  expect(new Set(CODES.map((c) => CAUSE_MESSAGES[c].title)).size).toBe(5)
})

test('metric 2: fifty failed turns, ten per cause, show no generic error text', async () => {
  const entries = []
  const turns = {}
  for (let i = 0; i < 50; i++) {
    const turnId = `t_fifty${String(i).padStart(3, '0')}`
    entries.push([turnId, `message ${i}`])
    turns[turnId] = failed(turnId, CODES[i % 5])
  }
  seed(entries)
  serve(turns)
  const { container } = show()

  await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(50))
  expect(container.textContent).not.toMatch(GENERIC)
  for (const code of CODES) expect(screen.getAllByText(CAUSE_MESSAGES[code].title)).toHaveLength(10)
})

test('guardrail 3: a failed turn stored before HZ-1057, with no code, still shows its own text', async () => {
  seed([['t_legacy1', 'From before']])
  serve({ t_legacy1: { turnId: 't_legacy1', projectId: PROJECT.id, status: 'failed', reply: null, notes: [], changeSetId: null, error: 'no reply within 600s — the project agent is not running' } })
  show()

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('No reply: no reply within 600s — the project agent is not running.')
  expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull()
})

test('metric 4: one Retry click sends the same text as a new turn and calls no action route', async () => {
  seed([['t_failed01', 'Why did the check fail on LL-214?']])
  serve({ t_failed01: failed('t_failed01', 'no_reply') })
  api.sendAgentMessage.mockResolvedValue({ turnId: 't_retry001', projectId: PROJECT.id, status: 'pending' })
  show()

  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

  await waitFor(() => expect(api.getAgentTurn).toHaveBeenCalledWith(PROJECT.id, 't_retry001'))
  expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
  expect(api.sendAgentMessage).toHaveBeenCalledWith(PROJECT.id, 'Why did the check fail on LL-214?')
  expect(api.createAgentPlan).not.toHaveBeenCalled()
  // The failed turn stays, marked Retried below; the new bubble is labelled Retry.
  expect(screen.getByRole('alert').textContent).toMatch(/Retried below/)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getAllByText('Why did the check fail on LL-214?', { selector: '.msg__body' })).toHaveLength(2)
  const stored = JSON.parse(sessionStorage.getItem(`horizon.agent.${PROJECT.id}`))
  expect(stored.map((e) => [e.turnId, e.retried ?? null, e.retryOf ?? null])).toEqual([
    ['t_failed01', true, null],
    ['t_retry001', null, 't_failed01'],
  ])
})

test('metric 4: a double-click on Retry sends once', async () => {
  seed([['t_failed02', 'What is blocked right now?']])
  serve({ t_failed02: failed('t_failed02', 'no_reply') })
  let answer
  api.sendAgentMessage.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  show()

  const button = await screen.findByRole('button', { name: 'Retry' })
  fireEvent.click(button)
  fireEvent.click(button)
  answer({ turnId: 't_retry002', projectId: PROJECT.id, status: 'pending' })

  await waitFor(() => expect(api.getAgentTurn).toHaveBeenCalledWith(PROJECT.id, 't_retry002'))
  expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
})

test('a non-owner sees no Retry', async () => {
  seed([['t_failed03', 'Anything?']])
  serve({ t_failed03: failed('t_failed03', 'no_reply') })
  show({ isOwner: false })

  const alert = await screen.findByRole('alert')
  expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull()
})
