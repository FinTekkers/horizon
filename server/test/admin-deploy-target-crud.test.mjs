// HZ-259: Admin create / edit / delete of deploy targets
// (POST/PUT/DELETE /api/admin/deploy-targets[/:key]) and the stored-row read
// (GET /api/admin/deploy-targets/config). Every write is gate-grade: session +
// PIN in x-human-key only. Rules are checkRunnable's: the stub scripts dir's
// horizon-deploy.sudoers decides which services a row may name.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'
import { useDeployTargetRows } from './helpers/deployTargetRows.mjs'

const SECRET_TOKEN = 'SENTINEL-GITHUB-TOKEN-crud-1a2b'
const SECRET_WEBHOOK = 'SENTINEL-WEBHOOK-SECRET-crud-3c4d'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-deploy-target-crud-')), 'test.db')
process.env.HOME = mkdtempSync(join(tmpdir(), 'horizon-deploy-target-crud-home-'))
process.env.GITHUB_TOKEN = SECRET_TOKEN
process.env.GITHUB_WEBHOOK_SECRET = SECRET_WEBHOOK
delete process.env.FARM_URL

// The seeded pair, plus a sudoers line for the services the new rows use.
const scriptsDir = await useDeployTargetRows([
  { key: 'horizon', repo: 'FinTekkers/horizon', script: 'stub-horizon.sh', service: 'horizon-server-test', stateKey: 'horizon' },
  { key: 'ui-service', repo: 'FinTekkers/ui-service', script: 'stub-ui.sh', service: 'fintekkers-ui-test', stateKey: 'ui-service' },
])
writeFileSync(join(scriptsDir, 'stub-docs.sh'), '#!/bin/sh\n', { mode: 0o755 })
writeFileSync(
  join(scriptsDir, 'horizon-deploy.sudoers'),
  ['horizon-server-test', 'fintekkers-ui-test', 'docs-svc', 'docs-svc-2', 'docs-extra']
    .map((service) => `ubuntu ALL=(root) NOPASSWD: /bin/systemctl restart ${service}\n`)
    .join(''),
)

const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const { listTargets, findTargetByKey, checkRunnable, checkTaskContainer } = await import('../src/deployTargets.js')

const app = buildApp({ logger: false })
const { pin, cookie } = loginFixtureUser(auth, config)

const DOCS = {
  key: 'docs',
  repo: 'FinTekkers/docs',
  script: 'stub-docs.sh',
  service: 'docs-svc',
  repoDir: '/opt/fintekkers/docs',
  stateKey: 'docs',
  healthUrl: 'https://docs.example.invalid/',
  healthCheckType: 'http-200',
}
const { key: _docsKey, ...DOCS_FIELDS } = DOCS

function request(method, url, { payload, pin: key, headers = {} } = {}) {
  return app.inject({
    method,
    url,
    payload,
    headers: { cookie, ...(key !== undefined ? { 'x-human-key': key } : {}), ...headers },
  })
}

const keys = () => listTargets().map((t) => t.key)

test('POST, PUT, DELETE with the PIN return 201, 200, 200 and change the stored rows', async () => {
  const created = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, extraServices: ['docs-extra'] }, pin })
  assert.equal(created.statusCode, 201, created.body)
  assert.deepEqual(created.json(), { ok: true, target: { ...DOCS, extraServices: ['docs-extra'] } })
  assert.deepEqual(findTargetByKey('docs'), { ...DOCS, extraServices: ['docs-extra'] })

  const updated = await request('PUT', '/api/admin/deploy-targets/docs', {
    payload: { ...DOCS_FIELDS, service: 'docs-svc-2' },
    pin,
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().target.service, 'docs-svc-2')
  assert.deepEqual(findTargetByKey('docs'), { ...DOCS, service: 'docs-svc-2' })

  const deleted = await request('DELETE', '/api/admin/deploy-targets/docs', { pin })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.deepEqual(deleted.json(), { ok: true })
  assert.equal(findTargetByKey('docs'), null)
  assert.deepEqual(keys(), ['horizon', 'ui-service'])
})

test('a missing field or a wrong type is a schema 400, with a valid PIN sent', async () => {
  const { service: _omit, ...missing } = DOCS
  for (const [label, payload] of [
    ['missing service', missing],
    ['wrong type', { ...DOCS, service: { name: 'docs-svc' } }],
    ['extraServices not an array', { ...DOCS, extraServices: { first: 'docs-extra' } }],
  ]) {
    const res = await request('POST', '/api/admin/deploy-targets', { payload, pin })
    assert.equal(res.statusCode, 400, label)
    assert.equal(res.json().code, 'FST_ERR_VALIDATION', label)
  }
  const res = await request('PUT', '/api/admin/deploy-targets/horizon', { payload: { ...DOCS_FIELDS, repo: { name: 'FinTekkers/docs' } }, pin })
  assert.equal(res.statusCode, 400)
  assert.deepEqual(keys(), ['horizon', 'ui-service'])
  assert.equal(findTargetByKey('horizon').repo, 'FinTekkers/horizon')
})

test('a checkRunnable refusal is a 400 carrying its plain reason, and writes nothing', async () => {
  const res = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, service: 'not-a-service' }, pin })
  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason: 'service not-a-service not in horizon-deploy.sudoers' })
  assert.equal(findTargetByKey('docs'), null)

  const script = await request('PUT', '/api/admin/deploy-targets/horizon', {
    payload: { ...DOCS_FIELDS, repo: 'FinTekkers/horizon', script: '../../etc/passwd' },
    pin,
  })
  assert.equal(script.statusCode, 400)
  assert.equal(script.json().reason, 'script outside infra/host')
  assert.equal(findTargetByKey('horizon').script, 'stub-horizon.sh')
})

test('no PIN or a wrong PIN is 401 human_gate_key_required on every write, and nothing is written', async () => {
  for (const key of [undefined, 'not-the-pin']) {
    const attempts = [
      request('POST', '/api/admin/deploy-targets', { payload: DOCS, pin: key }),
      request('PUT', '/api/admin/deploy-targets/horizon', { payload: { ...DOCS_FIELDS, repo: 'FinTekkers/horizon' }, pin: key }),
      request('DELETE', '/api/admin/deploy-targets/horizon', { pin: key }),
    ]
    for (const res of await Promise.all(attempts)) {
      assert.equal(res.statusCode, 401)
      assert.deepEqual(res.json(), { error: 'human_gate_key_required' })
    }
  }
  assert.deepEqual(keys(), ['horizon', 'ui-service'])
  assert.equal(findTargetByKey('horizon').service, 'horizon-server-test')
})

test('a token caller gets 403 on POST, PUT and DELETE even with a valid x-human-key', async () => {
  const minted = await request('POST', '/api/tokens', { payload: { name: 'deploy-target-bot' } })
  assert.equal(minted.statusCode, 201, minted.body)
  const tokenHeaders = { authorization: `Bearer ${minted.json().token}`, 'x-human-key': pin }
  const asToken = (method, url, payload) => app.inject({ method, url, payload, headers: tokenHeaders })
  for (const res of [
    await asToken('POST', '/api/admin/deploy-targets', DOCS),
    await asToken('PUT', '/api/admin/deploy-targets/horizon', { ...DOCS_FIELDS, repo: 'FinTekkers/horizon' }),
  ]) {
    // HZ-1051: no project here has Agent control on.
    assert.equal(res.statusCode, 403)
    assert.equal(res.json().error, 'agent_control_off')
  }
  const del = await asToken('DELETE', '/api/admin/deploy-targets/horizon')
  assert.equal(del.statusCode, 403)
  assert.equal(del.json().error, 'human_session_required')
  assert.deepEqual(keys(), ['horizon', 'ui-service'])
  assert.equal(findTargetByKey('horizon').service, 'horizon-server-test')
})

test('a PIN in the body or query is not read: exactly 401, nothing written; extra fields are not stored', async () => {
  const inBody = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, pin, 'x-human-key': pin } })
  assert.equal(inBody.statusCode, 401)
  const inQuery = await request('DELETE', `/api/admin/deploy-targets/horizon?pin=${pin}&x-human-key=${pin}`)
  assert.equal(inQuery.statusCode, 401)
  assert.deepEqual(keys(), ['horizon', 'ui-service'])

  const extra = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, sneaky: 'x', deployNow: true }, pin })
  assert.equal(extra.statusCode, 201, extra.body)
  assert.deepEqual(findTargetByKey('docs'), DOCS)
  assert.equal(extra.body.includes('sneaky'), false)
  assert.equal((await request('DELETE', '/api/admin/deploy-targets/docs', { pin })).statusCode, 200)
})

test('unknown keys are 404 and a duplicate key or repo is 409', async () => {
  const put = await request('PUT', '/api/admin/deploy-targets/nope', { payload: DOCS_FIELDS, pin })
  assert.equal(put.statusCode, 404)
  assert.equal(put.json().error, 'deploy_target_not_found')
  const del = await request('DELETE', '/api/admin/deploy-targets/nope', { pin })
  assert.equal(del.statusCode, 404)

  const dupKey = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, key: 'horizon' }, pin })
  assert.equal(dupKey.statusCode, 409)
  assert.equal(dupKey.json().error, 'deploy_target_conflict')
  const dupRepo = await request('PUT', '/api/admin/deploy-targets/ui-service', {
    payload: { ...DOCS_FIELDS, repo: 'FinTekkers/horizon' },
    pin,
  })
  assert.equal(dupRepo.statusCode, 409)
  assert.equal(findTargetByKey('ui-service').repo, 'FinTekkers/ui-service')
})

// HZ-431: venvDir is relative to repoDir; the farm bounds it inside the
// checkout, and the server refuses a parent hop or an absolute path outright.
test('venvDir survives a PUT then GET; a .. or absolute venvDir is 400 bad venvDir and writes nothing', async () => {
  const put = await request('PUT', '/api/admin/deploy-targets/ui-service', {
    payload: { ...DOCS_FIELDS, repo: 'FinTekkers/ui-service', service: 'fintekkers-ui-test', venvDir: 'envs/prod' },
    pin,
  })
  assert.equal(put.statusCode, 200)
  assert.equal(put.json().target.venvDir, 'envs/prod')
  const got = (await request('GET', '/api/admin/deploy-targets/config')).json()
  assert.equal(got.targets.find((t) => t.key === 'ui-service').venvDir, 'envs/prod')

  for (const venvDir of ['../elsewhere/.venv', '/opt/horizon/.venv']) {
    const res = await request('PUT', '/api/admin/deploy-targets/ui-service', {
      payload: { ...DOCS_FIELDS, repo: 'FinTekkers/ui-service', service: 'fintekkers-ui-test', venvDir },
      pin,
    })
    assert.equal(res.statusCode, 400, venvDir)
    assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason: 'bad venvDir' })
    assert.equal(findTargetByKey('ui-service').venvDir, 'envs/prod')
  }
})

// HZ-440: taskDir uses repoDir's format rules, and never equals or sits
// inside any target's repoDir, or another target's taskDir — checked both
// ways on POST and PUT. A sibling of the deploy checkout is accepted.
test('taskDir: a sibling of repoDir round-trips; containment, format and duplicates are 400 and write nothing', async () => {
  const UI = { ...DOCS_FIELDS, repo: 'FinTekkers/ui-service', service: 'fintekkers-ui-test', repoDir: '/opt/horizon' }
  const put = (fields) => request('PUT', '/api/admin/deploy-targets/ui-service', { payload: { ...UI, ...fields }, pin })

  const ok = await put({ taskDir: '/opt/horizon-tasks' })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().target.taskDir, '/opt/horizon-tasks')
  assert.equal(ok.json().target.repoDir, '/opt/horizon')
  const got = (await request('GET', '/api/admin/deploy-targets/config')).json()
  assert.equal(got.targets.find((t) => t.key === 'ui-service').taskDir, '/opt/horizon-tasks')
  const kept = () => {
    const row = findTargetByKey('ui-service')
    assert.equal(row.taskDir, '/opt/horizon-tasks')
    assert.equal(row.repoDir, '/opt/horizon')
  }

  const cases = [
    [{ taskDir: '/opt/horizon' }, 'taskDir is inside repoDir'],
    [{ taskDir: '/opt/horizon/' }, 'taskDir is inside repoDir'],
    [{ taskDir: '/opt/horizon/sub' }, 'taskDir is inside repoDir'],
    [{ taskDir: '/tmp/fixture/tasks' }, 'taskDir is inside repoDir of horizon'],
    [{ taskDir: 'opt/horizon-tasks' }, 'bad taskDir'],
    [{ taskDir: '/opt/../opt/horizon-tasks' }, 'bad taskDir'],
  ]
  for (const [fields, reason] of cases) {
    const res = await put(fields)
    assert.equal(res.statusCode, 400, JSON.stringify(fields))
    assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason })
    kept()
  }
  // The other direction: horizon's repoDir must not swallow ui-service's
  // taskDir, and horizon may not reuse it.
  const horizon = { ...DOCS_FIELDS, repo: 'FinTekkers/horizon', script: 'stub-horizon.sh', service: 'horizon-server-test' }
  for (const [fields, reason] of [
    [{ repoDir: '/opt' }, 'repoDir contains taskDir of ui-service'],
    [{ repoDir: '/opt/horizon-tasks' }, 'repoDir contains taskDir of ui-service'],
    [{ repoDir: '/srv/horizon', taskDir: '/opt/horizon-tasks/' }, 'taskDir is already used by ui-service'],
  ]) {
    const res = await request('PUT', '/api/admin/deploy-targets/horizon', { payload: { ...horizon, ...fields }, pin })
    assert.equal(res.statusCode, 400, JSON.stringify(fields))
    assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason })
    assert.equal(findTargetByKey('horizon').repoDir, '/tmp/fixture')
    assert.equal(findTargetByKey('horizon').taskDir, undefined)
  }
  const posted = await request('POST', '/api/admin/deploy-targets', { payload: { ...DOCS, taskDir: '/opt/horizon/tasks' }, pin })
  assert.equal(posted.statusCode, 400)
  assert.deepEqual(posted.json(), { error: 'deploy_target_invalid', reason: 'taskDir is inside repoDir of ui-service' })
  assert.equal(findTargetByKey('docs'), null)

  const cleared = await put({ taskDir: null, repoDir: '/tmp/fixture' })
  assert.equal(cleared.statusCode, 200, cleared.body)
  assert.equal(Object.hasOwn(cleared.json().target, 'taskDir'), false)
})

// HZ-442: the build command a service deploy runs instead of its own build.
// One line, no control characters, at most 500 chars; null clears it.
test('buildCommand round-trips through POST, GET config and PUT; null clears it; bad shapes are 400 and write nothing', async () => {
  const posted = await request('POST', '/api/admin/deploy-targets', {
    payload: { ...DOCS, key: 'docs-build', repo: 'FinTekkers/docs-build', stateKey: 'docs-build', buildCommand: 'python build.py --local' },
    pin,
  })
  assert.equal(posted.statusCode, 201, posted.body)
  assert.equal(posted.json().target.buildCommand, 'python build.py --local')
  const got = (await request('GET', '/api/admin/deploy-targets/config')).json()
  assert.equal(got.targets.find((t) => t.key === 'docs-build').buildCommand, 'python build.py --local')

  const fields = { ...DOCS_FIELDS, repo: 'FinTekkers/docs-build', stateKey: 'docs-build' }
  const put = (buildCommand) =>
    request('PUT', '/api/admin/deploy-targets/docs-build', { payload: { ...fields, buildCommand }, pin })
  const edited = await put('make build')
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(findTargetByKey('docs-build').buildCommand, 'make build')

  for (const bad of ['make\nbuild', 'make\tbuild', '   ']) {
    const res = await put(bad)
    assert.equal(res.statusCode, 400, JSON.stringify(bad))
    assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason: 'bad buildCommand' })
    assert.equal(findTargetByKey('docs-build').buildCommand, 'make build')
  }
  for (const bad of ['', 'x'.repeat(501), { cmd: 'make' }]) {
    const res = await put(bad)
    assert.equal(res.statusCode, 400, JSON.stringify(bad))
    assert.equal(res.json().code, 'FST_ERR_VALIDATION')
    assert.equal(findTargetByKey('docs-build').buildCommand, 'make build')
  }

  const cleared = await put(null)
  assert.equal(cleared.statusCode, 200, cleared.body)
  assert.equal(Object.hasOwn(cleared.json().target, 'buildCommand'), false)
  assert.equal(Object.hasOwn(findTargetByKey('docs-build'), 'buildCommand'), false)
  assert.equal((await request('DELETE', '/api/admin/deploy-targets/docs-build', { pin })).statusCode, 200)
})

test('GET /api/admin/deploy-targets/config returns the stored rows and no secrets', async () => {
  const res = await request('GET', '/api/admin/deploy-targets/config')
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(body.targets.map((t) => t.key), ['horizon', 'ui-service'])
  assert.equal(body.targets[0].script, 'stub-horizon.sh')
  assert.equal(body.targets[0].healthCheckType, 'json-health')
  for (const secret of [SECRET_TOKEN, SECRET_WEBHOOK, pin]) assert.equal(res.body.includes(secret), false)
})

// HZ-416: the Task container's image and limits are optional — set, they
// round-trip; null clears them; a malformed value is a 400 that writes
// nothing. None of them is ever required for a deploy.
test('container fields: image and limits round-trip and clear; malformed values are 400 and write nothing', async () => {
  const UI = { ...DOCS_FIELDS, repo: 'FinTekkers/ui-service', service: 'fintekkers-ui-test' }
  const put = (fields) => request('PUT', '/api/admin/deploy-targets/ui-service', { payload: { ...UI, ...fields }, pin })
  const image = `docker.io/library/python@sha256:${'d'.repeat(64)}`

  const ok = await put({ containerImage: image, cpuLimit: '1.5', memoryLimit: '512m' })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().target.containerImage, image)
  const got = (await request('GET', '/api/admin/deploy-targets/config')).json().targets.find((t) => t.key === 'ui-service')
  assert.deepEqual([got.containerImage, got.cpuLimit, got.memoryLimit], [image, '1.5', '512m'])

  for (const [fields, reason] of [
    [{ containerImage: 'python 3.12' }, 'bad containerImage'],
    [{ cpuLimit: 'two' }, 'bad cpuLimit'],
    [{ memoryLimit: '4 gigs' }, 'bad memoryLimit'],
  ]) {
    const res = await put({ containerImage: image, cpuLimit: '1.5', memoryLimit: '512m', ...fields })
    assert.equal(res.statusCode, 400, JSON.stringify(fields))
    assert.deepEqual(res.json(), { error: 'deploy_target_invalid', reason })
    assert.equal(findTargetByKey('ui-service').containerImage, image)
  }

  const cleared = await put({ containerImage: null, cpuLimit: null, memoryLimit: null })
  assert.equal(cleared.statusCode, 200, cleared.body)
  const row = findTargetByKey('ui-service')
  assert.deepEqual([row.containerImage, row.cpuLimit, row.memoryLimit], [undefined, undefined, undefined])
})

// HZ-416 guardrail 4: checkRunnable() — the deploy gate — never reads the
// container fields, so a missing or malformed image or limit cannot block a
// deploy or other farm work; only the admin write path checks their format.
test('container fields: checkRunnable ignores them; checkTaskContainer judges their format', () => {
  const target = findTargetByKey('market-data-inputs')
  const bad = { ...target, containerImage: 'python 3.12', cpuLimit: 'two', memoryLimit: '0g' }
  assert.deepEqual(checkRunnable(bad), checkRunnable({ ...target, containerImage: undefined, cpuLimit: undefined, memoryLimit: undefined }))
  assert.deepEqual(checkTaskContainer(bad), { ok: false, reason: 'bad containerImage' })
  assert.deepEqual(checkTaskContainer({ cpuLimit: '0' }), { ok: false, reason: 'bad cpuLimit' })
  assert.deepEqual(checkTaskContainer({ memoryLimit: '0g' }), { ok: false, reason: 'bad memoryLimit' })
  assert.deepEqual(checkTaskContainer({ containerImage: 'docker.io/library/python:3.12-slim', cpuLimit: '0.5', memoryLimit: '512m' }), { ok: true })
  assert.deepEqual(checkTaskContainer({}), { ok: true })
})
