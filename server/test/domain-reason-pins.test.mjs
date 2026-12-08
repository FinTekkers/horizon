// HZ-132 success criteria 2 and 6, hand-written and PERMANENT — never delete
// this file.
//
//   2. "Each reason carries a retryable flag; AUTO_RETRY_REASONS is derived
//      from it."
//   6. "The retryable set is exactly {never_picked_up, timeout, unreachable,
//      turn_cap} — unchanged."
//
// Every other test in this change reads the vocabulary out of the binding, so
// every other test would stay green if domain/reasons.json were edited. This
// one types the ids by hand, on purpose: it is the proof that moving the
// vocabulary into domain/ changed no value and no classification. That is also
// why this file is the ONE place in server/test allowed to hold reason
// literals — see domain-reason-literals.test.mjs's allowlist.
//
// The TYPE pins matter as much as the values. server/src/orchestrator.js's
// failFarmRun calls AUTO_RETRY_REASONS.has(reason); a derived Array would
// answer `undefined` there, every transient failure would pause, and no
// behavioural test in this repo would notice.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { REASONS, REASON_IDS, REASON, AUTO_RETRY_REASONS, isRetryable } from '../../domain/js/reasons.js'
import { REPO_ROOT } from './helpers/repoFiles.mjs'

// The vocabulary as it stood before HZ-132 moved it, typed out.
// HZ-387 added read_only_violated, non-retryable: the retryable set is unchanged.
// HZ-384 added plan_changed_since_approval, non-retryable: same again.
// HZ-378 added job_budget_exceeded, non-retryable: same again.
// HZ-415 added job_cwd_refused, non-retryable: same again.
// HZ-416 added job_container_unavailable, non-retryable: same again.
// HZ-424 (2026-10-12) added sdk_message_too_large, RETRYABLE: the retryable set
// was deliberately widened by one, still bounded by the unchanged AUTO_RETRY_CAP.
// HZ-448 added invalid_plan_draft, non-retryable: the retryable set is unchanged.
// HZ-422 (2026-10-15) added usage_limited, RETRYABLE: a usage limit re-runs the
// step on the next fallback model without using an attempt; a report with no
// model takes the generic retry, still bounded by the unchanged AUTO_RETRY_CAP.
// HZ-590 added fails_on_main, non-retryable: the retryable set is unchanged.
// HZ-541 added golden_cases_not_approved, non-retryable: same again.
// HO-838 added prereq_drift, non-retryable: same again.
// HZ-1024 added providers_unavailable, non-retryable: same again.
const PINNED_IDS = [
  'never_picked_up',
  'timeout',
  'unreachable',
  'turn_cap',
  'required_input_incomplete',
  'read_only_violated',
  'plan_changed_since_approval',
  'job_budget_exceeded',
  'job_cwd_refused',
  'job_container_unavailable',
  'sdk_message_too_large',
  'invalid_plan_draft',
  'usage_limited',
  'fails_on_main',
  'golden_cases_not_approved',
  'prereq_drift',
  'providers_unavailable',
]
const PINNED_RETRYABLE = ['never_picked_up', 'sdk_message_too_large', 'timeout', 'turn_cap', 'unreachable', 'usage_limited']

test('PIN: the declared vocabulary is exactly these seventeen reasons', () => {
  assert.deepEqual([...REASON_IDS].sort(), [...PINNED_IDS].sort())
  assert.equal(REASONS.length, PINNED_IDS.length)
})

test('PIN: the retryable set is exactly the four HZ-76 named plus the HZ-424 and HZ-422 ones — criterion 6', () => {
  assert.deepEqual([...AUTO_RETRY_REASONS].sort(), PINNED_RETRYABLE)
})

test('PIN: required_input_incomplete is declared but NOT retryable — a capacity decision for a human', () => {
  assert.equal(isRetryable('required_input_incomplete'), false)
  assert.equal(REASONS.find((r) => r.id === 'required_input_incomplete').retryable, false)
})

test('PIN: read_only_violated is declared but NOT retryable — the item pauses on an unrestored or violated worktree', () => {
  assert.equal(isRetryable('read_only_violated'), false)
  assert.equal(REASONS.find((r) => r.id === 'read_only_violated').retryable, false)
})

test('PIN: plan_changed_since_approval is declared but NOT retryable — a human must approve the run again', () => {
  assert.equal(isRetryable('plan_changed_since_approval'), false)
  assert.equal(REASONS.find((r) => r.id === 'plan_changed_since_approval').retryable, false)
})

test('PIN: prereq_drift is declared but NOT retryable — the host changed since approval and needs a human', () => {
  assert.equal(isRetryable('prereq_drift'), false)
  assert.equal(REASONS.find((r) => r.id === 'prereq_drift').retryable, false)
})

test('PIN: job_budget_exceeded is declared but NOT retryable — the item pauses for a human, never auto-retries', () => {
  assert.equal(isRetryable('job_budget_exceeded'), false)
  assert.equal(REASONS.find((r) => r.id === 'job_budget_exceeded').retryable, false)
})

test('PIN: job_cwd_refused is declared but NOT retryable — the deploy target or the run plan needs a human', () => {
  assert.equal(isRetryable('job_cwd_refused'), false)
  assert.equal(REASONS.find((r) => r.id === 'job_cwd_refused').retryable, false)
})

test('PIN: job_container_unavailable is declared but NOT retryable — Podman or the pinned image needs a human, never a host run', () => {
  assert.equal(isRetryable('job_container_unavailable'), false)
  assert.equal(REASONS.find((r) => r.id === 'job_container_unavailable').retryable, false)
})

test('PIN: invalid_plan_draft is declared but NOT retryable — the Draft must be re-run or edited by a human', () => {
  assert.equal(isRetryable('invalid_plan_draft'), false)
  assert.equal(REASONS.find((r) => r.id === 'invalid_plan_draft').retryable, false)
})

test('PIN: fails_on_main is declared but NOT retryable — main must be fixed first, so a retry would fail the same way', () => {
  assert.equal(isRetryable('fails_on_main'), false)
  assert.equal(REASONS.find((r) => r.id === 'fails_on_main').retryable, false)
})

test('PIN: golden_cases_not_approved is declared but NOT retryable — a human must approve the set first', () => {
  assert.equal(isRetryable('golden_cases_not_approved'), false)
  assert.equal(REASONS.find((r) => r.id === 'golden_cases_not_approved').retryable, false)
})

test('AUTO_RETRY_REASONS is DERIVED from the retryable flag, not a second list — criterion 2', () => {
  assert.deepEqual(
    [...AUTO_RETRY_REASONS].sort(),
    REASONS.filter((r) => r.retryable)
      .map((r) => r.id)
      .sort(),
  )
  // Every reason carries the flag, and it is a real boolean on both sides of
  // the split (a truthy string would satisfy .filter() and pass above).
  for (const reason of REASONS) assert.equal(typeof reason.retryable, 'boolean', `${reason.id}.retryable is not a boolean`)
  assert.ok(REASONS.some((r) => !r.retryable), 'sanity: nothing is non-retryable, so the filter proves nothing')
})

test('TYPE PIN: AUTO_RETRY_REASONS is a Set — failFarmRun calls .has() on it', () => {
  assert.ok(AUTO_RETRY_REASONS instanceof Set, 'AUTO_RETRY_REASONS is not a Set — .has() would return undefined and pause everything')
  assert.equal(AUTO_RETRY_REASONS.size, PINNED_RETRYABLE.length)
  assert.equal(typeof AUTO_RETRY_REASONS.has, 'function')
  for (const id of PINNED_RETRYABLE) assert.ok(AUTO_RETRY_REASONS.has(id), `${id} is not retryable any more`)
})

test('TYPE PIN: the Python binding ships a frozenset, so the farm cannot widen the retry policy', () => {
  const out = execFileSync(
    'python3',
    ['-c', 'from domain.py import reasons; print(type(reasons.AUTO_RETRY_REASONS).__name__)'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim()
  assert.equal(out, 'frozenset')
})

test('REASON maps every id to itself under its upper-case key, and is frozen', () => {
  assert.deepEqual(Object.keys(REASON).sort(), REASON_IDS.map((id) => id.toUpperCase()).sort())
  for (const id of REASON_IDS) assert.equal(REASON[id.toUpperCase()], id)
  assert.ok(Object.isFrozen(REASON), 'REASON is mutable — a consumer could rewrite the vocabulary at runtime')
})

test('isRetryable answers for every declared reason and refuses an unknown one', () => {
  for (const reason of REASONS) assert.equal(isRetryable(reason.id), reason.retryable)
  assert.equal(isRetryable('not_a_real_reason'), false)
  assert.equal(isRetryable(undefined), false)
})
