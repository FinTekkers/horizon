// HZ-983: an item's implement attempts, one row each, for the attempts
// timeline on the item page (GET /api/items/:id/attempts). Each row says what
// started the attempt, what it did, what the automated review said, what it
// was told that the attempt before it was not, and whether it reverts or
// repeats an earlier attempt (domain/js/attemptTrajectory.js).
//
// Read-only, built from stored rows only: step_run (the implement and review
// runs), feedback and gate_decision. It writes nothing and changes nothing
// about how attempts run, retry or get reviewed. Triggers come from those
// structured rows, never from event text; the one text it reads is the
// server's own fixed "Automated (fix-pass) review cycle n/m" feedback prefix
// (orchestrator.js formatReviewFeedback / formatFixFeedback), whose cycle is
// the count the implement agent was actually told.
//
// Feedback belongs to the attempt it was delivered to: delivered_at falls
// before that attempt ended. A row not delivered yet belongs to the next,
// queued attempt. Gate decisions belong to the window between the previous
// attempt's end and this attempt's start.
//
// Safety: summaries, reasons and findings only. A run's output is read for
// its first summary segment and never sent; artifacts, shas, paths, prompts
// and token counts never leave this file. Every text goes through redact()
// and a host-path strip, and ATTEMPTS_RESPONSE_SCHEMA is an allowlist.

import { db } from './db.js'
import { nextStepAttempt, parseSourceShas } from './store.js'
import { redact } from './caretakerRules.js'
import { IMPLEMENT_STEP_INDEX, REVIEW_STEP_INDEX, STEPS, stepKeyAt } from '../../domain/js/lifecycle.js'
import { revertsAttempt, sameResultAs } from '../../domain/js/attemptTrajectory.js'
import { parseStoredUtc } from '../../domain/js/runTime.js'

const SHA_RE = /^[0-9a-f]{40}$/
const TEXT_MAX = 1000
const SUMMARY_MAX = 200
const DIFF_FILES_MAX = 50
// orchestrator.js's fixed first line of a failed review's feedback.
const REVIEW_FEEDBACK_RE = /^Automated (fix-pass )?review cycle (\d+)\/(\d+) failed\b/
// farm/step_agent.py's _review_summary prefix.
const REVIEW_SUMMARY_RE = /^code review (passed|failed); QA review (passed|failed)/
// Absolute host paths, wherever they start a word.
const HOST_PATH_RE = /(?<![\w.~-])\/(?:home|tmp|root|var|opt|etc|srv|mnt|private|Users)\/[^\s"'`)\]]*/g

const selectRuns = db.prepare(
  `SELECT id, attempt, status, rule_blocked, output, source_shas, num_turns, started_at, ended_at
     FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL ORDER BY id`,
)
const selectReviews = db.prepare(
  `SELECT id, status, output, verdict, verdict_summary, started_at, ended_at
     FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL ORDER BY id`,
)
const selectFeedback = db.prepare('SELECT target, message, step_key, created_at, delivered_at FROM feedback WHERE item_id = ? ORDER BY id')
const selectGates = db.prepare('SELECT step_index, decision, notes, created_at FROM gate_decision WHERE item_id = ? ORDER BY id')

// redact() covers tokens and secret env values; this strips host paths and
// caps the length. Private to this file until a second caller needs it.
function clean(text, max = TEXT_MAX) {
  const out = redact(text, { oneLine: false }).replace(HOST_PATH_RE, '[path]').trim()
  return out.length > max ? `${out.slice(0, max - 1)}…` : out
}

// A run's own summary: the first " · " segment of its stored output, which is
// the agent's summary line before the server's check and PR notes.
function summaryOf(output) {
  const first = String(output ?? '').split(' · ')[0].split('\n')[0]
  return first.trim() ? clean(first, SUMMARY_MAX) : null
}

const ms = (stored) => parseStoredUtc(stored)
const before = (a, b) => (ms(a) ?? 0) <= (ms(b) ?? 0)

function stateOf(run, activeRun) {
  if (run.status === 'active') return activeRun?.id === run.id && activeRun.state === 'queued' ? 'queued' : 'running'
  return run.status === 'done' ? 'done' : 'stopped'
}

function resultOf(group) {
  const last = group.runs.at(-1)
  if (group.state === 'running') return 'Running'
  if (group.state === 'queued') return 'Queued'
  if (group.state === 'done') return summaryOf(last.output) ?? 'Done'
  if (group.blocked) return 'Stopped by a guardrail rule'
  return last.status === 'superseded' ? 'Replaced by a new attempt' : 'Stopped'
}

function groupRuns(runs, activeRun, repo, now) {
  const byAttempt = new Map()
  for (const run of runs) {
    if (!byAttempt.has(run.attempt)) byAttempt.set(run.attempt, [])
    byAttempt.get(run.attempt).push(run)
  }
  return [...byAttempt.entries()]
    .sort(([a], [b]) => a - b)
    .map(([attempt, list]) => {
      const last = list.at(-1)
      const blocked = list.some((r) => r.rule_blocked === 1)
      const turns = list.filter((r) => r.num_turns != null)
      const head = [...list].reverse().map((r) => parseSourceShas(r.source_shas)?.[repo]).find((sha) => SHA_RE.test(sha || '')) ?? null
      const group = {
        attempt,
        runs: list,
        state: stateOf(last, activeRun),
        startedAt: list[0].started_at,
        endedAt: last.status === 'active' ? null : last.ended_at,
        blocked,
        resumed: blocked && last.rule_blocked !== 1,
        head,
        turns: turns.length ? turns.reduce((n, r) => n + r.num_turns, 0) : null,
        durationMs: list.reduce((n, r) => {
          const start = ms(r.started_at)
          const end = r.status === 'active' ? now : ms(r.ended_at)
          return start != null && end != null && end > start ? n + (end - start) : n
        }, 0),
      }
      group.result = resultOf(group)
      return group
    })
}

// The attempt each relevant feedback row reached: the first whose end is at
// or after its delivery; not delivered yet, the queued attempt (if any).
function assignFeedback(groups, feedback) {
  const implKey = stepKeyAt(IMPLEMENT_STEP_INDEX)
  const implAgent = STEPS[IMPLEMENT_STEP_INDEX].agent
  for (const row of feedback) {
    if (row.target !== implAgent && row.step_key !== implKey) continue
    const group = row.delivered_at
      ? groups.find((g) => g.state !== 'queued' && (g.endedAt == null || before(row.delivered_at, g.endedAt)))
      : groups.find((g) => g.synthetic)
    if (group) group.feedback.push(row)
  }
}

function classify(row) {
  const review = REVIEW_FEEDBACK_RE.exec(row.message)
  if (review) return { kind: 'review', cycle: `${review[2]}/${review[3]}`, fixPass: !!review[1] }
  if (row.step_key === stepKeyAt(IMPLEMENT_STEP_INDEX)) return { kind: 'send_back' }
  return { kind: 'queued' }
}

// What started attempt i: the latest send-back or approval in its window,
// else a retry (owner resume, auto-retry, restart).
function triggerOf(groups, i, gates) {
  const group = groups[i]
  const prevEnd = i > 0 ? (groups[i - 1].endedAt ?? groups[i - 1].startedAt) : null
  const inWindow = (at) => (prevEnd == null || !before(at, prevEnd)) && (group.startedAt == null || before(at, group.startedAt))
  const candidates = []
  for (const row of group.feedback) {
    const c = classify(row)
    if (c.kind === 'review') candidates.push({ at: row.created_at, rank: 2, trigger: { kind: 'review_send_back', label: null, reason: null, cycle: c.cycle, fixPass: c.fixPass } })
    if (c.kind === 'send_back') candidates.push({ at: row.created_at, rank: 2, trigger: { kind: 'owner_send_back', label: null, reason: clean(row.message), cycle: null, fixPass: false } })
  }
  for (const gate of gates) {
    if (!inWindow(gate.created_at)) continue
    if (gate.decision === 'rejected') {
      candidates.push({ at: gate.created_at, rank: 2, trigger: { kind: 'owner_send_back', label: null, reason: gate.notes ? clean(gate.notes) : null, cycle: null, fixPass: false } })
    } else if (gate.step_index < IMPLEMENT_STEP_INDEX) {
      candidates.push({ at: gate.created_at, rank: 1, trigger: { kind: 'approval', label: STEPS[gate.step_index]?.label ?? null, reason: null, cycle: null, fixPass: false } })
    }
  }
  candidates.sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0) || a.rank - b.rank)
  return candidates.at(-1)?.trigger ?? { kind: 'retry', label: null, reason: null, cycle: null, fixPass: false }
}

// What attempt i had that attempt i-1 did not, each with its text.
function inputsOf(groups, i, gates) {
  if (i === 0) return []
  const group = groups[i]
  const inputs = []
  for (const row of group.feedback) {
    const c = classify(row)
    if (c.kind === 'review') {
      // The fixed header line is the trigger's cycle; the bold markers are markdown.
      const findings = row.message.split('\n').slice(1).join('\n').replace(/\*\*/g, '').trim()
      inputs.push({ kind: 'review_findings', text: clean(findings || row.message), at: row.created_at })
    } else {
      inputs.push({ kind: c.kind === 'send_back' ? 'send_back_reason' : 'queued_feedback', text: clean(row.message), at: row.created_at })
    }
  }
  // A rejection whose notes reached no feedback row (boot recovery's) still counts.
  const prevEnd = groups[i - 1].endedAt ?? groups[i - 1].startedAt
  for (const gate of gates) {
    if (gate.decision !== 'rejected' || !gate.notes || before(gate.created_at, prevEnd)) continue
    if (group.startedAt != null && !before(gate.created_at, group.startedAt)) continue
    const text = clean(gate.notes)
    if (!inputs.some((input) => input.kind === 'send_back_reason' && input.text === text)) inputs.push({ kind: 'send_back_reason', text, at: gate.created_at })
  }
  return inputs.sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0))
}

function reviewVerdict(run, nextStart, feedback) {
  if (run.verdict === 'pass' || run.verdict === 'fail') return run.verdict
  if (run.status === 'active') return 'running'
  const sentBack = feedback.some(
    (f) => REVIEW_FEEDBACK_RE.test(f.message) && !before(f.created_at, run.started_at) && (nextStart == null || before(f.created_at, nextStart)),
  )
  if (sentBack) return 'fail'
  const summary = REVIEW_SUMMARY_RE.exec(String(run.output ?? ''))
  if (summary) return summary[1] === 'failed' || summary[2] === 'failed' ? 'fail' : 'pass'
  return run.status === 'done' ? 'pass' : 'none'
}

// The latest review that started after attempt i ended and before the next began.
function reviewOf(groups, i, reviews, feedback) {
  const group = groups[i]
  if (group.endedAt == null || group.state !== 'done') return { verdict: 'none', summary: null }
  const nextStart = groups[i + 1]?.startedAt ?? null
  const run = reviews.filter((r) => before(group.endedAt, r.started_at) && (nextStart == null || !before(nextStart, r.started_at))).at(-1)
  if (!run) return { verdict: 'none', summary: null }
  const verdict = reviewVerdict(run, nextStart, feedback)
  if (verdict === 'none') return { verdict, summary: null }
  const summary = run.verdict_summary ? clean(run.verdict_summary, 300) : run.status === 'done' ? summaryOf(run.output) : null
  return { verdict, summary }
}

// The rows without diffs: DB only, synchronous. `item` is store.getItem's
// shape (id, cursor, repo, activeRun).
export function attemptRows(item, { now = Date.now() } = {}) {
  const runs = selectRuns.all(item.id, IMPLEMENT_STEP_INDEX)
  if (runs.length === 0) return []
  const activeRun = item.activeRun?.step_index === IMPLEMENT_STEP_INDEX ? item.activeRun : null
  const groups = groupRuns(runs, activeRun, item.repo, now)
  // The next attempt, sent back or retried but not dispatched yet, has no run
  // row: it gets a queued row so its inputs show before it starts.
  const live = groups.some((g) => g.state === 'running' || g.state === 'queued')
  if (item.cursor === IMPLEMENT_STEP_INDEX && !live) {
    const next = nextStepAttempt(item.id, IMPLEMENT_STEP_INDEX).attempt
    if (next > groups.at(-1).attempt) {
      groups.push({ attempt: next, runs: [], state: 'queued', synthetic: true, startedAt: null, endedAt: null, blocked: false, resumed: false, head: null, turns: null, durationMs: 0, result: 'Queued' })
    }
  }
  for (const g of groups) g.feedback = []
  const feedback = selectFeedback.all(item.id)
  const gates = selectGates.all(item.id)
  const reviews = selectReviews.all(item.id, REVIEW_STEP_INDEX)
  assignFeedback(groups, feedback)
  return groups.map((group, i) => {
    const inputs = inputsOf(groups, i, gates)
    return {
      attempt: group.attempt,
      state: group.state,
      startedAt: group.startedAt,
      endedAt: group.endedAt,
      trigger: triggerOf(groups, i, gates),
      result: group.result,
      resumed: group.resumed,
      review: reviewOf(groups, i, reviews, feedback),
      inputs,
      noNewInput: inputs.length === 0,
      turns: group.turns,
      durationMs: group.state === 'queued' ? null : group.durationMs,
      head: group.head,
    }
  })
}

async function diffOf(row, prevHead, { repo, compare, defaultBranch }) {
  if (!row.head) return { status: 'no_code' }
  if (!compare || !repo) return { status: 'diff_unavailable' }
  try {
    const result = await compare(repo, defaultBranch, row.head)
    const step = prevHead ? await compare(repo, prevHead, row.head) : result
    return { status: 'ok', resultFiles: result.files, stepFiles: step.files }
  } catch {
    return { status: 'diff_unavailable' }
  }
}

// The full timeline: rows plus each attempt's diff and trajectory flags.
// `compare(repo, base, head)` is GitHub's compareFiles, or null when the
// item's repo is not on GitHub; any failure leaves that row "diff
// unavailable" and unflagged, never an error.
export async function attemptTimeline(item, { compare = null, defaultBranch = 'main', now = Date.now() } = {}) {
  const rows = attemptRows(item, { now })
  const diffs = await Promise.all(
    rows.map((row, i) => {
      const prevHead = rows.slice(0, i).reverse().find((r) => r.head)?.head ?? null
      return diffOf(row, prevHead, { repo: item.repo, compare, defaultBranch })
    }),
  )
  const ok = (i) => diffs[i].status === 'ok'
  const reverts = revertsAttempt(rows.map((row, i) => ({ attempt: row.attempt, stepFiles: ok(i) ? diffs[i].stepFiles : null })))
  const same = sameResultAs(rows.map((row, i) => ({ attempt: row.attempt, resultFiles: ok(i) ? diffs[i].resultFiles : null })))
  return rows.map(({ head, ...row }, i) => {
    const d = diffs[i]
    const files = ok(i) ? d.stepFiles : []
    const reverted = reverts.get(row.attempt)
    const sameAs = same.get(row.attempt)
    return {
      ...row,
      diff: {
        status: d.status,
        files: files.slice(0, DIFF_FILES_MAX).map((f) => ({ name: f.filename, additions: f.additions, deletions: f.deletions })),
        fileCount: files.length,
        truncatedFiles: files.filter((f) => f.truncated).length,
      },
      reverts: reverted
        ? { ...reverted, undoesSendBack: rows.find((r) => r.attempt === reverted.attempt)?.trigger.kind === 'owner_send_back' }
        : null,
      sameAs: sameAs != null ? { attempt: sameAs, files: diffs[i].resultFiles.slice(0, DIFF_FILES_MAX).map((f) => f.filename) } : null,
    }
  })
}

const nullableString = { type: ['string', 'null'] }
const nullableInt = { type: ['integer', 'null'] }
const strictObject = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties })

// The route's 200 response: an allowlist, so the serializer drops anything
// else a row might ever carry (output, artifact, shas, paths, tokens).
export const ATTEMPTS_RESPONSE_SCHEMA = strictObject({
  attempts: {
    type: 'array',
    items: strictObject({
      attempt: { type: 'integer' },
      state: { type: 'string', enum: ['done', 'stopped', 'running', 'queued'] },
      startedAt: nullableString,
      endedAt: nullableString,
      trigger: strictObject({
        kind: { type: 'string', enum: ['approval', 'owner_send_back', 'review_send_back', 'retry'] },
        label: nullableString,
        reason: nullableString,
        cycle: nullableString,
        fixPass: { type: 'boolean' },
      }),
      result: { type: 'string' },
      resumed: { type: 'boolean' },
      review: strictObject({ verdict: { type: 'string', enum: ['pass', 'fail', 'none', 'running'] }, summary: nullableString }),
      inputs: {
        type: 'array',
        items: strictObject({ kind: { type: 'string', enum: ['send_back_reason', 'review_findings', 'queued_feedback'] }, text: { type: 'string' }, at: nullableString }),
      },
      noNewInput: { type: 'boolean' },
      turns: nullableInt,
      durationMs: nullableInt,
      diff: strictObject({
        status: { type: 'string', enum: ['ok', 'no_code', 'diff_unavailable'] },
        files: { type: 'array', items: strictObject({ name: { type: 'string' }, additions: { type: 'integer' }, deletions: { type: 'integer' } }) },
        fileCount: { type: 'integer' },
        truncatedFiles: { type: 'integer' },
      }),
      reverts: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { attempt: { type: 'integer' }, restored: { type: 'integer' }, changed: { type: 'integer' }, undoesSendBack: { type: 'boolean' } },
      },
      sameAs: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { attempt: { type: 'integer' }, files: { type: 'array', items: { type: 'string' } } },
      },
    }),
  },
})
