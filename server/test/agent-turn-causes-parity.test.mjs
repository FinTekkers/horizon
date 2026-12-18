// HZ-1057: the five Agent-turn cause codes live in three layers, and this
// test keeps them in step:
//   farm/project_agent_inbox.py CAUSES      what a failed turn may store;
//   server/src/farmHealth.js AGENT_TURN_CAUSES  what Farm health copies;
//   ui/src/domain/agentTurnCauses.js CAUSE_MESSAGES  what the Agent screen shows.
// A code added to the farm alone would be dropped from the health counts with
// no error, and would show the Agent screen's fallback text.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CAUSE_MESSAGES } from '../../ui/src/domain/agentTurnCauses.js'
import { REPO_ROOT } from './helpers/repoFiles.mjs'
import { resolveFarmPython } from './helpers/farmd.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-agent-turn-causes-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL']) delete process.env[key]
const { AGENT_TURN_CAUSES } = await import('../src/farmHealth.js')

function pythonCauses() {
  const out = execFileSync(
    resolveFarmPython(REPO_ROOT),
    ['-c', 'import json; from farm.project_agent_inbox import CAUSES, CAUSE_TEXT; print(json.dumps({"causes": list(CAUSES), "text": sorted(CAUSE_TEXT)}))'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, FARM_HOME: mkdtempSync(join(tmpdir(), 'horizon-agent-turn-causes-farm-')) } },
  )
  return JSON.parse(out)
}

test('the farm, Farm health and the Agent screen hold the same five cause codes', () => {
  const py = pythonCauses()
  assert.equal(py.causes.length, 5)
  assert.deepEqual(py.text, [...py.causes].sort(), 'every farm code has its stored text')
  assert.deepEqual([...AGENT_TURN_CAUSES].sort(), [...py.causes].sort(), 'farmHealth.js AGENT_TURN_CAUSES')
  assert.deepEqual(Object.keys(CAUSE_MESSAGES).sort(), [...py.causes].sort(), 'agentTurnCauses.js CAUSE_MESSAGES')
})
