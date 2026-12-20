// HZ-1059: the Agent screen composer states the 20,000-character limit. A live
// count shows on desktop and on the phone, a message over the limit is refused
// before it is sent and names the limit, and a server refusal shows its own
// sentence or the server's short stated reason, never a raw error.
//
// HZ-1060: New conversation on the Agent screen. A reset the farm accepted
// puts a marker after the earlier turns and before the next one, in that
// order after a remount from the stored history too; the earlier turns stay.
// A refused reset shows why and leaves no marker.
//
// HZ-1061: the thread comes from the server's stored history. On mount every
// horizon.agent.* key older builds wrote is removed and none is ever written;
// a thread still loading for project A never renders once the screen shows
// project B.
//
// HZ-1057: a failed turn names its stored cause, and a No reply turn offers
// Retry once.
//   metric 1  each cause code shows its own message and code;
//   metric 2  no failed turn shows the generic "the agent hit an error";
//   metric 4  one Retry click sends the same text as a new turn and calls no
//             action route; a second click sends nothing;
//   guardrail 3  a turn stored before HZ-1057 (no code) shows its own text.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react'

const api = vi.hoisted(() => ({
  sendAgentMessage: vi.fn(),
  getAgentTurn: vi.fn(),
  createAgentPlan: vi.fn(),
  startNewAgentConversation: vi.fn(),
  getAgentHistory: vi.fn(),
}))
vi.mock('../api', () => api)
vi.mock('./ChangeSetDialog', () => ({ ChangeSetDialog: () => null }))

import AgentConversation from './AgentConversation'
import { CAUSE_MESSAGES } from '../domain/agentTurnCauses'

beforeEach(() => {
  api.getAgentHistory.mockResolvedValue({ turns: [] })
})
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  for (const fn of Object.values(api)) fn.mockReset()
  vi.restoreAllMocks()
})

const FIELDS = { title: '', outcome: '', metric: '', guardrails: '', repo: '' }
const NOT_SENT = 'The message was not sent.'

function renderComposer({ compact = false } = {}) {
  render(
    <AgentConversation
      project={{ id: 7, name: 'Sample Shop', repos: [] }}
      plan={null}
      pendingSet={null}
      drafting={false}
      fields={FIELDS}
      onFieldsChange={() => {}}
      onStartDraft={() => {}}
      onCreated={() => {}}
      onPlanChanged={() => {}}
      isOwner
      compact={compact}
    />,
  )
  return screen.getByLabelText('Message the agent')
}

const type = (box, value) => fireEvent.change(box, { target: { value } })
const sendButton = () => screen.getByRole('button', { name: 'Send' })
const count = (text) => screen.getByText(text, { selector: '.compose__count' })

async function refusedWith(err, text = 'Move SS-219 ahead of SS-214 please.') {
  api.sendAgentMessage.mockRejectedValue(err)
  const box = renderComposer()
  type(box, text)
  fireEvent.click(sendButton())
  return screen.findByText((_, el) => el.classList?.contains('banner--error'))
}

// ---- metric 2: the limit and a live count ----

test('the count shows 0 / 20,000 and updates as text is typed and pasted', () => {
  const box = renderComposer()
  expect(count('0 / 20,000')).toBeTruthy()
  type(box, 'Why did the checks fail?')
  expect(count('24 / 20,000')).toBeTruthy()
  type(box, 'x'.repeat(1945))
  expect(count('1,945 / 20,000')).toBeTruthy()
  expect(screen.getByText('Enter to send · Shift+Enter for a new line')).toBeTruthy()
})

test('the phone composer shows the count too', () => {
  const box = renderComposer({ compact: true })
  expect(count('0 / 20,000')).toBeTruthy()
  type(box, 'x'.repeat(1945))
  expect(count('1,945 / 20,000')).toBeTruthy()
})

test('from 90% the count turns amber and the hint says how many are left', () => {
  const box = renderComposer()
  type(box, 'x'.repeat(18600))
  expect(count('18,600 / 20,000').className).toContain('compose__count--near')
  expect(screen.getByText('1,400 characters left')).toBeTruthy()
})

// ---- metric 3: over the limit is refused before it is sent ----

test('at 20,001 Send is off, Enter sends nothing, and the alert names 20,000', () => {
  const box = renderComposer()
  type(box, 'x'.repeat(20001))
  expect(sendButton().disabled).toBe(true)
  fireEvent.keyDown(box, { key: 'Enter' })
  fireEvent.submit(box.closest('form'))
  expect(api.sendAgentMessage).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toBe('Too long to send: messages are limited to 20,000 characters. Remove 1 character.')
  expect(count('20,001 / 20,000').className).toContain('compose__count--over')
  expect(box.getAttribute('aria-invalid')).toBe('true')
})

test('on the phone the over-limit alert is the short sentence', () => {
  const box = renderComposer({ compact: true })
  type(box, 'x'.repeat(21312))
  expect(screen.getByRole('alert').textContent).toBe('Over the 20,000-character limit. Remove 1,312.')
})

test('at exactly 20,000 Send works, and going from 20,001 to 20,000 clears the alert', async () => {
  api.sendAgentMessage.mockResolvedValue({ turnId: 't_abc123', projectId: 7, status: 'pending' })
  api.getAgentTurn.mockResolvedValue({ status: 'pending' })
  const box = renderComposer()
  type(box, 'x'.repeat(20001))
  expect(screen.getByRole('alert')).toBeTruthy()
  type(box, 'x'.repeat(20000))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(sendButton().disabled).toBe(false)
  expect(count('20,000 / 20,000')).toBeTruthy()
  fireEvent.keyDown(box, { key: 'Enter' })
  await waitFor(() => expect(api.sendAgentMessage).toHaveBeenCalledTimes(1))
  expect(api.sendAgentMessage.mock.calls[0][1]).toHaveLength(20000)
})

// ---- metric 4: a server refusal shows its reason ----

test('message_too_long shows the limit sentence and puts the text back in the box', async () => {
  const banner = await refusedWith(Object.assign(new Error('message_too_long'), { status: 400, limit: 20000 }), 'long log')
  expect(banner.textContent).toBe('Not sent: the server counts this message as over the 20,000-character limit. Your text is back in the box below.')
  expect(screen.getByLabelText('Message the agent').value).toBe('long log')
})

test('invalid_body and agent_unavailable each show their own sentence', async () => {
  const invalid = await refusedWith(Object.assign(new Error('invalid_body'), { status: 400 }))
  expect(invalid.textContent).toBe('The server could not read this message. Nothing was sent.')
  cleanup()
  const down = await refusedWith(Object.assign(new Error('agent_unavailable'), { status: 503 }))
  expect(down.textContent).toBe('The project agent is not running right now. Nothing was sent.')
})

test('another 4xx reason is shown in the server’s words, not only "The message was not sent."', async () => {
  const banner = await refusedWith(Object.assign(new Error('text: control characters are not allowed'), { status: 400 }))
  expect(banner.textContent).toBe(`${NOT_SENT} The server said:text: control characters are not allowed`)
  expect(banner.querySelector('.banner__reason').textContent).toBe('text: control characters are not allowed')
})

// ---- guardrail 4: never a stack trace or a raw internal error ----

test('a malformed limit still names 20,000 and never renders', async () => {
  const banner = await refusedWith(Object.assign(new Error('message_too_long'), { status: 400, limit: '<b>x</b>' }))
  expect(banner.textContent).toContain('20,000-character limit')
  expect(document.body.textContent).not.toContain('<b>x</b>')
})

test('a stack trace or a 5xx body shows only the fixed sentence', async () => {
  const trace = 'Error: boom\n    at relayTurn (/srv/app.js:1757:12)'
  const stack = await refusedWith(Object.assign(new Error(trace), { status: 400 }))
  expect(stack.textContent).toBe(NOT_SENT)
  cleanup()
  const internal = await refusedWith(Object.assign(new Error('Internal Server Error'), { status: 500 }))
  expect(internal.textContent).toBe(NOT_SENT)
  expect(document.body.textContent).not.toContain('Internal Server Error')
})

test('a long sent message folds, with Show all naming its length', async () => {
  api.sendAgentMessage.mockResolvedValue({ turnId: 't_abc123', projectId: 7, status: 'pending' })
  api.getAgentTurn.mockResolvedValue({ status: 'done', reply: 'Two checks failed.', notes: [] })
  const box = renderComposer()
  type(box, 'y'.repeat(1945))
  fireEvent.click(sendButton())
  const more = await screen.findByRole('button', { name: 'Show all · 1,945 characters' })
  expect(more.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(more)
  expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true')
  expect(await screen.findByText('Two checks failed.')).toBeTruthy()
  expect(api.sendAgentMessage.mock.calls[0][1]).toHaveLength(1945)
})

// ---- HZ-1060: New conversation ----

const PROJECT = { id: 7, name: 'Horizon', repos: [] }
const EARLIER = [
  { kind: 'turn', turnId: 't_old001', text: 'What is blocked right now?' },
  { kind: 'turn', turnId: 't_old002', text: 'Send HZ-2044 back.' },
]

// A stand-in for the server's stored thread: what a send or an accepted reset
// stores is what the next history read (a remount, as a reload) returns.
function seedThread() {
  const stored = { turns: EARLIER.map(({ turnId, text }) => ({ turnId, text, status: 'pending', reply: null, notes: [], changeSetId: null, error: null })), resets: [] }
  api.getAgentHistory.mockImplementation(async () => structuredClone(stored))
  api.getAgentTurn.mockImplementation(async (_projectId, turnId) => ({ turnId, status: 'done', reply: `Reply to ${turnId}.`, notes: [], changeSetId: null, error: null, rolledOverAt: null }))
  api.sendAgentMessage.mockImplementation(async (_projectId, text) => {
    stored.turns.push({ turnId: 't_new001', text, status: 'pending', reply: null, notes: [], changeSetId: null, error: null })
    return { turnId: 't_new001', status: 'pending' }
  })
  return stored
}

const mount = () =>
  render(
    <AgentConversation
      project={PROJECT}
      plan={null}
      pendingSet={null}
      drafting={false}
      fields={FIELDS}
      onFieldsChange={() => {}}
      onStartDraft={() => {}}
      onCreated={() => {}}
      onPlanChanged={() => {}}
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
  const stored = seedThread()
  api.startNewAgentConversation.mockImplementation(async () => {
    stored.resets.push({ afterTurnId: stored.turns.at(-1).turnId, at: '2026-12-18 10:00:00' })
    return { projectId: PROJECT.id, resetAt: 1766052000.12 }
  })
  mount()
  await startOver()

  await waitFor(() => expect(marker()).not.toBeNull())
  expect(api.startNewAgentConversation).toHaveBeenCalledWith(PROJECT.id)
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
  seedThread()
  api.startNewAgentConversation.mockRejectedValue(Object.assign(new Error('farm unavailable'), { status: 503 }))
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

// ---- HZ-1061: the thread is the server's stored history ----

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

test('mount removes every horizon.agent.* key, keeps other keys, and never calls sessionStorage.setItem', async () => {
  sessionStorage.setItem('horizon.agent.1', '[{"kind":"turn","turnId":"t_old001","text":"old"}]')
  sessionStorage.setItem('horizon.agent.7', '[]')
  sessionStorage.setItem('horizon.other', 'keep')
  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  api.getAgentHistory.mockResolvedValue({ turns: [turn('t_hist0001', 'Stored question', 'Stored answer')] })

  render(view(A))

  expect(await screen.findByText('Stored question')).toBeTruthy()
  expect(screen.getByText('Stored answer')).toBeTruthy()
  expect(screen.queryByText('old')).toBeNull()
  expect(Object.keys(sessionStorage).filter((k) => k.startsWith('horizon.agent.'))).toEqual([])
  expect(sessionStorage.getItem('horizon.other')).toBe('keep')
  expect(setItem).not.toHaveBeenCalled()
  expect(api.getAgentHistory).toHaveBeenCalledWith(1)
})

test('switching from project A to B before A’s history resolves never renders A’s turns under B', async () => {
  let resolveA
  api.getAgentHistory.mockImplementation((projectId) =>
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
  api.getAgentHistory.mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }))
  render(view(A))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be loaded/)
})

// ---- HZ-1057: named turn errors and Retry ----

const CODES = ['agent_not_running', 'snapshot_timeout', 'model_error', 'invalid_reply', 'no_reply']
const GENERIC = /the agent hit an error/i
const STORED_TEXT = {
  agent_not_running: 'the project agent is not running; nothing was changed',
  snapshot_timeout: 'the project snapshot timed out; nothing was changed',
  model_error: 'the model returned an error; nothing was changed',
  invalid_reply: "the agent's answer could not be read; nothing was changed",
  no_reply: 'no reply within 600 s; nothing was changed',
}

const failedTurn = (turnId, text, errorCode, error = STORED_TEXT[errorCode]) => ({ turnId, text, status: 'failed', reply: null, notes: [], changeSetId: null, error, errorCode })
const pendingTurn = (turnId) => ({ turnId, projectId: 7, status: 'pending', reply: null, notes: [], changeSetId: null, error: null, errorCode: null })

// The stored thread holds `turns`; every turn read after it is still pending.
function storedThread(turns, { isOwner = true } = {}) {
  api.getAgentHistory.mockResolvedValue({ turns, resets: [] })
  api.getAgentTurn.mockImplementation((projectId, turnId) => Promise.resolve(pendingTurn(turnId)))
  return render(
    <AgentConversation
      project={{ id: 7, name: 'Sample Shop', repos: [] }}
      plan={null}
      pendingSet={null}
      drafting={false}
      fields={FIELDS}
      onFieldsChange={() => {}}
      onStartDraft={() => {}}
      onCreated={() => {}}
      onPlanChanged={() => {}}
      isOwner={isOwner}
    />,
  )
}

test.each(CODES)('HZ-1057 metric 1: a turn failed with %s shows its own message, its code and Nothing was changed', async (code) => {
  storedThread([failedTurn('t_aaaaaa1', 'Why did the check fail on LL-214?', code)])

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

test('HZ-1057 metric 1: the five codes have five different messages', () => {
  expect(Object.keys(CAUSE_MESSAGES).sort()).toEqual([...CODES].sort())
  expect(new Set(CODES.map((c) => CAUSE_MESSAGES[c].title)).size).toBe(5)
})

test('HZ-1057 metric 2: fifty failed turns, ten per cause, show no generic error text', async () => {
  const turns = []
  for (let i = 0; i < 50; i++) turns.push(failedTurn(`t_fifty${String(i).padStart(3, '0')}`, `message ${i}`, CODES[i % 5]))
  const { container } = storedThread(turns)

  await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(50))
  expect(container.textContent).not.toMatch(GENERIC)
  for (const code of CODES) expect(screen.getAllByText(CAUSE_MESSAGES[code].title)).toHaveLength(10)
})

test('HZ-1057 guardrail 3: a failed turn stored before HZ-1057, with no code, still shows its own text', async () => {
  storedThread([{ ...failedTurn('t_legacy1', 'From before', undefined, 'no reply within 600s — the project agent is not running'), errorCode: null }])

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('No reply: no reply within 600s — the project agent is not running.')
  expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull()
})

test('HZ-1057 metric 4: one Retry click sends the same text as a new turn and calls no action route', async () => {
  storedThread([failedTurn('t_failed01', 'Why did the check fail on LL-214?', 'no_reply')])
  api.sendAgentMessage.mockResolvedValue({ turnId: 't_retry001', projectId: 7, status: 'pending' })

  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

  await waitFor(() => expect(api.getAgentTurn).toHaveBeenCalledWith(7, 't_retry001'))
  expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
  expect(api.sendAgentMessage).toHaveBeenCalledWith(7, 'Why did the check fail on LL-214?')
  expect(api.createAgentPlan).not.toHaveBeenCalled()
  expect(api.startNewAgentConversation).not.toHaveBeenCalled()
  // The failed turn stays, marked Retried below; the new bubble is labelled Retry.
  expect(screen.getByRole('alert').textContent).toMatch(/Retried below/)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getAllByText('Why did the check fail on LL-214?')).toHaveLength(2)
  expect(document.querySelectorAll('.msg__retry-of')).toHaveLength(1)
})

test('HZ-1057 metric 4: a double-click on Retry sends once', async () => {
  storedThread([failedTurn('t_failed02', 'What is blocked right now?', 'no_reply')])
  let answer
  api.sendAgentMessage.mockImplementation(() => new Promise((resolve) => (answer = resolve)))

  const button = await screen.findByRole('button', { name: 'Retry' })
  fireEvent.click(button)
  fireEvent.click(button)
  await act(async () => answer({ turnId: 't_retry002', projectId: 7, status: 'pending' }))

  await waitFor(() => expect(api.getAgentTurn).toHaveBeenCalledWith(7, 't_retry002'))
  expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
})

test('HZ-1057 metric 4: a reloaded thread that already holds the Retry shows Retried below, not a second Retry', async () => {
  storedThread([failedTurn('t_failed04', 'Ship it?', 'no_reply'), { ...pendingTurn('t_retry004'), text: 'Ship it?' }])

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText('Retried below')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})

test('HZ-1057: a non-owner sees no Retry', async () => {
  storedThread([failedTurn('t_failed03', 'Anything?', 'no_reply')], { isOwner: false })

  const alert = await screen.findByRole('alert')
  expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull()
})
