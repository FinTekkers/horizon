// HZ-1021 metric 5: domain/fixtures/features-cases.json drives domain/js/features.js
// here and domain/py/features.py in farm/tests/test_features_fixtures.py, so
// the two readers give identical feature -> {state, reason} maps for every env
// set and detection the fixture lists. Also: the real manifest satisfies its
// schema, and the load-time rules reject what the schema cannot.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { validate } from '../../domain/validate.mjs'
import { DETECT_TIMEOUT_MS, FEATURES, assertFeaturesShape, evaluate, reasonSlow } from '../../domain/js/features.js'
import { REPO_ROOT } from './helpers/repoFiles.mjs'

const read = (rel) => JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'))
const schema = read('domain/features.schema.json')
const manifest = read('domain/features.json')
const { cases } = read('domain/fixtures/features-cases.json')

test('the real domain/features.json satisfies its schema and its load-time rules', () => {
  assert.deepEqual(validate(schema, manifest), [])
  assert.doesNotThrow(() => assertFeaturesShape(manifest))
  assert.ok(FEATURES.length > 0)
})

test('the schema rejects a third home and an unknown off-state', () => {
  const bad = structuredClone(manifest)
  bad.homes.other = '/etc/horizon/other.env'
  bad.features[0].offState = 'silent'
  const errors = validate(schema, bad)
  assert.ok(errors.some((e) => e.includes('unknown property "other"')), errors.join('\n'))
  assert.ok(errors.some((e) => e.includes('"silent"')), errors.join('\n'))
})

test('the load-time rules reject a lowercase switch, a home outside its process and a duplicate switch', () => {
  const withFeature = (over) => ({ ...manifest, features: [{ ...manifest.features[0], ...over }] })
  assert.throws(() => assertFeaturesShape(withFeature({ switch: 'farm_design' })), /switch must match/)
  assert.throws(() => assertFeaturesShape(withFeature({ home: manifest.homes.server })), /process's home/)
  const twice = { ...manifest, features: [manifest.features[0], { ...manifest.features[0], id: 'other' }] }
  assert.throws(() => assertFeaturesShape(twice), /duplicate switch/)
})

test('the slow reason comes from the manifest timeout', () => {
  assert.equal(reasonSlow(), `detect() took longer than ${DETECT_TIMEOUT_MS / 1000} s`)
})

for (const c of cases) {
  test(`fixture: ${c.case}`, () => {
    assert.deepEqual(evaluate(c.features, c.env, c.detections, c.timeoutMs ?? DETECT_TIMEOUT_MS), c.expect)
  })
}

test('the fixture covers every reader branch', () => {
  const reasons = new Set(cases.flatMap((c) => Object.values(c.expect).map((s) => s.reason)))
  for (const want of ['detection has not finished', 'detected on this box', 'not available on this box', 'detect() raised an error']) {
    assert.ok(reasons.has(want), `no case reads "${want}"`)
  }
  assert.ok(cases.some((c) => c.timeoutMs === undefined && Object.values(c.detections).some((d) => d.failed === 'slow')))
})
