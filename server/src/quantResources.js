// HZ-972: a project's quant resource registry,
// farm/projects/<slug>/quant_resources.json (domain/quantResources.schema.json)
// — the only list of sources a quant persona may cite. Metadata only: the code
// and papers it names live in the private store repo, never in Horizon.
//
// A golden case cites an entry through its knowledge-library slug,
// knowledgeSlug(library.repo, library.path), derived here and never stored, so
// it cannot drift from knowledgeDocs.js. A project with no registry has no
// such rule: registryDocSlugs() returns null and nothing is refused.
//
// HZ-1002: a citation may also name the entry by its registry id
// (fk-day-counts#terms) or its short name, the slugged file stem
// (day-counts#terms). resolveCitation() maps all three to the full slug, so
// only that form is ever hashed and stored.

import fs from 'node:fs'
import path from 'node:path'

import { validate } from '../../domain/validate.mjs'
import { parseSource } from '../../domain/js/goldenCases.js'
// Pure modules only: goldenCases.js imports this, and the WhatsApp vote path
// reaches goldenCases.js, so definitions.js must stay off this graph
// (wa-poll-no-model.test.mjs).
import { PROJECTS_DIR, slugify } from './farmPaths.js'
import { knowledgeSlug, slugPart } from './knowledgeSlug.js'

export const REGISTRY_FILE = 'quant_resources.json'

const SCHEMA = JSON.parse(fs.readFileSync(new URL('../../domain/quantResources.schema.json', import.meta.url), 'utf8'))
const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const ID_RE = /^[a-z0-9][a-z0-9-]*$/
// The knowledge-source shape of domain/projectPersonas.schema.json.
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\.pdf$/

// The test seam: the one file read, replaceable.
export const deps = {
  readFile: (file) => fs.readFileSync(file, 'utf8'),
}

// Every problem with a parsed registry: the schema's, then the rules the
// schema subset cannot express. Empty === valid.
export function validateQuantResources(raw) {
  const errors = validate(SCHEMA, raw)
  if (errors.length) return errors
  if (!HEX40.test(raw.store.sha)) errors.push('store.sha must be 40 lowercase hex')
  const seen = new Set()
  for (const entry of raw.resources) {
    const at = `resource ${JSON.stringify(entry.id)}`
    if (!ID_RE.test(entry.id)) errors.push(`${at}: id must match ${ID_RE.source}`)
    if (seen.has(entry.id)) errors.push(`${at}: duplicate id`)
    seen.add(entry.id)
    if (entry.pinned?.sha !== undefined && !HEX40.test(entry.pinned.sha)) errors.push(`${at}: pinned.sha must be 40 lowercase hex`)
    if (entry.sha256 !== undefined && !HEX64.test(entry.sha256)) errors.push(`${at}: sha256 must be 64 lowercase hex`)
    if (entry.library && (!REPO_RE.test(entry.library.repo) || !PATH_RE.test(entry.library.path))) {
      errors.push(`${at}: library must be a {repo, path} PDF knowledge source`)
    }
  }
  return errors
}

// { resources, readers, errors } for a project name. No file: resources null,
// errors []. A file that fails to parse or validate: resources null, errors
// naming why — and registryDocSlugs() then refuses every citation, failing
// closed.
export function loadQuantResources(projectName) {
  const slug = typeof projectName === 'string' ? slugify(projectName) : ''
  if (!slug) return { resources: null, readers: [], errors: [] }
  const file = path.join(PROJECTS_DIR, slug, REGISTRY_FILE)
  let text
  try {
    text = deps.readFile(file)
  } catch (err) {
    if (err?.code === 'ENOENT') return { resources: null, readers: [], errors: [] }
    return { resources: null, readers: [], errors: [`${REGISTRY_FILE}: ${err.message}`] }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { resources: null, readers: [], errors: [`${REGISTRY_FILE}: ${err.message}`] }
  }
  const errors = validateQuantResources(raw)
  if (errors.length) return { resources: null, readers: [], errors: errors.map((e) => `${REGISTRY_FILE}: ${e}`) }
  return { resources: raw.resources, readers: raw.readers, store: raw.store, errors: [] }
}

// The doc slugs a golden case may cite in this project, or null when the
// project has no registry. A registry that does not load gives an empty set.
export function registryDocSlugs(projectName) {
  const { resources, errors } = loadQuantResources(projectName)
  if (!resources) return errors.length ? new Set() : null
  return new Set(resources.filter((r) => r.library).map((r) => knowledgeSlug(r.library.repo, r.library.path)))
}

// A registry document's short name: its file stem, slugged like knowledgeSlug
// so a citation can always match it. 'papers/isda_2026_simm_v2.9_methodology.pdf'
// -> 'isda-2026-simm-v2-9-methodology'.
export const docShortName = (libraryPath) => slugPart(path.posix.basename(libraryPath).replace(/\.pdf$/i, ''))

// The documents a golden case may cite in this project, or null when the
// project has no registry. A registry that does not load gives [], so every
// citation is refused. indexed: the project's extracted knowledge_doc rows as
// [{ slug, sections }], sections parsed. One entry per registry resource with
// a library: { id, shortName, slug, sections }, sections null when the doc is
// not indexed.
export function citableDocs(projectName, indexed) {
  const { resources, errors } = loadQuantResources(projectName)
  if (!resources) return errors.length ? [] : null
  const sectionsBySlug = new Map(indexed.map((row) => [row.slug, row.sections]))
  return resources
    .filter((r) => r.library)
    .map((r) => {
      const slug = knowledgeSlug(r.library.repo, r.library.path)
      return { id: r.id, shortName: docShortName(r.library.path), slug, sections: sectionsBySlug.get(slug) ?? null }
    })
}

// A '<doc>#<section>' citation against citableDocs(): { source } in canonical
// form, '<full slug>#<section>', or { error } saying why it is refused. <doc>
// may be the full slug, the registry id or the short name; a token that
// matches more than one document, in any form, is refused — never guessed.
export function resolveCitation(docs, source) {
  const ref = parseSource(source)
  if (!ref) return { error: `source ${source} must be <doc>#<section>` }
  // Two ids naming one repo and path are one document.
  const matches = [...new Map(docs.filter((d) => d.slug === ref.doc || d.id === ref.doc || d.shortName === ref.doc).map((d) => [d.slug, d])).values()]
  if (!matches.length) return { error: `source ${source} is not in ${REGISTRY_FILE}` }
  if (matches.length > 1) {
    return { error: `source ${source} is ambiguous: it matches ${matches.map((d) => `${d.id} (${d.shortName})`).join(', ')}; cite it by its full slug` }
  }
  const [doc] = matches
  if (!doc.sections) return { error: `source ${source}: ${doc.id} is in ${REGISTRY_FILE} but not in the knowledge index` }
  if (!doc.sections.some((s) => s?.id === ref.section)) {
    const ids = doc.sections.map((s) => s?.id).filter((id) => typeof id === 'string')
    return { error: `source ${source}: ${doc.id} (${doc.shortName}) has no section "${ref.section}"; its sections: ${ids.join(', ') || 'none'}` }
  }
  return { source: `${doc.slug}#${ref.section}` }
}
