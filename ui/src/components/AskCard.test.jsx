// HZ-1105: a review waiting because every reviewer it may use is
// usage-limited shows when the earliest one is back; File it stays disabled.

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'

import AskCard, { reviewState } from './AskCard'

afterEach(() => cleanup())

const REASON = 'Muse (muse-spark-1.3-contributor) is usage-limited until 2026-12-21 00:00 UTC'
const askWith = (review) => ({
  id: 7,
  kind: 'blocking',
  step: 'Architecture review',
  title: 'Publish script must use the bot identity',
  repo: 'FinTekkers/ledger-service',
  outcome: 'The publish script commits as the bot.',
  metric: '1. Commits name the bot.',
  guardrails: '- No new secrets.',
  why: 'The publish script commits as the owner.',
  review,
})
const awaiting = (over = {}) => ({
  status: 'awaiting',
  provider: null,
  verdict: null,
  reasons: [],
  amended_draft: null,
  refers_to: [],
  wait_reason: REASON,
  wait_until: '2026-12-21T00:00:00.000Z',
  contradiction: null,
  ...over,
})

test('awaiting with wait_until: the label names the reset time and the reason is shown', () => {
  expect(reviewState(askWith(awaiting()))).toEqual({ reviewed: false, label: 'Waiting for a reviewer until 21 Dec, 00:00 UTC', reasons: [REASON] })
})

test('awaiting with no wait_until: still "Not reviewed yet"', () => {
  const reason = "Ask review is off: this project's ask_review_provider is off."
  expect(reviewState(askWith(awaiting({ wait_until: null, wait_reason: reason })))).toEqual({ reviewed: false, label: 'Not reviewed yet', reasons: [reason] })
})

test('running: "Not reviewed yet", even with a stale wait_until', () => {
  expect(reviewState(askWith(awaiting({ status: 'running', wait_reason: null }))).label).toBe('Not reviewed yet')
})

test('the card shows the waiting label and keeps File it disabled', () => {
  render(<AskCard item={{ id: 'HZ-1' }} ask={askWith(awaiting())} />)
  expect(screen.getByText('Waiting for a reviewer until 21 Dec, 00:00 UTC')).toBeTruthy()
  expect(screen.getByText(REASON)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'File it' }).disabled).toBe(true)
})
