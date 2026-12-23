import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reconcileGoogleUsers } from './loginAllowlist.js'
import { ensureUnlinkedProject, runMembershipMigration } from './membership.js'
import { ADMIN_EMAIL, ADMIN_EMAILS } from './config.js'
import { ACCEPT_GATE_INDEX, endIndex, gateStepIndexes, IMPLEMENT_ITEM_KIND, ITEM_KINDS, itemKindOf, PREFLIGHT_STEP_INDEX } from '../../domain/js/lifecycle.js'
import { PRIORITIES } from '../../domain/js/priorities.js'
import { BACKENDS } from './backends/names.js'

const DB_PATH =
  process.env.HORIZON_DB || join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'horizon.db')
mkdirSync(dirname(DB_PATH), { recursive: true })

export const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// The work_item priority constraint, built from the one declaration rather than
// hand-typed (HZ-135). The emitted clause is byte-identical to the literal it
// replaced — server/test/domain-priority-pins.test.mjs asserts that, because
// this string is the one thing in the change that a reader cannot diff by eye.
// Module-local: that pin reads the constraint back out of the live database's
// sqlite_master rather than importing this binding, so nothing here is exported
// for a test's benefit and the pin covers what SQLite actually stored.
//
// It sits inside CREATE TABLE IF NOT EXISTS below, so on an existing database
// the statement is a no-op and the stored constraint is untouched: no migration,
// no backfill, and every stored value still passes because the vocabulary did not
// move. Interpolating into SQL is safe here because the values are repo-owned AND
// because domain/js/priorities.js rejects anything outside /^[A-Z][A-Za-z]*$/ at
// load time — that rule is what makes this provably safe rather than
// safe-by-convention.
const PRIORITY_CHECK = `CHECK (priority IN (${PRIORITIES.map((value) => `'${value}'`).join(',')}))`

db.exec(`
  CREATE TABLE IF NOT EXISTS work_item (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    priority   TEXT NOT NULL ${PRIORITY_CHECK},
    desc       TEXT NOT NULL DEFAULT '',
    metric     TEXT NOT NULL DEFAULT '',
    guardrails TEXT NOT NULL DEFAULT '',
    issue      INTEGER,
    cursor     INTEGER NOT NULL DEFAULT 0,
    paused     INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Append-only activity log; the UI's Activity feed reads this.
  CREATE TABLE IF NOT EXISTS event (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    TEXT NOT NULL REFERENCES work_item(id),
    who        TEXT NOT NULL,
    text       TEXT NOT NULL,
    color      TEXT NOT NULL,
    initials   TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Audit trail for human gates (the product's core promise).
  CREATE TABLE IF NOT EXISTS gate_decision (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    TEXT NOT NULL REFERENCES work_item(id),
    step_index INTEGER NOT NULL,
    decision   TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
    notes      TEXT NOT NULL DEFAULT '',
    decided_by TEXT NOT NULL DEFAULT 'You',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Feedback needs delivery state: delivered_at stays NULL until the
  -- orchestrator injects it into the owning agent's session.
  CREATE TABLE IF NOT EXISTS feedback (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id      TEXT NOT NULL REFERENCES work_item(id),
    target       TEXT NOT NULL DEFAULT '',
    message      TEXT NOT NULL DEFAULT '',
    source       TEXT NOT NULL DEFAULT 'ui',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    delivered_at TEXT
  );

  -- Execution history: one row per attempt at an agent step. Restarts and
  -- rejections close open runs and later attempts get attempt+1.
  CREATE TABLE IF NOT EXISTS step_run (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    TEXT NOT NULL REFERENCES work_item(id),
    step_index INTEGER NOT NULL,
    attempt    INTEGER NOT NULL DEFAULT 1,
    agent      TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active','done','cancelled','rejected','superseded')),
    output     TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    ended_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_step_run_item ON step_run(item_id, id DESC);

  -- Work-item dependencies (HZ-78): item_id is blocked until depends_on_id
  -- closes (see domain/js/lifecycle.js isBlocked). Many-to-many so an item can have
  -- more than one blocker. A brand-new table, not a column on work_item, so
  -- this is purely additive — no CHECK constraint on work_item/step_run is
  -- touched and older databases keep opening unchanged.
  CREATE TABLE IF NOT EXISTS work_item_dependency (
    item_id       TEXT NOT NULL REFERENCES work_item(id),
    depends_on_id TEXT NOT NULL REFERENCES work_item(id),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    created_by    TEXT NOT NULL DEFAULT 'You',
    PRIMARY KEY (item_id, depends_on_id),
    CHECK (item_id <> depends_on_id)
  );
  CREATE INDEX IF NOT EXISTS idx_work_item_dependency_depends_on ON work_item_dependency(depends_on_id);

  -- Runtime settings (github repo/token set from the UI; env vars as fallback).
  CREATE TABLE IF NOT EXISTS setting (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- A project is what the board tracks; it spans one or more GitHub repos.
  CREATE TABLE IF NOT EXISTS project (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );

  -- Each connected repo belongs to a project and owns an item-id prefix
  -- (e.g. FinTekkers/shoreward -> SH -> SH-12).
  CREATE TABLE IF NOT EXISTS project_repo (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project(id),
    repo       TEXT NOT NULL UNIQUE,
    prefix     TEXT NOT NULL UNIQUE
  );

  -- GitHub sync bookkeeping (ETag for conditional polling).
  CREATE TABLE IF NOT EXISTS sync_cursor (
    key            TEXT PRIMARY KEY,
    etag           TEXT,
    last_synced_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_event_item ON event(item_id, id DESC);

  -- Accounts (HZ-21): password or Google SSO, first login creates the row.
  -- gate_pin_hash is a SEPARATE cryptographic blocker from login — it exists
  -- so an AI agent (which can read this DB) still can't self-approve a gate;
  -- it is generated per-account, never chosen, and unrelated to auth_method.
  CREATE TABLE IF NOT EXISTS user (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    initials      TEXT NOT NULL,
    auth_method   TEXT NOT NULL CHECK (auth_method IN ('password','google')),
    google_sub    TEXT,
    gate_pin_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_user_google_sub ON user(google_sub) WHERE google_sub IS NOT NULL;

  -- Login sessions: id is sha256(raw token) hex — the raw token only ever
  -- lives in the httpOnly cookie, never at rest.
  CREATE TABLE IF NOT EXISTS session (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES user(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    pin_verified_until TEXT -- HZ-704: ISO-8601 UTC; NULL = not PIN-verified
  );
  CREATE INDEX IF NOT EXISTS idx_session_user ON session(user_id);

  -- Personal API tokens (HZ-179). token_hash is sha256(raw) hex, as for
  -- session.id. The raw token is returned once by POST /api/tokens and never
  -- stored; last4 is all that is kept of it, for the Admin list.
  CREATE TABLE IF NOT EXISTS api_token (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES user(id),
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    last4        TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_token_user ON api_token(user_id);

  -- Gate-arrival notification outbox (HZ-141). One row per (arrival at a gate,
  -- approver). The body is rendered at ENQUEUE time and stored, so a retry hours
  -- later sends the state the item was in when it reached the gate rather than
  -- whatever has drifted since.
  --
  -- ON DELETE CASCADE, unlike every other child table here. It dates from when
  -- purgeDemoItems() in store.js hand-enumerated the children to clear; it now
  -- finds them with the foreign-key planner (accountPurge.planDeletes, HZ-651),
  -- so the cascade is kept but no longer needed for that.
  CREATE TABLE IF NOT EXISTS gate_notice (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id         TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    step_index      INTEGER NOT NULL,
    recipient       TEXT NOT NULL,
    body            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sending','sent','failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at         TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_gate_notice_due ON gate_notice(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_gate_notice_item ON gate_notice(item_id, id DESC);

  -- Gate-approval poll outbox (HZ-142). One row per (arrival at a gate,
  -- approver) — the same grain as gate_notice, and sent alongside it.
  --
  -- ITS OWN OUTBOX, not a second kind of gate_notice row. Two reasons, and the
  -- second is the load-bearing one:
  --
  --   * a poll that the bridge refuses must not take the text notice down with
  --     it. Separate rows means separate attempts counters, so the human still
  --     gets the message and the deep link, and the concierge's free-text
  --     approval still works;
  --   * "one gate_notice row per arrival per approver" is asserted literally in
  --     four existing test files. Adding a second row per arrival there would
  --     have broken all of them for no gain.
  --
  -- step_index IS the cursor at send time: gateNotifier.js only ever enqueues
  -- while the cursor sits on that gate. So there is no separate cursor column.
  --
  -- decided_at scopes decidedness TO THIS ARRIVAL. A gate_decision lookup
  -- cannot: store.requestChanges() writes a 'rejected' gate_decision row that
  -- is never deleted, so an item that is sent back, reworked and returns to the
  -- same gate would have every later vote refused forever.
  --
  -- superseded_at closes the other end of the same window: arrival #2's poll
  -- being live must not leave arrival #1's poll able to decide it.
  --
  -- ON DELETE CASCADE for the same historical reason as gate_notice; the
  -- demo purge now finds these rows through the foreign-key planner (HZ-651).
  CREATE TABLE IF NOT EXISTS gate_poll (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id         TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    step_index      INTEGER NOT NULL,
    recipient       TEXT NOT NULL,
    question        TEXT NOT NULL,
    poll_msg_id     TEXT,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sending','sent','failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at         TEXT,
    decided_at      TEXT,
    superseded_at   TEXT
  );
  -- A PARTIAL unique index, not a UNIQUE column: poll_msg_id is NULL between
  -- enqueue and a successful send, and many NULLs have to coexist. Unique once
  -- set, because the id is what a vote is looked up by.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_gate_poll_msg ON gate_poll(poll_msg_id) WHERE poll_msg_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_gate_poll_due ON gate_poll(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_gate_poll_item ON gate_poll(item_id, id DESC);

  -- Every vote the server has ever seen, applied or not (HZ-142).
  --
  -- vote_id is the poll-update message id, and the PRIMARY KEY on it IS the
  -- idempotence mechanism: processing the same vote twice collides and inserts
  -- nothing, so there is no separate bookkeeping to keep in step. The bridge
  -- retries, so a double delivery is the normal case rather than an edge one.
  --
  -- poll_id is nullable so a vote naming a poll this server has never heard of
  -- is still recorded rather than silently dropped.
  CREATE TABLE IF NOT EXISTS gate_poll_vote (
    vote_id    TEXT PRIMARY KEY,
    poll_id    INTEGER REFERENCES gate_poll(id) ON DELETE CASCADE,
    voter_jid  TEXT NOT NULL,
    choice     TEXT NOT NULL,
    outcome    TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_gate_poll_vote_poll ON gate_poll_vote(poll_id);

  -- HZ-466: overlap links an owner removed. One row per unordered item pair
  -- (item_a < item_b), so removing A → B also keeps step 9 from adding B → A.
  -- step 9 reads it before adding an overlap depends-on edge and queues the
  -- shared-contract note instead. The primary key is the only lookup.
  --
  -- ON DELETE CASCADE for the same reason gate_notice has it.
  CREATE TABLE IF NOT EXISTS overlap_link_removal (
    item_a     TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    item_b     TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    removed_by TEXT NOT NULL,
    removed_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_a, item_b),
    CHECK (item_a < item_b)
  );

  -- HZ-216: the long gate actions — pre-merge checks + merge (HZ-183) and
  -- conflict resolution (HZ-188). One row per (item, kind). It replaces the
  -- memory-only premergeInFlight Set and conflictRuns Map: the same row is the
  -- 409 lock and what the UI shows, so a restart neither forgets a run nor
  -- allows a second one. deadline_at is the lease — the run's own timeout plus
  -- GATE_ACTION_MARGIN_MS; store.sweepGateActions() moves an expired running
  -- row out of running, so a gate is never disabled for good.
  --
  -- run_token: only the run that claimed the row may finish it, so a stale
  -- owner cannot release a newer run's lock. epoch: the item's latest
  -- gate_decision and step_run ids at claim time — a finished row from an
  -- earlier visit to the gate is not shown on a later one.
  --
  -- ON DELETE CASCADE for the same reason gate_notice has it.
  CREATE TABLE IF NOT EXISTS gate_action (
    item_id       TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('premerge','resolve')),
    state         TEXT NOT NULL CHECK (state IN ('running','merged','blocked','failed',
                    'resolved','escalated','timed_out','interrupted','superseded')),
    run_token     TEXT NOT NULL,
    epoch         TEXT NOT NULL,
    detail        TEXT,
    reason        TEXT,
    failing_check TEXT,
    started_at    TEXT NOT NULL,
    deadline_at   TEXT NOT NULL,
    finished_at   TEXT,
    PRIMARY KEY (item_id, kind)
  );
  CREATE INDEX IF NOT EXISTS idx_gate_action_running ON gate_action(state, deadline_at);

  -- HZ-257: the farm's own repo-check passes, one row per exact commit that
  -- passed and was pushed — by the implement step or the conflict resolver
  -- (never pre-merge: its --no-ff test-merge is never a PR head). Written only
  -- from the farm-authenticated step-complete and resolve replies, with repo
  -- taken from the item row. Accept reads it to skip a pre-merge run that
  -- would re-test the same head (app.js tryPreMergeSkip).
  CREATE TABLE IF NOT EXISTS check_pass (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    repo        TEXT NOT NULL,
    item_id     TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    sha         TEXT NOT NULL CHECK (length(sha) = 40),
    finished_at TEXT NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('implement','conflict_resolver')),
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_check_pass_lookup ON check_pass(repo, item_id, sha, finished_at);

  -- HZ-1084: the daily full run of every suite on main (fullSuiteRun.js), one
  -- row per run. outcome is NULL while it runs; failed_suites and merges (the
  -- first-parent commits since the last green run, {sha, subject}) are JSON
  -- arrays. No work_item reference: it belongs to the repo, not an item.
  CREATE TABLE IF NOT EXISTS full_suite_run (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    repo          TEXT NOT NULL,
    main_sha      TEXT NOT NULL,
    started_at    TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at   TEXT,
    outcome       TEXT CHECK (outcome IN ('pass','fail','error')),
    failed_suites TEXT NOT NULL DEFAULT '[]',
    merges        TEXT NOT NULL DEFAULT '[]',
    seconds       REAL,
    detail        TEXT
  );
  CREATE INDEX IF NOT EXISTS full_suite_run_repo_started ON full_suite_run(repo, started_at DESC);

  -- HZ-327: one row per test per check run, from the JUnit XML the run's
  -- commands wrote (or one row per command that wrote none). tree_sha is the
  -- tree the run tested — "the same commit" for flake detection, since the
  -- implement step tests uncommitted work on an unchanged HEAD. check_run
  -- groups one run_checks() call; attempt 2 is the farm's one rerun. repo is
  -- always the item row's. Passes kept 30 days, fails and flake evidence 90 (testResults.js).
  CREATE TABLE IF NOT EXISTS test_result (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    repo          TEXT NOT NULL,
    commit_sha    TEXT,
    tree_sha      TEXT,
    item_id       TEXT REFERENCES work_item(id) ON DELETE SET NULL,
    run_id        INTEGER,
    source        TEXT NOT NULL CHECK (source IN ('implement','conflict_resolver','premerge')),
    check_run     TEXT NOT NULL,
    command       TEXT NOT NULL,
    suite         TEXT,
    file          TEXT,
    test          TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('pass','fail','skip')),
    duration_ms   INTEGER,
    attempt       INTEGER NOT NULL DEFAULT 1 CHECK (attempt IN (1, 2)),
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_test_result_tree ON test_result(repo, tree_sha, test);
  CREATE INDEX IF NOT EXISTS idx_test_result_check_run ON test_result(check_run);
  CREATE INDEX IF NOT EXISTS idx_test_result_created ON test_result(created_at_ms);

  -- HZ-327: a test that failed and then passed on the same tree. 'rerun': the
  -- farm's one rerun passed, and both outputs (redacted farm-side) are kept.
  -- 'history': a pass and a fail in two check runs of the same tree, found in
  -- test_result; it has no outputs. run_id is NULL for pre-merge and
  -- conflict-resolver runs, which are not step runs.
  CREATE TABLE IF NOT EXISTS check_flake (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    repo          TEXT NOT NULL,
    test          TEXT NOT NULL,
    suite         TEXT,
    file          TEXT,
    command       TEXT NOT NULL,
    item_id       TEXT REFERENCES work_item(id) ON DELETE SET NULL,
    run_id        INTEGER,
    source        TEXT NOT NULL CHECK (source IN ('implement','conflict_resolver','premerge')),
    detected_by   TEXT NOT NULL CHECK (detected_by IN ('rerun','history')),
    check_run     TEXT,
    commit_sha    TEXT,
    tree_sha      TEXT,
    first_output  TEXT NOT NULL DEFAULT '',
    rerun_output  TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_check_flake_repo_test ON check_flake(repo, test, created_at_ms);
  CREATE INDEX IF NOT EXISTS idx_check_flake_tree ON check_flake(repo, tree_sha, test);

  -- HZ-327: the owner's ping for a test that keeps flaking — at most one per
  -- (repo, test) per rolling 7 days. Never retried: a failed send is a
  -- 'failed' row, shown in Admin, and still counts as the window's ping.
  CREATE TABLE IF NOT EXISTS check_flake_ping (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    repo          TEXT NOT NULL,
    test          TEXT NOT NULL,
    flake_id      INTEGER NOT NULL REFERENCES check_flake(id) ON DELETE CASCADE,
    recipient     TEXT,
    body          TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('pending','sent','failed','skipped')),
    last_error    TEXT,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_check_flake_ping_window ON check_flake_ping(repo, test, created_at_ms);
`)

// Additive migrations for databases created before these columns existed.
// persona: the pre-HZ-125 flat specialist persona id. Read-only since HZ-125 —
// never written again, kept so rows that predate personas_json still carry the
// value personasFromRow (personas.js) translates into an eng-slot persona.
// personas_json (HZ-125): the item's { agent: persona id } map, one slot per
// composing agent. NULL/absent = every agent's default (see DEFAULT_PERSONAS).
// A JSON column rather than a child table because nothing queries across items
// by persona, and one column keeps reads a single-row operation.
// notified_step (HZ-141): the gate index this item was last notified about, or
// NULL when it is not parked at a notified gate. Derived state, not a log — the
// sweep clears it the moment the cursor leaves a gate, which is what makes a
// send-back-then-re-approve notify twice and a restart notify zero more times.
// last_reviewed_sha (HZ-182): the PR head the last automated review read, as
// reported by the farm. NULL = no review yet, so the next review is full.
// fix_pass / fix_findings_json (HZ-182): set when a review rejects under the
// cap — the next implement run is fix-only and the review after it is a delta
// review over these findings. 0 / NULL = full mode, so existing rows migrate
// to today's behaviour untouched.
// forwarded_review_run_id / forwarded_by / forwarded_sha (HZ-185): set when a
// failing review is forwarded to Accept the code (the review cap, or a human
// with the gate PIN) — which review run the gate shows, who forwarded it, and
// the commit that review read. NULL = not forwarded, so existing rows render
// the gate exactly as before.
// rule_block_json (HZ-346): {rule, needs, runId, blockedAt} while an implement
// run that stopped on a rule holds the item. blockedAt is SQLite datetime()
// text, compared against work_item_dependency.created_at. NULL = not blocked.
// provider_choices_json (HZ-357): the owner's per-step provider choice,
// { "<step index>": "claude" | "muse" }, read into the farm task at dispatch.
// A key exists only for a non-Default choice; NULL/absent = Default on every
// step, so existing rows run exactly as before. A JSON column for the same
// reason as personas_json: nothing queries across items by choice.
// kind (HZ-377): the item's lifecycle — one of domain/steps.json's kinds
// (KIND_CHECK below). NOT NULL with a 'change' default, so every existing row
// backfills to today's behaviour with no data rewrite, and the CHECK pins the
// vocabulary at the storage layer (store.js's unknown_item_kind refusal is
// what callers see).
// approved_plan_hash (HZ-384): sha256 of the Run plan artifact a human approved
// at a Task's Approve the run gate. NULL = no approved plan; a send-back
// clears it, and Execute refuses to start unless it matches the current plan.
// approved_runner (HZ-491): the effective runner ('container'|'host') approved
// with that plan. NULL beside a hash = approved before it was stored, so
// Execute asks for re-approval.
// approved_command_hashes_json (HO-843): beside that hash, a JSON array of the
// sha256 hex of each approved command, in order. A one-command owner patch
// (store.js patchRunPlan) nulls only that command's entry until its PIN
// re-approval. NULL = approved without per-command hashes (every row from
// before this column): any patch to such a plan needs full re-approval.
// approved_frame_hash (HO-843): sha256 of everything in the approved plan
// except `commands` — the prose outside the block and every other key. A
// patch that changes it is never a one-command patch.
// command_patch_json (HO-843): the owner patch in flight — its mode, command
// index, old and new command text, the patched artifact and its hash, and
// whether the Run plan check passed. NULL once approved, failed or sent back.
// autopilot_off (HZ-544): on a GitHub item, 1 while the issue carries the
// `autopilot-off` label, written only by the GitHub sync
// (store.upsertFromGithub) — a cache of the label, like `priority`. 0 for
// every existing row: no item is off until a sync reads the label. HZ-1049: on
// a Task-backed (sl) item the row is the state itself — seeded from the Task's
// labels at filing (store.recordTask), then written only by
// store.setItemAutopilotOff; no Task sync rewrites it.
// lane (HZ-435): the lane overlay its issue label selects (domain/steps.json's
// `lanes`), e.g. 'trivial'. NULL = the kind's full pipeline, so existing rows
// need no backfill. No CHECK: laneOf() reads an undeclared value as no lane.
// paused_at (HZ-443): when the current pause began, for the board's "waiting"
// sort. Read only while paused = 1, so a resume leaves it alone.
// scope_repos_json (HZ-447): a Plan's repo scope, a JSON array of owner/name.
// NULL = every repo in the item's project, so existing rows need no backfill.
// substeps_json (HZ-538): the project's sub-step definitions that applied at
// intake (substeps.js snapshotSubsteps), a JSON array, written once by the
// GitHub sync's insert. substep_cursor: reserved for HZ-539's dispatch. Both
// nullable with no default: existing rows read NULL, and nothing reads either
// yet, so cursor and every step_index stay exactly as they are.
// substep_pending_json (HO-851): the design round in flight while the item is
// at its design sub-step — { returnKey, brief, kind, overrideReason, who }
// (server/src/designRounds.js). Written and cleared with substep_cursor, by
// moveItem.js only. NULL everywhere else, so existing rows need no backfill.
//
// HZ-1045: ui is the `ui` label as last applied (uiWork.js applyUiChange is
// its only writer after intake); ui_source says who set it, ui_reason why (one
// line, cut to 200 characters; a removal's reason when it went to 0).
// ui_label_seen turns 1 the first time a sync sees the label on the issue, so
// a sync that does not see it yet never clears an agent's flag. All default
// to "not UI work", so existing rows need no backfill.
//
// HZ-1066: title_code_pending is 1 while an issue or Task Horizon filed still
// waits for its item code in front of its title (trackerTitles.js). Only
// store.recordFiled sets it; it defaults to 0 with no backfill, so an issue
// filed earlier or opened by hand is never renamed.
//
// HZ-446: the kind constraint, built from ITEM_KINDS like PRIORITY_CHECK is
// from PRIORITIES. Interpolating is safe because every kind is checked against
// /^[a-z]+$/ first — a kind that fails it stops the boot, never reaches SQL.
for (const kind of ITEM_KINDS) {
  if (!/^[a-z]+$/.test(kind)) throw new Error(`db: item kind ${JSON.stringify(kind)} is not lowercase letters only`)
}
const KIND_CHECK = `CHECK (kind IN (${ITEM_KINDS.map((kind) => `'${kind}'`).join(',')}))`
for (const column of ['pr INTEGER', 'pr_url TEXT', 'pr_mergeable INTEGER', 'release_tag TEXT', 'release_url TEXT', 'repo TEXT', 'project_id INTEGER', 'persona TEXT', 'personas_json TEXT', 'review_cycle_count INTEGER NOT NULL DEFAULT 0', 'abandoned_at TEXT', 'abandoned_reason TEXT', 'abandoned_by TEXT', 'notified_step INTEGER', 'last_reviewed_sha TEXT', 'fix_pass INTEGER NOT NULL DEFAULT 0', 'fix_findings_json TEXT', 'forwarded_review_run_id INTEGER', 'forwarded_by TEXT', 'forwarded_sha TEXT', 'rule_block_json TEXT', 'provider_choices_json TEXT', `kind TEXT NOT NULL DEFAULT 'change' ${KIND_CHECK}`, 'approved_plan_hash TEXT', 'lane TEXT', 'paused_at TEXT', 'scope_repos_json TEXT', 'approved_runner TEXT', 'autopilot_off INTEGER NOT NULL DEFAULT 0', 'substeps_json TEXT', 'substep_cursor INTEGER', 'approved_command_hashes_json TEXT', 'approved_frame_hash TEXT', 'command_patch_json TEXT', 'substep_pending_json TEXT', 'ui INTEGER NOT NULL DEFAULT 0', "ui_source TEXT CHECK (ui_source IS NULL OR ui_source IN ('intake','agent','owner','github'))", 'ui_reason TEXT', 'ui_label_seen INTEGER NOT NULL DEFAULT 0', 'title_code_pending INTEGER NOT NULL DEFAULT 0']) {
  try {
    db.exec(`ALTER TABLE work_item ADD COLUMN ${column}`)
  } catch {
    // column already exists
  }
}
// HZ-1066: each poll reads its repo's pending rows (trackerTitles.js).
db.exec('CREATE INDEX IF NOT EXISTS idx_work_item_title_code_pending ON work_item(repo) WHERE title_code_pending = 1')
// HZ-446: SQLite cannot widen a CHECK in place, so a work_item whose stored
// kind CHECK is not KIND_CHECK (a database from before the plan kind) is
// rebuilt once, by SQLite's 12-step procedure: the new table's DDL is the
// stored one with only that CHECK replaced, so every column — including any a
// later migration added — is copied in the same order. Foreign keys are off
// for the rebuild (a pragma SQLite ignores inside a transaction), or DROP
// TABLE would cascade-delete every child row. The rebuild throws, rolls back
// and stops the boot if the old CHECK is not found exactly once, if the
// column count changes, or if it adds a foreign-key violation.
const workItemSql = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_item'").get().sql
if (!workItemSql().includes(KIND_CHECK)) {
  const stored = workItemSql()
  const checks = stored.match(/CHECK \(kind IN \([^)]*\)\)/g) ?? []
  if (checks.length !== 1) throw new Error(`db: expected one kind CHECK on work_item, found ${checks.length}`)
  const head = /^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?work_item["`]?\s*\(/i
  if (!head.test(stored)) throw new Error('db: unexpected work_item DDL — will not rebuild it')
  const ddl = stored.replace(head, 'CREATE TABLE work_item_v2 (').replace(checks[0], KIND_CHECK)
  // Every index on the old table (DROP TABLE drops them), re-created as stored.
  const indexes = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'work_item' AND sql IS NOT NULL")
    .all()
    .map((row) => row.sql)
  const violations = () => db.pragma('foreign_key_check').length
  const before = violations()
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(ddl)
      const columns = (table) => db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}')`).get().n
      if (columns('work_item_v2') !== columns('work_item')) throw new Error('db: work_item rebuild changed the column count')
      db.exec(`
        INSERT INTO work_item_v2 SELECT * FROM work_item;
        DROP TABLE work_item;
        ALTER TABLE work_item_v2 RENAME TO work_item;
      `)
      for (const sql of indexes) db.exec(sql)
      if (violations() > before) throw new Error('db: work_item rebuild left a foreign-key violation')
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}
// HO-870: the backend each repo and item runs on — 'github' (the default) or
// 'sl' — built from backends/names.js like KIND_CHECK is from ITEM_KINDS, with
// the same lowercase-only check before any value reaches SQL. NOT NULL DEFAULT
// fills every existing row with 'github', so nothing needs a backfill.
for (const backend of BACKENDS) {
  if (!/^[a-z]+$/.test(backend)) throw new Error(`db: backend ${JSON.stringify(backend)} is not lowercase letters only`)
}
const BACKEND_COLUMN = `backend TEXT NOT NULL DEFAULT 'github' CHECK (backend IN (${BACKENDS.map((backend) => `'${backend}'`).join(',')}))`
// The item side. task_id / diff_id / landed_hash / landed_at are the sl
// backend's task, diff and landed commit — nullable, unread until HO-871.
// This block and its trigger sit AFTER the HZ-446 rebuild above on purpose:
// that rebuild re-creates indexes but not triggers, so the trigger is created
// here (IF NOT EXISTS) on every boot and a rebuild can never leave it dropped.
// An item's backend is set on insert and never changes; the trigger refuses
// any UPDATE that would change it.
const workItemColumns = new Set(db.prepare('PRAGMA table_info(work_item)').all().map((column) => column.name))
for (const column of [BACKEND_COLUMN, 'task_id TEXT', 'diff_id TEXT', 'landed_hash TEXT', 'landed_at TEXT']) {
  if (!workItemColumns.has(column.split(' ')[0])) db.exec(`ALTER TABLE work_item ADD COLUMN ${column}`)
}
db.exec(`
  CREATE TRIGGER IF NOT EXISTS work_item_backend_no_update BEFORE UPDATE OF backend ON work_item
  WHEN NEW.backend IS NOT OLD.backend
  BEGIN SELECT RAISE(ABORT, 'work_item.backend is immutable'); END;
`)
// HO-875: the sl Tracker. An sl item's Task number is task_id (above), and a
// Task backs at most one item in its repo — store.recordTask checks and
// inserts in one transaction. (No index names task_id: an index would block
// the DROP COLUMN that rolling back HO-870's columns needs.) tracker_sequence
// holds each item-id prefix's next sl item number: store.allocateTrackerId
// takes the larger of it and one past the highest <prefix>-<n> already
// stored, so no id is ever reused or renumbered. A prefix gets its row on its
// first sl item. Task comments ingested as feedback keep their id
// (task_comment_id), like gh_comment_id, so one comment is never ingested
// twice. Additive only: existing rows keep NULL and nothing is backfilled.
db.exec(`
  CREATE TABLE IF NOT EXISTS tracker_sequence (
    prefix TEXT PRIMARY KEY,
    next   INTEGER NOT NULL CHECK (next >= 1)
  );
`)
// HO-877: an sl item's diff review status as farmd last reported it
// (store.recordDiffStatus), and when — what the Accept caretaker decides on.
// Not pr_mergeable: a 0 there starts Resolve conflicts, and the mergeable
// probe gives up after minutes while a diff review takes hours. Nullable,
// no index (read and written by primary key), no backfill: GitHub rows keep
// NULL.
{
  const columns = new Set(db.prepare('PRAGMA table_info(work_item)').all().map((column) => column.name))
  for (const column of ['diff_status TEXT', 'diff_status_at TEXT']) {
    if (!columns.has(column.split(' ')[0])) db.exec(`ALTER TABLE work_item ADD COLUMN ${column}`)
  }
}
// HZ-1048: the GitHub review decision on the item's PR (store.recordPrReview,
// from github.prReviewDecision): pr_review_state is 'approved',
// 'changes_requested' or NULL (none, or all dismissed); by/id/at name the
// review that set it. pr_conflict_noted_at is set when the PR is first seen
// not merging and cleared when it merges again, so a 1 → 0 change writes one
// event (github.recordPrMergeable). All cleared when implement opens a new PR.
// Nullable, no index (read and written by primary key), no backfill.
{
  const columns = new Set(db.prepare('PRAGMA table_info(work_item)').all().map((column) => column.name))
  for (const column of ['pr_review_state TEXT', 'pr_review_by TEXT', 'pr_review_id INTEGER', 'pr_review_at TEXT', 'pr_conflict_noted_at TEXT']) {
    if (!columns.has(column.split(' ')[0])) db.exec(`ALTER TABLE work_item ADD COLUMN ${column}`)
  }
}
// HO-880: an owner's import of a project's items into a new project on another
// backend (server/src/importProject.js). Each copy records the item it was
// copied from in work_item.source_item_id, and a project holds at most one
// copy of a source item (the partial unique index). item_import is the
// per-item ledger: UNIQUE(source_item_id) means a source item goes to one
// target only and a re-run inserts nothing, and its row is also what makes the
// source item read-only (server/src/importedItem.js) — the source's own row is
// never written. status walks pending → filing → filed, the item_spawn pattern:
// a 'filing' row left by a crash is re-run, and the tracker record is found by
// its body marker before a second is created. Additive only: existing items
// read source_item_id NULL and the ledger starts empty.
if (!workItemColumns.has('source_item_id')) db.exec('ALTER TABLE work_item ADD COLUMN source_item_id TEXT')
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_work_item_source
    ON work_item(project_id, source_item_id) WHERE source_item_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS item_import (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    source_item_id    TEXT NOT NULL UNIQUE REFERENCES work_item(id),
    source_project_id INTEGER NOT NULL REFERENCES project(id),
    target_project_id INTEGER NOT NULL REFERENCES project(id),
    closed            INTEGER NOT NULL CHECK (closed IN (0,1)),
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','filing','filed')),
    target_item_id    TEXT REFERENCES work_item(id),
    target_record_ref TEXT,
    created_by        TEXT NOT NULL,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_item_import_target ON item_import(target_project_id, status);
  CREATE INDEX IF NOT EXISTS idx_item_import_source_project ON item_import(source_project_id);
`)
// HZ-443: one-time backfill for items paused before paused_at existed — the
// newest event mentioning "paused" (every pause path's event text does), else
// updated_at, which can only understate the wait. Idempotent: it touches only
// paused rows still without a value. Known limit: an unrelated later event
// that happens to mention "paused" would win; it runs once, so that is accepted.
db.exec(`
  UPDATE work_item
     SET paused_at = COALESCE(
           (SELECT MAX(e.created_at) FROM event e WHERE e.item_id = work_item.id AND e.text LIKE '%paused%'),
           updated_at)
   WHERE paused = 1 AND paused_at IS NULL`)
// HZ-467: when the item's PR merged to main (store.markMerged). A dependent's
// implement waits for it, not for the close. A reopen clears it. The backfill
// runs once, when the column is first added.
let mergedAtAdded = false
try {
  db.exec('ALTER TABLE work_item ADD COLUMN merged_at TEXT')
  mergedAtAdded = true
} catch {
  // column already exists
}
if (mergedAtAdded) backfillMergedAt(db)
try {
  db.exec('ALTER TABLE step_run ADD COLUMN artifact TEXT') // full agent artifact (markdown), separate from the summary
} catch {
  // column already exists
}
try {
  // HZ-57: distinct from started_at (row-insert/dispatch time, set NOT NULL
  // by the CREATE TABLE default). NULL until the farm confirms an agent
  // actually launched — that's when the execution timeout clock starts,
  // separate from the queue-wait watchdog armed at dispatch.
  db.exec('ALTER TABLE step_run ADD COLUMN agent_started_at TEXT')
} catch {
  // column already exists
}
try {
  // GitHub-sourced feedback keeps the comment id so the same comment arriving
  // twice (webhook + poll, or an edit re-surfacing it) is ingested once.
  db.exec('ALTER TABLE feedback ADD COLUMN gh_comment_id INTEGER')
} catch {
  // column already exists
}
try {
  // HZ-76: consecutive AUTOMATIC retries that produced this row, carried
  // forward from the run being retried. Reset to 0 by any non-automatic
  // dispatch (resume, review send-back, normal advance) since kick()'s
  // opts.autoRetryCount defaults to 0 everywhere except the retry path
  // itself. The hard cap check in failFarmRun reads this column — never a
  // prompt or agent decision.
  db.exec('ALTER TABLE step_run ADD COLUMN auto_retry_count INTEGER NOT NULL DEFAULT 0')
} catch {
  // column already exists
}
try {
  // HZ-102: which agent_runner provider actually executed this step
  // (e.g. 'claude', 'muse') and, when the provider exposes one, its
  // run-level id (Muse's command_id from run.terminal.completed — never a
  // session handle, see farm/providers/muse.py). Both NULL for every row
  // written before this landed and for any step whose provider never
  // reported provenance — no backfill, no fabricated history.
  db.exec('ALTER TABLE step_run ADD COLUMN provider TEXT')
} catch {
  // column already exists
}
try {
  db.exec('ALTER TABLE step_run ADD COLUMN command_id TEXT')
} catch {
  // column already exists
}
try {
  // HZ-398: the model the provider ran this step on (farm/agent_runner.py's
  // _model_for), beside `provider`. NULL for rows written before this landed
  // and from a farm that does not report it — no backfill.
  db.exec('ALTER TABLE step_run ADD COLUMN model TEXT')
} catch {
  // column already exists
}
try {
  // HZ-182: the scope an implement or review run was dispatched with
  // ({mode: 'fix'|'delta'|'full', ...}). Completion reads it back rather than
  // recomputing from the item, which may have changed mid-run. NULL = full.
  db.exec('ALTER TABLE step_run ADD COLUMN scope_json TEXT')
} catch {
  // column already exists
}
try {
  // HZ-321: a run a self-deploy stopped (orchestrator.interruptStepsForDeploy).
  // It is `cancelled` like any other stop, so the status CHECK is untouched;
  // the next dispatch of its step reuses its attempt and auto_retry_count.
  db.exec('ALTER TABLE step_run ADD COLUMN deploy_interrupted INTEGER NOT NULL DEFAULT 0')
} catch {
  // column already exists
}
try {
  // HZ-373: the full failure message behind a check headline ("Show details").
  // NULL on every other event, and on events written before this column.
  db.exec('ALTER TABLE event ADD COLUMN detail TEXT')
} catch {
  // column already exists
}
try {
  // HZ-346: an implement run that stopped on a rule with no code changes
  // (orchestrator.blockFarmRun). `cancelled` like a deploy stop, so the status
  // CHECK is untouched; the next dispatch reuses its attempt and auto-retry count.
  db.exec('ALTER TABLE step_run ADD COLUMN rule_blocked INTEGER NOT NULL DEFAULT 0')
} catch {
  // column already exists
}
try {
  // HZ-407: the latest JSON job view of a runsIn:'job' step (the Execute
  // card's commands, elapsed time and log tail). NULL for every other run.
  db.exec('ALTER TABLE step_run ADD COLUMN job_view TEXT')
} catch {
  // column already exists
}
try {
  // HZ-538: the sub-step a run is for, beside its unchanged step_index —
  // reserved for HZ-539's dispatch. NULL on every run today.
  db.exec('ALTER TABLE step_run ADD COLUMN substep_id TEXT')
} catch {
  // column already exists
}
// HO-851: what a "Set guardrails" run was dispatched with — a hash of the
// item fields it reads (designRounds.js GUARDRAILS_INPUT_FIELDS), written when
// the run is inserted. Its own table, so step_run keeps its columns. A run
// with no row (any older one) counts as changed, so a design round never
// skips a re-run on a guess. It goes with its run and its item.
db.exec(`
  CREATE TABLE IF NOT EXISTS step_run_inputs (
    run_id      INTEGER PRIMARY KEY REFERENCES step_run(id) ON DELETE CASCADE,
    item_id     TEXT    NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    inputs_hash TEXT    NOT NULL
  );
`)
// HZ-539: a sub-step run keeps its anchor's step_index, so every reader of one
// global step's runs filters `substep_id IS NULL` — else a sub-step row, with
// the higher id, would shadow its anchor's.
// HZ-458: the time an implement run spent in the farm's repo checks, which
// the step clock does not count, and when its open check window began (NULL
// while no checks run). Additive: 0 / NULL on every earlier row, whose timer
// maths is then unchanged.
for (const sql of [
  'ALTER TABLE step_run ADD COLUMN checks_ms INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE step_run ADD COLUMN checks_started_at TEXT',
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
// HZ-429: a Task's Verify & report verdict and its 1-3 line summary, so the
// item page shows a failed run as failed without parsing the markdown. NULL
// on every other run and on runs before this column — no backfill: those
// render neutral, never as `fail`.
for (const sql of [
  "ALTER TABLE step_run ADD COLUMN verdict TEXT CHECK (verdict IN ('pass','fail'))",
  'ALTER TABLE step_run ADD COLUMN verdict_summary TEXT',
  "ALTER TABLE event ADD COLUMN verdict TEXT CHECK (verdict IN ('pass','fail'))",
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
// HO-841: a Task Verify run's three-way outcome, and why Execute failed when
// it did (server/src/verifyOutcome.js). `verdict` above keeps pass/fail, so
// Review, Deploy, the event row and the Tracker read as before. A cause is
// only ever stored beside `work_failed`. NULL on every earlier row — no
// backfill: verifyOutcome.readVerifyOutcome reads an old `fail` as
// `work_failed` without rewriting it.
for (const sql of [
  "ALTER TABLE step_run ADD COLUMN verify_outcome TEXT CHECK (verify_outcome IN ('pass','work_failed','done_proof_incomplete'))",
  "ALTER TABLE step_run ADD COLUMN execute_cause TEXT CHECK (execute_cause IS NULL OR (execute_cause IN ('prereq','unforeseeable') AND verify_outcome = 'work_failed'))",
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
// HO-844: the metric lines a `done_proof_incomplete` Verify run named as
// lacking proof, a JSON array of 1-based line numbers (verifyOutcome.js
// cleanOpenLines). NULL on every other run, and on a done_proof_incomplete run
// that named none: gateExceptions.js then treats every metric line as open.
try {
  db.exec('ALTER TABLE step_run ADD COLUMN verify_open_lines TEXT')
} catch {
  // column already exists
}
// HO-837: a Preflight run's result. plan_hash is the hash of the Run plan
// artifact the server dispatched it with (written at dispatch, never by the
// farm); preflight_json is {passed, runner, run_user, unmet: [{kind, name,
// reason}]} — names and reasons only, never a value. NULL on every other run
// and on every row from before. Read through idx_step_run_item.
for (const column of ['plan_hash TEXT', 'preflight_json TEXT']) {
  try {
    db.exec(`ALTER TABLE step_run ADD COLUMN ${column}`)
  } catch {
    // column already exists
  }
}
// HO-839: the rehearsal a passing Preflight run asked for — {clean, reason,
// scope, seconds, failures: [{what, reason, exit}]}, reason ids and labels
// only, never output or a value. Bound to the run's plan_hash above. NULL on
// every other run, on a Preflight that found unmet items, and on every row
// from before (an item at Approve the run then has no clean rehearsal).
try {
  db.exec('ALTER TABLE step_run ADD COLUMN rehearsal_json TEXT')
} catch {
  // column already exists
}
// HZ-422: usage limits. A run that hit one (usage_limit_hit) is `cancelled` like
// a deploy stop and keeps its attempt; the run that replaced it on the next
// chain model names the one it fell back from and when that lifts. An item
// whose every chain model is limited waits until usage_wait_until (ISO-8601
// UTC). runs_on is the "<provider>:<model>" the server dispatched a run for, so
// a limit on some other model (a host override) never falls back for free.
// Additive: 0 / NULL on every earlier row, which renders as today.
for (const sql of [
  'ALTER TABLE step_run ADD COLUMN usage_limit_hit INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE step_run ADD COLUMN runs_on TEXT',
  'ALTER TABLE step_run ADD COLUMN fallback_from TEXT',
  'ALTER TABLE step_run ADD COLUMN fallback_reset_at TEXT',
  'ALTER TABLE work_item ADD COLUMN usage_wait_until TEXT',
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
try {
  // HZ-546: {"owner/name": "<40-hex sha>"} — the commit of each repo this run
  // read, so its artifact's code references link to GitHub at that commit.
  // NULL = not recorded (every earlier row): those references stay plain.
  db.exec('ALTER TABLE step_run ADD COLUMN source_shas TEXT')
} catch {
  // column already exists
}
// HZ-550: what a run used, as the provider reported it (server/src/stepUsage.js
// writes them). agent_run is 1 for an agent run, 0 for a run with no agent (a
// job, a server step, a deploy that only read its log) whose figures are then
// 0, and NULL when not recorded. Nullable with no default: every earlier row
// stays NULL — not captured, never 0. HZ-1047: tokens with cost_usd NULL mean
// the provider counts tokens but has no price (Muse). The one backfill is
// server/scripts/backfill-muse-usage.mjs: it fills past Muse rows' tokens and
// turns from the Muse session logs, never a cost. Read by
// GET /api/admin/productivity (server/src/productivity.js).
for (const sql of [
  'ALTER TABLE step_run ADD COLUMN input_tokens INTEGER',
  'ALTER TABLE step_run ADD COLUMN output_tokens INTEGER',
  'ALTER TABLE step_run ADD COLUMN cache_read_tokens INTEGER',
  'ALTER TABLE step_run ADD COLUMN cache_write_tokens INTEGER',
  'ALTER TABLE step_run ADD COLUMN cost_usd REAL',
  'ALTER TABLE step_run ADD COLUMN agent_run INTEGER CHECK (agent_run IN (0, 1))',
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
// HZ-921: the agent turns a run used, summed over its calls as the provider
// reported them (server/src/stepUsage.js writes it). NULL = not recorded —
// every earlier row, any run whose provider reported no turns, and a run with
// no agent — never 0 or an estimate. Read by server/src/itemStats.js.
try {
  db.exec('ALTER TABLE step_run ADD COLUMN num_turns INTEGER')
} catch {
  // column already exists
}
// HZ-550: the Productivity report's windows — runs by start, gate decisions
// and events by time.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_step_run_started ON step_run(started_at);
  CREATE INDEX IF NOT EXISTS idx_gate_decision_created ON gate_decision(created_at);
  CREATE INDEX IF NOT EXISTS idx_event_created ON event(created_at);
`)
// HZ-1046: Farm health's "last ran" per model (store.lastRunByModel), read on
// every collection, without scanning every run.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_step_run_model_done ON step_run(provider, model, ended_at)
    WHERE status = 'done' AND model IS NOT NULL;
`)
// HZ-570: an implement run's test-results upload ledger. /complete stamps
// test_runs_expected (the rows farmd will post); the test-runs route sets
// test_runs_stored and test_runs_stored_at in the same transaction as the
// rows. test_runs_abandoned is farmd's word that it stopped retrying:
// 'rejected' (a 4xx) or 'gave_up' (its retry window ran out). Additive: NULL
// on every earlier row, which is never pending.
for (const sql of [
  'ALTER TABLE step_run ADD COLUMN test_runs_expected INTEGER',
  'ALTER TABLE step_run ADD COLUMN test_runs_stored INTEGER',
  'ALTER TABLE step_run ADD COLUMN test_runs_stored_at TEXT',
  'ALTER TABLE step_run ADD COLUMN test_runs_abandoned TEXT',
]) {
  try {
    db.exec(sql)
  } catch {
    // column already exists
  }
}
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_step_run_upload_pending ON step_run(ended_at) WHERE test_runs_expected > 0 AND test_runs_stored_at IS NULL',
)
// HZ-422: one row per model last seen limited, and when it lifts (ISO-8601
// UTC, compared in JS so a test's fake clock drives it). A row whose reset
// has passed is simply ignored, then overwritten by the next limit.
db.exec(`
  CREATE TABLE IF NOT EXISTS model_limit (
    model      TEXT PRIMARY KEY,
    provider   TEXT NOT NULL,
    reset_at   TEXT NOT NULL,
    note       TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_work_item_usage_wait ON work_item(usage_wait_until) WHERE usage_wait_until IS NOT NULL;
`)
try {
  // HZ-321: the run that first carried this feedback, so a deploy-stopped run
  // can hand its feedback back undelivered (HZ-184: never consumed by a stop).
  db.exec('ALTER TABLE feedback ADD COLUMN delivered_run_id INTEGER')
} catch {
  // column already exists
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('feedback') WHERE name = 'task_comment_id'").get()) {
  db.exec('ALTER TABLE feedback ADD COLUMN task_comment_id INTEGER') // HO-875, see tracker_sequence above
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_task_comment
    ON feedback(item_id, task_comment_id) WHERE task_comment_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_gh_comment
    ON feedback(gh_comment_id) WHERE gh_comment_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_feedback_delivered_run ON feedback(delivered_run_id);
`)

// Issue numbers are only unique per repo: two connected repos both have an
// issue #25. The pre-projects index was on issue alone, so replace it. Runs
// after the additive migrations above because `repo` is one of them.
db.exec(`
  DROP INDEX IF EXISTS idx_work_item_issue;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_work_item_repo_issue ON work_item(repo, issue);
`)

// Migrate a pre-projects single-repo setup: the old github_repo setting
// becomes the first project (keeping the legacy HZ item-id prefix).
const projectCount = db.prepare('SELECT COUNT(*) AS n FROM project').get().n
const legacyRepo =
  db.prepare("SELECT value FROM setting WHERE key = 'github_repo'").get()?.value || process.env.HORIZON_REPO
if (projectCount === 0 && legacyRepo) {
  const name = legacyRepo.split('/')[1] || legacyRepo
  const projectId = db.prepare('INSERT INTO project (name) VALUES (?)').run(name).lastInsertRowid
  db.prepare('INSERT INTO project_repo (project_id, repo, prefix) VALUES (?, ?, ?)').run(projectId, legacyRepo, 'HZ')
  db.prepare('UPDATE work_item SET repo = ?, project_id = ? WHERE issue IS NOT NULL AND repo IS NULL').run(
    legacyRepo,
    projectId,
  )
}

// HZ-207: each project has an enabled flag; the farm dispatches every enabled
// project's items. Additive and once-only: Horizon is on, and so is the
// project the board shows today, so nothing that runs now stops running.
// With neither, the first project is on. farm_project_id pins the project
// farmd was started for (the concierge's) to the one it runs now, so the
// deploy never restarts farmd. One transaction: a crash after the ALTER
// can't leave every project disabled with nothing to re-run the UPDATE.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'enabled')) {
  db.transaction(() => {
    db.exec('ALTER TABLE project ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0')
    db.exec(`
      UPDATE project SET enabled = 1
      WHERE name = 'Horizon' COLLATE NOCASE
         OR id = (SELECT CAST(value AS INTEGER) FROM setting WHERE key = 'active_project_id');
      UPDATE project SET enabled = 1
      WHERE id = (SELECT MIN(id) FROM project) AND NOT EXISTS (SELECT 1 FROM project WHERE enabled = 1);
      INSERT OR IGNORE INTO setting (key, value)
        SELECT 'farm_project_id', CAST(id AS TEXT) FROM project
        WHERE enabled = 1
        ORDER BY id = (SELECT CAST(value AS INTEGER) FROM setting WHERE key = 'active_project_id') DESC,
                 name = 'Horizon' COLLATE NOCASE DESC, id
        LIMIT 1;
    `)
  })()
}

// HZ-235: who started a gate action — 'human' (a click) or 'main_moved'
// (autoResolve.js, after a merge into main). Additive and nullable: NULL is a
// row from before this column, which only a human could have started.
if (!db.prepare('PRAGMA table_info(gate_action)').all().some((column) => column.name === 'started_by')) {
  db.exec('ALTER TABLE gate_action ADD COLUMN started_by TEXT')
}

// HZ-822: `superseded` — a pre-merge run stopped because its PR was merged on
// GitHub (store.supersedePremerge). A gate_action table whose stored DDL lacks
// it is rebuilt once, by HZ-697's procedure: only the state CHECK changes,
// every row and index is copied, foreign keys are off for the rebuild, and a
// bad shape or a new foreign-key violation throws, rolls back and stops the boot.
{
  const LEGACY_STATES = "'timed_out','interrupted'))"
  const STATES = "'timed_out','interrupted','superseded'))"
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gate_action'").get().sql
  if (!stored.includes("'superseded'")) {
    if (stored.split(LEGACY_STATES).length !== 2) throw new Error('db: expected one state CHECK on gate_action')
    const head = /^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?gate_action["`]?\s*\(/i
    if (!head.test(stored)) throw new Error('db: unexpected gate_action DDL — will not rebuild it')
    const ddl = stored.replace(head, 'CREATE TABLE gate_action_v2 (').replace(LEGACY_STATES, STATES)
    const indexes = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'gate_action' AND sql IS NOT NULL")
      .all()
      .map((row) => row.sql)
    const violations = () => db.pragma('foreign_key_check').length
    const before = violations()
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(ddl)
        const columns = (table) => db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}')`).get().n
        if (columns('gate_action_v2') !== columns('gate_action')) throw new Error('db: gate_action rebuild changed the column count')
        db.exec(`
          INSERT INTO gate_action_v2 SELECT * FROM gate_action;
          DROP TABLE gate_action;
          ALTER TABLE gate_action_v2 RENAME TO gate_action;
        `)
        for (const sql of indexes) db.exec(sql)
        if (violations() > before) throw new Error('db: gate_action rebuild left a foreign-key violation')
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  }
}

// HZ-384: the Run plan hash an Approve the run decision approved. NULL on
// every other decision, and on every row from before this column.
if (!db.prepare('PRAGMA table_info(gate_decision)').all().some((column) => column.name === 'plan_hash')) {
  db.exec('ALTER TABLE gate_decision ADD COLUMN plan_hash TEXT')
}

// HO-843: a per-command re-approval at Approve the run — the 0-based index of
// the one patched command and its newly approved hash. NULL on a full
// approval, every other decision, and every row from before these columns.
// Never the command's text.
for (const column of ['command_index INTEGER', 'command_hash TEXT']) {
  const name = column.split(' ')[0]
  if (!db.prepare('PRAGMA table_info(gate_decision)').all().some((c) => c.name === name)) {
    db.exec(`ALTER TABLE gate_decision ADD COLUMN ${column}`)
  }
}

// HZ-642: the Autopilot choice an Approve & file decision made for the items
// the Plan files — 'default' or 'off'. NULL on every other decision, and on
// every row from before this column, which files as 'default'.
if (!db.prepare('PRAGMA table_info(gate_decision)').all().some((column) => column.name === 'filed_autopilot')) {
  db.exec('ALTER TABLE gate_decision ADD COLUMN filed_autopilot TEXT')
}

// HZ-991: the drafts an Approve & file decision chose to file now, as a JSON
// array of seqs — an audit of the choice only: filing reads plan_hold. NULL
// means every in-scope draft, on every row from before this column too.
if (!db.prepare('PRAGMA table_info(gate_decision)').all().some((column) => column.name === 'filed_subset')) {
  db.exec('ALTER TABLE gate_decision ADD COLUMN filed_subset TEXT')
}

// HZ-539: the sub-step a gate decision was made at, beside its step_index (the
// anchor). NULL on every global decision and on every row from before this
// column. gate_action gets none: a sub-step never gates (substeps.js), and a
// gate action is one long action per (item, kind) at a global gate.
if (!db.prepare('PRAGMA table_info(gate_decision)').all().some((column) => column.name === 'substep_id')) {
  db.exec('ALTER TABLE gate_decision ADD COLUMN substep_id TEXT')
}

// HZ-704: until when a login session is PIN-verified (auth.js). Additive and
// nullable: every existing session migrates to NULL and asks for the PIN once.
if (!db.prepare('PRAGMA table_info(session)').all().some((column) => column.name === 'pin_verified_until')) {
  db.exec('ALTER TABLE session ADD COLUMN pin_verified_until TEXT')
}

// HZ-709: the step's permanent key (domain/steps.json), beside the unchanged
// step_index, on the rows that name a step outside the item record. Additive
// and nullable, never backfilled: NULL is a row from before this column, and
// its reader falls back to step_index. work_item.cursor, step_run and
// gate_decision keep their positions — the record is not migrated.
for (const table of ['gate_poll', 'gate_notice', 'feedback']) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === 'step_key')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN step_key TEXT`)
  }
}

// HZ-245: per-repo check commands, set by a human in Admin. Additive and
// nullable: NULL in every slot is "not configured", so the farm auto-detects
// exactly as before. Deliberately no seed — not for FinTekkers/horizon, not
// for anything else; a human enters them after deploy. HZ-505 added
// check_screenshots, the same way.
const projectRepoColumns = new Set(db.prepare('PRAGMA table_info(project_repo)').all().map((column) => column.name))
for (const column of ['check_install', 'check_test', 'check_lint', 'check_e2e', 'check_screenshots']) {
  if (!projectRepoColumns.has(column)) db.exec(`ALTER TABLE project_repo ADD COLUMN ${column} TEXT`)
}
// HZ-494: the host path of the repo's test-login env file. The PATH only —
// the farm reads the file at run time; no value is ever stored. NULL is "not
// configured". No seed: an admin sets it once the host file exists.
if (!projectRepoColumns.has('test_env_file')) db.exec('ALTER TABLE project_repo ADD COLUMN test_env_file TEXT')
// HZ-750: the slots (a JSON array of 'test' / 'e2e') whose fix rounds first
// re-run only the failed tests. NULL is none: every slot runs as before.
if (!projectRepoColumns.has('check_targeted')) db.exec('ALTER TABLE project_repo ADD COLUMN check_targeted TEXT')

// HZ-349: which run produced a test_result row — 'main' (the configured
// commands) or 'branch' (the item's own changed scripts/checks/, run after
// main's; HZ-406: both decide pass or fail) — and how the row's command
// exited (NULL: unknown, or it never finished). Additive: every existing row
// came from main's commands, so the default is the truth for them.
const testResultColumns = new Set(db.prepare('PRAGMA table_info(test_result)').all().map((column) => column.name))
if (!testResultColumns.has('run_label')) {
  db.exec(
    "ALTER TABLE test_result ADD COLUMN run_label TEXT NOT NULL DEFAULT 'main' CHECK (run_label IN ('main','branch'))",
  )
}
if (!testResultColumns.has('exit_code')) db.exec('ALTER TABLE test_result ADD COLUMN exit_code INTEGER')
// HZ-605: a failing test's first failure-message line (from JUnit's
// <failure message>). Additive and nullable: older rows stay NULL.
if (!testResultColumns.has('failure_message')) db.exec('ALTER TABLE test_result ADD COLUMN failure_message TEXT')
// HZ-946: 1 on the row farm/checks.py stores for a command that wrote no
// per-test report. Additive and nullable: older rows stay NULL (unknown), and
// no pass or fail ever reads it.
if (!testResultColumns.has('no_report')) db.exec('ALTER TABLE test_result ADD COLUMN no_report INTEGER')
db.exec('CREATE INDEX IF NOT EXISTS idx_test_result_run ON test_result(run_id, run_label)')
// HZ-406: store.latestBranchRunFailed() — the item's newest branch and main rows.
db.exec('CREATE INDEX IF NOT EXISTS idx_test_result_item_label ON test_result(item_id, run_label, id)')

// HZ-304: repo readiness. no_checks / no_deploy are the owner's PIN-gated
// marks (store.setRepoMarks is their only writer); every repo starts
// unmarked, so an unconfigured one is flagged, never waved through.
// enforced_since is when enforcement began for a repo that was already
// connected: an item whose implement started before it may still pre-merge
// and resolve conflicts with no commands. It is stamped only in the boot that
// adds the column, so a repo connected later keeps NULL — enforced from the
// start.
if (!projectRepoColumns.has('no_checks')) {
  db.exec('ALTER TABLE project_repo ADD COLUMN no_checks INTEGER NOT NULL DEFAULT 0 CHECK (no_checks IN (0, 1))')
}
if (!projectRepoColumns.has('no_deploy')) {
  db.exec('ALTER TABLE project_repo ADD COLUMN no_deploy INTEGER NOT NULL DEFAULT 0 CHECK (no_deploy IN (0, 1))')
}
// HZ-930: web guidance is the owner's per-repo opt-in to Google's Modern Web
// Guidance skills on Eng implement runs. Default off; setRepoMarks is its only
// writer, like the marks above.
if (!projectRepoColumns.has('web_guidance')) {
  db.exec('ALTER TABLE project_repo ADD COLUMN web_guidance INTEGER NOT NULL DEFAULT 0 CHECK (web_guidance IN (0, 1))')
}
if (!projectRepoColumns.has('enforced_since')) {
  db.transaction(() => {
    db.exec('ALTER TABLE project_repo ADD COLUMN enforced_since TEXT')
    db.exec("UPDATE project_repo SET enforced_since = datetime('now') WHERE enforced_since IS NULL")
  })()
}

// HZ-270: per-project Autopilot. Additive: every existing and new project is
// 'off', and an 'off' project's items are never read by the caretaker.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'autopilot')) {
  db.exec("ALTER TABLE project ADD COLUMN autopilot TEXT NOT NULL DEFAULT 'off' CHECK (autopilot IN ('off','shadow','on'))")
}

// HZ-370: per-project "Runs on" defaults, {"<step index>": "claude"|"muse"}.
// Nullable with no default: every existing project reads NULL, i.e. no
// default, so routing is unchanged until an owner sets one in Admin.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'provider_defaults_json')) {
  db.exec('ALTER TABLE project ADD COLUMN provider_defaults_json TEXT')
}

// HZ-1035: the project's default "Runs on", one choiceValues() value, under
// the per-step overrides above. NULL = the farm default (DEFAULT_PROVIDER and
// each agent's model), so every existing project routes exactly as before.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'runs_on_default')) {
  db.exec('ALTER TABLE project ADD COLUMN runs_on_default TEXT')
}

// HZ-535: the PIN-gated switch for a project's own definitions
// (farm/projects/<slug>/personas.json). Additive and defaulted on: a project
// with no such file runs exactly as before, and 0 turns every one of them off.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'definitions_enabled')) {
  db.exec('ALTER TABLE project ADD COLUMN definitions_enabled INTEGER NOT NULL DEFAULT 1 CHECK (definitions_enabled IN (0, 1))')
}

// HZ-697: LEGACY is the CHECK HZ-662 shipped; the rebuild below swaps it.
const LEGACY_TOKEN_REF_CHECK = "CHECK (github_token_ref IS NULL OR github_token_ref GLOB '$[A-Z_]*')"
const TOKEN_REF_CHECK =
  "CHECK (github_token_ref IS NULL OR github_token_ref GLOB '$[A-Z_]*' OR github_token_ref GLOB 'file:/etc/horizon/tenant-tokens/[1-9]*')"

// HZ-662: a project's isolation (server/src/projectIsolation.js). Additive:
// every existing project reads 'internal' and runs exactly as before. A tenant
// project's github_token_ref is a $NAME reference, never a token value — the
// GLOB is a coarse backstop for the exact check in code — and its run_user is
// nullable until the owner sets it.
{
  const projectColumns = new Set(db.prepare('PRAGMA table_info(project)').all().map((column) => column.name))
  if (!projectColumns.has('isolation')) {
    db.exec("ALTER TABLE project ADD COLUMN isolation TEXT NOT NULL DEFAULT 'internal' CHECK (isolation IN ('internal','tenant'))")
  }
  if (!projectColumns.has('github_token_ref')) {
    db.exec(`ALTER TABLE project ADD COLUMN github_token_ref TEXT ${TOKEN_REF_CHECK}`)
  }
  if (!projectColumns.has('run_user')) db.exec('ALTER TABLE project ADD COLUMN run_user TEXT')
}

// HZ-697: the token-ref CHECK also allows the `file:` form a tenant's own repo
// connect sets (projectIsolation.js FILE_TOKEN_REF_RE). A project table whose
// stored DDL still holds the HZ-662 CHECK is rebuilt once, by the same 12-step
// procedure as work_item above: only that CHECK changes, every row and index
// is copied, foreign keys are off for the rebuild, and a bad shape or a new
// foreign-key violation throws, rolls back and stops the boot.
{
  const projectSql = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project'").get().sql
  const stored = projectSql()
  if (stored.includes(LEGACY_TOKEN_REF_CHECK)) {
    if (stored.split(LEGACY_TOKEN_REF_CHECK).length !== 2) throw new Error('db: expected one github_token_ref CHECK on project')
    const head = /^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?project["`]?\s*\(/i
    if (!head.test(stored)) throw new Error('db: unexpected project DDL — will not rebuild it')
    const ddl = stored.replace(head, 'CREATE TABLE project_v2 (').replace(LEGACY_TOKEN_REF_CHECK, TOKEN_REF_CHECK)
    const indexes = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project' AND sql IS NOT NULL")
      .all()
      .map((row) => row.sql)
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'project'").get()?.seq ?? null
    const violations = () => db.pragma('foreign_key_check').length
    const before = violations()
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(ddl)
        const columns = (table) => db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}')`).get().n
        if (columns('project_v2') !== columns('project')) throw new Error('db: project rebuild changed the column count')
        db.exec(`
          INSERT INTO project_v2 SELECT * FROM project;
          DROP TABLE project;
          ALTER TABLE project_v2 RENAME TO project;
        `)
        for (const sql of indexes) db.exec(sql)
        // AUTOINCREMENT's high-water mark, so a deleted top id is never reused.
        if (seq != null) db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'project'").run(seq)
        if (violations() > before) throw new Error('db: project rebuild left a foreign-key violation')
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  }
}

// HZ-537: one row per project and knowledge doc — a PDF a project persona
// names as a source, extracted by the farm (farm/knowledge.py) into
// ~/.horizon/knowledge/<slug>/, outside every repo. source_sha is the git blob
// sha the row was extracted from; a new sha re-extracts and updates the row in
// place. sections_json is the section index only, never document text:
// [{"id": "2-1-scope", "title": "2.1 Scope", "page": 4}]. Written only by
// server/src/knowledgeDocs.js upsertDoc.
db.exec(`
  CREATE TABLE IF NOT EXISTS knowledge_doc (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    slug          TEXT NOT NULL,
    repo          TEXT NOT NULL,
    path          TEXT NOT NULL,
    source_sha    TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('extracted', 'failed')),
    page_count    INTEGER NOT NULL DEFAULT 0,
    section_count INTEGER NOT NULL DEFAULT 0,
    sections_json TEXT NOT NULL DEFAULT '[]',
    error         TEXT,
    extracted_at  TEXT NOT NULL,
    UNIQUE (project_id, slug)
  );
`)

// HZ-541: the golden cases a human approved at an item's first gate, copied
// out of the golden_cases sub-step's step_run so a later run of the sub-step
// can never change an approved set. One row per item: v1 approves the whole
// set. Written and cleared only by server/src/goldenCases.js.
db.exec(`
  CREATE TABLE IF NOT EXISTS golden_case_set (
    item_id       TEXT PRIMARY KEY REFERENCES work_item(id) ON DELETE CASCADE,
    cases_json    TEXT NOT NULL,
    hash          TEXT NOT NULL,
    source_run_id INTEGER,
    approved_by   TEXT NOT NULL,
    approved_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
`)

// HO-852: the design canvas approved at an item's first gate, or the reason it
// was approved without one, copied out of the design sub-step's run as
// golden_case_set is, so a later round can never change the spec. One row per
// item: a frozen canvas has canvas_url and no skip_reason; "Approve without
// design" has a non-blank skip_reason and no canvas_url. Written and cleared
// only by server/src/designSpec.js. A new table: nothing to backfill.
db.exec(`
  CREATE TABLE IF NOT EXISTS design_spec (
    item_id       TEXT PRIMARY KEY REFERENCES work_item(id) ON DELETE CASCADE,
    canvas_url    TEXT,
    source_run_id INTEGER,
    skip_reason   TEXT,
    approved_by   TEXT NOT NULL,
    approved_at   TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (canvas_url IS NULL OR skip_reason IS NULL),
    CHECK (skip_reason IS NULL OR length(trim(skip_reason)) > 0)
  );
`)

// HZ-270: project_event is the project-level audit trail (event.item_id is
// NOT NULL, so an Autopilot change cannot live there). caretaker_eval holds one
// row per gate arrival the caretaker judged; its UNIQUE key is the persisted
// "once per arrival" rule, so a re-run or a restart can never add a second.
// arrival_run_id is the done step_run that fed the gate (0 when there is none).
db.exec(`
  CREATE TABLE IF NOT EXISTS project_event (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project(id),
    kind       TEXT NOT NULL,
    old_value  TEXT,
    new_value  TEXT,
    who        TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_project_event_project ON project_event(project_id, id DESC);
  -- HZ-298: the caretaker's repeat send-back guard reads an item's latest gate_decision.
  CREATE INDEX IF NOT EXISTS idx_gate_decision_item ON gate_decision(item_id, id DESC);

  CREATE TABLE IF NOT EXISTS caretaker_eval (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id        TEXT NOT NULL REFERENCES work_item(id),
    gate_index     INTEGER NOT NULL,
    arrival_run_id INTEGER NOT NULL,
    mode           TEXT NOT NULL CHECK (mode IN ('shadow','on')),
    decision       TEXT NOT NULL CHECK (decision IN ('approve','send_back','resolve_conflicts','wait','ping_human')),
    rule_id        TEXT,
    reason         TEXT NOT NULL,
    comment        TEXT,
    event_id       INTEGER REFERENCES event(id),
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (item_id, gate_index, arrival_run_id)
  );
`)

// HZ-632: every account carries a billing state. user_event is the user-level
// audit trail, like project_event above (event.item_id is NOT NULL). user_id has
// no FK on purpose: the audit history must outlive any user row (until HZ-654,
// reconcileGoogleUsers deleted them). account_status is written only by
// auth.setAccountStatus after this migration. Additive and once-only: the
// column check is repeated inside the immediate transaction, so a racing boot
// skips it, and the backfill to 'active' runs only on the boot that adds the
// column. Users created afterwards get the 'pending_payment' default.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_event (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL,
    kind       TEXT NOT NULL,
    old_value  TEXT,
    new_value  TEXT,
    who        TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_user_event_user ON user_event(user_id, id DESC);
`)
const userColumnNames = () => new Set(db.prepare('PRAGMA table_info(user)').all().map((column) => column.name))
const userBillingColumns = ['account_status', 'stripe_customer_id', 'stripe_subscription_id']
if (!userBillingColumns.every((name) => userColumnNames().has(name))) {
  db.transaction(() => {
    const userColumns = userColumnNames()
    if (!userColumns.has('account_status')) {
      db.exec(`
        ALTER TABLE user ADD COLUMN account_status TEXT NOT NULL DEFAULT 'pending_payment'
          CHECK (account_status IN ('pending_payment','active','past_due','cancelling','cancelled'));
        UPDATE user SET account_status = 'active';
      `)
    }
    if (!userColumns.has('stripe_customer_id')) db.exec('ALTER TABLE user ADD COLUMN stripe_customer_id TEXT')
    if (!userColumns.has('stripe_subscription_id')) db.exec('ALTER TABLE user ADD COLUMN stripe_subscription_id TEXT')
  }).immediate()
}
// HZ-633: the company a shoreward.ai sign-up typed in. Additive and nullable;
// existing rows stay NULL.
if (!userColumnNames().has('company')) {
  db.transaction(() => {
    if (!userColumnNames().has('company')) db.exec('ALTER TABLE user ADD COLUMN company TEXT')
  }).immediate()
}
// HZ-634: the Stripe webhook (stripeWebhook.js). stripe_event holds every
// processed event id, so each is applied once. owner_notified_at is set when
// the owner's "new active customer" email is claimed. Additive and nullable.
db.exec(`
  CREATE TABLE IF NOT EXISTS stripe_event (
    id           TEXT PRIMARY KEY,
    type         TEXT NOT NULL,
    processed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`)
if (!userColumnNames().has('owner_notified_at')) {
  db.transaction(() => {
    if (!userColumnNames().has('owner_notified_at')) db.exec('ALTER TABLE user ADD COLUMN owner_notified_at TEXT')
  }).immediate()
}
// HZ-641: when a cancelled customer's access ended (sqlTime form), written
// only by auth.setAccountStatus; accountPurge.js deletes their data 30 days
// later. Additive and once-only, like the blocks above. Users cancelled before
// this column existed get the time of their last change to 'cancelled'; every
// other row stays NULL, and a NULL date is never purged.
if (!userColumnNames().has('access_ended_at')) {
  db.transaction(() => {
    if (userColumnNames().has('access_ended_at')) return
    db.exec('ALTER TABLE user ADD COLUMN access_ended_at TEXT')
    const cancelled = db.prepare('SELECT id FROM user WHERE account_status = ?').all('cancelled')
    const backfill = db.prepare(
      `UPDATE user SET access_ended_at = (
         SELECT MAX(e.created_at) FROM user_event e
          WHERE e.user_id = user.id AND e.kind = 'account_status' AND e.new_value = 'cancelled')
        WHERE id = ?`,
    )
    for (const { id } of cancelled) backfill.run(id)
  }).immediate()
}
// HZ-773: when the account's gate PIN was shown to its holder. NULL only for a
// sign-up (auth.createSignupUser) whose PIN no one has seen yet; the first-
// project screen reveals it once (auth.revealFirstGatePin). Every user from
// before this column counts as already shown, so the owner and existing
// tenants are never offered a reveal. Additive and once-only, like above.
if (!userColumnNames().has('gate_pin_revealed_at')) {
  db.transaction(() => {
    if (userColumnNames().has('gate_pin_revealed_at')) return
    db.exec('ALTER TABLE user ADD COLUMN gate_pin_revealed_at TEXT')
    db.exec("UPDATE user SET gate_pin_revealed_at = datetime('now') WHERE gate_pin_revealed_at IS NULL")
  }).immediate()
}
// HZ-641: ids of work items the account purge deleted, so store.finishedItems
// still reports them and farmd reaps their worktrees. Ids only, no content.
db.exec(`
  CREATE TABLE IF NOT EXISTS purged_item (
    id        TEXT PRIMARY KEY,
    purged_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`)

// HZ-544: item_off = 1 marks an evaluation recorded as 'shadow' because
// Autopilot was off for the ITEM (its `autopilot-off` label) in an 'on'
// project, so it is never read as a project in shadow mode. A historical
// marker per evaluation, not a switch: the label is the switch.
if (!db.prepare('PRAGMA table_info(caretaker_eval)').all().some((column) => column.name === 'item_off')) {
  db.exec('ALTER TABLE caretaker_eval ADD COLUMN item_off INTEGER NOT NULL DEFAULT 0')
}

// HZ-248: one row per finished 'Validate project' run (projectValidate.js).
// checks_json is [{check, pass, detail, durationMs}], details already scrubbed
// of secrets. A run cut short by a restart leaves no row.
db.exec(`
  CREATE TABLE IF NOT EXISTS project_validation (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id  INTEGER NOT NULL REFERENCES project(id),
    started_at  TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    pass        INTEGER NOT NULL CHECK (pass IN (0, 1)),
    checks_json TEXT NOT NULL,
    who         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_validation_project ON project_validation(project_id, id DESC);
`)

// HZ-271: what the Autopilot caretaker DID (caretakerActor.js). caretaker_eval
// above is not altered. One caretaker_action row per acted-on decision —
// eval_id UNIQUE is the claim, so an arrival is acted on at most once — and
// the rolling hourly limit counts these rows, so a restart cannot reset it.
// caretaker_ping is the owner-ping outbox; dedupe_key UNIQUE is what makes a
// stall ping once per arrival. The *_ms columns hold caretakerActor's
// injectable clock, which SQLite's datetime('now') could not be.
const CARETAKER_PING_REASONS = [
  'hourly_limit',
  'review_cycle_cap',
  'step_failed_twice',
  'premerge_blocked',
  'premerge_failed',
  'resolve_escalated',
  'resolve_failed',
  'accept_failed',
  // HZ-274: a 'ping_human' decision — the caretaker needs a human at a gate.
  'needs_human',
  // HZ-731: a gate Autopilot would act on, held by an open blocking ask; and
  // an ask Autopilot will not file (escalated, or its filing failed).
  'blocking_ask',
  'ask_escalated',
]
const CARETAKER_PING_REASON_SQL = CARETAKER_PING_REASONS.map((reason) => `'${reason}'`).join(',')
db.exec(`
  CREATE TABLE IF NOT EXISTS caretaker_action (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    eval_id      INTEGER NOT NULL UNIQUE REFERENCES caretaker_eval(id) ON DELETE CASCADE,
    project_id   INTEGER NOT NULL REFERENCES project(id),
    item_id      TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    gate_index   INTEGER NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('approve','send_back')),
    outcome      TEXT NOT NULL CHECK (outcome IN ('pending','ok','failed','dropped','skipped','interrupted')),
    error        TEXT,
    acted_at_ms  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_caretaker_action_window ON caretaker_action(project_id, acted_at_ms);

  CREATE TABLE IF NOT EXISTS caretaker_ping (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id         INTEGER NOT NULL REFERENCES project(id),
    item_id            TEXT REFERENCES work_item(id) ON DELETE CASCADE,
    reason             TEXT NOT NULL CHECK (reason IN (${CARETAKER_PING_REASON_SQL})),
    dedupe_key         TEXT NOT NULL UNIQUE,
    recipient          TEXT NOT NULL,
    body               TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
    attempts           INTEGER NOT NULL DEFAULT 0,
    last_error         TEXT,
    created_at_ms      INTEGER NOT NULL,
    next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
    sent_at            TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_caretaker_ping_project ON caretaker_ping(project_id, reason, created_at_ms);
`)

// HZ-272: the gate-13 stop reasons; HZ-274: needs_human. SQLite cannot widen a
// CHECK in place, so a caretaker_ping whose CHECK is missing any current reason
// is rebuilt once, rows copied column by column, in one transaction. A DB
// whose CHECK already names them all is skipped. The DROP is safe with foreign
// keys on: no other table references caretaker_ping.
const CARETAKER_PING_COLUMNS =
  'id, project_id, item_id, reason, dedupe_key, recipient, body, status, attempts, last_error, created_at_ms, next_attempt_at_ms, sent_at'
const caretakerPingSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'caretaker_ping'").get()?.sql ?? ''
if (!CARETAKER_PING_REASONS.every((reason) => caretakerPingSql.includes(`'${reason}'`))) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE caretaker_ping_v2 (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id         INTEGER NOT NULL REFERENCES project(id),
        item_id            TEXT REFERENCES work_item(id) ON DELETE CASCADE,
        reason             TEXT NOT NULL CHECK (reason IN (${CARETAKER_PING_REASON_SQL})),
        dedupe_key         TEXT NOT NULL UNIQUE,
        recipient          TEXT NOT NULL,
        body               TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
        attempts           INTEGER NOT NULL DEFAULT 0,
        last_error         TEXT,
        created_at_ms      INTEGER NOT NULL,
        next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
        sent_at            TEXT
      );
      INSERT INTO caretaker_ping_v2 (${CARETAKER_PING_COLUMNS}) SELECT ${CARETAKER_PING_COLUMNS} FROM caretaker_ping;
      DROP TABLE caretaker_ping;
      ALTER TABLE caretaker_ping_v2 RENAME TO caretaker_ping;
      CREATE INDEX IF NOT EXISTS idx_caretaker_ping_project ON caretaker_ping(project_id, reason, created_at_ms);
    `)
  })()
}

// HZ-272: the gate-13 caretaker's claims (caretakerAccept.js). One row per
// (item, arrival, action) — the UNIQUE key is the claim, so a restart or a
// second tick never presses Accept or starts Resolve conflicts twice for the
// same review result. result is the runner's state once the call returned.
db.exec(`
  CREATE TABLE IF NOT EXISTS caretaker_accept_action (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id     INTEGER NOT NULL REFERENCES project(id),
    item_id        TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    arrival_run_id INTEGER NOT NULL,
    action         TEXT NOT NULL CHECK (action IN ('accept','resolve')),
    outcome        TEXT NOT NULL CHECK (outcome IN ('pending','ok','failed','interrupted')),
    result         TEXT,
    error          TEXT,
    acted_at_ms    INTEGER NOT NULL,
    UNIQUE (item_id, arrival_run_id, action)
  );
  CREATE INDEX IF NOT EXISTS idx_caretaker_accept_window ON caretaker_accept_action(project_id, acted_at_ms);
  CREATE INDEX IF NOT EXISTS idx_caretaker_accept_inflight ON caretaker_accept_action(project_id, action, outcome);
`)

// HZ-296: gate 13's bounded re-reads of a PR whose mergeability GitHub has not
// reported (caretakerMergeable.js). One row per (item, arrival): attempts is
// re-reads started, settled is re-reads finished (ok or error), so a fixed
// count holds across ticks and restarts. last_error is redacted.
db.exec(`
  CREATE TABLE IF NOT EXISTS caretaker_mergeable_probe (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id         TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    arrival_run_id  INTEGER NOT NULL,
    first_seen_ms   INTEGER NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    settled         INTEGER NOT NULL DEFAULT 0,
    last_attempt_ms INTEGER,
    last_error      TEXT,
    UNIQUE (item_id, arrival_run_id)
  );
`)

// HZ-273: the caretaker's rulings (caretakerRuling.js) on an `Operator must
// decide:` arrival. eval_id UNIQUE is the claim: one ruling per arrival.
// edits (JSON [{field, before, after}], redacted) is written BEFORE the issue
// is patched, so a crash mid-ruling still leaves its before/after on record.
// 'defer' and followup_item are for 273-2; the period index is for the digest.
db.exec(`
  CREATE TABLE IF NOT EXISTS caretaker_ruling (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    eval_id       INTEGER NOT NULL UNIQUE REFERENCES caretaker_eval(id) ON DELETE CASCADE,
    project_id    INTEGER NOT NULL REFERENCES project(id),
    item_id       TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    gate_index    INTEGER NOT NULL,
    kind          TEXT CHECK (kind IN ('narrow','clarify','restore','defer')),
    outcome       TEXT NOT NULL CHECK (outcome IN ('pending','applied','rejected','failed','dropped')),
    code          TEXT,
    reason        TEXT,
    edits         TEXT,
    followup_item TEXT,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_caretaker_ruling_period ON caretaker_ruling(project_id, outcome, created_at_ms);
`)

// HZ-263: deploy targets, the one source the self-deploy resolver reads
// (server/src/deployTargets.js seeds it once and re-validates every row on
// read). Field names mirror the old infra/host registry entries; repo is
// UNIQUE because a release webhook selects its target by repo.
// extra_services is a JSON array, NULL when the target has none.
db.exec(`
  CREATE TABLE IF NOT EXISTS deploy_target (
    key               TEXT PRIMARY KEY,
    repo              TEXT NOT NULL UNIQUE,
    script            TEXT NOT NULL,
    service           TEXT NOT NULL,
    repo_dir          TEXT NOT NULL,
    state_key         TEXT NOT NULL,
    health_url        TEXT NOT NULL,
    health_check_type TEXT NOT NULL,
    extra_services    TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
`)

// HZ-431: the virtualenv a Task's Execute commands run with, relative to
// repo_dir. Additive and nullable: NULL is "use <repo_dir>/.venv if it
// exists". The farm bounds it inside the checkout; no backfill.
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'venv_dir')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN venv_dir TEXT')
}

// HZ-440: where a Task's Execute commands run, when it is not repo_dir — a
// separate clone the farm fast-forwards before each job. Additive and
// nullable: NULL is "use repo_dir". Never a deploy source; no backfill.
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'task_dir')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN task_dir TEXT')
}

// HZ-442: the command a service deploy runs in its checkout instead of the
// wrapper's own build (deploy.js passes it as HORIZON_BUILD_COMMAND).
// Additive and nullable: NULL is "run the wrapper's build"; no backfill.
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'build_command')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN build_command TEXT')
}

// HZ-416: the throwaway container an Execute job runs in. `container_image`
// is the pinned image (NULL: no image pinned — a container job for this repo
// fails closed until an admin sets one). `cpu_limit`/`memory_limit` are the
// `--cpus`/`--memory` values (NULL: the farm's defaults). Additive and
// nullable like venv_dir above, so seeded and admin rows read back unchanged.
// checkRunnable() never reads them: an image or limit never gates a deploy.
// The pinned image for market-data-inputs (Python 3.12, like its host venv)
// is seeded once, with the column — an admin's later change or clear sticks.
export const MDI_CONTAINER_IMAGE =
  'docker.io/library/python:3.12-slim@sha256:a6e34c598f2467ed0e9a8d349809fcd8b5c603269512df273a0bb1784edc11b1'
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'container_image')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN container_image TEXT')
  db.prepare("UPDATE deploy_target SET container_image = ? WHERE key = 'market-data-inputs' AND container_image IS NULL").run(
    MDI_CONTAINER_IMAGE,
  )
}
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'cpu_limit')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN cpu_limit TEXT')
}
if (!db.prepare('PRAGMA table_info(deploy_target)').all().some((column) => column.name === 'memory_limit')) {
  db.exec('ALTER TABLE deploy_target ADD COLUMN memory_limit TEXT')
}

// HZ-333: the deploy queue (server/src/deployQueue.js). Step 14 joins its
// target's open batch instead of publishing; one batch publishes one release
// of main and deploys once. tag is saved before any GitHub call, so a resumed
// batch finds its release instead of publishing another. The partial unique
// indexes hold each target to one open window and one running deploy.
db.exec(`
  CREATE TABLE IF NOT EXISTS deploy_batch (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    target           TEXT NOT NULL,
    repo             TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','publishing','deploying','verifying','done','failed')),
    window_closes_at TEXT NOT NULL,
    tag              TEXT UNIQUE,
    commit_sha       TEXT,
    release_url      TEXT,
    started_at       TEXT,
    live_at          TEXT,
    ended_at         TEXT,
    failure          TEXT,
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deploy_batch_one_open ON deploy_batch(target) WHERE status = 'open';
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deploy_batch_one_running
    ON deploy_batch(target) WHERE status IN ('publishing','deploying','verifying');

  CREATE TABLE IF NOT EXISTS deploy_queue_entry (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    TEXT NOT NULL REFERENCES work_item(id),
    target     TEXT NOT NULL,
    merge_sha  TEXT NOT NULL,
    batch_id   INTEGER REFERENCES deploy_batch(id),
    status     TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','released','passed','failed','left')),
    joined_at  TEXT NOT NULL DEFAULT (datetime('now')),
    ended_at   TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deploy_queue_one_live
    ON deploy_queue_entry(item_id) WHERE status IN ('queued','released');
  CREATE INDEX IF NOT EXISTS idx_deploy_queue_batch ON deploy_queue_entry(batch_id);

  -- HZ-408: a published release held while an Execute job runs in its repo
  -- (server/src/deployHold.js). One row per release, never deleted; the
  -- deploy queue's tick spawns it once the job ends or deadline_at passes.
  -- job_run_id has no FOREIGN KEY so deleting an item's runs never fails on it.
  CREATE TABLE IF NOT EXISTS deploy_hold (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    target         TEXT NOT NULL,
    repo           TEXT NOT NULL,
    tag            TEXT NOT NULL,
    job_run_id     INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'held'
                   CHECK (status IN ('held','released')),
    release_reason TEXT CHECK (release_reason IN ('job_ended','deadline')),
    held_at        TEXT NOT NULL,
    deadline_at    TEXT NOT NULL,
    released_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_deploy_hold_held ON deploy_hold(repo, id) WHERE status = 'held';
`)

// HZ-425: each connected repo's GitHub default branch, read on connect, by a
// `repository` webhook and by the poll once the read is 24h old. NULL is "not
// read yet" — the value can only come from GitHub, so there is no backfill
// here. start_attempts counts a due batch's failed reads of that branch in a
// row; deployQueue.start() fails the batch once it reaches the bound.
if (!projectRepoColumns.has('default_branch')) db.exec('ALTER TABLE project_repo ADD COLUMN default_branch TEXT')
if (!projectRepoColumns.has('default_branch_at')) db.exec('ALTER TABLE project_repo ADD COLUMN default_branch_at TEXT')
// HO-870: the repo's backend, same column as work_item.backend (BACKEND_COLUMN).
// Existing repos read 'github'. backends/index.js's forRepo dispatches on it.
if (!projectRepoColumns.has('backend')) db.exec(`ALTER TABLE project_repo ADD COLUMN ${BACKEND_COLUMN}`)
if (!db.prepare('PRAGMA table_info(deploy_batch)').all().some((column) => column.name === 'start_attempts')) {
  db.exec('ALTER TABLE deploy_batch ADD COLUMN start_attempts INTEGER NOT NULL DEFAULT 0')
}

// HZ-313: a plan step's proposal to file part of the fix on another connected
// repo of the same project (server/src/split.js). UNIQUE(source_item_id,
// target_repo) is the durable "file at most one issue per split" key: a
// re-run plan updates the row, a re-approval finds it 'filed', and a restart
// mid-'filing' finds target_issue (or the issue's body marker) before filing.
db.exec(`
  CREATE TABLE IF NOT EXISTS item_split (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source_item_id  TEXT NOT NULL REFERENCES work_item(id),
    target_repo     TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('proposed','filing','filed','failed')),
    payload_json    TEXT NOT NULL,
    plan_run_id     INTEGER NOT NULL,
    target_issue    INTEGER,
    target_item_id  TEXT REFERENCES work_item(id),
    error           TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (source_item_id, target_repo)
  );
  CREATE INDEX IF NOT EXISTS idx_item_split_source ON item_split(source_item_id);
`)

// HZ-728: a step's follow-up and prerequisite work as structured drafts
// (server/src/asks.js), linked to the item and the step run. A PM split is
// recorded here too, as kind 'split', linked to its item_split row. Additive
// only. `status` has no CHECK so later items can add states without a table
// rebuild; item_split_id has no FK because recordProposedSplit may delete
// that row.
db.exec(`
  CREATE TABLE IF NOT EXISTS ask (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id       TEXT NOT NULL REFERENCES work_item(id),
    step_run_id   INTEGER NOT NULL REFERENCES step_run(id),
    step_index    INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('blocking','soft','split')),
    status        TEXT NOT NULL DEFAULT 'open',
    draft_json    TEXT NOT NULL,
    why           TEXT NOT NULL,
    item_split_id INTEGER,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ask_item_status ON ask(item_id, status);
  CREATE INDEX IF NOT EXISTS idx_ask_item_step ON ask(item_id, step_index);
`)

// HZ-729: one independent review per ask (server/src/askReview.js), on a
// provider other than the ask's author. Its own table, so the review never
// writes the ask row. `status` is awaiting | running | done | failed |
// interrupted; only 'done' holds a real reviewer verdict. `input_json` is the
// exact body sent to farmd, for audit; it is never shown in the snapshot.
db.exec(`
  CREATE TABLE IF NOT EXISTS ask_review (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    ask_id             INTEGER NOT NULL UNIQUE REFERENCES ask(id),
    author_provider    TEXT,
    provider           TEXT,
    model              TEXT,
    status             TEXT NOT NULL DEFAULT 'awaiting',
    wait_reason        TEXT,
    verdict            TEXT CHECK (verdict IS NULL OR verdict IN ('accept','amend','escalate')),
    reasons_json       TEXT,
    amended_draft_json TEXT,
    refers_to_json     TEXT,
    input_json         TEXT,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ask_review_status ON ask_review(status);
`)

// HZ-793: the reviewer's finding on whether the ask contradicts its parent
// item's description, {contradicts, detail}. NULL = not checked (a review from
// before HZ-793, or a reply whose field was missing or malformed).
if (!db.prepare('PRAGMA table_info(ask_review)').all().some((column) => column.name === 'contradiction_json')) {
  db.exec('ALTER TABLE ask_review ADD COLUMN contradiction_json TEXT')
}

// HZ-1105: while an awaiting review has no reviewer to run on and at least one
// candidate is usage-limited, the earliest reset among them (ISO). NULL = not
// waiting on a usage limit.
if (!db.prepare('PRAGMA table_info(ask_review)').all().some((column) => column.name === 'wait_until')) {
  db.exec('ALTER TABLE ask_review ADD COLUMN wait_until TEXT')
}

// HZ-729: the provider a project's asks are reviewed on. NULL = the box
// default (HORIZON_REVIEW_DEFAULT_PROVIDER, else Muse); 'off' turns ask review
// off (HZ-1025). Set at DB level until an Admin control exists.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'ask_review_provider')) {
  db.exec('ALTER TABLE project ADD COLUMN ask_review_provider TEXT')
}

// HZ-730: how the owner resolved an ask — File it ('filed', with the item it
// created) or Dismiss ('dismissed', with the reason). Nullable, no default: an
// older row reads as unresolved. The review stays in ask_review.
{
  const askColumns = new Set(db.prepare('PRAGMA table_info(ask)').all().map((column) => column.name))
  for (const column of ['filed_item_id', 'dismiss_reason', 'resolved_by', 'resolved_at']) {
    if (!askColumns.has(column)) db.exec(`ALTER TABLE ask ADD COLUMN ${column} TEXT`)
  }
}

// HZ-731: what the Autopilot caretaker did with an ask (caretakerAsks.js):
// pinged the owner about it ('escalate'), or held a gate for it. 'file' rows
// are historical only: since HZ-793 the caretaker never files an ask. The
// UNIQUE key is the claim, so a restart or a second tick adds nothing. gate_index and arrival_run_id key a
// 'gate_hold' to one arrival at one gate; the other actions leave them at
// their defaults. mode 'shadow' rows only record what Autopilot would do.
// project_id is the item's, for the hourly window only: the row belongs to
// its ask and item, so it has no project foreign key of its own.
db.exec(`
  CREATE TABLE IF NOT EXISTS caretaker_ask_action (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ask_id         INTEGER NOT NULL REFERENCES ask(id),
    item_id        TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    project_id     INTEGER NOT NULL,
    action         TEXT NOT NULL CHECK (action IN ('file','escalate','gate_hold')),
    mode           TEXT NOT NULL CHECK (mode IN ('shadow','on')),
    gate_index     INTEGER NOT NULL DEFAULT -1,
    arrival_run_id INTEGER NOT NULL DEFAULT 0,
    outcome        TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','ok','failed','skipped')),
    error          TEXT,
    acted_at_ms    INTEGER NOT NULL,
    UNIQUE (ask_id, action, mode, gate_index, arrival_run_id)
  );
  CREATE INDEX IF NOT EXISTS idx_caretaker_ask_action_project ON caretaker_ask_action(project_id, action, acted_at_ms);
`)

// HZ-379: items one parent filed for itself (server/src/spawn.js) — a Task's
// Assess asking for code today, a list of items from one idea later. One row
// per item to file: seq is its place in the request's list, and
// UNIQUE(parent_id, request_key, seq) is the idempotency key, so a retried
// step or a re-delivered completion files nothing twice. child_id is the
// child's record of its parent; a parent's children are its rows.
db.exec(`
  CREATE TABLE IF NOT EXISTS item_spawn (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id    TEXT NOT NULL REFERENCES work_item(id),
    request_key  TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    kind         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    target_repo  TEXT,
    target_issue INTEGER,
    child_id     TEXT REFERENCES work_item(id),
    status       TEXT NOT NULL DEFAULT 'filing' CHECK (status IN ('filing','filed','failed')),
    error        TEXT,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (parent_id, request_key, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_item_spawn_child ON item_spawn(child_id);
`)

// HZ-987: a Plan's members added or dropped after filing — hand-filed items
// linked under a Plan (a shell Plan such as HZ-707 included), and filed or
// linked items unlinked from it. Read as a union with item_spawn's `filed`
// rows (store.js spawnFields); a row here wins over the item_spawn row for
// the same pair. Additive: nothing is copied in, so the table starts empty and
// item_spawn, plan_draft and work_item are never rewritten. One live
// (`linked`) Plan per item.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_member (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id    TEXT NOT NULL REFERENCES work_item(id),
    item_id    TEXT NOT NULL REFERENCES work_item(id),
    state      TEXT NOT NULL CHECK (state IN ('linked','unlinked')),
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (plan_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_plan_member_item ON plan_member(item_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_member_one_live ON plan_member(item_id) WHERE state = 'linked';
`)

// HZ-360: a human Approve at Accept the code that arrived while a Horizon
// deploy drained (server/src/heldAccept.js). In the DB, not memory, because
// the restart that ends the deploy is exactly when it must merge. One row per
// item: a second click keeps the first. arrival_run_id and pr are what the
// Approve was for; the release drops the row instead of merging once either
// has moved on.
db.exec(`
  CREATE TABLE IF NOT EXISTS held_accept (
    item_id        TEXT    PRIMARY KEY REFERENCES work_item(id) ON DELETE CASCADE,
    step_index     INTEGER NOT NULL,
    arrival_run_id INTEGER NOT NULL,
    pr             INTEGER NOT NULL,
    actor          TEXT    NOT NULL,
    notes          TEXT    NOT NULL DEFAULT '',
    held_at        TEXT    NOT NULL DEFAULT (datetime('now'))
  );
`)

// HZ-246: project and repo rules saved in Admin, one row per version. key is
// the rules file stem (project slug, or owner__repo). Append-only: restore
// inserts a copy, and the triggers refuse UPDATE/DELETE. hmac signs each row
// with RULES_HMAC_SECRET (server/src/rulesStore.js), so a row written straight
// into SQLite is never served.
db.exec(`
  CREATE TABLE IF NOT EXISTS rule_version (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    scope         TEXT    NOT NULL CHECK (scope IN ('project','repo')),
    key           TEXT    NOT NULL,
    version       INTEGER NOT NULL,
    content       TEXT    NOT NULL,
    actor         TEXT    NOT NULL,
    restored_from INTEGER,
    created_at    TEXT    NOT NULL,
    hmac          TEXT    NOT NULL,
    UNIQUE (scope, key, version)
  );
  CREATE TRIGGER IF NOT EXISTS rule_version_no_update BEFORE UPDATE ON rule_version
    BEGIN SELECT RAISE(ABORT, 'rule_version is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS rule_version_no_delete BEFORE DELETE ON rule_version
    BEGIN SELECT RAISE(ABORT, 'rule_version is append-only'); END;
`)

// HO-844: Accept with exceptions at a Task's Review & close
// (server/src/gateExceptions.js). One row per open metric line, under the
// approving gate_decision row, written in its transaction. metric_line is the
// line's text as it read then, so a later metric edit cannot change the
// record. Append-only: the triggers refuse every UPDATE, and every DELETE
// except a purge's (accountPurge.applyDeletes lists the item ids it removes
// in purge_release for the length of its own transaction). Reopening or
// re-closing the item never touches these rows.
db.exec(`
  CREATE TABLE IF NOT EXISTS gate_exception (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id          TEXT    NOT NULL REFERENCES work_item(id),
    gate_decision_id INTEGER NOT NULL REFERENCES gate_decision(id),
    line_id          TEXT    NOT NULL,
    metric_line      TEXT    NOT NULL,
    reason           TEXT    NOT NULL CHECK (length(trim(reason)) > 0),
    decided_by       TEXT    NOT NULL,
    created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (gate_decision_id, line_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gate_exception_item ON gate_exception(item_id, gate_decision_id);
  CREATE TABLE IF NOT EXISTS purge_release (
    item_id TEXT PRIMARY KEY
  );
  CREATE TRIGGER IF NOT EXISTS gate_exception_no_update BEFORE UPDATE ON gate_exception
    BEGIN SELECT RAISE(ABORT, 'gate_exception is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS gate_exception_no_delete BEFORE DELETE ON gate_exception
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = OLD.item_id)
    BEGIN SELECT RAISE(ABORT, 'gate_exception is append-only'); END;
`)

// HO-851: every round of an item's design sub-step (server/src/designRounds.js)
// — a run, a skip the step 1 verdict decided, or a forced run ("Design it
// anyway"). brief is what the round was asked for: the send-back note, the
// override reason or the verdict line; what_changed is the round's own note.
// It lives apart from work_item, so clearing substep_cursor never touches it,
// and apart from step_run, so a skip is never an agent run. Append-only like
// gate_exception: a purge (purge_release) is the one delete it allows.
db.exec(`
  CREATE TABLE IF NOT EXISTS substep_round (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id         TEXT    NOT NULL REFERENCES work_item(id),
    substep_id      TEXT    NOT NULL,
    round           INTEGER NOT NULL,
    kind            TEXT    NOT NULL CHECK (kind IN ('run','skip','forced')),
    run_id          INTEGER REFERENCES step_run(id),
    brief           TEXT    NOT NULL,
    what_changed    TEXT,
    override_reason TEXT,
    created_by      TEXT    NOT NULL,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (item_id, substep_id, round)
  );
  -- HZ-969: Farm health's last design rounds, newest first.
  CREATE INDEX IF NOT EXISTS substep_round_created ON substep_round (created_at);
  CREATE TRIGGER IF NOT EXISTS substep_round_no_update BEFORE UPDATE ON substep_round
    BEGIN SELECT RAISE(ABORT, 'substep_round is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS substep_round_no_delete BEFORE DELETE ON substep_round
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = OLD.item_id)
    BEGIN SELECT RAISE(ABORT, 'substep_round is append-only'); END;
`)

// HO-845: the per-command checks of an owner's one-command patch
// (server/src/commandChecks.js) — one row per stage (contract audit, then
// preflight, then rehearsal) of the patched command, bound to its 0-based
// index and the sha256 of its text. A stage's row is written only once the
// stage before it passed for the same hash. `reason` is an id from
// domain/runPlanContract.json `commandCheckReasons`; `summary_json` holds
// names, access flags and reason ids only, never a value or file contents.
// `superseded` = 1 once a newer patch replaced the one the row checked, so
// no pass is ever reused by a later patch, even of the same text.
db.exec(`
  CREATE TABLE IF NOT EXISTS command_check (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id       TEXT    NOT NULL REFERENCES work_item(id),
    command_index INTEGER NOT NULL,
    command_hash  TEXT    NOT NULL,
    stage         TEXT    NOT NULL CHECK (stage IN ('audit','preflight','rehearsal')),
    status        TEXT    NOT NULL CHECK (status IN ('pending','pass','fail')),
    reason        TEXT,
    summary_json  TEXT,
    superseded    INTEGER NOT NULL DEFAULT 0,
    started_at    TEXT    NOT NULL DEFAULT (datetime('now')),
    ended_at      TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS command_check_live
    ON command_check (item_id, command_index, command_hash, stage) WHERE superseded = 0;
  CREATE INDEX IF NOT EXISTS command_check_pending ON command_check (status, started_at);
`)

// HZ-448: a Plan's item drafts (server/src/planDraft.js), one row per saved
// version of the whole document — the Draft items step's reply ('agent') or an
// owner's edit ('owner'). The highest version is the current draft; older ones
// are the history. UNIQUE(item_id, version) is also the lookup index.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_draft (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id     TEXT    NOT NULL REFERENCES work_item(id),
    version     INTEGER NOT NULL,
    doc_json    TEXT    NOT NULL,
    source      TEXT    NOT NULL CHECK (source IN ('agent','owner')),
    step_run_id INTEGER REFERENCES step_run(id),
    created_by  TEXT    NOT NULL,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (item_id, version)
  );
`)

// HZ-988: a Plan's revisions (server/src/planRevision.js), one row per change
// of direction: the outcome, changes list, metric and guardrails as recorded,
// and diff_json, the fields changed since the previous revision ({} for the
// first). Its own counter, apart from plan_draft's versions. Append-only, as
// rule_version: the triggers refuse UPDATE/DELETE — except, like
// gate_exception, an account purge's (purge_release) delete of the items it
// removes. UNIQUE(item_id, revision) is also the lookup index.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_revision (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id      TEXT    NOT NULL REFERENCES work_item(id),
    revision     INTEGER NOT NULL,
    outcome      TEXT    NOT NULL,
    changes_json TEXT    NOT NULL,
    metric       TEXT    NOT NULL,
    guardrails   TEXT    NOT NULL,
    diff_json    TEXT    NOT NULL,
    created_by   TEXT    NOT NULL,
    created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (item_id, revision)
  );
  CREATE TRIGGER IF NOT EXISTS plan_revision_no_update BEFORE UPDATE ON plan_revision
    BEGIN SELECT RAISE(ABORT, 'plan_revision is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS plan_revision_no_delete BEFORE DELETE ON plan_revision
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = OLD.item_id)
    BEGIN SELECT RAISE(ABORT, 'plan_revision is append-only'); END;
`)

// HZ-989: a Plan's change sets (server/src/planChangeSet.js) — one per
// revision, built when the revision is recorded: what it proposes for the
// Plan's items (content_json, with each touched item's baseline hash) and the
// content's own hash. Proposals only — nothing here edits an item. Additive:
// the table starts empty and no stored field anywhere is rewritten.
// Append-only, as plan_revision, with the same account-purge exemption.
// UNIQUE(item_id, revision) is also the lookup index.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_change_set (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id       TEXT    NOT NULL REFERENCES work_item(id),
    revision      INTEGER NOT NULL,
    draft_version INTEGER,
    content_json  TEXT    NOT NULL,
    content_hash  TEXT    NOT NULL,
    created_by    TEXT    NOT NULL,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (item_id, revision)
  );
  CREATE TRIGGER IF NOT EXISTS plan_change_set_no_update BEFORE UPDATE ON plan_change_set
    BEGIN SELECT RAISE(ABORT, 'plan_change_set is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS plan_change_set_no_delete BEFORE DELETE ON plan_change_set
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = OLD.item_id)
    BEGIN SELECT RAISE(ABORT, 'plan_change_set is append-only'); END;
`)

// HZ-991: a Plan's held drafts (server/src/planFiling.js) — drafts the newest
// Approve & file approval (approval_id, a gate_decision id) did not file now:
// not chosen, in another project's repo (project_id names it), outside the
// Plan's scope, or needing a held draft. The text is not copied: the draft is
// frozen once filing starts, so seq at draft_version is the full text. The
// newest row per (approval_id, seq) is the hold's state; a hand-off appends a
// `handed_off` row. A seq with a filed item_spawn row is filed, whatever this
// table says. project_id is soft (no FK), so purging that project never
// reaches another project's Plan. Append-only, with the account-purge
// exemption of plan_revision.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_hold (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id       TEXT    NOT NULL REFERENCES work_item(id),
    approval_id   INTEGER,
    seq           INTEGER NOT NULL CHECK (seq >= 1),
    draft_version INTEGER NOT NULL,
    repo          TEXT    NOT NULL,
    project_id    INTEGER,
    reason        TEXT    NOT NULL CHECK (reason IN ('not_chosen','other_project','out_of_scope','needs_held')),
    state         TEXT    NOT NULL CHECK (state IN ('held','handed_off')),
    created_by    TEXT    NOT NULL,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_plan_hold_plan ON plan_hold(plan_id, approval_id, seq, id);
  CREATE INDEX IF NOT EXISTS idx_plan_hold_project ON plan_hold(project_id, state) WHERE project_id IS NOT NULL;
  CREATE TRIGGER IF NOT EXISTS plan_hold_no_update BEFORE UPDATE ON plan_hold
    BEGIN SELECT RAISE(ABORT, 'plan_hold is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS plan_hold_no_delete BEFORE DELETE ON plan_hold
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = OLD.plan_id)
    BEGIN SELECT RAISE(ABORT, 'plan_hold is append-only'); END;
`)

// HZ-1061: the owner's conversation with a project's agent
// (server/src/projectAgent.js), per project and channel. A turn is one
// turn_id: its 'owner' row (the owner's text, written once farmd queued it)
// and at most one outcome row ('reply' or 'failed', text = the reply or the
// error). Only 'web' is written; 'whatsapp' is accepted for later. Nothing is
// ever deleted: reads return the newest projectAgent.HISTORY_LIMIT turns.
// change_set_id is a plain integer, no FK, so the table stays out of the
// work_item purge chain. Append-only: the triggers refuse every UPDATE, and
// every DELETE except an account purge's — accountPurge.applyDeletes lists
// each project it removes in purge_release as 'project:<id>' (the column is
// named item_id; no item id starts with 'project:').
db.exec(`
  CREATE TABLE IF NOT EXISTS project_agent_turn (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    INTEGER NOT NULL REFERENCES project(id),
    channel       TEXT    NOT NULL CHECK (channel IN ('web','whatsapp')),
    turn_id       TEXT    NOT NULL,
    kind          TEXT    NOT NULL CHECK (kind IN ('owner','reply','failed')),
    text          TEXT    NOT NULL,
    notes_json    TEXT    NOT NULL DEFAULT '[]',
    change_set_id INTEGER,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_project_agent_turn_owner
    ON project_agent_turn(project_id, channel, turn_id) WHERE kind = 'owner';
  CREATE UNIQUE INDEX IF NOT EXISTS uq_project_agent_turn_outcome
    ON project_agent_turn(project_id, channel, turn_id) WHERE kind <> 'owner';
  CREATE INDEX IF NOT EXISTS idx_project_agent_turn_thread
    ON project_agent_turn(project_id, channel, id);
  CREATE TRIGGER IF NOT EXISTS project_agent_turn_no_update BEFORE UPDATE ON project_agent_turn
    BEGIN SELECT RAISE(ABORT, 'project_agent_turn is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS project_agent_turn_no_delete BEFORE DELETE ON project_agent_turn
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = 'project:' || OLD.project_id)
    BEGIN SELECT RAISE(ABORT, 'project_agent_turn is append-only'); END;
`)

// HZ-1126: who set, replaced or removed which of a tenant project's secrets
// (tenantSecrets.js), and when. Never the value: the table has no column
// for one. actor_user_id has no FK, so one member's account purge never
// trips over a project another member keeps. Append-only like
// project_agent_turn: every DELETE but an account purge's is refused.
db.exec(`
  CREATE TABLE IF NOT EXISTS tenant_secret_event (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    INTEGER NOT NULL REFERENCES project(id),
    name          TEXT    NOT NULL,
    action        TEXT    NOT NULL CHECK (action IN ('set','replace','remove')),
    actor_user_id TEXT    NOT NULL,
    actor         TEXT    NOT NULL,
    at            TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tenant_secret_event_project
    ON tenant_secret_event(project_id, id);
  CREATE TRIGGER IF NOT EXISTS tenant_secret_event_no_update BEFORE UPDATE ON tenant_secret_event
    BEGIN SELECT RAISE(ABORT, 'tenant_secret_event is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS tenant_secret_event_no_delete BEFORE DELETE ON tenant_secret_event
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = 'project:' || OLD.project_id)
    BEGIN SELECT RAISE(ABORT, 'tenant_secret_event is append-only'); END;
`)

// HZ-1057: a 'failed' outcome's stable cause code (farm/project_agent_inbox.py
// CAUSES), so a reload still names the cause. Additive: rows stored before it
// have none and show their text.
if (!db.prepare('PRAGMA table_info(project_agent_turn)').all().some((column) => column.name === 'error_code')) {
  db.exec('ALTER TABLE project_agent_turn ADD COLUMN error_code TEXT')
}

// HZ-1060: each "New conversation" the owner started in a project's thread
// (server/src/projectAgent.js resetConversation). after_turn_row is the
// newest project_agent_turn id when it was started: the project's turns with
// a higher id are the new conversation, the only ones sent to the agent as
// its history, and the thread shows the marker after the turns at or below
// it. Append-only and purged with its project, as project_agent_turn.
db.exec(`
  CREATE TABLE IF NOT EXISTS project_agent_reset (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id     INTEGER NOT NULL REFERENCES project(id),
    channel        TEXT    NOT NULL CHECK (channel IN ('web','whatsapp')),
    after_turn_row INTEGER NOT NULL,
    created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_project_agent_reset_thread
    ON project_agent_reset(project_id, channel, id);
  CREATE TRIGGER IF NOT EXISTS project_agent_reset_no_update BEFORE UPDATE ON project_agent_reset
    BEGIN SELECT RAISE(ABORT, 'project_agent_reset is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS project_agent_reset_no_delete BEFORE DELETE ON project_agent_reset
    WHEN NOT EXISTS (SELECT 1 FROM purge_release WHERE item_id = 'project:' || OLD.project_id)
    BEGIN SELECT RAISE(ABORT, 'project_agent_reset is append-only'); END;
`)

// HZ-990: the owner's one-PIN approval of a change set
// (server/src/changeSetApproval.js) and the ledger of its apply
// (server/src/changeSetApply.js). An approval binds the gate PIN to one set's
// content hash and expires after CHANGE_SET_APPROVAL_TTL_MIN. "Once" is the
// two partial indexes: one open approval per set, and one consumed. An
// approval that expired unused is voided when the set is approved again.
// The ledger has one row per step (edit, send-back, follow-up), keyed by the
// set rather than the approval, so a step done under an expired approval is
// never redone under the next one. Additive: both tables start empty and no
// stored field anywhere is rewritten.
db.exec(`
  CREATE TABLE IF NOT EXISTS change_set_approval (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id        TEXT    NOT NULL REFERENCES work_item(id),
    set_hash       TEXT    NOT NULL,
    revision       INTEGER NOT NULL,
    user_id        TEXT    NOT NULL,
    approver       TEXT    NOT NULL,
    approved_at_ms INTEGER NOT NULL,
    expires_at_ms  INTEGER NOT NULL,
    consumed_at_ms INTEGER,
    voided_at_ms   INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS change_set_approval_open
    ON change_set_approval (plan_id, set_hash) WHERE consumed_at_ms IS NULL AND voided_at_ms IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS change_set_approval_consumed
    ON change_set_approval (plan_id, set_hash) WHERE consumed_at_ms IS NOT NULL;

  CREATE TABLE IF NOT EXISTS change_set_apply_step (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id     TEXT    NOT NULL REFERENCES work_item(id),
    set_hash    TEXT    NOT NULL,
    step_key    TEXT    NOT NULL,
    approval_id INTEGER NOT NULL REFERENCES change_set_approval(id),
    item_id     TEXT    NOT NULL REFERENCES work_item(id),
    action      TEXT    NOT NULL CHECK (action IN ('edit','send_back','follow_up')),
    status      TEXT    NOT NULL CHECK (status IN ('running','done','skipped','failed')),
    detail      TEXT,
    child_id    TEXT,
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (plan_id, set_hash, step_key)
  );
`)

// HZ-509: the owner's per-screen screenshot approvals at Accept the code
// (server/src/screenshots.js). `fingerprint` is built from the git blob shas
// the owner saw; an approval counts only while it still matches the latest
// publish, so a publish that changes a shot resets it with no write here.
// Holds no image data. The primary key is also the lookup index.
db.exec(`
  CREATE TABLE IF NOT EXISTS screenshot_approval (
    item_id     TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    screen      TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    actor       TEXT NOT NULL,
    approved_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, screen)
  );
`)

// HO-862: a project's web-page visuals switch (server/src/visualPages.js).
// Additive and defaulted OFF: every existing project keeps today's prompts and
// dispatch bodies until an owner turns it on in Admin (PIN-gated).
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'visual_pages_enabled')) {
  db.exec('ALTER TABLE project ADD COLUMN visual_pages_enabled INTEGER NOT NULL DEFAULT 0 CHECK (visual_pages_enabled IN (0, 1))')
}

// HZ-1051: a project's Agent control marker (server/src/agentControl.js).
// Defaulted OFF: no existing project lets a token make setup writes until its
// owner turns it on (session + PIN). Read fresh on every agent write.
if (!db.prepare('PRAGMA table_info(project)').all().some((column) => column.name === 'agent_control')) {
  db.exec('ALTER TABLE project ADD COLUMN agent_control INTEGER NOT NULL DEFAULT 0 CHECK (agent_control IN (0, 1))')
}

// HO-862: one row per stored round of an item's web page. The farm owns the
// files (FARM_HOME/state/pages/<item>) and the round numbers; this table lists
// only the rounds whose result reached the server, so a gap is harmless. The
// latest row's page is what GET /api/items/:id/page serves. Holds no page text.
db.exec(`
  CREATE TABLE IF NOT EXISTS item_page_round (
    item_id     TEXT    NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    round       INTEGER NOT NULL CHECK (round >= 1),
    step_run_id INTEGER NOT NULL REFERENCES step_run(id) ON DELETE CASCADE,
    sha256      TEXT    NOT NULL,
    bytes       INTEGER NOT NULL,
    desktop_png TEXT    NOT NULL,
    phone_png   TEXT    NOT NULL,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, round)
  );
  CREATE INDEX IF NOT EXISTS idx_item_page_round_run ON item_page_round(step_run_id);
`)

// HZ-938: which tool drew each design round and in which design system, so
// the owner can compare boxes; fallback_from is the tool the box chose when it
// could not run there and the round was drawn as a Horizon page instead.
// Additive: an older round keeps NULLs (the append-only trigger rules out a
// backfill, and none is needed — the card then names no tool).
// HZ-1033: design_skipped is the JSON array of skip codes (designCanvas.js
// SKIP_TEXT) a waterfall round passed over, in order; NULL for none.
for (const [name, ddl] of [
  ['design_tool', "design_tool TEXT CHECK (design_tool IN ('claude','studio','html'))"],
  ['design_system', 'design_system TEXT'],
  ['fallback_from', "fallback_from TEXT CHECK (fallback_from IN ('claude','studio'))"],
  ['design_skipped', 'design_skipped TEXT CHECK (design_skipped IS NULL OR json_valid(design_skipped))'],
]) {
  if (!db.prepare('PRAGMA table_info(substep_round)').all().some((column) => column.name === name)) {
    db.exec(`ALTER TABLE substep_round ADD COLUMN ${ddl}`)
  }
}

// HZ-938: one row per stored round of an item's design page — the Horizon
// page a design sub-step drew (farm/visual_page.py's design slot). A sibling
// of item_page_round rather than a slot column on it: the two pages number
// their rounds apart, so each keeps its own (item_id, round) key and cascade.
// The latest row's page is what GET /api/items/:id/design-page serves.
db.exec(`
  CREATE TABLE IF NOT EXISTS item_design_page_round (
    item_id     TEXT    NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    round       INTEGER NOT NULL CHECK (round >= 1),
    step_run_id INTEGER NOT NULL REFERENCES step_run(id) ON DELETE CASCADE,
    sha256      TEXT    NOT NULL,
    bytes       INTEGER NOT NULL,
    desktop_png TEXT    NOT NULL,
    phone_png   TEXT    NOT NULL,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, round)
  );
  CREATE INDEX IF NOT EXISTS idx_item_design_page_round_run ON item_design_page_round(step_run_id);
`)

const SEED_ITEMS = [
  { id: 'BF-145', title: 'Risk-limit breach dashboard', priority: 'Low', cursor: 1, issue: 412, desc: 'Give risk managers a live view of limit utilization across every desk.', metric: 'Limit breaches acknowledged in < 2 min (from 14 min).', guardrails: 'Read-only — no position mutation. No PII in telemetry.' },
  { id: 'BF-128', title: 'Real-time P&L attribution service', priority: 'High', cursor: 3, issue: 398, desc: 'Attribute intraday P&L to factors, trades and fees in real time.', metric: 'Attribution available < 5s after fill; 99.9% coverage.', guardrails: 'No client identifiers in logs. Must reconcile to EOD books.' },
  { id: 'BF-131', title: 'Margin-call alerting v2', priority: 'High', cursor: 5, issue: 401, desc: 'Replace batch margin alerts with streaming, tiered escalation.', metric: 'False-positive rate < 3%; median alert latency < 10s.', guardrails: 'Cannot auto-liquidate. Human in the loop for every call.' },
  { id: 'BF-119', title: 'Order-router latency fix', priority: 'Critical', cursor: 7, issue: 377, desc: 'Cut tail latency in the smart order router under burst load.', metric: 'p99 routing latency < 800µs at 5× peak volume.', guardrails: 'No change to fill-priority logic. Zero-downtime rollout.' },
  { id: 'BF-140', title: 'Backtesting data-lake migration', priority: 'Medium', cursor: 10, issue: 405, desc: 'Move backtest datasets onto the new lakehouse with full lineage.', metric: 'Backtest run cost −40%; lineage on every dataset.', guardrails: 'Dual-write during cutover. No silent schema drift.' },
  { id: 'BF-102', title: 'FIX gateway refactor', priority: 'High', cursor: 12, issue: 366, desc: 'Modularize the FIX gateway and isolate venue adapters.', metric: 'New-venue onboarding < 2 days (from 3 weeks).', guardrails: 'Wire-compatible. Conformance suite stays green.' },
  { id: 'BF-097', title: 'Compliance audit export', priority: 'Medium', cursor: 13, issue: 352, desc: 'One-click immutable export of the full audit trail for regulators.', metric: 'Export any quarter in < 60s; tamper-evident hashes.', guardrails: 'Immutable store only. Every access is logged.' },
  { id: 'BF-090', title: 'Trader-console dark mode', priority: 'Low', cursor: 15, issue: 331, desc: 'Ship an accessible dark theme for the trader console.', metric: 'WCAG AA on all surfaces; opt-in persistence.', guardrails: 'No layout regressions in light mode.' },
]

// One-time migration for the pipeline-v2 insertion of the PM "Summarize
// reviews & recommend" step at index 9: everything at/after the old index 9
// shifts by one.
const shifted = db.prepare("SELECT value FROM setting WHERE key = 'pipeline_v2_shift'").get()
if (!shifted) {
  db.transaction(() => {
    db.prepare('UPDATE work_item SET cursor = cursor + 1 WHERE cursor >= 9').run()
    db.prepare('UPDATE step_run SET step_index = step_index + 1 WHERE step_index >= 9').run()
    db.prepare('UPDATE gate_decision SET step_index = step_index + 1 WHERE step_index >= 9').run()
    db.prepare("INSERT INTO setting (key, value) VALUES ('pipeline_v2_shift', 'done')").run()
  })()
}

// One-time migration for the pipeline-v3 insertion of the automated "Review"
// step at index 12 (HZ-30): everything at/after the old index 12 shifts by
// one. Same shape as pipeline_v2_shift above, including the atomicity trick:
// the 'setting' INSERT is the LAST statement in the transaction, so a second
// boot racing this block fails on the primary-key collision and the whole
// transaction (including the UPDATEs) rolls back — that's what actually
// prevents a double-shift if two server instances start at once.
const shiftedReview = db.prepare("SELECT value FROM setting WHERE key = 'pipeline_v3_review_shift'").get()
if (!shiftedReview) {
  db.transaction(() => {
    db.prepare('UPDATE work_item SET cursor = cursor + 1 WHERE cursor >= 12').run()
    db.prepare('UPDATE step_run SET step_index = step_index + 1 WHERE step_index >= 12').run()
    db.prepare('UPDATE gate_decision SET step_index = step_index + 1 WHERE step_index >= 12').run()
    db.prepare("INSERT INTO setting (key, value) VALUES ('pipeline_v3_review_shift', 'done')").run()
  })()
}

// HO-837: the Preflight step (task.preflight) is inserted before Approve the
// run, so every position from it on moves up by one — work_item.cursor and
// notified_step, every step_index and gate_index column, the step-index
// keys of the provider-choice JSON and each stored sub-step's anchor. Same shape and atomicity trick as the
// shifts above: the setting INSERT is the last statement. On a fresh database
// it shifts nothing (there are no rows yet). notified_step moves with the
// cursor it recorded, so a parked item reads as already notified at its moved
// gate — the hazard baselineNotifiedStep (below) absorbs for the older shifts,
// fixed exactly here instead of re-marking every item now at a gate.
export const PREFLIGHT_SHIFT_SETTING = 'pipeline_v4_preflight_shift'

// The step-index-keyed JSON columns: {"<step index>": ...} objects that no
// column scan can find, so they are listed by hand. HZ-357 / HZ-370.
const INDEX_KEYED_JSON = [
  ['work_item', 'provider_choices_json'],
  ['project', 'provider_defaults_json'],
]

// Every key >= from moves by `delta`; anything that is not an object of
// numeric keys is left as it is.
export function shiftIndexKeys(json, from, delta) {
  if (typeof json !== 'string' || !json) return json
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return json
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json
  const out = {}
  for (const [key, value] of Object.entries(parsed)) {
    const index = /^\d+$/.test(key) ? Number(key) : null
    out[index !== null && index >= from ? String(index + delta) : key] = value
  }
  return JSON.stringify(out)
}

// work_item.substeps_json (HZ-538) is a JSON array of sub-step definitions,
// each naming its anchor step by position: an anchor >= from moves by `delta`.
export function shiftSubstepAnchors(json, from, delta) {
  if (typeof json !== 'string' || !json) return json
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return json
  }
  if (!Array.isArray(parsed)) return json
  let moved = false
  const out = parsed.map((sub) => {
    if (!sub || typeof sub !== 'object' || !Number.isInteger(sub.anchor) || sub.anchor < from) return sub
    moved = true
    return { ...sub, anchor: sub.anchor + delta }
  })
  return moved ? JSON.stringify(out) : json
}

// The (table, column) pairs holding a step position: every step_index and
// gate_index column, found at run time.
function indexColumns(database) {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
  const found = []
  for (const { name } of tables) {
    for (const column of database.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all()) {
      if (column.name === 'step_index' || column.name === 'gate_index') found.push([name, column.name])
    }
  }
  return found
}

// Moves every stored step position >= `from` up by one. Exported for its test
// and the rollback's (infra/host/DEPLOY.md runs the reverse by hand).
export function shiftStepPositions(database, from) {
  database.prepare('UPDATE work_item SET cursor = cursor + 1 WHERE cursor >= ?').run(from)
  database.prepare('UPDATE work_item SET notified_step = notified_step + 1 WHERE notified_step >= ?').run(from)
  for (const [table, column] of indexColumns(database)) {
    database.prepare(`UPDATE ${JSON.stringify(table)} SET ${column} = ${column} + 1 WHERE ${column} >= ?`).run(from)
  }
  for (const [table, column] of INDEX_KEYED_JSON) {
    const rows = database.prepare(`SELECT rowid AS rid, ${column} AS json FROM ${table} WHERE ${column} IS NOT NULL`).all()
    const write = database.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`)
    for (const row of rows) {
      const next = shiftIndexKeys(row.json, from, 1)
      if (next !== row.json) write.run(next, row.rid)
    }
  }
  const substeps = database.prepare('SELECT id, substeps_json AS json FROM work_item WHERE substeps_json IS NOT NULL').all()
  const writeSubsteps = database.prepare('UPDATE work_item SET substeps_json = ? WHERE id = ?')
  for (const row of substeps) {
    const next = shiftSubstepAnchors(row.json, from, 1)
    if (next !== row.json) writeSubsteps.run(next, row.id)
  }
}

export function runPreflightShift(database = db) {
  if (database.prepare('SELECT value FROM setting WHERE key = ?').get(PREFLIGHT_SHIFT_SETTING)) return false
  const from = PREFLIGHT_STEP_INDEX
  database.transaction(() => {
    shiftStepPositions(database, from)
    database.prepare('INSERT INTO setting (key, value) VALUES (?, ?)').run(PREFLIGHT_SHIFT_SETTING, 'done')
  })()
  return true
}

runPreflightShift(db)

// HZ-654: project membership, roles and per-user active project, and every
// work_item onto a project (membership.js). Once-only and one transaction;
// placed after every user and work_item column add, before the allowlist
// reconcile (which writes user.disabled_at) and the demo seed.
runMembershipMigration(db, { adminEmails: new Set([ADMIN_EMAIL.trim().toLowerCase(), ...ADMIN_EMAILS]) })

// Enforce the login allowlist immediately, every boot (HZ-36) — unlike the
// one-time-gated shifts above, this must re-run every time the process
// starts: ops can edit ALLOWED_LOGIN_EMAILS while the server is down and
// expect it applied the instant it comes back up, not just on the next
// Google login attempt.
reconcileGoogleUsers(db)

// Demo seed data — only when GitHub sync is not configured.
const count = db.prepare('SELECT COUNT(*) AS n FROM work_item').get().n
const syncConfigured = db.prepare('SELECT COUNT(*) AS n FROM project_repo').get().n > 0
if (count === 0 && !syncConfigured) {
  // HZ-654: demo items carry the `Unlinked items` project, never NULL.
  const insert = db.prepare(`
    INSERT INTO work_item (id, title, priority, desc, metric, guardrails, issue, cursor, project_id)
    VALUES (@id, @title, @priority, @desc, @metric, @guardrails, @issue, @cursor, @project_id)
  `)
  const seedAll = db.transaction((items) => {
    const project_id = ensureUnlinkedProject(db)
    items.forEach((it) => insert.run({ ...it, project_id }))
  })
  seedAll(SEED_ITEMS)
}

// HZ-141: re-baseline notified_step against the cursors as they stand right
// now — every item currently parked at a gate is treated as ALREADY notified,
// every item that is not is cleared.
//
// ANY FUTURE CURSOR-SHIFT MIGRATION MUST CALL THIS. The pipeline-v2 and -v3
// shifts above are the precedent: shifting `cursor` without re-baselining
// leaves notified_step pointing at a step index that has moved, so the sweep
// reads the shift as five fresh arrivals and messages a human five times. This
// is exported (and covered by gate-notifier-baseline.test.mjs) so the next
// shift author gets a function to call and a red test, not a comment to notice.
export function baselineNotifiedStep(database = db) {
  const gates = gateStepIndexes()
  const placeholders = gates.map(() => '?').join(',')
  return database.transaction(() => {
    database.prepare(`UPDATE work_item SET notified_step = cursor WHERE cursor IN (${placeholders})`).run(...gates)
    database.prepare(`UPDATE work_item SET notified_step = NULL WHERE cursor NOT IN (${placeholders})`).run(...gates)
  })
}

// HZ-467: an open item of the implement step's kind that sits past Accept the
// code (at Deploy or the final gate) has had its PR merged, so it gets
// merged_at. A missing or blank kind reads as the default kind, as
// itemKindOf does. No PR means nothing merged: such a row waits for its close.
// Exported so its test can run it on a legacy-shaped table.
export function backfillMergedAt(database = db) {
  return database
    .prepare(
      `UPDATE work_item SET merged_at = datetime('now')
        WHERE merged_at IS NULL AND COALESCE(NULLIF(kind, ''), ?) = ? AND pr IS NOT NULL AND abandoned_at IS NULL
          AND cursor > ? AND cursor < ?`,
    )
    .run(itemKindOf({}), IMPLEMENT_ITEM_KIND, ACCEPT_GATE_INDEX, endIndex(IMPLEMENT_ITEM_KIND)).changes
}

// HZ-710: one row per move (server/src/moveItem.js) — who moved the item,
// from which step to which, how and why. Steps are named by key; a closed
// item's position is 'closed'. Additive: no cursor is read or written here.
db.exec(`
  CREATE TABLE IF NOT EXISTS item_move (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
    who        TEXT NOT NULL,
    from_key   TEXT NOT NULL,
    to_key     TEXT NOT NULL,
    action     TEXT NOT NULL CHECK (action IN ('approve','return','retry','abandon','reopen','close','skip')),
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS item_move_item ON item_move (item_id, id);
`)

// HZ-1074: one row per main commit a repo's checks ran on (mainHealth.js),
// written `running` before the run starts, so a commit is never checked
// twice. Only `red` (a failing check) holds implement dispatch; `error` is a
// check that could not run, and `superseded` a head a newer one replaced
// before its run started. The newest finished row is the repo's state.
// main_hold_release is the owner's release of a red commit's hold, for one
// item or (item_id NULL) the whole repo; a later red commit holds again.
db.exec(`
  CREATE TABLE IF NOT EXISTS main_check (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    repo               TEXT NOT NULL,
    sha                TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('running','green','red','error','superseded')),
    reason             TEXT,
    detail             TEXT,
    failing_check      TEXT,
    failing_tests_json TEXT CHECK (failing_tests_json IS NULL OR json_valid(failing_tests_json)),
    started_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at        TEXT,
    UNIQUE (repo, sha)
  );
  CREATE INDEX IF NOT EXISTS main_check_repo_finished ON main_check (repo, finished_at);
  CREATE TABLE IF NOT EXISTS main_hold_release (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    repo        TEXT NOT NULL,
    sha         TEXT NOT NULL,
    item_id     TEXT REFERENCES work_item(id) ON DELETE CASCADE,
    released_by TEXT NOT NULL,
    released_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS main_hold_release_repo_sha ON main_hold_release (repo, sha);
`)

// HZ-920: `skip` — a human's Move to… → Close, straight to the kind's final
// gate (moveItem.js). An item_move table whose stored DDL lacks it is rebuilt
// once, by HZ-697's procedure: only the action CHECK changes, every row, the
// index and the AUTOINCREMENT high-water mark are kept, foreign keys are off
// for the rebuild, and a bad shape or a new foreign-key violation throws,
// rolls back and stops the boot.
{
  const LEGACY_ACTIONS = "'reopen','close'))"
  const ACTIONS = "'reopen','close','skip'))"
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'item_move'").get().sql
  if (!stored.includes("'skip'")) {
    if (stored.split(LEGACY_ACTIONS).length !== 2) throw new Error('db: expected one action CHECK on item_move')
    const head = /^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?item_move["`]?\s*\(/i
    if (!head.test(stored)) throw new Error('db: unexpected item_move DDL — will not rebuild it')
    const ddl = stored.replace(head, 'CREATE TABLE item_move_v2 (').replace(LEGACY_ACTIONS, ACTIONS)
    const indexes = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'item_move' AND sql IS NOT NULL")
      .all()
      .map((row) => row.sql)
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'item_move'").get()?.seq ?? null
    const violations = () => db.pragma('foreign_key_check').length
    const before = violations()
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(ddl)
        const columns = (table) => db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}')`).get().n
        if (columns('item_move_v2') !== columns('item_move')) throw new Error('db: item_move rebuild changed the column count')
        db.exec(`
          INSERT INTO item_move_v2 SELECT * FROM item_move;
          DROP TABLE item_move;
          ALTER TABLE item_move_v2 RENAME TO item_move;
        `)
        for (const sql of indexes) db.exec(sql)
        // AUTOINCREMENT's high-water mark, so a deleted top id is never reused.
        if (seq != null) db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'item_move'").run(seq)
        if (violations() > before) throw new Error('db: item_move rebuild left a foreign-key violation')
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  }
}

// HZ-710: the unused `rejected` flag goes. Boot runs it after
// store.recoverLegacyRejected() has requeued any row still flagged, so the
// order is requeue, then drop. A database without the column (fresh, or
// already migrated) is left alone, so a second boot is a no-op. Returns
// whether it dropped the column.
export function dropLegacyRejectedColumn(database = db) {
  if (!hasRejectedColumn(database)) return false
  database.exec('ALTER TABLE work_item DROP COLUMN rejected')
  return true
}

export function hasRejectedColumn(database = db) {
  return database.prepare('PRAGMA table_info(work_item)').all().some((col) => col.name === 'rejected')
}

// HZ-820: a soft ask never outlives its item. When the item closes or is
// abandoned, Horizon dismisses its open soft asks with one of these reasons
// (server/src/moveItem.js through asks.js dismissSoftAsksForParent). Defined
// here, the one module both the boot sweep below and asks.js can import, so
// the reasons that let File it re-file such an ask cannot drift apart.
export const PARENT_CLOSED_REASON = 'Parent item closed'
export const PARENT_ABANDONED_REASON = 'Parent item abandoned'
export const PARENT_REASONS = Object.freeze([PARENT_CLOSED_REASON, PARENT_ABANDONED_REASON])

// HZ-820: the open soft asks left on items that were already closed or
// abandoned before the hook existed, dismissed by Horizon with the matching
// reason — abandoned wins over closed. Only open soft asks are read, so a
// blocking ask, a split and an already filed or dismissed ask keep their
// status, and a second run changes nothing. Exported for its test.
export function sweepParentClosedSoftAsks(database = db) {
  const rows = database
    .prepare(
      `SELECT a.id AS ask_id, w.kind, w.cursor, w.abandoned_at FROM ask a JOIN work_item w ON w.id = a.item_id
        WHERE a.kind = 'soft' AND a.status = 'open' ORDER BY a.id`,
    )
    .all()
  const dismiss = database.prepare(
    `UPDATE ask SET status = 'dismissed', dismiss_reason = ?, resolved_by = 'Horizon', resolved_at = datetime('now'),
            updated_at = datetime('now')
      WHERE id = ? AND kind = 'soft' AND status = 'open'`,
  )
  const counts = { closed: 0, abandoned: 0 }
  database.transaction(() => {
    for (const row of rows) {
      if (row.abandoned_at != null) counts.abandoned += dismiss.run(PARENT_ABANDONED_REASON, row.ask_id).changes
      else if (row.cursor >= endIndex(itemKindOf(row))) counts.closed += dismiss.run(PARENT_CLOSED_REASON, row.ask_id).changes
    }
  })()
  return counts
}

// One-time on first boot after HZ-141 ships, and placed LAST on purpose: it
// reads final cursors, so it must run after both cursor-shift migrations AND
// after the demo seed (whose SEED_ITEMS park items on all five gates — without
// this, a fresh dev box with WA_NOTIFY_ENABLED=1 fires five demo notifications
// on the first sweep). Same double-boot guard as the shifts above: the setting
// INSERT is the last statement, so a racing second boot rolls the whole
// transaction back on the primary-key collision.
if (!db.prepare("SELECT value FROM setting WHERE key = 'gate_notice_baseline'").get()) {
  db.transaction(() => {
    baselineNotifiedStep(db)()
    db.prepare("INSERT INTO setting (key, value) VALUES ('gate_notice_baseline', 'done')").run()
  })()
}

// HZ-820: one-time, after the cursor-shift migrations (it reads final
// cursors). Same double-boot guard: the setting INSERT is the last statement.
if (!db.prepare("SELECT value FROM setting WHERE key = 'soft_ask_parent_sweep'").get()) {
  db.transaction(() => {
    sweepParentClosedSoftAsks(db)
    db.prepare("INSERT INTO setting (key, value) VALUES ('soft_ask_parent_sweep', 'done')").run()
  })()
}
