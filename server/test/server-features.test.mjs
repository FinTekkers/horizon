// HZ-1021 metric 3 and guardrail 2, on the server: server/src/features.js runs
// each detect under the registry timeout and never rejects; a detect that
// throws reads off as raised and one that never settles reads off as slow;
// startDetection() returns at once, so startup never waits; and a hung detect
// is called once across two detection cycles, the second still reading slow.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'

import { FAILED_RAISED, FAILED_SLOW, REASON_PENDING } from '../../domain/js/features.js'
import { runDetection, serverStates, startDetection, resetDetectionForTest } from '../src/features.js'

const TIMEOUT_MS = 1000
const entries = [{ id: 'throws' }, { id: 'hangs' }, { id: 'works' }]
const never = () => new Promise(() => {})

// The detect timer is unref'd so it never holds the server open; in the real
// server the HTTP listener keeps the loop alive, here this interval does.
const keepAlive = setInterval(() => {}, 1000)
after(() => clearInterval(keepAlive))

test('a throwing and a hanging detect both settle within the timeout plus 1 s, and runDetection never rejects', async () => {
  const started = Date.now()
  const out = await runDetection(
    entries,
    {
      throws: () => {
        throw new Error('boom')
      },
      hangs: never,
      works: async () => ({ ok: true, reason: 'ready' }),
    },
    TIMEOUT_MS,
    new Map(),
  )
  assert.ok(Date.now() - started < TIMEOUT_MS + 1000, `took ${Date.now() - started} ms`)
  assert.deepEqual(out, { throws: { failed: FAILED_RAISED }, hangs: { failed: FAILED_SLOW }, works: { ok: true, reason: 'ready' } })
})

test('a rejected promise reads raised too', async () => {
  const out = await runDetection([{ id: 'rejects' }], { rejects: () => Promise.reject(new Error('no')) }, TIMEOUT_MS, new Map())
  assert.deepEqual(out, { rejects: { failed: FAILED_RAISED } })
})

test('startDetection returns in under 100 ms with a never-ending detect, and the states read pending meanwhile', () => {
  resetDetectionForTest()
  const started = performance.now()
  // No server feature ships yet, so the entry list is fabricated.
  const hung = [{ id: 'hangs', switch: 'HANGS_SWITCH', requiresSwitch: false }]
  const pending = startDetection({ entries: hung, detects: { hangs: never }, timeoutMs: TIMEOUT_MS })
  assert.ok(performance.now() - started < 100)
  assert.ok(pending instanceof Promise)
  assert.deepEqual(serverStates({}, hung), { hangs: { state: 'off', reason: REASON_PENDING } })
})

test('a hung detect is called once over two cycles, and the second cycle still reads slow', async () => {
  let calls = 0
  const running = new Map()
  const detects = {
    hangs: () => {
      calls += 1
      return never()
    },
  }
  const first = await runDetection([{ id: 'hangs' }], detects, 200, running)
  const second = await runDetection([{ id: 'hangs' }], detects, 200, running)
  assert.equal(calls, 1)
  assert.deepEqual(first, { hangs: { failed: FAILED_SLOW } })
  assert.deepEqual(second, { hangs: { failed: FAILED_SLOW } })
})

test('a feature with no detect reads off with a reason, not pending', async () => {
  const out = await runDetection([{ id: 'nothing' }], {}, TIMEOUT_MS, new Map())
  assert.equal(out.nothing.ok, false)
  assert.ok(out.nothing.reason)
})
