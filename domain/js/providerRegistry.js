// HZ-1024: which agent providers this box can run — the one JS view, read by
// server/src/orchestrator.js's stepChain(). domain/py/provider_registry.py is
// its Python twin (farm/agent_runner.py's model-unavailable fallback);
// server/test/provider-registry-parity.test.mjs feeds both the same table, so
// one env gives one answer in both processes.
//
// v1 source: HORIZON_PROVIDERS_OFF, a comma list of provider names (`muse`).
// A provider not listed is on. Later sources (HZ-1021's farm detection) join
// inside providerState(): a provider is off if ANY source says so, and the
// callers stay unchanged.
//
// Pure: both functions read only the `env` they are handed, at call time.
// The reason names the env variable only — never its value or a path.

export const PROVIDERS_OFF_ENV = 'HORIZON_PROVIDERS_OFF'
export const CHAIN_SKIP_ENV = 'HORIZON_CHAIN_SKIP_UNAVAILABLE'

export const PROVIDER_ON = 'on'
export const PROVIDER_OFF = 'off'
export const REASON_LISTED_OFF = `listed in ${PROVIDERS_OFF_ENV}`

const envValue = (env, name) => (env && Object.hasOwn(env, name) && typeof env[name] === 'string' ? env[name] : '')

// Any non-empty value — "0" included — turns the skip on.
export function chainSkipEnabled(env = process.env) {
  return envValue(env, CHAIN_SKIP_ENV).trim() !== ''
}

function offNames(env) {
  return envValue(env, PROVIDERS_OFF_ENV)
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
}

// { state: 'on' | 'off', reason } for one provider name. An unknown name, or
// an unset or empty list, reads on.
export function providerState(name, env = process.env) {
  const key = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (key && offNames(env).includes(key)) return { state: PROVIDER_OFF, reason: REASON_LISTED_OFF }
  return { state: PROVIDER_ON, reason: null }
}
