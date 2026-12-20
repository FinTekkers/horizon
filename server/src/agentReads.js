// HZ-1063: the project agent's read-only reads of one item — its attempts,
// checks and failing tests, event log, and the tail of a run's log. Called by
// the /api/farm/projects/:id/... routes in app.js, which farmd relays for the
// concierge process (farm/concierge_agent.py run_reads).
//
// Nothing here writes. Each read is scoped by the URL's project, never by an
// id the agent passed: an item or run of another project, an unowned item, a
// missing one and a disabled project all answer the same empty shape, so a
// session cannot tell "another project's" from "none". A run is scoped
// through its step_run.item_id.
//
// Every string out goes through redactText: caretakerRules' redact (known
// token names, secret-named env values, gh*_ tokens) plus the farm secret and
// provider-key shapes the server's own env may not hold — run logs come from
// farm agent processes, whose env can carry keys the server never sees.

import { db } from './db.js'
import { FARM_SHARED_SECRET } from './config.js'
import { redact } from './caretakerRules.js'
import { projectBlock, itemInProject } from './projectAgent.js'
import { attemptTimeline } from './attemptTimeline.js'
import { itemCheckLine, latestImplementRunId } from './checkLine.js'
import { storedResultsFor } from './storedTestResults.js'
import * as store from './store.js'
import { IMPLEMENT_STEP_INDEX } from '../../domain/js/lifecycle.js'

export const LOG_TAIL_LINES = 200
export const LOG_TAIL_BYTES = 16 * 1024
// How much of the log farmd reads from its end: enough for 200 lines at 16 KB.
export const LOG_TAIL_FETCH_BYTES = 64 * 1024
const FAILING_TESTS_MAX = 50

const PROVIDER_KEYS = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained token
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\b(aws_secret_access_key\s*[=:]\s*)["']?[A-Za-z0-9/+=]{30,}["']?/gi, // AWS secret key, name kept
]

export function redactText(text) {
  let out = redact(String(text ?? ''), { oneLine: false })
  if (FARM_SHARED_SECRET.length >= 8) out = out.split(FARM_SHARED_SECRET).join('[redacted]')
  for (const pattern of PROVIDER_KEYS) out = out.replace(pattern, (_m, name) => `${typeof name === 'string' ? name : ''}[redacted]`)
  return out
}

function redactDeep(value) {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]))
  return value
}

const visible = (projectId, itemId) => projectBlock(projectId) == null && itemInProject(itemId, projectId)

// The newest implement step_run row of each attempt (substep rows excluded).
const selectAttemptRuns = db.prepare(
  `SELECT attempt, MAX(id) AS id FROM step_run
    WHERE item_id = ? AND step_index = ? AND substep_id IS NULL GROUP BY attempt`,
)

// HZ-983's timeline with each attempt's runId. No diffs: compare is null, so
// a turn adds no GitHub calls (rows read "diff unavailable").
export async function itemAttempts(projectId, itemId) {
  if (!visible(projectId, itemId)) return { attempts: [] }
  const item = store.getItem(itemId)
  if (!item) return { attempts: [] }
  const runIds = new Map(selectAttemptRuns.all(itemId, IMPLEMENT_STEP_INDEX).map((r) => [r.attempt, r.id]))
  const attempts = await attemptTimeline(item, { compare: null })
  return { attempts: attempts.map((a) => redactDeep({ ...a, runId: runIds.get(a.attempt) ?? null })) }
}

// The item page's check line for its latest done implement run, and that
// run's failing tests.
export function itemChecks(projectId, itemId) {
  if (!visible(projectId, itemId)) return { runId: null, checks: [], failingTests: [] }
  const runId = latestImplementRunId(itemId)
  const { main, branch } = storedResultsFor(itemId, runId)
  const failingTests = [...main, ...branch]
    .filter((r) => r.status === 'fail')
    .slice(0, FAILING_TESTS_MAX)
    .map((r) => ({ command: r.command, label: r.run_label, suite: r.suite, file: r.file, test: r.test, status: r.status }))
  return { runId, checks: redactDeep(itemCheckLine(itemId)), failingTests: redactDeep(failingTests) }
}

// The item's latest 20 events, newest first.
export function itemEvents(projectId, itemId) {
  if (!visible(projectId, itemId)) return { events: [] }
  return {
    events: store.itemEvents(itemId).map((e) => ({
      who: e.who,
      text: redactText(e.text),
      detail: e.detail == null ? null : redactText(e.detail),
      verdict: e.verdict ?? null,
      createdAt: e.created_at,
    })),
  }
}

const byteLength = (s) => Buffer.byteLength(s, 'utf8')

// The last `maxBytes` UTF-8 bytes of one line, starting on a character.
function lastBytes(line, maxBytes) {
  const buf = Buffer.from(line, 'utf8')
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

// Redacts first, so a secret the cut would split is already gone, then keeps
// the last `maxLines` lines and drops leading ones until the joined text is
// at most `maxBytes` UTF-8 bytes. A last line longer than that keeps its end.
export function tailLines(text, { maxLines = LOG_TAIL_LINES, maxBytes = LOG_TAIL_BYTES } = {}) {
  const all = redactText(text).split('\n')
  if (all.at(-1) === '') all.pop()
  let lines = all.slice(-maxLines)
  let bytes = byteLength(lines.join('\n'))
  while (lines.length > 1 && bytes > maxBytes) {
    bytes -= byteLength(lines[0]) + 1
    lines = lines.slice(1)
  }
  let cutLine = false
  if (bytes > maxBytes) {
    lines = [lastBytes(lines[0], maxBytes)]
    bytes = byteLength(lines[0])
    cutLine = true
  }
  return { lines, bytes, truncated: cutLine || lines.length < all.length }
}

const selectRunItem = db.prepare('SELECT item_id FROM step_run WHERE id = ?')

// The tail of a run's log. `fetchTail(runId)` is orchestrator.fetchRunLogTail
// ({ status, data: { content, start } }); it throws when farmd is down, and
// the route answers 503. farmd's read starts at byte `start`: past 0 its
// first line may be a fragment (a secret cut in half that no pattern
// matches), so that line is dropped.
export async function runLogTail(projectId, runId, fetchTail) {
  const empty = { runId, itemId: null, lines: [], bytes: 0, truncated: false }
  const itemId = selectRunItem.get(runId)?.item_id
  if (!itemId || !visible(projectId, itemId)) return empty
  const { status, data } = await fetchTail(runId)
  if (status !== 200 || typeof data?.content !== 'string') return { ...empty, itemId }
  let text = data.content
  const cut = Number.isInteger(data.start) && data.start > 0
  if (cut) {
    const nl = text.indexOf('\n')
    text = nl === -1 ? '' : text.slice(nl + 1)
  }
  const tail = tailLines(text)
  return { runId, itemId, ...tail, truncated: tail.truncated || cut }
}
