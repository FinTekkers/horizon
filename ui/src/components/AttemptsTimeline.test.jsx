// HZ-983 metric lines 1 and 2: the attempts timeline. LM-522's four attempts
// render with the exact trigger and verdict texts, "no review" included, and
// attempt 4's two flags. A queued or running attempt lists the inputs the
// attempt before it lacked — send-back reason, review findings and queued
// feedback, each with its text — or says "No new input".

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { render, cleanup, screen, within, fireEvent } from '@testing-library/react'

const getItemAttempts = vi.fn()
vi.mock('../api', () => ({ getItemAttempts: (...args) => getItemAttempts(...args) }))

import AttemptsTimeline from './AttemptsTimeline'
import { LM522_ATTEMPTS } from './fixtures/attemptsLm522.js'

beforeEach(() => getItemAttempts.mockReset())
afterEach(() => cleanup())

async function renderWith(attempts) {
  getItemAttempts.mockResolvedValue({ attempts })
  render(<AttemptsTimeline itemId="LM-522" attemptHint={attempts.length} refreshKey="k" timeZone="UTC" />)
  return screen.findByRole('list', { name: 'Implement attempts' })
}
const row = (n) => screen.getByTestId(`attempt-row-${n}`)
const pills = (n) => [...row(n).querySelectorAll('.attempts-timeline__top > span')].map((el) => el.textContent)

test('metric 1: LM-522 renders attempts 1-4 with their exact triggers and review verdicts', async () => {
  const list = await renderWith(LM522_ATTEMPTS)
  expect(getItemAttempts).toHaveBeenCalledWith('LM-522')
  expect([...list.children].map((li) => li.getAttribute('aria-label'))).toEqual(['Attempt 1', 'Attempt 2', 'Attempt 3', 'Attempt 4'])
  expect(screen.getByRole('heading', { name: 'Attempts (4)' })).toBeTruthy()

  expect(pills(1)).toEqual(['Approval', 'Stopped', 'no review', '28 Nov 14:16 → 15:27'])
  expect(pills(2)).toEqual(['Retry', 'Review passed', '28 Nov 15:28 → 15:36'])
  expect(pills(3)).toEqual(['Owner send-back', 'Review failed', '28 Nov 15:59 → 16:09'])
  expect(pills(4)).toEqual(['Automated review send-back · 1/3', 'Review passed', '28 Nov 16:10 → 16:19'])

  expect(within(row(1)).getByText(/Stopped by a guardrail rule, then resumed/)).toBeTruthy()
  expect(within(row(1)).getByText('no code pushed')).toBeTruthy()
  expect(within(row(3)).getByText(/Code \+ QA review: code review failed/)).toBeTruthy()
  // The owner send-back's reason is its new input.
  expect(within(row(3)).getByText('move yield_convention to BondInput')).toBeTruthy()
})

test('metrics 3-4 on the page: attempt 4 is flagged as reverting 3 and the same result as 2, with the banner', async () => {
  await renderWith(LM522_ATTEMPTS)
  expect(within(row(4)).getByText('⟲ Reverts attempt 3 · restores 8 of 8 lines · undoes your send-back')).toBeTruthy()
  expect(within(row(4)).getByText('= Same result as attempt 2')).toBeTruthy()
  for (const n of [1, 2, 3]) expect(row(n).querySelector('.attempts-timeline__flag')).toBeNull()
  const banner = screen.getByRole('note')
  expect(banner.textContent).toContain('Attempt 4 undid your send-back in attempt 3. It ended with the same result as attempt 2.')
  expect(banner.textContent).toContain('You asked for “move yield_convention to BondInput”.')
  // What changed: the attempt's files and the revert measure.
  fireEvent.click(within(row(4)).getByText('Show what changed since attempt 3'))
  expect(within(row(4)).getByText('restores 8 / 8 lines of attempt 3 · 100%')).toBeTruthy()
  expect(within(row(4)).getAllByText('identical')).toHaveLength(3)
})

const INPUTS = [
  { kind: 'send_back_reason', text: 'Renamed CSV header breaks the downstream reconciliation import.', at: '2026-12-01 13:20:00' },
  { kind: 'review_findings', text: 'QA review findings:\n- export.js:12 — header renamed', at: '2026-12-01 13:25:00' },
  { kind: 'queued_feedback', text: 'Keep ISO dates, but don’t touch the header names.', at: '2026-12-01 13:41:00' },
]
const live = (state, inputs) => ({
  ...LM522_ATTEMPTS[1],
  attempt: 3,
  state,
  startedAt: state === 'running' ? '2026-12-01 14:02:00' : null,
  endedAt: null,
  trigger: { kind: 'review_send_back', label: null, reason: null, cycle: '1/3', fixPass: false },
  result: state === 'running' ? 'Running' : 'Queued',
  review: { verdict: 'none', summary: null },
  inputs,
  noNewInput: inputs.length === 0,
  diff: { status: 'no_code', files: [], fileCount: 0, truncatedFiles: 0 },
  turns: null,
  durationMs: state === 'running' ? 120000 : null,
})

for (const state of ['queued', 'running']) {
  test(`metric 2: a ${state} attempt shows the send-back reason, review findings and queued feedback, each with its text`, async () => {
    await renderWith([...LM522_ATTEMPTS.slice(0, 2), live(state, INPUTS)])
    const r = row(3)
    expect(within(r).getByText('Inputs attempt 2 didn’t have')).toBeTruthy()
    const kinds = [...r.querySelectorAll('.attempts-timeline__input-kind')].map((el) => el.firstChild.textContent)
    expect(kinds).toEqual(['Send-back reason', 'Review findings', 'Queued feedback'])
    const texts = [...r.querySelectorAll('.attempts-timeline__input-text')].map((el) => el.textContent)
    expect(texts).toEqual(INPUTS.map((i) => i.text))
    expect(pills(3)[1]).toBe(state === 'running' ? 'Running' : 'Queued')
    expect(within(r).queryByText('no review')).toBeNull()
    expect(within(r).queryByText(/No new input/)).toBeNull()
  })

  test(`metric 2: a ${state} attempt with no new input says so`, async () => {
    await renderWith([...LM522_ATTEMPTS.slice(0, 2), live(state, [])])
    expect(within(row(3)).getByText('No new input. This attempt has the same instructions as attempt 2.')).toBeTruthy()
    expect(row(3).querySelector('.attempts-timeline__input')).toBeNull()
  })
}

test('loading shows the attempt count, and a failed load offers Try again', async () => {
  let reject
  getItemAttempts.mockReturnValueOnce(new Promise((_, r) => (reject = r)))
  render(<AttemptsTimeline itemId="LM-522" attemptHint={3} refreshKey="k" timeZone="UTC" />)
  expect(screen.getByRole('region', { name: 'Attempts' }).getAttribute('aria-busy')).toBe('true')
  expect(screen.getByRole('heading', { name: 'Attempts (3)' })).toBeTruthy()
  reject(new Error('HTTP 500'))
  expect(await screen.findByText('Couldn’t load earlier attempts.')).toBeTruthy()
  getItemAttempts.mockResolvedValueOnce({ attempts: LM522_ATTEMPTS })
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByRole('heading', { name: 'Attempts (4)' })).toBeTruthy()
})
