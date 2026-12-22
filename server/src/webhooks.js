// HZ-244: each connected repo's GitHub webhook — the one that delivers issues,
// comments, PRs, releases and (HZ-425) repository edits to
// POST /api/webhooks/github.
//
// The only module that touches $GITHUB_WEBHOOK_SECRET on the way out or reads a
// hook's raw `config`. Everything it returns is a Status:
//
//   { status: 'ok'|'missing'|'mismatched'|'error', lastResponseCode, reason, httpStatus? }
//
// — never the secret, the token, the raw config or the hook id.
//
// Writes are deliberately narrow: ensure() (connect) only ever POSTs a hook
// when there is none, and fix() (PIN-gated) POSTs or PATCHes the hook whose
// config.url is exactly ours. There is no DELETE path, and a hook with any
// other URL is never written to.

import { WEBHOOK_SECRET, WEBHOOK_URL } from './config.js'
// HO-871, transitional: HO-872 moves the hook-registration headers onto its port.
import { ghHeaders } from './backends/github.js'
import { isTenantRepo, tokenForRepo } from './tenantTokens.js'

// Sorted, so a hook's events compare as a set by joining.
export const HOOK_EVENTS = ['issue_comment', 'issues', 'pull_request', 'pull_request_review', 'release', 'repository']
// Older sets, newest first: HZ-1048's before `pull_request_review`, and
// HZ-425's before `repository`. Such a hook still delivers everything else, so
// it reads as ok (reason legacy_events), and Fix webhook PATCHes it to
// HOOK_EVENTS. Until then the poll re-reads reviews and the default branch.
export const LEGACY_HOOK_EVENT_SETS = [
  ['issue_comment', 'issues', 'pull_request', 'release', 'repository'],
  ['issue_comment', 'issues', 'pull_request', 'release'],
]

// Paths a Horizon webhook lives at: bare, and under nginx's /horizon/ prefix.
const HOOK_PATHS = new Set(['/api/webhooks/github', '/horizon/api/webhooks/github'])

export function webhookUrl() {
  return WEBHOOK_URL
}

// A hook GitHub can actually reach — https, and not this machine. Guards
// against a misconfigured HORIZON_UI_URL creating localhost hooks on every
// connect.
function urlIsPublic(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (parsed.protocol !== 'https:') return false
  return !(host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1' || host.startsWith('127.'))
}

function hookBody() {
  return {
    name: 'web',
    active: true,
    events: HOOK_EVENTS,
    config: { url: webhookUrl(), content_type: 'json', secret: WEBHOOK_SECRET, insecure_ssl: '0' },
  }
}

const status = (s, lastResponseCode = null, reason = null) => ({ status: s, lastResponseCode, reason })

const githubError = (httpStatus) => ({ ...status('error', null, httpStatus ? 'github_error' : 'github_unreachable'), httpStatus: httpStatus ?? null })

// HZ-697: a tenant repo's calls use its own token (tenantTokens.js); with
// none, no call is made at all — never one with the owner's token.
const noToken = () => status('error', null, 'token_unavailable')

function repoToken(repo) {
  const token = tokenForRepo(repo)
  return token == null && isTenantRepo(repo) ? null : { token }
}

const lastCode = (hook) => (Number.isInteger(hook?.last_response?.code) ? hook.last_response.code : null)

function matches(hook, wanted) {
  const events = Array.isArray(hook.events) ? [...hook.events].sort().join(',') : ''
  return hook.active === true && hook.config?.content_type === 'json' && events === wanted.join(',')
}

// A Horizon-shaped hook on another host (say, an old hostname). Reported as
// mismatched, but never written to: Fix creates a correct hook beside it.
function isForeignHorizonHook(hook) {
  const url = hook.config?.url
  if (typeof url !== 'string' || url === webhookUrl()) return false
  try {
    return HOOK_PATHS.has(new URL(url).pathname)
  } catch {
    return false
  }
}

// One read-only GET. Returns the public Status plus, internally, the id of our
// own mismatched hook so fix() can PATCH it.
async function classify(repo) {
  const auth = repoToken(repo)
  if (!auth) return { result: noToken() }
  let res
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/hooks?per_page=100`, { headers: ghHeaders(auth.token) })
  } catch {
    return { result: githubError(null) }
  }
  if (!res.ok) return { result: githubError(res.status) }
  const hooks = (await res.json().catch(() => null)) || []
  if (!Array.isArray(hooks)) return { result: githubError(res.status) }

  const ours = hooks.filter((h) => h?.config?.url === webhookUrl()).sort((a, b) => a.id - b.id)
  const good = ours.find((h) => matches(h, HOOK_EVENTS))
  if (good) return { result: status('ok', lastCode(good)) }
  const legacy = ours.find((h) => LEGACY_HOOK_EVENT_SETS.some((events) => matches(h, events)))
  if (legacy) return { result: status('ok', lastCode(legacy), 'legacy_events'), hookId: legacy.id }
  if (ours.length) return { result: status('mismatched', lastCode(ours[0])), hookId: ours[0].id }
  const foreign = hooks.find((h) => h && isForeignHorizonHook(h))
  if (foreign) return { result: status('mismatched', lastCode(foreign), 'foreign_url') }
  return { result: status('missing') }
}

// Reads only. With no secret configured nothing is called at all — Horizon
// could not create a signed hook anyway.
export async function inspect(repo) {
  if (!WEBHOOK_SECRET) return status('error', null, 'secret_not_configured')
  return (await classify(repo)).result
}

// Refusals checked before any GitHub call by both write paths.
function writeRefusal() {
  if (!WEBHOOK_SECRET) return status('error', null, 'secret_not_configured')
  if (!urlIsPublic(webhookUrl())) return status('error', null, 'webhook_url_not_public')
  return null
}

async function write(method, repo, suffix) {
  const auth = repoToken(repo)
  if (!auth) return noToken()
  let res
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/${suffix}`, {
      method,
      headers: { ...ghHeaders(auth.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(hookBody()),
    })
  } catch {
    return githubError(null)
  }
  // The response echoes the hook's config — read nothing from it.
  await res.arrayBuffer().catch(() => {})
  return res.ok ? null : githubError(res.status)
}

// Connect: create the hook only when the repo has no Horizon hook at all.
// A matching or mismatched hook is reported, never touched.
export async function ensure(repo) {
  const refused = writeRefusal()
  if (refused) return refused
  const { result } = await classify(repo)
  if (result.status !== 'missing') return result
  return (await write('POST', repo, 'hooks')) || status('ok', null, 'created')
}

// PIN-gated Fix webhook: POST when missing (or only a foreign-host hook
// exists), PATCH our own hook by id when it is mismatched or (HZ-425) on the
// legacy event set.
export async function fix(repo) {
  const refused = writeRefusal()
  if (refused) return { action: 'none', ...refused }
  const { result, hookId } = await classify(repo)
  const legacy = result.status === 'ok' && result.reason === 'legacy_events'
  if ((result.status === 'ok' && !legacy) || result.status === 'error') return { action: 'none', ...result }
  if ((result.status === 'mismatched' || legacy) && hookId != null) {
    const failed = await write('PATCH', repo, `hooks/${encodeURIComponent(hookId)}`)
    return failed ? { action: 'none', ...failed } : { action: 'repaired', ...status('ok', result.lastResponseCode) }
  }
  const failed = await write('POST', repo, 'hooks')
  return failed ? { action: 'none', ...failed } : { action: 'created', ...status('ok') }
}
