// HZ-992: farm/roles/concierge.md is the project agent's role. It stays within
// the 8192-byte role-file cap, and it carries the "Project agent" rules: one
// project only, propose_change_set as the one write, never an apply.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './helpers/repoFiles.mjs'

const ROLE_FILE_CAP_BYTES = 8192
const role = readFileSync(path.join(REPO_ROOT, 'farm/roles/concierge.md'), 'utf8')

test('concierge.md is within the 8192-byte role-file cap', () => {
  const bytes = Buffer.byteLength(role)
  assert.ok(bytes <= ROLE_FILE_CAP_BYTES, `concierge.md is ${bytes} bytes`)
})

test('concierge.md has the Project agent section and names propose_change_set as a proposal only', () => {
  const section = role.slice(role.indexOf('Project agent:'))
  assert.ok(role.includes('Project agent:'), 'no "Project agent:" section')
  assert.match(section, /Never read, file or propose into another project/)
  assert.match(section, /Your only write is propose_change_set/)
  assert.match(section, /PIN/)
  assert.match(role, /"type": "propose_change_set"/)
})
