// HZ-983: the rows behind the attempts timeline's screens (`attempts-timeline-*`
// in .horizon/screenshots.json) and e2e/tests/81-attempts-timeline.spec.js.
// AT-522 copies the shape of LM-522's real rows on 28 Nov 2026: a rule-blocked
// attempt 1 resumed and then stopped, attempt 2 passed review, the owner sent
// it back with notes (a feedback row with the implement step's key), attempt 3
// failed review, the review's "cycle 1/3" feedback, attempt 4 passed. Its diffs
// are domain/fixtures/attempt-trajectory-lm522.json, served by GitHub's canned
// compare (ATTEMPTS_COMPARE, through POST /api/test/github-compare), so attempt
// 4 reverts attempt 3 and has the same result as attempt 2.
//
// Attempt 2's summary carries a host path and the send-back a token-shaped
// string, so a spec can prove neither reaches the page (ATTEMPTS_SECRETS).
// The item is paused at "Accept the code", so nothing moves it: it can go in
// before the server boots. Every timestamp is fixed.

import { readFileSync } from 'node:fs'
import { insertItem, insertStepRun } from './seed.js'
import { stepIndexOf } from '../../domain/js/lifecycle.js'

export const ATTEMPTS_ID = 'AT-522'
export const ATTEMPTS_REPO = 'acme/ledger-models'
const HOST_PATH = '/home/ubuntu/.horizon-farm/workspaces/at-522'
const FAKE_TOKEN = 'ghp_' + 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4'
export const ATTEMPTS_SECRETS = [HOST_PATH, FAKE_TOKEN]
export const ATTEMPTS_SEND_BACK = 'move yield_convention to BondInput'

const LM522 = JSON.parse(readFileSync(new URL('../../domain/fixtures/attempt-trajectory-lm522.json', import.meta.url), 'utf8'))
const IMPLEMENT = stepIndexOf('change.implement')
const REVIEW = stepIndexOf('change.auto-review')
const BEFORE_EXEC = stepIndexOf('change.review-before-exec')
const ACCEPT = stepIndexOf('change.accept-code')
const AT = (time) => `2026-11-28 ${time}`

const [, a2, a3, a4] = LM522.attempts
const canned = (files) => ({ mergeBase: LM522.mergeBase, files: files.map(({ blobSha, ...f }) => ({ ...f, sha: blobSha })) })
export const ATTEMPTS_COMPARE = {
  [`main...${a2.head}`]: canned(a2.resultFiles),
  [`main...${a3.head}`]: canned(a3.resultFiles),
  [`main...${a4.head}`]: canned(a4.resultFiles),
  [`${a2.head}...${a3.head}`]: canned(a3.stepFiles),
  [`${a3.head}...${a4.head}`]: canned(a4.stepFiles),
}

function run(db, stepIndex, attempt, { status = 'done', output, head = null, turns = null, blocked = false, start, end }) {
  const id = insertStepRun(db, {
    itemId: ATTEMPTS_ID,
    stepIndex,
    attempt,
    agent: stepIndex === REVIEW ? 'Review' : 'Eng',
    status,
    output,
    startedAt: AT(start),
    endedAt: AT(end),
    sourceShas: head ? { [ATTEMPTS_REPO]: head } : null,
  })
  db.prepare('UPDATE step_run SET num_turns = ?, rule_blocked = ? WHERE id = ?').run(turns, blocked ? 1 : 0, id)
}

const feedback = (db, { message, stepKey = null, at }) =>
  db
    .prepare("INSERT INTO feedback (item_id, target, message, source, step_key, created_at, delivered_at) VALUES (?, 'Eng', ?, 'ui', ?, ?, ?)")
    .run(ATTEMPTS_ID, message, stepKey, AT(at), AT(at))

export function seedAttempts(db) {
  if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(ATTEMPTS_ID)) return
  db.transaction(() => {
    insertItem(db, { id: ATTEMPTS_ID, title: 'Add yield convention to bond valuation requests', cursor: ACCEPT, paused: true, repo: ATTEMPTS_REPO })
    db.prepare("INSERT INTO gate_decision (item_id, step_index, decision, decided_by, created_at) VALUES (?, ?, 'approved', 'Admin', ?)").run(ATTEMPTS_ID, BEFORE_EXEC, AT('14:16:44'))
    run(db, IMPLEMENT, 1, { status: 'cancelled', blocked: true, output: 'BLOCKED: stopped by a rule', start: '14:16:44', end: '14:17:59' })
    run(db, IMPLEMENT, 1, { status: 'cancelled', output: null, start: '15:24:45', end: '15:27:31' })
    run(db, IMPLEMENT, 2, {
      output: `Added yield_convention as field 90 on ValuationRequestProto, per plan (${HOST_PATH}). · 1 repo check(s) passed`,
      head: a2.head,
      turns: 24,
      start: '15:28:37',
      end: '15:36:56',
    })
    run(db, REVIEW, 1, { output: 'code review passed; QA review passed', start: '15:37:01', end: '15:37:53' })
    feedback(db, { message: `${ATTEMPTS_SEND_BACK} ${FAKE_TOKEN}`, stepKey: 'change.implement', at: '15:59:08' })
    run(db, IMPLEMENT, 3, { output: 'Moved yield_convention to BondInput = 3. · 1 repo check(s) passed', head: a3.head, turns: 34, start: '15:59:08', end: '16:09:17' })
    run(db, REVIEW, 2, {
      output: 'code review failed; QA review failed — The guardrail says yield_convention is one field on ValuationRequestProto.',
      start: '16:09:22',
      end: '16:10:39',
    })
    feedback(db, {
      message:
        'Automated review cycle 1/3 failed — fix and re-implement.\n\nCode review findings:\n- **proto/valuation/request.proto:114** — Guardrail: yield_convention belongs on ValuationRequestProto.',
      at: '16:10:39',
    })
    run(db, IMPLEMENT, 4, {
      output: 'Moved yield_convention back to ValuationRequestProto = 90. · 1 repo check(s) passed',
      head: a4.head,
      turns: 39,
      start: '16:10:39',
      end: '16:19:03',
    })
    run(db, REVIEW, 3, { output: 'code review passed; QA review passed', start: '16:19:08', end: '16:20:03' })
  })()
}
