// HZ-983 metric lines 3 and 4: the attempts timeline's trajectory rules
// (domain/js/attemptTrajectory.js). LM-522's real shape — attempt 4 put back
// all 8 lines attempt 3 changed and left the same blobs as attempt 2 — flags
// attempt 4 as reverting 3 and as the same result as 2; attempt 3 gets
// neither. The revert threshold is exact: 49 of 100 lines restored is no
// flag, 50 of 100 is a flag.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  REVERT_THRESHOLD,
  patchLines,
  revertRatio,
  revertsAttempt,
  sameResultAs,
} from '../../domain/js/attemptTrajectory.js'

const LM522 = JSON.parse(readFileSync(new URL('../../domain/fixtures/attempt-trajectory-lm522.json', import.meta.url), 'utf8'))

// One file whose patch adds (or removes) the given lines.
const file = (filename, lines, sign = '+', extra = {}) => ({
  filename,
  blobSha: 'f'.repeat(40),
  patch: ['@@ -1,0 +1,0 @@', ...lines.map((l) => `${sign}${l}`)].join('\n'),
  ...extra,
})
const lines = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`)

test('metric 3: LM-522 flags attempt 4 as reverting attempt 3 (8 of 8 lines restored)', () => {
  const reverts = revertsAttempt(LM522.attempts)
  assert.deepEqual(reverts.get(4), { attempt: 3, restored: 8, changed: 8 })
  assert.equal(reverts.get(3), null, 'attempt 3 restores 4 of attempt 2’s 10 lines: under the threshold')
  assert.equal(reverts.get(2), null)
  assert.equal(reverts.get(1), null, 'no code pushed: never flagged')
})

test('metric 3: 49% restored is no flag; 50% is a flag', () => {
  assert.equal(REVERT_THRESHOLD, 0.5)
  const earlier = [file('src/round.js', lines(100))]
  const at49 = [file('src/round.js', lines(49), '-')]
  const at50 = [file('src/round.js', lines(50), '-')]
  assert.deepEqual(revertRatio(earlier, at49), { restored: 49, changed: 100, ratio: 0.49 })
  assert.deepEqual(revertRatio(earlier, at50), { restored: 50, changed: 100, ratio: 0.5 })
  const rows = (later) => [
    { attempt: 2, stepFiles: earlier },
    { attempt: 3, stepFiles: later },
  ]
  assert.equal(revertsAttempt(rows(at49)).get(3), null)
  assert.deepEqual(revertsAttempt(rows(at50)).get(3), { attempt: 2, restored: 50, changed: 100 })
})

test('metric 4: LM-522 labels attempt 4 the same result as attempt 2; attempt 3 gets no label', () => {
  const same = sameResultAs(LM522.attempts)
  assert.equal(same.get(4), 2)
  assert.equal(same.get(3), null)
  assert.equal(same.get(2), null)
  assert.equal(same.get(1), null)
})

test('a line restored counts both ways, per file, as a multiset', () => {
  // k removed "old" and added "new" twice; N adds "old" back and removes one "new".
  const k = [{ filename: 'a.txt', patch: '@@\n-old\n+new\n+new', blobSha: 'a'.repeat(40) }]
  const n = [{ filename: 'a.txt', patch: '@@\n+old\n-new', blobSha: 'b'.repeat(40) }]
  assert.deepEqual(revertRatio(k, n), { restored: 2, changed: 3, ratio: 2 / 3 })
  // The same lines in another file restore nothing.
  const elsewhere = [{ filename: 'b.txt', patch: '@@\n+old\n-new', blobSha: 'b'.repeat(40) }]
  assert.equal(revertRatio(k, elsewhere).restored, 0)
})

test('truncated files are left out of the revert measure; empty results never match', () => {
  const k = [file('big.json', lines(10)), file('small.js', lines(2))]
  const n = [file('big.json', lines(10), '-', { truncated: true }), file('small.js', lines(1), '-')]
  assert.deepEqual(revertRatio(k, n), { restored: 1, changed: 12, ratio: 1 / 12 })
  assert.deepEqual(revertRatio([], n), { restored: 0, changed: 0, ratio: null })
  const same = sameResultAs([
    { attempt: 1, resultFiles: [] },
    { attempt: 2, resultFiles: [] },
  ])
  assert.equal(same.get(2), null)
})

test('patchLines skips file headers and keeps context out', () => {
  assert.deepEqual(patchLines('--- a/x\n+++ b/x\n@@ -1 +1 @@\n ctx\n-gone  \n+here'), { added: ['here'], removed: ['gone'] })
})
