// HZ-983: GET /api/items/LM-522/attempts as the server answers it for LM-522's
// real rows (28 Nov 2026), with the trajectory flags its diffs give
// (domain/fixtures/attempt-trajectory-lm522.json). Read by
// AttemptsTimeline.test.jsx.

const diff = (files) => ({ status: 'ok', files, fileCount: files.length, truncatedFiles: 0 })
const none = { kind: 'retry', label: null, reason: null, cycle: null, fixPass: false }

export const LM522_ATTEMPTS = [
  {
    attempt: 1,
    state: 'stopped',
    startedAt: '2026-11-28 14:16:44',
    endedAt: '2026-11-28 15:27:31',
    trigger: { ...none, kind: 'approval', label: 'Review before execution' },
    result: 'Stopped by a guardrail rule',
    resumed: true,
    review: { verdict: 'none', summary: null },
    inputs: [],
    noNewInput: true,
    turns: null,
    durationMs: 241000,
    diff: { status: 'no_code', files: [], fileCount: 0, truncatedFiles: 0 },
    reverts: null,
    sameAs: null,
  },
  {
    attempt: 2,
    state: 'done',
    startedAt: '2026-11-28 15:28:37',
    endedAt: '2026-11-28 15:36:56',
    trigger: none,
    result: 'Added yield_convention as field 90 on ValuationRequestProto, per plan.',
    resumed: false,
    review: { verdict: 'pass', summary: 'code review passed; QA review passed' },
    inputs: [],
    noNewInput: true,
    turns: 24,
    durationMs: 499000,
    diff: diff([
      { name: 'proto/valuation/request.proto', additions: 6, deletions: 0 },
      { name: 'src/valuation/bond_pricer.rs', additions: 2, deletions: 0 },
      { name: 'tests/bond_pricer_test.rs', additions: 2, deletions: 0 },
    ]),
    reverts: null,
    sameAs: null,
  },
  {
    attempt: 3,
    state: 'done',
    startedAt: '2026-11-28 15:59:08',
    endedAt: '2026-11-28 16:09:17',
    trigger: { ...none, kind: 'owner_send_back', reason: 'move yield_convention to BondInput' },
    result: 'Moved yield_convention to BondInput = 3.',
    resumed: false,
    review: { verdict: 'fail', summary: 'code review failed; QA review failed — The guardrail says the option is one field on ValuationRequestProto.' },
    inputs: [{ kind: 'send_back_reason', text: 'move yield_convention to BondInput', at: '2026-11-28 15:59:08' }],
    noNewInput: false,
    turns: 34,
    durationMs: 609000,
    diff: diff([
      { name: 'proto/valuation/request.proto', additions: 1, deletions: 1 },
      { name: 'src/valuation/bond_pricer.rs', additions: 2, deletions: 2 },
      { name: 'tests/bond_pricer_test.rs', additions: 1, deletions: 1 },
    ]),
    reverts: null,
    sameAs: null,
  },
  {
    attempt: 4,
    state: 'done',
    startedAt: '2026-11-28 16:10:39',
    endedAt: '2026-11-28 16:19:03',
    trigger: { ...none, kind: 'review_send_back', cycle: '1/3' },
    result: 'Moved yield_convention back to ValuationRequestProto = 90.',
    resumed: false,
    review: { verdict: 'pass', summary: 'code review passed; QA review passed' },
    inputs: [
      {
        kind: 'review_findings',
        text: 'Code review findings:\n- proto/valuation/request.proto:114 — Guardrail: yield_convention belongs on ValuationRequestProto.',
        at: '2026-11-28 16:10:39',
      },
    ],
    noNewInput: false,
    turns: 39,
    durationMs: 504000,
    diff: diff([
      { name: 'proto/valuation/request.proto', additions: 1, deletions: 1 },
      { name: 'src/valuation/bond_pricer.rs', additions: 2, deletions: 2 },
      { name: 'tests/bond_pricer_test.rs', additions: 1, deletions: 1 },
    ]),
    reverts: { attempt: 3, restored: 8, changed: 8, undoesSendBack: true },
    sameAs: { attempt: 2, files: ['proto/valuation/request.proto', 'src/valuation/bond_pricer.rs', 'tests/bond_pricer_test.rs'] },
  },
]
