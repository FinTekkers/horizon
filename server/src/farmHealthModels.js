// HZ-1046: Farm health's Agent models section — which providers and models
// this box can run, and the two fallback orders. Advisory only: nothing here
// feeds deriveHealth or routing. The dispatch chain is built with the same
// chainHead()/effectiveChain() stepChain() uses (never stepChain() itself,
// which logs and throws); the model-unavailable order is farmd's own walk,
// from its GET /farm/providers.
//
// Only names domain/providers.json declares pass, and a reason is one of the
// fixed sentences below or nothing: no env value, path or CLI text from
// farmd can reach the browser. pubModels is the named-key copy toPublic uses.

import { PROVIDERS, declares, providerNames } from '../../domain/js/providers.js'
import { PROVIDER_OFF, PROVIDER_ON, REASON_LISTED_OFF, chainSkipEnabled, providerState } from '../../domain/js/providerRegistry.js'
import { IMPLEMENT_STEP_INDEX, STEPS } from '../../domain/js/lifecycle.js'
import { chainHead, effectiveChain, entryKey, entryLabel } from './usageLimits.js'

// farm/providers/muse.py MUSE_OFF_REASON, verbatim (pinned by
// farm/tests/test_farmd_providers.py).
export const MUSE_OFF_REASON = 'Muse is off: FARM_MUSE_BIN does not resolve to a runnable binary'
// The reasons farmd may give for a provider that is off. Any other reads this.
export const FARM_REASON_OTHER = 'off on farmd'
export const KNOWN_FARM_REASONS = Object.freeze([REASON_LISTED_OFF, MUSE_OFF_REASON])
const REASONS = new Set([...KNOWN_FARM_REASONS, FARM_REASON_OTHER])

// A dispatch chain rung: skipped by the server's chain skip, waiting out a
// usage limit, off on farmd though the server would still send it, or ready.
export const CHAIN_STATES = Object.freeze(['ready', 'skipped', 'limited', 'farm-off'])
const RUNG_STATES = new Set(CHAIN_STATES)
const FALLBACK_STATES = new Set(['ready', 'farm-off'])
const PROVIDER_STATES = new Set([PROVIDER_ON, PROVIDER_OFF])

export const MAX_PROVIDERS = 10
export const MAX_MODELS = 30
export const MAX_CHAIN = 20
export const MAX_FALLBACK = 30
const MAX_STR = 100

const str = (v, max = MAX_STR) => (typeof v === 'string' ? v.slice(0, max) : null)
const list = (v) => (Array.isArray(v) ? v : [])
const pick = (set, v) => (typeof v === 'string' && set.has(v) ? v : null)
// An ISO time, or null: the only time shape that reaches the browser.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const iso = (v) => (typeof v === 'string' && ISO_RE.test(v) ? v.slice(0, 40) : null)
const isoOf = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)
const mapOf = (m) => (m instanceof Map ? m : new Map())

// farmd's /farm/providers body, or null when farmd is down, too old to have
// the route, or answered an error.
function farmBody(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) && raw.error == null && Array.isArray(raw.providers) ? raw : null
}

const reasonOf = (state, reason) => (state === PROVIDER_OFF ? (KNOWN_FARM_REASONS.includes(reason) ? reason : FARM_REASON_OTHER) : null)

// Each declared provider farmd reported, as { state, reason }; the first row wins.
function farmStatesOf(body) {
  const names = providerNames()
  const states = new Map()
  for (const row of list(body?.providers)) {
    if (!row || !names.includes(row.name) || states.has(row.name) || !PROVIDER_STATES.has(row.state)) continue
    states.set(row.name, { state: row.state, reason: reasonOf(row.state, row.reason) })
  }
  return states
}

// The model a plain implement step runs on this provider, or null.
function defaultModelOf(name, step) {
  try {
    return chainHead(name, step).model ?? null
  } catch {
    return null
  }
}

// farmd's "<provider>:<model>" list, declared entries only.
function fallbackOf(body, farmStates) {
  const out = []
  for (const value of list(body?.modelFallback)) {
    if (typeof value !== 'string') continue
    const at = value.indexOf(':')
    const provider = value.slice(0, at)
    const model = value.slice(at + 1)
    if (at === -1 || !declares(provider, model)) continue
    out.push({ provider, model, label: str(entryLabel(value)), state: farmStates.get(provider)?.state === PROVIDER_OFF ? 'farm-off' : 'ready' })
    if (out.length >= MAX_FALLBACK) break
  }
  return out
}

// The snapshot's `models`. `limits` maps a model id to its reset in epoch ms
// (store.activeModelLimits, keyed by model id alone, as pickModel reads it);
// `lastRun` maps "<provider>:<model>" to an ISO time (store.lastRunByModel).
// Either may be null (a failed read).
export function modelsOf(farmRaw, { limits = null, lastRun = null, env = process.env, step = STEPS[IMPLEMENT_STEP_INDEX], nowMs = Date.now() } = {}) {
  const body = farmBody(farmRaw)
  const farmStates = farmStatesOf(body)
  const limitMap = mapOf(limits)
  const lastMap = mapOf(lastRun)
  const limitedUntil = (model) => {
    const at = limitMap.get(model)
    return Number.isFinite(at) && at > nowMs ? at : null
  }
  const providers = PROVIDERS.slice(0, MAX_PROVIDERS).map((p) => {
    const server = providerState(p.name, env)
    const def = defaultModelOf(p.name, step)
    return {
      name: p.name,
      label: str(p.label),
      farm: farmStates.get(p.name) ?? { state: null, reason: null },
      server: { state: server.state, reason: server.state === PROVIDER_OFF ? server.reason : null },
      models: p.models.slice(0, MAX_MODELS).map((m) => ({
        id: m.id,
        label: str(m.label),
        selectable: m.selectable === true,
        default: m.id === def,
        limitedUntil: isoOf(limitedUntil(m.id)),
        lastRanAt: iso(lastMap.get(`${p.name}:${m.id}`)),
      })),
    }
  })

  let chain = []
  try {
    chain = effectiveChain(chainHead(undefined, step), step)
  } catch {
    // A chain that can't be built shows no rungs; the rest still fills.
  }
  const skipOn = chainSkipEnabled(env)
  const dispatchChain = chain.slice(0, MAX_CHAIN).map((entry) => {
    const server = providerState(entry.provider, env)
    const until = limitedUntil(entry.model)
    const farm = farmStates.get(entry.provider)
    let state = 'ready'
    let reason = null
    if (skipOn && server.state === PROVIDER_OFF) [state, reason] = ['skipped', server.reason]
    else if (until != null) state = 'limited'
    else if (farm?.state === PROVIDER_OFF) [state, reason] = ['farm-off', farm.reason]
    return { provider: entry.provider, model: entry.model, label: str(entryLabel(entryKey(entry))), state, reason, until: state === 'limited' ? isoOf(until) : null, usedNow: false }
  })
  // The rung a dispatch would use now: the first ready one, as pickModel picks.
  const used = dispatchChain.find((r) => r.state === 'ready')
  if (used) used.usedNow = true

  return {
    status: body ? 'ok' : 'unknown',
    chainSkip: { server: skipOn, farm: body && typeof body.chainSkip === 'boolean' ? body.chainSkip : null },
    providers,
    dispatchChain,
    modelFallback: body ? fallbackOf(body, farmStates) : [],
  }
}

const pubState = (s) => {
  const state = pick(PROVIDER_STATES, s?.state)
  return { state, reason: state === PROVIDER_OFF ? pick(REASONS, s?.reason) : null }
}

// The snapshot's `models` for the browser: named keys only, declared names
// only, each list capped. A copy, not a second modelsOf(): that would read
// the env and the store again, so the page could differ from the snapshot.
export function pubModels(m) {
  const names = providerNames()
  const entry = (e) => declares(e?.provider, e?.model)
  return {
    status: m?.status === 'ok' ? 'ok' : 'unknown',
    chainSkip: { server: m?.chainSkip?.server === true, farm: typeof m?.chainSkip?.farm === 'boolean' ? m.chainSkip.farm : null },
    providers: list(m?.providers)
      .filter((p) => p && names.includes(p.name))
      .slice(0, MAX_PROVIDERS)
      .map((p) => ({
        name: p.name,
        label: str(p.label),
        farm: pubState(p.farm),
        server: pubState(p.server),
        models: list(p.models)
          .filter((x) => declares(p.name, x?.id))
          .slice(0, MAX_MODELS)
          .map((x) => ({
            id: x.id,
            label: str(x.label),
            selectable: x.selectable === true,
            default: x.default === true,
            limitedUntil: iso(x.limitedUntil),
            lastRanAt: iso(x.lastRanAt),
          })),
      })),
    dispatchChain: list(m?.dispatchChain)
      .filter(entry)
      .slice(0, MAX_CHAIN)
      .map((e) => ({
        provider: e.provider,
        model: e.model,
        label: str(e.label),
        state: pick(RUNG_STATES, e.state),
        reason: pick(REASONS, e.reason),
        until: iso(e.until),
        usedNow: e.usedNow === true,
      })),
    modelFallback: list(m?.modelFallback)
      .filter(entry)
      .slice(0, MAX_FALLBACK)
      .map((e) => ({ provider: e.provider, model: e.model, label: str(e.label), state: pick(FALLBACK_STATES, e.state) })),
  }
}
