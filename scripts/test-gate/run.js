// The run of one gate inside its operation: the suites one after another, their logs and the record.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readContent } from './content.js';
import { suitesOf } from './suites.js';

export const EXIT_INTERRUPTED = 130;
export const EXIT_CHANGED = 3;
/** The operation stops what is left of its processes after this one has ended. */
const STOP_GRACE_MS = 3000;
const REPORTER = fileURLToPath(new URL('./reporter.js', import.meta.url));
/** What a caller may have set for its own Node.js process or review, which must not change a run. */
const DROPPED_VARIABLES = /^(NODE_(OPTIONS|PATH|ENV|TEST_CONTEXT|V8_COVERAGE)|GIT_.*|PORTAL_UI_CYCLE|AGENT_PORTAL_DEMO_MODE|AGENT_POOL_(PROVIDERS|MODEL_ROUTING)|\w+_SCREENSHOTS)$/;

/** @param {string} root */
function suiteEnvironment(root) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !DROPPED_VARIABLES.test(name))),
    PATH: [path.dirname(process.execPath), path.join(root, 'node_modules', '.bin'), process.env.PATH].join(path.delimiter),
  };
}

/** @param {string} file */
function readReport(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {import('./suites.js').Command} command
 * @param {any} report
 * @param {string} root
 * @returns {string|null} why a test command that reported success is no complete pass
 */
function testProblem(command, report, root) {
  if (!report) return 'the test run was cut off';
  let seen = new Set(report.files);
  let missing = command.files.filter((file) => !seen.has(path.join(root, file)));
  if (missing.length) return `no result of ${missing.slice(0, 3).join(', ')}`;
  if (report.counts.fail) return 'tests failed';
  return report.counts.pass ? null : 'no test was run';
}

/**
 * @param {object} options
 * @param {string} options.root
 * @param {import('./records.js').GateRecords} options.records
 * @param {string} options.gate
 * @param {string[]} options.files
 * @param {string} options.operation
 * @param {string} options.key content key the caller expects
 * @param {string} options.environment hash of the environment of the caller
 * @param {string} options.caller
 * @returns {Promise<number>} exit status
 */
export async function runGate({ root, records, gate, files, operation, key, environment, caller }) {
  let suites = suitesOf(root, gate, files);
  let testFiles = suites.flatMap(({ commands }) => commands.flatMap((command) => command.files));
  let subject = {
    gate,
    files: testFiles,
    environment,
  };
  let content = await readContent(root, subject);
  // The checkout can change while the operation waits; a result of the new content must not carry the old name.
  if (content.key !== key) return EXIT_CHANGED;
  // An equal run can end between the look of the caller at the records and the start of this one.
  let equal = records.list().find((record) => record.operation === operation && record.key === key && record.outcome !== 'running');
  if (equal) return equal.exitCode ?? 1;

  let before = records.endedIds();
  let id = records.create();
  let folder = records.runFolder(id);
  /** @type {import('./records.js').RunRecord} */
  let record = {
    id,
    key: content.key,
    operation,
    caller,
    before,
    gate,
    files,
    commit: content.commit,
    unknown: content.unknown,
    outcome: 'running',
    exitCode: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    planned: suites.map(({ name }) => name),
    suites: [],
  };
  records.write(record);

  let end = (outcome, exitCode) => {
    Object.assign(record, {
      outcome,
      exitCode,
      endedAt: new Date().toISOString(),
    });
    records.write(record);
    return exitCode;
  };
  let child = null;
  let interrupted = false;
  let interrupt = () => {
    if (interrupted) return;
    interrupted = true;
    end('interrupted', EXIT_INTERRUPTED);
    child?.kill('SIGTERM');
    setTimeout(() => process.exit(EXIT_INTERRUPTED), STOP_GRACE_MS).unref();
  };
  for (let signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, interrupt);

  let env = suiteEnvironment(root);
  let start = (args, log) => new Promise((resolve) => {
    child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ['ignore', log, log],
    });
    child.once('error', () => resolve(127));
    child.once('close', (code) => resolve(code ?? 1));
  });
  let named = ({ name, file }) => file && file !== name ? `${path.relative(root, file)}: ${name}` : path.relative(root, name);

  for (let { name, commands } of suites) {
    let logName = `${name.replace(/\W+/g, '-')}.log`;
    let log = fs.openSync(path.join(folder, logName), 'a', 0o600);
    /** @type {import('./records.js').SuiteRecord} */
    let suite = {
      name,
      passed: false,
      exitCode: null,
      counts: null,
      skippedSuites: [],
      failures: [],
      problem: null,
      startedAt: new Date().toISOString(),
      endedAt: '',
      log: logName,
    };
    for (let command of commands) {
      let reportFile = path.join(folder, 'report.json');
      let args = command.test ? [
        '--test-reporter',
        'spec',
        '--test-reporter-destination',
        'stdout',
        '--test-reporter',
        REPORTER,
        '--test-reporter-destination',
        reportFile,
        ...command.args,
        ...command.files,
      ] : command.args;
      suite.exitCode = await start(args, log);
      if (interrupted) break;
      if (command.test) {
        let report = readReport(reportFile);
        fs.rmSync(reportFile, { force: true });
        suite.counts = report?.counts ?? null;
        suite.skippedSuites = (report?.skippedSuites ?? []).map(named);
        suite.failures = (report?.failures ?? []).map(named);
        suite.problem = testProblem(command, report, root);
      }
      if (suite.exitCode !== 0) suite.problem ??= `exit ${suite.exitCode}`;
      if (suite.problem) break;
    }
    fs.closeSync(log);
    if (interrupted) return EXIT_INTERRUPTED;
    suite.passed = suite.problem === null;
    suite.endedAt = new Date().toISOString();
    record.suites.push(suite);
    records.write(record);
  }

  let after = await readContent(root, subject);
  if (after.key !== record.key) record.unknown = [...record.unknown, 'the content changed during the run'];
  else record.unknown = [...new Set([...record.unknown, ...after.unknown])];
  if (interrupted) return EXIT_INTERRUPTED;
  return record.suites.every(({ passed }) => passed) ? end('passed', 0) : end('failed', 1);
}
