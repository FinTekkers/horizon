// HZ-1048 metric line 5: the item header shows the GitHub review decision on
// the PR (item.pr_review) as a badge beside the PR link, and at Accept the code
// a request for changes adds one line above the gate buttons. No review shows
// neither. Found by visible text, as a person reads the page.

import { afterEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'

vi.mock('../api', () => ({
  issueUrl: () => 'https://example.test/issue',
  issueLabel: (item) => `#${item.issue}`,
  artifactUrl: () => 'https://example.test/artifact',
  outputUrl: () => 'https://example.test/output',
  runLogViewUrl: () => 'https://example.test/log',
  subscribeStepOutputs: vi.fn(() => () => {}),
}))

import Tracker from './Tracker'
import { ACCEPT_GATE_INDEX, REVIEW_STEP_INDEX } from '../../../domain/js/lifecycle.js'

afterEach(() => cleanup())

const noop = () => {}
const CHANGES = { state: 'changes_requested', by: 'code-owner-b', at: '2026-12-17T09:41:00Z' }
const APPROVED = { state: 'approved', by: 'sample-reviewer', at: '2026-12-16T14:02:00Z' }

function renderItem(item) {
  return render(
    <Tracker
      item={{
        id: 'PRR-1',
        title: 'Show export progress on the Reports page',
        desc: '',
        metric: '',
        guardrails: '',
        priority: 'Medium',
        cursor: ACCEPT_GATE_INDEX,
        pr: 418,
        pr_url: 'https://github.com/acme/app/pull/418',
        pr_mergeable: true,
        pr_review: null,
        paused: false,
        rejected: false,
        events: [],
        stepOutputs: {},
        activeRun: null,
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
      onAbandon={noop}
    />,
  )
}

test('changes requested: the header badge, with the reviewer in its title, and the line at Accept the code', () => {
  renderItem({ pr_review: CHANGES })
  const badge = screen.getByText('Changes requested on GitHub')
  expect(badge.getAttribute('title')).toContain('@code-owner-b')
  expect(screen.getByText('@code-owner-b requested changes on GitHub.')).toBeTruthy()
  // It disables nothing: a person can still approve.
  expect(screen.getByRole('button', { name: 'Approve' }).disabled).toBe(false)
})

test('no review: no badge and no line', () => {
  renderItem({ pr_review: null })
  expect(screen.queryByText('Changes requested on GitHub')).toBeNull()
  expect(screen.queryByText('Approved on GitHub')).toBeNull()
  expect(screen.queryByText(/requested changes on GitHub\./)).toBeNull()
})

test('approved: the approved badge, and no line at the gate', () => {
  renderItem({ pr_review: APPROVED })
  expect(screen.getByText('Approved on GitHub').getAttribute('title')).toContain('@sample-reviewer')
  expect(screen.queryByText(/requested changes on GitHub\./)).toBeNull()
})

test('changes requested before the gate: the badge, but no gate line', () => {
  renderItem({ pr_review: CHANGES, cursor: REVIEW_STEP_INDEX })
  expect(screen.getByText('Changes requested on GitHub')).toBeTruthy()
  expect(screen.queryByText(/requested changes on GitHub\./)).toBeNull()
})
