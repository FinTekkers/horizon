// Real data layer: talks to the Horizon server (server/) via /api (Vite proxy).
// Same interface as mockApi.js — components never know which one they're on.
// State arrives over SSE (/api/stream), so all actions are fire-and-forget
// POSTs; the server sends what changed after every mutation (HZ-318: a full
// `snapshot` event on connect, then `delta` events at most once a second).

import { ACCEPT_GATE_INDEX, APPROVE_FILE_GATE_INDEX, APPROVE_RUN_GATE_INDEX, EXECUTE_STEP_INDEX, stepKeyAt } from '../../../domain/js/lifecycle.js'
import { connectBody } from '../components/connectRepo'

// Every server request goes through this base so the app works both at the
// dev root (/) and mounted under a subpath in production (vite `base`, e.g.
// '/horizon/' → '/horizon/api'). BASE_URL always ends with a slash.
export const API_BASE = `${import.meta.env.BASE_URL}api`

// The board's global repo link, as the server sends it (HO-879: null until then).
let repoUrl = null
let items = []
let projects = []
let activeProjectId = null
let farm = { status: 'running' }
// HZ-229's per-step typical durations. The concierge snapshot omits them, so
// a snapshot without the field keeps the last one.
let durationEstimates = null
// HZ-360: the self-deploy's block, {blocked, startedAt, latestEnd} or null.
let deployBlock = null
// HZ-547: each Plan's or Task's filed items, summed by the server
// (server/src/planProgress.js). Sent on connect and when it changes.
let planProgress = []
let sync = { tokenConfigured: false, repos: [] }
// HZ-661: whether a whole board has arrived yet — until then an empty
// `projects` means "not loaded", not "in no project".
let snapshotSeen = false
let started = false
const listeners = new Set()

function emit() {
  listeners.forEach((fn) => fn())
}

function applySnapshot(data) {
  applyTop(data)
  items = data.items || []
  snapshotSeen = true
  emit()
}

// HZ-318: what changed since the last event — whole items to add or replace,
// ids that left the board, changed top-level keys, and the full id order when
// it changed. Items the delta does not name keep their object, so a component
// keyed on one item (the Tracker's step-output fetch) only reruns when that
// item actually changed.
function applyDelta({ upserts = [], removed = [], top = {}, order }) {
  applyTop(top)
  const byId = new Map(items.map((it) => [it.id, it]))
  for (const id of removed) byId.delete(id)
  for (const item of upserts) byId.set(item.id, item)
  // A Map keeps insertion order, so without `order` the board order is
  // unchanged and an id this tab has never seen goes last.
  items = order ? order.filter((id) => byId.has(id)).map((id) => byId.get(id)) : [...byId.values()]
  emit()
}

// HZ-389: an action's answer carries the item it just wrote, in the shape a
// delta upserts, so it replaces the cached item the same way. An answer older
// than the cached item (a delta landed first) is not applied. `restart` — the
// attempt a send-back started — is kept apart from the item, per item id, for
// the step card's "Sent: attempt N starting"; it is recorded even when the
// item is not swapped, since the newer cached item may not show that run yet.
const restartsSent = new Map()

function applyActionItem(item, restart) {
  if (restart) restartsSent.set(item.id, restart)
  const cached = items.find((it) => it.id === item.id)
  const stale = cached?.last_activity_at && item.last_activity_at && cached.last_activity_at > item.last_activity_at
  // A new array either way, so a page reading items re-renders and reads the
  // restart even when the cached item is kept.
  items = items.map((it) => (it.id === item.id && !stale ? item : it))
  emit()
}

// { stepKey, attempt } of the last return or retry this tab made on the item
// (HZ-711: named by step key), or null. The Tracker decides how long it is shown.
export function getRestartSent(id) {
  return restartsSent.get(id) ?? null
}

// The board's top-level keys from a snapshot or a delta's `top`. A key the
// payload leaves out keeps its last value.
function applyTop(data) {
  // HZ-661: null is news for these two as well — a member's active project
  // can go (removed from it) or move to a project with no repo.
  if ('repoUrl' in data) repoUrl = data.repoUrl
  sync = data.sync || sync
  projects = data.projects || projects
  if ('activeProjectId' in data) activeProjectId = data.activeProjectId
  farm = data.farm || farm
  durationEstimates = data.durationEstimates ?? durationEstimates
  // HZ-360: null is news here (the block ended), so it is copied as given.
  if ('deployBlock' in data) deployBlock = data.deployBlock
  planProgress = data.planProgress ?? planProgress
}

function refetch() {
  fetch(`${API_BASE}/items?v=2`)
    .then((r) => r.json())
    .then(applySnapshot)
    .catch((err) => console.error('Failed to load items', err))
}

// SSE with reconnection: EventSource gives up permanently if the server is
// mid-restart (proxy returns an error status), so we recreate it with backoff.
// Every (re)connect receives a full snapshot from the server, which resyncs
// anything missed while disconnected.
//
// HZ-388: a half-dead connection never fires onerror, so the stream also has
// a watchdog. The server sends a named `heartbeat` event every 15 s; 45 s with
// no event of any kind means the stream is dead, and it is replaced. Only one
// reconnect is ever pending, and the old stream is closed before the new one
// opens, so two streams are never open at once.
const STALL_MS = 45_000

// A resettable stall timer: kick() on every event, onStall after ms of silence.
function watchdog(onStall, ms = STALL_MS) {
  let timer = null
  return {
    kick() {
      clearTimeout(timer)
      timer = setTimeout(onStall, ms)
    },
    stop() {
      clearTimeout(timer)
      timer = null
    },
  }
}

let source = null
let retryMs = 1000
let reconnectTimer = null
const boardDog = watchdog(() => scheduleReconnect())

// The board stream's one reconnect path: onerror (CLOSED) and the watchdog
// both land here, and a pending reconnect makes any later call a no-op.
function scheduleReconnect() {
  if (reconnectTimer) return
  boardDog.stop()
  source?.close()
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, retryMs)
  retryMs = Math.min(retryMs * 2, 15_000)
}

function connect() {
  source?.close()
  const es = new EventSource(`${API_BASE}/stream?v=2`)
  source = es
  // Armed before onopen, so a stream that never opens is replaced too.
  boardDog.kick()
  // Events from a stream this tab has already replaced are ignored.
  const live = (fn) => (msg) => {
    if (es !== source) return
    boardDog.kick()
    fn(msg)
  }
  es.onopen = live(() => {
    retryMs = 1000
  })
  es.addEventListener('snapshot', live((msg) => applySnapshot(JSON.parse(msg.data))))
  es.addEventListener('delta', live((msg) => applyDelta(JSON.parse(msg.data))))
  // Carries no state: it only resets the watchdog.
  es.addEventListener('heartbeat', live(() => {}))
  // A server from before HZ-318 (a rollback) ignores `v` and sends the whole
  // board as default `message` frames.
  es.onmessage = live((msg) => applySnapshot(JSON.parse(msg.data)))
  es.onerror = () => {
    if (es === source && es.readyState === EventSource.CLOSED) scheduleReconnect()
    // CONNECTING means the browser is already retrying on its own; the
    // watchdog replaces the stream if that retry never gets through.
  }
}

function start() {
  if (started) return
  started = true
  // connect() alone is enough for first paint: the server writes a full
  // snapshot synchronously as the SSE connection's first message (see
  // /api/stream). A separate parallel refetch() here raced it — whichever
  // response landed last won, so an older snapshot arriving after a newer
  // one could silently revert the UI, with nothing to notice until the
  // stream's next reconnect.
  connect()
  // Coming back to the tab: resync immediately and revive a dead stream.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refetch()
      // A pending reconnect already owns the next stream.
      if (source?.readyState === EventSource.CLOSED && !reconnectTimer) connect()
    }
  })
}

export function subscribe(listener) {
  start()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getItems() {
  return items
}

export function getSync() {
  return sync
}

// HZ-318: one item's stepOutputs, which the board feed leaves off, over the
// item's own stream — the only route to them. Calls onOutputs with the
// { "<step index>": { output, attempt, artifact, attemptCount, label } } map on
// open and on every change. Returns the close function: the Tracker opens it on
// mount and closes it on leave. EventSource reconnects by itself after a drop;
// a 404 (the item is not on the board) closes it for good. HZ-388: 45 s with no
// event (the server's `heartbeat` comes every 15 s) replaces the stream, with
// the same backoff as the board stream; the new one's first `outputs` frame
// resyncs. A closed subscription never reopens.
export function subscribeStepOutputs(id, onOutputs) {
  const url = `${API_BASE}/items/${encodeURIComponent(id)}/stream`
  let stream = null
  let timer = null
  let closed = false
  let retryMs = 1000
  const dog = watchdog(reopen)

  function open() {
    const es = new EventSource(url)
    stream = es
    dog.kick()
    es.onopen = () => {
      if (es !== stream) return
      retryMs = 1000
      dog.kick()
    }
    es.addEventListener('outputs', (msg) => {
      if (es !== stream) return
      dog.kick()
      onOutputs(JSON.parse(msg.data).stepOutputs)
    })
    // Carries no state: it only resets the watchdog.
    es.addEventListener('heartbeat', () => {
      if (es === stream) dog.kick()
    })
    es.onerror = () => {
      // The browser gave up (a 404): the item left the board, so stay closed.
      if (es === stream && es.readyState === EventSource.CLOSED) dog.stop()
    }
  }

  function reopen() {
    if (closed || timer) return
    stream.close()
    timer = setTimeout(() => {
      timer = null
      open()
    }, retryMs)
    retryMs = Math.min(retryMs * 2, 15_000)
  }

  open()
  return () => {
    closed = true
    dog.stop()
    clearTimeout(timer)
    timer = null
    stream.close()
  }
}

// ---- auth (HZ-21): hardcoded credential OR Google SSO ----
// Every request already carries the session cookie (fetch's default
// credentials: 'same-origin'), so no token plumbing is needed here beyond
// login/logout/me.

export function login(email, password) {
  return postJson('/auth/login', { email, password })
}

export function logout() {
  pinVerifiedUntil = null
  return postJson('/auth/logout', {})
}

// Resolves to the logged-in user, or null if there is no session.
// HZ-704: user.pinVerifiedUntil is when this session's PIN verification ends.
export async function getCurrentUser() {
  const res = await fetch(`${API_BASE}/auth/me`).catch(() => null)
  if (!res || res.status === 401) return null
  const data = await res.json().catch(() => ({}))
  if (data.user) pinVerifiedUntil = data.user.pinVerifiedUntil ?? null
  return data.user || null
}

// Plain server-driven redirect — no Google JS SDK in this bundle.
export function googleLoginUrl() {
  return `${API_BASE}/auth/google/start`
}

// ---- gate PIN (HZ-704) ----
// A cryptographic blocker kept separate from login: every account has its
// own PIN, set only by its human (HZ-935: their own digits or a random one)
// so an AI agent can't self-approve a gate. The browser never stores it. A
// correct PIN marks the server's login session PIN-verified for 12 hours, so
// the PIN dialog (PinDialog.jsx) is asked only when a protected route answers
// 401, and the PIN lives only in that one request. Every protected request
// sends x-horizon-csrf, which the server requires on a request that carries no
// PIN (same-origin check).

// Before HZ-704 the PIN was kept here in plain text. Removed on load.
const LEGACY_PIN_STORAGE = 'horizon_gate_pin'
for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
  try {
    storage?.removeItem(LEGACY_PIN_STORAGE)
  } catch {
    // Storage can be unavailable (privacy mode); there is nothing to purge.
  }
}

// ({ retry }) => Promise<string | null>: the PIN the person typed, or null when
// they cancelled. Set by PinDialogProvider on mount.
let pinRequester = null

export function setPinRequester(fn) {
  pinRequester = fn
}

// What this tab last heard about the session's verification: an ISO time
// from /auth/me, 'yes' after a protected request passed, or null.
let pinVerifiedUntil = null

// HZ-509: whether a protected request would likely pass without the dialog,
// so a panel can wait for a click before a request would ask for the PIN.
export function pinSessionLikelyVerified() {
  if (pinVerifiedUntil === 'yes') return true
  return !!pinVerifiedUntil && Date.parse(pinVerifiedUntil) > Date.now()
}

// The session's PIN verification end time from /auth/me, or null when this
// tab does not know one.
export function getPinVerifiedUntil() {
  return pinVerifiedUntil && pinVerifiedUntil !== 'yes' ? pinVerifiedUntil : null
}

// A 401 that a PIN can answer — not a lost login.
async function pinRefused(res) {
  if (res.status !== 401) return false
  const data = await (typeof res.clone === 'function' ? res.clone() : res).json().catch(() => ({}))
  return data?.error !== 'login_required' && data?.error !== 'invalid_token'
}

// The one fetch for every PIN-protected route. Sends without a PIN first; on
// a PIN 401 it asks the dialog and resends with the PIN, and asks again with
// "PIN incorrect" for as long as the PIN is wrong. Rejects with
// Error('pin_needed') when the dialog is cancelled (err.response is the 401),
// and with fetch's own error when no answer came.
// HZ-993: `pin` is a PIN the caller's own sheet took (the Agent screen's File
// items). It is sent on the one request and the answer comes back as it is:
// a wrong PIN's 401 is the caller's to show, and the dialog never opens.
async function pinFetch(path, init = {}, { pin: typed = null } = {}) {
  const send = (pin) =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { ...init.headers, 'x-horizon-csrf': '1', ...(pin ? { 'x-human-key': pin } : {}) },
    })
  if (typed) {
    const answered = await send(typed)
    if (answered.ok && !pinSessionLikelyVerified()) pinVerifiedUntil = 'yes'
    else if (await pinRefused(answered)) pinVerifiedUntil = null
    return answered
  }
  let res = await send(null)
  let retry = false
  while (await pinRefused(res)) {
    pinVerifiedUntil = null
    const pin = pinRequester ? await pinRequester({ retry }) : null
    if (!pin) {
      const err = new Error('pin_needed')
      err.response = res
      throw err
    }
    res = await send(pin)
    retry = true
  }
  if (res.ok && !pinSessionLikelyVerified()) pinVerifiedUntil = 'yes'
  return res
}

// A PIN-protected request with a JSON body. A GET carries no body: fetch
// refuses one.
function pinSend(path, method, body, opts = {}) {
  if (method === 'GET' || body === undefined) return pinFetch(path, { method }, opts)
  return pinFetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }, opts)
}

// Resolves to the Response, or null when no answer came. A cancelled dialog
// resolves to the server's 401, so the caller reports it like any refusal.
async function gatePost(path, body, method = 'POST', opts = {}) {
  try {
    return await pinSend(path, method, method === 'GET' ? undefined : body, opts)
  } catch (err) {
    if (err.message === 'pin_needed') return err.response
    return null
  }
}

// HZ-704: Lock — ends this session's PIN verification now.
export async function lockPinSession() {
  const res = await fetch(`${API_BASE}/auth/pin/lock`, { method: 'POST', headers: { 'x-horizon-csrf': '1' } })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  pinVerifiedUntil = null
  return data
}

// HZ-449: a Plan's current item drafts and what has been filed from them
// ({ version, doc, editable, filed }), or null when it has none yet.
export async function getPlanDraft(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-draft`)
  if (res.status === 404) return null
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// HZ-449: saves an owner's edit of the whole draft, made on `baseVersion`.
// A PIN-protected request, like gatePost's (HZ-704: pinFetch). Rejects
// like gateAction, with the server's `errors` (a 422) and `currentVersion`
// (a 409 stale_version) on the error.
export async function savePlanDraft(id, baseVersion, doc) {
  const res = await pinSend(`/items/${encodeURIComponent(id)}/plan-draft`, 'PUT', { base_version: baseVersion, doc }).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    err.errors = data.errors ?? []
    err.currentVersion = data.currentVersion ?? null
    throw err
  }
  return data
}

// HZ-988: a Plan's revisions, newest first.
export async function getPlanRevisions(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-revisions`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data.revisions
}

// HZ-988: records the Plan's next revision — `fields` overrides the Plan's
// current values, so {} snapshots it as it stands. Resolves { created,
// revision }; created is false when nothing changed. PIN-protected, like
// savePlanDraft.
export async function createPlanRevision(id, fields = {}) {
  const res = await pinSend(`/items/${encodeURIComponent(id)}/plan-revisions`, 'POST', fields).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-989: a Plan's change sets, newest revision first.
export async function getPlanChangeSets(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-change-sets`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data.changeSets
}

// HZ-990: what the approval dialog shows for one change set — its lines,
// content-loss flags, hand-edited items, approval and apply result.
export async function getChangeSet(id, hash) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-change-sets/${encodeURIComponent(hash)}`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// HZ-990: approves one change set with the gate PIN typed in its dialog. Not
// pinFetch: this PIN is asked for every set, never taken from the 12h
// session, and goes only in this one request's x-human-key header. Rejects
// with the server's error code ('human_gate_key_required' for a wrong PIN).
export async function approveChangeSet(id, hash, { revision, pin }) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-change-sets/${encodeURIComponent(hash)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-human-key': pin },
    body: JSON.stringify({ revision }),
  }).catch(() => null)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// HZ-990: applies an approved change set, or retries what is left of it. No
// PIN: the live approval is the proof. Resolves the result — also a 502's,
// whose `failed` names the step that stopped it; rejects with an error code.
export async function applyChangeSet(id, hash) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/plan-change-sets/${encodeURIComponent(hash)}/apply`, {
    method: 'POST',
    headers: { 'x-horizon-csrf': '1' },
  }).catch(() => null)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (res.ok || (res.status === 502 && Array.isArray(data.steps))) return data
  throw new Error(data.error || `HTTP ${res.status}`)
}

// HZ-993: the Agent screen's Create Plan — a Plan in the project and its
// revision 1 ({ ok, id, revision }). PIN-protected through pinFetch, so the
// dialog opens only while the session is not PIN-verified. Rejects like
// gateAction: Error('pin_needed'), Error('network') or the server's error
// code with `status`.
export async function createAgentPlan(projectId, fields) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/agent/plans`, 'POST', fields).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status })
  return data
}

// HZ-992's conversation with the project's agent, as the Agent screen holds
// it: one owner message queued (202 { turnId, status }), and one turn read
// back ({ status: pending | done | failed, reply, notes, changeSetId, error }).
// Both reject with the server's error code and `status`, or Error('network').
// HZ-1059: and the refusal's `limit` when it states one (message_too_long).
async function agentRequest(path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers: { ...init.headers, 'x-horizon-csrf': '1' } }).catch(() => null)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, limit: data.limit })
  return data
}

export function sendAgentMessage(projectId, text) {
  return agentRequest(`/project-agents/${encodeURIComponent(projectId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
}

export function getAgentTurn(projectId, turnId) {
  return agentRequest(`/project-agents/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(turnId)}`)
}

// HZ-1060: "New conversation" — the project's next turn starts a fresh model
// session, and Horizon stores the marker with the thread (getAgentHistory's
// `resets`). Resolves { projectId, resetAt } (resetAt in epoch seconds).
export function startNewAgentConversation(projectId) {
  return agentRequest(`/project-agents/${encodeURIComponent(projectId)}/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

// HZ-1061: the project's stored thread for one channel, oldest first.
export function getAgentHistory(projectId, channel = 'web') {
  return agentRequest(`/project-agents/${encodeURIComponent(projectId)}/history?channel=${encodeURIComponent(channel)}`)
}

// HZ-1055: an Agent-screen proposal's click — the item's own owner route,
// with this session (pinFetch, so a route that asks for the PIN gets it).
// `ifUpdatedAt` is the item's updatedAt as the agent saw it: the route
// refuses 409 item_changed, writing nothing, when the item has changed since.
// Resolves the route's body; rejects like createAgentPlan.
async function ownerPost(path, body) {
  const res = await pinSend(path, 'POST', body).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status })
  return data
}

export function setItemPriority(id, priority, { ifUpdatedAt } = {}) {
  return ownerPost(`/items/${encodeURIComponent(id)}/priority`, { priority, ...(ifUpdatedAt ? { ifUpdatedAt } : {}) })
}

export function sendItemFeedback(id, message, { ifUpdatedAt } = {}) {
  return ownerPost(`/items/${encodeURIComponent(id)}/feedback`, { message, ...(ifUpdatedAt ? { ifUpdatedAt } : {}) })
}

// pinFetch's rejection, for a caller that reports a lost answer as
// Error('network'): Error('pin_needed') is passed on, anything else is null.
function networkOrPin(err) {
  if (err.message === 'pin_needed') throw err
  return null
}

// HZ-470: an awaited gate action (Kill, a move). Rejects with
// Error('pin_needed') when the PIN dialog is cancelled; Error('network') when
// no answer came; else Error(<error code>) with `status` on a non-2xx. HZ-802:
// and `serverMessage`, the server's own words, when it sent a `message`.
async function gateAction(path, body, method = 'POST') {
  const res = await pinSend(path, method, body).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    if (typeof data.message === 'string' && data.message) err.serverMessage = data.message
    throw err
  }
  return data
}

// ---- Effort & cost (HZ-921) ----

// { visible, stats } — the item's Effort & cost summary (domain/itemStats.schema.json);
// stats is null with visible false before the kind's last step. Rejects with
// Error(<error code>) and `status` on a non-2xx.
export async function getItemStats(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/stats`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-983: the implement step's attempts timeline (GET /api/items/:id/attempts).
export async function getItemAttempts(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/attempts`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// ---- screenshots at Accept the code (HZ-509) ----

// { commit, shots } — the item's changed, new and removed shots and whether
// each is approved. Rejects with Error(<error code>) and `status` on a non-2xx.
export async function getScreenshots(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/screenshots`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// One image as an object URL (the caller revokes it). An <img> cannot send
// the same-origin header, so the bytes are fetched here. Rejects like
// gateAction.
export async function getScreenshotImage(id, screen, kind) {
  const path = `/items/${encodeURIComponent(id)}/screenshots/${encodeURIComponent(screen)}/${encodeURIComponent(kind)}`
  const res = await gatePost(path, null, 'GET')
  if (!res) throw new Error('network')
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return URL.createObjectURL(await res.blob())
}

// Approves `screens` (or every listed shot, with { all: true }) of the publish
// `commit` names. Resolves to the new { commit, shots }. Never approves the gate.
export function approveScreenshots(id, commit, { screens, all } = {}) {
  return gateAction(`/items/${encodeURIComponent(id)}/screenshots/approve`, all ? { commit, all: true } : { commit, screens })
}

// Regenerating replaces the old PIN outright — returns the new plaintext,
// shown once, same as account creation. HZ-704: it also locks every session.
export async function regenerateGatePin() {
  const result = await postJson('/auth/gate-pin/regenerate', {})
  pinVerifiedUntil = null
  return result
}

// HZ-935: Reset PIN with a PIN the user chose. Same route as the random reset,
// plus x-horizon-csrf: it sets a known secret. The server validates it and
// never echoes it back; neither is it kept here. Rejects with err.code set to
// the server's reason ('pin_format', 'pin_mismatch', 'pin_weak', …). Like the
// random reset, it locks every session.
export async function setGatePin(pin, confirm) {
  const res = await fetch(`${API_BASE}/auth/gate-pin/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-horizon-csrf': '1' },
    body: JSON.stringify({ pin, confirm }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.code = data.error ?? null
    throw err
  }
  pinVerifiedUntil = null
  return data
}

// HZ-773: a fresh sign-up's gate PIN, shown once on "Set up your first
// project". Resolves to the six digits; they are handed straight to the
// caller to show, never stored here. Rejects with err.code
// 'pin_already_shown' (409) when it was shown before, e.g. in another tab.
export async function revealFirstGatePin() {
  const res = await fetch(`${API_BASE}/auth/gate-pin/first`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-horizon-csrf': '1' },
    body: '{}',
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || typeof data.pin !== 'string') {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.code = data.error ?? null
    throw err
  }
  pinVerifiedUntil = null
  return data.pin
}

// ---- personal API tokens (HZ-179) ----
// The raw token comes back once, from createApiToken, and is handed straight
// to the caller to show — it is never stored here, like the gate PIN above:
// the browser has no use for it after the user copies it.

export function listApiTokens() {
  return getJson('/tokens')
}

export function createApiToken({ name, expiresInDays }) {
  return postJson('/tokens', { name, expiresInDays })
}

export function revokeApiToken(id) {
  return deleteJson(`/tokens/${encodeURIComponent(id)}`)
}

// HO-879: the board's projects, each with its `tokenPages` and each repo with
// the `backend`, `url` and `itemCount` GET /api/projects sent once that has
// loaded. The same
// array until the board or the links change, so a render loop never sees a
// new value for nothing.
export function getProjects() {
  watchRepoLinks()
  if (projectsShown.projects !== projects || projectsShown.links !== repoLinks) {
    projectsShown = { projects, links: repoLinks, value: withRepoLinks(projects) }
  }
  return projectsShown.value
}

// ---- repo and item links (HO-879) ----
// The server builds every repo and item link, per backend
// (server/src/links.js). They come from GET /api/projects, because
// the board's shape is pinned: each repo's `url` and `itemCount`, and each
// project's `repoLinks` — one { repo, backend, url, issueUrlTemplate } per
// repo it is connected to or has items from — and GitHub's `tokenPages`.
// repoLinks is keyed by the lowercased repo and itemRepoLinks by the exact
// name an item carries (so a case variant keeps its own link); tokenPagesByProject
// by project id.
let repoLinks = new Map()
let itemRepoLinks = new Map()
let tokenPagesByProject = new Map()
// HZ-1035: what "farm default" means for Runs on ({ value, label, … }) — the
// same for every project, so one value; null until the load answers.
let runsOnFarmDefault = null
let repoLinksLoad = null
// Set when the board changed while a load was in flight: load once more after.
let repoLinksAgain = false
// The board's repos and item count the last load was started for.
let repoLinksKey = null
// Lowercased repos an item's link has asked a load for.
const repoLinksAsked = new Set()
let projectsShown = { projects: null, links: null, value: [] }

function loadRepoLinks() {
  if (repoLinksLoad) return repoLinksLoad
  repoLinksLoad = getJson('/projects')
    .then((data) => {
      const next = new Map()
      const exact = new Map()
      const pages = new Map()
      let farmDefault = null
      for (const project of data.projects || []) {
        if (project.tokenPages) pages.set(project.id, project.tokenPages)
        if (project.runsOnFarmDefault) farmDefault = project.runsOnFarmDefault
        for (const link of project.repoLinks || []) {
          exact.set(link.repo, link)
          if (!next.has(link.repo.toLowerCase())) next.set(link.repo.toLowerCase(), link)
        }
        for (const r of project.repos || []) {
          const key = r.repo.toLowerCase()
          next.set(key, { ...next.get(key), repo: r.repo, backend: r.backend, url: r.url ?? null, itemCount: r.itemCount })
        }
      }
      repoLinks = next
      itemRepoLinks = exact
      tokenPagesByProject = pages
      runsOnFarmDefault = farmDefault
      emit()
    })
    .catch((err) => console.error('Failed to load repository links', err))
    .finally(() => {
      repoLinksLoad = null
      if (repoLinksAgain) {
        repoLinksAgain = false
        loadRepoLinks()
      }
    })
  return repoLinksLoad
}

// Reloads the links when the board's projects, their repos or its item count
// change — a new project, a connect, a disconnect or a new item (which changes
// a repo's itemCount).
function watchRepoLinks() {
  const key = `${projects.map((p) => `${p.id}:${(p.repos || []).map((r) => r.repo).join(',')}`).join('|')}#${items.length}`
  if (key === repoLinksKey) return
  repoLinksKey = key
  if (projects.length === 0) return
  if (repoLinksLoad) repoLinksAgain = true
  else loadRepoLinks()
}

function withRepoLinks(list) {
  if (repoLinks.size === 0 && tokenPagesByProject.size === 0 && !runsOnFarmDefault) return list
  return list.map((p) => {
    const tokenPages = tokenPagesByProject.get(p.id)
    if (!tokenPages && !p.repos?.length && !runsOnFarmDefault) return p
    return {
      ...p,
      ...(tokenPages ? { tokenPages } : {}),
      ...(runsOnFarmDefault ? { runsOnFarmDefault } : {}),
      ...(p.repos
        ? {
            repos: p.repos.map((r) => {
              const link = repoLinks.get(r.repo.toLowerCase())
              return link ? { ...r, backend: link.backend, url: link.url ?? null, itemCount: link.itemCount ?? 0 } : r
            }),
          }
        : {}),
    }
  })
}

// The links for an item's `repo`, or null — asking for a load once if it is
// unknown.
function repoLinkFor(repo) {
  const key = repo.toLowerCase()
  const link = itemRepoLinks.get(repo) ?? repoLinks.get(key)
  if (!link && !repoLinksAsked.has(key)) {
    repoLinksAsked.add(key)
    loadRepoLinks()
  }
  return link ?? null
}

export function getActiveProjectId() {
  return activeProjectId
}

// HZ-661: true once the first board snapshot has been applied.
export function hasSnapshot() {
  return snapshotSeen
}

export function getFarm() {
  return farm
}

export function getDurationEstimates() {
  return durationEstimates
}

export function getDeployBlock() {
  return deployBlock
}

export function getPlanProgress() {
  return planProgress
}

// HZ-208: flip a project's enabled flag. PIN-protected through pinFetch
// (HZ-704): the PIN dialog opens only when the session is not PIN-verified,
// and the PIN goes only in that request's x-human-key header — never stored,
// logged or put in the URL. A cancelled dialog rejects with Error('pin_needed').
export async function setProjectEnabled(projectId, enabled) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/enabled`, 'POST', { enabled })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-270: a project's Autopilot mode (off | shadow | on). Same PIN handling
// as setProjectEnabled.
export async function setProjectAutopilot(projectId, mode) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/autopilot`, 'POST', { mode })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HO-862: a project's web-page visuals switch. Same PIN handling as
// setProjectDefinitionsEnabled; a tenant project's 409 carries its message.
export async function setProjectVisualPagesEnabled(projectId, enabled) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/visual-pages`, 'POST', { enabled })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-535: a project's definitions switch. Same PIN handling as
// setProjectAutopilot, so a 401 carries its status for the Admin message.
export async function setProjectDefinitionsEnabled(projectId, enabled) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/definitions-enabled`, 'POST', { enabled })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-245: a repo's check commands (install, test, lint, e2e, screenshots). Same PIN
// handling as setProjectEnabled.
// HZ-750: `targeted` (the slots opted into a fix round's targeted run) goes
// beside the commands; undefined leaves the stored list unchanged.
export async function saveRepoChecks(projectId, repo, checks, targeted) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/checks`, 'PUT', {
    repo,
    ...checks,
    ...(targeted === undefined ? {} : { targeted }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-304: a repo's 'no checks' / 'no deploy' marks ({noChecks?, noDeploy?}),
// HZ-930: and its 'web guidance' mark ({webGuidance?}).
// Same PIN handling as saveRepoChecks.
export async function saveRepoMarks(projectId, repo, marks) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/marks`, 'PUT', { repo, ...marks })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-494: a repo's test-login env file — a host PATH only ("" clears it).
// Same PIN handling as saveRepoChecks.
export async function saveRepoTestEnvFile(projectId, repo, path) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/test-env`, 'PUT', { repo, path })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// What auto-detection would run for the repo — Admin's placeholders.
export function getRepoCheckDefaults(projectId, repo) {
  return getJson(`/projects/${encodeURIComponent(projectId)}/repos/check-defaults?repo=${encodeURIComponent(repo)}`)
}

async function postJson(path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`)
  return data
}

async function putJson(path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`)
  return data
}

async function deleteJson(path) {
  const res = await fetch(`${API_BASE}${path}`, { method: 'DELETE' })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`)
  return data
}

export function saveToken(token) {
  return postJson('/sync/token', { token })
}

export function createProject(name) {
  return postJson('/projects', { name })
}

// HO-879: `backend` is 'github' (the default) or 'sl'.
export function addRepoToProject(projectId, repo, backend) {
  return postJson(`/projects/${projectId}/repos`, connectBody({ repo, backend }))
}

// ---- a member's own repository (HZ-703, over HZ-697's tenant API) ----

// Connects the member's tenant project to `repo` with a fine-grained GitHub
// token. The token goes only in this request's body: it is never logged,
// stored or put in a URL here. Resolves to { repo, defaultBranch, runUser,
// webhook, ... }. Rejects like gateAction (Error('pin_needed'), 'network' or
// the error code with `status`), plus `code`, the server's own `serverMessage`
// to show as is (null when it sent none) and the missing `permission`.
export async function connectTenantRepo(projectId, repo, token) {
  const res = await pinSend(`/tenant/projects/${encodeURIComponent(projectId)}/repos`, 'POST', { repo, token }).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    err.code = data.error ?? null
    err.serverMessage = typeof data.message === 'string' ? data.message : null
    err.permission = data.permission ?? null
    throw err
  }
  return data
}

// { repo, checks: { install, test, e2e } } for the member's connected repo.
export function getTenantChecks(projectId, repo) {
  return getJson(`/tenant/projects/${encodeURIComponent(projectId)}/repos/checks?repo=${encodeURIComponent(repo)}`)
}

// Saves install, test and e2e (null clears one). A gate action, like Admin's.
// HZ-750: `targeted`, when given, replaces the slots opted into a fix
// round's targeted run.
export function saveTenantChecks(projectId, repo, { install, test, e2e, targeted }) {
  return gateAction(
    `/tenant/projects/${encodeURIComponent(projectId)}/repos/checks`,
    { repo, install, test, e2e, ...(targeted === undefined ? {} : { targeted }) },
    'PUT',
  )
}

// ---- a member's own project secrets (HZ-1126) ----

// { secrets: [{ name, updatedAt }] } — names only: no route returns a value.
export function listTenantSecrets(projectId) {
  return getJson(`/tenant/projects/${encodeURIComponent(projectId)}/secrets`)
}

// Sets or replaces one secret. The value goes only in this request's body,
// never in a URL or a log. The server needs the PIN on every call, so the PIN
// dialog always opens. Resolves to { name, action }; rejects like gateAction.
export function setTenantSecret(projectId, name, value) {
  return gateAction(`/tenant/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`, { value }, 'PUT')
}

// Removes one secret, with the PIN like a set.
export function removeTenantSecret(projectId, name) {
  return gateAction(`/tenant/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`, undefined, 'DELETE')
}

// HZ-659: the projects the signed-in user belongs to (every project for the
// owner).
export function listProjects() {
  return getJson('/projects')
}

// HZ-659: gate-PIN protected like fixRepoWebhook.
export async function disconnectRepo(projectId, repo) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/disconnect`, 'POST', { repo })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HO-879: switch a connected repo's backend in place. Owner and gate PIN, like
// disconnectRepo. Rejects with `status` and the server's message — a 409 means
// the repo has items. A switch leaves the board unchanged, so the repo links
// reload here.
export async function setRepoBackend(projectId, repo, backend) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/backend`, 'PUT', { repo, backend })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.message || data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  if (repoLinksLoad) repoLinksAgain = true
  else loadRepoLinks()
  return data
}

// HZ-244: each connected repo's GitHub webhook status, read live by the server.
export function getRepoWebhooks(projectId) {
  return getJson(`/projects/${encodeURIComponent(projectId)}/repos/webhooks`)
}

// HZ-244: create a missing webhook or repair a mismatched one. Gate-PIN
// protected like setProjectEnabled.
export async function fixRepoWebhook(projectId, repo) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/repos/webhook/fix`, 'POST', { repo })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-561: with an attempt, that attempt's artifact (HZ-46's per-attempt route).
// HZ-540: with a substepId, that sub-step's artifact at the step.
export function artifactUrl(itemId, stepIndex, attempt, substepId = null) {
  const base = `${API_BASE}/items/${itemId}/artifacts/${stepIndex}`
  const url = attempt ? `${base}/${attempt}` : base
  return substepId ? `${url}?substep=${encodeURIComponent(substepId)}` : url
}

// Full-page views opened via "See agent output" (HZ-14) — plain links, same
// new-tab pattern as artifactUrl above; the browser sends the session cookie
// automatically so opening either in a new tab never asks for a second login.
export function outputUrl(itemId, stepIndex) {
  return `${API_BASE}/items/${itemId}/steps/${stepIndex}/output`
}

export function runLogViewUrl(runId) {
  return `${API_BASE}/runs/${runId}/log/view`
}

// HZ-407: the Execute card's Full log link — the job's whole redacted log as
// plain text, served also after Stop.
export function jobLogUrl(itemId) {
  return `${API_BASE}/items/${itemId}/job/log?format=text`
}

// HZ-815: one stored output file of a Task's run, for its <video> or <img>;
// the server serves it to members of the item's project only.
export function mediaUrl(itemId, name) {
  return `${API_BASE}/items/${encodeURIComponent(itemId)}/media/${encodeURIComponent(name)}`
}

// HO-862: an item's web-page visual — the stable artifact link, opened in a
// new tab — and one round's screenshot. Members of the item's project only.
export function pageUrl(itemId) {
  return `${API_BASE}/items/${encodeURIComponent(itemId)}/page`
}

export function pageShotUrl(itemId, name) {
  return `${API_BASE}/items/${encodeURIComponent(itemId)}/page/shots/${encodeURIComponent(name)}`
}

// HZ-938: the item's design page — the Horizon page its design sub-step drew —
// served sandboxed like the web page above, and one round's screenshot.
export function designPageUrl(itemId) {
  return `${API_BASE}/items/${encodeURIComponent(itemId)}/design-page`
}

export function designPageShotUrl(itemId, name) {
  return `${API_BASE}/items/${encodeURIComponent(itemId)}/design-page/shots/${encodeURIComponent(name)}`
}

// HO-879: an item's link is its repo's server-built issueUrlTemplate with the
// item's number for {n} — null until the links load, and null when the
// server has no link for that backend. A legacy item with no repo keeps the
// board's own repo link; a member with no active repo (HZ-661) gets null,
// never a "null/issues/…" link.
export function issueUrl(item) {
  if (item.repo) {
    const template = repoLinkFor(item.repo)?.issueUrlTemplate
    return typeof template === 'string' && item.issue != null ? template.split('{n}').join(String(item.issue)) : null
  }
  return repoUrl ? `${repoUrl}/issues/${item.issue}` : null
}

export function issueLabel(item) {
  return `#${item.issue}`
}

// Creates a work item (a GitHub issue when sync is connected). Resolves with
// { id, issue?, url? }; throws with the server/GitHub rejection reason.
export async function createItem(fields) {
  const res = await fetch(`${API_BASE}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`)
  return data
}

// ---- actions ----

function post(path, body) {
  return fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  }).catch((err) => console.error(`POST ${path} failed`, err))
}

// HO-853: what the first gate's approve says about the design (HO-852's
// designRunId / designSkipReason), from the item's designSpec as this tab
// shows it; {} for any other gate or an item without a design to approve.
function designApproval(item, designSkipReason) {
  const spec = item.designSpec
  if (!spec || spec.approved || item.cursor !== spec.gateIndex) return {}
  if (typeof designSkipReason === 'string') return { designSkipReason }
  return Number.isInteger(spec.pendingRunId) ? { designRunId: spec.pendingRunId } : {}
}

// HZ-642: `filedAutopilot` ('default' | 'off') is Approve & file's Autopilot
// choice for the items the Plan files; it is sent at that gate only.
// HZ-991: so is `filedSubset`, the drafts (seqs) to file now — the rest are
// held; null (the default) files every in-scope draft.
// HO-853: `designSkipReason` is "Approve without design"'s reason (HO-852).
// HZ-993: `pin`, a PIN the Agent screen's File items sheet took (pinFetch).
// HZ-1055: `from`, the gate an Agent-screen proposal names, in place of the
// step this tab shows the item at — /move refuses it if the item has moved.
export async function approveGate(id, notes, { filedAutopilot = 'default', filedSubset = null, designSkipReason = null, pin = null, from = null } = {}) {
  const item = items.find((it) => it.id === id)
  if (!item) return { ok: false }
  // Approving "Accept the code" merges the PR server-side. If GitHub refuses
  // (conflicts, required checks), open the PR so the human resolves it there,
  // then approves the gate again. A pre-merge check failure (HZ-183) is not
  // GitHub's refusal — the PR page says nothing about it, the item's activity
  // names the failing check — so that one stays on the tracker.
  // HZ-384: the run plan this tab showed, so the server refuses the approval
  // if a newer plan landed since — the human approves the plan they saw.
  // HZ-491: and the runner it showed, so a newly pinned or cleared image is
  // not approved unseen.
  const body = {
    ...(notes ? { note: notes } : {}),
    ...(item.runPlan?.hash ? { planHash: item.runPlan.hash } : {}),
    ...(item.runPlan?.runner ? { runner: item.runPlan.runner } : {}),
    // HZ-541: the golden-cases set this tab showed at the first gate.
    ...(item.goldenCases?.hash && !item.goldenCases.approved && item.cursor === item.goldenCases.gateIndex ? { goldenHash: item.goldenCases.hash } : {}),
    ...(item.cursor === APPROVE_FILE_GATE_INDEX ? { filedAutopilot } : {}),
    ...(item.cursor === APPROVE_FILE_GATE_INDEX && Array.isArray(filedSubset) ? { filedSubset } : {}),
    // HO-852/HO-853: at the first gate of an item with a design, the canvas
    // run this tab showed, or why it approves without design.
    ...designApproval(item, designSkipReason),
    // HO-843: a one-command patch this card shows is approved for that
    // command only — its index and hash, so a newer patch is not approved unseen.
    ...(item.cursor === APPROVE_RUN_GATE_INDEX && item.runPlan?.commandPatch
      ? { commandIndex: item.runPlan.commandPatch.index, commandHash: item.runPlan.commandPatch.commandHash }
      : {}),
  }
  // HZ-711: an approve is a move too, from the gate by its permanent key.
  const res = await gatePost(`/items/${id}/move`, { action: 'approve', from: from ?? item.currentStepKey ?? stepKeyAt(item.cursor), ...body }, 'POST', { pin })
  if (!res) return { ok: false }
  const data = await res.json().catch(() => ({ ok: false }))
  if (!res.ok && res.status !== 401 && item.pr_url && !data.premerge) {
    window.open(item.pr_url, '_blank', 'noopener')
  }
  // HZ-360: held for a Horizon deploy (a tab that had not heard of the block
  // yet). Show it queued now; the next push carries the server's own fields.
  if (data.held) {
    deployBlock = deployBlock ?? { blocked: true, startedAt: null, latestEnd: data.latestEnd ?? null }
    items = items.map((it) => (it.id === id ? { ...it, acceptWaiting: { source: 'human', actor: data.actor ?? null } } : it))
    emit()
  }
  return data
}

// HZ-711: the one move — Return to or Retry — to `stepKey`, one of the item's
// moves.targets (HZ-799), from the step the item is at as this tab shows it.
// The body names steps by key only. Rejects
// with Error('pin_needed') when the PIN dialog is cancelled, Error('network')
// when no answer came, else Error(<error code>) with `status` (409 stale_step:
// the item moved since). A 2xx answer's item is applied at once, and its
// `restart` recorded for the step card.
export async function moveItem(id, { stepKey, note = '' }) {
  const item = items.find((it) => it.id === id)
  if (!item) throw new Error('not_found')
  const data = await gateAction(`/items/${encodeURIComponent(id)}/move`, { stepKey, from: item.currentStepKey ?? stepKeyAt(item.cursor), note: note || '' })
  if (data.item) applyActionItem(data.item, data.restart)
  return data
}

// HZ-92: the fast path — a plain git merge + the repo's own tests, run by
// the farm, gated by the same PIN as every other Accept-gate action. Resolves
// with the server's {ok, resolved, escalated?} so the caller can surface
// what actually happened (mechanically fixed vs. sent back to implement).
export async function resolveConflicts(id) {
  const res = await gatePost(`/items/${id}/resolve-conflicts`, {})
  return res ? await res.json().catch(() => ({ ok: false })) : { ok: false }
}

// HZ-185: forward an item the latest automated review rejected to Accept the
// code with the failing verdict attached, gated by the same PIN. Resolves with
// the server's {ok, forwarded} or {error} so the caller can say why not.
// HZ-712: an approve move from implement to Accept the code.
export async function forwardToAccept(id) {
  const item = items.find((it) => it.id === id)
  if (!item) return { ok: false, error: 'not_found' }
  const res = await gatePost(`/items/${id}/move`, {
    action: 'approve',
    from: item.currentStepKey ?? stepKeyAt(item.cursor),
    to: stepKeyAt(ACCEPT_GATE_INDEX),
  })
  return res ? await res.json().catch(() => ({ ok: false })) : { ok: false }
}

// HO-844: Accept with exceptions at a Task's Review & close — one
// { lineId, reason } per open line the item's `acceptWithExceptions` listed,
// with that offer's linesHash and the step this tab shows. Rejects like
// moveItem: Error('pin_needed'), Error('network'), else Error(<error code>)
// with `status` (409 open_lines_changed: the open lines changed since). The
// answer's item, closed with its exceptions, is applied at once.
export async function acceptWithExceptions(id, exceptions, linesHash) {
  const item = items.find((it) => it.id === id)
  if (!item) throw new Error('not_found')
  const data = await gateAction(`/items/${encodeURIComponent(id)}/gate/accept-with-exceptions`, {
    from: item.currentStepKey ?? stepKeyAt(item.cursor),
    linesHash,
    exceptions,
  })
  if (data.item) applyActionItem(data.item)
  return data
}

// HO-851: "Design it anyway" — run the design sub-step its verdict skipped,
// with the owner's reason. Rejects like moveItem: Error('pin_needed'),
// Error('network'), else Error(<error code>) with `status` (400
// reason_required, 409 not_skipped / not_at_gate). The answer's item, now at
// the sub-step, is applied at once.
export async function forceSubstep(id, substepId, reason) {
  const data = await gateAction(`/items/${encodeURIComponent(id)}/substeps/${encodeURIComponent(substepId)}/force`, { reason })
  if (data.item) applyActionItem(data.item, data.restart)
  return data
}

// HZ-385: sends the state the button shows, never a flip of this tab's cached
// item, which a dead stream can leave stale. postJson so a 404 or 409 rejects
// and the button shows it. The answer's item (HZ-389), or else its `paused`,
// is applied at once; the stream's next delta for the item replaces the whole
// item, so the server always has the last word.
export async function setPaused(id, paused) {
  const data = await postJson(`/items/${id}/pause`, { paused })
  if (data.item) applyActionItem(data.item)
  else if (typeof data.paused === 'boolean') {
    items = items.map((it) => (it.id === id ? { ...it, paused: data.paused } : it))
    emit()
  }
  return data
}

// HZ-713: Release with PIN on a rule-blocked item — the resume that clears
// the block, which the server takes only from a browser session with the gate
// PIN. The PIN is prompted for like any gate action and travels only in the
// x-human-key header. Rejects with the server's error code (or pin_needed).
export async function releaseRuleBlock(id) {
  const data = await gateAction(`/items/${encodeURIComponent(id)}/pause`, { paused: false })
  if (data.item) applyActionItem(data.item)
  return data
}

// HZ-713: Release now on a usage wait — the held step runs again with fresh
// model limits. Login only; rejects with the server's error code.
export async function releaseUsageWait(id) {
  const data = await postJson(`/items/${encodeURIComponent(id)}/usage-wait/release`, {})
  if (data.item) applyActionItem(data.item)
  return data
}

// HZ-1074: { repos: [{ repo, state: 'red', sha, failingTests, failingCheck,
// since }] } — each repo the viewer can see whose main is red. A green repo
// is absent.
export function getMainHealth() {
  return getJson('/main-health')
}

// HZ-1074: the owner releases the red main's hold on one item, or on every
// item of a repo, until the next red commit. Gate-PIN protected; rejects with
// the server's error code (not_held_by_main, main_not_red, owner_required).
export async function releaseMainHoldItem(id) {
  const data = await gateAction(`/items/${encodeURIComponent(id)}/main-hold/release`, {})
  if (data.item) applyActionItem(data.item)
  return data
}

export function releaseMainHoldRepo(repo) {
  const [owner, name] = String(repo).split('/')
  return gateAction(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/main-hold/release`, {})
}

// HZ-544: adds (`off` true) or removes the issue's `autopilot-off` label.
// Turning Autopilot off for the item needs only the login; handing the gates
// back needs the gate PIN, prompted for like any gate action — a cancelled
// prompt rejects with Error('pin_needed') and sends nothing. Rejects with the
// server's error code otherwise; on success the answer's item is applied.
export async function setAutopilotOff(id, off) {
  const path = `/items/${encodeURIComponent(id)}/autopilot-off`
  const data = off ? await postJson(path, { off: true }) : await gateAction(path, { off: false })
  if (data.item) applyActionItem(data.item)
  return data
}

// HZ-1045: marks the item as UI work (`ui` true) or not, by adding or removing
// the issue's `ui` label. Marking needs only the login; unmarking needs a
// reason and the gate PIN, prompted for like any gate action — a cancelled
// prompt rejects with Error('pin_needed') and sends nothing. Rejects with the
// server's error code otherwise; on success the answer's item is applied.
export async function setItemUi(id, ui, reason) {
  const path = `/items/${encodeURIComponent(id)}/ui`
  const data = ui ? await postJson(path, { ui: true }) : await gateAction(path, { ui: false, reason })
  if (data.item) applyActionItem(data.item)
  return data
}

// HZ-407: the Execute card's Stop run and Resume, behind the same login as
// Pause. postJson so a 409 rejects and the card can say why. Stop's answer
// carries the paused item, applied at once; the job's own view (command 2
// `stopped`) arrives on the item's stream.
export async function stopJob(id) {
  const data = await postJson(`/items/${id}/job/stop`, {})
  if (data.item) applyActionItem(data.item)
  return data
}

export function resumeJob(id) {
  return postJson(`/items/${id}/job/resume`, {})
}

// HO-842: Re-check and run, after the dispatch re-check refused — the server
// re-checks the host and, on a pass, resumes the same approved plan. A browser
// session and same-origin header only; no PIN. Rejects with Error(<error
// code>), plus `unmet` ([{ kind, name }], names only) for
// prerequisites_unmet; on success the answer's item is applied.
export async function recheckAndRun(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/job/recheck-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-horizon-csrf': '1' },
    body: '{}',
  }).catch(() => null)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    if (Array.isArray(data.unmet)) err.unmet = data.unmet
    throw err
  }
  if (data.item) applyActionItem(data.item)
  return data
}

// HO-843: the owner's patch of one command (0-based `index`) of a Task's run
// plan — the approved plan at Execute, the shown one at Approve the run. The
// item goes back to Run plan. Rejects with Error(<error code>), plus `shapes`
// (secret shape names only) for literal_secret.
export async function patchRunPlan(id, { index, command }) {
  const item = items.find((it) => it.id === id)
  if (!item) throw new Error('not_found')
  const planHash = item.cursor === EXECUTE_STEP_INDEX ? item.approvedPlanHash : item.runPlan?.hash
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/run-plan/patch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: item.currentStepKey ?? stepKeyAt(item.cursor), planHash: planHash ?? '', index, command }),
  }).catch(() => null)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    if (Array.isArray(data.shapes)) err.shapes = data.shapes
    throw err
  }
  if (data.item) applyActionItem(data.item, data.restart)
  return data
}

// HZ-310: drops one edge. postJson (not the fire-and-forget post) so a 404 or
// 409 rejects and the item view keeps the edge shown with the error. The
// server logs the event, broadcasts the snapshot and re-kicks the item.
export function removeDependency(id, dependsOnId) {
  return postJson(`/items/${id}/dependencies/remove`, { dependsOnId })
}

// HZ-365: the rule-block banner's Add dependency, on HZ-346's route. postJson
// so a 404 or 409 rejects and the dialog shows it.
export function addDependency(id, dependsOnId) {
  return postJson(`/items/${id}/dependencies`, { dependsOnId })
}

// Soft delete (HZ-59) — same gate PIN as every move. HZ-354:
// removeDependentLinks also drops every link where this item is the blocker,
// in the same request. HZ-470: awaited, like moveItem. HZ-711: a move, from
// the step the item is at.
export async function abandonItem(id, reason, { removeDependentLinks = false } = {}) {
  const item = items.find((it) => it.id === id)
  if (!item) throw new Error('not_found')
  const data = await gateAction(`/items/${encodeURIComponent(id)}/move`, {
    action: 'abandon',
    from: item.currentStepKey ?? stepKeyAt(item.cursor),
    note: reason || '',
    removeDependentLinks,
  })
  if (data.item) applyActionItem(data.item)
  return data
}

// HZ-730: File it and Dismiss on one ask. Both need the gate PIN, so they go
// through gateAction and reject with the server's error code and `status`.
export async function fileAsk(itemId, askId) {
  return gateAction(`/items/${encodeURIComponent(itemId)}/asks/${askId}/file`, {})
}

export async function dismissAsk(itemId, askId, reason) {
  return gateAction(`/items/${encodeURIComponent(itemId)}/asks/${askId}/dismiss`, { reason })
}

// HZ-802: releases a filed blocking ask that still holds Implement or Execute.
export async function releaseAsk(itemId, askId, reason) {
  return gateAction(`/items/${encodeURIComponent(itemId)}/asks/${askId}/release`, { reason })
}

// HZ-987: link a hand-filed item under a Plan, and unlink a member. Both need
// the gate PIN and reject like gateAction (Error('pin_needed'), 'network', or
// the server's error code with `status`); a has_parent refusal also carries
// the `parentId` it names. The Plan's list and total come back on the board
// feed.
export async function linkPlanMember(planId, itemId) {
  const res = await pinSend(`/items/${encodeURIComponent(planId)}/members`, 'POST', { itemId }).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, parentId: data.parentId ?? null })
  return data
}

export function unlinkPlanMember(planId, itemId) {
  return gateAction(`/items/${encodeURIComponent(planId)}/members/${encodeURIComponent(itemId)}`, undefined, 'DELETE')
}

// HZ-991: file chosen held drafts (seqs) — { ok, filed: [{ draft, key }],
// alreadyFiled: ['#n'] } — and hand an other-project held draft on to its
// project. Both need the gate PIN and reject like gateAction; a refusal
// also carries the `draft` (and `needs`) it names. The Plan's list comes back
// on the board feed.
// HZ-993: `pin`, as approveGate's.
export async function fileHeldDrafts(planId, seqs, { pin = null } = {}) {
  const res = await pinSend(`/items/${encodeURIComponent(planId)}/held/file`, 'POST', { seqs }, { pin }).catch(networkOrPin)
  if (!res) throw new Error('network')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
      status: res.status,
      draft: data.draft ?? null,
      needs: data.needs ?? null,
      serverMessage: data.message ?? null,
    })
  }
  return data
}

export function handOffHeld(planId, seq) {
  return gateAction(`/items/${encodeURIComponent(planId)}/held/${seq}/hand-off`, {})
}

// HZ-987: { parentCriteria } — the item's live parent Plan's current metric
// and guardrails, or null. Rejects with Error(<error code>) on a non-2xx.
export async function getParentCriteria(id) {
  const res = await fetch(`${API_BASE}/items/${encodeURIComponent(id)}/parent-criteria`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status })
  return data
}

// Personas are agent-scoped (HZ-125): one slot per composing agent, so the
// agent travels with the id and the server merges rather than replaces.
export function setPersona(id, agent, persona) {
  return post(`/items/${id}/persona`, { agent, persona })
}

// HZ-357: the "Runs on" choice for one step ('default' | 'claude' | 'muse').
// Rejects with the server's error code (provider_not_eligible, closed, …) so
// the picker can say why; the saved choice comes back on the board stream.
// HZ-370: a project's default "Runs on" for one step; PIN-gated like
// setProjectAutopilot, so a 401 carries its status for the Admin message.
export async function setProjectStepProvider(projectId, stepIndex, provider) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/step-providers/${stepIndex}`, 'PUT', { provider })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-1035: Settings → Runs on's one Save — exactly the changes the summary
// lists, [{ target: 'default' | <step index>, from, to }]. `pin` is the PIN
// the save dialog took (pinFetch's `pin`): sent on this one request, so a
// wrong one comes back as the 401 for the dialog to show. Rejects with the
// server's error, its status and, for one change, its `target`.
export async function setProjectRunsOn(projectId, changes, { pin } = {}) {
  const res = await pinSend(`/projects/${encodeURIComponent(projectId)}/runs-on`, 'PUT', { changes }, { pin })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    if (data.target !== undefined) err.target = data.target
    throw err
  }
  return data
}

export function setStepProvider(id, stepIndex, provider) {
  return putJson(`/items/${id}/steps/${stepIndex}/provider`, { provider })
}

// ---- agent definitions (HZ-9) ----

async function getJson(path) {
  const res = await fetch(`${API_BASE}${path}`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

export function listDefinitions() {
  return getJson('/definitions')
}

// ---- deploy targets (HZ-41, read-only) ----

export function getDeployTargets() {
  return getJson('/admin/deploy-targets')
}

// HZ-327: flaky tests per repo, newest first — read-only.
export function getCheckFlakes() {
  return getJson('/admin/check-flakes')
}

// HZ-946: one repo's test history — each test, and each command's report
// coverage (`commands`). Owner-only: rejects with Error(<error code>) and its
// `status`, so a member's 403/404 can hide the section.
export async function getTestHistory(repo) {
  const res = await fetch(`${API_BASE}/admin/test-history?repo=${encodeURIComponent(repo)}`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// HZ-549: Admin's Productivity report, read-only. The response follows
// domain/productivity.schema.json; cost and token fields are null when not
// captured, never 0.
export function getProductivity({ range = '14d', project = 'all' } = {}) {
  const qs = new URLSearchParams({ range, project })
  return getJson(`/admin/productivity?${qs}`)
}

// HO-848: HO-841's Verify report, read-only and owner only — the first `n`
// (1-500) Tasks closed after `since` (YYYY-MM-DD), across all projects. The
// response follows domain/productivityVerify.schema.json.
export function getVerifyReport({ since, n = 50 }) {
  const qs = new URLSearchParams({ since, n: String(n) })
  return getJson(`/admin/productivity/verify?${qs}`)
}

// HZ-563: Farm health — admins only, read-only. Rejects with the server's
// error code: admin_required (403), farm_health_warming (503) before the
// server's first reading, or HTTP <status>.
export function getFarmHealth() {
  return getJson('/admin/farm-health')
}

// HZ-258: a target's Dry run — five read-only checks. Gate-PIN protected like
// fixRepoWebhook.
// The body is always empty: the server probes only the stored target.
export async function dryRunDeployTarget(key) {
  const res = await pinSend(`/admin/deploy-targets/${encodeURIComponent(key)}/dry-run`, 'POST', {})
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// ---- deploy target overrides (HZ-259) ----
// The stored rows, and PIN-gated create / edit / delete, like setProjectEnabled.
// The PIN is never in the URL, body or storage. Errors carry the
// status, the server's error code and checkRunnable's reason, nothing else.

export function getDeployTargetConfig() {
  return getJson('/admin/deploy-targets/config')
}

async function deployTargetWrite(method, path, body) {
  const res = await pinSend(`/admin/deploy-targets${path}`, method, body)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    err.code = data.error ?? data.code
    err.reason = data.reason
    throw err
  }
  return data
}

export function createDeployTarget(target) {
  return deployTargetWrite('POST', '', target)
}

export function updateDeployTarget(key, fields) {
  return deployTargetWrite('PUT', `/${encodeURIComponent(key)}`, fields)
}

export function deleteDeployTarget(key) {
  return deployTargetWrite('DELETE', `/${encodeURIComponent(key)}`, undefined)
}

export function getDefinition(kind, name) {
  return getJson(`/definitions/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`)
}

export function effectivePrompt(params) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v))
  return getJson(`/definitions/effective?${qs}`)
}

// The one wording for a credential_pattern refusal, so a definitions save, a
// rules save and a project definitions save (HZ-542) all say the same thing.
export function credentialMessage(matches) {
  return `Looks like a credential — move it to an $ENV_VAR reference (${matches.join(', ')})`
}

// Saving is a gate action (same gate PIN as approvals) — every save becomes
// a git commit server-side, attributed to the logged-in session's own name;
// errors carry the lint/size rejection detail.
export async function saveDefinition(kind, name, content) {
  const res = await gatePost(
    `/definitions/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`,
    { content },
    'PUT',
  )
  if (!res) throw new Error('Could not reach the server')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    if (data.error === 'credential_pattern') throw new Error(credentialMessage(data.matches))
    if (data.error === 'rules_too_large') throw new Error(`Too large — the per-file cap is ${data.limit} bytes`)
    if (data.error === 'git_dirty') throw new Error('The server checkout has unrelated staged changes — resolve them first')
    if (data.error === 'push_failed') throw new Error(`Committed locally but the push failed — the edit is not on origin yet (${data.commit})`)
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  return data
}

// HZ-542: a project's personas.json or steps.json, saved as one git commit
// under farm/projects/<slug>/. Same gate PIN handling and the same refusal
// wording as saveDefinition; an anchor or tool refusal carries the server's
// own message, which names it.
export async function saveProjectDefinition(slug, file, content) {
  const res = await gatePost(
    `/projects/${encodeURIComponent(slug)}/definitions/${encodeURIComponent(file)}`,
    { content },
    'PUT',
  )
  if (!res) throw new Error('Could not reach the server')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    if (data.error === 'credential_pattern') throw new Error(credentialMessage(data.matches))
    if (data.error === 'definitions_too_large') throw new Error(`Too large — the per-file cap is ${data.limit} bytes`)
    if (data.error === 'invalid_definitions') throw new Error(`Not a valid ${file}: ${data.detail}`)
    if (data.error === 'git_dirty') throw new Error('The server checkout has unrelated staged changes — resolve them first')
    if (data.error === 'push_failed') throw new Error(`Committed locally but the push failed — the edit is not on origin yet (${data.commit})`)
    throw new Error(data.message || data.error || `HTTP ${res.status}`)
  }
  return data
}

// ---- project and repo rules (HZ-246: DB versions over the .md defaults) ----

export function listRuleTargets() {
  return getJson('/rules/targets')
}

export function listRuleVersions(scope, key) {
  return getJson(`/rules/${encodeURIComponent(scope)}/${encodeURIComponent(key)}/versions`)
}

// Same PIN handling as setProjectEnabled.
async function rulesPost(path, body) {
  const res = await pinSend(`${path}`, 'POST', body ?? {})
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    let message = data.error || `HTTP ${res.status}`
    if (data.error === 'credential_pattern') message = credentialMessage(data.matches)
    if (data.error === 'rules_too_large') message = `Too large — the cap is ${data.limit} bytes`
    if (data.error === 'rules_secret_not_configured') message = 'Rules saving is not configured on the Horizon server'
    if (data.error === 'unverified_version') message = 'That version failed its integrity check and cannot be restored'
    const err = new Error(message)
    err.status = res.status
    throw err
  }
  return data
}

export function saveRule(scope, key, content) {
  return rulesPost(`/rules/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`, { content })
}

export function restoreRule(scope, key, version) {
  return rulesPost(`/rules/${encodeURIComponent(scope)}/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}/restore`, {})
}
