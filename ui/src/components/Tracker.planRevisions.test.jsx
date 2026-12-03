// HZ-988 metric 4: the Plan page carries the Revisions panel, and no other
// kind's page does.

import { afterEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'

const api = vi.hoisted(() => ({ getPlanRevisions: null }))
vi.mock('../api', () => ({
  issueUrl: () => 'https://example.test/issue',
  issueLabel: (item) => `#${item.issue}`,
  artifactUrl: () => 'https://example.test/artifact',
  outputUrl: () => 'https://example.test/output',
  runLogViewUrl: () => 'https://example.test/log',
  subscribeStepOutputs: vi.fn(() => () => {}),
  getPlanDraft: vi.fn(async () => null),
  savePlanDraft: vi.fn(),
  getPlanRevisions: (api.getPlanRevisions = vi.fn(async () => [])),
  createPlanRevision: vi.fn(),
}))

import Tracker from './Tracker'

afterEach(() => {
  cleanup()
  api.getPlanRevisions.mockClear()
})

const noop = () => {}
const itemOf = (kind) => ({
  id: kind === 'plan' ? 'PL-9' : 'HZ-9',
  title: 'An item',
  ...(kind ? { kind } : {}),
  desc: '',
  metric: '',
  guardrails: '',
  priority: 'High',
  cursor: 0,
  paused: false,
  rejected: false,
  events: [],
  stepOutputs: {},
  activeRun: null,
})
const renderItem = (item) =>
  render(<Tracker item={item} onBack={noop} onApprove={noop} onTogglePause={noop} onSetPersona={noop} onAbandon={noop} />)

test('a Plan’s page shows the Revisions panel and asks for its revisions', async () => {
  renderItem(itemOf('plan'))
  expect(screen.getByRole('region', { name: 'Revisions' })).toBeTruthy()
  expect(await screen.findByRole('button', { name: 'Record revision 1' })).toBeTruthy()
  expect(api.getPlanRevisions).toHaveBeenCalledWith('PL-9')
})

test.each([['a task', 'task'], ['a change', undefined]])('%s’s page has no Revisions panel', (_, kind) => {
  renderItem(itemOf(kind))
  expect(screen.queryByRole('region', { name: 'Revisions' })).toBeNull()
  expect(api.getPlanRevisions).not.toHaveBeenCalled()
})
