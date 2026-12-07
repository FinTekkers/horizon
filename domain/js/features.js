// HZ-1021: the one JS view of "which optional features does this box have,
// and why is each on or off" — imported by relative path from server/src (and
// ui/src, for the detect timeout it shows). domain/py/features.py is its
// Python twin; domain/fixtures/features-cases.json drives both, so a rule or a
// reason string cannot drift between farmd and the server.
//
// Same pattern as domain/js/priorities.js: hand-written source that reads its
// DATA from domain/features.json with a STATIC import attribute. Full schema
// validation stays in domain/validate.mjs (server/test/domain-features-cases
// .test.mjs runs it); the rules a Draft-07 subset cannot express live in
// assertFeaturesShape below, so a broken manifest fails at import.
//
// Nothing here reads process.env. evaluate() takes the env as an argument and
// only asks whether a switch is set: a switch's VALUE never enters a state, a
// reason or a row. toRows() joins manifest fields only.

import data from '../features.json' with { type: 'json' }

const SWITCH_SHAPE = /^[A-Z][A-Z0-9_]*$/
const PROCESSES = ['farmd', 'server']

export function assertFeaturesShape(doc, source = 'domain/features.json') {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.features)) {
    throw new Error(`${source} must be a JSON object with a features array`)
  }
  const homes = doc.homes || {}
  const ids = new Set()
  const switches = new Set()
  for (const [i, f] of doc.features.entries()) {
    if (typeof f?.switch !== 'string' || !SWITCH_SHAPE.test(f.switch)) {
      throw new Error(`${source}: features[${i}].switch must match ${SWITCH_SHAPE}`)
    }
    if (!PROCESSES.includes(f.process) || f.home !== homes[f.process]) {
      throw new Error(`${source}: features[${i}].home must be its process's home`)
    }
    if (ids.has(f.id)) throw new Error(`${source}: duplicate feature id ${JSON.stringify(f.id)}`)
    if (switches.has(f.switch)) throw new Error(`${source}: duplicate switch ${JSON.stringify(f.switch)}`)
    ids.add(f.id)
    switches.add(f.switch)
  }
  return doc
}

const source = assertFeaturesShape(data)

export const FEATURES = Object.freeze(source.features.map((f) => Object.freeze({ ...f })))
export const DETECT_TIMEOUT_MS = source.detectTimeoutMs
export const FEATURE_HOMES = Object.freeze({ ...source.homes })

// A detection's failure kinds, as both runners report them.
export const FAILED_RAISED = 'raised'
export const FAILED_SLOW = 'slow'

export const STATE_ON = 'on'
export const STATE_OFF = 'off'

export const REASON_MAX_CHARS = 200
export const REASON_PENDING = 'detection has not finished'
export const REASON_DETECTED = 'detected on this box'
export const REASON_UNAVAILABLE = 'not available on this box'
export const REASON_RAISED = 'detect() raised an error'

// "2" for 2000 ms, "1.5" for 1500: the same text Python's f"{s:g}" gives.
export const reasonSwitchUnset = (feature) => `\`${feature.switch}\` is not set`
export const reasonSlow = (timeoutMs = DETECT_TIMEOUT_MS) => `detect() took longer than ${timeoutMs / 1000} s`

export function entriesFor(process, features = FEATURES) {
  return features.filter((f) => f.process === process)
}

const capped = (text, fallback) => (typeof text === 'string' && text.trim() ? text.trim() : fallback).slice(0, REASON_MAX_CHARS)

function stateOf(feature, env, detection, timeoutMs) {
  const value = env && Object.hasOwn(env, feature.switch) ? env[feature.switch] : ''
  if (feature.requiresSwitch && !(typeof value === 'string' && value.trim())) {
    return { state: STATE_OFF, reason: capped(reasonSwitchUnset(feature)) }
  }
  if (!detection || typeof detection !== 'object') return { state: STATE_OFF, reason: REASON_PENDING }
  if (detection.failed === FAILED_RAISED) return { state: STATE_OFF, reason: REASON_RAISED }
  if (detection.failed === FAILED_SLOW) return { state: STATE_OFF, reason: capped(reasonSlow(timeoutMs)) }
  if (detection.ok === true) return { state: STATE_ON, reason: capped(detection.reason, REASON_DETECTED) }
  return { state: STATE_OFF, reason: capped(detection.reason, REASON_UNAVAILABLE) }
}

// { [id]: {state, reason} } for each of `features`. `detections` is keyed by
// id: {ok, reason} from a detect, {failed: 'raised' | 'slow'} from the runner,
// or missing while detection is still running. A detection for an id not in
// `features` is ignored.
export function evaluate(features, env, detections, timeoutMs = DETECT_TIMEOUT_MS) {
  const out = {}
  for (const f of features) {
    const detection = detections && Object.hasOwn(detections, f.id) ? detections[f.id] : null
    out[f.id] = stateOf(f, env, detection, timeoutMs)
  }
  return out
}

// One Farm health row per feature: its state and reason, and the manifest's
// own switch name, home and off-state. A feature with no state reads pending.
export function toRows(features, states) {
  return features.map((f) => {
    const s = states && Object.hasOwn(states, f.id) ? states[f.id] : null
    const state = s?.state === STATE_ON ? STATE_ON : STATE_OFF
    return {
      id: f.id,
      name: f.name,
      process: f.process,
      state,
      reason: capped(s?.reason, REASON_PENDING),
      switch: f.switch,
      home: f.home,
      offState: f.offState,
      whenOff: f.whenOff,
    }
  })
}
