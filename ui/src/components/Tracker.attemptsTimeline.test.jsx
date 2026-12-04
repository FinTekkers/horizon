// HZ-983 guardrail 2 and metric line 2: where the item page mounts the
// attempts timeline. An item whose implement step ran once looks as it did —
// no timeline, no request. A queued attempt 2 (the item sent back to
// implement, nothing running yet) and a running attempt 3 mount it on the
// implement card, before the queued attempt has any finished output of its own.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, cleanup, within } from '@testing-library/react'

const getItemAttempts = vi.fn()
vi.mock('../api', () => ({
  issueUrl: () => 'https://example.test/issue',
  issueLabel: (item) => `#${item.issue}`,
  artifactUrl: (id, i, a) => (a ? `/api/items/${id}/artifacts/${i}/${a}` : `/api/items/${id}/artifacts/${i}`),
  outputUrl: () => 'https://example.test/output',
  runLogViewUrl: () => 'https://example.test/log',
  subscribeStepOutputs: vi.fn(() => () => {}),
  getItemAttempts: (...args) => getItemAttempts(...args),
}))

import Tracker from './Tracker'
import { STEPS, IMPLEMENT_STEP_INDEX, REVIEW_STEP_INDEX } from '../../../domain/js/lifecycle.js'

beforeEach(() => {
  getItemAttempts.mockReset()
  getItemAttempts.mockResolvedValue({ attempts: [] })
})
afterEach(() => cleanup())

const IMPL = IMPLEMENT_STEP_INDEX
const noop = () => {}
const done = (index, attempt) => ({ output: 'ran', attempt, attemptCount: attempt, artifact: `## Attempt ${attempt}`, label: STEPS[index].label })

function renderTracker(item) {
  return render(
    <Tracker
      item={{
        id: 'HZ-983',
        title: 'Attempts timeline mount',
        desc: '',
        metric: '',
        guardrails: '',
        priority: 'Medium',
        kind: 'change',
        cursor: IMPL,
        paused: false,
        rejected: false,
        events: [],
        activeRun: null,
        providerChoices: {},
        ...item,
      }}
      onBack={noop}
      onApprove={noop}
      onApproveWithComments={noop}
      onReject={noop}
      onResolveConflicts={noop}
      onTogglePause={noop}
      onRestartPhase={noop}
      onSetPersona={noop}
      onSetStepProvider={noop}
      onAbandon={noop}
      onForwardToAccept={noop}
    />,
  )
}

function implementCard(container) {
  const label = [...container.querySelectorAll('.step-card__label')].find((el) => el.textContent === STEPS[IMPL].label)
  return label.closest('.step-card')
}

test('guardrail 2: attempt 1 done and nothing queued — no timeline and no request', async () => {
  const { container } = renderTracker({ cursor: REVIEW_STEP_INDEX + 1, stepOutputs: { [IMPL]: done(IMPL, 1), [REVIEW_STEP_INDEX]: done(REVIEW_STEP_INDEX, 1) } })
  expect(within(implementCard(container)).queryByRole('region', { name: 'Attempts' })).toBeNull()
  expect(container.querySelector('.attempts-timeline')).toBeNull()
  await Promise.resolve()
  expect(getItemAttempts).not.toHaveBeenCalled()
})

test('metric 2: attempt 1 done and attempt 2 queued — the timeline mounts on the implement card', async () => {
  const { container } = renderTracker({ cursor: IMPL, activeRun: null, stepOutputs: { [IMPL]: done(IMPL, 1) } })
  const region = within(implementCard(container)).getByRole('region', { name: 'Attempts' })
  expect(within(region).getByRole('heading', { name: 'Attempts (2)' })).toBeTruthy()
  await vi.waitFor(() => expect(getItemAttempts).toHaveBeenCalledWith('HZ-983'))
})

test('metric 2: attempt 3 running — the timeline mounts on the implement card', async () => {
  const { container } = renderTracker({
    cursor: IMPL,
    activeRun: { id: 7, step_index: IMPL, attempt: 3, state: 'running', started_at: new Date().toISOString() },
    stepOutputs: { [IMPL]: done(IMPL, 2) },
  })
  const region = within(implementCard(container)).getByRole('region', { name: 'Attempts' })
  expect(within(region).getByRole('heading', { name: 'Attempts (3)' })).toBeTruthy()
  await vi.waitFor(() => expect(getItemAttempts).toHaveBeenCalledWith('HZ-983'))
})

// Owner, 4 Dec: the timeline never disappears once shown. LS-246's four
// implement attempts were all cancelled, so it had no finished output, and
// pausing ended the active run: the old guess fell to 0 and hid the timeline.
test('LS-246: four cancelled attempts, paused, nothing running — the timeline still mounts', async () => {
  const { container } = renderTracker({ cursor: IMPL, paused: true, activeRun: null, stepOutputs: {}, implementAttempts: 4 })
  const region = within(implementCard(container)).getByRole('region', { name: 'Attempts' })
  expect(within(region).getByRole('heading', { name: 'Attempts (4)' })).toBeTruthy()
  await vi.waitFor(() => expect(getItemAttempts).toHaveBeenCalledWith('HZ-983'))
})
