// HZ-1023: HORIZON_DEFAULT_PROVIDER, in the JS binding and at server boot.
//   - metrics 1, 3 and 4: domain/fixtures/default-provider-cases.json runs
//     against domain/js/providers.js's resolveDefaultProvider, the same table
//     farm/tests/test_default_provider.py runs against the Python twin and
//     farm/config.py;
//   - metric 2: providers.json's default is still claude, and unset resolves it;
//   - metric 4 and guardrail 4: an unknown value logs one boot line that names
//     the variable and never its value.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import {
  DEFAULT_PROVIDER,
  DEFAULT_PROVIDER_ENV,
  defaultProviderMismatchNote,
  defaultProviderNote,
  resolveDefaultProvider,
} from '../../domain/js/providers.js'

const CASES = JSON.parse(readFileSync(new URL('../../domain/fixtures/default-provider-cases.json', import.meta.url), 'utf8'))
const PROVIDERS_JSON = JSON.parse(readFileSync(new URL('../../domain/providers.json', import.meta.url), 'utf8'))

for (const c of CASES.cases) {
  test(`the shared table: ${c.name}`, () => {
    assert.deepEqual(resolveDefaultProvider(c.env, c.featureStates), c.expect)
  })
}

test('metric 2: the catalogue default is still claude, and an empty env resolves it', () => {
  assert.equal(PROVIDERS_JSON.default, 'claude')
  assert.equal(DEFAULT_PROVIDER, 'claude')
  assert.deepEqual(resolveDefaultProvider({}), { provider: 'claude', reason: 'env_unset', requested: null })
})

test('an inherited key is not the variable', () => {
  const env = Object.create({ [DEFAULT_PROVIDER_ENV]: 'muse' })
  assert.equal(resolveDefaultProvider(env).reason, 'env_unset')
  assert.equal(resolveDefaultProvider({ [DEFAULT_PROVIDER_ENV]: 'muse' }, Object.create({ muse: 'off' })).reason, 'applied')
})

test('metric 3 and 4: the notes name the variable and catalogue labels, never the value', () => {
  const off = resolveDefaultProvider({ [DEFAULT_PROVIDER_ENV]: 'muse' }, { muse: 'off' })
  const offNote = defaultProviderNote(off, 'Farmd')
  assert.match(offNote, /HORIZON_DEFAULT_PROVIDER/)
  assert.match(offNote, /Muse is off/)
  assert.match(offNote, /Steps run on Claude/)
  const unknown = resolveDefaultProvider({ [DEFAULT_PROVIDER_ENV]: CASES.sentinel })
  const unknownNote = defaultProviderNote(unknown, 'Server')
  assert.match(unknownNote, /HORIZON_DEFAULT_PROVIDER is not a known provider/)
  assert.ok(!unknownNote.includes(CASES.sentinel))
  assert.equal(defaultProviderNote(resolveDefaultProvider({}), 'Farmd'), null)
  assert.equal(defaultProviderNote(resolveDefaultProvider({ [DEFAULT_PROVIDER_ENV]: 'muse' }, { muse: 'on' }), 'Farmd'), null)
})

test('metric 5: differing resolved providers give a mismatch note; agreeing ones give none', () => {
  const muse = { provider: 'muse', reason: 'applied', requested: 'muse' }
  const claude = { provider: 'claude', reason: 'env_unset', requested: null }
  assert.equal(defaultProviderMismatchNote(muse, claude), 'Farmd and the server resolve different HORIZON_DEFAULT_PROVIDER defaults: farmd Muse, server Claude.')
  assert.equal(defaultProviderMismatchNote(muse, { ...muse }), null)
  assert.equal(defaultProviderMismatchNote(null, claude), null)
})

// Imports config.js twice in a fresh process, as a booting server's modules do.
function boot(value) {
  const env = { ...process.env, [DEFAULT_PROVIDER_ENV]: value }
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config.js'); await import('./src/config.js')"], {
    cwd: new URL('..', import.meta.url),
    env,
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  return `${run.stdout}${run.stderr}`
}

test('metric 4: an unknown value logs one boot line naming the variable, never its value', () => {
  const out = boot(CASES.sentinel)
  const lines = out.split('\n').filter((l) => l.startsWith('[config]'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /HORIZON_DEFAULT_PROVIDER is not a known provider/)
  assert.ok(!out.includes(CASES.sentinel))
  assert.ok(!boot('muse').includes('[config]'))
})
