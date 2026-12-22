#!/usr/bin/env node
// HZ-952: runs the root `npm test` suites one after another and keeps going
// after a failure, so one run shows every failing suite, not just the first.
//
//   node scripts/run-suites.mjs "<name>: <command>" ...
//
// Each command runs through `sh -c` with the terminal's stdio, so its output
// is exactly what it was in the old `&&` chain. Install and test steps share
// one argument joined by `&&`, so a failed `npm install` fails that suite.
// At the end the failed suites are listed under `Failed suites:` and the run
// exits 1; a green run adds no output and exits 0.
//
// Ctrl-C (SIGINT) or SIGTERM stops the whole run at once: the signal goes to
// the running suite, and no further suite starts. Exit is 130 / 143.
//
// HZ-1084: HORIZON_SUITES, a comma-separated list of suite names, runs only
// those suites (farm/checks.py sets it from checks-map.json's selection).
// Unset or empty runs every suite, as before; a name that is not a suite
// here runs every suite too, with a warning. It never reaches the suites
// themselves, so a nested run of this script is never filtered by it.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const STOP_STATUS = { SIGINT: 130, SIGTERM: 143 };
export const SUITES_ENV = 'HORIZON_SUITES';

// Split at the first ": " — suite names never hold one, and commands may
// (a later ": " stays in the command).
export function parseSuite(arg) {
  const at = arg.indexOf(': ');
  const name = at === -1 ? '' : arg.slice(0, at).trim();
  const command = at === -1 ? '' : arg.slice(at + 2).trim();
  if (!name || !command) {
    throw new Error(`run-suites: expected "<name>: <command>", got ${JSON.stringify(arg)}`);
  }
  return { name, command };
}

// The suites HORIZON_SUITES (envValue) asks for, in argument order, and the
// line to print about it, or null when every suite runs silently.
export function filterSuites(suites, envValue) {
  const wanted = [...new Set(String(envValue ?? '').split(',').map((name) => name.trim()).filter(Boolean))];
  if (wanted.length === 0) return { suites, notice: null };
  const known = new Set(suites.map(({ name }) => name));
  const unknown = wanted.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    return { suites, notice: `run-suites: warning: ${SUITES_ENV} names no suite ${unknown.join(', ')} — running every suite\n` };
  }
  const kept = suites.filter(({ name }) => wanted.includes(name));
  return { suites: kept, notice: `run-suites: running ${kept.map(({ name }) => name).join(', ')} (${SUITES_ENV})\n` };
}

function suiteEnv() {
  const env = { ...process.env };
  delete env[SUITES_ENV];
  return env;
}

function runOne(command, state) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: 'inherit', env: suiteEnv() });
    state.child = child;
    child.on('error', (err) => {
      process.stderr.write(`run-suites: ${err.message}\n`);
      state.child = null;
      resolve({ code: 1, signal: null });
    });
    child.on('close', (code, signal) => {
      state.child = null;
      resolve({ code, signal });
    });
  });
}

async function runSuites(suites) {
  const state = { child: null, stoppedBy: null };
  const onSignal = (signal) => {
    state.stoppedBy ??= STOP_STATUS[signal];
    if (state.child && state.child.exitCode === null && state.child.signalCode === null) {
      state.child.kill(signal);
    }
  };
  const handlers = Object.keys(STOP_STATUS).map((signal) => {
    const handler = () => onSignal(signal);
    process.on(signal, handler);
    return [signal, handler];
  });

  const failed = [];
  try {
    for (const { name, command } of suites) {
      if (state.stoppedBy !== null) break;
      const { code, signal } = await runOne(command, state);
      if (Object.hasOwn(STOP_STATUS, signal ?? '')) {
        state.stoppedBy ??= STOP_STATUS[signal];
      } else if (code === 130 || code === 143) {
        state.stoppedBy ??= code;
      }
      if (state.stoppedBy !== null) break;
      if (code !== 0) failed.push(name);
    }
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  return { failed, stoppedBy: state.stoppedBy };
}

async function main(args) {
  let suites;
  try {
    suites = args.map(parseSuite);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  const filtered = filterSuites(suites, process.env[SUITES_ENV]);
  if (filtered.notice) process.stderr.write(filtered.notice);
  const { failed, stoppedBy } = await runSuites(filtered.suites);
  if (stoppedBy !== null) return stoppedBy;
  if (failed.length === 0) return 0;
  process.stdout.write(`Failed suites:\n${failed.map((name) => `  - ${name}\n`).join('')}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
