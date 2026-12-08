// HZ-1024: the server (domain/js/providerRegistry.js) and the farm
// (domain/py/provider_registry.py) read the same two env variables. If they
// parsed one value differently, a step would skip a provider in one process
// and not the other. This feeds one table to both — the Python side through a
// real python3 importing the committed module — and diffs the answers.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { chainSkipEnabled, providerState } from '../../domain/js/providerRegistry.js'
import { REPO_ROOT } from './helpers/repoFiles.mjs'

const OFF_LISTS = [undefined, '', 'muse', ' Muse , ', 'MUSE', 'claude,muse', 'muse,', ',,', 'nonesuch', 'claude, nonesuch']
const NAMES = ['muse', 'claude', 'Muse', ' muse ', 'nonesuch', '']
const FLAGS = [undefined, '', '1', '0', ' ', 'yes']

const envOf = (name, value) => (value === undefined ? {} : { [name]: value })

function spawnedPython(script, input) {
  const code = `import json, sys; from domain.py import provider_registry as r; cases = json.load(sys.stdin); ${script}`
  return JSON.parse(execFileSync('python3', ['-c', code], { cwd: REPO_ROOT, encoding: 'utf8', input: JSON.stringify(input) }))
}

test('providerState and provider_state agree on every off-list and name', () => {
  const cases = OFF_LISTS.flatMap((list) => NAMES.map((name) => ({ env: envOf('HORIZON_PROVIDERS_OFF', list), name })))
  const js = cases.map((c) => providerState(c.name, c.env))
  const py = spawnedPython('print(json.dumps([r.provider_state(c["name"], c["env"]) for c in cases]))', cases)
  assert.deepEqual(py, js)

  // Pinned, so both cannot drift together.
  assert.deepEqual(providerState('muse', { HORIZON_PROVIDERS_OFF: ' Muse , ' }), { state: 'off', reason: 'listed in HORIZON_PROVIDERS_OFF' })
  assert.deepEqual(providerState('muse', { HORIZON_PROVIDERS_OFF: 'muse,' }).state, 'off')
  assert.deepEqual(providerState('claude', { HORIZON_PROVIDERS_OFF: 'muse' }), { state: 'on', reason: null })
  assert.deepEqual(providerState('nonesuch', {}), { state: 'on', reason: null })
  assert.deepEqual(providerState('muse', { HORIZON_PROVIDERS_OFF: '' }).state, 'on')
})

test('chainSkipEnabled and chain_skip_enabled agree — any non-empty value, "0" included, turns the skip on', () => {
  const cases = FLAGS.map((value) => ({ env: envOf('HORIZON_CHAIN_SKIP_UNAVAILABLE', value) }))
  const js = cases.map((c) => chainSkipEnabled(c.env))
  const py = spawnedPython('print(json.dumps([r.chain_skip_enabled(c["env"]) for c in cases]))', cases)
  assert.deepEqual(py, js)
  assert.deepEqual(js, [false, false, true, true, false, true])
})
