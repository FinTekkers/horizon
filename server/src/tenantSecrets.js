// HZ-1126: a tenant project's own named secrets (e.g. a customer API key),
// which the farm passes to that project's runs, and only those, as
// environment variables (farm/credentials.py tenant_secrets).
//
// One file per secret at TENANT_SECRETS_ROOT/<project id>/<NAME>, mode 0600,
// owned by this process's user (the farm user: both services run as it).
// The path comes from the integer project id and a checked name alone. A
// value is never logged, returned, put in an error or stored in the
// database: listing reads directory entries only and never opens a file.
//
// The root is created by infra/host/install-tenant-host.sh (its parent
// /etc/horizon is root-owned); this module creates only the per-project
// directory, mode 0700, and a missing root is an error.
//
// The name rule and the reserved names are domain/tenantSecrets.json, the
// declaration the farm reads too: a name the farm sets or forwards itself
// (PATH, HOME, GITHUB_TOKEN, FARM_*, …) can never be stored.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import rules from '../../domain/tenantSecrets.json' with { type: 'json' }
import { TENANT_SECRETS_ROOT } from './config.js'

export const NAME_RE = new RegExp(rules.nameRe)
export const MAX_VALUE_BYTES = rules.maxValueBytes
export const MAX_SECRETS = rules.maxSecrets
const RESERVED_NAMES = new Set(rules.reservedNames)
const RESERVED_PREFIXES = rules.reservedPrefixes
const TMP_SUFFIX = '.tmp'

export function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name)
}

export function isReservedName(name) {
  return RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function projectDir(projectId) {
  if (!Number.isInteger(projectId) || projectId < 1) throw new Error('tenant secrets need a positive integer project id')
  return path.join(TENANT_SECRETS_ROOT, String(projectId))
}

// The file of secret `name` of project `projectId`. Throws on a bad id or name,
// so no other value can shape the path.
export function secretPath(projectId, name) {
  if (!isValidName(name)) throw new Error('tenant secret name is not valid')
  return path.join(projectDir(projectId), name)
}

// Writes the value atomically, as tenantTokens.writeTenantToken does: a fresh
// temp file (O_EXCL, 0600) beside the target, fsynced, its mode and owner
// checked, then renamed into place. Returns 'set' for a new name, 'replace'
// for an existing one. Any failure removes the temp file and throws an error
// that names no value.
export function writeSecret(projectId, name, value) {
  const target = secretPath(projectId, name)
  const tmp = `${target}.${crypto.randomBytes(8).toString('hex')}${TMP_SUFFIX}`
  let fd = null
  try {
    if (!fs.statSync(TENANT_SECRETS_ROOT).isDirectory()) throw Object.assign(new Error('root'), { code: 'ENOTDIR' })
    fs.mkdirSync(path.dirname(target), { mode: 0o700 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw new Error(`tenant secret directory could not be made (${err.code ?? 'check'})`)
  }
  const action = fs.existsSync(target) ? 'replace' : 'set'
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeSync(fd, value)
    fs.fsyncSync(fd)
    const info = fs.fstatSync(fd)
    if ((info.mode & 0o777) !== 0o600 || info.uid !== process.getuid()) throw new Error('tenant secret file has the wrong mode or owner')
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmp, target)
  } catch (err) {
    if (fd != null) fs.closeSync(fd)
    fs.rmSync(tmp, { force: true })
    throw new Error(`tenant secret file could not be written (${err.code ?? 'check'})`)
  }
  return action
}

// Whether `name` is stored for the project.
export function hasSecret(projectId, name) {
  try {
    return fs.lstatSync(secretPath(projectId, name)).isFile()
  } catch {
    return false
  }
}

// Removes one secret. False when it was not there.
export function removeSecret(projectId, name) {
  const target = secretPath(projectId, name)
  if (!hasSecret(projectId, name)) return false
  fs.rmSync(target, { force: true })
  return true
}

// [{ name, updatedAt }] of the project's secrets, by name: directory entries
// and their mtimes only — no file is ever opened. Temp files, entries that
// are not regular files and names the farm would drop are left out.
export function listSecrets(projectId) {
  const dir = projectDir(projectId)
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.endsWith(TMP_SUFFIX) || !isValidName(entry.name) || isReservedName(entry.name)) continue
    try {
      out.push({ name: entry.name, updatedAt: fs.lstatSync(path.join(dir, entry.name)).mtime.toISOString() })
    } catch {
      // Removed between readdir and lstat.
    }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

// An account purge's cleanup, once its transaction has committed.
export function removeProjectSecrets(projectId) {
  fs.rmSync(projectDir(projectId), { recursive: true, force: true })
}
