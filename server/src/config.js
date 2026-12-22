// Server configuration (all optional — defaults give the offline demo mode).
//
//   HORIZON_REPO           "owner/name" — enables GitHub issue sync
//   GITHUB_TOKEN           token for private repos / higher rate limits
//   GITHUB_WEBHOOK_SECRET  enables POST /api/webhooks/github (HMAC-verified)
//                          — also the secret set on the repo webhooks Horizon creates (HZ-244)
//   POLL_INTERVAL_MS       poll fallback cadence (default 60s; ETag-conditional,
//                          so unchanged polls don't count against rate limits)
//   HORIZON_DB             path to the SQLite file (default server/data/horizon.db)
//   PORT                   HTTP port (default 3001)
//   GOOGLE_CLIENT_ID       OAuth client id (console.cloud.google.com, project fintekkers-422317)
//   GOOGLE_CLIENT_SECRET   OAuth client secret
//   GOOGLE_REDIRECT_URI    OAuth callback URL (default derived from HORIZON_UI_URL)
//   ADMIN_EMAIL/PASSWORD   hardcoded login credential (dev fallback: admin@example.com/admin)
//   ADMIN_EMAILS           comma-separated extra admins (HZ-563): with ADMIN_EMAIL, who may open Farm health
//   ALLOWED_LOGIN_EMAILS   comma-separated Google-login allowlist (deny-by-default: empty/
//                          unset means NO Google logins succeed; the password path is unaffected)
//   WA_APPROVAL_SECRET     credential for POST .../approve-via-whatsapp — held ONLY by the
//                          WhatsApp concierge, never by step/PM agents. No dev fallback:
//                          unset means every WhatsApp approval is refused (503).
//   WA_APPROVER_JIDS       comma-separated WhatsApp approver allowlist (deny-by-default:
//                          empty/unset means NO sender can approve a gate)
//   WA_NOTIFY_ENABLED      "1" turns on the gate-arrival WhatsApp notifier (HZ-141).
//                          Unset/anything else means the sweep never runs at all.
//   WA_BRIDGE_URL          whatsapp-mcp bridge base URL (default http://localhost:8080) —
//                          same env name farm/config.py reads
//   WA_NOTIFY_SWEEP_MS     backstop cadence for the gate-arrival sweep (default 60s, floor 10s)
//   WA_NOTIFY_MAX_ATTEMPTS give-up count per queued notification (default 8)
//   WA_POLL_ENABLED        "0" stops attaching the ✅/↩️ approval poll to gate
//                          notifications (HZ-142). Otherwise on whenever
//                          WA_NOTIFY_ENABLED is — rollback tier 1, no deploy.
//   SESSION_SECRET         unused placeholder — session tokens are random, not signed
//   HORIZON_TEST_HOOKS     "1" registers e2e-only routes (see app.js) — never set in production
//   SCREENSHOT_LOGIN_KEY   screenshot capture's login key (HZ-511, testEnvLogin.js). Honoured
//                          only with HORIZON_TEST_HOOKS=1; never logged
//   FIX_PASS_ENABLED       "0" turns off HZ-182's fix-only implement + delta review after a rejection
//   FIX_PASS_TURN_DIVISOR  fix-pass budget = implement budget / this (default 3)
//   FIX_PASS_MAX_LINES     fix diffs larger than this get a full review (default 200)
//   AUTO_RESOLVE_ON_MAIN   "0" stops HZ-235's auto Resolve-conflicts when main moves
//                          (the auto_resolve_on_main setting row, if set, wins — settings.js)
//   AUTO_RESOLVE_DEBOUNCE_MS       how long merges into main coalesce into one scan (default 30s)
//   AUTO_RESOLVE_MERGEABLE_WAIT_MS how long a scan waits for GitHub to compute a PR's
//                                  mergeability before re-checking it next poll (default 60s)
//   MAIN_CHECK_ENABLED     "0" stops HZ-1074's check of each new main commit, and lifts every
//                          "main is red" hold at once (mainChecks.js)
//   MAIN_CHECK_TIMEOUT_MS  the main check's budget from its slot grant (default: PREMERGE_CHECK_TIMEOUT_MS)
//   DEPLOY_BLOCK_MAX_TTL_S  cap on a self-deploy's block on new pre-merge/resolve runs (default 2h)
//   CARETAKER_HOURLY_LIMIT  most automatic gate actions per project per rolling hour (HZ-271;
//                           default 10, whole numbers >= 1 only)
//   HORIZON_DRY_RUN_TIMEOUT_MS  per-check bound on a deploy-target Dry run (HZ-258; default 5s)
//   HORIZON_REVIEW_DEFAULT_PROVIDER  the ask review provider for a project with no
//                          ask_review_provider (HZ-1025; default muse). "off" turns ask review off
//   CHANGE_SET_APPROVAL_TTL_MIN  how long a change set's one-PIN approval stays open for its
//                          apply (HZ-990; default 15 minutes, whole numbers >= 1 only)
//   STRIPE_SECRET_KEY      Stripe live secret key (HZ-633), from /etc/horizon/stripe.env. Never
//                          logged or returned. Unset ⇒ both /api/billing routes answer 503
//   STRIPE_PUBLISHABLE_KEY Stripe publishable key, handed to shoreward.ai's sign-up page.
//                          Unset ⇒ POST /api/billing/checkout-session answers 503
//   STRIPE_PRICE_ID        the $200/month Horizon Platform price. Unset ⇒ both routes answer 503
//   STRIPE_WEBHOOK_SECRET  Stripe webhook signing secret (HZ-634). Never logged or returned.
//                          Unset ⇒ POST /api/billing/stripe-webhook answers 503
//   GMAIL_USER / GMAIL_APP_PASSWORD  the contact form's Gmail account, used for the owner's
//                          "new active customer" email (HZ-634). Unset ⇒ no email is sent
//   OWNER_NOTIFY_EMAIL     recipient of that email (default GMAIL_USER)
//   ACCOUNT_PURGE          "on" arms the daily purge of cancelled customers' data (HZ-641).
//                          Unset/anything else means it never runs
//   HORIZON_TENANT_TOKEN_ROOT  where a tenant's own token file is written (HZ-697; default
//                          /etc/horizon/tenant-tokens). Tests only: the stored file: ref
//                          always names the default path
//   HORIZON_TENANT_SECRETS_ROOT  where a tenant project's own secrets are written, one
//                          0600 file per name under <project id>/ (HZ-1126; default
//                          /etc/horizon/tenant-secrets). Tests only
//   HORIZON_SL_REPO_URL_TEMPLATE   an sl repo's web link (HO-879), with {repo} for the repo
//                          name. Unset ⇒ an sl repo shows as plain text, never a guessed link
//   HORIZON_SL_ISSUE_URL_TEMPLATE  an sl item's web link, with {repo} and {n} (the item's
//                          number). Unset, or no {n} ⇒ an sl item shows no link
//   HORIZON_DEFAULT_PROVIDER  the provider every new step defaults to (HZ-1023), e.g. muse.
//                          Read once at boot. Set the same value in /etc/horizon/farm.env:
//                          Farm health warns when farmd and the server disagree. Unset ⇒ claude

import { ITEM_KINDS, agentStepIndexes, isServerStep } from '../../domain/js/lifecycle.js'
import { DEFAULT_PROVIDER_ENV, REASON_UNKNOWN_VALUE, resolveDefaultProvider } from '../../domain/js/providers.js'

export const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || null

// HO-879: the sl backend's link templates (links.js fills them in).
// Host values only — no sl or internal address is committed anywhere.
export const SL_REPO_URL_TEMPLATE = process.env.HORIZON_SL_REPO_URL_TEMPLATE || null
export const SL_ISSUE_URL_TEMPLATE = process.env.HORIZON_SL_ISSUE_URL_TEMPLATE || null

// Where the Horizon UI lives — used for deep links in GitHub comments/PRs.
export const UI_URL = (process.env.HORIZON_UI_URL || 'http://localhost:5173').replace(/\/+$/, '')

// HZ-244: where GitHub delivers repo webhooks — derived from HORIZON_UI_URL the
// same way GOOGLE_REDIRECT_URI is, not a new env var. In prod this is
// https://shoreward.ai/horizon/api/webhooks/github (infra/host/DEPLOY.md).
export const WEBHOOK_URL = `${UI_URL}/api/webhooks/github`

// Agent farm (farm/ Python daemon). FARM_URL unset -> mock agents run in-process.
export const FARM_URL = process.env.FARM_URL || null
export const FARM_SHARED_SECRET = process.env.FARM_SHARED_SECRET || 'dev-secret'
// HZ-1023: the default provider the server's env asks for, read once at boot,
// as { provider, reason, requested }. Muse's on/off is a farmd feature the
// server cannot see at boot, so it is not consulted here; Farm health
// resolves again with farmd's reading. An unknown value logs one line that
// names the variable, never its value.
export const DEFAULT_PROVIDER_RESOLUTION = Object.freeze(resolveDefaultProvider(process.env))
if (DEFAULT_PROVIDER_RESOLUTION.reason === REASON_UNKNOWN_VALUE) {
  console.warn(`[config] ${DEFAULT_PROVIDER_ENV} is not a known provider — running ${DEFAULT_PROVIDER_RESOLUTION.provider}`)
}
// Which step indexes the farm handles. Default: every agent step (HZ-117:
// derived from domain/js/lifecycle.js's STEPS, never a hand-maintained literal),
// including Deploy — HZ-22 wires the DevOps role in for deep post-deploy
// verification. The release publish itself (needs the GitHub token the farm
// doesn't have) still happens here in Node, in dispatchToFarm(), before the
// step is handed to the farm for verification. FARM_STEP_INDEXES remains a
// deliberate operational override on top of that default. HZ-383: the task
// kind's agent steps too — its runner-less rows are never dispatched at all,
// so only the ones on a real lane ever reach this check. HZ-446: every kind's,
// except a server step — Horizon runs that itself and never sends it out.
export const FARM_STEP_INDEXES = new Set(
  (
    process.env.FARM_STEP_INDEXES ||
    ITEM_KINDS.flatMap((kind) => agentStepIndexes(undefined, kind))
      .filter((index) => !isServerStep(index))
      .join(',')
  )
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n)),
)
// Execution budget: starts when the farm confirms an agent actually launched
// (POST .../started), not at dispatch — see FARM_QUEUE_TIMEOUT_MS below for
// the queue-wait half of that split (HZ-57).
export const FARM_STEP_TIMEOUT_MS = Number(process.env.FARM_STEP_TIMEOUT_MS || 20 * 60 * 1000)
// HZ-275: how long the Deploy step waits for its own release to go live (the
// target's last-good-tag naming it) before the smoke check. Sent to the farm
// with the step, and added to the Deploy step's execution budget. Anything
// not a positive number means the default, as the farm reads it too.
const deployWaitEnvMs = Number(process.env.HORIZON_DEPLOY_WAIT_MS)
export const DEPLOY_WAIT_MS = deployWaitEnvMs > 0 ? deployWaitEnvMs : 20 * 60 * 1000
// HZ-333: how long a target's deploy queue collects items after the first
// joins before it publishes one release of main for all of them. 0 = no
// window; anything not a number >= 0 means the default.
const deployBatchEnvS = process.env.HORIZON_DEPLOY_BATCH_S?.trim() ? Number(process.env.HORIZON_DEPLOY_BATCH_S) : NaN
export const DEPLOY_BATCH_S = deployBatchEnvS >= 0 ? deployBatchEnvS : 900
// HZ-783: how long a window an open item waits on stays open for merges
// already at Accept the code or in premerge, from when the dependent is first
// seen. 0 = close at once (HZ-469); anything not a number >= 0 means the
// default.
const deployWaitedOnCapEnvS = process.env.HORIZON_DEPLOY_WAITED_ON_CAP_S?.trim() ? Number(process.env.HORIZON_DEPLOY_WAITED_ON_CAP_S) : NaN
export const DEPLOY_WAITED_ON_CAP_S = deployWaitedOnCapEnvS >= 0 ? deployWaitedOnCapEnvS : 600
// HZ-408: a release held for a running Execute job waits at most until the
// job's budget runs out plus this grace. Anything not a number >= 0 means the
// default.
const deployHoldGraceEnvS = process.env.HORIZON_DEPLOY_HOLD_GRACE_S?.trim() ? Number(process.env.HORIZON_DEPLOY_HOLD_GRACE_S) : NaN
export const DEPLOY_HOLD_GRACE_MS = (deployHoldGraceEnvS >= 0 ? deployHoldGraceEnvS : 300) * 1000
// HZ-275 (metric 5): a release deploy that finds another deploy holding
// the lock waits up to 30 min for it, not the scripts' own 5-min default, so
// two releases published close together both deploy, in order. Set in this
// process's env because spawnEnv (deploy.js) passes HORIZON_* to every deploy
// script, and the scripts already read HORIZON_DEPLOY_LOCK_TIMEOUT_S. An
// explicit value in server.env still wins.
// DIVERGES from the gate-5 ruling, which put the 30-min default in
// infra/host/deploy-*.sh: HZ-258's deploy-dry-run.test.mjs requires infra/host/
// to match main and metric 4 forbids editing it. So manual or rollback runs of
// the scripts still default to 5 min. Pending an operator ruling.
export const DEPLOY_LOCK_TIMEOUT_S = process.env.HORIZON_DEPLOY_LOCK_TIMEOUT_S || '1800'
process.env.HORIZON_DEPLOY_LOCK_TIMEOUT_S = DEPLOY_LOCK_TIMEOUT_S
// Queue-wait budget: armed the moment a step is handed to the farm. HZ-1079:
// it bounds the time since the queue last moved — dispatch, or the last agent
// start in the step's farm lane, whichever is later — not since dispatch. A
// step still queued in a moving queue is re-armed, never failed; one in a
// queue genuinely stuck (farm down or unpolled, task file lost, queue
// wedged) is failed as "never picked up" in a bounded window instead of
// silently burning its full execution budget before ever running.
export const FARM_QUEUE_TIMEOUT_MS = Number(process.env.FARM_QUEUE_TIMEOUT_MS || 10 * 60 * 1000)
// HO-838: Execute's dispatch re-check (farmd POST /preflight) waits at most
// this long; a slower answer refuses dispatch as prereq_drift. farmd caps its
// own probe run at 25 s inside it. Settable only so a test can time out fast.
export const FARM_PREFLIGHT_TIMEOUT_MS = Number(process.env.FARM_PREFLIGHT_TIMEOUT_MS || 30 * 1000)
// HZ-458: the farm pauses a run's step clock while its repo checks run (POST
// .../checks). This backstop bounds one paused window, so a farm that dies
// mid-check still fails the run. Derived from the four configurable check
// commands (install, test, lint, e2e), each bounded by the farm's
// FARM_CHECK_TIMEOUT_S (600 s default), plus 30 min for check-slot queue wait,
// which no per-command limit covers. An explicit FARM_CHECKS_PAUSE_MAX_MS wins.
const checkTimeoutEnvS = Number(process.env.FARM_CHECK_TIMEOUT_S)
const checkTimeoutMs = (checkTimeoutEnvS > 0 ? checkTimeoutEnvS : 600) * 1000
const checksPauseEnvMs = Number(process.env.FARM_CHECKS_PAUSE_MAX_MS)
export const FARM_CHECKS_PAUSE_MAX_MS = checksPauseEnvMs > 0 ? checksPauseEnvMs : 4 * checkTimeoutMs + 30 * 60 * 1000
export const FARM_START_TIMEOUT_MS = Number(process.env.FARM_START_TIMEOUT_MS || 5 * 60 * 1000)
// HZ-100: how often the durable reconciliation sweep re-checks `step_run`
// rows left `active` with no local watchdog timer (see orchestrator.js's
// reconcileActiveRuns). Must stay ABOVE FARM_QUEUE_TIMEOUT_MS so an armed
// server timer always wins the race against the sweep for a step that is
// genuinely still just queued — the clamp below enforces that regardless of
// how RECONCILE_SWEEP_MS itself is configured.
export const RECONCILE_SWEEP_MS = Math.max(
  Number(process.env.RECONCILE_SWEEP_MS) || 15 * 60 * 1000,
  FARM_QUEUE_TIMEOUT_MS + 60_000,
)
// HZ-92: bounds the one farm call that runs synchronously and genuinely long
// (a real git merge, then the target repo's own test suite) — sized like the
// implement step's own execution budget, since conflict resolution runs the
// same repo checks. A hung farmd (or a test/lint command that never returns)
// must not hang the Accept-gate request forever.
export const FARM_CONFLICT_RESOLVE_TIMEOUT_MS = Number(process.env.FARM_CONFLICT_RESOLVE_TIMEOUT_MS || 50 * 60 * 1000)
// HZ-194: how long a pause lets a running implement attempt checkpoint its
// work before farmd kills it anyway. The single knob: it is sent with every
// pause, so farmd needs no copy of its own. Anything but a positive number
// falls back to 30.
const pauseCheckpointTimeoutS = Number(process.env.HZ_PAUSE_CHECKPOINT_TIMEOUT_S)
export const PAUSE_CHECKPOINT_TIMEOUT_S = pauseCheckpointTimeoutS > 0 ? pauseCheckpointTimeoutS : 30
// HZ-183: bounds the pre-merge check at Accept the code — a test-merge of the
// PR into the current base and the repo's own checks (server/src/premerge.js).
// A run that has not finished by then blocks the merge, fail-closed.
// HZ-585: counted from when the run holds a capacity slot, not from the click.
export const PREMERGE_CHECK_TIMEOUT_MS = Number(process.env.PREMERGE_CHECK_TIMEOUT_MS || 20 * 60 * 1000)
// HZ-585: bounds the pre-merge run before its checks start — the git work and
// the wait for a capacity slot (farm/check_slots.py). 60 min: with 2 slots and
// ~15 min suites, four Accepts plus two step checks is about three waves.
// Keep it at or under farm/check_slots.py MARKER_MAX_AGE_S (60 min), or a
// long waiter drops out of Farm health and of other runs' "n ahead".
export const PREMERGE_QUEUE_TIMEOUT_MS = Number(process.env.PREMERGE_QUEUE_TIMEOUT_MS || 60 * 60 * 1000)
// HZ-257: Accept skips the pre-merge run when the farm's own checks already
// passed on exactly the PR head and that head already contains the base tip
// (app.js tryPreMergeSkip). A passing record older than this many hours is
// not used. Anything but a finite positive number — missing, 0, negative,
// unparseable — falls back to 24; it never means "no limit". check_pass rows
// are pruned at max(7 days, this limit), so the limit is never cut short.
export function parseSkipMaxAgeHours(raw) {
  const hours = Number(raw)
  return raw != null && raw !== '' && Number.isFinite(hours) && hours > 0 ? hours : 24
}
export const PREMERGE_SKIP_MAX_AGE_MS = parseSkipMaxAgeHours(process.env.PREMERGE_SKIP_MAX_AGE_HOURS) * 60 * 60 * 1000
// Rollback lever: "off" makes every Accept run pre-merge as before HZ-257.
export const PREMERGE_SKIP_ENABLED = process.env.PREMERGE_SKIP !== 'off'
// HZ-216: a gate action's lease (db.js gate_action) is the run's own timeout
// above — PREMERGE_CHECK_TIMEOUT_MS or FARM_CONFLICT_RESOLVE_TIMEOUT_MS — plus
// this margin, which covers the GitHub reads and merge call around the checks.
// Not a second timeout: nothing is stopped by it, it only bounds how long a
// run nobody finished (a restart, a crash) keeps the gate disabled.
export const GATE_ACTION_MARGIN_MS = Number(process.env.GATE_ACTION_MARGIN_MS || 5 * 60 * 1000)
// HZ-250: the longest a self-deploy's block on new pre-merge and resolve runs
// can last (deployDrain.js), whatever TTL the deploy script asks for — so a
// deploy script that died mid-drain can never hold the block for good.
export const DEPLOY_BLOCK_MAX_TTL_S = Number(process.env.DEPLOY_BLOCK_MAX_TTL_S || 2 * 60 * 60)
// HZ-258: how long each of a deploy-target Dry run's five checks may take
// before it fails (deployDryRun.js). The checks run side by side, so a whole
// Dry run answers within about this long.
export const DRY_RUN_TIMEOUT_MS = Number(process.env.HORIZON_DRY_RUN_TIMEOUT_MS || 5000)
// How often the orchestrator sweeps expired gate-action leases.
export const GATE_ACTION_SWEEP_MS = Number(process.env.GATE_ACTION_SWEEP_MS || 60 * 1000)
// HZ-182: after an automated review rejection, the next implement run is a
// fix-only pass and the review after it sees only the fix's delta. "0" turns
// it off: every cycle is a full implement plus a full review, as before.
export const FIX_PASS_ENABLED = process.env.FIX_PASS_ENABLED !== '0'
// The fix pass gets the implement step's turn and time budget divided by
// this. Whole numbers >= 1 only; anything else falls back to 3.
const fixPassDivisor = Math.floor(Number(process.env.FIX_PASS_TURN_DIVISOR))
export const FIX_PASS_TURN_DIVISOR = fixPassDivisor >= 1 ? fixPassDivisor : 3
// A fix diff over this many changed lines (added + removed) gets a full
// review instead of a delta review.
const fixPassMaxLines = Math.floor(Number(process.env.FIX_PASS_MAX_LINES))
export const FIX_PASS_MAX_LINES = fixPassMaxLines >= 1 ? fixPassMaxLines : 200
// Hard cap on automated review cycles (HZ-30), enforced by the orchestrator
// and read by the Autopilot caretaker (HZ-271), which only stops on it.
// Deliberately NOT read from the environment: nothing may raise it.
export const REVIEW_CYCLE_CAP = 3
// HZ-770: how many times Impact review may send a Task's plan back to Run
// plan for a circular proof. At the cap the item goes on to Approve the run
// and a human decides. Not read from the environment, like the cap above.
export const IMPACT_SENDBACK_CAP = 2
// HZ-271: the most automatic gate actions the caretaker takes per project in
// any rolling hour, counted from persisted caretaker_action rows. Whole
// numbers >= 1 only; anything else falls back to 10.
export function parseCaretakerHourlyLimit(raw) {
  const n = Number(raw)
  return raw != null && raw !== '' && Number.isInteger(n) && n >= 1 ? n : 10
}
export const CARETAKER_HOURLY_LIMIT = parseCaretakerHourlyLimit(process.env.CARETAKER_HOURLY_LIMIT)
// HZ-990 (changeSetApproval.js): a change set's PIN approval expires this many
// minutes after the PIN was entered unless the set has been applied. Anything
// but a whole number >= 1 falls back to the default.
const changeSetTtlEnv = Number(process.env.CHANGE_SET_APPROVAL_TTL_MIN)
export const CHANGE_SET_APPROVAL_TTL_MIN = Number.isInteger(changeSetTtlEnv) && changeSetTtlEnv >= 1 ? changeSetTtlEnv : 15
// HZ-1025 (askReview.js): the ask review provider for a project whose
// ask_review_provider is NULL. Unset or blank falls back to Muse, as before;
// "off" turns ask review off. Read once at start. askReview.js trims and
// lower-cases it, and checks it is a declared provider.
export function parseReviewDefault(raw) {
  return typeof raw === 'string' && raw.trim() ? raw : 'muse'
}
export const REVIEW_DEFAULT_PROVIDER = parseReviewDefault(process.env.HORIZON_REVIEW_DEFAULT_PROVIDER)
export const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 60_000)
// HZ-235 (autoResolve.js): merges into main within this window share one
// scan, and its event text names every one of them.
export const AUTO_RESOLVE_DEBOUNCE_MS = Number(process.env.AUTO_RESOLVE_DEBOUNCE_MS || 30_000)
// GitHub computes `mergeable` lazily after main moves (null meanwhile). The
// scan retries with backoff up to this long, then leaves the item to be
// re-checked on the next poll tick.
export const AUTO_RESOLVE_MERGEABLE_WAIT_MS = Number(process.env.AUTO_RESOLVE_MERGEABLE_WAIT_MS || 60_000)
// HZ-1074 (mainHealth.js): each new main commit's checks run once, and a red
// result holds new implement dispatches on that repo. "0" is the rollback.
export const MAIN_CHECK_ENABLED = process.env.MAIN_CHECK_ENABLED !== '0'
export const MAIN_CHECK_TIMEOUT_MS = Number(process.env.MAIN_CHECK_TIMEOUT_MS || PREMERGE_CHECK_TIMEOUT_MS)
export const PORT = Number(process.env.PORT || 3001)

// ---- auth (HZ-21) ----
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || null
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || null
export const GOOGLE_REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI || `${UI_URL}/api/auth/google/callback`
// Dev-mode fallback credential — always overridden in production via env vars.
export const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com'
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin'
// HZ-633: the Stripe keys, from /etc/horizon/stripe.env on the host (tests set
// fakes). Read on every call rather than at import, so a test can unset one key
// per case. The only place in server/src that reads STRIPE_* — enforced by
// account-status-writers.test.mjs.
export function stripeConfig() {
  return {
    secretKey: process.env.STRIPE_SECRET_KEY || null,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    priceId: process.env.STRIPE_PRICE_ID || null,
    // HZ-634: the webhook signing secret. Only ever handed to createHmac.
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || null,
  }
}
// HZ-641: ACCOUNT_PURGE=on arms the daily purge of cancelled customers' data
// (accountPurge.js). Anything else, or unset, leaves it off: the owner turns it
// on once the nightly database backup (HZ-650) runs. Read per call.
export function accountPurgeEnabled() {
  return process.env.ACCOUNT_PURGE === 'on'
}
// HZ-1084: the daily full run of every suite on main (fullSuiteRun.js). On
// unless FULL_SUITE_RUN=off. FULL_SUITE_WINDOW_UTC is its off-peak window as
// "HH-HH" in UTC, start inclusive, end exclusive (default 02-05); an end
// before the start wraps past midnight. A malformed value is the default.
// Read per call.
export const FULL_SUITE_WINDOW_DEFAULT = Object.freeze({ startHour: 2, endHour: 5 })
export function fullSuiteRunEnabled() {
  return process.env.FULL_SUITE_RUN !== 'off'
}
export function fullSuiteWindow() {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(String(process.env.FULL_SUITE_WINDOW_UTC ?? '').trim())
  if (!match) return FULL_SUITE_WINDOW_DEFAULT
  const [startHour, endHour] = [Number(match[1]), Number(match[2])]
  if (startHour > 23 || endHour > 24 || startHour === endHour) return FULL_SUITE_WINDOW_DEFAULT
  return { startHour, endHour }
}
// HZ-634: the owner's "new active customer" email goes out through the same
// Gmail account as shoreward's contact form (GMAIL_USER / GMAIL_APP_PASSWORD,
// as in /etc/horizon/contact.env). OWNER_NOTIFY_EMAIL is the recipient; unset,
// the mail goes to GMAIL_USER. Read per call, like stripeConfig().
export function ownerMailConfig() {
  const user = process.env.GMAIL_USER || null
  return {
    user,
    pass: process.env.GMAIL_APP_PASSWORD || null,
    to: process.env.OWNER_NOTIFY_EMAIL || user,
  }
}
// HZ-563: admins besides ADMIN_EMAIL, e.g. the owner's Google login. Only
// the Farm health route checks this; lowercase, like the allowlist below.
export const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)
// HZ-563: how often the Farm health collector reads the box, services and farmd.
export const FARM_HEALTH_POLL_MS = Math.max(Number(process.env.FARM_HEALTH_POLL_MS) || 5000, 1000)
export const SESSION_COOKIE_NAME = 'horizon_session'
export const SESSION_TTL_DAYS = 30

// Google-login allowlist (HZ-36): a published OAuth consent screen lets ANY
// Google account complete the flow, so this is the only thing standing
// between "authenticated with Google" and "actually allowed into Horizon".
// Deny-by-default — empty/unset means the Set is empty, so no email ever
// matches and no Google login can succeed. The password login path (above)
// is a completely separate check and is never affected by this.
export const ALLOWED_LOGIN_EMAILS = new Set(
  (process.env.ALLOWED_LOGIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

// ---- WhatsApp gate approval (HZ-140) ----
// Until HZ-140, POST .../approve-via-whatsapp was guarded by
// FARM_SHARED_SECRET — which farm/tmux_mgr.py forwarded into every agent
// session — so any agent with Bash could approve its own gate. These two are
// the replacement: a credential that never enters a step/PM agent session,
// and a server-held allowlist so the caller-supplied sender is proved here
// rather than trusted.
//
// Deliberately NO 'dev-secret' fallback (unlike FARM_SHARED_SECRET above):
// an unset value must fail approvals closed, never silently accept them.
export const WA_APPROVAL_SECRET = process.env.WA_APPROVAL_SECRET || null

// HZ-246: signs every PIN-approved rules version (server/src/rulesStore.js).
// Server-only — never in farm.env. No fallback: unset fails saves closed
// (503) and serves only the rules files, never a DB row.
export const RULES_HMAC_SECRET = process.env.RULES_HMAC_SECRET || null
// Raw entries, in whatever form an operator wrote them (a bare number, or a
// jid with a device suffix). waApprovers.js is what interprets them, in the two
// directions they are needed: normalizeJid for "is this sender an approver",
// canonicalJid for "what address does a notification go to".
//
// The FIRST entry is "the owner" (HZ-271 operator ruling): the Autopilot
// caretaker's help pings go to that one jid only, never to the whole list.
export const WA_APPROVER_JIDS = (process.env.WA_APPROVER_JIDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// ---- gate-arrival notification (HZ-141) ----
// Who gets notified is NOT configured here: it is WA_APPROVER_JIDS above, read
// through waApprovers.js's approverJids(). One source of truth for who approves
// a gate and who is told a gate is waiting — a second list would let the two
// drift into "notified someone who cannot approve".
//
// OFF by default, and deliberately not defaulted on by the presence of an
// approver list: this path messages a real human, so turning it on must be an
// explicit ops act (/etc/horizon/server.env), never a side effect of
// configuring HZ-140's approval path. e2e pins it to '0' — see
// e2e/playwright.config.js's demo-mode env block.
export const WA_NOTIFY_ENABLED = process.env.WA_NOTIFY_ENABLED === '1'
// Same env name farm/config.py:59 reads, so one host setting serves both
// processes. Node strips trailing slashes where Python's rstrip("/") happens
// inside BridgeTransport instead — same effective URL either way.
export const WA_BRIDGE_URL = (process.env.WA_BRIDGE_URL || 'http://localhost:8080').replace(/\/+$/, '')
// Backstop only: the sweep also runs on every store.onChange, so this is what
// catches a notification whose enqueue-time send failed, not the arrival itself.
export const WA_NOTIFY_SWEEP_MS = Math.max(Number(process.env.WA_NOTIFY_SWEEP_MS) || 60_000, 10_000)
// Caps a wedged bridge at ~2h of exponential backoff per row rather than
// retrying a dead endpoint forever.
export const WA_NOTIFY_MAX_ATTEMPTS = Math.max(Number(process.env.WA_NOTIFY_MAX_ATTEMPTS) || 8, 1)

// ---- gate-approval poll (HZ-142) ----
// Whether each gate notification also carries a native two-option WhatsApp
// poll (✅ Approve / ↩️ Send back).
//
// ON by default WHEN THE NOTIFIER IS ON, off otherwise. A poll is attached to
// a gate notification, so "notify nobody" has to mean "poll nobody" — and the
// coupling is also what keeps every pre-HZ-142 test that drives sweepGates()
// with WA_NOTIFY_ENABLED unset seeing exactly the rows it saw before.
//
// WA_POLL_ENABLED=0 is rollback tier 1: polls stop being attached with no
// deploy, text notices and the concierge's free-text approval carry on
// untouched. POST /api/wa/poll-vote stays registered either way, so a poll
// already on someone's phone still decides its gate after the flag goes off.
export const WA_POLL_ENABLED = WA_NOTIFY_ENABLED && process.env.WA_POLL_ENABLED !== '0'
// Same give-up rule as the text outbox, deliberately sharing the setting: a
// wedged bridge wedges both paths, and two knobs would only ever be set to the
// same value.
export const WA_POLL_MAX_ATTEMPTS = WA_NOTIFY_MAX_ATTEMPTS

// e2e only (HZ-54): the e2e suite runs with no real farm daemon (FARM_URL
// unset — see e2e/playwright.config.js), so it has no way to make the board
// actually observe a "queued" run through the real polling path. This flag
// gates registration of a tiny test-only route (app.js) that lets a spec set
// the orchestrator's run-state cache directly, mirroring exactly what
// pollRunStates() would have cached from a real farm reply. Unset (the
// default) means the route is never even registered.
export const TEST_HOOKS_ENABLED = process.env.HORIZON_TEST_HOOKS === '1'

// HZ-511: the value the farm's screenshot runner sends from the repo's
// test_env_file as X-Horizon-Test-Env-SCREENSHOT-LOGIN-KEY. Read raw here; the
// one TEST_HOOKS_ENABLED guard lives in testEnvUser() (testEnvLogin.js).
export const SCREENSHOT_LOGIN_KEY = process.env.SCREENSHOT_LOGIN_KEY || ''

// HZ-697: the directory a tenant repo connect writes `<project id>` into,
// mode 0600. The stored `file:` ref always names /etc/horizon/tenant-tokens;
// only tests point this elsewhere, so no test touches /etc/horizon.
export const TENANT_TOKEN_ROOT = process.env.HORIZON_TENANT_TOKEN_ROOT || '/etc/horizon/tenant-tokens'

// HZ-1126: the directory tenant secrets live under (tenantSecrets.js). The
// farm reads the same default (farm/credentials.py TENANT_SECRETS_DIR); only
// tests point this elsewhere, so no test touches /etc/horizon.
export const TENANT_SECRETS_ROOT = process.env.HORIZON_TENANT_SECRETS_ROOT || '/etc/horizon/tenant-secrets'
