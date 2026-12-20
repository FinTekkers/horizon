// Direct-sqlite fixture helpers. Rows written this way bypass store.js
// entirely, so the orchestrator never kicks them (registerAgentRunner only
// fires on mutations that go through store.js) — the row just sits at
// whatever cursor we give it until a test performs a real gate action.
// That's what makes these fixtures deterministic despite the mock agents
// otherwise racing through every runnable item as soon as the server boots.
//
// Column list mirrors the work_item table in server/src/db.js (base columns
// + the additive `pr`/`pr_url`/`pr_mergeable` migration) — keep in sync if
// that schema changes.

import crypto from 'node:crypto'
import Database from 'better-sqlite3'

export function openDb(path) {
  return new Database(path)
}

// `updatedAt` lets a fixture backdate last_activity_at (HZ-80) — the column
// otherwise defaults to datetime('now'), which is useless for exercising the
// 30-day staleness filter without a real 30-day wait.
export function insertItem(
  db,
  {
    id,
    title,
    priority = 'Medium',
    cursor = 0,
    desc = '',
    metric = '',
    guardrails = '',
    pr = null,
    pr_url = null,
    pr_mergeable = null,
    // Every PR-side action (HZ-154's conflict resolution included) refuses an
    // item with no repo, so a fixture that gets *acted on* rather than just
    // rendered has to carry one.
    repo = null,
    updatedAt = null,
    paused = 0,
    // HZ-208: the project the item belongs to; null (a local demo item) by default.
    project_id = null,
    // HZ-383: the item kind — 'change' (the column's default) or 'task'.
    kind = 'change',
  },
) {
  db.prepare(
    `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, repo, pr, pr_url, pr_mergeable, paused, project_id, kind)
     VALUES (@id, @title, @priority, @desc, @metric, @guardrails, @cursor, @repo, @pr, @pr_url, @pr_mergeable, @paused, @project_id, @kind)`,
  ).run({ id, title, priority, desc, metric, guardrails, cursor, repo, pr, pr_url, pr_mergeable, paused: paused ? 1 : 0, project_id, kind })
  if (updatedAt) {
    db.prepare('UPDATE work_item SET updated_at = ? WHERE id = ?').run(updatedAt, id)
  }
}

// HO-844: a done Verify & report run holding a stored outcome, as HO-841's
// completeFarmRun writes it: the coarse verdict (pass, else fail), the
// three-way verify_outcome and, for done_proof_incomplete, the metric line
// numbers it named as lacking proof. Returns the run id.
export function insertVerifyOutcome(db, { itemId, stepIndex, outcome, openLines = null, attempt = 1, startedAt, endedAt = startedAt }) {
  const runId = insertStepRun(db, {
    itemId,
    stepIndex,
    attempt,
    agent: 'QA',
    output: `Verify outcome: ${outcome}`,
    artifact: `## Verdict\n**${outcome}**`,
    startedAt,
    endedAt,
    verdict: outcome === 'pass' ? 'pass' : 'fail',
    verdictSummary: `Verify outcome: ${outcome}`,
  })
  db.prepare('UPDATE step_run SET verify_outcome = ?, verify_open_lines = ? WHERE id = ?').run(
    outcome,
    openLines ? JSON.stringify(openLines) : null,
    runId,
  )
  return runId
}

// HZ-208: a project row with no repositories, written directly so no repo is
// connected (connecting one purges the demo items other specs rely on).
// Returns the new id.
export function insertProject(db, { name, enabled = true }) {
  return Number(db.prepare('INSERT INTO project (name, enabled) VALUES (?, ?)').run(name, enabled ? 1 : 0).lastInsertRowid)
}

// HZ-1061: one row of a project's stored Agent-screen thread — an 'owner'
// row (the owner's text) or its 'reply'. The table is append-only, so a spec
// seeds rows only into a project of its own.
export function insertAgentTurn(db, { projectId, turnId, kind, text, channel = 'web' }) {
  db.prepare('INSERT INTO project_agent_turn (project_id, channel, turn_id, kind, text) VALUES (?, ?, ?, ?, ?)').run(projectId, channel, turnId, kind, text)
}

// HZ-317: a connected repo, written directly like insertProject above
// (connecting through the API purges the demo items other specs read). Any
// row left behind is polled for the rest of the suite, so the spec that seeds
// one deletes it again in afterAll.
export function insertProjectRepo(db, { projectId, repo, prefix }) {
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(projectId, repo, prefix)
}

// A Horizon activity-log row, written directly like insertItem above so it
// never goes through addEvent()/store.js. HZ-94's pause-reason.spec uses this
// to reproduce the exact pause-event text failFarmRun() writes (see
// server/src/orchestrator.js), without needing a real farm failure to occur.
// detail (HZ-373): the full failure message failFarmRun stores beside a
// check failure's headline; null for every other event. verdict (HZ-429): a
// Verify & report completion's 'pass'/'fail'; null for every other event.
export function insertEvent(db, { itemId, who = 'Horizon', text, color = '#9C333E', initials = 'HZ', detail = null, verdict = null }) {
  db.prepare(
    'INSERT INTO event (item_id, who, text, color, initials, detail, verdict) VALUES (@itemId, @who, @text, @color, @initials, @detail, @verdict)',
  ).run({ itemId, who, text, color, initials, detail, verdict })
}

// A retained-but-superseded artifact version (HZ-46): a done step_run row
// with its own attempt number, started_at and ended_at so
// store.listStepAttempts() can order it against sibling attempts and
// time-correlate it with a feedback row. Written directly like insertItem
// above, so it never goes through store.js and never gets kicked.
export function insertStepRun(
  db,
  {
    itemId,
    stepIndex,
    attempt,
    agent,
    status = 'done',
    output = null,
    artifact = null,
    startedAt,
    endedAt = null,
    verdict = null,
    verdictSummary = null,
    // HZ-546: { 'owner/name': sha } the run read; null (not recorded) by default.
    sourceShas = null,
    // HO-841: Verify's three-way outcome and Execute's cause; null (a row from
    // before HO-841) by default.
    verifyOutcome = null,
    executeCause = null,
  },
) {
  // Returns lastInsertRowid: HZ-54's queued-work spec needs the run id to
  // attach farm state to a specific run. main's own callers ignore it.
  return db
    .prepare(
      `INSERT INTO step_run (item_id, step_index, attempt, agent, status, output, artifact, started_at, ended_at, verdict, verdict_summary, source_shas, verify_outcome, execute_cause)
       VALUES (@itemId, @stepIndex, @attempt, @agent, @status, @output, @artifact, @startedAt, @endedAt, @verdict, @verdictSummary, @sourceShas, @verifyOutcome, @executeCause)`,
    )
    .run({
      itemId,
      stepIndex,
      attempt,
      agent,
      status,
      output,
      artifact,
      startedAt,
      endedAt,
      verdict,
      verdictSummary,
      sourceShas: sourceShas && JSON.stringify(sourceShas),
      verifyOutcome,
      executeCause,
    }).lastInsertRowid
}

// HZ-327/HZ-946: one test_result row, written directly as the farm's upload
// stores it. A command that wrote no per-test report stores one row named
// after the command, with noReport: true (no_report 1); noReport null is an
// older row from before the farm flagged it. createdAtMs defaults to now, so
// the row stays inside the 90-day history window whenever the suite runs.
export function insertTestResult(
  db,
  {
    repo,
    itemId = null,
    runId = null,
    source = 'implement',
    checkRun,
    command,
    suite = null,
    file = null,
    test = command,
    status = 'pass',
    attempt = 1,
    runLabel = 'main',
    exitCode = status === 'pass' ? 0 : 1,
    noReport = null,
    createdAtMs = Date.now(),
  },
) {
  db.prepare(
    `INSERT INTO test_result (repo, item_id, run_id, source, check_run, command, suite, file, test, status, duration_ms,
                              attempt, created_at_ms, run_label, exit_code, no_report)
     VALUES (@repo, @itemId, @runId, @source, @checkRun, @command, @suite, @file, @test, @status, 5,
             @attempt, @createdAtMs, @runLabel, @exitCode, @noReport)`,
  ).run({ repo, itemId, runId, source, checkRun, command, suite, file, test, status, attempt, createdAtMs, runLabel, exitCode, noReport: noReport ? 1 : null })
}

// A feedback row with an explicit created_at, so it can be placed inside the
// time window store.js's selectDrivingFeedback uses to attribute it to one
// specific attempt (between the previous attempt's ended_at and this
// attempt's started_at).
export function insertFeedback(db, { itemId, target, message, createdAt }) {
  db.prepare(
    'INSERT INTO feedback (item_id, target, message, created_at) VALUES (@itemId, @target, @message, @createdAt)',
  ).run({ itemId, target, message, createdAt })
}

// A dependency edge (HZ-78/HZ-95): itemId depends on dependsOnId, i.e.
// dependsOnId blocks itemId. Written directly like insertItem above — bypasses
// store.js's cycle check entirely, so fixtures are responsible for only ever
// wiring acyclic edges.
export function insertDependency(db, { itemId, dependsOnId }) {
  db.prepare('INSERT INTO work_item_dependency (item_id, depends_on_id) VALUES (?, ?)').run(itemId, dependsOnId)
}

// HZ-379: records that parentId filed childId (server/src/spawn.js's
// item_spawn row), as a finished filing leaves it. The dependency edge is
// separate — add it with insertDependency, as the spawn engine does.
export function insertSpawn(db, { parentId, childId, requestKey = 'step:0:0', seq = 0, kind = 'change' }) {
  db.prepare(
    `INSERT INTO item_spawn (parent_id, request_key, seq, kind, payload_json, child_id, status, created_by)
     VALUES (?, ?, ?, ?, '{}', ?, 'filed', 'Eng')`,
  ).run(parentId, requestKey, seq, kind, childId)
}

// HZ-728: one ask row (server/src/asks.js) as ingest leaves it: a drafted
// follow-up item linked to the item and the step run that sent it.
export function insertAsk(
  db,
  { itemId, stepRunId, stepIndex, kind = 'soft', status = 'open', title, repo = 'FinTekkers/horizon', outcome = 'Outcome.', metric = '1. a\n2. b\n3. c', guardrails = '1. None.', why },
) {
  return db
    .prepare('INSERT INTO ask (item_id, step_run_id, step_index, kind, status, draft_json, why) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(itemId, stepRunId, stepIndex, kind, status, JSON.stringify({ title, repo, outcome, metric, guardrails }), why).lastInsertRowid
}

// HZ-730: a finished HZ-729 review of one ask (server/src/db.js's ask_review),
// as the review sweep writes it. `amendedDraft` is the reviewer's edited
// draft, for verdict 'amend'. HZ-1025: `waitReason` is an awaiting review's
// stated reason (status 'awaiting', verdict null).
export function insertAskReview(db, { askId, verdict = 'accept', status = 'done', reasons = ['Fits the project.'], amendedDraft = null, contradiction = null, waitReason = null }) {
  db.prepare(
    "INSERT INTO ask_review (ask_id, provider, status, verdict, reasons_json, amended_draft_json, contradiction_json, wait_reason) VALUES (?, 'muse', ?, ?, ?, ?, ?, ?)",
  ).run(askId, status, verdict, JSON.stringify(reasons), amendedDraft ? JSON.stringify(amendedDraft) : null, contradiction ? JSON.stringify(contradiction) : null, waitReason)
}

// Same salted-scrypt scheme as server/src/auth.js's per-account gate PIN.
// Writing the hash directly (instead of through Admin's "Reset PIN")
// lets a spec know the plaintext. Targets the account global-setup.js already
// logged in as (its row is created on that first successful login), by email.
// HZ-704: like regenerateGatePin, it also locks every session of the account,
// so the spec's next gate or Admin change opens the PIN dialog
// (answerPinDialog in test-base.js), and answering it verifies the shared
// session again for the specs after it.
export function setGatePinDirect(db, email, plaintext) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(plaintext, salt, 32)
  const value = `${salt.toString('hex')}:${hash.toString('hex')}`
  const result = db.prepare('UPDATE user SET gate_pin_hash = ? WHERE email = ?').run(value, email)
  if (result.changes === 0) throw new Error(`setGatePinDirect: no user row for ${email} — did global setup log in first?`)
  db.prepare('UPDATE session SET pin_verified_until = NULL WHERE user_id = (SELECT id FROM user WHERE email = ?)').run(email)
}

// HZ-231: a finished Accept-gate action row (server/src/db.js's gate_action),
// as if a pre-merge run had already ended — timed_out, interrupted, failed —
// so a spec starts at the failure without waiting out a real deadline. The
// epoch is this visit to the gate, computed as store.js's gateEpoch does —
// a finished row from another visit is never shown. HZ-585: state 'running'
// (with a `detail`) is a run still in flight: no finish time, and a lease an
// hour out so no sweep ends it mid-spec.
export function insertGateAction(db, { itemId, kind = 'premerge', state, reason = null, failingCheck = null, detail = null }) {
  const now = new Date().toISOString()
  const running = state === 'running'
  const deadline = running ? new Date(Date.now() + 60 * 60 * 1000).toISOString() : now
  const { epoch } = db
    .prepare(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM gate_decision WHERE item_id = ?) || ':' ||
              (SELECT COALESCE(MAX(id), 0) FROM step_run WHERE item_id = ?) AS epoch`,
    )
    .get(itemId, itemId)
  db.prepare(
    `INSERT INTO gate_action (item_id, kind, state, run_token, epoch, detail, reason, failing_check, started_at, deadline_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(itemId, kind, state, crypto.randomBytes(8).toString('hex'), epoch, detail, reason, failingCheck, now, deadline, running ? null : now)
}

const initialsOf = (name) =>
  name
    .split(/\s+/)
    .map((word) => word[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

// A login session for `userId`, written like auth.createSession (the id is
// sha256 of the raw token). Returns the raw token.
function insertSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  db.prepare('INSERT INTO session (id, user_id, expires_at) VALUES (?, ?, ?)').run(
    crypto.createHash('sha256').update(token).digest('hex'),
    userId,
    expiresAt,
  )
  return token
}

// HZ-656: a signed-in non-owner, written like server/src/auth.js's createUser
// and createSession (session id is sha256 of the raw token). `projectIds` are
// the projects they belong to. Returns { userId, token }: set `token` as the
// horizon_session cookie in a context of their own. HZ-773: like createUser,
// their PIN counts as shown, so "Set up your first project" offers no reveal.
export function insertMemberSession(db, { email, name, projectIds = [] }) {
  const userId = crypto.randomUUID()
  db.prepare(
    `INSERT INTO user (id, email, name, initials, auth_method, gate_pin_hash, role, last_login_at, gate_pin_revealed_at)
     VALUES (?, ?, ?, ?, 'password', 'unused', 'member', datetime('now'), datetime('now'))`,
  ).run(userId, email, name, initialsOf(name))
  for (const projectId of projectIds) {
    db.prepare('INSERT INTO project_member (project_id, user_id) VALUES (?, ?)').run(projectId, userId)
  }
  return { userId, token: insertSession(db, userId) }
}

// HZ-773: a paid shoreward.ai sign-up just after their first Google login, as
// auth.createSignupUser, the Stripe webhook and findOrCreateGoogleUser leave
// it: a hash of a PIN no one was shown (the plaintext is thrown away here
// too), gate_pin_revealed_at NULL, account 'active', a google_sub, and a
// session. Returns { userId, token }. The spec learns the PIN only from the
// screen — never use setGatePinDirect on this row.
export function insertSignupUser(db, { email, name, company }) {
  const userId = crypto.randomUUID()
  const salt = crypto.randomBytes(16)
  const unseenPin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  const hash = `${salt.toString('hex')}:${crypto.scryptSync(unseenPin, salt, 32).toString('hex')}`
  db.prepare(
    `INSERT INTO user (id, email, name, initials, auth_method, google_sub, gate_pin_hash, company, account_status, last_login_at)
     VALUES (?, ?, ?, ?, 'password', ?, ?, ?, 'active', datetime('now'))`,
  ).run(userId, email, name, initialsOf(name), `google-${userId}`, hash, company)
  return { userId, token: insertSession(db, userId) }
}
