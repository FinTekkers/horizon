// HZ-1048 metric line 4: a gate item's PR that stops merging gets one
// "no longer merges" event per 1 → 0 change, through the real poll tick
// (github.pollOnce → pollPrStates → recordPrMergeable). A null read (GitHub
// still computing) neither writes nor re-arms. See helpers/prWatchHarness.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setupPrWatch } from './helpers/prWatchHarness.mjs'

const h = await setupPrWatch('pr-conflict-event')
const { gh, lifecycle } = h

const conflictEvents = (id) => h.events(id).filter((e) => e.who === 'Horizon' && / no longer merges into /.test(e.text))

async function readsAs(pr, mergeable) {
  gh.prs.set(pr, { state: 'open', merged: false, mergeable })
  await h.pollTick()
}

test('metric 4: 1 → 0 → null → 0 writes one event; → 1 → 0 writes a second', async () => {
  h.insertItem('CF-1', { pr: 301, cursor: lifecycle.ACCEPT_GATE_INDEX })
  await readsAs(301, true)
  assert.equal(h.row('CF-1').pr_mergeable, 1)
  assert.equal(conflictEvents('CF-1').length, 0)

  await readsAs(301, false)
  assert.deepEqual(conflictEvents('CF-1').map((e) => e.text), ['PR #301 no longer merges into main'])
  assert.ok(h.row('CF-1').pr_conflict_noted_at)

  await readsAs(301, null)
  assert.equal(h.row('CF-1').pr_mergeable, null)
  await readsAs(301, false)
  assert.equal(conflictEvents('CF-1').length, 1, 'null then 0 again is the same break')

  await readsAs(301, true)
  assert.equal(h.row('CF-1').pr_conflict_noted_at, null, 'merging again clears the note')
  await readsAs(301, false)
  assert.equal(conflictEvents('CF-1').length, 2)
  assert.equal(h.row('CF-1').cursor, lifecycle.ACCEPT_GATE_INDEX, 'the item stays at the gate')
})

test('a PR that is conflicted on its first read gets one event, and repeated reads add none', async () => {
  h.insertItem('CF-2', { pr: 302, cursor: lifecycle.ACCEPT_GATE_INDEX })
  for (let i = 0; i < 3; i++) await readsAs(302, false)
  assert.equal(conflictEvents('CF-2').length, 1)
})
