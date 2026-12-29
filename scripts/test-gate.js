#!/usr/bin/env node
/**
 * Runs a named set of tests once per content and keeps the result: `agent-pool op run --key` queues it for host
 * capacity and joins equal runs in flight, the records in the Git folder answer later calls (test-gate/records.js).
 *
 * A complete pass is reused only for equal content (test-gate/content.js). With uncommitted or untracked files the
 * content can change while the tests run, so such a run always starts and is never reused.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { environmentHash, git, neededGates, readContent } from './test-gate/content.js';
import { GateRecords, isConclusive, recordsFolder } from './test-gate/records.js';
import { EXIT_CHANGED, EXIT_INTERRUPTED, runGate } from './test-gate/run.js';
import { GATES, suitesOf } from './test-gate/suites.js';
import { managedPlaywrightStatus, withManagedPlaywrightGate } from '../src/node/browser/managed-playwright.js';

const USAGE = `Usage: npm run test:gate -- [<gate>...] [<test file>...] [options]
  no gate              every gate the changes since the base need
  fast <test file>...  the given unit and integration test files
  full                 unit and integration tests and the audit
  browser              web build and browser tests
  plan                 name the gates the changes need, run nothing
  show [<run>|last]    the recorded runs, or the result of one
  --fresh              run even when a complete pass of the same content is recorded
  --audit              for an independent audit: always fresh
  --release            for a release: always fresh, full and browser at least
  --base <ref>         what the changes are compared with (default origin/main)
  --timeout <s>        execution limit of each gate, without the wait for capacity`;

const EXIT_USAGE = 2;
const EXIT_TIMEOUT = 124;
const JOIN_ATTEMPTS = 3;
const SHOWN_NAMES = 20;
const SCRIPT = fileURLToPath(import.meta.url);

function selectManagedBrowser() {
  let managed = managedPlaywrightStatus();
  if (!managed.available || !managed.browserExecutable) {
    return {
      executable: null,
      reason: managed.reason ?? 'browser executable missing',
    };
  }
  return {
    executable: managed.browserExecutable,
    identity: `${managed.version}:${managed.browserRevision}`,
    reason: null,
  };
}

/** @param {string} text */
function say(text) {
  process.stdout.write(`${text}\n`);
}

/** @param {string[]} names */
function sayNames(names) {
  for (let name of names.slice(0, SHOWN_NAMES)) say(`    ${name.replace(/\s+/g, ' ').slice(0, 200)}`);
  if (names.length > SHOWN_NAMES) say(`    and ${names.length - SHOWN_NAMES} more in the log`);
}

/**
 * @param {GateRecords} records
 * @param {import('./test-gate/records.js').RunRecord} record
 * @param {string} [how]
 */
function sayRecord(records, record, how = '') {
  say(`${record.gate}: ${record.outcome}${how}, run ${record.id}, commit ${record.commit.slice(0, 12)}, ended ${record.endedAt ?? '-'}`);
  for (let suite of record.suites) {
    let { counts } = suite;
    let numbers = counts ? `${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip, ${counts.todo} todo` : 'no counts';
    say(`  ${suite.name}: ${suite.passed ? 'passed' : `failed (${suite.problem})`}, ${numbers}`);
    if (suite.failures.length) say('  failures:');
    sayNames(suite.failures);
    if (suite.skippedSuites.length) say('  skipped suites:');
    sayNames(suite.skippedSuites);
  }
  let missing = record.planned.filter((name) => !record.suites.some((suite) => suite.name === name));
  if (missing.length) say(`  without a result: ${missing.join(', ')}`);
  if (record.unknown.length) say(`  not reusable: ${record.unknown.join('; ')}`);
  say(`  logs: ${records.runFolder(record.id)}`);
}

/**
 * One operation of Agent Pool in this process, which holds its lease and stops its processes on a signal.
 * @param {object} context
 * @param {string} context.root
 * @param {GateRecords} context.records
 * @param {string} context.gate
 * @param {string[]} context.files
 * @param {number} context.timeout
 * @param {string} operation
 * @param {string[]} handed the content key, the hash of the environment and the token of this call
 * @returns {Promise<{exitCode: number, duplicate: boolean, leaseId: string|null}>}
 */
async function runOperation({ root, records, gate, files, timeout }, operation, handed) {
  let { runOpCli } = await import('../packages/agent-pool-mcp/src/operations/cli.js');
  fs.mkdirSync(records.folder, {
    recursive: true,
    mode: 0o700,
  });
  let summaryFile = path.join(records.folder, `.operation-${crypto.randomUUID()}.json`);
  try {
    let exitCode = await runOpCli([
      'run',
      '--profile',
      GATES[gate].profile,
      '--project',
      JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name,
      '--label',
      `test gate ${gate}`,
      '--key',
      operation,
      '--timeout',
      String(timeout),
      ...(gate === 'fast' ? ['--parallel', String(Math.min(files.length, 4))] : []),
      '--summary-file',
      summaryFile,
      '--',
      process.execPath,
      SCRIPT,
      'inside-operation',
      operation,
      ...handed,
      gate,
      ...files,
    ]);
    let summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, 'utf8')) : {};
    return {
      exitCode,
      duplicate: summary.duplicate === true,
      leaseId: summary.leaseId ?? null,
    };
  } finally {
    fs.rmSync(summaryFile, { force: true });
  }
}

/**
 * A record with what only its ended operation knows: a run it stopped wrote no result of its own.
 * @param {GateRecords} records
 * @param {import('./test-gate/records.js').RunRecord} record
 * @param {number} exitCode of the operation
 */
function settle(records, record, exitCode) {
  let outcome = exitCode === EXIT_TIMEOUT ? 'timeout' : exitCode === EXIT_INTERRUPTED || record.outcome === 'running' ? 'interrupted' : record.outcome;
  if (outcome === record.outcome) return;
  Object.assign(record, {
    outcome,
    exitCode: exitCode || 1,
    endedAt: record.endedAt ?? new Date().toISOString(),
  });
  records.write(record);
}

/**
 * @param {{root: string, records: GateRecords, gate: string, files: string[], timeout: number, fresh: boolean, stopped: () => boolean}} context
 * @returns {Promise<number>} exit status
 */
async function passGate(context) {
  let { root, records, gate, files, fresh, stopped } = context;
  let environment = environmentHash();
  let read = () => readContent(root, {
    gate,
    files: suitesOf(root, gate, files).flatMap(({ commands }) => commands.flatMap((command) => command.files)),
    environment,
  });
  let content = await read();
  let alone = fresh || content.unknown.length > 0;
  let lost = null;
  for (let attempt = 1; !stopped(); attempt++) {
    let pass = alone ? null : records.reusablePass(content.key);
    if (pass) {
      sayRecord(records, pass, ' (reused, same content)');
      return 0;
    }
    // Equal callers agree on the operation until it ends; after it, a result that is no pass starts a new one.
    let ended = records.list().filter((record) => record.key === content.key && record.outcome !== 'running').map(({ id }) => id);
    let turn = alone || attempt > JOIN_ATTEMPTS ? crypto.randomUUID() : lost ?? ended.join();
    let place = crypto.createHash('sha256').update(records.folder).digest('hex').slice(0, 16);
    let operation = `test-gate:${place}:${content.key}:${turn}`;
    let caller = crypto.randomUUID();
    let result = await runOperation(context, operation, [content.key, environment, caller]);
    let record = records.list().findLast((item) => item.operation === operation && item.key === content.key) ?? null;
    let joined = record?.caller !== caller;
    // This call was stopped, not the run of the other one.
    if (joined && stopped()) return EXIT_INTERRUPTED;
    if (record) settle(records, record, result.exitCode);
    let now = await read();
    if (now.key !== content.key || now.unknown.join() !== content.unknown.join()) {
      if (record) sayRecord(records, record);
      say(`${gate}: the content changed since this call started; there is no result for the checkout as it is now`);
      return EXIT_CHANGED;
    }
    if (record ? joined && !isConclusive(record) : result.duplicate) {
      lost = record ? null : `after-${result.leaseId}`;
      say(`${gate}: the equal run ended without a result, starting again`);
      continue;
    }
    if (!record) {
      say(`${gate}: no result was recorded`);
      return result.exitCode || 1;
    }
    sayRecord(records, record, joined ? ' (joined an equal run)' : '');
    return record.outcome === 'passed' ? 0 : record.exitCode || 1;
  }
  return EXIT_INTERRUPTED;
}

/**
 * @param {GateRecords} records
 * @param {string|undefined} id
 * @returns {number}
 */
function show(records, id) {
  if (!id) {
    for (let record of records.list()) say(`${record.id} ${record.gate} ${record.outcome} ${record.commit.slice(0, 12)}`);
    return 0;
  }
  let record = id === 'last' ? records.list().at(-1) : records.read(id);
  if (!record) {
    say('no such run');
    return EXIT_USAGE;
  }
  sayRecord(records, record);
  return record.exitCode ?? 1;
}

/**
 * @param {string} root
 * @param {string|undefined} base
 * @returns {string[]}
 */
function gatesOfChanges(root, base = 'origin/main') {
  try {
    return neededGates(root, base);
  } catch {
    say(`The changes cannot be compared with ${base}; every gate counts as needed.`);
    return ['browser', 'full'];
  }
}

/**
 * @param {string[]} args
 * @returns {Promise<number>} exit status
 */
async function main(args) {
  let root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  let records = new GateRecords(recordsFolder(root));
  if (args[0] === 'inside-operation') {
    let [, operation, key, environment, caller, gate, ...files] = args;
    if (gate === 'browser') {
      let managed = selectManagedBrowser();
      if (!managed.executable) {
        say(`browser: managed Playwright is unavailable: ${managed.reason}`);
        return 1;
      }
      if (process.env.CHROME_PATH !== managed.executable
        || process.env.PORTAL_MANAGED_PLAYWRIGHT_IDENTITY !== managed.identity) {
        say('browser: managed Playwright changed after the gate input was recorded; rerun the gate');
        return EXIT_CHANGED;
      }
    }
    let run = () => runGate({
      root,
      records,
      gate,
      files,
      operation,
      key,
      environment,
      caller,
    });
    return gate === 'browser' ? withManagedPlaywrightGate(run) : run();
  }
  let { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      fresh: { type: 'boolean' },
      audit: { type: 'boolean' },
      release: { type: 'boolean' },
      base: { type: 'string' },
      timeout: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    say(USAGE);
    return 0;
  }
  if (positionals[0] === 'show') return show(records, positionals[1]);
  let timeout = values.timeout === undefined ? null : Number(values.timeout);
  if (timeout !== null && !(timeout > 0)) throw new Error('--timeout needs a number of seconds');
  let needed = gatesOfChanges(root, values.base);
  say(`Needed by the changes: ${needed.join(', ') || 'no gate'}`);
  if (positionals[0] === 'plan') return 0;

  let named = positionals.filter((name) => Object.hasOwn(GATES, name));
  let files = positionals.filter((name) => !Object.hasOwn(GATES, name))
    .map((file) => path.relative(root, path.resolve(file)).split(path.sep).join('/'));
  if (files.length && !named.includes('fast')) throw new Error(`Unknown gate: ${files.join(', ')}; test files need the gate fast`);
  let wanted = new Set([...(named.length ? named : needed), ...(values.release ? ['browser', 'full'] : [])]);
  if (!wanted.size) throw new Error('No change since the base; name a gate to run it');
  // The browser gate builds the web bundle that the servers of the full gate serve, so it comes first.
  let gates = ['fast', 'browser', 'full'].filter((gate) => wanted.has(gate));
  files = [...new Set(files)].sort();
  if (gates.includes('fast')) suitesOf(root, 'fast', files);

  process.chdir(root);
  // An isolated run has an empty home; the pinned type checker comes from the npm cache.
  process.env.npm_config_cache ??= path.join(process.env.HOME ?? root, '.npm');
  let interrupted = false;
  // Also a repeated signal must not end this process before the operation has stopped its own.
  for (let signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { interrupted = true; });
  let status = 0;
  for (let gate of gates) {
    if (gate === 'browser') {
      let managed = selectManagedBrowser();
      if (!managed.executable) {
        say(`browser: managed Playwright is unavailable: ${managed.reason}`);
        return 1;
      }
      process.env.CHROME_PATH = managed.executable;
      process.env.PORTAL_MANAGED_PLAYWRIGHT_IDENTITY = managed.identity;
    }
    let exitCode = await passGate({
      root,
      records,
      gate,
      files: gate === 'fast' ? files : [],
      timeout: timeout ?? GATES[gate].timeout,
      fresh: Boolean(values.fresh || values.audit || values.release),
      stopped: () => interrupted,
    });
    status ||= exitCode;
    if (interrupted) return EXIT_INTERRUPTED;
  }
  let open = needed.filter((gate) => !gates.includes(gate));
  if (open.length) say(`Still needed by the changes, not run now: ${open.join(', ')}`);
  return status;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`test gate: ${error.message}\n${USAGE}\n`);
  process.exitCode = EXIT_USAGE;
}
