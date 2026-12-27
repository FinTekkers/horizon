// HZ-1074 metric 1, on a real fixture repo: the real premerge.runMainCheck
// spawns the real `python -m farm.main_check` against a real git hub in a
// temp FARM_HOME. A commit with a failing test records `main red at <sha>`
// naming that test; a later passing commit clears it. Nothing is stubbed but
// the repo list (one connected repo, no GitHub).

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'horizon-main-check-live-'))
const farmHome = join(tmp, 'farm-home')
mkdirSync(join(farmHome, 'workspaces'), { recursive: true })
process.env.HORIZON_DB = join(tmp, 'test.db')
process.env.FARM_HOME = farmHome
process.env.MAIN_CHECK_TIMEOUT_MS = '300000'
delete process.env.FARM_URL
delete process.env.MAIN_CHECK_ENABLED
delete process.env.PREMERGE_PYTHON

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const mainHealth = await import('../src/mainHealth.js')
const { mainRedOf, mainStateOf } = await import('../src/mainChecks.js')
after(() => rmSync(tmp, { recursive: true, force: true }))

const REPO = 'acme/main-live'
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

// A bare origin stands in for GitHub; the hub is its clone where
// farm/workspaces.py hub_path() looks (FARM_HOME/workspaces/<owner>__<repo>).
const seed = join(tmp, 'seed')
const origin = join(tmp, 'origin.git')
mkdirSync(seed)
git(seed, 'init', '-q', '-b', 'main')
git(seed, 'config', 'user.email', 'test@example.com')
git(seed, 'config', 'user.name', 'Test')
writeFileSync(join(seed, 'README.md'), '# main-live\n')
git(seed, 'add', '-A')
git(seed, 'commit', '-q', '-m', 'initial')
execFileSync('git', ['clone', '-q', '--bare', seed, origin])
execFileSync('git', ['clone', '-q', origin, join(farmHome, 'workspaces', REPO.replace('/', '__'))])

function pushMain(text) {
  mkdirSync(join(seed, 'tests'), { recursive: true })
  writeFileSync(join(seed, 'tests', 'test_board.py'), text)
  git(seed, 'add', '-A')
  git(seed, 'commit', '-q', '-m', 'main moves on')
  git(seed, 'push', '-q', origin, 'main')
  return git(seed, 'rev-parse', 'HEAD')
}

const { id: projectId } = store.createProject('Main live')
assert.ok(store.addRepoToProject(projectId, REPO).ok)
// Pin the repo's check commands, so the fixture needs no detection. pytest
// from the interpreter premerge.js runs the farm with (farm/.venv, else python3).
const venv = join(import.meta.dirname, '../../farm/.venv/bin/python')
const python = existsSync(venv) ? venv : 'python3'
assert.ok(store.setRepoCheckCommands(projectId, REPO, { test: `${python} -m pytest -q --junitxml=$HORIZON_TEST_REPORT_DIR/pytest.xml` }).ok)
mainHealth.startMainHealth({ info: () => {}, warn: () => {}, error: () => {} }, { repos: () => [{ repo: REPO }] })

test('a failing test on main is red and named; a later passing commit clears it', { timeout: 280_000 }, async () => {
  const red = pushMain('def test_board_hides_stale_items():\n    assert 1 == 2\n')
  mainHealth.noteMainHead(REPO, red)
  await mainHealth.whenIdleForTest()
  const state = mainStateOf(REPO)
  assert.equal(state.state, 'red', JSON.stringify(state))
  const holding = mainRedOf(REPO)
  assert.equal(holding.sha, red)
  assert.ok(holding.failingTests.some((t) => t.includes('test_board_hides_stale_items')), JSON.stringify(holding))
  assert.match(holding.failingCheck, /pytest/)
  const { detail } = db.prepare('SELECT detail FROM main_check WHERE repo = ? AND sha = ?').get(REPO, red)
  assert.match(detail, /1 failed/)
  assert.equal(state.detail, null, 'the output stays in the row, off the Farm health page')

  const green = pushMain('def test_board_hides_stale_items():\n    assert True\n')
  mainHealth.noteMainHead(REPO, green)
  await mainHealth.whenIdleForTest()
  assert.equal(mainRedOf(REPO), null)
  assert.equal(mainStateOf(REPO).state, 'green')
  assert.equal(mainStateOf(REPO).sha, green)
})
