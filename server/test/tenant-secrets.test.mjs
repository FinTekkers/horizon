// HZ-1126: a tenant project's member stores named secrets for their
// project's runs on GET / PUT / DELETE /api/tenant/projects/:id/secrets.
// Each value is one 0600 file under HORIZON_TENANT_SECRETS_ROOT (a temp dir
// here), never in the database, a response or a log line; a set, replace or
// remove needs the gate PIN on every call; and the farm's own reader
// (farm/credentials.py tenant_session_env, run in a python3 child against the
// same root) gives the value to that project's env only.
//
// No route here calls GitHub, so globalThis.fetch throws.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, existsSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loginFixtureToken, loginFixtureUser } from './helpers/session.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const WORK = mkdtempSync(join(tmpdir(), 'horizon-tenant-secrets-'))
const ROOT = join(WORK, 'tenant-secrets')
mkdirSync(ROOT, { mode: 0o700 })
process.env.HORIZON_DB = join(WORK, 'test.db')
process.env.HORIZON_TENANT_SECRETS_ROOT = ROOT
for (const key of ['FARM_HOME', 'FARM_URL', 'HORIZON_REPO', 'GITHUB_TOKEN']) delete process.env[key]

const realFetch = globalThis.fetch
globalThis.fetch = () => {
  throw new Error('test reached the network')
}
after(() => {
  globalThis.fetch = realFetch
  rmSync(WORK, { recursive: true, force: true })
})

const { db } = await import('../src/db.js')
const store = await import('../src/store.js')
const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const accountPurge = await import('../src/accountPurge.js')

store.purgeDemoItems()
store.registerAgentRunner({ kick: () => {}, cancel: () => {} })

// Every server log line, to prove no value reaches one.
const logLines = []
const app = buildApp({ logger: { level: 'trace', stream: { write: (line) => logLines.push(line) } } })
await app.ready()

const owner = loginFixtureUser(auth, config)
const member = loginFixtureUser(auth, config, { email: 'm5@example.com', name: 'Five Member', role: 'member' })
const fourMember = loginFixtureUser(auth, config, { email: 'm4@example.com', name: 'Four Member', role: 'member' })
const outsider = loginFixtureUser(auth, config, { email: 'n@example.com', name: 'No Projects', role: 'member' })

const P5 = store.createProject('Gift grove', { isolation: 'tenant', memberId: member.user.id }).id
const P4 = store.createProject('Other tenant', { isolation: 'tenant', memberId: fourMember.user.id }).id
const INTERNAL = store.createProject('Internal one').id

const NAME = 'FINTEKKERS_API_KEY'
const SENTINEL = 'fk-sentinel-value-hz1126-7c4e9a1b'

// Every response body any test here got, for the metric 2 scan.
const bodies = []
async function send(opts) {
  const res = await app.inject(opts)
  bodies.push(res.body)
  return res
}
const url = (id, name) => `/api/tenant/projects/${id}/secrets${name ? `/${name}` : ''}`
const headersOf = (who, pin) => ({ cookie: who.cookie, ...(pin ? { 'x-human-key': pin } : {}) })
const put = (who, id, name, value, pin = who.pin) => send({ method: 'PUT', url: url(id, name), headers: headersOf(who, pin), payload: { value } })
const del = (who, id, name, pin = who.pin) => send({ method: 'DELETE', url: url(id, name), headers: headersOf(who, pin) })
const list = (who, id) => send({ method: 'GET', url: url(id), headers: { cookie: who.cookie } })
const fileOf = (id, name) => join(ROOT, String(id), name)
const events = (id) => db.prepare('SELECT project_id, name, action, actor_user_id, actor FROM tenant_secret_event WHERE project_id = ? ORDER BY id').all(id)

// The farm's own reader: tenant_session_env for `projectId` against ROOT, in
// a python3 child with FARM_HOME stripped. Returns the env dict.
function farmEnv(projectId) {
  const script = [
    'import json, sys',
    'from farm import credentials',
    'project = {"id": int(sys.argv[1]), "isolation": "tenant", "githubTokenRef": "$HZ1126_TOKEN", "runUser": "hz-p" + sys.argv[1]}',
    'env = credentials.tenant_session_env(project, home="/home/x", secrets_root=sys.argv[2])',
    'print(json.dumps(env))',
  ].join('\n')
  const env = { ...process.env, PYTHONPATH: REPO_ROOT, HZ1126_TOKEN: 'tenant-token-hz1126' }
  delete env.FARM_HOME
  const out = spawnSync('python3', ['-c', script, String(projectId), ROOT], { cwd: REPO_ROOT, env, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return JSON.parse(out.stdout)
}

// TENANT_SET and TENANT_FORWARD, from farm/credentials.py itself.
function farmSetNames() {
  const env = { ...process.env, PYTHONPATH: REPO_ROOT }
  delete env.FARM_HOME
  const out = spawnSync('python3', ['-c', 'import json; from farm import credentials as c; print(json.dumps(sorted(c.TENANT_SET | c.TENANT_FORWARD)))'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
  })
  assert.equal(out.status, 0, out.stderr)
  return JSON.parse(out.stdout)
}

test('metric 1: a project 5 member sets FINTEKKERS_API_KEY with the PIN; project 5’s run env has it, project 4’s does not', async () => {
  const res = await put(member, P5, NAME, SENTINEL)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), { ok: true, name: NAME, action: 'set' })
  const five = farmEnv(P5)
  assert.equal(five[NAME], SENTINEL)
  assert.equal(five.HORIZON_TENANT_SECRET_NAMES, NAME)
  const four = farmEnv(P4)
  assert.equal(Object.hasOwn(four, NAME), false)
  assert.ok(!JSON.stringify(four).includes(SENTINEL))
})

test('metric 2: the value lives only in project 5’s file, mode 0600 and owned by the server user', () => {
  const info = statSync(fileOf(P5, NAME))
  assert.equal(info.mode & 0o777, 0o600)
  assert.equal(info.uid, process.getuid())
  assert.equal(readFileSync(fileOf(P5, NAME), 'utf8'), SENTINEL)
  assert.equal(statSync(join(ROOT, String(P5))).mode & 0o777, 0o700)
})

test('metric 3: PUT and DELETE with no PIN or a wrong PIN get 401, and the stored value is unchanged', async () => {
  const before = statSync(fileOf(P5, NAME)).mtimeMs
  for (const pin of [null, '000000-wrong']) {
    const label = pin ? 'wrong PIN' : 'no PIN'
    const write = await put(member, P5, NAME, `${SENTINEL}-replaced`, pin)
    assert.equal(write.statusCode, 401, `${label} PUT: ${write.body}`)
    const remove = await del(member, P5, NAME, pin)
    assert.equal(remove.statusCode, 401, `${label} DELETE: ${remove.body}`)
  }
  assert.equal(readFileSync(fileOf(P5, NAME), 'utf8'), SENTINEL)
  assert.equal(statSync(fileOf(P5, NAME)).mtimeMs, before)
  assert.deepEqual(
    events(P5).map((e) => e.action),
    ['set'],
  )
})

test('metric 4: GET returns names only, to the member and to the owner; no response schema has a value property', async () => {
  for (const who of [member, owner]) {
    const res = await list(who, P5)
    assert.equal(res.statusCode, 200, res.body)
    const { secrets } = res.json()
    assert.equal(secrets.length, 1)
    assert.deepEqual(Object.keys(secrets[0]).sort(), ['name', 'updatedAt'])
    assert.equal(secrets[0].name, NAME)
    assert.ok(!res.body.includes(SENTINEL))
  }
  const spec = (await send({ method: 'GET', url: '/api/openapi.json', headers: { cookie: owner.cookie } })).json()
  const paths = Object.entries(spec.paths).filter(([p]) => p.startsWith('/api/tenant/projects/{id}/secrets'))
  assert.equal(paths.length, 2)
  const hasValue = (node) =>
    node && typeof node === 'object' && (Object.hasOwn(node.properties ?? {}, 'value') || Object.values(node).some(hasValue))
  for (const [p, ops] of paths) {
    for (const [method, op] of Object.entries(ops)) assert.equal(hasValue(op.responses), false, `${method} ${p} documents a value`)
  }
})

test('metric 5: a stranger and a project 4 member get 404 on PUT and DELETE; an API token gets 403; nothing is written', async () => {
  const before = events(P5).length
  for (const [label, who] of [
    ['a member of no project', outsider],
    ['a member of project 4', fourMember],
  ]) {
    const write = await put(who, P5, NAME, 'attacker-value-1234')
    assert.equal(write.statusCode, 404, `${label} PUT: ${write.body}`)
    const fresh = await put(who, P5, 'ATTACKER_NEW', 'attacker-value-1234')
    assert.equal(fresh.statusCode, 404, `${label} PUT new: ${fresh.body}`)
    const remove = await del(who, P5, NAME)
    assert.equal(remove.statusCode, 404, `${label} DELETE: ${remove.body}`)
    assert.equal((await list(who, P5)).statusCode, 404)
  }
  const token = loginFixtureToken(auth, member.user)
  for (const method of ['PUT', 'DELETE']) {
    const res = await send({ method, url: url(P5, NAME), headers: { ...token.headers, 'x-human-key': member.pin }, ...(method === 'PUT' ? { payload: { value: 'token-value-1234' } } : {}) })
    assert.equal(res.statusCode, 403, `${method}: ${res.body}`)
    assert.equal(res.json().error, 'human_session_required')
  }
  assert.equal(readFileSync(fileOf(P5, NAME), 'utf8'), SENTINEL)
  assert.equal(existsSync(fileOf(P5, 'ATTACKER_NEW')), false)
  assert.equal(events(P5).length, before)
})

test('guardrail 3: every farm-set or forwarded name, and PATH, HOME, tokens, LD_*, HORIZON_*, CLAUDE_*, is 400 reserved_secret_name', async () => {
  const farmNames = farmSetNames()
  assert.ok(farmNames.includes('FARM_PORT') && farmNames.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'the farm lists are not empty')
  const names = new Set([...farmNames, 'PATH', 'HOME', 'GH_TOKEN', 'GITHUB_TOKEN', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'HORIZON_TENANT_SECRET_NAMES', 'CLAUDE_X', 'FARM_ANYTHING', 'BASH_ENV', 'GIT_SSH_COMMAND'])
  for (const name of names) {
    const res = await put(member, P5, name, 'reserved-value-1234')
    assert.equal(res.statusCode, 400, `${name}: ${res.body}`)
    assert.equal(res.json().error, 'reserved_secret_name', name)
    assert.equal(existsSync(fileOf(P5, name)), false)
  }
  for (const name of ['lower_case', 'X'.repeat(65), '1ABC']) {
    const res = await put(member, P5, name, 'bad-name-value')
    assert.equal(res.statusCode, 400, `${name}: ${res.body}`)
  }
})

test('the audit: set, replace and remove each write one row with the actor and name, and never the value', async () => {
  const replaced = await put(member, P5, NAME, `${SENTINEL}-v2`)
  assert.equal(replaced.statusCode, 200, replaced.body)
  assert.equal(replaced.json().action, 'replace')
  assert.equal(readFileSync(fileOf(P5, NAME), 'utf8'), `${SENTINEL}-v2`)
  assert.equal((await put(member, P5, 'CUSTOMER_ID', 'cust-0001')).statusCode, 200)
  const removed = await del(member, P5, 'CUSTOMER_ID')
  assert.equal(removed.statusCode, 200, removed.body)
  assert.deepEqual(removed.json(), { ok: true, name: 'CUSTOMER_ID', action: 'remove' })
  assert.equal(existsSync(fileOf(P5, 'CUSTOMER_ID')), false)
  assert.equal((await del(member, P5, 'CUSTOMER_ID')).json().error, 'secret_not_found')
  assert.deepEqual(events(P5), [
    { project_id: P5, name: NAME, action: 'set', actor_user_id: member.user.id, actor: 'Five Member' },
    { project_id: P5, name: NAME, action: 'replace', actor_user_id: member.user.id, actor: 'Five Member' },
    { project_id: P5, name: 'CUSTOMER_ID', action: 'set', actor_user_id: member.user.id, actor: 'Five Member' },
    { project_id: P5, name: 'CUSTOMER_ID', action: 'remove', actor_user_id: member.user.id, actor: 'Five Member' },
  ])
  assert.throws(() => db.prepare('UPDATE tenant_secret_event SET name = ? WHERE project_id = ?').run('X', P5), /append-only/)
  assert.throws(() => db.prepare('DELETE FROM tenant_secret_event WHERE project_id = ?').run(P5), /append-only/)
})

test('an internal project is a 404 not_a_tenant_project, and writes nothing', async () => {
  const res = await put(owner, INTERNAL, NAME, 'internal-value-1234')
  assert.equal(res.statusCode, 404, res.body)
  assert.equal(res.json().error, 'not_a_tenant_project')
  assert.equal(existsSync(join(ROOT, String(INTERNAL))), false)
})

test('metric 2 + rollout: with no store root a PUT is 500 secret_store_failed, the root is not made, and the log names no value', async () => {
  const away = `${ROOT}.away`
  renameSync(ROOT, away)
  try {
    const res = await put(member, P5, 'SECOND_KEY', `${SENTINEL}-noroot`)
    assert.equal(res.statusCode, 500, res.body)
    assert.equal(res.json().error, 'secret_store_failed')
    assert.equal(existsSync(ROOT), false)
  } finally {
    renameSync(away, ROOT)
  }
  assert.equal(existsSync(fileOf(P5, 'SECOND_KEY')), false)
})

test('metric 2: the sentinel is in no response body, no log line (200, 400 and 401 included) and no database row', async () => {
  // A 400 and a 401 carrying the sentinel, on top of everything above.
  assert.equal((await put(member, P5, 'PATH', SENTINEL)).statusCode, 400)
  assert.equal((await put(member, P5, NAME, `${SENTINEL}\u0000`)).statusCode, 400)
  assert.equal((await put(member, P5, NAME, SENTINEL, null)).statusCode, 401)
  assert.ok(logLines.length > 0, 'the logger captured lines')
  for (const body of bodies) assert.ok(!body.includes(SENTINEL), `a response carried the value: ${body.slice(0, 200)}`)
  for (const line of logLines) assert.ok(!line.includes(SENTINEL), `a log line carried the value: ${line.slice(0, 200)}`)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
  assert.ok(tables.some((t) => t.name === 'tenant_secret_event'))
  for (const { name } of tables) {
    const rows = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())
    assert.ok(!rows.includes(SENTINEL), `table ${name} holds the value`)
  }
})

test('an account purge removes the project’s audit rows, and its secrets folder only after the purge commits', async () => {
  const leaver = loginFixtureUser(auth, config, { email: 'leaver@example.com', name: 'Leaver', role: 'member' })
  const P = store.createProject('Leaving tenant', { isolation: 'tenant', memberId: leaver.user.id }).id
  assert.equal((await put(leaver, P, NAME, 'leaver-value-1234')).statusCode, 200)
  db.prepare("UPDATE user SET account_status = 'cancelled', access_ended_at = '2000-01-01 00:00:00' WHERE id = ?").run(leaver.user.id)
  const dir = join(ROOT, String(P))

  // A purge whose transaction fails (its audit row is refused) keeps the folder.
  db.exec("CREATE TEMP TRIGGER hz1126_fail BEFORE INSERT ON user_event WHEN NEW.kind = 'account_purged' BEGIN SELECT RAISE(ABORT, 'forced'); END")
  try {
    assert.throws(() => accountPurge.purgeUser(leaver.user.id), /forced/)
  } finally {
    db.exec('DROP TRIGGER hz1126_fail')
  }
  assert.equal(existsSync(dir), true)
  assert.equal(events(P).length, 1)

  const done = accountPurge.purgeUser(leaver.user.id)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(events(P).length, 0)
  assert.equal(existsSync(dir), false)
  assert.equal(readFileSync(fileOf(P5, NAME), 'utf8'), `${SENTINEL}-v2`)
})
