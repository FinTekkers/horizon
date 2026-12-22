// HZ-270 metric 5: the caretaker's decisions follow farm/roles/caretaker.md.
//
// Every case runs the REAL role file through parsePolicy — no hand-built
// policy — so a test here fails when the file and the evaluators drift. The
// last few cases prove the file drives behaviour (a changed marker changes the
// decision) and that a broken file throws rather than deciding.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { requiredStepIndex } from '../../domain/js/lifecycle.js'
import { REPO_ROOT } from './helpers/repoFiles.mjs'
import { DECISIONS, EVALUATORS, decide, parsePolicy, redact } from '../src/caretakerRules.js'

const POLICY_TEXT = readFileSync(join(REPO_ROOT, 'farm/roles/caretaker.md'), 'utf8')
const policy = parsePolicy(POLICY_TEXT)
const fixture = (name) => readFileSync(join(REPO_ROOT, 'server/test/fixtures/caretaker', name), 'utf8')

const G5 = requiredStepIndex('Approve the high-level design')
const G10 = requiredStepIndex('Review before execution')
const G13 = requiredStepIndex('Accept the code')
const G15 = requiredStepIndex('Review the work & close')

const facts = (over = {}) => ({
  artifact: '',
  runningKinds: [],
  mergeable: null,
  review: null,
  prReview: null,
  releaseTag: null,
  lastGoodTag: null,
  ...over,
})

test('parity: every rule in the role file has an evaluator, and every evaluator a rule', () => {
  const fileIds = policy.rules.map((r) => r.id).sort()
  assert.deepEqual(fileIds, Object.keys(EVALUATORS).sort())
  for (const rule of policy.rules) assert.ok(Object.hasOwn(DECISIONS, rule.decision), rule.id)
})

// ---- gate 5 ----

test('g5.approve: HZ-270\'s own options artifact approves option A — its prose "Blocking finding" is not a blocker', () => {
  const result = decide(G5, facts({ artifact: fixture('hz270-options.md') }), policy)
  assert.equal(result.decision, 'approve')
  assert.equal(result.ruleId, 'g5.approve')
  assert.match(result.reason, /recommended option A/)
})

test('g5.blocker: an open bullet under ## Blockers sends back with a comment naming it', () => {
  const artifact = `${fixture('hz270-options.md')}\n## Blockers\n- \`event.item_id\` is NOT NULL, so no table can hold the project event\n`
  const result = decide(G5, facts({ artifact }), policy)
  assert.equal(result.decision, 'send_back')
  assert.equal(result.ruleId, 'g5.blocker')
  assert.match(result.reason, /open blocker: `event.item_id` is NOT NULL/)
  assert.match(result.comment, /event.item_id/)
})

test('g5.blocker: "None." and ticked bullets are not open blockers', () => {
  for (const blockers of ['None.', '- None', '- [x] resolved: table approved']) {
    const artifact = `${fixture('hz270-options.md')}\n## Blockers\n${blockers}\n`
    assert.equal(decide(G5, facts({ artifact }), policy).decision, 'approve', blockers)
  }
})

// ---- gate 10 ----

test('g10.send_back: SEND BACK carries every action in the PM\'s list, sub-bullets included', () => {
  const result = decide(G10, facts({ artifact: fixture('hz270-pm-summary.md') }), policy)
  assert.equal(result.decision, 'send_back')
  assert.equal(result.ruleId, 'g10.send_back')
  assert.match(result.reason, /SEND BACK; 3 action\(s\)/)
  assert.ok(!result.reason.includes('\n'), 'the reason must be one line')
  for (const action of [
    'pick a real gate 15 fact and write it into the plan.',
    'define a structured blocker marker in `farm/roles/caretaker.md`',
    'revise the plan as follows:',
    'Gate 13 reads structured output.',
    '`loadPolicy` uses `readFarmFile`.',
  ]) {
    assert.ok(result.comment.includes(action), `missing from the comment: ${action}`)
  }
  assert.ok(!result.comment.includes('HZ-245'), 'the ## Overlap section leaked into the comment')
})

for (const verdict of ['PROCEED', 'PROCEED WITH CONDITIONS']) {
  test(`g10.approve: **${verdict}** approves`, () => {
    const artifact = `## Recommendation\n**${verdict}** — the plan is sound.\n## Actions\nNone.\n`
    const result = decide(G10, facts({ artifact }), policy)
    assert.equal(result.decision, 'approve')
    assert.equal(result.ruleId, 'g10.approve')
    assert.equal(result.reason, `PM said ${verdict}`)
  })
}

// 18 Dec: the PM closes the bold verdict with punctuation inside it. 11
// Horizon items pinged the owner because no marker matched.
for (const [written, verdict] of [
  ['**PROCEED WITH CONDITIONS.**', 'PROCEED WITH CONDITIONS'],
  ['**PROCEED.**', 'PROCEED'],
  ['**PROCEED WITH CONDITIONS:**', 'PROCEED WITH CONDITIONS'],
]) {
  test(`g10.approve: ${written} approves as ${verdict}`, () => {
    const artifact = `## Recommendation\n${written} This is a small, one-file routing fix that both reviewers pass.\n## Actions\nNone.\n`
    const result = decide(G10, facts({ artifact }), policy)
    assert.equal(result.ruleId, 'g10.approve')
    assert.equal(result.reason, `PM said ${verdict}`)
  })
}

test('g10.send_back: **SEND BACK.** still sends back', () => {
  const artifact = '## Recommendation\n**SEND BACK.** The plan misses the migration.\n## Actions\n- Add the migration.\n'
  const result = decide(G10, facts({ artifact }), policy)
  assert.equal(result.ruleId, 'g10.send_back')
})

// ---- gate 13 ----

const G13_MATRIX = [
  ['review pass, merges cleanly', { review: 'pass', mergeable: 1 }, 'approve', 'g13.approve'],
  ['does not merge cleanly', { review: 'pass', mergeable: 0 }, 'resolve_conflicts', 'g13.conflicts'],
  ['a resolve run in progress', { review: 'pass', mergeable: 0, runningKinds: ['resolve'] }, 'wait', 'g13.wait'],
  ['a premerge run in progress', { review: 'pass', mergeable: 1, runningKinds: ['premerge'] }, 'wait', 'g13.wait'],
  ['review failed (forwarded)', { review: 'fail', mergeable: 1 }, 'ping_human', null],
  ['mergeability unknown', { review: 'pass', mergeable: null }, 'ping_human', null],
  // HZ-1048: a GitHub request for changes waits, conflicts or not; an approval
  // or no review decides as before.
  ['changes requested on GitHub, merges cleanly', { review: 'pass', mergeable: 1, prReview: 'changes_requested' }, 'wait', 'g13.pr_changes_requested'],
  ['changes requested on GitHub, with conflicts', { review: 'pass', mergeable: 0, prReview: 'changes_requested' }, 'wait', 'g13.pr_changes_requested'],
  ['approved on GitHub, merges cleanly', { review: 'pass', mergeable: 1, prReview: 'approved' }, 'approve', 'g13.approve'],
  ['approved on GitHub, with conflicts', { review: 'pass', mergeable: 0, prReview: 'approved' }, 'resolve_conflicts', 'g13.conflicts'],
]
for (const [name, over, decision, ruleId] of G13_MATRIX) {
  test(`gate 13: ${name} -> ${decision}`, () => {
    const result = decide(G13, facts(over), policy)
    assert.equal(result.decision, decision)
    assert.equal(result.ruleId, ruleId)
  })
}

test('g13.pr_changes_requested: its reason matches decideAcceptGate’s wait', () => {
  const result = decide(G13, facts({ review: 'pass', mergeable: 1, prReview: 'changes_requested' }), policy)
  assert.equal(result.reason, 'a reviewer requested changes on GitHub')
})

// ---- gate 15 ----

test('g15.approve: the release tag equals the target\'s last-good tag', () => {
  const result = decide(G15, facts({ releaseTag: 'v2026.10.02-1', lastGoodTag: 'v2026.10.02-1' }), policy)
  assert.equal(result.decision, 'approve')
  assert.equal(result.ruleId, 'g15.approve')
})

for (const [name, over] of [
  ['a different last-good tag (deploy failed health)', { releaseTag: 'v2026.10.02-1', lastGoodTag: 'v2026.10.01-3' }],
  ['no last-good tag on record', { releaseTag: 'v2026.10.02-1', lastGoodTag: null }],
  ['no release published', { releaseTag: null, lastGoodTag: null }],
]) {
  test(`g15.ping: ${name} pings the human`, () => {
    const artifact = 'published release v2026.10.02-1 — the self-deploy webhook will pull it to shoreward.ai'
    const result = decide(G15, facts({ artifact, ...over }), policy)
    assert.equal(result.decision, 'ping_human')
    assert.equal(result.ruleId, 'g15.ping')
  })
}

// ---- precedence: "operator must decide" beats every approve ----

test('precedence: an operator-decide line beats approve at gate 5 and gate 10, with "ruling needed"', () => {
  const g5 = `${fixture('hz270-options.md')}\n- **Operator must decide:** whether project_event is acceptable\n`
  const r5 = decide(G5, facts({ artifact: g5 }), policy)
  assert.equal(r5.decision, 'ping_human')
  assert.equal(r5.ruleId, 'any.operator_decide')
  assert.match(r5.reason, /^ruling needed: whether project_event is acceptable/)

  const g10 = '## Recommendation\n**PROCEED** — fine.\nOperator must decide: the gate 15 fact\n'
  const r10 = decide(G10, facts({ artifact: g10 }), policy)
  assert.equal(r10.decision, 'ping_human')
  assert.match(r10.reason, /ruling needed/)
})

test('HZ-685: an unfiled narrowing pings the human instead of g10.approve; filed and linked, it approves', () => {
  const artifact = '## Recommendation\n**PROCEED** — part 2 deferred.\n'
  const reason = 'the outcome or metric defers work to a follow-up item, but no follow-up is filed and linked'
  const unfiled = decide(G10, facts({ artifact, narrowing: { ok: false, reason } }), policy)
  assert.equal(unfiled.decision, 'ping_human')
  assert.equal(unfiled.ruleId, 'any.unfiled_narrowing')
  assert.equal(unfiled.reason, reason)

  const filed = decide(G10, facts({ artifact, narrowing: { ok: true } }), policy)
  assert.equal(filed.decision, 'approve')
  assert.equal(filed.ruleId, 'g10.approve')
  // No fact (any gate but 5 and 10) leaves every other rule as it was.
  assert.equal(decide(G10, facts({ artifact, narrowing: null }), policy).ruleId, 'g10.approve')
})

test('precedence: a phrase merely quoting `operator must decide` is not a ruling request', () => {
  // HZ-270's own PM summary quotes the phrase in its test contract.
  assert.equal(decide(G10, facts({ artifact: fixture('hz270-pm-summary.md') }), policy).decision, 'send_back')
})

test('precedence: a running pre-merge beats resolve conflicts at gate 13', () => {
  const result = decide(G13, facts({ mergeable: 0, runningKinds: ['premerge'] }), policy)
  assert.equal(result.decision, 'wait')
})

// ---- the file drives behaviour ----

test('policy mutation: changing a marker in the file changes the decision, and the old marker stops working', () => {
  const mutated = parsePolicy(POLICY_TEXT.replace('"## Blockers"', '"## Stop signs"'))
  const oldMarker = `${fixture('hz270-options.md')}\n## Blockers\n- something\n`
  const newMarker = `${fixture('hz270-options.md')}\n## Stop signs\n- something\n`
  assert.equal(decide(G5, facts({ artifact: oldMarker }), mutated).decision, 'approve')
  assert.equal(decide(G5, facts({ artifact: newMarker }), mutated).decision, 'send_back')
  // And the real file is the other way round.
  assert.equal(decide(G5, facts({ artifact: oldMarker }), policy).decision, 'send_back')
  assert.equal(decide(G5, facts({ artifact: newMarker }), policy).decision, 'approve')
})

test('policy mutation: dropping a rule from the file removes the behaviour', () => {
  const text = POLICY_TEXT.replace(/\s*\{ "id": "g13\.conflicts"[^\n]*\n/, '\n')
  assert.throws(() => parsePolicy(POLICY_TEXT.replace('"g13.conflicts"', '"g13.nope"')), /no evaluator/)
  const trimmed = parsePolicy(text)
  assert.equal(decide(G13, facts({ mergeable: 0 }), trimmed).decision, 'ping_human')
})

test('a broken policy throws instead of deciding', () => {
  assert.throws(() => parsePolicy('no block here'), /no caretaker-rules block/)
  assert.throws(() => parsePolicy('```caretaker-rules\n{bad json\n```'))
  assert.throws(() => parsePolicy('```caretaker-rules\n{"rules":[{"id":"g15.ping","gate":"No such step","decision":"ping_human"}]}\n```'))
})

test('redact strips token values and caps to one line', () => {
  process.env.GITHUB_TOKEN = 'tok123'
  try {
    assert.equal(redact('a\nb tok123 c'), 'a b [redacted] c')
    assert.equal(redact('x'.repeat(500)).length, 200)
  } finally {
    delete process.env.GITHUB_TOKEN
  }
})

// ---- gate 5: recommendation phrasing (HZ-299) ----

const ENSEMBLE_TEXT = readFileSync(join(REPO_ROOT, 'farm/roles/ensemble.md'), 'utf8')
const g5 = (recommendation, blockers = 'None.') =>
  `## Options\n\n### A — one\n### B — two\n### C — three\n\n## Recommendation\n\n${recommendation}\n\n## Blockers\n\n${blockers}\n`
const g5Decide = (recommendation, blockers, p = policy) => decide(G5, facts({ artifact: g5(recommendation, blockers) }), p)

test('ensemble role: the Recommendation ends with the fixed `Recommended option: <letter>` line, headings in order', () => {
  assert.match(ENSEMBLE_TEXT, /End '## Recommendation' with one final line, exactly `Recommended option: <letter>`/)
  const rec = ENSEMBLE_TEXT.indexOf("'## Recommendation' with rationale")
  assert.ok(rec !== -1 && rec < ENSEMBLE_TEXT.indexOf("then '## Blockers'"))
})

const G5_PHRASES = [
  ['Recommended option: A', 'A'],
  ['Approve Option A', 'A'],
  ['**Approve Option A.**', 'A'],
  ['Recommended: A', 'A'],
  ['Option A is recommended', 'A'],
  ['choose A', 'A'],
  ['recommend Option B', 'B'],
  ['go with option C', 'C'],
  ['- Recommended option: A', 'A'],
  ['* Recommended option: A', 'A'],
  ['> Recommended option: A', 'A'],
  ['1. Recommended option: A', 'A'],
]
test('g5.approve: each phrase approves with its option letter, twice against one parsed policy', () => {
  for (let round = 0; round < 2; round++) {
    for (const [text, letter] of G5_PHRASES) {
      const result = g5Decide(`Some rationale here.\n\n${text}`)
      assert.equal(result.decision, 'approve', `${text} (round ${round})`)
      assert.equal(result.ruleId, 'g5.approve', text)
      assert.equal(result.reason, `recommended option ${letter}`, text)
    }
  }
})

test('g5.approve: a Recommendation naming no option pings the human', () => {
  const result = g5Decide('All options look viable.')
  assert.equal(result.decision, 'ping_human')
  assert.equal(result.ruleId, null)
})

for (const name of ['hz296-options.md', 'us193-options.md', 'hz299-options.md']) {
  test(`g5.approve: ${name} (real options text, Blockers: None) approves option A`, () => {
    const result = decide(G5, facts({ artifact: fixture(name) }), policy)
    assert.equal(result.decision, 'approve')
    assert.equal(result.ruleId, 'g5.approve')
    assert.equal(result.reason, 'recommended option A')
  })
}

test('g5.blocker: Blockers "None", "None." or empty is not open; HZ-296 text still approves', () => {
  const body = fixture('hz296-options.md').replace(/## Blockers[\s\S]*$/, '')
  for (const blockers of ['None', 'None.', '']) {
    const result = decide(G5, facts({ artifact: `${body}## Blockers\n\n${blockers}\n` }), policy)
    assert.equal(result.decision, 'approve', JSON.stringify(blockers))
    assert.equal(result.reason, 'recommended option A')
  }
})

test('g5.blocker: a real Blockers bullet sends back even when the Recommendation names an option', () => {
  const result = g5Decide('Recommended option: A', '- `GMAIL_REFRESH_TOKEN` is not provisioned')
  assert.equal(result.decision, 'send_back')
  assert.equal(result.ruleId, 'g5.blocker')
})

for (const text of [
  'Option A is not recommended',
  'do not choose A',
  'don’t choose A',
  "don't choose A",
  'reject Option B',
]) {
  test(`g5.approve: negated phrasing "${text}" pings the human`, () => {
    assert.equal(g5Decide(text).decision, 'ping_human')
  })
}

for (const [name, text] of [
  ['the canonical line plus "go with B"', 'We could go with B.\n\nRecommended option: A'],
  ['an unclosed quote before a second option on a new line', "Approve Option A. The 'fast path idea\ngo with B"],
]) {
  test(`g5.approve: two different options (${name}) pings the human`, () => {
    assert.equal(g5Decide(text).decision, 'ping_human')
  })
}

test('g5.approve: an option phrase outside ## Recommendation does not approve', () => {
  const artifact = '## Options\n\nchoose A\n\n## Recommendation\n\nAll options look viable.\n\n## Blockers\n\nNone.\n'
  assert.equal(decide(G5, facts({ artifact }), policy).decision, 'ping_human')
})

test('g5.approve: a quoted example is not a recommendation', () => {
  assert.equal(g5Decide("If the prose says 'go with B', that pings.\n\nRecommended option: A").reason, 'recommended option A')
})

test('policy mutation: dropping a negation from the file lets that negated phrase approve', () => {
  const mutated = parsePolicy(POLICY_TEXT.replace('"\\\\bnot\\\\b", ', ''))
  assert.equal(g5Decide('do not choose A', 'None.', mutated).decision, 'approve')
  assert.equal(g5Decide('do not choose A').decision, 'ping_human')
})

test('HZ-299 changed only g5.approve: every other rule parses as before', () => {
  const others = policy.rules.filter((r) => r.id !== 'g5.approve' && !r.id.startsWith('g10.trivial.'))
  assert.deepEqual(
    others.map(({ gateIndex, ...r }) => r),
    [
      { id: 'any.operator_decide', gate: 'any', decision: 'ping_human', linePrefix: 'operator must decide:' },
      // HZ-685 added this rule; it reads a fact, no markers.
      { id: 'any.unfiled_narrowing', gate: 'any', decision: 'ping_human' },
      { id: 'g5.blocker', gate: 'Approve the high-level design', decision: 'send_back', section: '## Blockers' },
      { id: 'g10.send_back', gate: 'Review before execution', decision: 'send_back', section: '## Recommendation',
        markers: ['**SEND BACK**'], commentSection: '## Actions' },
      { id: 'g10.approve', gate: 'Review before execution', decision: 'approve', section: '## Recommendation',
        markers: ['**PROCEED WITH CONDITIONS**', '**PROCEED**'] },
      { id: 'g13.wait', gate: 'Accept the code', decision: 'wait', kinds: ['premerge', 'resolve'] },
      // HZ-1048 added this rule; it reads the GitHub review fact.
      { id: 'g13.pr_changes_requested', gate: 'Accept the code', decision: 'wait', prReview: 'changes_requested' },
      { id: 'g13.conflicts', gate: 'Accept the code', decision: 'resolve_conflicts', mergeable: 0 },
      { id: 'g13.approve', gate: 'Accept the code', decision: 'approve', review: 'pass', mergeable: 1 },
      { id: 'g15.approve', gate: 'Review the work & close', decision: 'approve' },
      { id: 'g15.ping', gate: 'Review the work & close', decision: 'ping_human' },
    ],
  )
})

// ---- gate 10, trivial lane (HZ-1077) ----
//
// The trivial lane skips "Summarize reviews & recommend", so its source
// artifact is QA's review and facts.reviews holds the plan and QA runs.

const TRIVIAL = 'trivial'
const PLAN_LABEL = 'Draft implementation plan'
const QA_LABEL = 'QA reviews the test plan'
// `lane` given as undefined stays undefined: a default would hide that case.
const trivialFacts = (qa, opts = {}) => {
  const { planSummary = 'Drafted a two-line copy edit plan.', qaSummary = 'Found no negative impact.' } = opts
  return facts({
    artifact: qa,
    lane: Object.hasOwn(opts, 'lane') ? opts.lane : TRIVIAL,
    reviews: [
      { label: PLAN_LABEL, summary: planSummary, artifact: fixture('trivial-plan.md') },
      { label: QA_LABEL, summary: qa ? qaSummary : '', artifact: qa },
    ],
  })
}
const withVerdict = (verdict) => fixture('trivial-qa-pass.md').replace('**pass**', verdict)

test('g10.trivial.approve: QA passed and no review raised a blocker approves, reason "trivial lane: QA passed"', () => {
  const result = decide(G10, trivialFacts(fixture('trivial-qa-pass.md')), policy)
  assert.equal(result.decision, 'approve')
  assert.equal(result.ruleId, 'g10.trivial.approve')
  assert.equal(result.reason, 'trivial lane: QA passed')
})

test('g10.trivial.send_back: QA said block sends back with that review\'s findings', () => {
  const result = decide(G10, trivialFacts(fixture('trivial-qa-block.md')), policy)
  assert.equal(result.decision, 'send_back')
  assert.equal(result.ruleId, 'g10.trivial.send_back')
  assert.equal(result.reason, 'trivial lane: QA said block')
  for (const line of [
    '## What could break',
    '- `ui/e2e/14-board-empty.spec.js` line 22 asserts the old string. It will fail.',
    '- The plan does not update that spec.',
    '## What depends on it',
    '- `docs/screens.md` quotes the old empty-state text.',
  ]) {
    assert.ok(result.comment.includes(line), `missing from the comment: ${line}`)
  }
})

test('g10.trivial: QA passed but the plan\'s summary names a blocking finding pings, never approves', () => {
  for (const planSummary of [
    'Drafted the plan; the edit is not small (four files), so this is a blocking finding.',
    'Input looked truncated: the guardrails stop mid-line.',
  ]) {
    const result = decide(G10, trivialFacts(fixture('trivial-qa-pass.md'), { planSummary }), policy)
    assert.equal(result.decision, 'ping_human', planSummary)
    assert.equal(result.ruleId, 'g10.trivial.ping')
    assert.equal(result.reason, 'trivial lane: QA passed, but a review raised a blocker')
  }
})

test('g10.trivial: QA passed but another review\'s verdict says block pings', () => {
  const f = trivialFacts(fixture('trivial-qa-pass.md'))
  f.reviews[0] = { label: PLAN_LABEL, summary: 'Drafted.', artifact: '## Verdict\n**block**\n' }
  const result = decide(G10, f, policy)
  assert.equal(result.decision, 'ping_human')
  assert.equal(result.ruleId, 'g10.trivial.ping')
})

test('g10.trivial: a missing or unreadable QA review pings, never approves or sends back', () => {
  const cases = [
    ['missing', '', 'trivial lane: QA review missing'],
    ['no verdict section', fixture('trivial-qa-pass.md').replace(/## Verdict[\s\S]*$/, ''), 'trivial lane: QA verdict unreadable'],
    ['garbled verdict', withVerdict('looks fine to me'), 'trivial lane: QA verdict unreadable'],
    ['block, input truncated', withVerdict('**block — input truncated**'), 'trivial lane: QA verdict unreadable'],
  ]
  for (const [name, qa, reason] of cases) {
    const result = decide(G10, trivialFacts(qa), policy)
    assert.equal(result.decision, 'ping_human', name)
    assert.equal(result.ruleId, 'g10.trivial.ping', name)
    assert.equal(result.reason, reason, name)
  }
})

test('g10.trivial fails closed: pass-with-conditions pings; a verdict holding pass and block never approves', () => {
  const conditions = decide(G10, trivialFacts(withVerdict('**pass-with-conditions**\n- update the spec')), policy)
  assert.equal(conditions.decision, 'ping_human')
  assert.equal(conditions.reason, 'trivial lane: QA passed with conditions')
  for (const verdict of ['**pass** but also **block**', '**block** — not a **pass**']) {
    assert.notEqual(decide(G10, trivialFacts(withVerdict(verdict)), policy).decision, 'approve', verdict)
  }
  // Punctuation inside the bold (the #1071 fix) still reads as a pass.
  assert.equal(decide(G10, trivialFacts(withVerdict('**pass.**')), policy).ruleId, 'g10.trivial.approve')
})

test('g10.trivial fails closed: no lane or an unknown lane never uses a g10.trivial rule', () => {
  for (const lane of [null, undefined, 'unknown']) {
    for (const name of ['trivial-qa-pass.md', 'trivial-qa-block.md']) {
      const result = decide(G10, trivialFacts(fixture(name), { lane }), policy)
      assert.equal(result.decision, 'ping_human', `${lane} ${name}`)
      assert.equal(result.ruleId, null, `${lane} ${name}`)
    }
  }
})

test('g10.trivial changes only gate 10: the pass fixture on the trivial lane at gates 13 and 15 uses no g10.trivial rule', () => {
  for (const gate of [G13, G15]) {
    const result = decide(gate, trivialFacts(fixture('trivial-qa-pass.md')), policy)
    assert.ok(!String(result.ruleId).startsWith('g10.trivial.'), `${gate}: ${result.ruleId}`)
  }
})

test('non-trivial items still go through g10.approve / g10.send_back; no ## Recommendation still pings', () => {
  const none = decide(G10, facts({ artifact: '## Summary\nThe reviews look fine.\n' }), policy)
  assert.equal(none.decision, 'ping_human')
  assert.equal(none.ruleId, null)
  assert.equal(none.reason, 'no rule matched; a human needs to look')
  // A QA **pass** artifact on an item with no lane is not a trivial approval.
  assert.equal(decide(G10, facts({ artifact: fixture('trivial-qa-pass.md') }), policy).ruleId, null)
  const proceed = `${fixture('trivial-qa-pass.md')}\n## Recommendation\n**PROCEED** — fine.\n`
  assert.equal(decide(G10, facts({ artifact: proceed }), policy).ruleId, 'g10.approve')
  const back = `${fixture('trivial-qa-pass.md')}\n## Recommendation\n**SEND BACK**\n## Actions\n- fix it\n`
  assert.equal(decide(G10, facts({ artifact: back }), policy).ruleId, 'g10.send_back')
})
