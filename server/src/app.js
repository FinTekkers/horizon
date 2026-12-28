// Route/wiring layer, separated from the listen/boot entry (server.js) so
// tests can build the app and drive it with fastify.inject().

import Fastify from 'fastify'
import fastifyCookie from '@fastify/cookie'
// The package's own unwrapped plugin body, not its fastify-plugin wrapper — see
// where it is called in buildApp() for why it is invoked directly (HZ-178).
import { fastifySwagger } from '@fastify/swagger'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import * as store from './store.js'
import { dismissAsk, fileAsk, releaseAsk } from './asks.js'
import { linkSpawned, spawnItems } from './spawn.js'
import * as deploy from './deploy.js'
import * as orchestrator from './orchestrator.js'
import { ROUTE_MOVE_ACTIONS, moveKeyOf, planMove } from './moveItem.js'
import { registerRetiredMoveRoutes, sendRetired } from './retiredRoutes.js'
import * as premerge from './premerge.js'
import * as autoResolve from './autoResolve.js'
import * as mainHealth from './mainHealth.js'
import { mainRedOf } from './mainChecks.js'
import * as webhooks from './webhooks.js'
import * as deployDrain from './deployDrain.js'
import * as heldAccept from './heldAccept.js'
import * as deployDryRun from './deployDryRun.js'
import * as farmHealth from './farmHealth.js'
import * as projectValidate from './projectValidate.js'
import { createTarget, deleteTarget, findTargetByKey, listTargets, targetFromBody, updateTarget } from './deployTargets.js'
import {
  WEBHOOK_SECRET,
  FARM_SHARED_SECRET,
  FARM_URL,
  UI_URL,
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  TEST_HOOKS_ENABLED,
  PREMERGE_CHECK_TIMEOUT_MS,
  PREMERGE_QUEUE_TIMEOUT_MS,
  PREMERGE_SKIP_ENABLED,
  PREMERGE_SKIP_MAX_AGE_MS,
  stripeConfig,
} from './config.js'
import { Marked, Renderer } from 'marked'
import { db } from './db.js'
import { getActiveProjectId, getRepoUrl, setSetting, getToken } from './settings.js'
import * as auth from './auth.js'
import * as access from './access.js'
import * as agentControl from './agentControl.js'
import { RUN_USER_RE, TOKEN_REF_RE } from './projectIsolation.js'
import * as tenantSecrets from './tenantSecrets.js'
import * as tenantTokens from './tenantTokens.js'
import { checkTenantToken } from './tokenCheck.js'
import * as billing from './billing.js'
import * as stripeWebhook from './stripeWebhook.js'
import * as ownerMail from './ownerMail.js'
import { mintHumanProof } from './humanProof.js'
import { testEnvUser } from './testEnvLogin.js'
import { diffSnapshot, makeBaseline } from './streamDelta.js'
import { memberProject, viewSnapshot } from './boardView.js'
import { googleAuth } from './googleAuth.js'
import { approvalSecretConfigured, approvalSecretOk, isAllowedApprover, isOwner, normalizeJid } from './waApprovers.js'
import * as waPollVotes from './waPollVotes.js'
import {
  APPROVE_FILE_GATE_INDEX,
  STEPS,
  endIndex,
  isAbandoned,
  isClosed,
  isItemKind,
  itemKindOf,
  resolveStepRef,
  stepKeyAt,
} from '../../domain/js/lifecycle.js'
import { REASON } from '../../domain/js/reasons.js'
import { SUBSTEP_ID_PATTERN, currentSubstep, decodeMoveKey, stepLabel, substepsOf } from '../../domain/js/substeps.js'
import { fieldByName, intakeFields } from '../../domain/js/fields.js'
import { PRIORITIES, DEFAULT_PRIORITY } from '../../domain/js/priorities.js'
import { choiceValues } from '../../domain/js/providers.js'
import { PERSONAS } from './personas.js'
import { BACKENDS, DEFAULT_BACKEND } from './backends/names.js'
import { repoLinks } from './links.js'
import { hasGithubIssue, hasTrackerRef, isTaskBackedItem, trackerRefText } from './trackerRefs.js'
import { backendOf, compareFiles, forItem, forKind, forRepo, githubTestHooks, refreshPrReviews, screenshotPublisherFor } from './backends/index.js'
import * as definitions from './definitions.js'
import * as visualPages from './visualPages.js'
import * as projectDefinitions from './projectDefinitions.js'
import * as rulesStore from './rulesStore.js'
import * as knowledgeDocs from './knowledgeDocs.js'
import * as runLogView from './runLogView.js'
import * as runTimeView from './runTimeView.js'
import * as split from './split.js'
import { narrowingStatus } from './narrowing.js'
import { IMPORTED_ITEM_ERROR, isImportedItem } from './importedItem.js'
import { applyUiChange } from './uiWork.js'
import { importProject } from './importProject.js'
import * as planDraft from './planDraft.js'
import * as planRevision from './planRevision.js'
import * as planChangeSet from './planChangeSet.js'
import * as changeSetApproval from './changeSetApproval.js'
import * as projectAgent from './projectAgent.js'
import * as agentReads from './agentReads.js'
import { applyChangeSet, checkSet, previewChangeSet } from './changeSetApply.js'
import * as screenshots from './screenshots.js'
import { fileHeld, filedMap, holdPlan, outsideScope } from './planFiling.js'
import { planProgress } from './planProgress.js'
import { PLAN_DRAFT_SCHEMA } from '../../domain/js/planDraft.js'
import { buildLinkContext, codeRefUrl, parseCodeRef, splitItemIds } from '../../domain/js/codeRefs.js'
import * as checkFlakes from './checkFlakes.js'
import * as testResults from './testResults.js'
import { OPEN_LINES_MAX } from './verifyOutcome.js'
import { REASON_MAX_CHARS, checkAccept as checkExceptionAccept, exceptionKind } from './gateExceptions.js'
import { SKIP_REASON_MAX_CHARS as DESIGN_SKIP_REASON_MAX_CHARS } from './designSpec.js'
import {
  PRODUCTIVITY_QUERY_SCHEMA,
  PRODUCTIVITY_RESPONSE_SCHEMA,
  PRODUCTIVITY_VERIFY_QUERY_SCHEMA,
  PRODUCTIVITY_VERIFY_RESPONSE_SCHEMA,
  productivityReport,
  verifyVerdictReport,
} from './productivity.js'
import { ITEM_STATS_RESPONSE_SCHEMA, itemStats } from './itemStats.js'
import { ATTEMPTS_RESPONSE_SCHEMA, attemptTimeline } from './attemptTimeline.js'
import { queueItemStats } from './statsComment.js'
// HZ-921: the stats post's Tracker port, handed in so statsComment.js stays
// off the backend registry.
const trackerOf = (item) => forItem(item).tracker
import { statsVisible } from '../../domain/js/itemStats.js'
import { RULE_MAX_CHARS, NEEDS_MAX_CHARS } from './ruleBlock.js'
import {
  AGENT_SETUP_SECURITY,
  API_SECURITY,
  ERROR_OBJECT,
  HUMAN_GATE_SECURITY,
  OK_OBJECT,
  SESSION_SECURITY,
  isInternal,
  noContent,
  swaggerOptions,
  textResponse,
} from './openapi.js'
import { readFileSync } from 'node:fs'

// These routes render plain HTML server-side (no React, no bundler) and
// interpolate values we don't fully control — item ids and step labels come
// from GitHub issues, and `output`/`artifact` are raw agent/tmux text. They
// sit behind the same session-cookie gate as every other /api/* route (HZ-21)
// but every interpolated value below still goes through esc() (or is already
// trusted HTML, like renderLinkedMarkdown() output) — otherwise a crafted issue title
// or agent output could run as script in a logged-in visitor's browser.
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// For an attribute value: esc() plus the double quote that delimits it.
function escAttr(s) {
  return esc(s).replace(/"/g, '&quot;')
}

// HZ-546: an item's Horizon page — the same shape as each page's back link.
// The UI builds its own (itemHref in ui/src/components/DependencyBadge.jsx).
function itemPageUrl(id) {
  return `${UI_URL}/${id.toLowerCase()}`
}

// HZ-540: the artifact routes' optional ?substep=<id>.
const SUBSTEP_QUERY = { type: 'object', properties: { substep: { type: 'string', pattern: SUBSTEP_ID_PATTERN } } }

// HZ-540: the sub-step a ?substep= names — one of the item's snapshot at this
// step — null without one (the global step's own runs), false for an id the
// item has no sub-step at this step for.
function artifactSubstep(id, stepIndex, substepId) {
  if (substepId == null) return null
  const item = store.getItem(id)
  return substepsOf(item).find((s) => s.id === substepId && s.anchor === stepIndex) ?? false
}

// HZ-546: the link context (domain/js/codeRefs.js) for one step run of an item.
function pageLinkContext(id, run) {
  return buildLinkContext({ ...store.linkInputs(id), sourceShas: store.parseSourceShas(run.source_shas), itemHref: itemPageUrl })
}

// The href of a code span that is exactly one known item id, or null.
function soleItemIdHref(text, ctx) {
  const pieces = splitItemIds(text.trim(), ctx)
  return pieces.length === 1 && pieces[0].id ? pieces[0].href : null
}

// HZ-546: an artifact's markdown as HTML, with each well-formed code reference
// linked to GitHub at the run's recorded commit and each known item id linked
// to its page. A per-call Marked instance, so no other marked caller changes.
// Anything that does not resolve falls back to marked's own renderer (return
// false, or Renderer.prototype), so its escaping is marked's exactly. Inside a
// link's label nothing is linked again.
function renderLinkedMarkdown(md, ctx, routePath = null) {
  let inLink = 0
  // Raw inline HTML still passes through as before; marked's lexer marks the
  // tokens that follow a raw <a …> until its </a>.
  let inRawLink = false
  const renderer = {
    link(token) {
      inLink += 1
      try {
        const href = routePath ? apiHrefFor(routePath, token.href) : token.href
        return Renderer.prototype.link.call(this, href === token.href ? token : { ...token, href })
      } finally {
        inLink -= 1
      }
    },
    html(token) {
      if (!token.block) inRawLink = !!token.inLink
      return false
    },
    codespan(token) {
      if (inLink || inRawLink) return false
      const href = codeRefUrl(parseCodeRef(token.text), ctx) ?? soleItemIdHref(token.text, ctx)
      if (!href) return false
      return `<a href="${escAttr(href)}" target="_blank" rel="noopener noreferrer">${Renderer.prototype.codespan.call(this, token)}</a>`
    },
    text(token) {
      // A list item's text token carries child tokens; marked renders those
      // through this renderer again, so only flat text is split here.
      if (inLink || inRawLink || token.tokens || token.escaped) return false
      const pieces = splitItemIds(token.text, ctx)
      if (!pieces.some((piece) => piece.id)) return false
      return pieces
        .map((piece) =>
          piece.id
            ? `<a href="${escAttr(piece.href)}">${esc(piece.id)}</a>`
            : Renderer.prototype.text.call(this, { type: 'text', raw: piece.text, text: piece.text }),
        )
        .join('')
    },
  }
  return new Marked({ renderer }).parse(md)
}

// Shared look for the small standalone pages below (artifact viewer, step
// output, live log tail), authored as plain CSS in pages.css and served at
// /api/agent-pages.css rather than duplicated inline per page.
const PAGES_CSS = readFileSync(new URL('./pages.css', import.meta.url), 'utf8')

// Each page below links the stylesheet with a relative href, not an absolute
// one: this app is reverse-proxied under a subpath in production (see
// infra/host/nginx-site.conf) that it has no env var for, so an absolute
// "/api/agent-pages.css" would 404 there. A relative href resolves correctly
// in both places because the browser computes it against its own address
// bar. `routePath` is the exact string passed to `fastify.get` for that page,
// so the "../" count always matches the route's real nesting depth.
function cssHrefFor(routePath) {
  const depth = routePath.replace(/^\/api\//, '').split('/').length - 1
  return `${'../'.repeat(depth)}agent-pages.css`
}

// The same rule for any /api/… link on such a page: an agent's artifact line
// (e.g. the design page's `/api/items/<id>/design-page`) or the page's own
// attempt links, written relative so they resolve under the production
// subpath instead of 404ing at the host root. Anything else is unchanged.
function apiHrefFor(routePath, href) {
  if (typeof href !== 'string' || !href.startsWith('/api/')) return href
  const depth = routePath.replace(/^\/api\//, '').split('/').length - 1
  return `${'../'.repeat(depth)}${href.slice('/api/'.length)}`
}

// HZ-803: " · started … · finished …" for a page's meta line, '' with neither.
function runTimesSuffix(run) {
  const times = runTimeView.runTimesHtml(run)
  return times ? ` · ${times}` : ''
}

// Full-page artifact viewer shell shared by the latest-attempt route and the
// specific-attempt route below (HZ-46) — same markup either way, only the
// route (for the stylesheet's relative "../" depth) and which `run` row is
// rendered differ. Also renders the "attempt X of Y" nav line, replacing the
// old bare "· attempt N" text so the page prints one attempt indicator, not
// two. The feedback label per attempt is a best-effort heuristic: `target` on
// the `feedback` row only records an agent name, not a step_index, so two
// steps run by the same agent (e.g. both "Eng") could in rare cases show a
// revision as driven by feedback meant for the other step. No schema change
// to fix this — see the HZ-46 options doc's Option B trade-offs.
// HZ-540: `substep` ({ id, label } from the item's snapshot) renders one of
// the step's sub-steps instead: its label, and its own attempts.
function renderArtifactPage(id, stepIndex, run, routePath, substep = null) {
  const step = STEPS[stepIndex]
  const title = `${esc(id)} · ${esc(substep?.label || step?.label || `step ${stepIndex}`)}`
  const attempts = store.listStepAttempts(id, stepIndex, substep?.id ?? null)
  const current = attempts.find((a) => a.attempt === run.attempt)
  // The feedback shown next to "attempt X of Y" is what drove *this* attempt
  // — the thing a reviewer opening this page wants to check was addressed.
  // Other attempts get a link (to compare against) labelled with whatever
  // drove *that* revision instead, so the "X of Y" line never repeats its
  // own attempt number a second time.
  const currentFeedback = current?.feedback ? ` — “${esc(current.feedback)}”` : ''
  const otherLinks = attempts
    .filter((a) => a.attempt !== run.attempt)
    .map((a) => {
      const url = apiHrefFor(routePath, `/api/items/${encodeURIComponent(id)}/artifacts/${stepIndex}/${a.attempt}${substep ? `?substep=${encodeURIComponent(substep.id)}` : ''}`)
      const feedbackLabel = a.feedback ? ` — “${esc(a.feedback)}”` : ''
      return `<a href="${url}">attempt ${a.attempt}</a>${feedbackLabel}`
    })
  const nav = `<div class="attempts">attempt ${run.attempt} of ${attempts.length}${currentFeedback}${otherLinks.length ? ' · other versions: ' + otherLinks.join(' · ') : ''}</div>`
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="${cssHrefFor(routePath)}"></head><body><div class="page">
<div class="meta"><a href="${UI_URL}/${esc(id.toLowerCase())}">← ${esc(id)} in Horizon</a> · ${title}${runTimesSuffix(run)}</div>
${nav}
<article>${renderLinkedMarkdown(run.artifact, pageLinkContext(id, run), routePath)}</article>
</div>
<script>${runTimeView.clientScript()}</script>
</body></html>`
}

// ---- SSE ----

// HZ-318: tabs on the v2 feed (/api/stream?v=2). Each got a full slim snapshot
// on connect and now receives `delta` events; see flushStream().
// HZ-656: keyed by the tab's response, each holding { userId, owner,
// memberProjects } and, for a non-owner, the baseline of its own view. Owner
// tabs all share streamBaseline, as before.
const sseClients = new Map()

function ownerTabCount() {
  let count = 0
  for (const tab of sseClients.values()) if (tab.owner) count += 1
  return count
}

// How many v2 tabs are connected — a test seam, so stream tests can wait for
// a closed connection to be noticed.
export function streamClientCount() {
  return sseClients.size
}

// `scope` picks the items: 'active' is the active project's, 'enabled' every
// enabled project's. The browser's SSE feed and GET /api/items use 'enabled'
// (HZ-208); so does the WhatsApp concierge's farm snapshot (HZ-209).
// `estimates` adds the board's top-level durationEstimates (HZ-229) — once per
// snapshot, never per item. The concierge's /api/farm/snapshot leaves it off.
// `checks` adds each repo's check commands (HZ-245) for Admin; the concierge
// leaves those off too — it has no use for them.
// `stepOutputs: false` (HZ-318) is the slim board: the v2 stream and
// GET /api/items?v=2. The concierge keeps the field — it quotes step outputs.
//
// HZ-360: `deployBlock` is the self-deploy's block ({blocked, startedAt,
// latestEnd}, or null), and each item's `acceptWaiting` is the Accept that is
// waiting on it ({source: 'human', actor, heldAt} | {source: 'autopilot'} |
// null) — heldAccept.js, read once per snapshot.
//
// HZ-547: `plans` adds the top-level planProgress (planProgress.js) — each
// Plan's or Task's filed items, summed over this snapshot's items. The
// concierge leaves it off.
//
// HZ-656: `viewer` is access.viewerFor(request): null (the owner, and every
// internal caller) is the board above, unchanged; { projectIds } is a member's
// view of it (boardView.js). Either way the board itself is built one way.
// HZ-661: `userId` is whose user.active_project_id a member's view shows; the
// owner's board ignores it.
export function snapshot({ scope = 'active', estimates = true, checks = true, stepOutputs = true, plans = true, viewer = null, userId = null } = {}) {
  const { board, parents } = buildBoard({ scope, estimates, checks, stepOutputs, plans })
  return viewer ? memberView(board, viewer, parents, userId) : board
}

// The owner's board, plus the spawn parents its planProgress was summed from,
// so a member's view re-sums over its own items without a second read.
function buildBoard({ scope = 'active', estimates = true, checks = true, stepOutputs = true, plans = true }) {
  const acceptWaiting = heldAccept.acceptWaitingLookup()
  const items = store.listItems({ scope, stepOutputs }).map((item) => ({ ...item, acceptWaiting: acceptWaiting(item) }))
  const parents = plans ? store.spawnParents() : null
  const board = {
    repoUrl: getRepoUrl(),
    projects: store.listProjects({ checks }),
    activeProjectId: getActiveProjectId(),
    farm: orchestrator.getFarmState(),
    sync: forKind('github').tracker.getSyncState(),
    deployBlock: deployDrain.deployBlock(),
    items,
    ...(estimates ? { durationEstimates: store.durationEstimates() } : {}),
    ...(plans ? { planProgress: planProgress(items, parents) } : {}),
  }
  return { board, parents }
}

// HZ-661: read here, not put on the viewer — the viewer shape is shared with
// the item filters and the route guard, and only the board needs it.
function memberView(board, viewer, parents, userId) {
  const activeProjectId = typeof userId === 'string' ? store.getUserActiveProject(userId) : null
  return viewSnapshot(board, viewer, { itemVisible: store.viewerItemFilter(viewer), parents, activeProjectId })
}

// Human gates are human-only: every account gets its own auto-generated gate
// PIN, a cryptographic blocker kept separate from login so an AI agent (which
// can read this database) still can't self-approve its own gate. By the time
// this runs the auth hook below has already confirmed request.user.
//
// HZ-179: only a browser session can pass a gate. A personal API token plus
// a valid PIN is still refused — checked as "not a session" rather than "is a
// token" so any future credential type is locked out of gates by default.
//
// HZ-384: returns a human proof (humanProof.js), not just `true` — still
// truthy for every `if (!humanAuthorized(...))` caller. The approve route hands
// it on, and store.approveGate refuses a humanOnly gate without it.
//
// HZ-704: a correct PIN marks the session PIN-verified for 12 hours (auth.js),
// and a verified session then passes without the PIN. A wrong PIN locks the
// session, so it never rides on an earlier verify. Every request must also be
// same-origin (sameOrigin below): a cross-site one gets 403 even with the PIN.
function humanAuthorized(request, reply) {
  return pinAuthorized(request, reply, { allowVerifiedSession: true })
}

// HZ-990: a change set's approval needs the PIN itself, every time — a
// verified 12h session alone gets 401 set_pin_required. A correct PIN here
// never marks the session verified, so the 12h session for other gates is
// exactly as it was; a wrong one locks the session, as humanAuthorized does.
function setPinAuthorized(request, reply) {
  return pinAuthorized(request, reply, { allowVerifiedSession: false })
}

// The one core of both PIN guards, so neither can drift from the session and
// same-origin rules.
//
// HZ-1051: a personal API token gets 403 human_session_required — it is
// authenticated, just with the wrong kind of credential (as requireSession
// says). Any other non-session caller keeps 401.
function pinAuthorized(request, reply, { allowVerifiedSession }) {
  if (request.auth?.via === 'token') {
    reply.code(403).send({ error: 'human_session_required' })
    return false
  }
  if (request.auth?.via !== 'session') {
    reply.code(401).send({ error: 'human_gate_key_required' })
    return false
  }
  const origin = sameOrigin(request)
  if (origin === 'refused') {
    reply.code(403).send({ error: 'cross_site_refused' })
    return false
  }
  const token = request.auth.token
  const pin = request.headers['x-human-key']
  if (pin) {
    if (auth.verifyGatePin(request.user.id, pin)) {
      if (allowVerifiedSession) auth.markSessionPinVerified(token)
      return mintHumanProof({ userId: request.user.id })
    }
    auth.lockSession(token)
  } else if (!allowVerifiedSession) {
    reply.code(401).send({ error: 'set_pin_required' })
    return false
  } else if (origin === 'ok' && auth.isSessionPinVerified(token)) {
    return mintHumanProof({ userId: request.user.id })
  }
  reply.code(401).send({ error: 'human_gate_key_required' })
  return false
}

// HZ-990: a browser session on a same-origin request, with no PIN: the apply
// of a change set, whose proof is the live approval the PIN made.
function sameOriginSession(request, reply) {
  if (request.auth?.via === 'token') {
    reply.code(403).send({ error: 'human_session_required' })
    return false
  }
  if (request.auth?.via !== 'session') {
    reply.code(401).send({ error: 'session_required' })
    return false
  }
  if (sameOrigin(request) !== 'ok') {
    reply.code(403).send({ error: 'cross_site_refused' })
    return false
  }
  return true
}

// HZ-704: the one owner of the same-origin rule for PIN-protected routes.
// 'refused' when the browser says the request came from another site: an
// Origin that is neither UI_URL's nor this request's own Host (nginx passes
// both through, and shoreward.ai is also served as www.shoreward.ai), or
// Sec-Fetch-Site cross-site / same-site. 'unproven' when it carries neither
// x-horizon-csrf nor x-human-key — a page on another site cannot send a
// custom header without a CORS preflight, and this server allows no CORS, so
// a bare cookie never passes. Else 'ok'.
const UI_ORIGIN = new URL(UI_URL).origin
function originAllowed(origin, host) {
  if (origin === UI_ORIGIN) return true
  try {
    return typeof host === 'string' && new URL(origin).host === host
  } catch {
    return false
  }
}
function sameOrigin(request) {
  const origin = request.headers.origin
  if (origin !== undefined && !originAllowed(origin, request.headers.host)) return 'refused'
  const site = request.headers['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') return 'refused'
  if (request.headers['x-horizon-csrf'] === '1' || request.headers['x-human-key']) return 'ok'
  return 'unproven'
}

// HZ-1051: the guard on the 9 setup writes (agentControl.AGENT_SETUP_ACTIONS).
// Any caller but a token gets exactly today's check: humanAuthorized, or none
// for the two routes that never asked for the PIN (`pin: false`). A token gets
// 403 agent_control_off unless `projectId`'s marker is on — read from the DB
// here, on this request, before any lookup or write, so a refusal changes
// nothing. Returns null on a refusal (already answered), else a recorder whose
// record(action, target) writes the token's one activity entry; it does
// nothing for a session, whose writes keep today's trail.
const SESSION_SETUP = Object.freeze({ record() {} })
function setupWriteGuard(request, reply, projectId, { pin = true } = {}) {
  if (request.auth?.via !== 'token') {
    if (pin && !humanAuthorized(request, reply)) return null
    return SESSION_SETUP
  }
  if (!agentControl.isAgentControlOn(projectId)) {
    reply.code(403).send({ error: 'agent_control_off' })
    return null
  }
  return { record: (action, target) => agentControl.recordAgentSetup(projectId, action, target, actorOf(request)) }
}

// HZ-179: a token may not mint, list or revoke tokens — a leaked token must
// not be able to extend its own life or hide itself. 403, not 401: the caller
// is authenticated, just with the wrong kind of credential.
function requireSession(request, reply) {
  if (request.auth?.via === 'session') return true
  reply.code(403).send({ error: 'session_required' })
  return false
}

// HZ-549: like requireSession, but the screenshot capture's test-env login
// (HZ-511, test servers only) passes too, so a read-only Admin page can be
// captured. A token still gets 403. Never use this on a route that writes.
function requireHumanSession(request, reply) {
  if (request.auth?.via === 'session' || request.auth?.via === 'test-env') return true
  reply.code(403).send({ error: 'session_required' })
  return false
}

// HZ-563: the owner on any credential the login gate accepted. HZ-660: owner
// means user.role (access.isOwner), never the ADMIN_EMAILS allowlist, and
// anyone else gets the route guard's 404 — the route does not exist for them.
function requireAdmin(request, reply) {
  if (access.isOwner(request.user?.id)) return true
  reply.code(404).send({ error: 'not_found' })
  return false
}

// Who to record in the activity trail. Token-driven actions name the token
// too, so a script's changes are distinguishable from its owner's clicks.
function actorOf(request) {
  if (request.auth?.via === 'token') return `${request.user.name} (token: ${request.auth.tokenName})`
  return request.user.name
}

// HZ-1055: an Agent-screen proposal's basis. A click sends the item's
// updated_at as the agent saw it; /priority and /feedback refuse it 409
// item_changed, writing nothing, when the item has changed since. Absent, or
// an unknown item (the route's own 404 follows), it never refuses. The check
// and the write run in one synchronous handler, so nothing lands in between.
const IF_UPDATED_AT = { type: 'string', minLength: 1, maxLength: 64 }
function itemChangedSince(id, ifUpdatedAt) {
  if (ifUpdatedAt === undefined) return false
  const item = store.getItem(id)
  return !!item && item.updated_at !== ifUpdatedAt
}
// A successful write that sent ifUpdatedAt answers with the item's updated_at
// after it, so the Agent screen can rebase the same reply's other proposals
// for that item on its own click — and only on that. Callers that send no
// basis keep the route's response exactly as before.
function withUpdatedAt(id, ifUpdatedAt, result) {
  if (ifUpdatedAt === undefined || result.error) return result
  return { ...result, updatedAt: store.getItem(id)?.updated_at ?? null }
}

// HZ-786: the WhatsApp caller ladder — 503 with no WA_APPROVAL_SECRET on this
// host, 401 for a wrong credential, 403 for a sender off WA_APPROVER_JIDS — in
// that order and before any lookup, so a refused caller gets no oracle and
// writes nothing. Answers and returns false on a refusal. HZ-791: the one copy
// of the ladder — every WhatsApp route calls it. `allowed` and `refusal` set
// the 403 step, for routes that admit a narrower sender (the owner) or answer
// with a route-specific code; the defaults are the approver allowlist.
function waCallerOk(request, reply, senderJid, { allowed = isAllowedApprover, refusal = 'sender_not_allowed' } = {}) {
  if (!approvalSecretConfigured()) {
    reply.code(503).send({ error: 'wa_approval_not_configured' })
    return false
  }
  if (!approvalSecretOk(request.headers['x-wa-approval-secret'])) {
    reply.code(401).send({ error: 'bad_approval_secret' })
    return false
  }
  if (!allowed(senderJid)) {
    reply.code(403).send({ error: refusal })
    return false
  }
  return true
}

// HZ-790: who a WhatsApp action is recorded as — the sender's display name,
// or the last 4 digits of the (already proven) jid when none rides along.
function waActorOf(body) {
  const label = (body.sender || '').trim() || `...${normalizeJid(body.senderJid).slice(-4)}`
  return `${label} via WhatsApp`
}

// The raw value of an `Authorization: Bearer <token>` header, or null.
function bearerToken(request) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.authorization || '')
  return match ? match[1] : null
}

// Routes reachable without a login session: the auth routes themselves, the
// GitHub webhook (HMAC-verified, GitHub can't send a cookie), the farm
// callbacks (farmAuthorized, the farm's shared secret), the WhatsApp-approval
// leg (HZ-140 — its own WA_APPROVAL_SECRET plus a server-held approver
// allowlist; FARM_SHARED_SECRET gets a 401 there now), the shared stylesheet,
// and the deploy liveness probe (HZ-43 — nginx proxies /horizon/api/
// wholesale, so deploy.sh has no session to send; see /api/health below for
// what stays out of its payload).
//
// Exported for openapi-security-derived.test.mjs (HZ-178), which asserts the
// published spec declares the session cookie on exactly the routes that
// actually require one. openapi.js cannot import this file without a cycle, so
// the test reads the real list from here rather than keeping a second copy that
// could drift from the gate below.
//
// HZ-655: this list also decides which route scopes are legal (access.js). A
// route matching it must declare an exempt scope (farm, hmac, wa, public) and
// every other route a user scope, or buildApp() throws naming the route — so
// adding or removing a pattern here means re-labelling the routes it covers.
export const SESSION_EXEMPT = [
  /^\/api\/auth\//,
  /^\/api\/webhooks\/github$/,
  /^\/api\/farm\//,
  /^\/api\/agent-pages\.css$/,
  // HZ-709: the gate is a step key, or (deprecated) a position.
  /^\/api\/items\/[^/]+\/gates\/(?:\d+|[a-z]+\.[a-z0-9-]+)\/approve-via-whatsapp$/,
  // HZ-142's poll-vote leg. Same credential and the same allowlist as the
  // line above — the bridge is a daemon and has no session either.
  /^\/api\/wa\/poll-vote$/,
  // HZ-274's WhatsApp kill switch: the concierge has no session either. Same
  // credential, and only the owner's jid is accepted.
  /^\/api\/projects\/autopilot-off-via-whatsapp$/,
  // HZ-786: a WhatsApp note on a running agent step. Same credential and the
  // same allowlist as approve-via-whatsapp.
  /^\/api\/items\/[^/]+\/retry-via-whatsapp$/,
  // HZ-790: a WhatsApp note on an item parked at a gate (it never decides the
  // gate), and a WhatsApp priority change. Same credential, same allowlist.
  /^\/api\/items\/[^/]+\/gates\/(?:\d+|[a-z]+\.[a-z0-9-]+)\/note-via-whatsapp$/,
  /^\/api\/items\/[^/]+\/priority-via-whatsapp$/,
  /^\/api\/health$/,
  // HZ-178: the generated API reference. Reachable like /api/health is, and for
  // the same reason — a published reference nobody can fetch is not published.
  // Its contents are route shapes only: no values, no examples, and the
  // credential-bearing internal routes are absent from it entirely.
  /^\/api\/openapi\.json$/,
  // HZ-633: shoreward.ai's sign-up and welcome pages, for visitors with no
  // account yet. Exact paths only. Neither route starts a session, sets a
  // cookie or grants access (see billing.js).
  /^\/api\/billing\/checkout-session$/,
  /^\/api\/billing\/session-status$/,
  // HZ-634: Stripe's webhook. Stripe has no session; the Stripe-Signature HMAC
  // over the raw body is the boundary (stripeWebhook.js).
  /^\/api\/billing\/stripe-webhook$/,
]

function sessionExempt(url) {
  const path = url.split('?')[0]
  return SESSION_EXEMPT.some((re) => re.test(path))
}

function cookieIsSecure() {
  return UI_URL.startsWith('https')
}

function startSession(reply, userId) {
  const token = auth.createSession(userId)
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: cookieIsSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_DAYS * 24 * 60 * 60,
  })
}

// HZ-318: what every v2 tab was last sent, or null while no v2 tab is
// connected (nothing to diff against — the next tab's connect snapshot seeds
// it). Holds one JSON string per item, ~2 MB on the 2026-10-06 board.
let streamBaseline = null
let flushTimer = null

// One delta per tab per window at most. A store change only schedules a flush;
// every change inside the window lands in that one flush. Measured on a copy of
// the live DB (234 items, 2026-10-06): one flush — slim build plus diff — is
// ~55 ms; the old per-change full snapshot was ~145 ms to build and 9.4 MB per
// tab. A single-item delta is ~3 KB (16 KB for the largest item).
// STREAM_BATCH_MS in the env shortens it for the e2e server only
// (e2e/playwright.config.js sets 100): every live change a spec waits on paid
// the full window, ~1.3 s each, 84 s of the 19 Nov suite. Floor 50 ms.
export const STREAM_BATCH_MS = Math.max(Number(process.env.STREAM_BATCH_MS) || 1000, 50)

// A store change, or one of the routes below after a farm/sync state change.
// Never writes to a socket itself: see flushStream().
export function broadcast() {
  if (!flushTimer) flushTimer = setTimeout(flushFromTimer, STREAM_BATCH_MS).unref()
}

// A throw in a timer callback would take the whole server down; the feed
// resyncs on the next change or reconnect instead.
function flushFromTimer() {
  try {
    flushStream()
  } catch (err) {
    console.error(`stream flush failed: ${err.stack || err.message}`)
  }
}

// Sends every v2 tab one `delta`: the items whose JSON changed since the last
// flush (whole items, so a tab that already has one can take it again), the
// ids that left the board, and the changed top-level keys. Exported so tests
// can flush without waiting out the window.
export function flushStream() {
  clearTimeout(flushTimer)
  flushTimer = null
  // Outputs first: a step card that turns done in the board delta then
  // already has its output link, rather than a moment of "no output recorded".
  flushItemStreams()
  flushBoard()
}

// HZ-656: the board is built once per flush. Owner tabs get the one shared
// delta, exactly as before; each member tab gets a diff of its own view
// against what that tab was last sent, so a project it left goes out in
// `removed` and never comes back in a later delta. Membership is read again
// here for every tab, so a change reaches it on its next frame without a
// reconnect — any route that writes project_member must call
// store.notifyChange() to schedule that frame. A tab whose owner role changed
// either way is ended; its reconnect gets the right snapshot.
function flushBoard() {
  if (sseClients.size === 0) {
    streamBaseline = null
    return
  }
  const { board, parents } = buildBoard({ scope: 'enabled', stepOutputs: false })
  const owners = []
  const members = []
  for (const [res, tab] of sseClients) {
    const viewer = access.viewerForUser(tab.userId, tab.memberProjects)
    if ((viewer === null) !== tab.owner) {
      sseClients.delete(res)
      res.end()
    } else if (tab.owner) owners.push(res)
    else members.push({ res, tab, viewer })
  }
  if (owners.length === 0) streamBaseline = null
  else if (!streamBaseline) streamBaseline = makeBaseline(board)
  else {
    const { delta, baseline } = diffSnapshot(streamBaseline, board)
    streamBaseline = baseline
    if (delta) {
      const data = `event: delta\ndata: ${JSON.stringify(delta)}\n\n`
      for (const res of owners) res.write(data)
    }
  }
  for (const { res, tab, viewer } of members) {
    const { delta, baseline } = diffSnapshot(tab.baseline, memberView(board, viewer, parents, tab.userId))
    tab.baseline = baseline
    if (delta) res.write(`event: delta\ndata: ${JSON.stringify(delta)}\n\n`)
  }
}

// HZ-318: step outputs (output summaries and artifacts) reach a tab only
// through the open item's own stream, GET /api/items/:id/stream — never the
// board feed. Per item id: its open connections and the JSON last sent to
// them. An entry lives exactly as long as it has a connection, so the map is
// bounded by open Tracker pages; a flush is one stepOutputs() query per entry.
const itemStreams = new Map()

// Open per-item connections for one id — a test seam, like streamClientCount.
export function itemStreamClientCount(id) {
  return itemStreams.get(id)?.clients.size ?? 0
}

function itemStreamFrame(id, stepOutputs) {
  return `event: outputs\ndata: ${JSON.stringify({ id, stepOutputs })}\n\n`
}

// Sends each open item its whole stepOutputs map again when it changed. An item
// that left the board (deleted, or its project disabled) ends its streams; the
// browser's reconnect then gets the same 404 an unknown id does.
// HZ-656: so does an item that left one tab's board — its user was removed
// from the item's project — for that tab only. `clients` maps each response to
// { userId, memberProjects }.
function flushItemStreams() {
  for (const [id, stream] of itemStreams) {
    const stepOutputs = store.itemStepOutputs(id)
    if (!stepOutputs) {
      itemStreams.delete(id)
      for (const res of stream.clients.keys()) res.end()
      continue
    }
    for (const [res, client] of stream.clients) {
      const viewer = access.viewerForUser(client.userId, client.memberProjects)
      if (viewer === null || store.itemInScope(id, viewer)) continue
      stream.clients.delete(res)
      res.end()
    }
    if (stream.clients.size === 0) {
      itemStreams.delete(id)
      continue
    }
    const frame = itemStreamFrame(id, stepOutputs)
    if (frame === stream.sent) continue
    stream.sent = frame
    for (const res of stream.clients.keys()) res.write(frame)
  }
}

store.onChange(broadcast)

// HZ-388: a named heartbeat keeps proxies from idle-closing the stream and
// lets the page notice a dead one. It must be a named event, not a `:ping`
// comment: EventSource never surfaces comments to the page, so a client
// watchdog could not see them. The `data:` line is required too — EventSource
// drops an event whose data buffer is empty. Its own timer, so batching never
// delays it.
const HEARTBEAT_MS = 15_000
const HEARTBEAT_FRAME = 'event: heartbeat\ndata: {}\n\n'
setInterval(() => {
  for (const res of sseClients.keys()) res.write(HEARTBEAT_FRAME)
  for (const stream of itemStreams.values()) for (const res of stream.clients.keys()) res.write(HEARTBEAT_FRAME)
}, HEARTBEAT_MS).unref()

// POST /api/items's body properties, DERIVED from domain/fields.json (HZ-134).
// Before this, every length here was a literal that had drifted from the PM
// agent's own cap for the same field — the API accepted a 2,000-char guardrails
// a PM revision could only write 400 of. The JSON-Schema *shape* stays here on
// purpose: a Fastify body schema is a transport artifact, and guardrail 5 keeps
// transport out of domain/. Only the numbers cross the boundary.
//
// Exported so server/test/api-field-limits-derived.test.mjs can diff this
// fragment against domain/fields.json read independently (success metric 2).
// That test's other leg is behavioural — it posts at maxLength and maxLength+1
// through the real route — because a structural diff alone could not tell you
// whether the route is actually using this object.
//
// `required` stays a literal below: it is not a length, so it does not belong in
// a file about field limits. Recorded in domain/README.md so the split is
// findable rather than rediscovered. The `priority` enum used to be named here
// as the other half of that split; HZ-135 moved it to domain/priorities.json, so
// the route now reads from two domain documents and one literal.
export const ITEM_BODY_PROPERTIES = Object.fromEntries(
  intakeFields().map((f) => [
    f.name,
    { type: 'string', ...(f.minLength === undefined ? {} : { minLength: f.minLength }), maxLength: f.maxLength },
  ]),
)

// The intake route's `priority` property, exported for the same reason
// ITEM_BODY_PROPERTIES is: server/test/api-priority-enum-derived.test.mjs diffs it
// against domain/priorities.json structurally, alongside a behavioural leg that
// posts every declared value through the real route.
//
// POST /api/items/:id/priority deliberately reuses only the `enum` and declares
// NO default — creating an item without naming a priority is normal, changing an
// item's priority to nothing is not, and that asymmetry predates HZ-135.
export const PRIORITY_PROPERTY = { type: 'string', enum: PRIORITIES, default: DEFAULT_PRIORITY }

// `onRoute` is a test seam (HZ-178). An onRoute hook only fires for routes
// registered after it, and every route below is registered before buildApp()
// returns — so a caller cannot install one from the outside, and Fastify exposes
// no authored schema afterwards (findRoute() returns the handler and params,
// nothing else). openapi-route-coverage-derived.test.mjs passes a collector here
// to read each route's declared params/querystring/body and check them against
// the published document; without it that gate could only assert the document
// agrees with itself. Production passes nothing and the hook is never added.
//
// `stripe` is the same kind of seam (HZ-633): tests pass a fake Stripe client
// so no test calls Stripe. Production passes nothing and the billing routes
// use billing.stripeClient().
//
// `mailer` likewise (HZ-634): tests pass a stub { sendMail } to record the
// owner's email. Production passes nothing and gets ownerMail.gmailMailer().
//
// `resolveProject` likewise (HZ-655): tests pass a stand-in for
// access.projectForScope to prove the route guard fails closed. Production
// passes nothing.
//
// `memberProjects` likewise (HZ-656): a stand-in for access.memberProjectIds,
// used by the route guard and by this app's live feeds on every flush, so a
// test can make the membership lookup throw. Production passes nothing.
//
// `provisionRunUser` likewise (HZ-697): a stand-in for
// tenantTokens.provisionRunUser, so tests never run sudo. Production passes
// nothing.
export function buildApp({
  logger = true,
  onRoute = null,
  stripe = null,
  mailer = null,
  resolveProject = null,
  memberProjects = null,
  provisionRunUser = tenantTokens.provisionRunUser,
} = {}) {
  // HZ-1017: Fastify's default maxParamLength of 100 sent knowledge slugs over
  // 100 chars a 414 before the route ran; that route's schema allows 200
  // (`maxLength: 200` on :slug). 256 covers it and stays bounded, since the
  // limit applies to every route's params.
  const fastify = Fastify({ logger, maxParamLength: 256 })

  if (onRoute) fastify.addHook('onRoute', onRoute)

  fastify.register(fastifyCookie)

  // HZ-178: the OpenAPI document is built from an `onRoute` hook, so that hook
  // has to exist BEFORE the first fastify.get() below. fastify.register()
  // defers plugin loading until ready(), by which point every route is already
  // registered and the generated spec comes out with an empty `paths` — that is
  // measured, not assumed. buildApp() is synchronous by contract (server.js
  // listens on its return value and ~20 server tests call it without await), so
  // the alternative — awaiting the registration, or moving all 47 route
  // registrations into a child plugin — would mean changing that contract or
  // reindenting this entire file.
  //
  // So the plugin body is invoked directly against this instance, which is what
  // fastify-plugin's wrapper would do with it anyway: it adds three hooks and
  // the `swagger` decorator, synchronously, then calls back (see
  // @fastify/swagger's lib/mode/dynamic.js). If a future version stops being
  // synchronous, openapi-route-coverage-derived.test.mjs fails naming every
  // missing route rather than quietly serving an empty document.
  fastifySwagger(fastify, swaggerOptions(), (err) => {
    if (err) throw err
  })

  // The session cookie (or, HZ-179, a bearer token) is declared on routes from
  // the same sessionExempt() the login gate below uses, rather than repeated in
  // 30-odd route schemas where it could drift from the gate that actually runs.
  // Routes that declare their own `security` keep it — that is the human-gate
  // PIN (HUMAN_GATE_SECURITY), the session-only /api/tokens routes, and the two
  // /api/auth routes which are exempt from the hook but check the session
  // themselves. Internal routes are absent from the spec, so they need no
  // security block at all.
  //
  // HZ-655: the same hook records each route's config.scope (access.js). A
  // missing, unknown or wrong-class scope throws out of the fastify.get() that
  // registered it, so buildApp() throws naming the route and the server never
  // boots. app.routeScopes() lists them, Fastify's HEAD routes included.
  const scopes = access.createScopeRegistry({ isExempt: sessionExempt })
  fastify.decorate('routeScopes', () => scopes.list())
  fastify.addHook('onRoute', (routeOptions) => {
    scopes.record(routeOptions)
    if (isInternal(routeOptions.url) || sessionExempt(routeOptions.url)) return
    if (routeOptions.schema?.security) return
    routeOptions.schema = { ...routeOptions.schema, security: API_SECURITY }
  })

  // Keep the raw request body so webhook signatures can be verified.
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    request.rawBody = body
    try {
      done(null, body === '' ? {} : JSON.parse(body))
    } catch (err) {
      err.statusCode = 400
      done(err)
    }
  })

  // Every /api/* route requires a logged-in session except SESSION_EXEMPT
  // (auth routes, the GitHub webhook, farm callbacks, the WhatsApp approval
  // leg, and the shared stylesheet) — this is the app-level login gate that
  // replaces nginx's HTTP Basic Auth (HZ-21).
  //
  // HZ-179: with no valid session, an `Authorization: Bearer` personal API
  // token is tried instead. The session path runs first and is unchanged. Every
  // bad token — malformed, unknown, expired, revoked — gets the same
  // invalid_token, so a caller cannot probe which case applies. request.auth
  // records which credential was used; humanAuthorized() and requireSession()
  // read it.
  //
  // HZ-511: on a test server, screenshot capture's header (testEnvLogin.js) is
  // tried between the two. It is labelled 'test-env', not 'session', so it
  // passes neither humanAuthorized() nor requireSession().
  fastify.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || sessionExempt(request.url)) return
    const user = auth.getSessionUser(request.cookies[SESSION_COOKIE_NAME])
    if (user) {
      request.user = user
      request.auth = { via: 'session' }
      // HZ-704: humanAuthorized reads and writes the session row through it.
      // Not enumerable, so nothing that serialises request.auth carries it.
      Object.defineProperty(request.auth, 'token', { value: request.cookies[SESSION_COOKIE_NAME], enumerable: false })
      return
    }
    const shotUser = testEnvUser(request.headers)
    if (shotUser) {
      request.user = shotUser
      request.auth = { via: 'test-env' }
      return
    }
    const raw = bearerToken(request)
    if (!raw) {
      reply.code(401).send({ error: 'login_required' })
      return
    }
    const tokenAuth = auth.getTokenAuth(raw)
    if (!tokenAuth) {
      reply.code(401).send({ error: 'invalid_token' })
      return
    }
    request.user = tokenAuth.user
    request.auth = { via: 'token', tokenId: tokenAuth.tokenId, tokenName: tokenAuth.tokenName }
  })

  // HZ-655: after the login gate, each route's config.scope is enforced
  // (access.js). The owner (user.role) and the session-exempt routes pass
  // untouched; anyone else gets 404, never 403, outside their own projects.
  // preHandler rather than onRequest so a member:repo scope can read the body.
  const lookupMembers = memberProjects ?? access.memberProjectIds
  const routeGuard = access.createGuard({ ...(resolveProject ? { resolveProject } : {}), memberProjects: lookupMembers })
  // HO-880: an owner:strict route runs the guard in onRequest too, so a
  // non-owner gets 403 before the body is parsed or validated.
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions?.config?.scope === 'owner:strict') return routeGuard(request, reply)
  })
  fastify.addHook('preHandler', routeGuard)

  // HO-880: an item an import froze is read-only. Every session write to it
  // under /api/items/:id is answered 409 item_imported before its handler
  // runs. After the guard, so a non-member still gets the guard's 404. The
  // -via-whatsapp routes (exempt scopes) check their own credential first;
  // the store refuses the item there (item_imported, which send() makes a
  // 409). Reads are unchanged.
  fastify.addHook('preHandler', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD') return
    if (access.EXEMPT_SCOPES.includes(request.routeOptions?.config?.scope)) return
    const url = request.routeOptions?.url
    if (typeof url !== 'string' || !(url === '/api/items/:id' || url.startsWith('/api/items/:id/'))) return
    const id = request.params != null && Object.hasOwn(request.params, 'id') ? request.params.id : null
    if (isImportedItem(id)) return reply.code(409).send({ error: IMPORTED_ITEM_ERROR })
  })

  // The response schema documents the media type only: this route hijacks the
  // reply, so the serializer never runs on it either way (HZ-178).
  //
  // HZ-318: `?v=2` is the slim feed — an `event: snapshot` frame (the board
  // without stepOutputs) on every connect, then `event: delta` frames at most
  // once a second. Without `v` is a tab built before HZ-318: it only knows the
  // default event and treats every frame as the whole board, so it gets one
  // full snapshot (stepOutputs included) and the stream ends; `retry` brings it
  // back in ten minutes, and tab focus refetches sooner. It never sees a delta.
  // Remove that legacy branch once old tabs are gone (follow-up to HZ-318).
  const STREAM_DESCRIPTION =
    'With `v=2`: an `event: snapshot` frame carrying the board (no stepOutputs) on connect, then `event: delta` frames ' +
    '(`upserts`, `removed`, `top`, and `order` when the id list changed) at most once a second, plus a named `heartbeat` ' +
    'event every 15s. Without `v`: one `data:` frame carrying the full board, then the stream ends.'
  const LEGACY_STREAM_RETRY_MS = 600_000
  fastify.get(
    '/api/stream',
    {
      config: { scope: 'filtered' },
      schema: {
        querystring: { type: 'object', properties: { v: { type: 'string' } } },
        response: { 200: textResponse('text/event-stream', STREAM_DESCRIPTION) },
      },
    },
    (request, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      // HZ-664: Node drops every write to a HEAD response, so without this the
      // HEAD route Fastify adds never sends its headers and hangs.
      reply.raw.flushHeaders()
      // HZ-656: the guard's `filtered` viewer — unset for the owner.
      const viewer = request.viewer ?? null
      if (request.query.v !== '2') {
        reply.raw.write(`retry: ${LEGACY_STREAM_RETRY_MS}\ndata: ${JSON.stringify(snapshot({ scope: 'enabled', viewer, userId: request.user.id }))}\n\n`)
        reply.raw.end()
        return
      }
      // Written now, never through the batch timer: a (re)connecting tab gets
      // the whole current board straight away.
      const current = snapshot({ scope: 'enabled', stepOutputs: false, viewer, userId: request.user.id })
      reply.raw.write(`event: snapshot\ndata: ${JSON.stringify(current)}\n\n`)
      // The first owner tab seeds the owners' baseline. With owner tabs already
      // connected it is kept: any change since it is pending in the next flush,
      // which this tab can apply on top of the snapshot it just got. A member
      // tab's own baseline is the snapshot it just got.
      const owner = viewer === null
      if (owner && ownerTabCount() === 0) streamBaseline = makeBaseline(current)
      sseClients.set(reply.raw, {
        userId: request.user.id,
        owner,
        memberProjects: lookupMembers,
        baseline: owner ? null : makeBaseline(current),
      })
      request.raw.on('close', () => {
        sseClients.delete(reply.raw)
        if (ownerTabCount() === 0) streamBaseline = null
      })
    },
  )

  // ---- REST ----

  const idParam = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', minLength: 1 } },
  }

  // HZ-709: the step key a farm result carries.
  const STEP_KEY_BODY = { type: 'string', minLength: 1, maxLength: 80 }

  // HZ-709: a gate route's :step — a step key such as change.accept-code, or
  // a position (deprecated for one release). gateStepOf() resolves it.
  const STEP_REF_PARAM = {
    type: 'string',
    minLength: 1,
    maxLength: 80,
    description:
      "The step's key, e.g. change.accept-code. Deprecated: a numeric step position still works for one release and logs a deprecation line.",
  }

  function send(reply, result) {
    if (result.error === 'not_found') return reply.code(404).send(result)
    if (result.error) return reply.code(409).send(result)
    return reply.send(result)
  }

  // HZ-389: what a successful pause, resume or send-back adds to its answer —
  // the item as the v2 stream would upsert it, so the page shows it at once.
  // With `restart`, a send-back that lands on an agent step also names the
  // attempt starting there: the run kick() just recorded, else the one its
  // next dispatch records (a held dispatch, store.nextStepAttempt).
  function actionState(id, { restart = false } = {}) {
    const item = store.itemViewById(id)
    if (!item) return {}
    const step = STEPS[item.cursor]
    if (!restart || step?.kind !== 'agent' || step.runsIn === 'none') return { item }
    const run = item.activeRun?.step_index === item.cursor ? item.activeRun : null
    // HO-850: a sub-step restart names that sub-step's own attempt.
    const attempt = run ? run.attempt : store.nextStepAttempt(id, item.cursor, currentSubstep(item)?.id ?? null).attempt
    return { item, restart: { stepIndex: item.cursor, stepKey: stepKeyAt(item.cursor), attempt } }
  }

  // HZ-318: `?v=2` leaves stepOutputs off, as the v2 stream does; the Tracker
  // gets them from the open item's /api/items/:id/stream. Without `v` (a tab
  // built before HZ-318) the items keep them.
  fastify.get(
    '/api/items',
    {
      config: { scope: 'filtered' },
      schema: {
        querystring: { type: 'object', properties: { v: { type: 'string' } } },
        response: { 200: OK_OBJECT },
      },
    },
    // HZ-656: request.viewer is the guard's — unset for the owner.
    (request) => snapshot({ scope: 'enabled', stepOutputs: request.query.v !== '2', viewer: request.viewer ?? null, userId: request.user.id }),
  )

  // HZ-318: the open item's stepOutputs, the field the board feed leaves off —
  // the same store.stepOutputs() data /api/items carried, for the same items:
  // an id outside the board's 'enabled' scope is a 404 just like an unknown
  // one. The Tracker opens it on mount and closes it on leave. An `outputs`
  // frame on connect, then again whenever they change (in the board feed's
  // flush, so at most once a second).
  fastify.get(
    '/api/items/:id/stream',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: {
          200: textResponse(
            'text/event-stream',
            "An `event: outputs` frame carrying `{ id, stepOutputs }` on connect and whenever the item's step outputs " +
              'change (at most once a second), plus a named `heartbeat` event every 15s. The stream ends if the item leaves the board.',
          ),
          404: ERROR_OBJECT,
        },
      },
    },
    (request, reply) => {
      const { id } = request.params
      // HZ-656: the guard checked membership only; the viewer also hides a
      // member's item in a disabled project, as the board does.
      const stepOutputs = store.itemStepOutputs(id, access.viewerForUser(request.user.id, lookupMembers))
      if (!stepOutputs) return reply.code(404).send({ error: 'not_found' })
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      reply.raw.flushHeaders() // HZ-664: as /api/stream, for its HEAD route
      const frame = itemStreamFrame(id, stepOutputs)
      reply.raw.write(frame)
      // With connections already open, `sent` stays as it is: a change pending
      // in the window still reaches them, and this one takes it again.
      let stream = itemStreams.get(id)
      if (!stream) {
        stream = { clients: new Map(), sent: frame }
        itemStreams.set(id, stream)
      }
      stream.clients.set(reply.raw, { userId: request.user.id, memberProjects: lookupMembers })
      request.raw.on('close', () => {
        stream.clients.delete(reply.raw)
        if (stream.clients.size === 0 && itemStreams.get(id) === stream) itemStreams.delete(id)
      })
    },
  )

  // The generated API reference (HZ-178). fastify.swagger() is the decorator the
  // plugin installed at the top of buildApp(); it may only be called after
  // ready(), which a request by definition is.
  fastify.get('/api/openapi.json', { config: { scope: 'public' }, schema: { response: { 200: OK_OBJECT } } }, () => fastify.swagger())

  // Public liveness probe for deploy.sh (HZ-43): every /api/* route sits
  // behind the session gate above except this one, because nginx proxies
  // /horizon/api/ wholesale and deploy.sh has no session cookie to send. The
  // payload stays coarse on purpose — an ok flag and a row count, nothing
  // from a work item's contents — since anything exempted here is reachable
  // by anyone on the internet with no login. The count comes from a raw DB
  // query rather than store.listItems() so it can't silently start failing
  // again the way the old /api/items probe did (HZ-21 gated /api/items;
  // store.listItems() is also scoped by project, a second way an unrelated
  // app change could break this probe).
  fastify.get('/api/health', { config: { scope: 'public' }, schema: { response: { 200: OK_OBJECT, 503: ERROR_OBJECT } } }, (request, reply) => {
    let itemCount
    try {
      itemCount = db.prepare('SELECT COUNT(*) AS n FROM work_item').get().n
    } catch {
      return reply.code(503).send({ ok: false })
    }
    return { ok: true, itemCount }
  })

  // Stylesheet shared by the standalone pages below. Cacheable by the
  // browser across all three instead of re-sent inline with every page.
  fastify.get(
    '/api/agent-pages.css',
    { config: { scope: 'public' }, schema: { response: { 200: textResponse('text/css', 'Stylesheet shared by the standalone artifact, output and log pages.') } } },
    (request, reply) => {
      reply.type('text/css').send(PAGES_CSS)
    },
  )

  // Full-page, formatted view of a step's artifact ("View full artifact"
  // opens this in a new tab — the inline viewport is too cramped for plans).
  const ARTIFACT_ROUTE = '/api/items/:id/artifacts/:stepIndex'
  fastify.get(
    ARTIFACT_ROUTE,
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'stepIndex'],
          properties: { id: { type: 'string' }, stepIndex: { type: 'integer', minimum: 0 } },
        },
        querystring: SUBSTEP_QUERY,
        response: {
          200: textResponse('text/html', 'A standalone HTML page rendering the latest attempt’s artifact.'),
          404: ERROR_OBJECT,
        },
      },
    },
    (request, reply) => {
      const { id, stepIndex } = request.params
      const substep = artifactSubstep(id, stepIndex, request.query?.substep)
      if (substep === false) return reply.code(404).send({ error: 'no artifact for that step' })
      const run = substep
        ? (store.substepDoneRuns(id, stepIndex, substep.id).filter((r) => r.artifact != null).at(-1) ?? null)
        : db
            .prepare(
              "SELECT artifact, attempt, started_at, ended_at, source_shas FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' AND artifact IS NOT NULL ORDER BY id DESC LIMIT 1",
            )
            .get(id, stepIndex)
      if (!run) return reply.code(404).send({ error: 'no artifact for that step' })
      return reply.type('text/html').send(renderArtifactPage(id, stepIndex, run, ARTIFACT_ROUTE, substep))
    },
  )

  // A specific earlier attempt's artifact (HZ-46) — previous versions are
  // retained in step_run indefinitely but were unreachable by any URL before
  // this route. Scoped by item_id AND step_index AND attempt together so an
  // attempt number from the URL can never read another item's or another
  // step's row, and filtered the same way as the route above (`status='done'
  // AND artifact IS NOT NULL`) so a failed/cancelled/superseded attempt (its
  // output starts with "FAILED:" and it never gets an artifact — see HZ-44)
  // can't be addressed as though it were a real prior version.
  const ARTIFACT_ATTEMPT_ROUTE = '/api/items/:id/artifacts/:stepIndex/:attempt'
  fastify.get(
    ARTIFACT_ATTEMPT_ROUTE,
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'stepIndex', 'attempt'],
          properties: {
            id: { type: 'string' },
            stepIndex: { type: 'integer', minimum: 0 },
            attempt: { type: 'integer', minimum: 1 },
          },
        },
        querystring: SUBSTEP_QUERY,
        response: {
          200: textResponse('text/html', 'A standalone HTML page rendering that specific attempt’s artifact.'),
          404: ERROR_OBJECT,
        },
      },
    },
    (request, reply) => {
      const { id, stepIndex, attempt } = request.params
      const substep = artifactSubstep(id, stepIndex, request.query?.substep)
      if (substep === false) return reply.code(404).send({ error: 'no artifact for that attempt' })
      const run = substep
        ? (store.substepDoneRuns(id, stepIndex, substep.id).find((r) => r.attempt === attempt && r.artifact != null) ?? null)
        : db
            .prepare(
              "SELECT artifact, attempt, started_at, ended_at, source_shas FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND attempt = ? AND status = 'done' AND artifact IS NOT NULL",
            )
            .get(id, stepIndex, attempt)
      if (!run) return reply.code(404).send({ error: 'no artifact for that attempt' })
      return reply.type('text/html').send(renderArtifactPage(id, stepIndex, run, ARTIFACT_ATTEMPT_ROUTE, substep))
    },
  )

  // Live per-run log tail (HZ-5): proxies farmd's pipe-pane mirror so the UI
  // can show an active run's tmux output. PM-session steps (0/1/2/9) share
  // one log file and 404 here — the Live activity panel skips them.
  fastify.get(
    '/api/runs/:runId/log',
    {
      config: { scope: 'member:run' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        querystring: { type: 'object', properties: { offset: { type: 'integer', minimum: 0, default: 0 } } },
        // Any other status here is farmd's own, relayed verbatim by the handler
        // below; declaring only the two this route decides itself keeps the
        // relayed bodies out of a serializer.
        response: { 200: OK_OBJECT, 503: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      if (!FARM_URL) return reply.code(503).send({ error: 'farm unavailable' })
      try {
        const { status, data } = await orchestrator.fetchRunLog(request.params.runId, request.query.offset)
        return reply.code(status).send(data)
      } catch {
        return reply.code(503).send({ error: 'farm unavailable' })
      }
    },
  )

  // Full-page view of a completed step's raw agent output ("See agent
  // output" opens this in a new tab instead of showing the text inline,
  // HZ-14). Same session-cookie gate as the artifact page above, so opening
  // it in a new tab never asks for a second login.
  const OUTPUT_ROUTE = '/api/items/:id/steps/:stepIndex/output'
  fastify.get(
    OUTPUT_ROUTE,
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'stepIndex'],
          properties: { id: { type: 'string' }, stepIndex: { type: 'integer', minimum: 0 } },
        },
        response: {
          200: textResponse('text/html', 'A standalone HTML page rendering the step’s raw agent output.'),
          404: ERROR_OBJECT,
        },
      },
    },
    (request, reply) => {
      const { id, stepIndex } = request.params
      const run = db
        .prepare(
          "SELECT output, attempt, started_at, ended_at FROM step_run WHERE item_id = ? AND step_index = ? AND substep_id IS NULL AND status = 'done' AND output IS NOT NULL ORDER BY id DESC LIMIT 1",
        )
        .get(id, stepIndex)
      if (!run) return reply.code(404).send({ error: 'no output for that step' })
      const step = STEPS[stepIndex]
      const title = `${esc(id)} · ${esc(step?.label || `step ${stepIndex}`)}`
      const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="${cssHrefFor(OUTPUT_ROUTE)}"></head><body><div class="page">
<div class="meta"><a href="${UI_URL}/${esc(id.toLowerCase())}">← ${esc(id)} in Horizon</a> · ${title} · attempt ${run.attempt}${runTimesSuffix(run)}</div>
<pre>${splitItemIds(run.output, pageLinkContext(id, run))
        .map((piece) => (piece.id ? `<a href="${escAttr(piece.href)}">${esc(piece.id)}</a>` : esc(piece.text)))
        .join('')}</pre>
</div>
<script>${runTimeView.clientScript()}</script>
</body></html>`
      return reply.type('text/html').send(html)
    },
  )

  // Standalone page that live-tails an active run ("See agent output" for the
  // step currently running, HZ-14). Client-side script polls the JSON log
  // route above every 2s and stops after a 3-minute wall clock so an
  // abandoned tab can't poll forever; a Reconnect button resumes it. This
  // route itself does no polling of its own — no new server-side memory/CPU
  // per viewer, same as the artifact/output pages.
  const LOG_VIEW_ROUTE = '/api/runs/:runId/log/view'
  fastify.get(
    LOG_VIEW_ROUTE,
    {
      config: { scope: 'member:run' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        response: {
          200: textResponse('text/html', 'A standalone HTML page that live-tails the run by polling /api/runs/{runId}/log.'),
        },
      },
    },
    (request, reply) => {
      const { runId } = request.params
      const run = db.prepare('SELECT item_id, step_index FROM step_run WHERE id = ?').get(runId)
      const step = run ? STEPS[run.step_index] : null
      const heading = run ? `${esc(run.item_id)} · ${esc(step?.label || `step ${run.step_index}`)}` : `Run ${runId}`
      const backLink = run
        ? `<a href="${UI_URL}/${esc(run.item_id.toLowerCase())}">← ${esc(run.item_id)} in Horizon</a> · `
        : ''
      const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading} · agent output</title>
<link rel="stylesheet" href="${cssHrefFor(LOG_VIEW_ROUTE)}"></head><body><div class="page">
<div class="meta">${backLink}${heading} · agent output</div>
<pre id="log">Waiting for output…</pre>
<p id="status" aria-live="polite"></p>
<button id="reconnect" type="button" hidden>Reconnect</button>
</div>
<script>${runLogView.clientScript()}</script>
</body></html>`
      return reply.type('text/html').send(html)
    },
  )

  // HZ-921: the item's Effort & cost summary (server/src/itemStats.js) — the
  // same object its stats comment holds. Shown only at the kind's last step
  // and once closed or abandoned (domain/js/itemStats.js statsVisible); before
  // that nothing is computed. Contract: domain/itemStats.schema.json.
  fastify.get(
    '/api/items/:id/stats',
    {
      config: { scope: 'member:item' },
      schema: { params: idParam, response: { 200: ITEM_STATS_RESPONSE_SCHEMA, 404: ERROR_OBJECT } },
    },
    (request, reply) => {
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (!statsVisible(item)) return { visible: false, stats: null }
      return { visible: true, stats: itemStats(item.id) }
    },
  )

  // HZ-983: the implement step's attempts timeline — one row per attempt with
  // its trigger, result, review verdict, new inputs and trajectory flags
  // (server/src/attemptTimeline.js). Read-only. Diffs come from GitHub's
  // compare at each attempt's pushed head; a repo on another backend, or
  // GitHub failing, leaves rows "diff unavailable", never an error.
  fastify.get(
    '/api/items/:id/attempts',
    {
      config: { scope: 'member:item' },
      schema: { params: idParam, response: { 200: ATTEMPTS_RESPONSE_SCHEMA, 404: ERROR_OBJECT } },
    },
    async (request, reply) => {
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const github = !!item.repo && backendOf(item.repo) === 'github'
      const attempts = await attemptTimeline(item, {
        compare: github ? compareFiles : null,
        defaultBranch: github ? forRepo(item.repo).vcs.defaultBranchOf(item.repo) : 'main',
      })
      return { attempts }
    },
  )

  // HZ-378: a Task Execute job's status and log. The job's session and files
  // live in farmd; these routes proxy them the way /api/runs/:runId/log does
  // for agent runs. No active job is a 404, like an unknown run there.
  fastify.get(
    '/api/items/:id/job',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 503: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const { id } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      const run = store.activeJobRun(id)
      if (!run) return reply.code(404).send({ error: 'no_job' })
      if (!FARM_URL) return reply.code(503).send({ error: 'farm unavailable' })
      try {
        const { status, data } = await orchestrator.fetchJobStatus(run.id)
        if (status !== 200) return reply.code(status).send(data)
        let logTail = ''
        try {
          const log = await orchestrator.fetchJobLog(run.id, 0)
          if (log.status === 200 && typeof log.data?.content === 'string') logTail = log.data.content.slice(-2000)
        } catch {
          // the status stands without a tail
        }
        return { ...data, logTail, logUrl: `/api/items/${id}/job/log` }
      } catch {
        return reply.code(503).send({ error: 'farm unavailable' })
      }
    },
  )

  // HZ-448: a Plan's current item drafts (server/src/planDraft.js), and an
  // owner's edit of them. An edit sends the whole document plus the version it
  // was made on; the server re-validates all of it (planDraft.saveOwnerEdit)
  // and saves it as the next version. "Owner" is whoever may approve Approve &
  // file: a browser session plus the gate PIN (humanAuthorized). Nothing here
  // files an item, an issue or a dependency link.
  fastify.get(
    '/api/items/:id/plan-draft',
    { config: { scope: 'member:item' }, schema: { params: idParam, response: { 200: OK_OBJECT, 404: ERROR_OBJECT } } },
    (request, reply) => {
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const current = planDraft.currentDraft(item.id)
      if (!current) return reply.code(404).send({ error: 'no_plan_draft' })
      // HZ-449: `filed` maps each draft a filing reached to its real key.
      // HZ-991: `outside` maps each draft outside the Plan's scope to
      // { reason, projectId, projectName } — it is held, never filed here —
      // and `held` each held draft to { reason, state, projectId,
      // projectName }.
      const outside = {}
      for (const [draftId, entry] of outsideScope(item, current.doc)) {
        outside[draftId] = { ...entry, projectName: store.projectNameOf(entry.projectId) }
      }
      const held = {}
      for (const h of store.heldDrafts(item.id)) {
        held[h.draft] = { reason: h.reason, state: h.state, projectId: h.projectId, projectName: h.projectName }
      }
      return { ...current, editable: planDraft.isEditable(item), filed: filedMap(item.id), outside, held }
    },
  )

  const { $schema: _draftDialect, ...planDraftBody } = PLAN_DRAFT_SCHEMA
  const PLAN_DRAFT_EDIT_STATUS = { not_found: 404, no_plan_draft: 404, [REASON.INVALID_PLAN_DRAFT]: 422 }
  fastify.put(
    '/api/items/:id/plan-draft',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['base_version', 'doc'],
          additionalProperties: false,
          properties: { base_version: { type: 'integer', minimum: 1 }, doc: planDraftBody },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 422: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = planDraft.saveOwnerEdit(request.params.id, {
        baseVersion: request.body.base_version,
        doc: request.body.doc,
        actor: actorOf(request),
      })
      if (result.error) {
        return reply.code(Object.hasOwn(PLAN_DRAFT_EDIT_STATUS, result.error) ? PLAN_DRAFT_EDIT_STATUS[result.error] : 409).send(result)
      }
      return { version: result.version, doc: result.doc }
    },
  )

  // HZ-988: a Plan's revisions (server/src/planRevision.js), newest first, and
  // recording the next one. A body field overrides the Plan's current value;
  // an empty body snapshots the Plan as it stands, and a POST that changes no
  // field records nothing. Recording never writes work_item, item_spawn or
  // plan_draft. The POST needs the gate PIN, as the draft edit does.
  // `not_a_plan` is a plain HTTP error, like `not_found`, not a run reason.
  const PLAN_REVISION_STATUS = { not_found: 404, not_a_plan: 422 }
  const planRevisionError = (reply, error) => reply.code(PLAN_REVISION_STATUS[error]).send({ error })
  fastify.get(
    '/api/items/:id/plan-revisions',
    { config: { scope: 'member:item' }, schema: { params: idParam, response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 422: ERROR_OBJECT } } },
    (request, reply) => {
      const result = planRevision.listRevisions(request.params.id)
      if (result.error) return planRevisionError(reply, result.error)
      return result
    },
  )

  const revisionText = (name) => ({ type: 'string', maxLength: fieldByName(name).maxLength })
  fastify.post(
    '/api/items/:id/plan-revisions',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            outcome: revisionText('outcome'),
            changes: { type: 'array', maxItems: PLAN_DRAFT_SCHEMA.properties.items.maxItems, items: revisionText('title') },
            metric: revisionText('metric'),
            guardrails: revisionText('guardrails'),
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 422: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = planRevision.createRevision(request.params.id, request.body ?? {}, actorOf(request))
      if (result.error) return planRevisionError(reply, result.error)
      if (!result.created) return result
      // HZ-989: the revision is committed; its change set is built in its own
      // write after it. A build that fails leaves the revision standing and
      // answers changeSet: null.
      let changeSet = null
      try {
        const built = planChangeSet.buildChangeSet(request.params.id, result.revision, actorOf(request))
        if (built.error) request.log.warn(`plan change set for ${request.params.id} revision ${result.revision} not built: ${built.error}`)
        else changeSet = { id: built.id, contentHash: built.contentHash }
      } catch (err) {
        request.log.error(`plan change set for ${request.params.id} revision ${result.revision} failed: ${err.message}`)
      }
      return { ...result, changeSet }
    },
  )

  // HZ-989: a Plan's change sets (server/src/planChangeSet.js), newest
  // revision first — each one built when a revision was recorded. Read-only;
  // a set only proposes, so nothing here edits an item.
  fastify.get(
    '/api/items/:id/plan-change-sets',
    { config: { scope: 'member:item' }, schema: { params: idParam, response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 422: ERROR_OBJECT } } },
    (request, reply) => {
      const result = planChangeSet.listChangeSets(request.params.id)
      if (result.error) return planRevisionError(reply, result.error)
      return result
    },
  )

  // HZ-990: one change set, approved with one gate PIN and applied
  // (changeSetApproval.js, changeSetApply.js). The GET is what the approval
  // dialog shows. The approve needs the PIN itself (setPinAuthorized) and
  // binds it to the set's hash; the apply then needs only the same user's
  // same-origin session and that live approval, so a retry asks for no PIN.
  // Every refusal is answered before anything is written.
  const CHANGE_SET_STATUS = {
    not_found: 404,
    not_a_plan: 422,
    set_changed: 409,
    already_approved: 409,
    no_approval: 409,
    approval_consumed: 409,
    apply_in_progress: 409,
    approval_expired: 410,
  }
  const changeSetError = (reply, error) => reply.code(CHANGE_SET_STATUS[error] ?? 500).send({ error })
  const changeSetParams = {
    type: 'object',
    required: ['id', 'hash'],
    properties: { id: { type: 'string', minLength: 1 }, hash: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
  }
  fastify.get(
    '/api/items/:id/plan-change-sets/:hash',
    { config: { scope: 'member:item' }, schema: { params: changeSetParams, response: { 200: OK_OBJECT, 404: ERROR_OBJECT } } },
    (request, reply) => {
      const result = previewChangeSet(request.params.id, request.params.hash, request.user?.id)
      if (result.error) return changeSetError(reply, result.error)
      return result.preview
    },
  )

  fastify.post(
    '/api/items/:id/plan-change-sets/:hash/approve',
    {
      config: { scope: 'member:item' },
      schema: {
        params: changeSetParams,
        body: { type: 'object', required: ['revision'], additionalProperties: false, properties: { revision: { type: 'integer', minimum: 1 } } },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 409: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!setPinAuthorized(request, reply)) return
      const { id, hash } = request.params
      const checked = checkSet(id, hash)
      if (checked.error) return changeSetError(reply, checked.error)
      if (checked.set.revision !== request.body.revision) return changeSetError(reply, 'set_changed')
      const result = changeSetApproval.approve({ planId: id, setHash: hash, revision: checked.set.revision, userId: request.user.id, approver: actorOf(request) })
      if (result.error) return changeSetError(reply, result.error)
      return { approval: changeSetApproval.approvalView(result.approval, request.user.id) }
    },
  )

  fastify.post(
    '/api/items/:id/plan-change-sets/:hash/apply',
    {
      config: { scope: 'member:item' },
      schema: {
        params: changeSetParams,
        response: { 200: OK_OBJECT, 409: ERROR_OBJECT, 410: ERROR_OBJECT, 502: OK_OBJECT },
      },
    },
    async (request, reply) => {
      if (!sameOriginSession(request, reply)) return
      const result = await applyChangeSet(
        { planId: request.params.id, setHash: request.params.hash, userId: request.user.id },
        {
          trackerFor: (item) => forItem(item).tracker,
          gateActions,
          spawnItems,
          proof: mintHumanProof({ userId: request.user.id }),
        },
      )
      if (result.error) return changeSetError(reply, result.error)
      return reply.code(result.done ? 200 : 502).send(result)
    },
  )

  // HZ-992: the owner's conversation with one project's agent session
  // (server/src/projectAgent.js). farmd queues the turn for the concierge
  // process and keeps its reply; these routes pass farmd's status through.
  // owner:strict, so any non-owner gets 403 owner_required before the body is
  // read. Not under /api/projects/:id/, whose routes answer a non-member 404
  // by design (as /api/project-imports). A browser session only: a token
  // caller gets 403 session_required, and the POST must be same-origin.
  const agentParams = { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } }
  const AGENT_STATUS = { project_not_found: 404, project_disabled: 409 }
  async function relayTurn(reply, call) {
    if (!FARM_URL) return reply.code(503).send({ error: 'farm unavailable' })
    try {
      const { status, data } = await call()
      return reply.code(status).send(data)
    } catch {
      return reply.code(503).send({ error: 'farm unavailable' })
    }
  }
  // HZ-1059: a body that fails the schema is answered here, after the owner
  // and same-origin checks, with a code and never the validator's words: text
  // over MESSAGE_TEXT_MAX is 400 message_too_long with the limit, anything else
  // 400 invalid_body. attachValidation is on this route only. ajv coerces a
  // number to a string and drops an unknown key, so a body that is not exactly
  // { text: <string> } is noted before it runs.
  const malformedMessage = new WeakSet()
  const isMessageBody = (body) => body != null && typeof body.text === 'string' && Object.keys(body).length === 1
  function agentMessageRefusal(error) {
    const tooLong = error.validationContext === 'body' && error.validation?.some((v) => v.keyword === 'maxLength' && v.instancePath === '/text')
    return tooLong ? { error: 'message_too_long', limit: projectAgent.MESSAGE_TEXT_MAX } : { error: 'invalid_body' }
  }
  fastify.post(
    '/api/project-agents/:id/messages',
    {
      config: { scope: 'owner:strict' },
      attachValidation: true,
      preValidation: (request, reply, done) => {
        if (!isMessageBody(request.body)) malformedMessage.add(request)
        done()
      },
      schema: {
        params: agentParams,
        body: {
          type: 'object',
          required: ['text'],
          additionalProperties: false,
          properties: { text: { type: 'string', minLength: 1, maxLength: projectAgent.MESSAGE_TEXT_MAX } },
        },
        response: { 202: OK_OBJECT, 400: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 503: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    async (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!requireSession(request, reply)) return
      if (sameOrigin(request) !== 'ok') return reply.code(403).send({ error: 'cross_site_refused' })
      if (request.validationError) return reply.code(400).send(agentMessageRefusal(request.validationError))
      if (malformedMessage.has(request)) return reply.code(400).send({ error: 'invalid_body' })
      const blocked = projectAgent.projectBlock(request.params.id)
      if (blocked) return reply.code(AGENT_STATUS[blocked]).send({ error: blocked })
      if (!request.body.text.trim()) return reply.code(400).send({ error: 'invalid_body' })
      return relayTurn(reply, () => projectAgent.sendTurn(request.params.id, request.body.text))
    },
  )
  fastify.get(
    '/api/project-agents/:id/messages/:turnId',
    {
      config: { scope: 'owner:strict' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'turnId'],
          properties: { id: { type: 'integer', minimum: 1 }, turnId: { type: 'string', pattern: '^t_[a-z0-9]{6,32}$' } },
        },
        response: { 200: OK_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 503: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    async (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!requireSession(request, reply)) return
      return relayTurn(reply, async () => {
        const result = await projectAgent.fetchTurn(request.params.id, request.params.turnId)
        if (result.status === 200) projectAgent.recordOutcome(request.params.id, 'web', request.params.turnId, result.data)
        return result
      })
    },
  )
  // HZ-1061: the stored thread, per project and channel, oldest first — the
  // turns the agent gets as history. Guarded as the turn read. A GET that
  // may write: it first asks farmd for the newest open turns' outcomes and
  // records the settled ones (idempotent, once per turn). A disabled project
  // still reads its thread.
  fastify.get(
    '/api/project-agents/:id/history',
    {
      config: { scope: 'owner:strict' },
      schema: {
        params: agentParams,
        querystring: { type: 'object', properties: { channel: { type: 'string', enum: projectAgent.CHANNELS, default: 'web' } } },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    async (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!requireSession(request, reply)) return
      const { id } = request.params
      const { channel } = request.query
      if (projectAgent.projectBlock(id) === 'project_not_found') return reply.code(404).send({ error: 'project_not_found' })
      if (FARM_URL) await projectAgent.backfillOutcomes(id, channel).catch(() => {})
      const turns = projectAgent.readHistory(id, channel)
      return { projectId: id, channel, limit: projectAgent.HISTORY_LIMIT, turns, resets: projectAgent.readResets(id, channel, turns) }
    },
  )
  // HZ-1060: "New conversation" — the project's next Agent-screen turn runs
  // in a fresh model session, given only the turns after it. The farm's web
  // session file is forgotten and a marker row is added to the thread: no
  // Plan, change set, item or earlier turn is touched, nor another project's
  // or WhatsApp's session.
  fastify.post(
    '/api/project-agents/:id/conversations',
    {
      config: { scope: 'owner:strict' },
      schema: {
        params: agentParams,
        body: { type: 'object', additionalProperties: false, properties: {} },
        response: { 200: OK_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 503: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    async (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!requireSession(request, reply)) return
      if (sameOrigin(request) !== 'ok') return reply.code(403).send({ error: 'cross_site_refused' })
      const blocked = projectAgent.projectBlock(request.params.id)
      if (blocked) return reply.code(AGENT_STATUS[blocked]).send({ error: blocked })
      return relayTurn(reply, () => projectAgent.resetConversation(request.params.id))
    },
  )

  // HZ-993: the Agent screen's Create Plan — a Plan in the URL's project and
  // its revision 1, in one request. The gate PIN first, as Approve & file,
  // before the project is looked up. The Plan is filed as the create route
  // files one (fileTrackedItem), on one of the project's own repos; only the
  // `Unlinked items` project, which holds the local demo items, files a local
  // Plan. It then runs its pipeline to its first gate like any new Plan. An
  // unknown project is the guard's 404 not_found, so a non-member learns
  // nothing. Nothing is filed from the Plan and no draft is written here.
  fastify.post(
    '/api/projects/:id/agent/plans',
    {
      config: { scope: 'member:project' },
      schema: {
        params: agentParams,
        body: {
          type: 'object',
          required: ['title', 'outcome', 'metric'],
          additionalProperties: false,
          properties: { ...ITEM_BODY_PROPERTIES },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 502: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'not_found' })
      if (!project.enabled) return reply.code(400).send({ error: 'project_not_enabled' })
      const { title, outcome, metric, guardrails = '', repo } = request.body
      const fields = { title, outcome, metric, guardrails, priority: DEFAULT_PRIORITY, kind: 'plan' }
      const connected = store.listRepos().filter((r) => r.project_id === project.id)
      if (repo && !connected.some((r) => r.repo === repo)) return reply.code(400).send({ error: 'scope_repo_not_in_project', repo })
      let id
      if (connected.length > 0) {
        const filed = await fileTrackedItem(connected, { ...fields, repo })
        if (filed.status !== 200) return reply.code(filed.status).send(filed.body)
        id = filed.body.id
      } else if (project.unlinked) {
        id = store.createLocalItem(fields)
      } else {
        return reply.code(400).send({ error: 'project_has_no_repo' })
      }
      const recorded = planRevision.createRevision(id, {}, actorOf(request))
      if (recorded.error) {
        request.log.error(`agent plan ${id}: revision 1 not recorded: ${recorded.error}`)
        return { ok: true, id, revision: null }
      }
      // As POST /plan-revisions: every recorded revision builds its change set.
      try {
        const built = planChangeSet.buildChangeSet(id, recorded.revision, actorOf(request))
        if (built.error) request.log.warn(`plan change set for ${id} revision ${recorded.revision} not built: ${built.error}`)
      } catch (err) {
        request.log.error(`plan change set for ${id} revision ${recorded.revision} failed: ${err.message}`)
      }
      store.addEvent(id, {
        who: actorOf(request),
        text: `created this Plan from the Agent screen, at revision ${recorded.revision}`,
        color: '#5E4380',
        initials: '✓',
      })
      store.notifyChange()
      return { ok: true, id, revision: recorded.revision }
    },
  )

  // HZ-509: the Accept gate's screenshot panel (server/src/screenshots.js).
  // The list carries names and statuses only, so it needs just the session,
  // like every item read; the images and the approve need the gate PIN, as
  // the gate itself does. A screen is found only among the item's listed
  // shots, by exact name. Approving never approves the gate or merges.
  const SCREENSHOT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
  // HO-878: a read that fails names the store it failed on — GitHub, or the
  // sl backend's file store on this host.
  const screenshotsUnavailable = (repo) => (backendOf(repo) === 'sl' ? 'store_unavailable' : 'github_unavailable')

  // The item's listed shots at Accept the code, or { status, error } to send.
  // HO-878: read through the Artifact port, so an sl item's come from its store.
  async function acceptScreenshots(id) {
    const item = store.getItem(id)
    if (!item) return { status: 404, error: 'not_found' }
    if (STEPS[item.cursor]?.label !== 'Accept the code') return { status: 409, error: 'not_at_accept_gate' }
    try {
      const snapshot = item.repo ? await forRepo(item.repo).artifacts.readArtifacts(item) : null
      return { item, repo: item.repo, snapshot, shots: screenshots.listedShots(snapshot) }
    } catch (err) {
      fastify.log.warn(`screenshots for ${id} unavailable: ${err.message}`)
      return { status: 502, error: screenshotsUnavailable(item.repo) }
    }
  }

  const screenshotsBody = (id, found) => ({
    commit: found.snapshot?.commit ?? null,
    shots: screenshots.approvalState(id, found.shots),
  })

  fastify.get(
    '/api/items/:id/screenshots',
    { config: { scope: 'member:item' }, schema: { params: idParam, response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 502: ERROR_OBJECT } } },
    async (request, reply) => {
      const found = await acceptScreenshots(request.params.id)
      if (found.error) return reply.code(found.status).send({ error: found.error })
      return screenshotsBody(request.params.id, found)
    },
  )

  fastify.get(
    '/api/items/:id/screenshots/:screen/:kind',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'screen', 'kind'],
          properties: { id: { type: 'string', minLength: 1 }, screen: { type: 'string' }, kind: { type: 'string', enum: screenshots.IMAGE_KINDS } },
        },
        response: {
          200: { content: { 'image/png': { schema: { type: 'string', format: 'binary', description: 'The PNG, read from the artifacts ref' } } } },
          401: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { id, screen, kind } = request.params
      if (!screenshots.isScreenName(screen)) return reply.code(404).send({ error: 'unknown_screen' })
      const found = await acceptScreenshots(id)
      if (found.error) return reply.code(found.status).send({ error: found.error })
      const shot = found.shots.find((s) => s.screen === screen)
      if (!shot) return reply.code(404).send({ error: 'unknown_screen' })
      const image = Object.hasOwn(shot.images, kind) ? shot.images[kind] : null
      if (!image) return reply.code(404).send({ error: 'image_not_available' })
      if (image.size > SCREENSHOT_IMAGE_MAX_BYTES) return reply.code(502).send({ error: 'image_too_large' })
      const etag = `"${image.sha}"`
      reply.header('ETag', etag).header('Cache-Control', 'private, no-cache')
      if (request.headers['if-none-match'] === etag) return reply.code(304).send()
      let bytes
      try {
        bytes = await forRepo(found.repo).artifacts.readArtifactBlob(found.item, image.sha)
      } catch (err) {
        fastify.log.warn(`screenshot ${screen}/${kind} for ${id} unavailable: ${err.message}`)
        return reply.code(502).send({ error: screenshotsUnavailable(found.repo) })
      }
      return reply.type('image/png').send(bytes)
    },
  )

  fastify.post(
    '/api/items/:id/screenshots/approve',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['commit'],
          properties: {
            commit: { type: 'string', maxLength: 64 },
            screens: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string', maxLength: 200 } },
            all: { type: 'boolean' },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 502: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { id } = request.params
      const { commit, screens, all } = request.body
      if ((screens === undefined) === (all !== true)) return reply.code(400).send({ error: 'screens_or_all' })
      const found = await acceptScreenshots(id)
      if (found.error) return reply.code(found.status).send({ error: found.error })
      // The owner approves exactly the publish they saw, never a newer one.
      if (!found.snapshot || found.snapshot.commit !== commit) return reply.code(409).send({ error: 'stale_snapshot' })
      let chosen = found.shots
      if (!all) {
        const byScreen = new Map(found.shots.map((s) => [s.screen, s]))
        if (!screens.every((s) => byScreen.has(s))) return reply.code(404).send({ error: 'unknown_screen' })
        chosen = [...new Set(screens)].map((s) => byScreen.get(s))
      }
      screenshots.recordApprovals(id, chosen, actorOf(request))
      return screenshotsBody(id, found)
    },
  )

  const JOB_LOG_TEXT_MAX_CHARS = 2 * 1024 * 1024

  // HZ-407: the newest Execute run's log, also after Stop. `?format=text` is
  // the card's Full log link: the whole redacted log as plain text (capped),
  // read page by page from farmd — a static response, no viewer page.
  fastify.get(
    '/api/items/:id/job/log',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        querystring: {
          type: 'object',
          properties: { offset: { type: 'integer', minimum: 0, default: 0 }, format: { type: 'string', enum: ['json', 'text'] } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 503: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const { id } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      const run = store.latestJobRun(id)
      if (!run) return reply.code(404).send({ error: 'no_job' })
      if (!FARM_URL) return reply.code(503).send({ error: 'farm unavailable' })
      try {
        if (request.query.format !== 'text') {
          const { status, data } = await orchestrator.fetchJobLog(run.id, request.query.offset, id)
          return reply.code(status).send(data)
        }
        let text = ''
        let offset = 0
        while (text.length < JOB_LOG_TEXT_MAX_CHARS) {
          const { status, data } = await orchestrator.fetchJobLog(run.id, offset, id)
          if (status !== 200) return reply.code(status).send(data)
          if (typeof data?.content !== 'string' || !data.content || !(data.next_offset > offset)) break
          text += data.content
          offset = data.next_offset
        }
        if (text.length > JOB_LOG_TEXT_MAX_CHARS) text = `${text.slice(0, JOB_LOG_TEXT_MAX_CHARS)}\n[...truncated at 2 MB]\n`
        return reply.type('text/plain; charset=utf-8').send(text)
      } catch {
        return reply.code(503).send({ error: 'farm unavailable' })
      }
    },
  )

  // HZ-815: one stored media file of the item's Execute run, for the Task's
  // output cards' <video> and <img>. Members of the item's project only, on
  // the item page's own login; the bytes come from farmd over loopback and
  // are never on a static mount or a public URL. Only a name the current
  // Execute view lists as stored reaches farmd. A Range is passed through,
  // so phones get the 206s they need to play video. Content-Type is the
  // view's whitelisted mime, never farmd's; every file is nosniff and
  // sandboxed, so an SVG cannot run script on this origin.
  fastify.get(
    '/api/items/:id/media/:name',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'name'],
          properties: { id: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1, maxLength: 200 } },
        },
        response: {
          200: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: 'The file, from farmd' } } } },
          206: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: 'The requested bytes' } } } },
          404: ERROR_OBJECT,
          416: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const { id, name } = request.params
      const item = store.getItem(id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const entry = orchestrator.MEDIA_NAME.test(name) ? store.jobMedia(id).find((m) => m.name === name) : null
      if (!entry) return reply.code(404).send({ error: 'no_media' })
      const range = typeof request.headers.range === 'string' ? request.headers.range : undefined
      return streamFarmFile(reply, (signal) => orchestrator.fetchJobMedia(id, item.project_id ?? null, name, { range, signal }), {
        notFound: 'no_media',
        okStatuses: [200, 206],
        passHeaders: ['content-length', 'content-range'],
        onRefused: (res) => {
          if (res.status !== 416) return null
          const unsatisfied = res.headers.get('content-range')
          if (unsatisfied) reply.header('Content-Range', unsatisfied)
          return reply.code(416).send({ error: 'range_not_satisfiable' })
        },
        headers: {
          'Content-Type': orchestrator.MEDIA_MIMES.has(entry.mime) ? entry.mime : 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Disposition': `inline; filename="${name}"`,
          'Cache-Control': 'private, max-age=300',
        },
      })
    },
  )

  // HZ-815, HO-862: one file farmd serves over loopback, streamed to the
  // browser — the media route's and the web-page routes' shared tail, called
  // once the route has checked the name against its own records. A browser
  // that goes away (a phone drops Range requests all the time) stops the farm
  // read. farmd unset or unreachable is 503; its 404 is the route's
  // `notFound`; any other refusal is 503 unless `onRefused` answers it.
  // `headers` are the route's own — never farmd's.
  async function streamFarmFile(reply, fetchFile, { notFound, okStatuses = [200], passHeaders = ['content-length'], onRefused = null, headers = {} }) {
    if (!FARM_URL) return reply.code(503).send({ error: 'farm unavailable' })
    const abort = new AbortController()
    reply.raw.once('close', () => abort.abort())
    let res
    try {
      res = await fetchFile(abort.signal)
    } catch {
      return reply.code(503).send({ error: 'farm unavailable' })
    }
    if (!okStatuses.includes(res.status)) {
      res.body?.cancel().catch(() => {})
      const answered = onRefused?.(res)
      if (answered) return answered
      return res.status === 404 ? reply.code(404).send({ error: notFound }) : reply.code(503).send({ error: 'farm unavailable' })
    }
    for (const header of passHeaders) {
      const value = res.headers.get(header)
      if (value) reply.header(header, value)
    }
    reply.code(res.status)
    for (const [name, value] of Object.entries(headers)) reply.header(name, value)
    return reply.send(res.body ? Readable.fromWeb(res.body) : '')
  }

  // HO-862: an item's web-page visual — the stable artifact link. Members of
  // the item's project only, on the item page's own login; the page comes from
  // farmd over loopback and is never on a static mount. It is served under
  // visualPages.PAGE_CSP: `sandbox allow-scripts` with no allow-same-origin,
  // so the agent's JS runs in an opaque origin and never sees this origin's
  // session, cookies or API. no-store, so a new round shows on reload.
  fastify.get(
    '/api/items/:id/page',
    {
      config: { scope: 'member:item' },
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } },
        response: {
          200: { content: { 'text/html': { schema: { type: 'string', description: "The latest round's page, from farmd" } } } },
          404: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      if (!visualPages.latestPageRound(id)) return reply.code(404).send({ error: 'no_page' })
      return streamFarmFile(reply, (signal) => orchestrator.fetchPageFile(id, 'page.html', { signal }), {
        notFound: 'no_page',
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': visualPages.PAGE_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'private, no-store',
        },
      })
    },
  )

  // HO-862: one recorded round's screenshot of the item's web page. Only a
  // name matching visualPages.SHOT_NAME that a recorded round lists reaches
  // farmd. nosniff and sandboxed like every media file.
  fastify.get(
    '/api/items/:id/page/shots/:name',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'name'],
          properties: { id: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1, maxLength: 200 } },
        },
        response: {
          200: { content: { 'image/png': { schema: { type: 'string', format: 'binary', description: 'The PNG, from farmd' } } } },
          404: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const { id, name } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      if (!visualPages.pageShotRecorded(id, name)) return reply.code(404).send({ error: 'no_shot' })
      return streamFarmFile(reply, (signal) => orchestrator.fetchPageFile(id, name, { signal }), {
        notFound: 'no_shot',
        headers: {
          'Content-Type': 'image/png',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'private, max-age=300',
        },
      })
    },
  )

  // HZ-938: an item's design page — the Horizon page its design sub-step drew
  // (the fallback when the box's design tool cannot run, or its chosen tool).
  // Served exactly like the web-page visual above: members only, from farmd's
  // design slot over loopback, under PAGE_CSP (`sandbox allow-scripts`, no
  // allow-same-origin), so the page's own script runs in an opaque origin
  // with no cookies, session or API. It deliberately ignores the project's
  // visual_pages_enabled switch (visualPages.designPagesAllowed): a box with
  // no design tool must never pause an item over an unrelated switch. A
  // tenant project's page is served the same way (HZ-1119).
  const designPageItem = (id) => {
    const item = store.getItem(id)
    return item && visualPages.designPagesAllowed(item) ? item : null
  }
  fastify.get(
    '/api/items/:id/design-page',
    {
      config: { scope: 'member:item' },
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } },
        response: {
          200: { content: { 'text/html': { schema: { type: 'string', description: "The latest design round's page, from farmd" } } } },
          404: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params
      if (!designPageItem(id)) return reply.code(404).send({ error: 'not_found' })
      if (!visualPages.latestDesignPageRound(id)) return reply.code(404).send({ error: 'no_page' })
      return streamFarmFile(reply, (signal) => orchestrator.fetchPageFile(id, 'page.html', { signal, slot: 'design' }), {
        notFound: 'no_page',
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': visualPages.PAGE_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'private, no-store',
        },
      })
    },
  )

  // HZ-938: one recorded design round's screenshot, like /page/shots/:name.
  fastify.get(
    '/api/items/:id/design-page/shots/:name',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'name'],
          properties: { id: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1, maxLength: 200 } },
        },
        response: {
          200: { content: { 'image/png': { schema: { type: 'string', format: 'binary', description: 'The PNG, from farmd' } } } },
          404: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const { id, name } = request.params
      if (!designPageItem(id)) return reply.code(404).send({ error: 'not_found' })
      if (!visualPages.designPageShotRecorded(id, name)) return reply.code(404).send({ error: 'no_shot' })
      return streamFarmFile(reply, (signal) => orchestrator.fetchPageFile(id, name, { signal, slot: 'design' }), {
        notFound: 'no_shot',
        headers: {
          'Content-Type': 'image/png',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'private, max-age=300',
        },
      })
    },
  )

  // HZ-407: the Execute card's Stop run. Same session gate as pause; the job
  // ends, its running command is recorded stopped and the item pauses. No job
  // running (a second Stop included) is 409 no_job.
  fastify.post(
    '/api/items/:id/job/stop',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const { id } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      const result = await orchestrator.stopJob(id)
      if (!result) return reply.code(409).send({ error: 'no_job' })
      return { ...result, ...actionState(id) }
    },
  )

  // HZ-378: Resume re-dispatches Execute from the first unfinished command
  // (the runner skips passed ones via its state file). A plan edited since
  // approval is a 409 that sends the item back to Run plan for re-approval.
  fastify.post(
    '/api/items/:id/job/resume',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const result = orchestrator.resumeJob(request.params.id)
      if (result.error === 'plan_changed') {
        return reply
          .code(409)
          .send({ error: 'plan_changed', message: 'the run plan changed since it was approved — send it back to Run plan and approve it again' })
      }
      return send(reply, result)
    },
  )

  // HO-842: Re-check and run — after the dispatch re-check refused, re-check
  // the host and, on a pass, resume the same approved plan (orchestrator
  // recheckAndRun). No PIN and no send-back, but only a browser session of a
  // member who may act on the item (the guard's 404 for anyone else), same
  // origin — a token, the test-env login or a cross-site request gets 403. A
  // refused auth writes nothing; every call past it writes one Activity
  // entry with the clicking user's login (their email: the user table has no
  // other login). A plain Resume stays open: refuseUnapprovedRun still
  // re-checks the host before it dispatches.
  const RECHECK_RUN_ERRORS = {
    not_task: [409, 'Re-check and run is only for Task items'],
    already_running: [409, 'a run for this item is queued or in flight'],
    nothing_to_resume: [409, 'the item is not at Execute'],
    plan_changed: [409, 'the run plan changed since it was approved — approve it again before re-running'],
    prerequisites_unmet: [409, 'the host still misses what the run plan needs — zero commands run'],
    recheck_unavailable: [502, 'the farm could not run the re-check — zero commands run'],
    not_found: [404, 'no such item'],
  }
  fastify.post(
    '/api/items/:id/job/recheck-run',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 502: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    async (request, reply) => {
      if (!requireSession(request, reply)) return
      const origin = sameOrigin(request)
      if (origin !== 'ok') return reply.code(403).send({ error: origin === 'refused' ? 'cross_site_refused' : 'csrf_required' })
      const { id } = request.params
      const result = await orchestrator.recheckAndRun(id, { actor: actorOf(request), login: request.user.email })
      if (result.error) {
        const [status, message] = Object.hasOwn(RECHECK_RUN_ERRORS, result.error) ? RECHECK_RUN_ERRORS[result.error] : [409, result.error]
        return reply.code(status).send({ error: result.error, message, ...(result.unmet ? { unmet: result.unmet } : {}) })
      }
      return { ...result, ...actionState(id) }
    },
  )

  // HO-843: the owner patches one command of a Task's run plan — at Execute
  // with no job running, or at Approve the run. A signed-in human only (no
  // token, WhatsApp or Autopilot); no PIN here, because the patched command
  // needs the PIN at Approve the run. The item goes back to Run plan, where
  // the patch is re-checked before any Approve card appears. A command that
  // looks like a literal secret is refused with the shape names only.
  const PATCH_ERRORS = { bad_patch: 400, no_change: 400, literal_secret: 400, not_found: 404 }
  fastify.post(
    '/api/items/:id/run-plan/patch',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['from', 'planHash', 'index', 'command'],
          propertyNames: { enum: ['from', 'planHash', 'index', 'command'] },
          properties: {
            from: { type: 'string', minLength: 1, maxLength: 80 },
            planHash: { type: 'string', minLength: 1, maxLength: 128 },
            index: { type: 'integer', minimum: 0 },
            command: { type: 'string', minLength: 1, maxLength: 2000 },
          },
        },
        response: {
          200: { ...OK_OBJECT, description: '`{ ok, mode, commandIndex, patchedHash, item }` — mode `command` or `full`.' },
          400: ERROR_OBJECT,
          403: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
        },
        security: SESSION_SECURITY,
      },
    },
    (request, reply) => {
      if (!requireHumanSession(request, reply)) return
      const { from, planHash, index, command } = request.body
      const result = store.patchRunPlan(request.params.id, { from, planHash, index, command }, actorOf(request))
      if (result.error) return reply.code(Object.hasOwn(PATCH_ERRORS, result.error) ? PATCH_ERRORS[result.error] : 409).send(result)
      return reply.send({ ...result, ...actionState(request.params.id, { restart: true }) })
    },
  )

  // The create route's tracker path, shared with the Agent screen's Plan
  // create (HZ-993): files the issue on the chosen repo's tracker — GitHub,
  // or an sl repo's Tasks — and records it. `connected` is the repos the item
  // may go to. Resolves { status, body }, the route's answer.
  // HZ-1045: `ui` files it with the `ui` label; no label, no issue.
  async function fileTrackedItem(connected, { title, outcome, metric, guardrails, priority, repo, kind, scopeRepos, ui = false }) {
    const target = repo
      ? connected.find((r) => r.repo === repo) || null
      : connected.length === 1
        ? connected[0]
        : null
    if (!target) {
      return { status: 400, body: { error: 'Pick which of the enabled projects’ repositories this work item belongs to' } }
    }
    const strayRepo = scopeRepos?.find((r) => !connected.some((c) => c.repo === r && c.project_id === target.project_id))
    if (strayRepo) return { status: 400, body: { error: 'scope_repo_not_in_project', repo: strayRepo } }
    // HO-879, narrowed by HO-875: an sl repo's tracker is farmd's Task
    // routes, so with no farm configured it has none — refused, and never
    // filed on GitHub.
    if (store.findRepo(target.repo)?.backend === 'sl' && !FARM_URL) return { status: 400, body: { error: 'backend_unsupported' } }
    let ghIssue
    try {
      ghIssue = await forRepo(target.repo).tracker.createIssue(target.repo, { title, outcome, metric, guardrails, priority, kind, ...(ui ? { ui: true } : {}) })
    } catch (err) {
      return { status: 502, body: { error: err.message } }
    }
    // HO-875: recorded and looked up, not built by hand — an sl item's id
    // comes from its prefix's sequence and its Task number is task_id.
    const created = store.recordFiled(ghIssue, target.repo)
    const id = created?.id ?? `${target.prefix}-${ghIssue.number}`
    if (scopeRepos) store.setScopeRepos(id, scopeRepos)
    return {
      status: 200,
      body: {
        ok: true,
        id,
        issue: created ? created.issue : ghIssue.number,
        url: ghIssue.html_url,
        ...(created?.task_id != null ? { task_id: Number(created.task_id) } : {}),
      },
    }
  }

  // Create a work item. With GitHub connected this creates the issue there
  // (GitHub stays the source of truth) and ingests it; in demo mode it creates
  // a local item. Title, outcome and success metric are the bot farm's minimum
  // intake requirements — enforced here, not just in the UI.
  fastify.post(
    '/api/items',
    {
      config: { scope: 'member:repo' },
      schema: {
        body: {
          type: 'object',
          required: ['title', 'outcome', 'metric'],
          properties: {
            ...ITEM_BODY_PROPERTIES,
            priority: PRIORITY_PROPERTY,
            // HZ-209: the WhatsApp wizard names the project when more than one
            // is enabled, rather than falling back to the active one.
            projectId: { type: 'integer' },
            // HZ-382: checked against the domain's kinds in the handler, not an
            // enum here, so there is no second list of kinds.
            kind: { type: 'string' },
            // HZ-447: a Plan's repo scope, all in the target repo's project.
            // Omitted means every repo in that project.
            scopeRepos: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              uniqueItems: true,
              items: { type: 'string', pattern: '^[\\w.-]+/[\\w.-]+$' },
            },
            // HZ-1045: the New item form's "Changes screens (UI work)" box.
            ui: { type: 'boolean' },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 502: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const { title, outcome, metric, guardrails = '', priority = DEFAULT_PRIORITY, repo, projectId, kind = 'change', scopeRepos, ui = false } = request.body
      // Before any project check or GitHub call, so a bad kind never leaves an
      // orphan issue behind.
      if (!isItemKind(kind)) return reply.code(400).send({ error: 'unknown_item_kind' })
      if (scopeRepos !== undefined && kind !== 'plan') return reply.code(400).send({ error: 'scope_repos_plan_only' })
      // New work goes into an enabled project's repository (HZ-208); a named
      // project (HZ-209) must exist and be enabled and narrows the choice to
      // its own repositories — a disabled project is never acted on.
      if (projectId != null) {
        const named = store.listProjects().find((p) => p.id === projectId)
        if (!named?.enabled) return reply.code(400).send({ error: 'project_not_enabled' })
      }
      const connected = store
        .listRepos()
        .filter((r) => store.isProjectEnabled(r.project_id) && (projectId == null || r.project_id === projectId))
      if (repo && !connected.some((r) => r.repo === repo) && store.findRepo(repo)) {
        return reply.code(400).send({ error: 'That repository’s project is disabled' })
      }
      if (connected.length > 0) {
        const filed = await fileTrackedItem(connected, { title, outcome, metric, guardrails, priority, repo, kind, scopeRepos, ui })
        return reply.code(filed.status).send(filed.body)
      }
      if (scopeRepos) return reply.code(400).send({ error: 'scope_repo_not_in_project', repo: scopeRepos[0] })
      if (store.listRepos().length > 0) {
        return reply.code(400).send({ error: 'No enabled project has a connected repository — add one in Admin' })
      }
      const id = store.createLocalItem({ title, outcome, metric, guardrails, priority, kind, ui })
      return { ok: true, id }
    },
  )

  // The body for a performGateApproval {error, status} result. `premerge`
  // tells the UI the failure is the pre-merge check's — the reason is in the
  // activity log, so it must not open the PR on GitHub as if GitHub refused.
  // HZ-685: `narrowing` marks a refusal for an unfiled follow-up.
  // HZ-991: a refused Approve & file subset names its draft and what it needs.
  const gateFailureBody = (result) =>
    result.premerge
      ? { error: result.error, premerge: true }
      : result.narrowing
        ? { error: result.error, narrowing: true }
        : result.subset
          ? { error: result.error, draft: result.draft, ...(result.needs ? { needs: result.needs } : {}), message: result.message }
          : { error: result.error }

  // HZ-822: a PR merged on GitHub ends its item's pre-merge check. The row is
  // marked superseded first (its token rotated, so the run's late writes match
  // nothing and the gate's lock is free at once), then the run's own recorded
  // process group is stopped — only when a row for exactly that PR moved.
  forKind('github').review.setPrMergedListener((itemId, pr) => {
    if (!store.supersedePremerge(itemId, pr)) return
    store.addEvent(itemId, {
      who: 'Horizon',
      text: `stopped the pre-merge check — PR #${pr} was merged on GitHub`,
      color: '#2A2A2E',
      initials: 'HZ',
    })
    premerge
      .interruptRun(itemId, { cause: 'pr_merged', pr, graceMs: 1000 })
      .catch((err) => fastify.log.warn(`could not stop pre-merge for ${itemId}: ${err.message}`))
  })

  // HZ-183: test-merge the PR head into the current base tip and run the
  // repo's checks there (server/src/premerge.js -> farm/premerge.py) before
  // the merge call. Resolves { headSha } when the merge may proceed with
  // exactly that head, or a performGateApproval error result. Every
  // inconclusive outcome blocks: this can only stop a merge, never make one.
  //
  // HZ-216: `token` is the item's premerge gate_action claim. Each error result
  // also carries `outcome` — what that row finishes as — which the routes do
  // not send (gateFailureBody picks error and premerge only).
  //
  // HZ-822: { superseded: true } when the PR merged on GitHub meanwhile.
  async function preMergeChecks(id, item, token) {
    const blocked = (text, error, outcome = { state: 'blocked', reason: error }) => {
      store.addEvent(id, {
        who: 'Horizon',
        text: `PR #${item.pr} is not merged and the gate stays open — ${text}`,
        color: '#9C333E',
        initials: 'HZ',
      })
      store.notifyChange()
      return { error, status: 502, premerge: true, outcome }
    }
    let head
    let baseSha
    try {
      head = await forRepo(item.repo).review.getPrHead(item)
      baseSha = await forRepo(item.repo).vcs.getBranchSha(item.repo, head.baseRef)
    } catch (err) {
      const error = `pre-merge check failed: ${err.message}`
      return blocked(`could not read the PR to test-merge it: ${err.message}`, error, { state: 'failed', reason: error })
    }
    // HZ-257: the test-merge would be the head itself, and the farm's own
    // checks already passed on exactly that head — no run, same merge pin.
    // A skip saves the whole 10–15 minute pre-merge run (HZ-468).
    const skip = await tryPreMergeSkip(item, head, baseSha)
    if (skip.pass) {
      const { pass } = skip
      store.setGateActionDetail(id, 'premerge', token, `checks already passed on ${pass.sha}, main unchanged`)
      store.addEvent(id, {
        who: 'Horizon',
        text: `pre-merge skipped: ${head.baseRef} unchanged since checks at ${pass.sha}. PR #${item.pr}'s checks passed on that head (${pass.source}, finished ${pass.finishedAt}) and ${head.baseRef} ${baseSha.slice(0, 12)} is already in it, so a test-merge would re-test the same commit`,
        color: '#0E6E74',
        initials: 'HZ',
      })
      store.notifyChange()
      return { headSha: pass.sha, skipped: true }
    }
    // HZ-822: merged on GitHub while the PR was read — no run starts. No
    // await lies between here and the run being tracked for interruptRun.
    if (store.premergeSuperseded(id, token)) return { superseded: true }
    store.setGateActionDetail(id, 'premerge', token, `running checks on ${head.baseRef} + PR #${item.pr}`)
    // Logged and pushed BEFORE the run: it takes minutes, and the human must
    // see that something is happening rather than click Accept again. HZ-468:
    // a refused skip says why, so the runs that still happen can be explained.
    store.addEvent(id, {
      who: 'Horizon',
      text: `running the repo's checks on a test-merge of ${head.baseRef} + PR #${item.pr} before merging — this takes a few minutes, don't click Accept again${skip.reason ? ` (no skip: ${skip.reason})` : ''}`,
      color: '#DFA200',
      initials: 'HZ',
    })
    store.notifyChange()
    let result
    try {
      result = await premerge.runPreMergeChecks(item, {
        headSha: head.sha,
        baseSha,
        timeoutMs: PREMERGE_CHECK_TIMEOUT_MS,
        // HZ-585: the wait for a capacity slot has its own cap; the checks'
        // PREMERGE_CHECK_TIMEOUT_MS starts once the slot is held.
        queueTimeoutMs: PREMERGE_QUEUE_TIMEOUT_MS,
        // HZ-245: the repo's Admin-configured check commands, read now and
        // passed as argv, never env (see premerge.js). HZ-304: null means none
        // — the run fails by name unless checksWaiver excuses this item.
        checkCommands: store.getRepoCheckCommands(item.repo),
        checksWaiver: orchestrator.checksWaiverFor(item),
        // HZ-494: this repo's test-login env file — a path; the farm reads it.
        testEnvFile: store.getRepoTestEnvFile(item.repo),
        // HZ-227: a run queued behind the check-slot limiter (farm/check_slots.py)
        // says so, rather than looking stuck. The token guard in
        // setGateActionDetail drops an event that lands after the row finished.
        // HZ-571: and a run the memory gate holds names the free memory.
        // HZ-585: 'held' starts the checks' clock, so the gate's lease restarts
        // with it; the detail is left alone ('granted' already said so, and a
        // run that never queued keeps "running checks on ...").
        onSlot: (name, event) => {
          if (name === 'held') {
            store.renewGateActionLease(id, 'premerge', token, PREMERGE_CHECK_TIMEOUT_MS)
            return
          }
          store.setGateActionDetail(id, 'premerge', token, premerge.slotDetail(name, event))
        },
      })
    } catch (err) {
      // The runner promises never to reject; if it does, that is a crash, and
      // a crash blocks — fail closed, as for every other inconclusive result.
      result = { ok: false, reason: 'crash', detail: err.message, head_sha: head.sha, base_sha: baseSha }
    }
    // HZ-327: the run's flakes and per-test results, whatever its outcome —
    // recorded here because premerge.js stays database-free, and taken off the
    // result, which nothing below reads them from.
    const { flakes, test_runs: testRuns, ...report } = result
    checkFlakes.recordFlakes({ itemId: id, source: 'premerge', flakes })
    testResults.recordTestRuns({ itemId: id, source: 'premerge', testRuns })
    result = report
    // HZ-822: stopped for, or finished after, a merge on GitHub — no verdict
    // to act on, and no "not merged" event for a PR that is.
    if (result.reason === 'superseded' || store.premergeSuperseded(id, token)) return { superseded: true }
    if (!result.ok) {
      const error =
        result.reason === 'checks_failed'
          ? `pre-merge checks failed: ${result.failing_check}`
          : `pre-merge checks blocked the merge (${result.reason})`
      // blocked: the checks answered no; timed_out / failed: they gave no
      // answer. Only the check's name reaches the gate — never its output.
      const outcome =
        result.reason === 'checks_failed' || result.reason === 'merge_conflict'
          ? { state: 'blocked', reason: error, failingCheck: result.failing_check || null }
          : result.reason === 'timed_out'
            ? { state: 'timed_out', reason: `pre-merge checks did not finish: ${result.detail || 'timed out'}` }
            : // HZ-585: the checks never started — no slot, or no memory, in time.
              result.reason === 'slot_wait_expired' || result.reason === 'memory_wait_expired'
              ? { state: 'timed_out', reason: `pre-merge checks did not start: ${result.detail || result.reason}` }
              : { state: 'failed', reason: error }
      return blocked(premerge.describeFailure(result), error, outcome)
    }
    // The checks proved base_sha + head_sha. If the base moved meanwhile, the
    // squash would land on a main nobody tested — the HZ-154 x HZ-156 window.
    // Same source (GitHub) as the sha the check was given.
    let baseNow
    try {
      baseNow = await forRepo(item.repo).vcs.getBranchSha(item.repo, head.baseRef)
    } catch (err) {
      const error = `pre-merge check failed: ${err.message}`
      return blocked(`could not re-read ${head.baseRef} after the checks: ${err.message}`, error, { state: 'failed', reason: error })
    }
    if (baseNow !== result.base_sha) {
      return blocked(
        `${head.baseRef} moved from ${result.base_sha.slice(0, 12)} to ${baseNow.slice(0, 12)} while the checks ran, so the test-merge no longer matches what would land — click Accept again to re-test`,
        `${head.baseRef} moved while the pre-merge checks ran — click Accept again`,
      )
    }
    store.addEvent(id, {
      who: 'Horizon',
      text: `pre-merge checks passed on the test-merge of ${head.baseRef} ${result.base_sha.slice(0, 12)} + PR head ${result.head_sha.slice(0, 12)} (${result.note || 'green'})`,
      color: '#0E6E74',
      initials: 'HZ',
    })
    return { headSha: result.head_sha }
  }

  // HZ-257: { pass: { sha, finishedAt, source } } when pre-merge may be
  // skipped — a fresh check_pass row for exactly this repo, item and head sha,
  // the base tip already an ancestor of that head, and the base still there on
  // a re-read. Otherwise { reason } (HZ-468), a fixed phrase plus at most a
  // sha, empty when skipping is switched off. Never throws: any doubt (no row,
  // a malformed row, a git or API error, a moved base) refuses, which runs
  // pre-merge exactly as before. The local lookup goes first, so an item with
  // no record never calls GitHub here.
  async function tryPreMergeSkip(item, head, baseSha) {
    if (!PREMERGE_SKIP_ENABLED) return { reason: '' }
    try {
      const lookup = { repo: item.repo, itemId: item.id, sha: head.sha }
      const pass = store.findCheckPass({ ...lookup, maxAgeMs: PREMERGE_SKIP_MAX_AGE_MS })
      if (!pass) {
        // Only on a miss: one more indexed row read, with no age limit, to tell
        // the 24h cap apart from no record at all.
        const stale = store.findCheckPass({ ...lookup, maxAgeMs: Date.now() })
        return stale
          ? { reason: `check record older than ${PREMERGE_SKIP_MAX_AGE_MS / (60 * 60 * 1000)}h` }
          : { reason: `no green check record for head ${head.sha.slice(0, 12)}` }
      }
      if (pass.sha !== head.sha) return { reason: `no green check record for head ${head.sha.slice(0, 12)}` }
      if (!/^[0-9a-f]{40}$/.test(head.sha) || !Number.isFinite(Date.parse(pass.finishedAt))) {
        return { reason: 'malformed check record' }
      }
      // HZ-406: a pass recorded beside a failed branch run (before HZ-406
      // made that a failure, or by any path that missed it) is never used.
      if (store.latestBranchRunFailed(item.id)) return { reason: 'newest branch run failed' }
      const { vcs } = forRepo(item.repo)
      if ((await vcs.isAncestor(item.repo, baseSha, head.sha)) !== true) return { reason: `${head.baseRef} moved since checks` }
      if ((await vcs.getBranchSha(item.repo, head.baseRef)) !== baseSha) {
        return { reason: `${head.baseRef} moved during the skip check` }
      }
      return { pass }
    } catch (err) {
      // The error's text goes to the server log only, never into the event.
      fastify.log.warn(`pre-merge skip not used for ${item.id}: ${err.message}`)
      return { reason: 'skip check errored' }
    }
  }

  // HO-877: the sl half of Accept, inside the premerge claim `token`. Lands
  // the pinned diff through the backend's vcs.land, which checks the claim,
  // the gate, landed_hash and the diff's review status before any land
  // request. Resolves { outcome } — what the claim finishes as — plus
  // { error, status } when the gate must stay open. A refusal is 409 with
  // its reason on the item; a refusal that only means "not Accepted yet" is
  // recorded so caretakerAccept.js waits on it rather than stopping.
  // HO-890: the approved screens are read, and promoted after the land,
  // through the item's Artifact port, as for GitHub.
  async function acceptSl(id, item, token) {
    const say = (text, color) => store.addEvent(id, { who: 'Horizon', text, color, initials: 'HZ' })
    const failed = (text, error) => {
      say(`${text} — the gate stays open`, '#9C333E')
      store.notifyChange()
      return { error, status: 502, outcome: { state: 'failed', reason: error } }
    }
    // HZ-510: only the screens approved at this gate reach the baseline.
    const approvals = await screenshots.mergeApprovals(item)
    let landed
    try {
      landed = await forRepo(item.repo).vcs.land(item, {
        claim: { token },
        log: fastify.log,
        checkCommands: store.getRepoCheckCommands(item.repo),
        checksWaiver: orchestrator.checksWaiverFor(item),
        testEnvFile: store.getRepoTestEnvFile(item.repo),
      })
    } catch (err) {
      return failed(`could not land ${item.diff_id ?? 'the diff'}: ${err.message}`, `land failed: ${err.message}`)
    }
    const diff = landed?.diff ?? item.diff_id ?? 'the diff'
    if (landed?.refused) {
      const { code, reason } = landed.refused
      say(`did not land ${diff}: ${reason}. The gate stays open.`, '#9C333E')
      store.notifyChange()
      return { error: `did not land ${diff}: ${reason}`, status: 409, premerge: true, outcome: { state: 'blocked', reason: `${code}: ${reason}` } }
    }
    // backends/sl/vcs.js always names the landed commit; the VCS port allows
    // a land that resolves { hash: null }, which records none.
    const hash = typeof landed?.hash === 'string' && landed.hash.trim() ? landed.hash : null
    // The landed hash first: it is what makes every later Accept a no-op. A
    // failure here leaves the claim failed and nothing marked merged; the next
    // Accept finds the commit through farmd's status and records it, unpushed.
    if (hash) {
      try {
        store.markLanded(id, hash)
      } catch (err) {
        return failed(`landed ${diff} as ${hash.slice(0, 12)} but could not record it: ${err.message}`, `land not recorded: ${err.message}`)
      }
    }
    const as = hash ? ` as ${hash.slice(0, 12)}` : ''
    say(landed?.alreadyLanded ? `recorded landed ${diff}${as} (already on master — nothing pushed)` : `landed ${diff}${as}`, '#0E6E74')
    // HZ-467: the code is on main — dependents' implement may start. A second
    // call (merged_at already set) is a no-op.
    store.markMerged(id)
    // HO-890: best-effort, as for GitHub — a failure is logged and the land counts.
    await Promise.resolve()
      .then(() => forRepo(item.repo).artifacts.promoteArtifacts(item, approvals, { log: fastify.log }))
      .catch((err) => fastify.log.warn(`baseline promotion failed for ${item.id}: ${err?.message ?? err}`))
    return { outcome: { state: 'merged' } }
  }

  // Shared by the session/gate-PIN browser route, the WhatsApp-concierge
  // route and the WhatsApp poll vote below — same merge/close/approve
  // sequence, only the actor label and the auth check at the call site
  // differ. Returns either a store.js-shaped result ({ok:true} /
  // HZ-360's {ok:true, held:true, latestEnd} while a deploy drains /
  // {error:'not_found'|'not_at_gate'|'stale_step'}) or {error, status} for a
  // pre-merge/merge/close failure (502) or a pre-merge check already running
  // (409), which the routes send with that status.
  //
  // HZ-384: `human` is { proof, planHash, runner } from the browser route only. A
  // humanOnly gate refused for want of the proof comes back as a 403.
  // HZ-541: and goldenHash, so a first gate with golden cases refuses every
  // other approver (store.approveGate). HZ-642: and filedAutopilot, Approve &
  // file's Autopilot choice for the items it files. HO-852: and designRunId or
  // designSkipReason, the first gate's design canvas or why there is none.
  // HZ-991: and filedSubset, the drafts Approve & file files now.
  //
  // HZ-822: { ok: true, superseded: true } when the PR was merged on GitHub
  // while its pre-merge check was queued or running: the code was accepted
  // there (handlePrStateChange already moved the gate), so this neither
  // merges, closes the issue nor approves — and answers at once.
  async function performGateApproval(id, stepIndex, notes, actor = 'You', human = {}) {
    // Accepting the code means merging its PR — the gate does not advance if
    // the pre-merge checks or the merge fail, and the reason is logged to the
    // item's activity.
    // HO-880: an imported item is read-only — refused before anything runs
    // (no merge, no issue close, no event), whoever approves.
    if (isImportedItem(id)) return { error: IMPORTED_ITEM_ERROR, status: 409 }
    const item = store.getItem(id)
    // HZ-685: an outcome or metric narrowed to "Deferred to a follow-up item"
    // passes a filing gate only with that follow-up filed and linked (or
    // proposed, so this approval files it below). Nothing else is checked.
    if (item && item.cursor === stepIndex && split.FILING_GATES.includes(stepIndex)) {
      const narrowing = narrowingStatus(item)
      if (!narrowing.ok) {
        store.addEvent(id, {
          who: 'Horizon',
          text: `could not approve: ${narrowing.reason} — file the follow-up and link it, or remove the deferred line; the gate stays open`,
          color: '#9C333E',
          initials: 'HZ',
        })
        store.notifyChange()
        return { error: narrowing.reason, status: 409, narrowing: true }
      }
    }
    // HZ-991: Approve & file's chosen subset. The drafts it holds are worked
    // out now, so a refused subset writes nothing, and stored with the
    // approval. `filedSubset` comes from the browser route only; without it
    // every in-scope draft files.
    if (item && item.cursor === stepIndex && stepIndex === APPROVE_FILE_GATE_INDEX) {
      const filedSubset = Array.isArray(human.filedSubset) ? human.filedSubset : null
      const planned = holdPlan(item, filedSubset)
      if (planned.error) return { ...planned, status: 400, subset: true }
      human = { ...human, filedSubset, holds: planned.holds }
    }
    // HO-877: an sl item's Accept lands its pinned diff (work_item.diff_id)
    // through farmd — forRepo(item.repo).vcs.land, backends/sl/vcs.js — inside
    // the same premerge claim GitHub's merge holds below. No pre-merge run here:
    // farmd's land runs the sl test rebase itself, and preMergeChecks reads a
    // GitHub PR and runs farm/premerge.py. The GitHub branch is its `else`, so
    // it never runs for an sl repo's item — not even one carrying a PR number —
    // and an sl item never passes Accept without a land.
    if (item && item.cursor === stepIndex && STEPS[stepIndex]?.label === 'Accept the code' && item.repo && backendOf(item.repo) === 'sl') {
      // heldAccept keeps a PR number per hold, so an sl Accept is refused, not
      // held, while a self-deploy drains — and nothing lands meanwhile.
      if (deployDrain.isDeployBlocked()) {
        return { error: 'Horizon is deploying — press Accept again once the deploy ends', status: 409, premerge: true }
      }
      const claim = store.claimGateAction(id, 'premerge', {
        detail: `reading ${item.diff_id ?? 'the diff'}`,
        timeoutMs: PREMERGE_QUEUE_TIMEOUT_MS,
      })
      if (!claim) {
        const running = store.getGateAction(id, 'premerge')
        const orphaned = running?.startedBeforeRestart
          ? ` (it started before the server restarted — the gate re-opens by ${running.deadline})`
          : ''
        return { error: `a land is already running for this item — wait for it to finish${orphaned}`, status: 409, premerge: true }
      }
      let outcome = { state: 'failed', reason: 'the land stopped unexpectedly' }
      try {
        const landed = await acceptSl(id, item, claim.token)
        outcome = landed.outcome
        if (landed.error) return landed
      } finally {
        store.finishGateAction(id, 'premerge', claim.token, outcome)
      }
    } else if (
      item &&
      item.cursor === stepIndex &&
      STEPS[stepIndex]?.label === 'Accept the code' &&
      item.pr != null &&
      item.repo
    ) {
      // HZ-216: the item's premerge gate_action row is the lock — a fast 409
      // for the double click, from any tab or WhatsApp, that also holds across
      // a restart (farm/premerge.py's per-item file lock is the other mutex).
      // The same row is what every client shows while the run goes.
      //
      // HZ-250: no new run while a self-deploy drains. Checked in the same
      // tick as the claim, so a run either is held or is in the drain's list.
      // HZ-360: held, not refused — heldAccept.js presses this Approve once
      // the block lifts. Its release calls back in here, so this check is
      // also the backstop that nothing merges while blocked.
      if (deployDrain.isDeployBlocked()) return heldAccept.hold(item, stepIndex, notes, actor)
      // HZ-585: the lease first covers the wait for a capacity slot; the run's
      // 'held' event restarts it at PREMERGE_CHECK_TIMEOUT_MS (onSlot above).
      const claim = store.claimGateAction(id, 'premerge', {
        detail: `reading PR #${item.pr}`,
        timeoutMs: PREMERGE_QUEUE_TIMEOUT_MS,
      })
      if (!claim) {
        const running = store.getGateAction(id, 'premerge')
        const orphaned = running?.startedBeforeRestart
          ? ` (they started before the server restarted — the gate re-opens by ${running.deadline})`
          : ''
        return { error: `pre-merge checks are already running for this item — wait for them to finish${orphaned}`, status: 409, premerge: true }
      }
      let outcome = { state: 'failed', reason: 'pre-merge checks stopped unexpectedly' }
      try {
        const gate = await preMergeChecks(id, item, claim.token)
        if (gate.superseded) {
          outcome = { state: 'superseded', reason: store.PR_MERGED_REASON }
          return { ok: true, superseded: true }
        }
        if (gate.error) {
          outcome = gate.outcome
          return gate
        }
        // HZ-257: a skipped run keeps its "checks already passed on <sha>"
        // detail through to merged — don't overwrite it here.
        if (!gate.skipped) store.setGateActionDetail(id, 'premerge', claim.token, `checks passed, merging PR #${item.pr}`)
        try {
          // HZ-510: only the screens approved at this gate reach e2e-baseline.
          const approvals = await screenshots.mergeApprovals(item)
          // HZ-822: the last look before the merge call — a skip, or a pass
          // that landed just before the stop, must not merge a merged PR.
          if (store.premergeSuperseded(id, claim.token)) {
            outcome = { state: 'superseded', reason: store.PR_MERGED_REASON }
            return { ok: true, superseded: true }
          }
          // HO-872: the backend's land — for GitHub, mergePr unchanged. Only
          // here, inside the premerge claim and after the re-check above.
          // HO-890: no `approvals` here, so GitHub's land (mergePr) does not
          // promote; the promotion runs once, below, through the Artifact port.
          const landed = await forRepo(item.repo).vcs.land(item, { sha: gate.headSha, log: fastify.log })
          // HO-890: the backend's promotion of the approved screens into its
          // baseline — only after a land that succeeded. Best-effort, as it was
          // inside mergePr: a failure (thrown or rejected) is logged and the
          // merge still counts.
          await Promise.resolve()
            .then(() => forRepo(item.repo).artifacts.promoteArtifacts(item, approvals, { log: fastify.log }))
            .catch((err) => fastify.log.warn(`baseline promotion failed for ${item.id}: ${err?.message ?? err}`))
          outcome = { state: 'merged' }
          store.addEvent(id, {
            who: 'Horizon',
            text: `merged PR #${item.pr} (squash) and deleted the work branch`,
            color: '#0E6E74',
            initials: 'HZ',
          })
          // HZ-467: the code is on main — dependents' implement may start.
          store.markMerged(id)
          // HO-872: a backend that names the landed commit records it, once.
          // GitHub's land resolves no hash, so its items keep landed_hash NULL.
          if (typeof landed?.hash === 'string' && landed.hash.trim()) store.markLanded(id, landed.hash)
        } catch (err) {
          store.addEvent(id, {
            who: 'Horizon',
            text: `could not merge PR #${item.pr}: ${err.message} — the gate stays open`,
            color: '#9C333E',
            initials: 'HZ',
          })
          store.notifyChange()
          outcome = { state: 'failed', reason: `merge failed: ${err.message}` }
          return { error: `merge failed: ${err.message}`, status: 502 }
        }
      } finally {
        store.finishGateAction(id, 'premerge', claim.token, outcome)
      }
    }
    // The final gate closes the GitHub issue (with a summary comment) so the
    // issue state and the board state can't drift. No close, no gate.
    // HZ-493: "final" is the item kind's own last step row, never a label —
    // an open issue on a closed item makes the sync reopen it from step 0.
    let closedTracker = false
    if (
      item &&
      item.cursor === stepIndex &&
      stepIndex === endIndex(itemKindOf(item)) - 1 &&
      hasTrackerRef(item) &&
      item.repo
    ) {
      // HO-875: an sl item closes its Task through farmd (the error already
      // reads "Task close failed: …"); a GitHub item, its issue, as before.
      const onGithub = hasGithubIssue(item)
      try {
        await forItem(item).tracker.closeIssueWithSummary(item)
        closedTracker = true
        store.addEvent(id, {
          who: 'Horizon',
          text: `closed ${trackerRefText(item)}${onGithub ? ' on GitHub' : ''} with a summary`,
          color: '#0E6E74',
          initials: 'HZ',
        })
      } catch (err) {
        store.addEvent(id, {
          who: 'Horizon',
          text: `could not close ${trackerRefText(item)}: ${err.message} — the gate stays open`,
          color: '#9C333E',
          initials: 'HZ',
        })
        store.notifyChange()
        return { error: onGithub ? `issue close failed: ${err.message}` : err.message, status: 502 }
      }
    }
    // HZ-313: approving the design files the split its plan proposed, before
    // the gate moves — the close-issue pattern above: no filing, no gate.
    // Every approver (browser, WhatsApp, Autopilot) comes through here.
    // HZ-685: so does Review before execution, for a same-repo follow-up.
    if (item && item.cursor === stepIndex && split.FILING_GATES.includes(stepIndex)) {
      const filed = await split.fileApprovedSplit(item, actor)
      if (filed.error) return filed
    }
    const result = store.approveGate(id, stepIndex, notes, actor, human)
    if (result.error === 'human_pin_required') return { ...result, status: 403 }
    // HZ-921: the closed item's Effort & cost stats comment. Not awaited and
    // never rejects, so it can't block or undo the close.
    if (!result.error && closedTracker) queueItemStats(store.getItem(id), trackerOf, fastify.log)
    // Approval notes are decisions — mirror them onto the issue thread.
    if (!result.error && notes && item?.repo && hasTrackerRef(item)) {
      forItem(item)
        .tracker.postIssueComment(
          item,
          `### ✅ Gate approved — ${STEPS[stepIndex].label}\n\n> ${notes}\n\n_${actor} · [open in Horizon](${UI_URL}/${id.toLowerCase()}) · posted by Horizon_`,
        )
        .catch(() => {})
    }
    return result
  }

  // The /reject body, moved out unchanged (HZ-271) so every send-back — the
  // browser, the WhatsApp poll vote and the Autopilot caretaker — runs it.
  // HZ-540: targetSubstepId sends it back to that sub-step of targetStepIndex.
  // HZ-710: `proof` is the gate PIN's, from the browser only — it alone
  // releases a rule block.
  function performSendBack(id, { target, feedback, targetStepIndex, targetSubstepId, proof = null } = {}, actor = 'You') {
    return store.requestChanges(id, target, feedback, actor, targetStepIndex ?? null, targetSubstepId ?? null, { proof })
  }

  // HZ-271: THE one approve and the one send-back. Every route below calls
  // these through this object, looked up at call time, and caretakerActor.js
  // is handed the same object (server.js) rather than importing anything that
  // can act — so the caretaker runs exactly the checks a human click runs
  // (gate state, review-cycle cap, step status), minus only the route's
  // humanAuthorized() wrapper. Decorated so server.js and the tests reach it.
  // HZ-272: resolveConflicts is the Resolve-conflicts button's run, for the
  // caretaker at Accept the code (caretakerAccept.js).
  // HZ-709: a gate route's :step — the step's key, or (deprecated for one
  // release) its position, which still works and logs one deprecation line.
  // The record keeps its position, so the key is turned into one here, at the
  // boundary. Answers 404 unknown_step / 409 wrong_kind itself and returns
  // null; otherwise the position to hand on.
  function gateStepOf(request, reply, route) {
    const { id, step } = request.params
    const item = store.getItem(id)
    const ref = resolveStepRef(step, item ? itemKindOf(item) : null)
    if (ref.error) {
      reply.code(ref.error === 'unknown_step' ? 404 : 409).send({ error: ref.error })
      return null
    }
    if (ref.deprecated) request.log.warn(`deprecated: numeric step ref route=${route} item=${id} step=${step}`)
    return ref.index
  }

  const gateActions = {
    approve: (id, stepIndex, notes, actor, human) => performGateApproval(id, stepIndex, notes, actor, human),
    sendBack: (id, opts, actor) => performSendBack(id, opts, actor),
    resolveConflicts: (id, actor, opts) => orchestrator.resolveConflicts(id, actor, opts),
  }
  fastify.decorate('gateActions', gateActions)

  // HZ-712: the old move routes (approve, reject, forward to Accept, restart
  // phase) answer 410 naming POST /api/items/:id/move — see retiredRoutes.js.
  registerRetiredMoveRoutes(fastify)

  // WhatsApp-concierge leg of gate approval (HZ-15, re-secured by HZ-140).
  //
  // This route used to be guarded by farmAuthorized() — the same
  // FARM_SHARED_SECRET that farm/tmux_mgr.py forwarded into every agent
  // session — and it trusted the `sender` string the caller supplied, with
  // the approver allowlist living farm-side where a forged call simply never
  // ran it. Any agent with Bash could therefore approve its own gate.
  //
  // Now it proves its own origin, in three checks that all run BEFORE
  // performGateApproval, so a rejected call leaves the cursor, the
  // gate_decision rows and the event log untouched:
  //
  //   503  no WA_APPROVAL_SECRET on this host — fail closed, never open
  //   401  wrong/missing credential (FARM_SHARED_SECRET included: it is not
  //        accepted here any more, which is the whole point)
  //   403  senderJid is not on the server-held WA_APPROVER_JIDS allowlist
  //
  // farmAuthorized() is unchanged and still guards /api/farm/*, which farmd
  // — not an agent — calls. `sender` survives only as a display label: the
  // sender's name is folded into the actor string so every WhatsApp approval
  // stays attributable in the event log, gate_decision row and the mirrored
  // GitHub comment, the same way GitHub- and browser-driven approvals are.
  // Identity, though, comes from senderJid and nothing else.
  fastify.post(
    '/api/items/:id/gates/:step/approve-via-whatsapp',
    {
      config: { scope: 'wa' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'step'],
          properties: { id: { type: 'string' }, step: STEP_REF_PARAM },
        },
        body: {
          type: 'object',
          required: ['senderJid'],
          properties: {
            senderJid: { type: 'string', minLength: 1, maxLength: 120 },
            sender: { type: 'string', maxLength: 120 },
            notes: { type: 'string', maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const senderJid = request.body.senderJid
      // Checked before the item is even looked up, so a rejected sender gets
      // no oracle for which item ids exist.
      if (!waCallerOk(request, reply, senderJid, { allowed: isAllowedApprover, refusal: 'sender_not_allowed' })) return
      // HZ-709: resolved only after the waCallerOk ladder above, so a refused
      // caller learns nothing about which step keys exist.
      const stepIndex = gateStepOf(request, reply, 'approve-via-whatsapp')
      if (stepIndex === null) return
      const { id } = request.params
      const notes = (request.body?.notes || '').trim()
      // Same shape the farm sends today; falls back to the last 4 digits of
      // the (now proven) jid when no display name rides along.
      const label = (request.body.sender || '').trim() || `...${normalizeJid(senderJid).slice(-4)}`
      const actor = `${label} via WhatsApp`
      const result = await gateActions.approve(id, stepIndex, notes, actor)
      if (result.status) return reply.code(result.status).send(gateFailureBody(result))
      return send(reply, result)
    },
  )

  // HZ-786: a WhatsApp note on an item whose agent step is running re-runs
  // that step with the note — the same store.moveByHuman Retry the UI's /move
  // Retry runs. The concierge has no session and no gate PIN, so it cannot
  // call /move; it proves itself with the waCallerOk ladder instead. Retry
  // needs no human proof (planMove), so none is passed.
  //
  // `from` is the step key the concierge's snapshot showed. A note on an item
  // that has moved on, or that is not at a running agent step, is refused with
  // 409 and nothing is written — the concierge texts back ✗ naming the item.
  // Notes on gated items keep going to /feedback, not here.
  fastify.post(
    '/api/items/:id/retry-via-whatsapp',
    {
      config: { scope: 'wa' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['senderJid', 'from', 'note'],
          propertyNames: { enum: ['senderJid', 'sender', 'from', 'note'] },
          properties: {
            senderJid: { type: 'string', minLength: 1, maxLength: 120 },
            sender: { type: 'string', maxLength: 120 },
            from: { type: 'string', minLength: 1, maxLength: 80 },
            note: { type: 'string', minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    (request, reply) => {
      const { senderJid, from } = request.body
      if (!waCallerOk(request, reply, senderJid)) return
      // A blank note would re-run the step with nothing to act on.
      const note = request.body.note.trim()
      if (!note) return reply.code(400).send({ error: 'note_required' })
      const { id } = request.params
      // The view, not the raw row: it carries activeRun.
      const item = store.itemViewById(id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (from !== moveKeyOf(item)) return reply.code(409).send({ error: 'stale_step' })
      const running =
        !isAbandoned(item) &&
        !isClosed(item) &&
        STEPS[item.cursor]?.kind === 'agent' &&
        !item.paused &&
        item.activeRun?.step_index === item.cursor
      if (!running) return reply.code(409).send({ error: 'not_running_step' })
      const label = (request.body.sender || '').trim() || `...${normalizeJid(senderJid).slice(-4)}`
      const result = store.moveByHuman(id, { action: 'retry', note, who: `${label} via WhatsApp` })
      if (result.error) return send(reply, result)
      return reply.send({ ok: true, move: store.lastMove(id) })
    },
  )

  // WhatsApp gate-approval POLL vote (HZ-142).
  //
  // The route above is the concierge's free-text leg: a human types at a
  // model, the model decides an approval happened, and the farm calls it.
  // That produced false "processing that approval now" replies and wiped
  // pending offers. This is the replacement — a tap on a native two-option
  // poll, resolved deterministically. Both stay live through the rollout;
  // whichever decides the gate first moves the cursor, and the cursor check
  // in waPollVotes.js is what stops the other one deciding it twice.
  //
  // GUARDRAIL 1: no model is reachable from here. waPollVotes.js imports no
  // orchestrator and no personas (pinned by wa-poll-no-model.test.mjs), and
  // the two actions below are handed to it rather than imported by it, so
  // this file importing the orchestrator does not widen its reach.
  //
  // The 503/401/403 ladder is the shared waCallerOk, as on
  // approve-via-whatsapp: it runs before any lookup or any write, so a
  // rejected caller gets no oracle and an unauthorised flood writes no rows.
  //
  // EVERY 4xx IS FINAL. The bridge retries 5xx and network failures only — a
  // 403 retried forever would hammer this route over one unauthorised tap.
  fastify.post(
    '/api/wa/poll-vote',
    {
      config: { scope: 'wa' },
      schema: {
        body: {
          type: 'object',
          required: ['voteId', 'pollMessageId', 'voterJid', 'selectedOption'],
          properties: {
            voteId: { type: 'string', minLength: 1, maxLength: 120 },
            pollMessageId: { type: 'string', minLength: 1, maxLength: 120 },
            voterJid: { type: 'string', minLength: 1, maxLength: 120 },
            selectedOption: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const { voteId, pollMessageId, voterJid, selectedOption } = request.body
      if (!waCallerOk(request, reply, voterJid, { allowed: isAllowedApprover, refusal: 'voter_not_allowed' })) return

      const result = await waPollVotes.applyVote(
        { voteId, pollMsgId: pollMessageId, voterJid, selectedOption },
        {
          approve: (id, stepIndex, notes, actor) => gateActions.approve(id, stepIndex, notes, actor),
          // targetStepIndex stays null: store.requestChanges derives the
          // default rework target itself, Accept-gate exception included. A
          // second derivation here could only ever drift from that one.
          // HZ-540: the step named as the sub-step's when the item is at one.
          sendBack: (id, feedback, actor) => {
            const item = store.getItem(id)
            return gateActions.sendBack(id, { target: (item && stepLabel(item)) || null, feedback }, actor)
          },
        },
      )
      if (result.status === 200) {
        return reply.code(200).send({
          ok: true,
          outcome: result.outcome,
          ...(result.itemId
            ? { itemId: result.itemId, stepIndex: result.stepIndex, stepKey: stepKeyAt(result.stepIndex), choice: result.choice }
            : {}),
        })
      }
      // Logged, not just answered. unknown_poll in particular is the tappable
      // orphan a crash mid-send leaves behind: silent, it looks to the human
      // exactly like the bug this item removes.
      request.log?.warn?.(`wa poll vote ${voteId} ignored: ${result.outcome}${result.error ? ` (${result.error})` : ''}`)
      return reply.code(result.status).send({ error: result.error || result.outcome })
    },
  )

  // HZ-92/HZ-154: merge-conflict resolution — same gate PIN requirement as
  // a send-back (this is the fast path that replaces sending the item
  // straight back to the implement step), the Accept gate itself is untouched
  // either way. HZ-154 let the farm side resolve the conflicted hunks and
  // review just that resolution, so this can now involve an agent; what it
  // can do here did not change — it resolves or it escalates, and the gate and
  // its PIN are never approved or bypassed by either outcome.
  fastify.post(
    '/api/items/:id/resolve-conflicts',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = await gateActions.resolveConflicts(request.params.id, actorOf(request))
      return send(reply, result)
    },
  )

  // Mirrors a saved note onto the item's issue thread (the footer marks it
  // ours so ingestion skips it). Best-effort: a GitHub failure never fails the
  // note. Shared by /feedback and HZ-790's note-via-whatsapp.
  function mirrorFeedback(id, view, message, who) {
    // HO-875: the stored row, not the board view — only the row carries an sl
    // item's task_id (a GitHub item's repo and issue are the same in both).
    const item = store.getItem(id) ?? view
    if (!item?.repo || !hasTrackerRef(item)) return
    forItem(item)
      .tracker.postIssueComment(item, `### 💬 Feedback\n\n> ${message}\n\n_${who} · [open in Horizon](${UI_URL}/${id.toLowerCase()}) · posted by Horizon_`)
      .catch(() => {})
  }

  // Standalone feedback: a note queued for the item's next dispatch
  // ({queued:true}). HZ-712: a note on an agent step with a run active on the
  // cursor answers 410 before anything is written — that is the move route's
  // Retry now. The test is retry-via-whatsapp's, so an agent step with nothing
  // running (held by a dependency, an ask or a deploy) still saves the note,
  // and addFeedback's own refusals (inactive project, blank note) come first.
  fastify.post(
    '/api/items/:id/feedback',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string', minLength: 1, maxLength: 2000 },
            target: { type: 'string', maxLength: 40 },
            ifUpdatedAt: IF_UPDATED_AT,
          },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 410: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const { id } = request.params
      const { message, target = '', ifUpdatedAt } = request.body
      if (itemChangedSince(id, ifUpdatedAt)) return reply.code(409).send({ error: 'item_changed' })
      // The view, not the raw row: it carries activeRun.
      const item = store.itemViewById(id)
      const running =
        item &&
        store.isProjectEnabled(item.project_id) &&
        message.trim() &&
        !isAbandoned(item) &&
        !isClosed(item) &&
        STEPS[item.cursor]?.kind === 'agent' &&
        !item.paused &&
        item.activeRun?.step_index === item.cursor
      if (running) return sendRetired(reply)
      const result = store.addFeedback(id, { message, target, source: 'ui', actor: actorOf(request) })
      if (!result.error) mirrorFeedback(id, item, message, 'Human')
      return send(reply, withUpdatedAt(id, ifUpdatedAt, result))
    },
  )

  // HZ-790: the WhatsApp leg of a note on an item parked at a gate. The
  // concierge has no session, so /feedback answers it 401; it proves itself
  // with the waCallerOk ladder instead, before any lookup. `:step` is the gate
  // the concierge's snapshot showed: an item that has left it is refused with
  // 409 not_at_gate and nothing is written, so a late note never lands on a
  // later gate. The note only queues for the next dispatch — this route never
  // calls gateActions, so it never approves, rejects or moves the gate.
  // Notes on a running agent step go to retry-via-whatsapp instead.
  fastify.post(
    '/api/items/:id/gates/:step/note-via-whatsapp',
    {
      config: { scope: 'wa' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'step'],
          properties: { id: { type: 'string' }, step: STEP_REF_PARAM },
        },
        body: {
          type: 'object',
          required: ['senderJid', 'message'],
          propertyNames: { enum: ['senderJid', 'sender', 'message'] },
          properties: {
            senderJid: { type: 'string', minLength: 1, maxLength: 120 },
            sender: { type: 'string', maxLength: 120 },
            message: { type: 'string', minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    (request, reply) => {
      if (!waCallerOk(request, reply, request.body.senderJid)) return
      const stepIndex = gateStepOf(request, reply, 'note-via-whatsapp')
      if (stepIndex === null) return
      const { id } = request.params
      const item = store.getItem(id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (item.cursor !== stepIndex || STEPS[stepIndex]?.kind !== 'gate') {
        return reply.code(409).send({ error: 'not_at_gate' })
      }
      const { message } = request.body
      const actor = waActorOf(request.body)
      const result = store.addFeedback(id, { message, source: 'whatsapp', actor })
      if (!result.error) mirrorFeedback(id, item, message, actor)
      return send(reply, result)
    },
  )

  fastify.post(
    '/api/items/:id/pause',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['paused'],
          properties: { paused: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      // HZ-713: a resume clears a rule block (store.setPaused), so on a
      // blocked item it needs a browser session and the gate PIN. Pause, and
      // resuming an item with no block, need only the login, as before.
      if (request.body.paused === false && store.hasRuleBlock(request.params.id) && !humanAuthorized(request, reply)) return
      const result = store.setPaused(request.params.id, request.body.paused)
      return send(reply, result.error ? result : { ...result, ...actionState(request.params.id) })
    },
  )

  // HZ-713: "Release now" on a usage wait — the held step runs again with its
  // models' limits cleared (orchestrator.releaseUsageWait). Login only.
  fastify.post(
    '/api/items/:id/usage-wait/release',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const result = orchestrator.releaseUsageWait(request.params.id, actorOf(request))
      return send(reply, result.error ? result : { ...result, ...actionState(request.params.id) })
    },
  )

  // Dependencies (HZ-78): id is held until dependsOnId merges or closes (HZ-467). Cycles and
  // self-dependencies are rejected here (store.addDependency, fail-closed —
  // see lifecycle.js/store.js), so a malformed graph never reaches the
  // orchestrator's dispatch gate at all.
  fastify.post(
    '/api/items/:id/dependencies',
    {
      config: { scope: 'member:items' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['dependsOnId'],
          properties: { dependsOnId: { type: 'string', minLength: 1 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => send(reply, store.addDependency(request.params.id, request.body.dependsOnId, actorOf(request))),
  )

  // Same shape as /projects/:id/repos/disconnect — a removal is a POST to a
  // named sub-route rather than DELETE, matching this API's existing style.
  fastify.post(
    '/api/items/:id/dependencies/remove',
    {
      config: { scope: 'member:items' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['dependsOnId'],
          properties: { dependsOnId: { type: 'string', minLength: 1 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => send(reply, store.removeDependency(request.params.id, request.body.dependsOnId, actorOf(request))),
  )

  // HZ-730: the owner acts on one open ask (server/src/asks.js). Both need a
  // browser session and the gate PIN, so an API token can neither file nor
  // dismiss. File it files on the repo the ask names, re-checked against the
  // item's project; Dismiss queues the reason for the item's next agent step.
  const askParams = {
    type: 'object',
    required: ['id', 'askId'],
    properties: { id: { type: 'string', minLength: 1 }, askId: { type: 'integer', minimum: 1 } },
  }
  // Each route lists only the codes it answers.
  const FILE_ASK_RESPONSES = { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 422: ERROR_OBJECT, 502: ERROR_OBJECT }
  const DISMISS_ASK_RESPONSES = { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT }
  const sendAsk = (reply, { status = 409, ...result }) => (result.error ? reply.code(status).send(result) : reply.send(result))

  fastify.post(
    '/api/items/:id/asks/:askId/file',
    { config: { scope: 'member:item' }, schema: { params: askParams, response: FILE_ASK_RESPONSES, security: HUMAN_GATE_SECURITY } },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const repos = store
        .listRepos()
        .filter((r) => item.project_id != null && r.project_id === item.project_id)
        .map((r) => r.repo)
      const result = await fileAsk(item, request.params.askId, { repos, actor: actorOf(request), spawnItems, linkSpawned })
      // spawnItems already wrote the "filed HZ-x" events on both items.
      if (result.ok) store.notifyChange()
      return sendAsk(reply, result)
    },
  )

  fastify.post(
    '/api/items/:id/asks/:askId/dismiss',
    {
      config: { scope: 'member:item' },
      schema: {
        params: askParams,
        body: {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
        response: DISMISS_ASK_RESPONSES,
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const result = dismissAsk(item, request.params.askId, {
        reason: request.body.reason,
        actor: actorOf(request),
        queueFeedbackOnce: store.queueFeedbackOnce,
      })
      if (result.ok && !result.alreadyDismissed) {
        store.addEvent(item.id, { who: actorOf(request), text: `dismissed the ask “${result.title}”: ${result.reason}`, color: '#9C333E', initials: 'HZ' })
        store.notifyChange()
        // HZ-731: a dismissed blocking ask may have been all that held
        // Implement or Execute; kick() re-checks and no-ops otherwise.
        orchestrator.kick(item.id)
      }
      return sendAsk(reply, result.ok ? { ok: true, ...(result.alreadyDismissed ? { alreadyDismissed: true } : {}) } : result)
    },
  )

  // HZ-802: the owner's override for a filed blocking ask that still holds
  // Implement or Execute (its item stuck open, say). PIN and a reason, like
  // Dismiss; the ask stops holding, its item and dependency edge stay.
  fastify.post(
    '/api/items/:id/asks/:askId/release',
    {
      config: { scope: 'member:item' },
      schema: {
        params: askParams,
        body: {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
        response: DISMISS_ASK_RESPONSES,
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      const result = releaseAsk(item, request.params.askId, { reason: request.body.reason, actor: actorOf(request) })
      if (result.ok && !result.alreadyReleased) {
        store.addEvent(item.id, {
          who: actorOf(request),
          text: `released the ask “${result.title}” (${result.filedItemId}): ${result.reason}`,
          color: '#9C333E',
          initials: 'HZ',
        })
        store.notifyChange()
        // The released ask may have been all that held the start step;
        // kick() re-checks and no-ops otherwise.
        orchestrator.kick(item.id)
      }
      return sendAsk(reply, result)
    },
  )

  // HZ-987: link a hand-filed item under a Plan (a shell Plan such as HZ-707
  // included), and unlink a member. Both need a browser session and the gate
  // PIN. They write plan_member and one event on the Plan only: unlinking
  // never closes, abandons or edits the item. The item and the Plan must share
  // a project (store.memberPair), so a member who can see the Plan never
  // reaches an item they cannot see. The Plan page's total is the board
  // snapshot's planProgress, which reads the same membership.
  const MEMBER_RESPONSES = { 200: OK_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 422: ERROR_OBJECT }
  const sendMember = (reply, { status, ...result }) => (result.error ? reply.code(status).send(result) : reply.send(result))
  fastify.post(
    '/api/items/:id/members',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['itemId'],
          properties: { itemId: { type: 'string', pattern: '^[A-Z]+-[0-9]+$', maxLength: 40 } },
        },
        response: MEMBER_RESPONSES,
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.linkPlanMember(request.params.id, request.body.itemId, actorOf(request))
      if (result.ok && !result.alreadyMember) store.notifyChange()
      return sendMember(reply, result)
    },
  )

  fastify.delete(
    '/api/items/:id/members/:itemId',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'itemId'],
          properties: { id: { type: 'string', minLength: 1 }, itemId: { type: 'string', minLength: 1, maxLength: 40 } },
        },
        response: MEMBER_RESPONSES,
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.unlinkPlanMember(request.params.id, request.params.itemId, actorOf(request))
      if (result.ok) store.notifyChange()
      return sendMember(reply, result)
    },
  )

  // HZ-991: file chosen held drafts, and hand an other-project held draft on
  // to that project. Both need a browser session and the gate PIN, like
  // Approve & file: no agent or automation files a draft. File held goes
  // through planFiling.fileHeld -> fileDrafts -> spawnItems, so item_spawn
  // keeps a repeat from filing twice. Hand off only appends a plan_hold row:
  // nothing is ever filed in the other project.
  // Only the statuses a caller acts on are documented, as HZ-990's routes.
  const HELD_RESPONSES = { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 409: ERROR_OBJECT }
  // The Plan, or null with 404 not_found / 422 not_a_plan sent, as the
  // members routes answer.
  const planOf = (reply, id) => {
    const item = store.getItem(id)
    if (!item) reply.code(404).send({ error: 'not_found' })
    else if (itemKindOf(item) !== 'plan') reply.code(422).send({ error: 'not_a_plan' })
    else return item
    return null
  }
  fastify.post(
    '/api/items/:id/held/file',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['seqs'],
          properties: { seqs: { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 1, uniqueItems: true, maxItems: 100 } },
        },
        response: { ...HELD_RESPONSES, 502: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const item = planOf(reply, request.params.id)
      if (!item) return
      if (isAbandoned(item)) return reply.code(409).send({ error: 'plan_abandoned' })
      if (planDraft.isRunActive(item.id)) return reply.code(409).send({ error: 'run_active' })
      const { status, ...result } = await fileHeld(item, request.body.seqs)
      if (result.error) return reply.code(status).send(result)
      if (result.filed.length) {
        store.addEvent(item.id, {
          who: actorOf(request),
          text: `filed held draft${result.filed.length === 1 ? '' : 's'} ${result.filed.map((f) => `${f.draft} → ${f.key}`).join(', ')}`,
          color: '#5E4380',
          initials: '✓',
        })
        store.notifyChange()
      }
      return result
    },
  )

  fastify.post(
    '/api/items/:id/held/:seq/hand-off',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'seq'],
          properties: { id: { type: 'string', minLength: 1 }, seq: { type: 'integer', minimum: 1 } },
        },
        response: { ...HELD_RESPONSES, 403: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const item = planOf(reply, request.params.id)
      if (!item) return
      // 403 when the approver is not in the project the draft goes to.
      const userId = request.user?.id
      const mayReach = (projectId) => access.isOwner(userId) || lookupMembers(userId).has(projectId)
      const result = store.handOffHeld(item.id, request.params.seq, actorOf(request), { mayReach })
      if (result.error) return reply.code(result.error === 'not_a_project_member' ? 403 : 400).send(result)
      if (!result.alreadyHandedOff) store.notifyChange()
      return result
    },
  )

  // HZ-987: the item page's Plan column — the live parent's current metric
  // and guardrails, or null. A member gets null for a parent outside their
  // view, as boardView.js drops spawnedBy.
  fastify.get(
    '/api/items/:id/parent-criteria',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const { id } = request.params
      if (!store.getItem(id)) return reply.code(404).send({ error: 'not_found' })
      const criteria = store.parentCriteria(id)
      const viewer = access.viewerFor(request)
      const visible = criteria && (viewer == null || store.itemInScope(criteria.id, viewer))
      return { parentCriteria: visible ? criteria : null }
    },
  )

  // Confirm/override one agent's specialist persona (the PM proposes the Eng
  // one at intake). Personas are agent-scoped (HZ-125), so both halves are
  // required: an unknown agent 400s at the schema layer, and an id that isn't
  // in THAT agent's bucket is refused by store.setPersona's bad_persona (409,
  // like every other store-level refusal) — a conditional enum per agent isn't
  // cheap to express here, so that half of the validation lives one level down.
  // The next dispatch reads the item.
  fastify.post(
    '/api/items/:id/persona',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['agent', 'persona'],
          properties: {
            agent: { type: 'string', enum: Object.keys(PERSONAS) },
            persona: { type: 'string', maxLength: 100 },
          },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => send(reply, store.setPersona(request.params.id, request.body.agent, request.body.persona)),
  )

  // HZ-357: choose which provider runs one step of this item ("Runs on" on the
  // item page). HZ-398: or which model — the values are domain/providers.json's
  // choiceValues(), so a provider or model added there needs no change here.
  // `default` clears the choice. Only steps domain/steps.json marks
  // providerOverrideEligible take one; any other step is a 400 and nothing is
  // saved. The next dispatch of that step reads the item, never a run already
  // in progress. PUT because it sets a value idempotently.
  fastify.put(
    '/api/items/:id/steps/:stepIndex/provider',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'stepIndex'],
          properties: { id: { type: 'string', minLength: 1 }, stepIndex: { type: 'integer', minimum: 0 } },
        },
        body: {
          type: 'object',
          required: ['provider'],
          properties: { provider: { type: 'string', enum: ['default', ...choiceValues()] } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const { id, stepIndex } = request.params
      const result = store.setStepProvider(id, stepIndex, request.body.provider, actorOf(request))
      if (result.error === 'provider_not_eligible') return reply.code(400).send(result)
      return send(reply, result)
    },
  )

  // Reprioritize from the UI (the concierge uses priority-via-whatsapp below).
  // Bad enum values 400 at the schema layer. HZ-1055: the event names the
  // session user, and a stale ifUpdatedAt is refused before the write.
  fastify.post(
    '/api/items/:id/priority',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['priority'],
          properties: { priority: { type: 'string', enum: PRIORITIES }, ifUpdatedAt: IF_UPDATED_AT },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const { id } = request.params
      if (itemChangedSince(id, request.body.ifUpdatedAt)) return reply.code(409).send({ error: 'item_changed' })
      return send(reply, withUpdatedAt(id, request.body.ifUpdatedAt, applyPriority(id, request.body.priority, actorOf(request))))
    },
  )

  // HZ-790: the WhatsApp concierge's reprioritize. /priority needs a login
  // session the concierge does not have; this proves the caller with the
  // waCallerOk ladder, before any lookup, then runs the same write.
  fastify.post(
    '/api/items/:id/priority-via-whatsapp',
    {
      config: { scope: 'wa' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['senderJid', 'priority'],
          propertyNames: { enum: ['senderJid', 'sender', 'priority'] },
          properties: {
            senderJid: { type: 'string', minLength: 1, maxLength: 120 },
            sender: { type: 'string', maxLength: 120 },
            priority: { type: 'string', enum: PRIORITIES },
          },
        },
      },
    },
    (request, reply) => {
      if (!waCallerOk(request, reply, request.body.senderJid)) return
      return send(reply, applyPriority(request.params.id, request.body.priority))
    },
  )

  // The priority write both routes above share: the store, then the GitHub
  // label mirror (best-effort, never blocks).
  function applyPriority(id, priority, actor) {
    const item = store.getItem(id)
    const result = store.setPriority(id, priority, { actor })
    if (!result.error && !result.unchanged && hasGithubIssue(item)) {
      forRepo(item.repo).tracker.setPriorityLabel(item, priority).catch(() => {})
    }
    return result
  }

  // HZ-544: turn Autopilot off (or back on) for one item in an Autopilot
  // project. A GitHub item: by adding or removing the `autopilot-off` label on
  // its issue — the label is the only stored state, so the edit is awaited and
  // synced back before answering, and a GitHub refusal changes nothing (502).
  // HZ-1049: a Task-backed (sl) item: its row is the state, written by
  // store.setItemAutopilotOff with no farm or GitHub call. Turning it off
  // (every gate waits for a human) needs a browser session only; handing the
  // gates back to Autopilot (`off: false`) needs the gate PIN — on both paths.
  fastify.post(
    '/api/items/:id/autopilot-off',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['off'],
          properties: { off: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 502: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      const { off } = request.body
      // Documented as a gate route (the PIN branch); the no-PIN branch still
      // refuses an API token, as every gate route does.
      if (off && !requireSession(request, reply)) return
      if (!off) {
        if (!humanAuthorized(request, reply)) return
      }
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (isTaskBackedItem(item)) {
        const result = store.setItemAutopilotOff(item.id, off)
        if (result.error) return reply.code(404).send({ error: result.error })
        const view = store.itemViewById(item.id)
        return { ok: true, autopilotOff: !!view?.autopilotOff, item: view }
      }
      if (!hasGithubIssue(item)) return reply.code(409).send({ error: 'no_github_issue' })
      let issue
      try {
        issue = await forRepo(item.repo).tracker.setAutopilotOffLabel(item, off)
      } catch (err) {
        return reply.code(502).send({ error: err?.message || 'GitHub refused the label change' })
      }
      store.upsertFromGithub(issue, item.repo)
      const view = store.itemViewById(item.id)
      return { ok: true, autopilotOff: !!view?.autopilotOff, item: view }
    },
  )

  // HZ-1045: mark an item as UI work (or not) from the item page. The issue's
  // `ui` label is edited first; a GitHub refusal answers 502 and changes
  // nothing. Then the row, through uiWork.js's applyUiChange, and the issue
  // read back is synced (a no-op for the flag, which already matches).
  // Marking needs a browser session; unmarking skips a design the first gate
  // would otherwise check, so it needs a reason and the gate PIN. Refused
  // after the first gate, where the design is frozen.
  fastify.post(
    '/api/items/:id/ui',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['ui'],
          properties: { ui: { type: 'boolean' }, reason: { type: 'string', maxLength: 500 } },
        },
        // Only the statuses a caller acts on are documented (the OpenAPI size
        // line); a wrong PIN's 403 and an unknown id's 404 are still answered.
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 409: ERROR_OBJECT, 502: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      const { ui } = request.body
      const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : ''
      if (!ui && !reason) return reply.code(400).send({ error: 'reason_required' })
      // Documented as a gate route (the PIN branch); the no-PIN branch still
      // refuses an API token, as every gate route does.
      if (ui && !requireSession(request, reply)) return
      if (!ui) {
        if (!humanAuthorized(request, reply)) return
      }
      const item = store.getItem(request.params.id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (isImportedItem(item.id)) return reply.code(409).send({ error: IMPORTED_ITEM_ERROR })
      if (!hasGithubIssue(item)) return reply.code(409).send({ error: 'no_github_issue' })
      if (isClosed(item)) return reply.code(409).send({ error: 'closed' })
      if (isAbandoned(item)) return reply.code(409).send({ error: 'abandoned' })
      if (!store.beforeFirstGate(item)) return reply.code(409).send({ error: 'past_first_gate' })
      let issue
      try {
        issue = await forRepo(item.repo).tracker.setUiLabel(item, ui)
      } catch (err) {
        return reply.code(502).send({ error: err?.message || 'GitHub refused the label change' })
      }
      const result = applyUiChange(item.id, { ui, source: 'owner', reason: reason || null, who: 'You' })
      if (result.error) return reply.code(409).send({ error: result.error })
      store.upsertFromGithub(issue, item.repo)
      const view = store.itemViewById(item.id)
      return { ok: true, ui: !!view?.ui, item: view }
    },
  )

  // Soft delete (HZ-59): stop a work item that should not proceed. Gated by
  // the same human gate PIN as gate approval — dropping work is at least as
  // consequential as approving it, and the PIN is what keeps an agent with
  // DB/API access from abandoning its own inconvenient work. The DB write
  // (store.abandonItem) happens BEFORE the GitHub close below: closing the
  // issue fires Horizon's own issues.closed webhook back at itself, and
  // upsertFromGithub must see abandoned_at already set or it could race to
  // reclassify this item as completed instead of abandoned. The GitHub close
  // is best-effort and never fails the request — a human can close the issue
  // by hand; the item is already correctly abandoned in Horizon either way.
  fastify.post(
    '/api/items/:id/abandon',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['reason'],
          properties: {
            reason: { type: 'string', minLength: 1, maxLength: 2000 },
            // HZ-354: also drop every link where this item is the blocker, in
            // the same write as the abandon. Optional; absent means keep them.
            removeDependentLinks: { type: 'boolean' },
          },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = await abandonAndCloseIssue(request.params.id, request.body.reason, actorOf(request), {
        removeDependentLinks: request.body.removeDependentLinks === true,
      })
      return send(reply, result)
    },
  )

  // The abandon itself, then its best-effort GitHub side effects — shared by
  // /abandon and /move (HZ-710).
  async function abandonAndCloseIssue(id, reason, actor, options) {
    const item = store.getItem(id)
    const result = store.abandonItem(id, reason, actor, options)
    if (result.error) return result
    // HZ-513: free the item's screenshots ref, as a PR closed unmerged does.
    // Not awaited and never throws, so it can't block or fail the abandon.
    // HO-875: removeArtifacts is the Artifact port's own call — on GitHub
    // exactly deleteArtifactRef(item.repo, item), and real on sl too.
    if (item?.repo) forItem(item).artifacts.removeArtifacts(item).catch(() => {})
    if (item?.repo && hasTrackerRef(item)) {
      try {
        await forItem(item).tracker.closeIssueAsAbandoned(item, reason.trim())
        store.addEvent(id, {
          who: 'Horizon',
          text: `closed ${trackerRefText(item)}${hasGithubIssue(item) ? ' on GitHub' : ''} as not planned`,
          color: '#0E6E74',
          initials: 'HZ',
        })
      } catch (err) {
        store.addEvent(id, {
          who: 'Horizon',
          text: `could not close ${trackerRefText(item)}: ${err.message} — close it manually`,
          color: '#9C333E',
          initials: 'HZ',
        })
      }
      store.notifyChange()
      // HZ-921: the abandoned item's stats comment, as at the final gate.
      queueItemStats(store.getItem(id), trackerOf, fastify.log)
    }
    return result
  }

  // HZ-710: the one move action. `from` is the step key the caller saw — a
  // move from a step the item has left is refused (stale_step). Same gate PIN
  // as every other move route: without it nothing moves and no row is
  // written. Approve and abandon run the paths their own routes run, so a
  // merge, a filing and the golden-case checks still happen; return, retry
  // and reopen are store.moveByHuman. Answers { ok, move } — the item_move row.
  //
  // HZ-799: or `stepKey` instead of `action` — one of the item's
  // moves.targets, which the server works out (moveItem.js moveTargets). Any
  // other key is invalid_target. The target names the path it runs, the same
  // ones as above; a sub-step target (`<step>#<sub-step>`) is the gate's
  // send-back. Answers { ok, move, item } — the item as the v2 stream would
  // upsert it. The `action` form stays until "Retire the old move routes".
  fastify.post(
    '/api/items/:id/move',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['from'],
          properties: {
            action: { type: 'string', enum: ROUTE_MOVE_ACTIONS },
            stepKey: { type: 'string', minLength: 1, maxLength: 160 },
            from: { type: 'string', minLength: 1, maxLength: 80 },
            to: { type: 'string', minLength: 1, maxLength: 80 },
            note: { type: 'string', maxLength: 2000 },
            // HZ-711: what the approve route takes, so an approve here checks
            // the same run plan, golden cases and filing choice the page showed.
            planHash: { type: 'string', maxLength: 128 },
            runner: { type: 'string', enum: ['container', 'host'] },
            goldenHash: { type: 'string', maxLength: 128 },
            filedAutopilot: { type: 'string', enum: ['default', 'off'] },
            // HZ-991: the drafts (seqs) Approve & file files now; the rest are held.
            filedSubset: { type: 'array', items: { type: 'integer', minimum: 1 }, uniqueItems: true, maxItems: 100 },
            // HO-843: the one patched command a per-command re-approval of
            // Approve the run approves, and the hash its card showed.
            commandIndex: { type: 'integer', minimum: 0 },
            commandHash: { type: 'string', maxLength: 128 },
            // HO-852: the first gate's design — the canvas run the page showed,
            // or why it approves without design (designSpec.js).
            designSkipReason: { type: 'string', maxLength: DESIGN_SKIP_REASON_MAX_CHARS },
            designRunId: { type: 'integer', minimum: 1 },
            // HZ-711: an abandon may drop the links where this item blocks others.
            removeDependentLinks: { type: 'boolean' },
          },
        },
        response: {
          200: { ...OK_OBJECT, description: '`{ ok, move, item }`, with `restart` (the attempt starting) after a return or retry.' },
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          403: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      const proof = humanAuthorized(request, reply)
      if (!proof) return
      const { id } = request.params
      const { action = null, stepKey = null, from, to = null } = request.body
      const note = (request.body.note || '').trim()
      const item = store.getItem(id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      // Exactly one of the two forms.
      if ((action == null) === (stepKey == null)) return reply.code(400).send({ error: 'bad_action' })
      if (action === 'return' && to == null) return reply.code(400).send({ error: 'bad_target_key' })
      if (action === 'abandon' && !note) return reply.code(400).send({ error: 'note_required' })
      if (from !== moveKeyOf(item)) return reply.code(409).send({ error: 'stale_step' })
      const actor = actorOf(request)
      const body = request.body
      if (stepKey != null) {
        const target = store.moveTargetsOf(id).find((t) => t.stepKey === stepKey)
        if (!target) return reply.code(400).send({ error: 'invalid_target' })
        const result = await moveToTarget(item, target, { note, actor, proof })
        if (result.status) return reply.code(result.status).send(gateFailureBody(result))
        if (result.error) return send(reply, result)
        // HZ-711: the item, and for a return or retry the attempt starting, for the step card.
        const restart = target.action === 'return' || target.action === 'retry'
        return reply.send({ ...actionState(id, { restart }), ok: true, move: store.lastMove(id) })
      }
      let result
      if (action === 'approve') {
        const planned = planMove(item, { action, toKey: to })
        if (planned.error) return send(reply, planned)
        const human = {
          proof,
          planHash: body.planHash || null,
          runner: body.runner || null,
          goldenHash: body.goldenHash || null,
          filedAutopilot: body.filedAutopilot || null,
          filedSubset: Array.isArray(body.filedSubset) ? body.filedSubset : null,
          commandIndex: Number.isInteger(body.commandIndex) ? body.commandIndex : null,
          commandHash: body.commandHash || null,
          // A blank reason is passed on, so approveGate refuses it.
          designSkipReason: typeof body.designSkipReason === 'string' ? body.designSkipReason : null,
          designRunId: Number.isInteger(body.designRunId) ? body.designRunId : null,
        }
        result =
          STEPS[item.cursor].kind === 'gate'
            ? await gateActions.approve(id, item.cursor, note, actor, human)
            : await orchestrator.forwardRejectedReview(id, actor)
        if (result.status) return reply.code(result.status).send(gateFailureBody(result))
      } else if (action === 'abandon') {
        result = await abandonAndCloseIssue(id, note, actor, { removeDependentLinks: body.removeDependentLinks === true })
      } else {
        result = store.moveByHuman(id, { action, toKey: to, note, who: actor, proof })
      }
      if (result.error) return send(reply, result)
      // HZ-711: an approve's own answer (closed, held) is kept; the item as the
      // stream would upsert it, and for a return or retry the attempt starting.
      const restart = action === 'return' || action === 'retry'
      return reply.send({ ...result, ...actionState(id, { restart }), ok: true, move: store.lastMove(id) })
    },
  )

  // HO-851: "Design it anyway" — run a design sub-step the step 1 verdict
  // skipped, with the owner's reason. A browser session with the gate PIN, as
  // any send-back from a gate. The reason is required and kept: it is the
  // round's brief and its override reason (store.forceDesign). Answers
  // { ok, item, restart }: the item at the sub-step, its run starting.
  fastify.post(
    '/api/items/:id/substeps/:substepId/force',
    {
      config: { scope: 'member:item' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'substepId'],
          properties: { id: { type: 'string', minLength: 1 }, substepId: { type: 'string', pattern: SUBSTEP_ID_PATTERN } },
        },
        body: {
          type: ['object', 'null'],
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
        response: {
          200: { ...OK_OBJECT, description: '`{ ok, item, restart }` — the item at its design sub-step, the forced round starting.' },
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          403: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
        },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      const { id, substepId } = request.params
      const reason = typeof request.body?.reason === 'string' ? request.body.reason.trim() : ''
      if (!reason) return reply.code(400).send({ error: 'reason_required' })
      const proof = humanAuthorized(request, reply)
      if (!proof) return
      const result = store.forceDesign(id, substepId, reason, actorOf(request), { proof })
      if (result.error === 'unknown_substep') return reply.code(404).send(result)
      if (result.error) return send(reply, result)
      return reply.send({ ...actionState(id, { restart: true }), ok: true })
    },
  )

  // HO-844: Accept with exceptions at a Task's Review & close, offered while
  // the item's stored Verify outcome is done_proof_incomplete (the item's
  // `acceptWithExceptions`). A browser session with the gate PIN only. The
  // body is the step the page showed, the open lines' hash it showed, and one
  // { lineId, reason } per open line — never a verdict or a list of lines:
  // gateExceptions.checkAccept reads both from the server. Every refusal is
  // answered before performGateApproval, so it writes nothing and the item
  // stays open; then the approve runs the path every approve runs (the
  // issue close, store.approveGate), which re-checks and writes the
  // exceptions in its own transaction.
  const exceptionEntry = {
    type: 'object',
    required: ['lineId', 'reason'],
    // propertyNames, not additionalProperties: false — Fastify's ajv would
    // strip an extra key silently; this makes it a 400.
    propertyNames: { enum: ['lineId', 'reason'] },
    properties: {
      lineId: { type: 'string', minLength: 1, maxLength: 40 },
      reason: { type: 'string', minLength: 1, maxLength: REASON_MAX_CHARS },
    },
  }
  fastify.post(
    '/api/items/:id/gate/accept-with-exceptions',
    {
      config: { scope: 'member:item' },
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['from', 'linesHash', 'exceptions'],
          propertyNames: { enum: ['from', 'linesHash', 'exceptions'] },
          properties: {
            from: { type: 'string', minLength: 1, maxLength: 80 },
            linesHash: { type: 'string', minLength: 1, maxLength: 128 },
            exceptions: { type: 'array', minItems: 1, maxItems: OPEN_LINES_MAX, items: exceptionEntry },
          },
        },
        response: {
          200: { ...OK_OBJECT, description: '`{ ok, closed, move, item }` — the item closed, with its `exceptions`.' },
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          403: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      const proof = humanAuthorized(request, reply)
      if (!proof) return
      const { id } = request.params
      const { from, linesHash, exceptions } = request.body
      const item = store.getItem(id)
      if (!item) return reply.code(404).send({ error: 'not_found' })
      if (!exceptionKind(item)) return reply.code(409).send({ error: 'not_task_item' })
      if (from !== moveKeyOf(item)) return reply.code(409).send({ error: 'stale_step' })
      const checked = checkExceptionAccept(item, { exceptions, linesHash })
      if (checked.error) return reply.code(checked.status).send({ error: checked.error })
      const result = await gateActions.approve(id, item.cursor, '', actorOf(request), { proof, exceptions: { exceptions, linesHash } })
      if (result.status) return reply.code(result.status).send(gateFailureBody(result))
      if (result.error) return send(reply, result)
      return reply.send({ ...result, ...actionState(id), ok: true, move: store.lastMove(id) })
    },
  )

  // HZ-799: one of the item's moves.targets, through the path its action
  // names — the same ones the `action` form runs. A sub-step return is the
  // gate's send-back (store.requestChanges), which alone lands on a sub-step.
  async function moveToTarget(item, target, { note, actor, proof }) {
    const { id } = item
    if (target.action === 'approve') {
      return STEPS[item.cursor].kind === 'gate'
        ? gateActions.approve(id, item.cursor, note, actor, { proof })
        : orchestrator.forwardRejectedReview(id, actor)
    }
    const { stepKey, substepId } = decodeMoveKey(target.stepKey)
    if (target.action === 'return' && substepId) {
      return gateActions.sendBack(
        id,
        { target: stepLabel(item), feedback: note, targetStepIndex: target.toIndex, targetSubstepId: substepId, proof },
        actor,
      )
    }
    return store.moveByHuman(id, { action: target.action, toKey: stepKey, note, who: actor, proof })
  }

  // ---- auth (HZ-21: hardcoded credential OR Google SSO, per-account gate PIN) ----

  fastify.post(
    '/api/auth/login',
    {
      config: { scope: 'public' },
      schema: {
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', minLength: 3, maxLength: 200 },
            password: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const user = auth.verifyPassword(request.body.email.trim(), request.body.password)
      if (!user) return reply.code(401).send({ error: 'invalid_credentials' })
      startSession(reply, user.id)
      return { ok: true, user }
    },
  )

  // Server-driven redirect to Google's consent screen — no Google JS SDK in
  // the UI bundle. `oauth_state` is a short-lived CSRF nonce checked at the
  // callback.
  fastify.get(
    '/api/auth/google/start',
    { config: { scope: 'public' }, schema: { response: { 302: noContent('Redirect to Google’s consent screen, or back to the UI with ?error= when SSO is not configured.') } } },
    (request, reply) => {
      // Browser-facing (reached via a plain <a href>, not fetch()) — every
      // error on this route family redirects to the login page instead of
      // rendering raw JSON in the tab (HZ-37).
      if (!googleAuth.configured()) return reply.redirect(`${UI_URL}/?error=google_sso_not_configured`)
      const state = crypto.randomBytes(16).toString('hex')
      reply.setCookie('oauth_state', state, {
        httpOnly: true,
        secure: cookieIsSecure(),
        sameSite: 'lax',
        path: '/',
        maxAge: 300,
      })
      reply.redirect(googleAuth.buildAuthUrl(state))
    },
  )

  fastify.get(
    '/api/auth/google/callback',
    {
      config: { scope: 'public' },
      schema: {
        querystring: {
          type: 'object',
          properties: { code: { type: 'string' }, state: { type: 'string' } },
        },
        response: { 302: noContent('Redirect to the UI — logged in on success, with ?error= on every rejection.') },
      },
    },
    async (request, reply) => {
      const { code, state } = request.query
      const expected = request.cookies.oauth_state
      if (!code || !state || !expected || state !== expected) {
        return reply.redirect(`${UI_URL}/?error=bad_state`)
      }
      let profile
      try {
        profile = await googleAuth.exchangeCodeForProfile(code)
      } catch (err) {
        request.log.warn(`google oauth exchange failed: ${err.message}`)
        return reply.redirect(`${UI_URL}/?error=google_auth_failed`)
      }
      // Login gate (HZ-36, HZ-635): a VERIFIED email claim that is allowlisted
      // or belongs to a paid account, checked before any write — a rejected
      // login never creates or touches a row. One error code for every
      // rejection reason (unverified claim, no account, unpaid or lapsed) so
      // the response can't be used to enumerate which emails are allowed.
      if (!auth.googleLoginAllowed(profile)) {
        request.log.warn('google login rejected: not allowlisted or not paid')
        return reply.redirect(`${UI_URL}/?error=subscription_inactive`)
      }
      let user
      try {
        user = auth.findOrCreateGoogleUser(profile)
      } catch (err) {
        // The status can change between the check above and this call; the
        // second gate's refusal gets the same code as the first.
        if (err instanceof auth.GoogleLinkBlockedError && err.message === 'not_allowed') {
          request.log.warn('google login rejected: not allowlisted or not paid')
          return reply.redirect(`${UI_URL}/?error=subscription_inactive`)
        }
        if (err instanceof auth.GoogleLinkBlockedError) {
          // Unverified email, or already linked to a different Google
          // identity — never surfaces as a raw JSON crash (HZ-37).
          request.log.warn(`google link blocked: ${err.message}`)
          return reply.redirect(`${UI_URL}/?error=google_link_blocked`)
        }
        // Reachable only if two callbacks for a brand-new email race into the
        // INSERT; the linking path above handles the ordinary collision. Still
        // worth a redirect over a raw 500 — the user can simply retry.
        request.log.warn(`google account linking failed: ${err.message}`)
        return reply.redirect(`${UI_URL}/?error=account_link_failed`)
      }
      // Consumed only now that the login has actually succeeded. Clearing it
      // any earlier burns the nonce on a failed callback, and the natural
      // retry — go back, pick another account from Google's chooser, which
      // replays the same state — then arrives with no cookie and reports
      // `bad_state`, masking the real first error. Still single-use, and it
      // expires on its own after 5 minutes (maxAge in /google/start).
      reply.clearCookie('oauth_state', { path: '/' })
      startSession(reply, user.id)
      return reply.redirect(UI_URL)
    },
  )

  fastify.post('/api/auth/logout', { config: { scope: 'public' }, schema: { response: { 200: OK_OBJECT } } }, (request, reply) => {
    auth.deleteSession(request.cookies[SESSION_COOKIE_NAME])
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' })
    return { ok: true }
  })

  // ---- billing (HZ-633: Stripe Embedded Checkout for shoreward.ai) ----
  // Both routes are in SESSION_EXEMPT and are reached same-origin from
  // https://shoreward.ai/horizon/api/billing/…. They never call startSession()
  // or set a cookie. The 503 check runs in preValidation, before any input is
  // looked at. A Stripe failure is a bare 502: only the error's type and code
  // are logged, never its message, and no key ever is.
  const billingNotConfigured = (needPublishable) => (request, reply, done) => {
    if (billing.billingReady({ needPublishable })) return done()
    reply.code(503).send({ error: 'billing_not_configured' })
  }
  const stripeFor = () => stripe ?? billing.stripeClient()

  fastify.post(
    '/api/billing/checkout-session',
    {
      config: { scope: 'public' },
      preValidation: billingNotConfigured(true),
      schema: {
        body: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            email: { type: 'string' },
            company: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['clientSecret', 'publishableKey'],
            properties: { clientSecret: { type: 'string' }, publishableKey: { type: 'string' } },
          },
          400: ERROR_OBJECT,
          502: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const signup = billing.validateSignup(request.body)
      if (signup.error) return reply.code(400).send({ error: signup.error, field: signup.field })
      try {
        return await billing.createCheckoutSession(stripeFor(), signup.value)
      } catch (err) {
        request.log.warn(billing.stripeErrorSummary(err), 'billing: checkout session failed')
        return reply.code(502).send({ error: 'billing_unavailable' })
      }
    },
  )

  // logLevel 'warn' drops Fastify's per-request info lines for this route: the
  // URL carries the session_id, which returns the buyer's email.
  fastify.get(
    '/api/billing/session-status',
    {
      config: { scope: 'public' },
      logLevel: 'warn',
      preValidation: billingNotConfigured(false),
      schema: {
        querystring: { type: 'object', properties: { session_id: { type: 'string' } } },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['status', 'email'],
            properties: {
              status: { type: 'string', enum: ['open', 'complete', 'expired'] },
              email: { type: ['string', 'null'] },
            },
          },
          400: ERROR_OBJECT,
          404: ERROR_OBJECT,
          502: ERROR_OBJECT,
          503: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      const sessionId = request.query.session_id
      if (typeof sessionId !== 'string' || sessionId.length > 255 || !billing.SESSION_ID_RE.test(sessionId)) {
        return reply.code(400).send({ error: 'invalid_session_id' })
      }
      try {
        return await billing.getSessionStatus(stripeFor(), sessionId)
      } catch (err) {
        if (err?.code === 'resource_missing') return reply.code(404).send({ error: 'not_found' })
        request.log.warn(billing.stripeErrorSummary(err), 'billing: session status failed')
        return reply.code(502).send({ error: 'billing_unavailable' })
      }
    },
  )

  // ---- the customer's own subscription (HZ-636) ----
  // Behind the login gate, so signed out is 401. The Stripe ids come from the
  // signed-in user's row only: cancel's body allows nothing but `reason` and
  // `comment` (propertyNames, since additionalProperties: false would strip an
  // extra key silently), the other POST bodies must be `{}`, and the query
  // string is never read. Viewing or changing billing needs a browser session
  // (the screenshot login may view); a token gets 403. None of these routes writes
  // account_status — the webhook does, once Stripe reports the change.
  const subscriptionNotConfigured = (request, reply, done) => {
    if (billing.subscriptionBillingReady()) return done()
    reply.code(503).send({ error: 'billing_not_configured' })
  }
  const billingAccountOr404 = (request, reply) => {
    const account = billing.billingAccount(request.user.id)
    if (!account) reply.code(404).send({ error: 'no_subscription' })
    return account
  }
  const billingFailed = (request, reply, err, what) => {
    if (err instanceof billing.BillingError) return reply.code(err.status).send({ error: err.code })
    request.log.warn(billing.stripeErrorSummary(err), `billing: ${what} failed`)
    return reply.code(502).send({ error: 'billing_unavailable' })
  }
  const PLAN_VIEW = {
    type: 'object',
    additionalProperties: false,
    properties: {
      product: { type: ['string', 'null'] },
      amount: { type: ['integer', 'null'] },
      currency: { type: ['string', 'null'] },
      interval: { type: ['string', 'null'] },
      status: { type: 'string' },
      cancel_at_period_end: { type: 'boolean' },
      current_period_end: { type: ['string', 'null'] },
    },
  }
  const PLAN_RESPONSE = { type: 'object', additionalProperties: false, required: ['plan'], properties: { plan: PLAN_VIEW } }
  const EMPTY_BODY = { type: 'object', maxProperties: 0 }
  const SUBSCRIPTION_ERRORS = {
    400: ERROR_OBJECT,
    401: ERROR_OBJECT,
    403: ERROR_OBJECT,
    404: ERROR_OBJECT,
    409: ERROR_OBJECT,
    502: ERROR_OBJECT,
    503: ERROR_OBJECT,
  }

  fastify.get(
    '/api/billing',
    {
      config: { scope: 'self' },
      preValidation: subscriptionNotConfigured,
      schema: {
        security: SESSION_SECURITY,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['plan', 'card', 'invoices'],
            properties: {
              plan: PLAN_VIEW,
              card: {
                type: ['object', 'null'],
                additionalProperties: false,
                properties: {
                  brand: { type: ['string', 'null'] },
                  last4: { type: ['string', 'null'] },
                  exp_month: { type: ['integer', 'null'] },
                  exp_year: { type: ['integer', 'null'] },
                },
              },
              invoices: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    date: { type: ['string', 'null'] },
                    amount: { type: ['integer', 'null'] },
                    currency: { type: ['string', 'null'] },
                    status: { type: ['string', 'null'] },
                    invoice_pdf: { type: ['string', 'null'] },
                  },
                },
              },
            },
          },
          ...SUBSCRIPTION_ERRORS,
        },
      },
    },
    async (request, reply) => {
      if (!requireHumanSession(request, reply)) return
      const account = billingAccountOr404(request, reply)
      if (!account) return
      try {
        return await billing.getBilling(stripeFor(), account)
      } catch (err) {
        return billingFailed(request, reply, err, 'billing view')
      }
    },
  )

  fastify.post(
    '/api/billing/cancel',
    {
      config: { scope: 'self' },
      preValidation: subscriptionNotConfigured,
      schema: {
        security: SESSION_SECURITY,
        body: {
          type: 'object',
          propertyNames: { enum: ['reason', 'comment'] },
          properties: {
            reason: { type: 'string', enum: billing.CANCEL_REASONS },
            comment: { type: 'string', maxLength: billing.CANCEL_COMMENT_MAX },
          },
        },
        response: { 200: PLAN_RESPONSE, ...SUBSCRIPTION_ERRORS },
      },
    },
    async (request, reply) => {
      if (!requireSession(request, reply)) return
      const account = billingAccountOr404(request, reply)
      if (!account) return
      try {
        return await billing.cancelAtPeriodEnd(stripeFor(), account, request.body)
      } catch (err) {
        return billingFailed(request, reply, err, 'cancel')
      }
    },
  )

  fastify.post(
    '/api/billing/resume',
    {
      config: { scope: 'self' },
      preValidation: subscriptionNotConfigured,
      schema: { security: SESSION_SECURITY, body: EMPTY_BODY, response: { 200: PLAN_RESPONSE, ...SUBSCRIPTION_ERRORS } },
    },
    async (request, reply) => {
      if (!requireSession(request, reply)) return
      const account = billingAccountOr404(request, reply)
      if (!account) return
      try {
        return await billing.resumeSubscription(stripeFor(), account)
      } catch (err) {
        return billingFailed(request, reply, err, 'resume')
      }
    },
  )

  // Card update only: the portal configuration has every other action off.
  fastify.post(
    '/api/billing/card-session',
    {
      config: { scope: 'self' },
      preValidation: subscriptionNotConfigured,
      schema: {
        security: SESSION_SECURITY,
        body: EMPTY_BODY,
        response: {
          200: { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string' } } },
          ...SUBSCRIPTION_ERRORS,
        },
      },
    },
    async (request, reply) => {
      if (!requireSession(request, reply)) return
      const account = billingAccountOr404(request, reply)
      if (!account) return
      try {
        return await billing.createCardSession(stripeFor(), account, `${UI_URL}/billing`)
      } catch (err) {
        return billingFailed(request, reply, err, 'card session')
      }
    },
  )

  // The two routes below sit under /api/auth/ and so are exempt from the
  // onRequest login gate, but each checks the session itself and 401s without
  // one — hence `security` declared here rather than left to the hook that
  // reads sessionExempt() (HZ-178).
  fastify.get(
    '/api/auth/me',
    { config: { scope: 'public' }, schema: { response: { 200: OK_OBJECT, 401: ERROR_OBJECT }, security: SESSION_SECURITY } },
    (request, reply) => {
      // HZ-511: a screenshot shot's test-env header counts here too, or the
      // UI would render the login page instead of the screen.
      const user = auth.getSessionUser(request.cookies[SESSION_COOKIE_NAME]) || testEnvUser(request.headers)
      if (!user) return reply.code(401).send({ error: 'login_required' })
      // HZ-563: the UI shows the Farm health entry only when this is true.
      // HZ-704: pinVerifiedUntil is when this session's PIN verification ends,
      // or null — a timestamp, never the PIN.
      const pinVerifiedUntil = auth.sessionPinVerifiedUntil(request.cookies[SESSION_COOKIE_NAME])
      // HZ-773: a sign-up not yet shown its PIN; a flag, never the PIN.
      const gatePinRevealPending = auth.gatePinRevealPending(user.id)
      return { user: { ...user, isAdmin: access.isOwner(user.id), pinVerifiedUntil, gatePinRevealPending } }
    },
  )

  // HZ-704: Lock ends this session's PIN verification now; the next gate or
  // Admin change asks for the PIN again. A browser session only: like the
  // other /api/auth/ routes, a token is not read and gets 401 login_required.
  // A cross-site request gets 403 cross_site_refused.
  fastify.post(
    '/api/auth/pin/lock',
    {
      config: { scope: 'public' },
      schema: { response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT }, security: SESSION_SECURITY },
    },
    (request, reply) => {
      const token = request.cookies[SESSION_COOKIE_NAME]
      if (!auth.getSessionUser(token)) return reply.code(401).send({ error: 'login_required' })
      // Only a cross-site request is refused: Lock grants nothing, and the
      // lax session cookie is not sent on a cross-site POST anyway.
      if (sameOrigin(request) === 'refused') return reply.code(403).send({ error: 'cross_site_refused' })
      auth.lockSession(token)
      return { ok: true }
    },
  )

  // Requires only a login session (not the PIN itself) — resetting your own
  // PIN can't be gated behind the PIN it's replacing. HZ-935: Admin's "Reset
  // PIN" has two modes on this one route (it keeps the `regenerate` name so
  // existing callers keep working):
  //   - random: no body, or one without a `pin`/`confirm` key. The server
  //     picks the PIN (crypto.randomInt) and returns it in this body, once. A
  //     cross-site request gets 403 cross_site_refused.
  //   - chosen: a body with a `pin` or `confirm` key, even null or empty, so a
  //     bad value never falls back to a random reset. Needs x-horizon-csrf
  //     (403 csrf_required): it sets a known secret. auth.setGatePin validates
  //     it (400 with a reason code) and the reply never echoes it.
  // Error bodies are reason codes only, and a body that fails to parse is 400
  // pin_format: the parser's own message can quote the PIN.
  fastify.post(
    '/api/auth/gate-pin/regenerate',
    {
      config: { scope: 'public' },
      schema: {
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
      errorHandler: (err, request, reply) => {
        if ((err.statusCode ?? 500) < 500) return reply.code(400).send({ error: 'pin_format' })
        request.log.error({ code: err.code }, 'gate PIN reset failed')
        return reply.code(500).send({ error: 'internal_error' })
      },
    },
    (request, reply) => {
      const user = auth.getSessionUser(request.cookies[SESSION_COOKIE_NAME])
      if (!user) return reply.code(401).send({ error: 'login_required' })
      reply.header('Cache-Control', 'no-store')
      const body = request.body
      if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
        return reply.code(400).send({ error: 'pin_format' })
      }
      const chosen = body != null && (Object.hasOwn(body, 'pin') || Object.hasOwn(body, 'confirm'))
      if (!chosen) {
        if (sameOrigin(request) === 'refused') return reply.code(403).send({ error: 'cross_site_refused' })
        return { ok: true, pin: auth.regenerateGatePin(user.id) }
      }
      if (sameOrigin(request) !== 'ok') return reply.code(403).send({ error: 'csrf_required' })
      const reason = auth.setGatePin(user.id, body.pin, body.confirm)
      if (reason) return reply.code(400).send({ error: reason })
      return { ok: true }
    },
  )

  // HZ-773: a sign-up's gate PIN, shown once on "Set up your first project".
  // A login session only (a token is not read, so 401), and a same-origin
  // request carrying x-horizon-csrf: it answers a secret, so a bare cookie
  // never passes. The PIN is in this one body only, never cached; anyone
  // already shown a PIN gets 409, with no PIN.
  fastify.post(
    '/api/auth/gate-pin/first',
    {
      config: { scope: 'public' },
      schema: { response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 409: ERROR_OBJECT }, security: SESSION_SECURITY },
    },
    (request, reply) => {
      const user = auth.getSessionUser(request.cookies[SESSION_COOKIE_NAME])
      if (!user) return reply.code(401).send({ error: 'login_required' })
      if (sameOrigin(request) !== 'ok') return reply.code(403).send({ error: 'csrf_required' })
      const pin = auth.revealFirstGatePin(user.id)
      if (pin == null) return reply.code(409).send({ error: 'pin_already_shown' })
      reply.header('Cache-Control', 'no-store')
      return { ok: true, pin }
    },
  )

  // ---- personal API tokens (HZ-179) ----
  // Managed from Admin with a browser session only (requireSession). The raw
  // token is in the 201 body of POST and nowhere else, ever.

  const TOKEN_ROUTE_RESPONSES = { 401: ERROR_OBJECT, 403: ERROR_OBJECT }

  fastify.get(
    '/api/tokens',
    { config: { scope: 'self' }, schema: { response: { 200: OK_OBJECT, ...TOKEN_ROUTE_RESPONSES }, security: SESSION_SECURITY } },
    (request, reply) => {
      if (!requireSession(request, reply)) return
      return { tokens: auth.listApiTokens(request.user.id) }
    },
  )

  fastify.post(
    '/api/tokens',
    {
      config: { scope: 'self' },
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            // At least one visible character, no control characters: the name
            // lands in the activity trail's `who` on every token action.
            name: { type: 'string', minLength: 1, maxLength: 60, pattern: '^[^\\u0000-\\u001f\\u007f]*\\S[^\\u0000-\\u001f\\u007f]*$' },
            expiresInDays: {
              type: 'integer',
              minimum: 1,
              maximum: auth.API_TOKEN_MAX_DAYS,
              default: auth.API_TOKEN_DEFAULT_DAYS,
            },
          },
        },
        response: { 201: OK_OBJECT, 400: ERROR_OBJECT, ...TOKEN_ROUTE_RESPONSES },
        security: SESSION_SECURITY,
      },
    },
    (request, reply) => {
      if (!requireSession(request, reply)) return
      const created = auth.createApiToken(request.user.id, request.body.name.trim(), request.body.expiresInDays)
      return reply.code(201).send(created)
    },
  )

  fastify.delete(
    '/api/tokens/:id',
    { config: { scope: 'self' }, schema: { params: idParam, response: { 200: OK_OBJECT, 404: ERROR_OBJECT, ...TOKEN_ROUTE_RESPONSES }, security: SESSION_SECURITY } },
    (request, reply) => {
      if (!requireSession(request, reply)) return
      if (!auth.revokeApiToken(request.user.id, request.params.id)) return reply.code(404).send({ error: 'token_not_found' })
      return { ok: true }
    },
  )

  // ---- agent definitions (HZ-9: hierarchical, git-versioned, UI-editable) ----

  fastify.get('/api/definitions', { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT } } }, () => definitions.listDefinitions())

  // Static segment registered alongside /:kind/:name — Fastify prefers it.
  fastify.get(
    '/api/definitions/effective',
    {
      config: { scope: 'member:effective' },
      schema: {
        querystring: {
          type: 'object',
          properties: {
            role: { type: 'string', maxLength: 100 },
            // agent selects the persona bucket (HZ-125) — a persona id is only
            // unique within one agent.
            agent: { type: 'string', maxLength: 100 },
            persona: { type: 'string', maxLength: 100 },
            project: { type: 'string', maxLength: 200 },
            repo: { type: 'string', maxLength: 300 },
          },
        },
        response: { 200: OK_OBJECT },
      },
    },
    // HZ-246: the served DB rules ride in as overrides, so the preview is what
    // an agent dispatched now would get.
    (request) => ({
      prompt: definitions.effectivePrompt({
        ...request.query,
        overrides: rulesStore.servedRulesFor(request.query.project, request.query.repo),
      }),
    }),
  )

  const definitionParams = {
    type: 'object',
    required: ['kind', 'name'],
    properties: { kind: { type: 'string' }, name: { type: 'string', maxLength: 200 } },
  }

  fastify.get(
    '/api/definitions/:kind/:name',
    { config: { scope: 'owner' }, schema: { params: definitionParams, response: { 200: OK_OBJECT, 404: ERROR_OBJECT } } },
    (request, reply) => {
      const def = definitions.readDefinition(request.params.kind, request.params.name)
      if (!def) return reply.code(404).send({ error: 'unknown_definition' })
      return def
    },
  )

  // Edits are human-gated (same PIN as approvals) and become git commits with
  // the actor in the message — git history is the audit trail. The actor is
  // always the authenticated session's own name, never client-supplied.
  // Global kinds (role/persona) affect every project; the UI labels them as such.
  fastify.put(
    '/api/definitions/:kind/:name',
    {
      config: { scope: 'owner' },
      schema: {
        params: definitionParams,
        body: {
          type: 'object',
          required: ['content'],
          properties: {
            content: { type: 'string', minLength: 1, maxLength: 20000 },
          },
        },
        response: {
          200: OK_OBJECT,
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { kind, name } = request.params
      const actor = actorOf(request)
      try {
        return definitions.writeDefinition(kind, name, request.body.content, actor)
      } catch (err) {
        if (err.code === 'unknown_definition') return reply.code(404).send({ error: err.code })
        if (err.code === 'rules_too_large') return reply.code(400).send({ error: err.code, limit: err.limit })
        if (err.code === 'credential_pattern') return reply.code(400).send({ error: err.code, matches: err.matches })
        if (err.code === 'empty_content') return reply.code(400).send({ error: err.code })
        if (err.code === 'git_dirty') return reply.code(409).send({ error: err.code })
        if (err.code === 'push_failed') {
          return reply.code(502).send({ error: err.code, commit: err.commit, detail: err.detail })
        }
        throw err
      }
    },
  )

  // ---- project and repo rules (HZ-246: DB versions over the .md defaults) ----
  // Saving and restoring are gate-grade (session + gate PIN, checked before
  // anything is read or written); the PIN is only ever passed to
  // humanAuthorized, never logged or echoed. History is append-only: restore
  // inserts a new version. The .md files are never written from here.

  const ruleParams = {
    type: 'object',
    required: ['scope', 'key'],
    properties: { scope: { type: 'string', maxLength: 20 }, key: { type: 'string', maxLength: 300 } },
  }

  function ruleTarget(request, reply) {
    const { scope, key } = request.params
    if (!rulesStore.isRuleScope(scope)) {
      reply.code(400).send({ error: 'bad_scope' })
      return null
    }
    if (!rulesStore.isRuleKey(scope, key)) {
      reply.code(400).send({ error: 'bad_key' })
      return null
    }
    return { scope, key }
  }

  const RULES_ERROR_STATUS = {
    bad_key: 400,
    bad_content: 400,
    rules_too_large: 400,
    credential_pattern: 400,
    unknown_version: 404,
    unverified_version: 409,
    rules_secret_not_configured: 503,
  }

  function rulesError(err, reply) {
    if (!(err instanceof rulesStore.RulesError) || !Object.hasOwn(RULES_ERROR_STATUS, err.code)) throw err
    const body = { error: err.code }
    if (err.limit !== undefined) body.limit = err.limit
    if (err.matches !== undefined) body.matches = err.matches
    return reply.code(RULES_ERROR_STATUS[err.code]).send(body)
  }

  // Every project and repo whose rules the owner can edit: those with a
  // rules file, plus DB projects and connected repos that have none. HZ-660:
  // a member (viewer set) gets only the named DB targets — their own — never
  // the file-only ones.
  function ruleTargets(scope, fileDefs, named, viewer) {
    const byKey = new Map()
    for (const def of viewer ? [] : fileDefs) {
      byKey.set(def.name, { scope, key: def.name, label: scope === 'repo' ? def.name.replace('__', '/') : def.name, file: true })
    }
    for (const name of named) {
      const key = definitions.rulesKey(scope, name)
      if (!rulesStore.isRuleKey(scope, key)) continue
      const file = byKey.has(key) || (!!viewer && fileDefs.some((def) => def.name === key))
      byKey.set(key, { scope, key, label: name, file })
    }
    return [...byKey.values()]
      .map((target) => ({ ...target, versions: rulesStore.listRuleVersions(scope, target.key).length }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  // `filtered`: request.viewer is unset for the owner, else { projectIds }.
  fastify.get('/api/rules/targets', { config: { scope: 'filtered' }, schema: { response: { 200: OK_OBJECT } } }, (request) => {
    const viewer = request.viewer
    const files = definitions.listDefinitions()
    const projects = store.listProjects({ checks: false }).filter((p) => !viewer || viewer.projectIds.has(p.id))
    const repos = store.listRepos().filter((r) => !viewer || viewer.projectIds.has(r.project_id))
    return {
      projects: ruleTargets('project', files.projects, projects.map((p) => p.name), viewer),
      repos: ruleTargets('repo', files.repos, repos.map((r) => r.repo), viewer),
    }
  })

  fastify.get(
    '/api/rules/:scope/:key/versions',
    { config: { scope: 'member:rule' }, schema: { params: ruleParams, response: { 200: OK_OBJECT, 400: ERROR_OBJECT } } },
    (request, reply) => {
      const target = ruleTarget(request, reply)
      if (!target) return
      const file = definitions.readDefinition(target.scope, target.key)
      return {
        ...target,
        default: { exists: !!file, path: file?.path ?? null, content: file?.content ?? '' },
        served_version: rulesStore.servedVersion(target.scope, target.key),
        versions: rulesStore.listRuleVersions(target.scope, target.key),
      }
    },
  )

  fastify.post(
    '/api/rules/:scope/:key',
    {
      config: { scope: 'member:rule' },
      schema: {
        params: ruleParams,
        body: {
          type: 'object',
          required: ['content'],
          properties: { content: { type: 'string', maxLength: 20000 } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 503: ERROR_OBJECT },
        security: AGENT_SETUP_SECURITY,
      },
    },
    (request, reply) => {
      // HZ-1051: a project or repo rule is a setup write; the marker is the
      // rule's own project (unknown or unconnected: null, so a token is refused).
      const setup = setupWriteGuard(request, reply, access.projectForScope('member:rule', request))
      if (!setup) return
      const target = ruleTarget(request, reply)
      if (!target) return
      try {
        const version = rulesStore.saveRule(target.scope, target.key, request.body.content, actorOf(request))
        setup.record(target.scope === 'project' ? 'project_rules' : 'repo_rules', target.key)
        return { ok: true, version }
      } catch (err) {
        return rulesError(err, reply)
      }
    },
  )

  fastify.post(
    '/api/rules/:scope/:key/versions/:version/restore',
    {
      config: { scope: 'member:rule' },
      schema: {
        params: {
          type: 'object',
          required: ['scope', 'key', 'version'],
          properties: { ...ruleParams.properties, version: { type: 'integer', minimum: 1 } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 503: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const target = ruleTarget(request, reply)
      if (!target) return
      try {
        return {
          ok: true,
          version: rulesStore.restoreRule(target.scope, target.key, request.params.version, actorOf(request)),
        }
      } catch (err) {
        return rulesError(err, reply)
      }
    },
  )

  // ---- Deploy targets (HZ-41, read-only) ----
  // The targets are rows in the deploy_target table (HZ-263) — this endpoint
  // only surfaces each target's on-disk deploy state for the Admin page.

  fastify.get('/api/admin/deploy-targets', { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT } } }, () => ({
    targets: deploy.listTargetStatuses(),
  }))

  // ---- Farm health (HZ-563, read-only) ----
  // Admins only. Serves the snapshot farmHealth.js's background loop cached —
  // never collects per request — through its allowlist serializer.
  fastify.get(
    '/api/admin/farm-health',
    { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT, 404: ERROR_OBJECT, 503: ERROR_OBJECT } } },
    (request, reply) => {
      if (!requireAdmin(request, reply)) return
      const snapshot = farmHealth.getFarmHealth()
      if (!snapshot) return reply.code(503).send({ error: 'farm_health_warming' })
      return farmHealth.toPublic(snapshot)
    },
  )

  // ---- Main branch health (HZ-1074) ----
  // Each connected repo whose main is red (mainChecks.js): the breaking
  // commit, its failing tests or command, and whether the owner released the
  // whole repo. A green repo is absent. Filtered: a member sees only the repos
  // of projects they belong to.
  fastify.get('/api/main-health', { config: { scope: 'filtered' }, schema: { response: { 200: OK_OBJECT } } }, (request) => {
    const viewer = request.viewer ?? null
    const repos = []
    for (const { repo, project_id: projectId } of store.listRepos({ backend: 'github' })) {
      if (viewer && !viewer.projectIds.has(projectId)) continue
      const red = mainRedOf(repo)
      if (red) repos.push({ repo, state: 'red', ...red })
    }
    return { repos }
  })

  // The owner releases a red commit's hold, for one item or the whole repo,
  // until the next red commit. Logged (main_hold_release and an item event);
  // the released items are kicked at once.
  const MAIN_HOLD_RELEASE_SCHEMA = {
    security: HUMAN_GATE_SECURITY,
    response: { 200: OK_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
  }
  fastify.post(
    '/api/items/:id/main-hold/release',
    // member:item, as every item write (HZ-658); only the owner may release.
    { config: { scope: 'member:item' }, schema: { params: idParam, ...MAIN_HOLD_RELEASE_SCHEMA } },
    (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!humanAuthorized(request, reply)) return
      const result = store.releaseMainHoldForItem(request.params.id, actorOf(request))
      if (result.error === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result.error) return reply.code(409).send({ error: result.error })
      return { ok: true, release: result.release, ...actionState(request.params.id) }
    },
  )
  fastify.post('/api/repos/:owner/:name/main-hold/release', { config: { scope: 'owner:strict' }, schema: MAIN_HOLD_RELEASE_SCHEMA }, (request, reply) => {
    if (!humanAuthorized(request, reply)) return
    const repo = `${request.params.owner}/${request.params.name}`
    if (!store.listRepos({ backend: 'github' }).some((r) => r.repo === repo)) return reply.code(404).send({ error: 'not_found' })
    const result = store.releaseMainHoldForRepo(repo, actorOf(request))
    if (result.error) return reply.code(409).send({ error: result.error })
    return { ok: true, release: result.release }
  })

  // ---- Flaky tests and test history (HZ-327) ----
  // Read-only. Flakes per repo, newest first: { repos: [{ repo, tests: [...] }] }.
  fastify.get('/api/admin/check-flakes', { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT } } }, () => checkFlakes.listFlakes())

  // ---- Productivity (HZ-549, read-only) ----
  // HZ-550: aggregated from Horizon's own DB (server/src/productivity.js). The
  // response schema is domain/productivity.schema.json, so the spec and the
  // serializer both enforce the contract. The only route that returns a run's
  // tokens or cost.
  fastify.get(
    '/api/admin/productivity',
    {
      config: { scope: 'owner' },
      schema: {
        querystring: PRODUCTIVITY_QUERY_SCHEMA,
        response: { 200: PRODUCTIVITY_RESPONSE_SCHEMA, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    (request, reply) => {
      if (!requireHumanSession(request, reply)) return
      if (!requireAdmin(request, reply)) return
      return productivityReport(request.query)
    },
  )

  // HO-841: Verify verdicts and Execute causes for the first N Tasks closed
  // after a day, beside firstPassYield over the same Tasks. Same guards as the
  // dashboard. The response is IDs, times and enums only
  // (domain/productivityVerify.schema.json) — no summary or evidence text.
  fastify.get(
    '/api/admin/productivity/verify',
    {
      config: { scope: 'owner' },
      schema: {
        querystring: PRODUCTIVITY_VERIFY_QUERY_SCHEMA,
        response: { 200: PRODUCTIVITY_VERIFY_RESPONSE_SCHEMA, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT },
        security: SESSION_SECURITY,
      },
    },
    (request, reply) => {
      if (!requireHumanSession(request, reply)) return
      if (!requireAdmin(request, reply)) return
      return verifyVerdictReport(request.query)
    },
  )

  // One repo's per-test history: runs, failures, flakes, last seen, median and
  // p95 duration. HZ-328 picks its blocking test set from this.
  fastify.get(
    '/api/admin/test-history',
    {
      config: { scope: 'owner' },
      schema: {
        querystring: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        response: { 200: OK_OBJECT },
      },
    },
    (request) => testResults.testHistory(request.query.repo),
  )

  // HZ-258: a target's Dry run — five read-only checks (deployDryRun.js). PIN
  // first, before the row is even looked up. The body must be empty: what is
  // probed comes only from the stored row, never from the request.
  fastify.post(
    '/api/admin/deploy-targets/:key/dry-run',
    {
      config: { scope: 'owner' },
      schema: {
        params: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' } },
        },
        body: { type: 'object', maxProperties: 0 },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
        security: HUMAN_GATE_SECURITY,
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { key } = request.params
      const target = findTargetByKey(key)
      if (!target) return reply.code(404).send({ error: 'deploy_target_not_found' })
      if (!deployDryRun.tryBeginDryRun(key)) return reply.code(409).send({ error: 'dry_run_in_progress' })
      try {
        const ranAt = new Date().toISOString()
        const results = await deployDryRun.runDryRun(target)
        request.log.info({ key, pass: results.map((r) => r.pass) }, 'deploy target dry run')
        return { key, ranAt, results }
      } finally {
        deployDryRun.endDryRun(key)
      }
    },
  )

  // HZ-259: Admin create / edit / delete of deploy targets. The schema checks
  // shape only; every rule (script inside infra/host, services the sudoers file
  // permits) is checkRunnable's, run by the deployTargets.js writers. PIN
  // first on every write, before any lookup; the body is never logged.

  const DEPLOY_TARGET_KEY = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }
  const DEPLOY_TARGET_FIELDS = {
    type: 'object',
    additionalProperties: false,
    required: ['repo', 'script', 'service', 'repoDir', 'stateKey', 'healthUrl', 'healthCheckType'],
    properties: {
      repo: { type: 'string', maxLength: 300, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' },
      script: { type: 'string', minLength: 1, maxLength: 300 },
      service: { type: 'string', minLength: 0, maxLength: 300 },
      repoDir: { type: 'string', minLength: 1, maxLength: 300 },
      stateKey: { type: 'string', minLength: 1, maxLength: 300 },
      healthUrl: { type: 'string', minLength: 1, maxLength: 300 },
      healthCheckType: { type: 'string', minLength: 1, maxLength: 300 },
      extraServices: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 300 } },
      venvDir: { type: ['string', 'null'], minLength: 1, maxLength: 300 },
      taskDir: { type: ['string', 'null'], minLength: 1, maxLength: 300 },
      buildCommand: { type: ['string', 'null'], minLength: 1, maxLength: 500 },
      containerImage: { type: ['string', 'null'], minLength: 1, maxLength: 500 },
      cpuLimit: { type: ['string', 'null'], minLength: 1, maxLength: 32 },
      memoryLimit: { type: ['string', 'null'], minLength: 1, maxLength: 32 },
    },
  }
  const DEPLOY_TARGET_WRITE_RESPONSES = {
    400: ERROR_OBJECT,
    401: ERROR_OBJECT,
    404: ERROR_OBJECT,
    409: ERROR_OBJECT,
  }
  const DEPLOY_TARGET_ERROR = {
    invalid: [400, 'deploy_target_invalid'],
    conflict: [409, 'deploy_target_conflict'],
    not_found: [404, 'deploy_target_not_found'],
  }

  function deployTargetResult(request, reply, result, action, okCode = 200) {
    if (!result.ok) {
      const [status, error] = DEPLOY_TARGET_ERROR[result.code]
      return reply.code(status).send(result.reason ? { error, reason: result.reason } : { error })
    }
    request.log.info({ key: request.params?.key ?? request.body.key, action, actor: actorOf(request) }, 'deploy target changed')
    return reply.code(okCode).send(result.target ? { ok: true, target: result.target } : { ok: true })
  }

  // The stored rows (script, repoDir, health URL…) for the overrides panel.
  // Rows hold no tokens or env values.
  fastify.get('/api/admin/deploy-targets/config', { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT } } }, () => ({
    targets: listTargets(),
  }))

  fastify.post(
    '/api/admin/deploy-targets',
    {
      config: { scope: 'owner' },
      schema: {
        body: {
          ...DEPLOY_TARGET_FIELDS,
          required: ['key', ...DEPLOY_TARGET_FIELDS.required],
          properties: { key: DEPLOY_TARGET_KEY, ...DEPLOY_TARGET_FIELDS.properties },
        },
        response: { 201: OK_OBJECT, ...DEPLOY_TARGET_WRITE_RESPONSES },
        security: AGENT_SETUP_SECURITY,
      },
    },
    (request, reply) => {
      // HZ-1051: the marker is that of the project body.repo is connected to.
      const setup = setupWriteGuard(request, reply, agentControl.projectOfRepo(request.body.repo))
      if (!setup) return
      const result = createTarget(targetFromBody(request.body.key, request.body))
      // HO-839: a new target's image is pre-pulled on the farm too.
      if (result.ok) {
        orchestrator.prePullOnImageChange(null, result.target?.containerImage)
        setup.record('deploy_target_create', request.body.key)
      }
      return deployTargetResult(request, reply, result, 'create', 201)
    },
  )

  fastify.put(
    '/api/admin/deploy-targets/:key',
    {
      config: { scope: 'owner' },
      schema: {
        params: { type: 'object', required: ['key'], properties: { key: DEPLOY_TARGET_KEY } },
        body: DEPLOY_TARGET_FIELDS,
        response: { 200: OK_OBJECT, ...DEPLOY_TARGET_WRITE_RESPONSES },
        security: AGENT_SETUP_SECURITY,
      },
    },
    (request, reply) => {
      // HZ-1051: for a token, the row's current repo and body.repo must be in
      // the same project, and that project's marker must be on — an agent
      // cannot move a target into or out of another project.
      const before = findTargetByKey(request.params.key)
      const projectId = agentControl.projectOfRepo(request.body.repo)
      if (request.auth?.via === 'token' && before && agentControl.projectOfRepo(before.repo) !== projectId) {
        return reply.code(403).send({ error: 'agent_cross_project' })
      }
      const setup = setupWriteGuard(request, reply, projectId)
      if (!setup) return
      const imageBefore = before?.containerImage ?? null
      const result = updateTarget(request.params.key, request.body)
      // HO-839: a changed image is pre-pulled on the farm, off this request.
      if (result.ok) {
        orchestrator.prePullOnImageChange(imageBefore, result.target?.containerImage)
        setup.record('deploy_target_update', request.params.key)
      }
      return deployTargetResult(request, reply, result, 'update')
    },
  )

  fastify.delete(
    '/api/admin/deploy-targets/:key',
    {
      config: { scope: 'owner' },
      schema: {
        params: { type: 'object', required: ['key'], properties: { key: DEPLOY_TARGET_KEY } },
        response: { 200: OK_OBJECT, ...DEPLOY_TARGET_WRITE_RESPONSES },
        security: HUMAN_GATE_SECURITY,
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      return deployTargetResult(request, reply, deleteTarget(request.params.key), 'delete')
    },
  )

  // ---- GitHub sync configuration (from the UI) ----

  fastify.get('/api/sync/status', { config: { scope: 'owner' }, schema: { response: { 200: OK_OBJECT } } }, () => forKind('github').tracker.getSyncState())

  // Save the shared GitHub token (validated before persisting).
  fastify.post(
    '/api/sync/token',
    {
      config: { scope: 'owner' },
      schema: {
        body: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string', minLength: 10 } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const token = request.body.token.trim()
      const check = await forKind('github').vcs.validateToken(token)
      if (!check.ok) return reply.code(400).send({ error: check.error })
      setSetting('github_token', token)
      // The token's identity backs the comment-ingestion echo guard: comments
      // authored by this login are Horizon's own mirrors, never feedback.
      setSetting('github_login', check.login)
      await forKind('github').tracker.pollOnce(request.log)
      broadcast()
      return { ok: true, login: check.login }
    },
  )

  // HZ-662: `self` scope — any signed-in user may create a project. The owner's
  // is `internal`, exactly as before. Anyone else's is `tenant`, with its
  // creator as its one member; the farm holds a tenant project's items until
  // the owner sets its credential reference and run user (PUT .../isolation).
  // An API-token caller is judged by the token's user, like a session.
  fastify.post(
    '/api/projects',
    {
      config: { scope: 'self' },
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', minLength: 2, maxLength: 80 } },
        },
        response: { 200: OK_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const owner = access.isOwner(request.user?.id)
      const result = store.createProject(request.body.name.trim(), owner ? {} : { isolation: 'tenant', memberId: request.user.id })
      if (result.error === 'exists') return reply.code(409).send({ error: 'A project with that name already exists' })
      orchestrator.ensureFarm(request.log) // first project => farm comes up for it
      broadcast()
      return result
    },
  )

  // HZ-659: the projects the caller belongs to — every project for the owner.
  // A member's rows carry only the fields their board does (boardView.js), so
  // isolation refs and a repo's Admin settings stay the owner's.
  fastify.get('/api/projects', { config: { scope: 'filtered' }, schema: { response: { 200: OK_OBJECT } } }, (request) => {
    const viewer = request.viewer ?? null
    const projects = store.listProjects({ viewer, backends: true })
    return { projects: viewer ? projects.map(memberProject) : projects }
  })

  // HO-870: the 409 when a repo's items already carry another backend — it
  // names both, as text and as fields.
  const backendConflictBody = ({ itemBackend, backend }) => ({
    error: `Repository items use ${itemBackend}; cannot connect as ${backend}`,
    itemBackend,
    backend,
  })

  // Connect a repo to a project; issues from it start syncing immediately.
  // HO-870: `backend` is optional and defaults to github. A repo whose items
  // carry another backend is refused with 409 before any GitHub call.
  // HO-879: an sl connect stores the row and makes no GitHub call at all —
  // validateRepo, pollRepo and webhooks.ensure below are GitHub-only, and the
  // poller and createIssue paths skip sl repos. Its default branch and
  // webhook stay null.
  fastify.post(
    '/api/projects/:id/repos',
    {
      config: { scope: 'owner' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 }, backend: { type: 'string', enum: [...BACKENDS] } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      // HZ-1051: a session keeps today's no-PIN connect; a token needs the
      // project's marker on, checked before any GitHub call.
      const setup = setupWriteGuard(request, reply, request.params.id, { pin: false })
      if (!setup) return
      const repo = forKind('github').vcs.parseRepo(request.body.repo)
      if (!repo) {
        return reply
          .code(400)
          .send({ error: 'Repository must be owner/name or a github.com URL, e.g. https://github.com/FinTekkers/shoreward' })
      }
      const backend = request.body.backend ?? DEFAULT_BACKEND
      const clash = store.backendConflict(repo, backend)
      if (clash) return reply.code(409).send(backendConflictBody(clash))
      if (backend !== DEFAULT_BACKEND) {
        const stored = store.addRepoToProject(request.params.id, repo, backend)
        if (stored.error === 'project_not_found') return reply.code(404).send({ error: 'Project not found' })
        if (stored.error === 'repo_already_connected') return reply.code(409).send({ error: 'That repository is already connected' })
        if (stored.error === 'backend_conflict') return reply.code(409).send(backendConflictBody(stored))
        setup.record('repo_connect', repo)
        broadcast()
        return { ...stored, defaultBranch: null, webhook: null }
      }
      const check = await forKind(backend).vcs.validateRepo(repo, getToken())
      if (!check.ok) return reply.code(400).send({ error: check.error })
      const canonical = check.fullName || repo
      const result = store.addRepoToProject(request.params.id, canonical, backend)
      if (result.error === 'project_not_found') return reply.code(404).send({ error: 'Project not found' })
      if (result.error === 'repo_already_connected') {
        return reply.code(409).send({ error: 'That repository is already connected' })
      }
      if (result.error === 'backend_conflict') return reply.code(409).send(backendConflictBody(result))
      // HZ-425: the default branch came with validateRepo's read.
      store.setDefaultBranch(canonical, check.defaultBranch)
      await forRepo(repo).tracker.pollRepo(repo, request.log).catch(() => {})
      // HZ-244: set up the repo's GitHub webhook. Never fails the connect — the
      // outcome rides along as `webhook` for Admin to show.
      const webhook = await webhooks.ensure(canonical).catch(() => ({ status: 'error', lastResponseCode: null, reason: null }))
      // HZ-1103: the farm clones the new repo's hub now, with no restart.
      // Not awaited, and it never throws: the connect's reply is unchanged.
      orchestrator.syncFarmHubs(request.log)
      setup.record('repo_connect', canonical)
      broadcast()
      return { ...result, defaultBranch: store.getDefaultBranch(canonical)?.branch ?? null, webhook }
    },
  )

  // HO-879: switch a connected repo's backend in place. Owner and gate PIN,
  // like the other repo writes. 409 backend_locked once the repo has items —
  // the server enforces this, whatever the UI's picker shows.
  fastify.put(
    '/api/projects/:id/repos/backend',
    {
      config: { scope: 'owner' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo', 'backend'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 }, backend: { type: 'string', enum: [...BACKENDS] } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.setRepoBackend(request.params.id, request.body.repo, request.body.backend)
      if (result.error === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result.error === 'backend_locked') {
        return reply.code(409).send({
          error: 'backend_locked',
          message: 'This repository already has items. Its backend cannot change.',
          backend: result.backend,
        })
      }
      if (result.error) return reply.code(400).send({ error: result.error })
      broadcast()
      return { ...result, url: repoLinks(result.backend, result.repo).url }
    },
  )

  // HZ-244: each connected repo's webhook status, read live from GitHub's hooks
  // API. Read-only — one GET per repo; a failure is that row's `error`, never a
  // 5xx for the list.
  fastify.get(
    '/api/projects/:id/repos/webhooks',
    {
      config: { scope: 'owner' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      // HZ-1051: one of the 9 setup actions, so a token needs the marker on
      // and its check is recorded in the project's activity even though this
      // is a GET — keep the record() call. A session is unchanged.
      const setup = setupWriteGuard(request, reply, request.params.id, { pin: false })
      if (!setup) return
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      const settled = await Promise.allSettled(project.repos.map((r) => webhooks.inspect(r.repo)))
      setup.record('webhook_check', project.name)
      return {
        webhooks: project.repos.map((r, i) => ({
          repo: r.repo,
          ...(settled[i].status === 'fulfilled'
            ? settled[i].value
            : { status: 'error', lastResponseCode: null, reason: null }),
        })),
      }
    },
  )

  // HZ-244: Fix webhook — creates a missing hook (POST) or repairs our own
  // mismatched one (PATCH on its id). Gate-PIN protected like every Admin
  // write, checked before any lookup so a bad PIN never reaches GitHub.
  fastify.post(
    '/api/projects/:id/repos/webhook/fix',
    {
      config: { scope: 'owner' },
      schema: {
        security: AGENT_SETUP_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 502: ERROR_OBJECT, 503: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const setup = setupWriteGuard(request, reply, request.params.id)
      if (!setup) return
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      const repo = project.repos.find((r) => r.repo === request.body.repo)?.repo
      if (!repo) return reply.code(404).send({ error: 'That repository is not connected to this project' })
      const { action, status, lastResponseCode, reason, httpStatus } = await webhooks.fix(repo)
      if (status === 'error') {
        if (reason === 'secret_not_configured') return reply.code(503).send({ error: 'webhook_secret_not_configured' })
        if (reason === 'webhook_url_not_public') return reply.code(503).send({ error: 'webhook_url_not_public' })
        request.log.warn({ repo, httpStatus }, 'webhook fix failed')
        return reply.code(502).send({ error: httpStatus ? `GitHub returned ${httpStatus}` : 'GitHub could not be reached' })
      }
      request.log.info({ repo, action }, 'webhook fixed')
      setup.record('webhook_fix', repo)
      return { ok: true, repo, action, webhook: { status, lastResponseCode, reason } }
    },
  )

  // Activate a project. Activate only — it never enables the project (HZ-208).
  // No farm restart and no cancel — `restarting` stays in the body, always false.
  // HZ-659: `member:project`. Every caller's own user.active_project_id is
  // set; only the owner's call also moves the global setting the farm and the
  // board read, so one member never changes another's active project.
  fastify.post(
    '/api/projects/:id/activate',
    {
      config: { scope: 'member:project' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      const owner = access.isOwner(request.user?.id)
      const activeId = owner ? getActiveProjectId() : store.getUserActiveProject(request.user.id)
      store.setUserActiveProject(request.user.id, project.id)
      if (project.id === activeId) {
        return { ok: true, alreadyActive: true }
      }
      if (owner) setSetting('active_project_id', String(project.id))
      // HZ-661: a member's board shows their own active project, so their
      // switch needs a frame too. Every other tab's view is unchanged.
      broadcast()
      return { ok: true, restarting: false }
    },
  )

  // HZ-207: turn a project's dispatch on or off. A flag write only — no farm
  // restart, and no step in any project is cancelled or re-queued. HZ-208:
  // gate-PIN protected, checked before the project lookup so a bad PIN never
  // touches state.
  fastify.post(
    '/api/projects/:id/enabled',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['enabled'],
          properties: { enabled: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      const result = orchestrator.setProjectEnabled(project.id, request.body.enabled, request.log)
      if (result.error) return reply.code(409).send({ error: result.error })
      broadcast()
      return result
    },
  )

  // HZ-248: 'Validate project' — the six read-only onboarding pre-flight
  // checks (projectValidate.js). PIN first, before the project lookup, the
  // same model as the Dry run; the body must be empty. Check commands can take
  // minutes, so this answers 202 at once and the run finishes in the
  // background; GET /validation reads the stored result.
  fastify.post(
    '/api/projects/:id/validate',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: { type: 'object', maxProperties: 0 },
        response: { 202: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const project = store.listProjects({ checks: false }).find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      if (!projectValidate.tryBeginValidation(project.id)) return reply.code(409).send({ error: 'validation_in_progress' })
      const startedAt = new Date().toISOString()
      // HZ-659: a member's run skips the checks that use the shared token.
      const tokenChecks = access.isOwner(request.user?.id)
      projectValidate
        .validateProject(project, { who: actorOf(request), log: fastify.log, tokenChecks })
        .catch((err) => fastify.log.error(`project validation crashed: ${projectValidate.scrub(err?.message ?? err)}`))
        .finally(() => {
          projectValidate.endValidation(project.id)
          broadcast()
        })
      return reply.code(202).send({ projectId: project.id, running: true, startedAt })
    },
  )

  fastify.get(
    '/api/projects/:id/validation',
    {
      config: { scope: 'member:project' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const project = store.listProjects({ checks: false }).find((p) => p.id === request.params.id)
      if (!project) return reply.code(404).send({ error: 'Project not found' })
      return {
        projectId: project.id,
        running: projectValidate.isValidating(project.id),
        latest: store.latestValidation(project.id),
      }
    },
  )

  // HZ-270: a project's Autopilot mode. Gate-PIN protected exactly like
  // /enabled, checked before the lookup so a bad PIN never touches state. A
  // flag write only: no gate, PR or GitHub path runs from here.
  fastify.post(
    '/api/projects/:id/autopilot',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['mode'],
          additionalProperties: false,
          properties: { mode: { type: 'string', enum: store.AUTOPILOT_MODES } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.setProjectAutopilot(request.params.id, request.body.mode, actorOf(request))
      if (result.error) return reply.code(404).send({ error: 'Project not found' })
      broadcast()
      return { ok: true, projectId: request.params.id, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HZ-535: the switch for a project's own definitions
  // (farm/projects/<slug>/personas.json). Gate-PIN protected exactly like
  // /autopilot, checked before the lookup so a bad PIN never touches state.
  fastify.post(
    '/api/projects/:id/definitions-enabled',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['enabled'],
          additionalProperties: false,
          properties: { enabled: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.setProjectDefinitionsEnabled(request.params.id, request.body.enabled, actorOf(request))
      if (result.error) return reply.code(404).send({ error: 'Project not found' })
      broadcast()
      return { ok: true, projectId: request.params.id, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HO-862: the switch for a project's web-page visuals. Gate-PIN protected
  // like /definitions-enabled, checked before the lookup so a bad PIN never
  // touches state. A tenant project cannot turn it on (409).
  fastify.post(
    '/api/projects/:id/visual-pages',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['enabled'],
          additionalProperties: false,
          properties: { enabled: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.setProjectVisualPagesEnabled(request.params.id, request.body.enabled, actorOf(request))
      if (result.error === 'not_found') return reply.code(404).send({ error: 'Project not found' })
      if (result.error === 'tenant') return reply.code(409).send({ error: 'Web-page visuals are not available for tenant projects' })
      broadcast()
      return { ok: true, projectId: request.params.id, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HZ-1051: a project's Agent control switch (agentControl.js). Owner only
  // (the route guard answers anyone else 404) and a browser session with the
  // PIN — a token gets 403, so no agent can turn it on. Checked before the
  // lookup so a refusal never touches state. With it on, EVERY personal token
  // of a user who can reach the project (in practice the owner's, CI scripts
  // included) may make its setup writes; reads are not limited by it. Turning
  // it off stops them on the next request.
  fastify.post(
    '/api/projects/:id/agent-control',
    {
      config: { scope: 'owner' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['enabled'],
          // propertyNames, not additionalProperties: false, which Fastify's
          // ajv strips silently — an extra key is refused outright.
          propertyNames: { enum: ['enabled'] },
          properties: { enabled: { type: 'boolean' } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = agentControl.setAgentControl(request.params.id, request.body.enabled, actorOf(request))
      if (result.error) return reply.code(404).send({ error: 'Project not found' })
      broadcast()
      return { ok: true, projectId: request.params.id, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HZ-662: a tenant project's GitHub credential reference and run user. Owner
  // only (the route guard answers anyone else 404) and gate-PIN protected,
  // checked before the lookup so a bad PIN never touches state. The ref must
  // be a $NAME reference — anything else is a 400 that stores nothing and
  // echoes nothing. A key left out is unchanged; null clears it. `isolation`
  // itself cannot change here. A change re-kicks the project's items, so a
  // hold clears at once.
  fastify.put(
    '/api/projects/:id/isolation',
    {
      config: { scope: 'owner' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            githubTokenRef: { type: ['string', 'null'], pattern: TOKEN_REF_RE.source },
            runUser: { type: ['string', 'null'], pattern: RUN_USER_RE.source },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 403: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      const result = store.setProjectIsolation(request.params.id, request.body, actorOf(request))
      if (result.error === 'not_found') return reply.code(404).send({ error: 'Project not found' })
      if (result.error === 'invalid_ref') return reply.code(400).send({ error: 'githubTokenRef must be a $NAME reference' })
      if (result.error === 'invalid_run_user') return reply.code(400).send({ error: 'runUser must be a lower-case user name' })
      if (result.changed) {
        orchestrator.kickProjectItems(request.params.id)
        broadcast()
      }
      return { ok: true, projectId: request.params.id, isolation: result.isolation, githubTokenRef: result.githubTokenRef, runUser: result.runUser }
    },
  )

  // ---- HO-880: owner-only import into a new project on another backend ----
  // Copies every item of `sourceProjectId` into `targetProjectId` (its one
  // connected repo, or `targetRepo`), whose backend must differ: open items
  // get new tracker records through the target repo's Tracker port, closed
  // ones are copied as history, every copy keeps its source item's id, and the
  // source items become read-only. One project_event per run. A re-run creates
  // nothing twice (importProject.js).
  //
  // owner:strict: any non-owner — a member of either project included — gets
  // 403 owner_required from the guard, in onRequest, before the body is read,
  // so nothing is read or written for them. Not under /api/projects/:id/,
  // whose routes answer a non-member 404 by design. Then the gate PIN, as for
  // every owner write that changes a project.
  fastify.post(
    '/api/project-imports',
    {
      config: { scope: 'owner:strict' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        body: {
          type: 'object',
          required: ['sourceProjectId', 'targetProjectId'],
          additionalProperties: false,
          properties: {
            sourceProjectId: { type: 'integer', minimum: 1 },
            targetProjectId: { type: 'integer', minimum: 1 },
            targetRepo: { type: 'string', minLength: 3, maxLength: 200 },
          },
        },
        response: {
          200: OK_OBJECT,
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          403: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
      },
    },
    async (request, reply) => {
      if (!access.isOwner(request.user?.id)) return reply.code(403).send({ error: 'owner_required' })
      if (!humanAuthorized(request, reply)) return
      const { sourceProjectId, targetProjectId, targetRepo = null } = request.body
      const result = await importProject({
        sourceProjectId,
        targetProjectId,
        targetRepo,
        who: actorOf(request),
        trackerFor: (repo) => forRepo(repo).tracker,
      })
      if (result.error) {
        const { status, ...body } = result
        if (body.error === 'not_found') body.error = 'Project not found'
        return reply.code(status).send(body)
      }
      broadcast()
      return result
    },
  )

  // ---- HZ-542: a project's own definitions files (Admin "Project definitions") ----
  // Keyed by the project's slug (its rules key), not its id, because that is
  // the farm/projects/<slug>/ directory. Reads never write. A save is gate-PIN
  // protected, checked before anything is read, and becomes one HZ-9 commit
  // touching only farm/projects/<slug>/<file>.

  const PROJECT_DEFINITION_ERROR_STATUS = {
    unknown_project: 404,
    unknown_file: 404,
    definitions_too_large: 400,
    credential_pattern: 400,
    invalid_definitions: 400,
    tool_not_allowed: 400,
    anchor_not_allowed: 400,
    git_dirty: 409,
    push_failed: 502,
  }

  // Only the listed fields leave: never the saved value itself. `message` is
  // sent only when the error set one; otherwise Error's own is just the code.
  function projectDefinitionError(err, reply) {
    if (!(err instanceof definitions.DefinitionError) || !Object.hasOwn(PROJECT_DEFINITION_ERROR_STATUS, err.code)) throw err
    const body = { error: err.code }
    for (const key of ['limit', 'matches', 'detail', 'tool', 'anchor', 'commit']) {
      if (Object.hasOwn(err, key)) body[key] = err[key]
    }
    if (err.message !== err.code) body.message = err.message
    return reply.code(PROJECT_DEFINITION_ERROR_STATUS[err.code]).send(body)
  }

  const projectSlugParams = {
    type: 'object',
    required: ['slug'],
    properties: { slug: { type: 'string', minLength: 1, maxLength: 200 } },
  }
  const projectDefinitionFileParams = {
    type: 'object',
    required: ['slug', 'file'],
    properties: { slug: { type: 'string', minLength: 1, maxLength: 200 }, file: { type: 'string', maxLength: 200 } },
  }

  fastify.get(
    '/api/projects/:slug/definitions',
    { config: { scope: 'member:slug' }, schema: { params: projectSlugParams, response: { 200: OK_OBJECT, 404: ERROR_OBJECT } } },
    (request, reply) => {
      const view = projectDefinitions.readProjectDefinitions(request.params.slug)
      if (!view) return reply.code(404).send({ error: 'unknown_project' })
      return view
    },
  )

  fastify.get(
    '/api/projects/:slug/definitions/:file/history',
    { config: { scope: 'member:slug' }, schema: { params: projectDefinitionFileParams, response: { 200: OK_OBJECT, 404: ERROR_OBJECT } } },
    (request, reply) => {
      try {
        return { history: projectDefinitions.projectDefinitionHistory(request.params.slug, request.params.file) }
      } catch (err) {
        return projectDefinitionError(err, reply)
      }
    },
  )

  fastify.put(
    '/api/projects/:slug/definitions/:file',
    {
      config: { scope: 'member:slug' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: projectDefinitionFileParams,
        body: {
          type: 'object',
          required: ['content'],
          properties: { content: { type: 'object' } },
        },
        response: {
          200: OK_OBJECT,
          400: ERROR_OBJECT,
          401: ERROR_OBJECT,
          404: ERROR_OBJECT,
          409: ERROR_OBJECT,
          502: ERROR_OBJECT,
        },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { slug, file } = request.params
      try {
        return projectDefinitions.writeProjectDefinition(slug, file, request.body.content, actorOf(request))
      } catch (err) {
        return projectDefinitionError(err, reply)
      }
    },
  )

  // HZ-370: the project's default "Runs on" for one step (Admin), used when an
  // item has no choice of its own — including steps 0-2, which run before
  // anyone opens the item. PIN-gated like /autopilot, checked before the
  // lookup. Only steps domain/steps.json marks providerOverrideEligible take
  // one: deploy and gates are a 400 and nothing is saved. PUT because it sets
  // a value idempotently, like the item route.
  fastify.put(
    '/api/projects/:id/step-providers/:stepIndex',
    {
      config: { scope: 'member:project' },
      schema: {
        security: AGENT_SETUP_SECURITY,
        params: {
          type: 'object',
          required: ['id', 'stepIndex'],
          properties: { id: { type: 'integer', minimum: 1 }, stepIndex: { type: 'integer', minimum: 0 } },
        },
        body: {
          type: 'object',
          required: ['provider'],
          // propertyNames, not additionalProperties: false, which Fastify's
          // ajv strips silently — an extra key is refused outright.
          propertyNames: { enum: ['provider'] },
          properties: { provider: { type: 'string', enum: ['default', ...choiceValues()] } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const { id, stepIndex } = request.params
      const setup = setupWriteGuard(request, reply, id)
      if (!setup) return
      const result = store.setProjectStepProvider(id, stepIndex, request.body.provider, actorOf(request))
      if (result.error === 'not_found') return reply.code(404).send({ error: 'Project not found' })
      if (result.error) return reply.code(400).send({ error: result.error })
      // HZ-1051: a change is already one step_provider row naming the token
      // (the store's); only a same-value write needs the agent's own entry.
      if (result.unchanged) setup.record('step_provider', String(stepIndex))
      broadcast()
      return { ok: true, projectId: id, stepIndex, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HZ-1035: Admin's one Save for Runs on — the project default and any step
  // overrides, as the exact list of changes the page's summary shows, behind
  // one gate PIN (checked before the lookup). All or nothing: an ineligible
  // step (deploy, a gate) or a bad value is a 400, a `from` another admin's
  // save has since changed is a 409, and either way nothing is written.
  const RUNS_ON_VALUE = { type: 'string', enum: ['default', ...choiceValues()] }
  fastify.put(
    '/api/projects/:id/runs-on',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
        body: {
          type: 'object',
          required: ['changes'],
          propertyNames: { enum: ['changes'] },
          properties: {
            changes: {
              type: 'array',
              minItems: 1,
              // Every override-eligible step, plus the default.
              maxItems: STEPS.filter((step) => step.kind === 'agent' && step.providerOverrideEligible).length + 1,
              items: {
                type: 'object',
                required: ['target', 'from', 'to'],
                propertyNames: { enum: ['target', 'from', 'to'] },
                properties: {
                  target: { anyOf: [{ type: 'string', enum: ['default'] }, { type: 'integer', minimum: 0 }] },
                  from: RUNS_ON_VALUE,
                  to: RUNS_ON_VALUE,
                },
              },
            },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { id } = request.params
      const result = store.setProjectRunsOn(id, request.body.changes, actorOf(request))
      if (result.error === 'not_found') return reply.code(404).send({ error: 'Project not found' })
      if (result.error === 'stale') return reply.code(409).send({ error: result.error, target: result.target })
      if (result.error) return reply.code(400).send({ error: result.error, target: result.target })
      broadcast()
      return { ok: true, projectId: id, applied: result.applied, runsOnDefault: result.runsOnDefault, providerDefaults: result.providerDefaults }
    },
  )

  // HZ-274: the WhatsApp kill switch. The concierge forwards
  // 'autopilot off <project>' here; turning Autopilot on or to shadow stays
  // Admin + PIN only. There is no mode field — this route can only write
  // 'off' — and a body naming any other key is a 400.
  //
  // The shared waCallerOk ladder runs before the project lookup, with isOwner
  // as its 403 step, so a non-owner gets one
  // identical refusal whether or not the project exists and learns nothing
  // about its setting. 404 is reachable by the owner only.
  fastify.post(
    '/api/projects/autopilot-off-via-whatsapp',
    {
      config: { scope: 'wa' },
      schema: {
        body: {
          type: 'object',
          required: ['project', 'senderJid'],
          // propertyNames, not additionalProperties: false — Fastify's ajv
          // silently strips unknown keys under the latter, and a body that
          // tries to carry a mode, PIN or rules must be refused outright.
          propertyNames: { enum: ['project', 'senderJid'] },
          properties: {
            project: { type: 'string', minLength: 1, maxLength: 200 },
            senderJid: { type: 'string', minLength: 1, maxLength: 120 },
          },
        },
      },
    },
    (request, reply) => {
      if (!waCallerOk(request, reply, request.body.senderJid, { allowed: isOwner, refusal: 'refused' })) return
      const project = store.findProjectByName(request.body.project)
      if (!project) return reply.code(404).send({ error: 'project_not_found' })
      // The audit row records the source; no jid is stored.
      const result = store.setProjectAutopilot(project.id, 'off', 'Owner via WhatsApp')
      if (result.error) return reply.code(404).send({ error: 'project_not_found' })
      broadcast()
      return { ok: true, project: project.name, old: result.old, new: result.new, ...(result.unchanged ? { unchanged: true } : {}) }
    },
  )

  // HZ-659: gate-PIN protected like every other repo write, checked before the
  // lookup so a bad PIN never touches state.
  fastify.post(
    '/api/projects/:id/repos/disconnect',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        response: { 200: OK_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const result = store.removeRepoFromProject(request.params.id, request.body.repo)
      if (result.error) return reply.code(404).send({ error: 'That repository is not connected to this project' })
      broadcast()
      return result
    },
  )

  // HZ-245: a repo's check commands (install, test, lint, e2e). Gate-PIN
  // protected for a session: these commands judge every agent's work. HZ-1051:
  // a token may write them only while the project's Agent control is on — the
  // owner's choice, checked on this request. Checked before the repo lookup
  // so a refusal never touches state. Reading them needs only a login — they
  // ride on snapshot()'s projects.
  const CHECK_COMMAND_SCHEMA = { type: 'string', maxLength: 2000 }
  // HZ-750: the slots whose fix rounds first re-run only the failed tests.
  const TARGETED_SCHEMA = {
    type: 'array',
    items: { type: 'string', enum: store.TARGETABLE_SLOTS },
    uniqueItems: true,
    maxItems: store.TARGETABLE_SLOTS.length,
  }
  fastify.put(
    '/api/projects/:id/repos/checks',
    {
      config: { scope: 'member:project' },
      schema: {
        security: AGENT_SETUP_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          additionalProperties: false,
          properties: {
            repo: { type: 'string', minLength: 1, maxLength: 300 },
            install: CHECK_COMMAND_SCHEMA,
            test: CHECK_COMMAND_SCHEMA,
            lint: CHECK_COMMAND_SCHEMA,
            e2e: CHECK_COMMAND_SCHEMA,
            screenshots: CHECK_COMMAND_SCHEMA,
            targeted: TARGETED_SCHEMA,
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      const setup = setupWriteGuard(request, reply, request.params.id)
      if (!setup) return
      const { repo, targeted, ...checks } = request.body
      const result = store.setRepoCheckCommands(request.params.id, repo, checks, targeted)
      if (result.error) return reply.code(404).send({ error: 'That repository is not connected to this project' })
      setup.record('repo_checks', repo)
      broadcast()
      return { ok: true, repo, checks: result.checks, targeted: result.targeted }
    },
  )

  // ---- HZ-697: a tenant member connects their own repo, and sets its checks ----
  // `member:project`, so anyone but the project's members (and the owner) gets
  // the guard's 404 and the handler never runs. A project that is not a
  // tenant project is a 404 too — told only to its own members. Writes need a
  // browser session plus the gate PIN, checked before anything is read.
  //
  // The token is checked against GitHub before anything is written, and is
  // never logged, stored in the DB or echoed — the 400 for a malformed one
  // names the field and pattern only. It lands in tenantTokens' 0600 file,
  // whose path comes from the project id alone.
  const TENANT_NOT_FOUND = { error: 'not_a_tenant_project' }
  // Charset and length only: tokenCheck refuses a classic token by its
  // prefix with a message that says why, and the published schema carries no
  // token-shaped value.
  const TENANT_TOKEN_SCHEMA = { type: 'string', minLength: 20, maxLength: 300, pattern: '^[A-Za-z0-9_]+$' }
  const TENANT_CONNECT_CONFLICT = {
    repo_already_connected: 'That repository is already connected',
    tenant_project_has_repo: 'This project already has a repository',
    // HO-870: fixed text — a tenant connect is always github, and sl is the only other backend.
    backend_conflict: 'Repository items use sl; cannot connect as github',
  }
  const isTenantProject = (id) => db.prepare('SELECT isolation FROM project WHERE id = ?').get(id)?.isolation === 'tenant'

  fastify.post(
    '/api/tenant/projects/:id/repos',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo', 'token'],
          // Fastify strips unknown keys under additionalProperties: false;
          // propertyNames runs first, so an extra key is a 400 instead.
          propertyNames: { enum: ['repo', 'token'] },
          additionalProperties: false,
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 }, token: TENANT_TOKEN_SCHEMA },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT, 409: ERROR_OBJECT, 500: ERROR_OBJECT, 502: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const projectId = request.params.id
      if (!isTenantProject(projectId)) return reply.code(404).send(TENANT_NOT_FOUND)
      const parsed = forKind('github').vcs.parseRepo(request.body.repo)
      if (!parsed) return reply.code(400).send({ error: 'Repository must be owner/name or a github.com URL' })
      const conflict = (repo) => {
        const refusal = store.tenantConnectRefusal(projectId, repo)
        return refusal ? reply.code(409).send({ error: refusal, message: TENANT_CONNECT_CONFLICT[refusal] }) : null
      }
      if (conflict(parsed)) return
      const check = await checkTenantToken(parsed, request.body.token)
      if (!check.ok) {
        const { error, message, permission } = check
        return reply.code(check.status).send({ error, message, ...(permission ? { permission } : {}) })
      }
      const repo = check.fullName
      if (conflict(repo)) return

      try {
        tenantTokens.writeTenantToken(projectId, request.body.token)
      } catch (err) {
        request.log.error({ projectId, reason: err.message }, 'tenant token file not written')
        return reply.code(500).send({ error: 'token_store_failed' })
      }
      // From here on, any failure removes the token file again.
      let result
      try {
        await provisionRunUser(projectId)
      } catch {
        tenantTokens.removeTenantToken(projectId)
        request.log.warn({ projectId }, 'tenant run user not provisioned')
        return reply.code(502).send({ error: 'run_user_provision_failed' })
      }
      try {
        result = store.setTenantConnection(projectId, repo, actorOf(request))
      } catch (err) {
        tenantTokens.removeTenantToken(projectId)
        throw err
      }
      if (result.error) {
        tenantTokens.removeTenantToken(projectId)
        if (result.error === 'project_not_found') return reply.code(404).send(TENANT_NOT_FOUND)
        return reply.code(409).send({ error: result.error, message: TENANT_CONNECT_CONFLICT[result.error] })
      }

      store.setDefaultBranch(repo, check.defaultBranch)
      await forRepo(repo).tracker.pollRepo(repo, request.log).catch(() => {})
      const webhook = await webhooks.ensure(repo).catch(() => ({ status: 'error', lastResponseCode: null, reason: null }))
      orchestrator.kickProjectItems(projectId)
      broadcast()
      return {
        ok: true,
        repo,
        prefix: result.prefix,
        defaultBranch: store.getDefaultBranch(repo)?.branch ?? null,
        githubTokenRef: result.githubTokenRef,
        runUser: result.runUser,
        webhook,
      }
    },
  )

  // The member's own check commands: install, test and e2e only. lint and
  // screenshots stay as Admin set them — a save here carries them over.
  const TENANT_CHECK_SLOTS = ['install', 'test', 'e2e']
  const tenantChecks = (checks) => Object.fromEntries(TENANT_CHECK_SLOTS.map((slot) => [slot, checks[slot] ?? null]))
  const TENANT_REPO_GONE = { error: 'That repository is not connected to this project' }

  fastify.get(
    '/api/tenant/projects/:id/repos/checks',
    {
      config: { scope: 'member:project' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        querystring: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!isTenantProject(request.params.id)) return reply.code(404).send(TENANT_NOT_FOUND)
      const checks = store.getRepoChecksForProject(request.params.id, request.query.repo)
      if (!checks) return reply.code(404).send(TENANT_REPO_GONE)
      const targeted = store.getRepoTargetedForProject(request.params.id, request.query.repo)
      return { repo: request.query.repo, checks: tenantChecks(checks), targeted }
    },
  )

  fastify.put(
    '/api/tenant/projects/:id/repos/checks',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          propertyNames: { enum: ['repo', ...TENANT_CHECK_SLOTS, 'targeted'] },
          additionalProperties: false,
          properties: {
            repo: { type: 'string', minLength: 1, maxLength: 300 },
            install: CHECK_COMMAND_SCHEMA,
            test: CHECK_COMMAND_SCHEMA,
            e2e: CHECK_COMMAND_SCHEMA,
            targeted: TARGETED_SCHEMA,
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const projectId = request.params.id
      if (!isTenantProject(projectId)) return reply.code(404).send(TENANT_NOT_FOUND)
      const { repo, targeted, ...sent } = request.body
      const stored = store.getRepoChecksForProject(projectId, repo)
      if (!stored) return reply.code(404).send(TENANT_REPO_GONE)
      const result = store.setRepoCheckCommands(projectId, repo, { ...stored, ...tenantChecks(sent) }, targeted)
      if (result.error) return reply.code(404).send(TENANT_REPO_GONE)
      broadcast()
      return { ok: true, repo, checks: tenantChecks(result.checks), targeted: result.targeted }
    },
  )

  // ---- HZ-1126: a tenant member's own secrets for their project's runs ----
  // `member:project` and tenant-only, as above. Listing returns names and
  // times only (tenantSecrets.listSecrets never opens a value). A set,
  // replace or remove needs a browser session plus the gate PIN on every
  // call (setPinAuthorized: a verified 12h session alone is 401), checked
  // before anything is read or written. A value is never logged, echoed or
  // stored in the DB: tenant_secret_event records who, which name and when.
  // Only the statuses a caller acts on are documented (the OpenAPI document
  // has a size line); the 403, 404, 409 and 500 bodies are plain {error}.
  const TENANT_SECRET_PARAMS = {
    type: 'object',
    required: ['id', 'name'],
    properties: { id: { type: 'integer', minimum: 1 }, name: { type: 'string' } },
  }
  const recordSecretEvent = db.prepare(
    'INSERT INTO tenant_secret_event (project_id, name, action, actor_user_id, actor) VALUES (?, ?, ?, ?, ?)',
  )
  // After the PIN: the project, then the name. True when the handler may go
  // on; otherwise the reply is sent.
  const tenantSecretTarget = (request, reply) => {
    if (!isTenantProject(request.params.id)) {
      reply.code(404).send(TENANT_NOT_FOUND)
      return false
    }
    const { name } = request.params
    if (!tenantSecrets.isValidName(name)) {
      reply.code(400).send({ error: 'invalid_secret_name', message: 'A name is A-Z, 0-9 and _, starts with a letter, and is at most 64 characters' })
      return false
    }
    if (tenantSecrets.isReservedName(name)) {
      reply.code(400).send({ error: 'reserved_secret_name', message: `${name} is set by the farm and cannot be a project secret` })
      return false
    }
    return true
  }

  fastify.get(
    '/api/tenant/projects/:id/secrets',
    {
      config: { scope: 'member:project' },
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
        response: { 200: OK_OBJECT },
      },
    },
    (request, reply) => {
      if (!isTenantProject(request.params.id)) return reply.code(404).send(TENANT_NOT_FOUND)
      return { secrets: tenantSecrets.listSecrets(request.params.id) }
    },
  )

  fastify.put(
    '/api/tenant/projects/:id/secrets/:name',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: TENANT_SECRET_PARAMS,
        body: {
          type: 'object',
          required: ['value'],
          propertyNames: { enum: ['value'] },
          properties: { value: { type: 'string', minLength: 1, maxLength: tenantSecrets.MAX_VALUE_BYTES } },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!setPinAuthorized(request, reply)) return
      if (!tenantSecretTarget(request, reply)) return
      const { id: projectId, name } = request.params
      const { value } = request.body
      if (value.includes('\u0000') || Buffer.byteLength(value, 'utf8') > tenantSecrets.MAX_VALUE_BYTES) {
        return reply.code(400).send({ error: 'invalid_secret_value', message: `A value is text of at most ${tenantSecrets.MAX_VALUE_BYTES} bytes` })
      }
      if (!tenantSecrets.hasSecret(projectId, name) && tenantSecrets.listSecrets(projectId).length >= tenantSecrets.MAX_SECRETS) {
        return reply.code(409).send({ error: 'too_many_secrets', message: `A project holds at most ${tenantSecrets.MAX_SECRETS} secrets` })
      }
      let action
      try {
        action = tenantSecrets.writeSecret(projectId, name, value)
      } catch (err) {
        request.log.error({ projectId, name, reason: err.message }, 'tenant secret not written')
        return reply.code(500).send({ error: 'secret_store_failed' })
      }
      recordSecretEvent.run(projectId, name, action, request.user.id, actorOf(request))
      return { ok: true, name, action }
    },
  )

  fastify.delete(
    '/api/tenant/projects/:id/secrets/:name',
    {
      config: { scope: 'member:project' },
      schema: { security: HUMAN_GATE_SECURITY, params: TENANT_SECRET_PARAMS, response: { 200: OK_OBJECT, 401: ERROR_OBJECT } },
    },
    (request, reply) => {
      if (!setPinAuthorized(request, reply)) return
      if (!tenantSecretTarget(request, reply)) return
      const { id: projectId, name } = request.params
      let removed
      try {
        removed = tenantSecrets.removeSecret(projectId, name)
      } catch (err) {
        request.log.error({ projectId, name, reason: err.message }, 'tenant secret not removed')
        return reply.code(500).send({ error: 'secret_store_failed' })
      }
      if (!removed) return reply.code(404).send({ error: 'secret_not_found', message: `${name} is not set for this project` })
      recordSecretEvent.run(projectId, name, 'remove', request.user.id, actorOf(request))
      return { ok: true, name, action: 'remove' }
    },
  )

  // HZ-494: a repo's test-login env file — the HOST PATH of a NAME=value
  // file the farm loads into the repo's test/e2e checks and deploy smoke
  // check. Same protection as the check commands: it decides what those
  // checks see. Only the path is stored; the server never opens the file.
  fastify.put(
    '/api/projects/:id/repos/test-env',
    {
      config: { scope: 'owner' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo', 'path'],
          propertyNames: { enum: ['repo', 'path'] },
          properties: {
            repo: { type: 'string', minLength: 1, maxLength: 300 },
            path: { type: 'string', maxLength: store.TEST_ENV_FILE_MAX_CHARS },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { repo, path: filePath } = request.body
      const result = store.setRepoTestEnvFile(request.params.id, repo, filePath)
      if (result.error === 'invalid') return reply.code(400).send({ error: result.message })
      if (result.error) return reply.code(404).send({ error: 'That repository is not connected to this project' })
      broadcast()
      return { ok: true, repo, testEnvFile: result.testEnvFile }
    },
  )

  // HZ-304: a repo's 'no checks' / 'no deploy' marks — the owner's explicit
  // "this repo has no tests" / "this repo never deploys". Same protection as
  // the check commands above, for the same reason: a mark lets items through
  // with no checks or no deploy, so no API token or agent may set it. The PIN
  // is checked before the repo lookup and never logged or echoed.
  fastify.put(
    '/api/projects/:id/repos/marks',
    {
      config: { scope: 'member:project' },
      schema: {
        security: HUMAN_GATE_SECURITY,
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['repo'],
          // propertyNames, not additionalProperties: false — the latter
          // silently strips an unknown key; a body carrying one is refused.
          propertyNames: { enum: ['repo', 'noChecks', 'noDeploy', 'webGuidance'] },
          properties: {
            repo: { type: 'string', minLength: 1, maxLength: 300 },
            noChecks: { type: 'boolean' },
            noDeploy: { type: 'boolean' },
            webGuidance: { type: 'boolean' },
          },
        },
        response: { 200: OK_OBJECT, 400: ERROR_OBJECT, 401: ERROR_OBJECT, 404: ERROR_OBJECT },
      },
    },
    (request, reply) => {
      if (!humanAuthorized(request, reply)) return
      const { repo, ...marks } = request.body
      const result = store.setRepoMarks(request.params.id, repo, marks)
      if (result.error) return reply.code(404).send({ error: 'That repository is not connected to this project' })
      broadcast()
      return { ok: true, repo, marks: result.marks }
    },
  )

  // HZ-245: Admin's placeholders — what auto-detection would run for the repo.
  fastify.get(
    '/api/projects/:id/repos/check-defaults',
    {
      config: { scope: 'member:project' },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer', minimum: 1 } },
        },
        querystring: {
          type: 'object',
          required: ['repo'],
          properties: { repo: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        response: { 200: OK_OBJECT, 404: ERROR_OBJECT },
      },
    },
    async (request, reply) => {
      const project = store.listProjects().find((p) => p.id === request.params.id)
      if (!project?.repos.some((r) => r.repo === request.query.repo)) {
        return reply.code(404).send({ error: 'That repository is not connected to this project' })
      }
      return { repo: request.query.repo, ...(await orchestrator.fetchCheckDefaults(request.query.repo)) }
    },
  )

  // ---- farm callbacks (farm/ Python daemon reporting step results) ----

  // HZ-327: flakes ride on /complete and /fail. Deliberately loose — every
  // field is cut to size in checkFlakes.js — so an oversize flake can never
  // get the step result that carries it refused.
  const FLAKES_BODY = { type: 'array', items: { type: 'object' } }
  // HZ-407: a job's view. Loose where it rides on a result, like flakes —
  // orchestrator.cleanJobView whitelists and caps it — so a view can never
  // get the result that carries it refused; strict on /progress.
  const FINAL_JOB_VIEW_BODY = { type: 'object' }
  const JOB_VIEW_BODY = {
    type: 'object',
    required: ['commands'],
    properties: {
      status: { type: 'string', maxLength: 40 },
      elapsedS: { type: 'number' },
      budgetS: { type: 'number' },
      startedAt: { type: ['string', 'null'], maxLength: 64 },
      updatedAt: { type: ['string', 'null'], maxLength: 64 },
      commands: { type: 'array', maxItems: orchestrator.JOB_VIEW_MAX_COMMANDS, items: { type: 'object' } },
      logTail: { type: 'array', maxItems: orchestrator.JOB_VIEW_MAX_LOG_LINES, items: { type: 'string', maxLength: 4096 } },
      // HZ-814: shape only; orchestrator.cleanDbChanges keeps names and counts.
      dbChanges: { type: 'object' },
      // HZ-815: shape only; orchestrator.cleanJobMedia whitelists the entries.
      media: { type: 'array', items: { type: 'object' } },
    },
  }
  const TEST_RUNS_BODY_LIMIT = 32 * 1024 * 1024

  function farmAuthorized(request, reply) {
    if ((request.headers['x-farm-secret'] || '') !== FARM_SHARED_SECRET) {
      reply.code(401).send({ error: 'bad farm secret' })
      return false
    }
    return true
  }

  // HZ-250: the deploy-drain routes are called only by deploy-horizon.sh on
  // this host (infra/host/deploy-drain.mjs). nginx proxies /horizon/api/ and
  // always sets x-forwarded-for, so a proxied request is refused even from
  // loopback. The socket peer, not request.ip, which trustProxy would change.
  const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
  function loopbackOnly(request, reply) {
    if (!LOOPBACK_PEERS.has(request.socket?.remoteAddress) || request.headers['x-forwarded-for'] !== undefined) {
      reply.code(403).send({ error: 'loopback only' })
      return false
    }
    return true
  }
  const drainAuthorized = (request, reply) => loopbackOnly(request, reply) && farmAuthorized(request, reply)
  const DRAIN_KINDS = ['premerge', 'resolve']

  // Starts (or extends) the block on new pre-merge and resolve runs and lists
  // the running ones. Validated by hand: Fastify's schema coercion would
  // accept "30" as an integer.
  fastify.post('/api/farm/deploy-drain', { config: { scope: 'farm' } }, (request, reply) => {
    if (!drainAuthorized(request, reply)) return
    const ttlS = request.body?.ttl_s
    if (!Number.isInteger(ttlS) || ttlS < 0) return reply.code(400).send({ error: 'ttl_s must be a non-negative integer' })
    return deployDrain.beginDrain({ ttlS })
  })

  fastify.get('/api/farm/deploy-drain', { config: { scope: 'farm' } }, (request, reply) => {
    if (!drainAuthorized(request, reply)) return
    return deployDrain.drainStatus()
  })

  // HZ-321: `steps` ([{runId}], default []) names the agent step runs whose
  // wait ran out; they are checkpointed and stopped, and listed back in
  // `steps`. `runs` and `interrupted` are unchanged for a gate-only caller.
  fastify.post('/api/farm/deploy-drain/interrupt', { config: { scope: 'farm' } }, async (request, reply) => {
    if (!drainAuthorized(request, reply)) return
    const runs = request.body?.runs
    const valid =
      Array.isArray(runs) &&
      runs.every(
        (run) =>
          run !== null &&
          typeof run === 'object' &&
          typeof run.itemId === 'string' &&
          run.itemId !== '' &&
          DRAIN_KINDS.includes(run.kind),
      )
    if (!valid) return reply.code(400).send({ error: 'runs must be an array of {itemId, kind: premerge|resolve}' })
    const steps = request.body?.steps ?? []
    const validSteps =
      Array.isArray(steps) &&
      steps.every((step) => step !== null && typeof step === 'object' && Number.isInteger(step.runId) && step.runId > 0)
    if (!validSteps) return reply.code(400).send({ error: 'steps must be an array of {runId: positive integer}' })
    const [result, stopped] = await Promise.all([
      deployDrain.interruptForDeploy(runs.map(({ itemId, kind }) => ({ itemId, kind }))),
      orchestrator.interruptStepsForDeploy([...new Set(steps.map(({ runId }) => runId))]),
    ])
    for (const { itemId, kind, killed } of result.interrupted) {
      const outcome =
        kind === 'resolve'
          ? killed ? 'resolver stopped' : 'resolver not confirmed stopped'
          : killed ? 'checker stopped' : 'no checker process tracked'
      request.log.warn(`self-deploy: interrupted ${kind} run of ${itemId} (${outcome})`)
    }
    for (const { runId, itemId, interrupted, checkpoint } of stopped) {
      if (interrupted) request.log.warn(`self-deploy: checkpointed step ${runId} of ${itemId} (${checkpoint.outcome})`)
    }
    return steps.length > 0 ? { ...result, steps: stopped } : result
  })

  fastify.delete('/api/farm/deploy-drain', { config: { scope: 'farm' } }, (request, reply) => {
    if (!drainAuthorized(request, reply)) return
    deployDrain.endDrain()
    return { blocked: false }
  })

  // The snapshot the WhatsApp concierge renders into its replies. It is a
  // daemon with no browser session, so it cannot use /api/items — HZ-21 gated
  // that route and the concierge has 401'd on every message since. Served
  // here rather than by exempting /api/items, because nginx proxies
  // /horizon/api/ wholesale: anything in SESSION_EXEMPT is reachable from the
  // internet with no login, and /api/items carries every work item's full
  // contents. This sits behind the farm's own shared-secret boundary instead.
  //
  // HZ-209: farmd asks for ?scope=enabled, the items of every enabled project.
  // The default stays the active project's view.
  //
  // HZ-1015: ?scope=agent is the project agents' light snapshot — the projects
  // and one status line per open item (store.listAgentItems), with no step
  // outputs. scope=enabled had grown to 58 MB and up to 31 s on the live
  // server, past the concierge's 15 s timeout. A named item's detail is
  // .../items/:itemId below.
  fastify.get(
    '/api/farm/snapshot',
    {
      config: { scope: 'farm' },
      schema: {
        querystring: {
          type: 'object',
          properties: { scope: { type: 'string', enum: ['active', 'enabled', 'agent'], default: 'active' } },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      if (request.query.scope === 'agent') {
        return { projects: store.listProjects({ checks: false }), activeProjectId: getActiveProjectId(), items: store.listAgentItems() }
      }
      return snapshot({ scope: request.query.scope, estimates: false, checks: false, plans: false })
    },
  )

  // HZ-992: a project agent's reads and its one write (projectAgent.js),
  // called by farmd for the concierge process. Each is scoped by the URL's
  // project: an item of another project is the same 404 not_found as an
  // item that does not exist. The change-set POST only proposes — it records
  // a revision and builds its set, and never files, edits or applies.
  const farmProjectParams = { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } }
  const PROJECT_AGENT_STATUS = { not_found: 404, project_not_found: 404, project_disabled: 409, not_a_plan: 422, [REASON.INVALID_PLAN_DRAFT]: 422 }
  const projectAgentError = (reply, error) => reply.code(PROJECT_AGENT_STATUS[error] ?? 500).send({ error })
  fastify.get(
    '/api/farm/projects/:id/items/:itemId/plan',
    {
      config: { scope: 'farm' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'itemId'],
          properties: { id: { type: 'integer', minimum: 1 }, itemId: { type: 'string', minLength: 1, maxLength: 40 } },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const result = projectAgent.planFor(request.params.id, request.params.itemId)
      if (result.error) return projectAgentError(reply, result.error)
      return result
    },
  )
  // HZ-1015: one item's detail for a turn that names it — the item view plus
  // its step outputs, as scope=enabled carried them for every item. A
  // project's session reads its own and unowned items; the shared session
  // (/unowned-items) reads unowned items only. Anything else is not_found.
  const agentItemDetail = (reply, itemId, projectId) => {
    if (!store.agentItemVisible(itemId, projectId)) return projectAgentError(reply, 'not_found')
    return { ...store.itemViewById(itemId), stepOutputs: store.itemStepOutputs(itemId) }
  }
  const agentItemIdParam = { type: 'string', minLength: 1, maxLength: 40 }
  fastify.get(
    '/api/farm/projects/:id/items/:itemId',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['id', 'itemId'], properties: { id: { type: 'integer', minimum: 1 }, itemId: agentItemIdParam } },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const blocked = projectAgent.projectBlock(request.params.id)
      if (blocked) return projectAgentError(reply, blocked)
      return agentItemDetail(reply, request.params.itemId, request.params.id)
    },
  )
  fastify.get(
    '/api/farm/unowned-items/:itemId',
    {
      config: { scope: 'farm' },
      schema: { params: { type: 'object', required: ['itemId'], properties: { itemId: agentItemIdParam } } },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      return agentItemDetail(reply, request.params.itemId, null)
    },
  )
  // HZ-1063: the project agent's read-only reads of an item of its project —
  // attempts, checks, events — and a run's log tail (agentReads.js). Scoped by
  // the URL's project: another project's, an unowned or a missing item or
  // run, or a disabled project, is the same 200 empty shape, never a 404.
  const agentItemParams = {
    type: 'object',
    required: ['id', 'itemId'],
    properties: { id: { type: 'integer', minimum: 1 }, itemId: agentItemIdParam },
  }
  const AGENT_ITEM_READS = {
    attempts: (projectId, itemId) => agentReads.itemAttempts(projectId, itemId),
    checks: (projectId, itemId) => agentReads.itemChecks(projectId, itemId),
    events: (projectId, itemId) => agentReads.itemEvents(projectId, itemId),
  }
  for (const [name, read] of Object.entries(AGENT_ITEM_READS)) {
    fastify.get(
      `/api/farm/projects/:id/items/:itemId/${name}`,
      { config: { scope: 'farm' }, schema: { params: agentItemParams } },
      async (request, reply) => {
        if (!farmAuthorized(request, reply)) return
        return read(request.params.id, request.params.itemId)
      },
    )
  }
  fastify.get(
    '/api/farm/projects/:id/runs/:runId/log-tail',
    {
      config: { scope: 'farm' },
      schema: {
        params: {
          type: 'object',
          required: ['id', 'runId'],
          properties: { id: { type: 'integer', minimum: 1 }, runId: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const { id, runId } = request.params
      try {
        return await agentReads.runLogTail(id, runId, async (run) => {
          if (!FARM_URL) throw new Error('farm unavailable')
          return orchestrator.fetchRunLogTail(run, agentReads.LOG_TAIL_FETCH_BYTES)
        })
      } catch {
        return reply.code(503).send({ error: 'farm unavailable' })
      }
    },
  )
  fastify.post(
    '/api/farm/projects/:id/change-sets',
    {
      config: { scope: 'farm' },
      schema: {
        params: farmProjectParams,
        body: {
          type: 'object',
          required: ['plan', 'source'],
          additionalProperties: false,
          properties: {
            plan: { type: 'string', minLength: 1, maxLength: 40 },
            outcome: revisionText('outcome'),
            metric: revisionText('metric'),
            guardrails: revisionText('guardrails'),
            source: {
              type: 'object',
              required: ['kind'],
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: [projectAgent.PROJECT_AGENT_SOURCE] },
                turnId: { type: 'string', maxLength: 80 },
              },
            },
          },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const { source, ...proposal } = request.body
      const result = projectAgent.proposeChangeSet(request.params.id, proposal, { turnId: source.turnId })
      if (result.error) return projectAgentError(reply, result.error)
      return reply.code(result.created ? 201 : 200).send(result)
    },
  )
  fastify.get(
    '/api/farm/projects/:id/held-pieces',
    { config: { scope: 'farm' }, schema: { params: farmProjectParams } },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const blocked = projectAgent.projectBlock(request.params.id)
      if (blocked === 'project_not_found') return projectAgentError(reply, blocked)
      return { pieces: projectAgent.heldPiecesFor(request.params.id) }
    },
  )

  // HZ-246: farmd re-reads the served rules when it claims a task, so a save
  // made while the task sat in the queue still reaches it. null for a scope
  // means "use the rules file".
  fastify.get(
    '/api/farm/rules',
    {
      config: { scope: 'farm' },
      schema: {
        querystring: {
          type: 'object',
          properties: { project: { type: 'string', maxLength: 200 }, repo: { type: 'string', maxLength: 300 } },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const served = rulesStore.servedRulesFor(request.query.project, request.query.repo)
      return { project: served.project ?? null, repo: served.repo ?? null }
    },
  )

  // HZ-604: farmd's hourly clean-up names the item ids it holds worktrees
  // for and reaps only those listed back here as closed or abandoned. The id
  // shape is farm/premerge.py's _ITEM_RE.
  fastify.post(
    '/api/farm/items/finished',
    {
      config: { scope: 'farm' },
      schema: {
        body: {
          type: 'object',
          required: ['ids'],
          properties: {
            ids: {
              type: 'array',
              minItems: 1,
              maxItems: 1000,
              items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]*$', maxLength: 64 },
            },
          },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      return { items: store.finishedItems(request.body.ids) }
    },
  )

  // HZ-537: farmd's knowledge job (farm/knowledge.py) lists the sources to
  // extract — only projects whose definitions switch is on have any — and
  // reports one knowledge_doc row per doc back.
  fastify.get('/api/farm/knowledge/sources', { config: { scope: 'farm' } }, (request, reply) => {
    if (!farmAuthorized(request, reply)) return
    return { sources: knowledgeDocs.listSources() }
  })

  fastify.put(
    '/api/farm/knowledge/docs/:projectId/:slug',
    {
      config: { scope: 'farm' },
      schema: {
        params: {
          type: 'object',
          required: ['projectId', 'slug'],
          properties: {
            projectId: { type: 'integer', minimum: 1 },
            slug: { type: 'string', pattern: knowledgeDocs.SLUG_SHAPE.source, maxLength: 200 },
          },
        },
        body: {
          type: 'object',
          required: ['repo', 'path', 'sourceSha', 'status', 'pageCount', 'sectionCount', 'sections'],
          additionalProperties: false,
          properties: {
            repo: { type: 'string', minLength: 1, maxLength: 300 },
            path: { type: 'string', minLength: 1, maxLength: 500 },
            sourceSha: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
            status: { type: 'string', enum: ['extracted', 'failed'] },
            pageCount: { type: 'integer', minimum: 0 },
            sectionCount: { type: 'integer', minimum: 0 },
            sections: {
              type: 'array',
              maxItems: 500,
              items: {
                type: 'object',
                required: ['id', 'title', 'page'],
                additionalProperties: false,
                properties: {
                  id: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 120 },
                  title: { type: 'string', maxLength: 200 },
                  page: { type: 'integer', minimum: 1 },
                },
              },
            },
            error: { type: ['string', 'null'], maxLength: 500 },
          },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const result = knowledgeDocs.upsertDoc(request.params.projectId, request.params.slug, request.body)
      if (result.error) return reply.code(404).send({ error: result.error })
      return { ok: true, changed: result.changed }
    },
  )

  // Pushed by farmd the instant it claims a queued task (ephemeral dispatch
  // or the PM queue) — flips the run's watchdog from the queue-wait timer to
  // the real execution budget, timed from now instead of from dispatch
  // (HZ-57: queue time was burning the whole deadline before a step ever
  // ran). `active: false` in the reply tells farmd NOT to launch the task —
  // the run was already cancelled server-side.
  fastify.post(
    '/api/farm/steps/:runId/started',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      return orchestrator.markFarmRunStarted(request.params.runId)
    },
  )

  // HZ-458: farmd relays the implement step's "checks started/ended" here;
  // the run's step clock is paused in between (orchestrator.markFarmRunChecks).
  fastify.post(
    '/api/farm/steps/:runId/checks',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: {
          type: 'object',
          required: ['phase'],
          properties: { phase: { type: 'string', enum: ['start', 'end'] } },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      return orchestrator.markFarmRunChecks(request.params.runId, request.body.phase)
    },
  )

  // HO-878: an sl item's screenshots ride on its implement result as
  // artifacts.screenshot_bundle — the sl farm has no ref to push them to (see
  // farm/step_agent.py's screenshot_bundle). /complete stores the bundle in the
  // sl Artifact store and takes it off the result, so the run never holds the
  // bytes. Best-effort, like the farm's GitHub push: a refused bundle is
  // logged and the result completes as usual. A result without the key is
  // passed on as the very same object; one for a GitHub item is dropped with
  // nothing written.
  const COMPLETE_BODY_LIMIT = 32 * 1024 * 1024

  async function takeScreenshotBundle(runId, body, log) {
    if (!body.artifacts || !Object.hasOwn(body.artifacts, 'screenshot_bundle')) return body
    const { screenshot_bundle: bundle, ...artifacts } = body.artifacts
    const run = db.prepare('SELECT item_id, status FROM step_run WHERE id = ?').get(runId)
    const item = run?.status === 'active' ? store.getItem(run.item_id) : null
    const publish = item?.repo ? screenshotPublisherFor(item.repo) : null
    if (!publish) {
      log.warn(`run ${runId}: screenshot bundle dropped (${item ? 'not an sl item' : 'no active run'})`)
    } else {
      try {
        const saved = await publish(item, bundle)
        log.info(`run ${runId}: stored ${saved.shots} screenshot result(s) for ${item.id} (${saved.commit})`)
      } catch (err) {
        log.warn(`run ${runId}: screenshot bundle for ${item.id} not stored: ${err.message}`)
      }
    }
    return { ...body, artifacts }
  }

  // HZ-1075: farmd retries a spooled result until it gets an answer, so a
  // replay for a run that already closed must change nothing. The run's own
  // close is guarded in the orchestrator; this guards its flakes.
  function runIsActive(runId) {
    return db.prepare('SELECT status FROM step_run WHERE id = ?').get(runId)?.status === 'active'
  }

  function recordActiveRunFlakes(request) {
    if (runIsActive(request.params.runId)) checkFlakes.recordRunFlakes(request.params.runId, request.body.flakes, { log: request.log })
  }

  // HZ-1075: a farm step's result that reaches a booting server, before the
  // farm is running again, is answered 503 so farmd keeps it and retries,
  // rather than being taken for a stale run and superseded.
  function resultMustWait(request, reply) {
    if (!orchestrator.farmResultMustWait(request.params.runId)) return false
    reply.code(503).send({ error: 'farm_not_running', retry: true })
    return true
  }

  fastify.post(
    '/api/farm/steps/:runId/complete',
    {
      config: { scope: 'farm' },
      bodyLimit: COMPLETE_BODY_LIMIT,
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: {
          type: 'object',
          required: ['summary'],
          properties: {
            summary: { type: 'string', maxLength: 2000 },
            patch: { type: 'object' },
            artifacts: { type: 'object' },
            flakes: FLAKES_BODY,
            job_view: FINAL_JOB_VIEW_BODY,
            // HZ-570: the test-result rows farmd will post next for this run.
            test_runs_expected: { type: 'integer', minimum: 0 },
            // HZ-709: the key of the step the run ran (absent from older farms).
            step_key: STEP_KEY_BODY,
          },
        },
      },
    },
    async (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      if (resultMustWait(request, reply)) return
      recordActiveRunFlakes(request)
      // Stamped before the run closes, so no drain or review sees it done
      // without its upload pending.
      testResults.markUploadPending(request.params.runId, request.body.test_runs_expected)
      const body = await takeScreenshotBundle(request.params.runId, request.body, request.log)
      return orchestrator.completeFarmRun(request.params.runId, body)
    },
  )

  fastify.post(
    '/api/farm/steps/:runId/fail',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { type: 'string', maxLength: 4000 },
            reason: { type: 'string', maxLength: 100 },
            flakes: FLAKES_BODY,
            job_view: FINAL_JOB_VIEW_BODY,
            // HZ-422: a usage-limit failure names the model that hit the
            // limit and, when the provider said, when it resets (ISO-8601).
            reset_at: { type: 'string', maxLength: 100 },
            provider: { type: 'string', maxLength: 100 },
            model: { type: 'string', maxLength: 100 },
            step_key: STEP_KEY_BODY,
          },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      if (resultMustWait(request, reply)) return
      recordActiveRunFlakes(request)
      const { reset_at: resetAt, provider, model } = request.body
      const limit = provider && model ? { provider, model, reset_at: resetAt ?? null } : null
      return orchestrator.failFarmRun(
        request.params.runId,
        request.body.error,
        request.body.reason || null,
        request.body.job_view,
        limit,
        request.body.step_key ?? null,
      )
    },
  )

  // HO-845: farmd's result for one per-command check stage of an owner's
  // one-command patch (orchestrator.js settleCommandStage). The summary is
  // checked against an allowlist of names, access flags and reason ids in
  // commandChecks.js — anything else is 400 bad_body, and neither the answer
  // nor the log line echoes it. 409 stale_check: the stage already ended, was
  // replaced, is another stage or hash, or an earlier stage has not passed.
  fastify.post(
    '/api/farm/command-checks/:checkId/result',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['checkId'], properties: { checkId: { type: 'integer' } } },
        body: { type: 'object' },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const body = request.body ?? {}
      const allowed = new Set(['stage', 'status', 'command_hash', 'reason', 'summary'])
      if (Object.keys(body).some((key) => !allowed.has(key)) || typeof body.stage !== 'string' || typeof body.status !== 'string' || typeof body.command_hash !== 'string') {
        request.log.warn({ checkId: request.params.checkId }, 'command check result refused: bad_body')
        return reply.code(400).send({ error: 'bad_body' })
      }
      const result = orchestrator.settleCommandStage(request.params.checkId, body)
      if (result.error === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result.error === 'bad_body') {
        request.log.warn({ checkId: request.params.checkId }, 'command check result refused: bad_body')
        return reply.code(400).send({ error: 'bad_body' })
      }
      if (result.error) {
        request.log.info({ checkId: request.params.checkId }, `command check result dropped: ${result.error}`)
        return reply.code(409).send({ error: result.error })
      }
      return reply.send(result)
    },
  )

  // HZ-407: farmd's forward of a running job's view (the runner's nudge). It
  // is stored on the run and pushed down the item's own stream; a view for a
  // run that already closed is answered stale and changes nothing.
  fastify.post(
    '/api/farm/steps/:runId/progress',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: JOB_VIEW_BODY,
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      return orchestrator.recordJobProgress(request.params.runId, request.body)
    },
  )

  // HZ-346: an implement run that stopped on a rule with no code changes.
  // The caps are the farm's own, so a capped report is never refused.
  fastify.post(
    '/api/farm/steps/:runId/blocked',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: {
          type: 'object',
          required: ['rule', 'needs'],
          properties: {
            rule: { type: 'string', minLength: 1, maxLength: RULE_MAX_CHARS },
            needs: { type: 'string', minLength: 1, maxLength: NEEDS_MAX_CHARS },
            flakes: FLAKES_BODY,
            step_key: STEP_KEY_BODY,
          },
        },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      if (resultMustWait(request, reply)) return
      recordActiveRunFlakes(request)
      return orchestrator.blockFarmRun(request.params.runId, request.body)
    },
  )

  // HZ-327: the implement step's per-test results, posted by farmd after the
  // result itself. Its own route because a whole suite's rows can outgrow the
  // default body limit /complete keeps.
  // HZ-570: the reply now confirms storage, and farmd keeps the rows until it
  // gets one: {ok, stored} once committed (a retry replaces the run's rows),
  // {ok, stored: 0, unknown_run} for a run this server never had, 503
  // {error: 'not_stored'} when the insert failed. Counted for the deploy drain
  // while it is served.
  fastify.post(
    '/api/farm/steps/:runId/test-runs',
    {
      config: { scope: 'farm' },
      bodyLimit: TEST_RUNS_BODY_LIMIT,
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: { type: 'object', required: ['test_runs'], properties: { test_runs: { type: 'array' } } },
      },
    },
    async (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const runId = request.params.runId
      deployDrain.uploadStarted()
      try {
        await testResults.testRunsHold('before', runId)
        let result
        try {
          result = testResults.recordRunTestRuns(runId, request.body.test_runs, { log: request.log })
        } catch {
          return reply.code(503).send({ error: 'not_stored' })
        }
        await testResults.testRunsHold('after', runId)
        return result.unknownRun ? { ok: true, stored: 0, unknown_run: true } : { ok: true, stored: result.stored }
      } finally {
        deployDrain.uploadEnded()
      }
    },
  )

  // HZ-570: farmd stopped retrying a run's upload — 'rejected' (a 4xx) or
  // 'gave_up' (its retry window ran out) — so review stops waiting for it.
  fastify.post(
    '/api/farm/steps/:runId/test-runs/abandon',
    {
      config: { scope: 'farm' },
      schema: {
        params: { type: 'object', required: ['runId'], properties: { runId: { type: 'integer' } } },
        body: { type: 'object', required: ['why'], properties: { why: { type: 'string', enum: testResults.UPLOAD_ABANDON_WHYS } } },
      },
    },
    (request, reply) => {
      if (!farmAuthorized(request, reply)) return
      const changed = testResults.markUploadAbandoned(request.params.runId, request.body.why)
      if (changed) request.log.warn(`test results for run ${request.params.runId} abandoned by the farm (${request.body.why})`)
      return { ok: true, changed }
    },
  )

  // ---- GitHub webhook (event-based sync) ----
  // Point a repo webhook (or a smee.io/ngrok tunnel locally) at this endpoint
  // with content type application/json and the shared secret.

  fastify.post('/api/webhooks/github', { config: { scope: 'hmac' } }, (request, reply) => {
    if (!WEBHOOK_SECRET) {
      return reply.code(503).send({ error: 'webhooks_not_configured', hint: 'set GITHUB_WEBHOOK_SECRET' })
    }
    if (!forKind('github').vcs.verifySignature(WEBHOOK_SECRET, request.rawBody ?? '', request.headers['x-hub-signature-256'])) {
      return reply.code(401).send({ error: 'bad_signature' })
    }
    const event = request.headers['x-github-event']
    const repoFullName = request.body?.repository?.full_name
    // HO-875: an sl repo's items follow its Tasks, never a GitHub issue event.
    const onGithub = backendOf(repoFullName) === DEFAULT_BACKEND
    if (event === 'issues' && request.body?.issue && repoFullName && onGithub) {
      forRepo(repoFullName).tracker.ingestIssue(request.body.issue, repoFullName) // no-op for unconnected repos
    }
    // Issue comments are the GitHub leg of feedback: "users interact mostly by
    // GH comments". Edits are deliberately not re-ingested (the comment id is
    // already recorded).
    if (event === 'issue_comment' && request.body?.action === 'created' && request.body?.comment && repoFullName && onGithub) {
      forRepo(repoFullName).tracker.ingestComment(repoFullName, request.body.issue?.number, request.body.comment, request.log)
    }
    // PRs decided directly on GitHub flow back into the lifecycle: merged →
    // "Accept the code" approved; closed unmerged → sent back for rework.
    if (event === 'pull_request' && request.body?.action === 'closed' && request.body?.pull_request && repoFullName) {
      const pr = request.body.pull_request
      forRepo(repoFullName).review.handlePrStateChange(repoFullName, pr.number, { merged: !!pr.merged, state: pr.state }, request.log)
      // HZ-235: a merge into main may leave other items' PRs conflicted —
      // queue the auto-resolve scan (autoResolve.js). Only merges into main
      // (HZ-425: the repo's default branch) on a connected repo; it never
      // scans inline.
      const intoDefault = pr.base?.ref === forRepo(repoFullName).vcs.defaultBranchOf(repoFullName)
      if (pr.merged && intoDefault && store.listRepos().some((r) => r.repo === repoFullName)) {
        autoResolve.noteMainMoved(repoFullName, { prs: [pr.number], sha: pr.merge_commit_sha ?? null })
        // HZ-1074: the merge commit is main's new head — check it now, not
        // on the next poll tick. A no-op once checked or queued.
        mainHealth.noteMainHead(repoFullName, pr.merge_commit_sha ?? null)
      }
    }
    // HZ-1048: a review submitted or dismissed on GitHub. The delivery only
    // triggers a re-read of the PR's review list, never awaited: the reply is
    // 204 whatever GitHub answers, and a failed read is only logged.
    const reviewAction = request.body?.action
    if (event === 'pull_request_review' && (reviewAction === 'submitted' || reviewAction === 'dismissed') && request.body?.pull_request && repoFullName && onGithub) {
      const prNumber = request.body.pull_request.number
      const item = Number.isInteger(prNumber) ? store.itemByPr(repoFullName, prNumber) : null
      if (item) {
        refreshPrReviews(item.id, repoFullName, prNumber).catch((err) =>
          request.log.warn(`could not read reviews on ${repoFullName} PR #${prNumber}: ${err.message}`),
        )
      }
    }
    // HZ-425: the repo's default branch changed on GitHub. Only an edit that
    // names the change, and only past the signature check above.
    if (event === 'repository' && request.body?.action === 'edited' && request.body?.changes?.default_branch && repoFullName) {
      store.setDefaultBranch(repoFullName, request.body.repository?.default_branch) // no-op for unconnected repos
    }
    // A published release on a registered repo self-deploys: pull the tag to
    // the host and restart, no SSH/push access needed. Which repos are
    // deployable — and to where — is decided entirely by the versioned
    // registry (infra/host/deploy-targets.json), not by anything in this
    // payload beyond repoFullName itself.
    if (event === 'release' && repoFullName) {
      if (deploy.isDeployableRelease(repoFullName, request.body)) {
        deploy.runDeploy(repoFullName, request.body.release.tag_name, request.log)
      } else {
        request.log.warn(`self-deploy: ignored release event from ${repoFullName}`)
      }
    }
    return reply.code(204).send()
  })

  // ---- Stripe webhook (HZ-634: account status from billing events) ----
  // The only route that sees its body as raw bytes: the signature is over the
  // exact bytes Stripe sent, so they are verified before anything parses them.
  // The buffer parser is registered inside this plugin only, so Fastify's
  // encapsulation keeps the global string parser above for every other route.
  // Logs carry the event id, type and outcome only — never the body (it holds
  // the customer's email), the header or the secret.
  fastify.register(async (scope) => {
    scope.removeContentTypeParser('application/json')
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => done(null, body))

    scope.post('/api/billing/stripe-webhook', { config: { scope: 'hmac' } }, async (request, reply) => {
      const { webhookSecret } = stripeConfig()
      if (!webhookSecret) return reply.code(503).send({ error: 'stripe_webhook_not_configured' })
      const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
      if (!stripeWebhook.verifyStripeSignature(webhookSecret, rawBody, request.headers['stripe-signature'])) {
        request.log.warn({ outcome: 'bad_signature' }, 'stripe webhook: rejected')
        return reply.code(400).send({ error: 'bad_signature' })
      }
      const event = stripeWebhook.parseEvent(rawBody)
      if (!event) {
        request.log.warn({ outcome: 'bad_payload' }, 'stripe webhook: rejected')
        return reply.code(400).send({ error: 'bad_payload' })
      }
      const logged = { stripeEventId: event.id, stripeEventType: event.type }
      let result
      try {
        result = stripeWebhook.applyStripeEvent(event)
      } catch (err) {
        request.log.error({ ...logged, outcome: 'processing_failed', errorCode: err?.code ?? null }, 'stripe webhook: failed')
        return reply.code(500).send({ error: 'processing_failed' })
      }
      let outcome = result.outcome
      // The status change is committed whatever happens to the email; a failed
      // or impossible send is un-claimed so a later event tries again.
      if (result.notifyOwner) {
        try {
          const sent = await ownerMail.sendActivationEmail(mailer ?? ownerMail.gmailMailer(), result.notifyOwner)
          if (!sent) {
            stripeWebhook.releaseOwnerNotice(result.userId)
            outcome = 'mail_not_configured'
          }
        } catch {
          stripeWebhook.releaseOwnerNotice(result.userId)
          outcome = 'mail_failed'
        }
      }
      request.log.info({ ...logged, outcome }, 'stripe webhook: processed')
      return result.duplicate ? { received: true, duplicate: true } : { received: true }
    })
  })

  // e2e only (HZ-54): the e2e suite has no live farm daemon (FARM_URL is
  // unset for it), so nothing ever calls pollRunStates() with real data. This
  // route — registered only when HORIZON_TEST_HOOKS=1, which is never set in
  // production — lets a spec seed the orchestrator's run-state cache
  // directly, so the board's queued/running rendering gets real end-to-end
  // coverage. Still sits behind the normal session-cookie gate (it's not in
  // SESSION_EXEMPT), same as every other /api/* route.
  if (TEST_HOOKS_ENABLED) {
    fastify.post('/api/test/run-state', { config: { scope: 'test' } }, async (request, reply) => {
      const { run_id, state, reason, lane, position, hold } = request.body || {}
      orchestrator.setRunStateForTest(run_id, state, reason ?? null, {
        ...(lane !== undefined && { lane }),
        ...(position !== undefined && { position }),
        ...(hold != null && { hold }),
      })
      return { ok: true }
    })

    // e2e only (HZ-717), same reasoning: with no farm, nothing ever marks it
    // unreachable, so this is how a spec shows and clears the item page's
    // "farm isn't reachable" banner through the real snapshot and SSE.
    fastify.post('/api/test/farm-reachable', { config: { scope: 'test' } }, async (request, reply) => {
      const reachable = request.body?.reachable
      if (typeof reachable !== 'boolean') return reply.code(400).send({ error: 'reachable must be a boolean' })
      orchestrator.setFarmReachableForTest(reachable)
      return { ok: true }
    })

    // Screenshots only (HZ-969), same reasoning: with no farm, Farm health's
    // Design steps section has no /farm/design reading. This sets the one the
    // collector uses while FARM_URL is unset (`reading: null` clears it); it
    // still goes through the collector's allowlist.
    fastify.post('/api/test/farm-design', { config: { scope: 'test' } }, async (request) => {
      farmHealth.setDesignReadingForTest(request.body?.reading ?? null)
      return { ok: true }
    })

    // e2e only (HZ-1139), same reasoning: spec 47 needs a fresh Farm health
    // reading on demand instead of waiting for the loop's next timed one.
    // Collects once now and answers only after the fresh reading is cached.
    fastify.post('/api/test/farm-health-refresh', { config: { scope: 'test' } }, async (request, reply) => {
      try {
        await farmHealth.refreshFarmHealthForTest()
        return { ok: true }
      } catch (err) {
        return reply.code(500).send({ error: err?.message ?? 'collection failed' })
      }
    })

    // e2e only (HO-842), same reasoning: with no farm, Re-check and run's
    // host re-check could never answer. This sets farmd's /preflight answer
    // for one item (`answer: null` clears it); the session, origin, plan and
    // lock checks around it all still run.
    fastify.post('/api/test/recheck-result', { config: { scope: 'test' } }, async (request, reply) => {
      const { itemId, answer = null } = request.body || {}
      if (typeof itemId !== 'string' || !itemId) return reply.code(400).send({ error: 'itemId must be a string' })
      orchestrator.setRecheckResultForTest(itemId, answer)
      return { ok: true }
    })

    // e2e only (HZ-154), same reasoning: with no farm daemon, the scoped
    // conflict path has nothing to answer the /conflicts/resolve call the
    // Accept gate's "send back to resolve conflicts" button makes. This queues
    // one canned farmd reply so the spec can drive the real button, through
    // the real PIN, and assert what the human actually ends up looking at.
    fastify.post('/api/test/conflict-reply', { config: { scope: 'test' } }, async (request) => {
      orchestrator.setConflictReplyForTest(request.body?.reply ?? null)
      return { ok: true }
    })

    // e2e only (HZ-183), same reasoning: with no GitHub token, nothing can
    // tell the Accept gate's pre-merge check which commits to test-merge.
    // This sets GitHub's answer for one PR (see github.setPrStateForTest);
    // the farm.premerge run it triggers is the real one, under the e2e
    // server's own throwaway FARM_HOME (playwright.config.js).
    fastify.post('/api/test/github-pr', { config: { scope: 'test' } }, async (request) => {
      githubTestHooks.setPrStateForTest(request.body?.pr ?? null)
      return { ok: true }
    })

    // e2e only (HZ-983), same reasoning: with no GitHub token, nothing can
    // answer the attempts timeline's diffs. `compare` maps "<base>...<head>"
    // to { mergeBase, files } (see github.setCompareForTest), or null to clear.
    fastify.post('/api/test/github-compare', { config: { scope: 'test' } }, async (request) => {
      githubTestHooks.setCompareForTest(request.body?.compare ?? null)
      return { ok: true }
    })

    // e2e only (HZ-924): holds what the Accept gate does with one item's
    // pre-merge result until premerge-release, so a spec controls how long the
    // run stays in flight instead of sleeping. The farm.premerge run itself is
    // still the real one (see premerge.holdForTest).
    fastify.post('/api/test/premerge-hold', { config: { scope: 'test' } }, async (request, reply) => {
      const itemId = request.body?.itemId
      if (typeof itemId !== 'string' || !itemId) return reply.code(400).send({ error: 'itemId must be a string' })
      premerge.holdForTest(itemId)
      return { ok: true }
    })

    // `released` is false when no hold was set, so a teardown can always call it.
    fastify.post('/api/test/premerge-release', { config: { scope: 'test' } }, async (request, reply) => {
      const itemId = request.body?.itemId
      if (typeof itemId !== 'string' || !itemId) return reply.code(400).send({ error: 'itemId must be a string' })
      return { ok: true, released: premerge.releaseForTest(itemId) }
    })

    // e2e only (HZ-509), same reasoning: with no GitHub token, nothing can
    // answer the Accept gate's screenshot panel. `snapshots` is keyed
    // "<repo>#<item id>" (see github.setScreenshotSnapshotForTest); `blobs`
    // maps a blob sha to its base64 bytes. Either may be null to clear it.
    fastify.post('/api/test/screenshot-snapshot', { config: { scope: 'test' } }, async (request) => {
      const { snapshots = null, blobs = null } = request.body || {}
      githubTestHooks.setScreenshotSnapshotForTest(snapshots)
      githubTestHooks.setBlobsForTest(
        blobs && Object.fromEntries(Object.entries(blobs).map(([sha, b64]) => [sha, Buffer.from(String(b64), 'base64')])),
      )
      return { ok: true }
    })
  }

  return fastify
}
