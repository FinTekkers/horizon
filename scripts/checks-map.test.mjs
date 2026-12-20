// HZ-1084: lints checks-map.json, the map farm/suite_select.py reads to run
// only the suites a branch's diff can affect. It runs on every diff (the
// map's `checks-map` suite is "always"), because a wrong map narrows the gate
// silently:
//   - every root `npm test` suite (scripts/run-suites.mjs) has a map suite on
//     the npm-test line, and every map suite on that line is one of them;
//   - every farm/ path the server's code or tests name is claimed by `server`,
//     so a change to it still runs the server suite;
//   - every suite and contract glob matches a tracked file. run_everything is
//     exempt: it guards files that may not exist yet (yarn.lock, scripts/checks/).
// Globs follow farm/suite_select.py's glob_re(): `*` and `?` stay inside one
// path segment, `**` crosses them, `**/x` matches x at any depth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSuite } from './run-suites.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP = JSON.parse(readFileSync(path.join(REPO_ROOT, 'checks-map.json'), 'utf8'));
const TRACKED = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
const NPM_TEST_LINE = 'npm-test';

// farm/ names in server code that are not something the server reads, each
// with why. Set equality below keeps this list honest.
const NOT_READS = {
  'farm/tests': "a test title naming the Python suite (farm-agent-snapshot.test.mjs)",
  'farm/tests/': "a path prefix the domain scans use to leave farm's tests out",
};

export function globRe(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:[^/]+/)*';
      i += 3;
    } else if (pattern.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (pattern[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (pattern[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

const matchesAny = (globs, file) => globs.some((glob) => globRe(glob).test(file));

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

// Every farm/ path (a tracked file, or a directory holding some) that the
// server's own .js/.mjs names as a literal, `../../farm/x` and
// `python -m farm.x` included, with the files naming it.
export function serverFarmReads() {
  const dirs = new Set();
  for (const file of TRACKED) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  const tracked = new Set(TRACKED);
  const found = new Map();
  const note = (name, file) => {
    if (!found.has(name)) found.set(name, new Set());
    found.get(name).add(file);
  };
  for (const file of TRACKED) {
    if (!/^server\/(src|test)\/.*\.m?js$/.test(file)) continue;
    const text = stripComments(readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    for (const [literal] of text.matchAll(/(?<![\w-])farm\/[\w./-]*[\w/]/g)) {
      const bare = literal.replace(/\/$/, '');
      if (tracked.has(bare) || dirs.has(bare)) note(literal, file);
    }
    for (const [, module] of text.matchAll(/['"`]farm\.([a-z_]+)['"`]/g)) {
      if (tracked.has(`farm/${module}.py`)) note(`farm/${module}.py`, file);
    }
  }
  return found;
}

test('every root npm test suite has a map suite on the npm-test line, and no other suite is on it', () => {
  const script = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts.test;
  const names = [...script.matchAll(/"([^"]+)"/g)].map((m) => parseSuite(m[1]).name);
  assert.ok(names.length >= 10, `parsed only ${names.length} suites from the test script`);
  const onLine = Object.entries(MAP.suites)
    .filter(([, suite]) => suite.line === NPM_TEST_LINE)
    .map(([name]) => name);
  assert.deepEqual([...onLine].sort(), [...names].sort());
});

test('the map is the shape farm/suite_select.py reads', () => {
  assert.equal(MAP.version, 1);
  for (const [name, suite] of Object.entries(MAP.suites)) {
    assert.ok(Object.hasOwn(MAP.lines, suite.line), `${name}: line ${suite.line} is not a key of lines`);
    assert.ok(suite.always === true || (Array.isArray(suite.paths) && suite.paths.length > 0), `${name}: no paths`);
  }
  for (const name of MAP.contract_suites) assert.ok(Object.hasOwn(MAP.suites, name), `contract suite ${name}`);
  for (const pattern of Object.values(MAP.lines)) new RegExp(pattern);
});

test('every farm/ path the server names is claimed by the server suite (ruling 1)', () => {
  const server = MAP.suites.server.paths;
  const found = serverFarmReads();
  const unclaimed = [];
  for (const [literal, files] of found) {
    if (Object.hasOwn(NOT_READS, literal)) continue;
    const bare = literal.replace(/\/$/, '');
    const under = TRACKED.filter((file) => file === bare || file.startsWith(`${bare}/`));
    const missed = under.filter((file) => !matchesAny(server, file));
    if (missed.length) unclaimed.push(`${literal} (named in ${[...files][0]}; e.g. ${missed[0]} is not claimed)`);
  }
  assert.deepEqual(unclaimed, []);
  assert.deepEqual(
    Object.keys(NOT_READS).filter((literal) => !found.has(literal)),
    [],
    'a NOT_READS entry the server no longer names',
  );
});

test('every suite and contract glob matches a tracked file', () => {
  const globs = [...MAP.contract, ...Object.values(MAP.suites).flatMap((suite) => suite.paths ?? [])];
  const dead = globs.filter((glob) => !TRACKED.some((file) => globRe(glob).test(file)));
  assert.deepEqual(dead, []);
});
