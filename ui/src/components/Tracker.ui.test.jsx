// HZ-1045: the item page's "Changes screens (UI work)" checkbox. Ticking it
// posts { ui: true } with no gate PIN; unticking asks for a reason first, then
// the gate PIN (asked after the server's 401), and sends both. The box shows
// the server's answer (data.item), never an optimistic flip, with who set it
// and why under it. Past the first gate it is disabled and says it is frozen.
//
// The real serverApi and the real Tracker, wired as App.jsx wires them, with
// fetch, EventSource and the PIN dialog (setPinRequester) stubbed.

import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'

class MockEventSource {
  constructor(url) {
    this.url = url
    this.listeners = {}
    this.readyState = MockEventSource.OPEN
    MockEventSource.instances.push(this)
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn
  }
  dispatch(type, data) {
    this.listeners[type]({ data: JSON.stringify(data) })
  }
  close() {
    this.readyState = MockEventSource.CLOSED
  }
}
MockEventSource.CONNECTING = 0
MockEventSource.OPEN = 1
MockEventSource.CLOSED = 2
MockEventSource.instances = []

let serverApi
let Tracker
beforeAll(async () => {
  vi.stubGlobal('EventSource', MockEventSource)
  serverApi = await import('../api/serverApi')
  Tracker = (await import('./Tracker')).default
})

let requester
beforeEach(() => {
  localStorage.clear()
  requester = vi.fn(async () => null)
  serverApi.setPinRequester(requester)
})

afterEach(() => {
  serverApi.setPinRequester(null)
  cleanup()
  vi.unstubAllGlobals()
  vi.stubGlobal('EventSource', MockEventSource)
  vi.restoreAllMocks()
  localStorage.clear()
})

const noop = () => {}

function Page({ id }) {
  const items = useSyncExternalStore(serverApi.subscribe, serverApi.getItems)
  const item = items.find((it) => it.id === id)
  if (!item) return null
  return (
    <Tracker
      item={item}
      onBack={noop}
      onApprove={noop}
      onApproveWithComments={noop}
      onReject={noop}
      onResolveConflicts={noop}
      onTogglePause={noop}
      onRestartPhase={noop}
      onSetPersona={noop}
      onAbandon={noop}
    />
  )
}

const FIRST_GATE = gateStepIndexes(STEPS, 'change')[0]
let seq = 0
// An item before its first gate, with a GitHub issue, as the board has it.
function item(extra = {}) {
  return {
    id: `HZ-${1052 + seq++}`,
    title: 'Add a Waiting on me filter to the Board',
    desc: '',
    metric: '',
    guardrails: '',
    priority: 'Medium',
    cursor: 1,
    issue: 1052,
    repo: 'FinTekkers/horizon',
    paused: false,
    rejected: false,
    events: [],
    stepOutputs: {},
    activeRun: null,
    gateAction: null,
    autopilotOff: false,
    projectAutopilot: 'off',
    ui: false,
    uiSource: null,
    uiReason: null,
    last_activity_at: '2026-12-16 12:00:00',
    ...extra,
  }
}
const answered = (it, fields) => ({ ...it, ...fields, last_activity_at: '2026-12-16 12:00:05' })

function open(it) {
  const view = render(<Page id={it.id} />)
  act(() => MockEventSource.instances.at(-1).dispatch('snapshot', { items: [it] }))
  return view
}

const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })
// Only the ui route is counted; the page's other panels get a 404.
function stubRoute(answer) {
  const route = vi.fn(answer)
  vi.stubGlobal('fetch', vi.fn((url, init) => (String(url).endsWith('/ui') ? route(url, init) : reply({ error: 'not_found' }, 404))))
  return route
}
const box = (view) => view.getByRole('checkbox', { name: 'Changes screens (UI work)' })
const note = (view) => view.container.querySelector('.ui-work__note').textContent
const toggleError = (view) => view.container.querySelector('.ui-work [role="alert"]')

test('shown for an item with a GitHub issue, never for one without', () => {
  const view = open(item())
  expect(box(view).checked).toBe(false)
  expect(box(view).disabled).toBe(false)
  expect(note(view)).toContain('Not marked. The PM agent decides at')
  cleanup()
  const local = open(item({ issue: null, repo: null }))
  expect(local.queryByRole('checkbox', { name: 'Changes screens (UI work)' })).toBeNull()
})

test('ticking posts ui: true with no PIN, and the box and its line follow the answer', async () => {
  const it = item()
  const view = open(it)
  const route = stubRoute(() => reply({ ok: true, ui: true, item: answered(it, { ui: true, uiSource: 'owner' }) }))

  await act(async () => box(view).click())

  expect(route).toHaveBeenCalledTimes(1)
  const [url, init] = route.mock.calls[0]
  expect(url).toMatch(new RegExp(`/items/${it.id}/ui$`))
  expect(JSON.parse(init.body)).toEqual({ ui: true })
  expect(init.headers['x-human-key']).toBeUndefined()
  expect(requester).not.toHaveBeenCalled()
  expect(box(view).checked).toBe(true)
  expect(note(view)).toBe('Marked by you')
})

test('unticking asks for a reason, then the gate PIN, and sends both', async () => {
  const it = item({ ui: true, uiSource: 'agent', uiReason: 'adds a filter to the Board' })
  const view = open(it)
  expect(note(view)).toBe('Marked by the PM agent: adds a filter to the Board')
  requester.mockImplementation(async () => '4321')
  const route = stubRoute(
    vi
      .fn()
      .mockReturnValueOnce(reply({ error: 'human_gate_key_required' }, 401))
      .mockReturnValue(reply({ ok: true, ui: false, item: answered(it, { ui: false, uiSource: 'owner', uiReason: 'only the API changes' }) })),
  )

  await act(async () => box(view).click())
  // The reason comes first: nothing is sent yet, and Unmark waits for text.
  const dialog = view.getByRole('dialog', { name: 'Not UI work?' })
  expect(route).not.toHaveBeenCalled()
  const submit = view.getByRole('button', { name: 'Unmark · needs PIN' })
  expect(submit.disabled).toBe(true)
  fireEvent.change(view.getByLabelText('Why it is not UI work'), { target: { value: 'only the API changes' } })
  expect(submit.disabled).toBe(false)
  await act(async () => fireEvent.submit(dialog))

  expect(requester).toHaveBeenCalledTimes(1)
  expect(route).toHaveBeenCalledTimes(2)
  expect(route.mock.calls[0][1].headers['x-human-key']).toBeUndefined()
  expect(route.mock.calls[1][1].headers['x-human-key']).toBe('4321')
  expect(JSON.parse(route.mock.calls[1][1].body)).toEqual({ ui: false, reason: 'only the API changes' })
  expect(box(view).checked).toBe(false)
  expect(note(view)).toBe('Unmarked by you: only the API changes')
})

test('cancelling the reason dialog sends nothing and leaves the box ticked', async () => {
  const it = item({ ui: true, uiSource: 'intake' })
  const view = open(it)
  expect(note(view)).toBe('Ticked when filed')
  const route = stubRoute(() => reply({ ok: true }))
  await act(async () => box(view).click())
  await act(async () => view.getByRole('button', { name: 'Cancel' }).click())
  expect(view.queryByRole('dialog', { name: 'Not UI work?' })).toBeNull()
  expect(route).not.toHaveBeenCalled()
  expect(box(view).checked).toBe(true)
})

test('past the first gate the box is disabled and says it is frozen', () => {
  const view = open(item({ cursor: FIRST_GATE + 1, ui: true, uiSource: 'owner' }))
  expect(box(view).disabled).toBe(true)
  expect(note(view)).toContain('Frozen after the first gate')
  cleanup()
  const atGate = open(item({ cursor: FIRST_GATE }))
  expect(box(atGate).disabled).toBe(false)
})

test('a GitHub refusal (502) leaves the box as it was and says nothing changed', async () => {
  const it = item()
  const view = open(it)
  stubRoute(() => reply({ error: 'GitHub returned 500 adding the ui label' }, 502))

  await act(async () => box(view).click())

  expect(box(view).checked).toBe(false)
  expect(toggleError(view).textContent).toBe('GitHub would not change the ui label. Nothing changed. Try again.')
})
