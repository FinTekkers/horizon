// HZ-1074 metric 3 and guardrail 3, the item page: an item whose next
// implement step a red main holds shows one banner naming the repo, the
// breaking commit and its failing test, with Release this item; once main is
// green the banner is gone.

import { expect, test, vi, afterEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

vi.mock('../api', () => ({
  issueUrl: () => 'https://example.test/issue',
  issueLabel: (item) => `#${item.issue}`,
  artifactUrl: () => 'https://example.test/artifact',
  outputUrl: () => 'https://example.test/output',
  runLogViewUrl: () => 'https://example.test/log',
  subscribeStepOutputs: vi.fn(),
}))

import Tracker from './Tracker'
import { IMPLEMENT_STEP_INDEX } from '../../../domain/js/lifecycle.js'

afterEach(cleanup)

const noop = () => {}
const SHA = '4c1e9a7d0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const HOLD = {
  kind: 'main_red',
  message: 'main is red at 4c1e9a7: board.stale.test.js › hides items older than 30 days fails and 1 more',
  repo: 'FinTekkers/horizon',
  sha: SHA,
  failingTests: ['board.stale.test.js › hides items older than 30 days', 'farm/test_steps.py::test_steps_json_matches_schema'],
  failingCheck: 'npm test',
}
const base = {
  id: 'HZ-1077',
  title: 'Show retry cost on the attempts timeline',
  desc: '',
  metric: '',
  guardrails: '',
  priority: 'High',
  cursor: IMPLEMENT_STEP_INDEX,
  repo: 'FinTekkers/horizon',
  project_id: 7,
  paused: false,
  rejected: false,
  events: [],
  stepOutputs: {},
  activeRun: null,
  ruleBlock: null,
  usageWait: null,
  isolationRefusal: null,
}

const tracker = (item, onReleaseMainHold) => (
  <Tracker
    item={item}
    onBack={noop}
    onApprove={noop}
    onApproveWithComments={noop}
    onResolveConflicts={noop}
    onSetPersona={noop}
    onAbandon={noop}
    onAddDependency={noop}
    onAmendRule={noop}
    onTogglePause={noop}
    onReleaseRuleBlock={noop}
    onReleaseUsageWait={noop}
    onReleaseMainHold={onReleaseMainHold}
  />
)

test('red: the banner names the repo, the commit and the failing test, and Release this item calls the release', async () => {
  const release = vi.fn(() => Promise.resolve({ ok: true }))
  const { container, getByRole, rerender } = render(tracker({ ...base, notDispatched: HOLD }, release))
  const banner = container.querySelector('[data-hold-banner="mainRed"]')
  expect(banner).not.toBeNull()
  expect(banner.querySelector('.pause-banner__title').textContent).toBe('Implement is held: main is red on FinTekkers/horizon.')
  expect(banner.textContent).toContain('Commit 4c1e9a7 fails board.stale.test.js › hides items older than 30 days and 1 more test.')
  expect(banner.textContent).toContain('starts on its own once a later main commit passes')
  expect(container.querySelector('[data-testid="not-dispatched"]').textContent).toContain('main is red at 4c1e9a7')

  await act(async () => {
    fireEvent.click(getByRole('button', { name: 'Release this item' }))
  })
  expect(release).toHaveBeenCalledWith('HZ-1077')

  // Green: the server no longer holds it.
  rerender(tracker(base, release))
  expect(container.querySelector('[data-hold-banner="mainRed"]')).toBeNull()
  expect(container.textContent).not.toContain('main is red')
})

test('a lint failure naming no test names the failing command', () => {
  const { container } = render(tracker({ ...base, notDispatched: { ...HOLD, failingTests: [], failingCheck: 'npm run lint' } }, noop))
  expect(container.querySelector('[data-hold-banner="mainRed"]').textContent).toContain('Commit 4c1e9a7 fails npm run lint.')
})
