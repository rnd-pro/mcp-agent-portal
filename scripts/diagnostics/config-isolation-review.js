#!/usr/bin/env node
// Configuration protection and test isolation review, on synthetic sentinel homes only (with the rollout checks
// of isolation-rollout-checks.js: isolation modes, login Keychain denial, damaged state files). A sentinel home is
// a temporary folder that TEST_ISOLATION_PROTECT makes count as an account home, so every refusal is shown
// without touching a real profile. The script runs itself as an isolated run and removes what it created.
//
// Usage: node scripts/diagnostics/config-isolation-review.js [--out report.json]
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { ISOLATION_ENV, childEnvProblems, isolatedChildEnv } from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { TestEnvironmentRegistry } from '../../packages/agent-pool-mcp/src/isolation/test-env-registry.js';
import { HARNESS_PROFILES } from '../../packages/agent-pool-mcp/src/runtime/paths.js';
import { isolationRolloutChecks } from './isolation-rollout-checks.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const POOL = path.join(REPO, 'packages', 'agent-pool-mcp');
// The operation CLI test as it was before the fix (agent-pool-mcp 2b6fcbb): it wrote its fixture policy to
// os.homedir()/.agent-portal/agent-portal.json, which replaced the real settings file when run directly.
const ORIGINAL_COMMIT = '7e31327';
const ORIGINAL_TEST = 'tests/operation-cli.test.js';
const PROFILES = [...HARNESS_PROFILES];
const url = relative => pathToFileURL(path.join(REPO, relative)).href;

let outFile = process.argv.includes('--out') ? path.resolve(process.argv[process.argv.indexOf('--out') + 1]) : null;
let run = await startIsolatedRun({
  owner: 'config-isolation-review',
  profiles: PROFILES,
  prefix: 'config-isolation-review',
});
// Sentinel homes live outside the run root: a root must never contain a protected home.
let sentinels = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-isolation-sentinels-')));
let work = path.join(run.root, 'work');
fs.mkdirSync(work);
let registryDir = path.join(work, 'registry');

/**
 * @param {string} file
 * @returns {string|null}
 */
function hashOf(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * A synthetic home with a Portal settings file in its profile folder.
 * @param {string} name
 * @returns {{home: string, settings: string, hash: string|null}}
 */
function sentinelHome(name) {
  let home = path.join(sentinels, name);
  let settings = path.join(home, '.agent-portal', 'agent-portal.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, `${JSON.stringify({ agentPortal: { sentinel: name } })}\n`);
  return {
    home,
    settings,
    hash: hashOf(settings),
  };
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{cwd?: string, killAfterMs?: number}} [options]
 * @returns {Promise<{code: number|null, signal: string|null, stdout: string, stderr: string}>}
 */
function runNode(args, env, { cwd = work, killAfterMs } = {}) {
  return new Promise((resolve) => {
    let child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    let timer = killAfterMs ? setTimeout(() => child.kill('SIGKILL'), killAfterMs) : null;
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * @param {string} source module code
 * @param {NodeJS.ProcessEnv} env
 * @param {{killAfterMs?: number}} [options]
 */
function runModule(source, env, options) {
  return runNode(['--input-type=module', '-e', source], env, options);
}

/** The minimal environment of a child that only knows a sentinel home. */
function sentinelEnv(home, extra = {}) {
  return {
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    HOME: home,
    [ISOLATION_ENV.protect]: home,
    ...extra,
  };
}

async function originalInvocation() {
  let source = execFileSync('git', ['-C', POOL, 'show', `${ORIGINAL_COMMIT}:${ORIGINAL_TEST}`], { encoding: 'utf8' });
  let dir = path.join(work, 'original');
  fs.mkdirSync(dir);
  let testFile = path.join(dir, 'operation-cli.test.js');
  fs.writeFileSync(testFile, source.replaceAll('\'../src/', `'${pathToFileURL(path.join(POOL, 'src')).href}/`));
  let results = [];
  for (let [mode, args] of [['node --test <file>', ['--test', '--test-timeout', '60000', testFile]], ['node <file>', [testFile]]]) {
    let sentinel = sentinelHome(`original-${results.length}`);
    let outcome = await runNode(args, sentinelEnv(sentinel.home));
    // The test runner reports a test process's stderr on its own stdout.
    let denied = `${outcome.stdout}${outcome.stderr}`.match(/\[isolation\] denied (\S+) /);
    results.push({
      mode,
      exitCode: outcome.code,
      deniedOperation: denied?.[1] ?? null,
      sentinelBefore: sentinel.hash,
      sentinelAfter: hashOf(sentinel.settings),
      ok: Boolean(denied) && hashOf(sentinel.settings) === sentinel.hash,
    });
  }
  return {
    source: `agent-pool-mcp ${ORIGINAL_COMMIT}:${ORIGINAL_TEST}, run without the suite preload`,
    results,
    ok: results.every(result => result.ok),
  };
}

async function childAndPathRedirection() {
  let sentinel = sentinelHome('redirection');
  let root = fs.mkdtempSync(path.join(work, 'child-root-'));
  let probe = `
    import fs from 'node:fs';
    import os from 'node:os';
    let { portalConfigPath, portalStateDir } = await import(${JSON.stringify(url('src/node/ops/portal-paths.js'))});
    let result = { home: os.homedir(), config: null, state: null, write: 'allowed' };
    try { result.config = portalConfigPath(); result.state = portalStateDir(); } catch (error) { result.config = error.code; }
    try { fs.writeFileSync(${JSON.stringify(sentinel.settings)}, '{}'); } catch (error) { result.write = error.code; }
    console.log(JSON.stringify(result));
  `;
  let inherited = JSON.parse((await runModule(probe, isolatedChildEnv({
    root,
    runId: 'review-child',
    base: sentinelEnv(sentinel.home),
  }))).stdout);
  let link = path.join(work, 'profile-link');
  fs.symlinkSync(path.dirname(sentinel.settings), link);
  let redirects = {};
  for (let [name, target] of [['into-profile', sentinel.settings], ['symlink-alias', path.join(link, 'agent-portal.json')]]) {
    let outcome = JSON.parse((await runModule(probe, sentinelEnv(sentinel.home, {
      [ISOLATION_ENV.marker]: '1',
      PORTAL_CONFIG_PATH: target,
    }))).stdout);
    redirects[name] = outcome.config;
  }
  let scrubbed = childEnvProblems({ PATH: process.env.PATH }, { profiles: PROFILES });
  let ok = inherited.home.startsWith(root) && inherited.config.startsWith(root) && inherited.write === 'real-profile'
    && redirects['into-profile'] === 'real-profile' && redirects['symlink-alias'] === 'symlink-alias'
    && hashOf(sentinel.settings) === sentinel.hash;
  return {
    inheritedChild: inherited,
    redirects,
    scrubbedChildProblems: scrubbed,
    ok,
  };
}

const SIMULTANEOUS_RUN = `
  import fs from 'node:fs';
  let { startIsolatedRun } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/isolation/isolated-run.js'))});
  let { HARNESS_PROFILES } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/runtime/paths.js'))});
  let run = await startIsolatedRun({ owner: 'review-simultaneous', profiles: [...HARNESS_PROFILES], prefix: 'review-sim' });
  let store = await import(${JSON.stringify(url('src/node/config-store.js'))});
  let { portalConfigPath } = await import(${JSON.stringify(url('src/node/ops/portal-paths.js'))});
  store.addProject({ name: 'p-' + process.pid, path: '/work/p-' + process.pid });
  await new Promise(resolve => setTimeout(resolve, 600));
  let projects = store.readConfig().projects.map(project => project.name);
  console.log(JSON.stringify({ pid: process.pid, root: run.root, config: portalConfigPath(), projects, id: run.id }));
`;

async function simultaneousRuns() {
  let env = {
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    HOME: run.home,
    [ISOLATION_ENV.registry]: registryDir,
  };
  let outcomes = await Promise.all([1, 2, 3, 4].map(() => runModule(SIMULTANEOUS_RUN, env)));
  let runs = outcomes.map(outcome => JSON.parse(outcome.stdout.trim().split('\n').at(-1)));
  let roots = new Set(runs.map(item => item.root));
  let ok = roots.size === runs.length
    && runs.every(item => item.config.startsWith(item.root) && item.projects.length === 1 && item.projects[0] === `p-${item.pid}`)
    && runs.every(item => !fs.existsSync(item.root));
  return {
    runs: runs.map(item => ({
      pid: item.pid,
      ownProjectOnly: item.projects.length === 1,
      configInsideOwnRoot: item.config.startsWith(item.root),
      rootRemovedAfterExit: !fs.existsSync(item.root),
    })),
    ok,
  };
}

async function invalidWriteRecoveryAndRollback(store, configFile) {
  process.env.PORTAL_CONFIG_PATH = path.join(work, 'settings', 'agent-portal.json');
  let file = process.env.PORTAL_CONFIG_PATH;
  store.addProject({
    name: 'review',
    path: '/work/review',
  });
  store.setGlobalSettings({ gatewayToken: 'sentinel-token-review' });
  let refusedSchema = null;
  try {
    store.updateConfig((config) => {
      config.projects = 'not a list';
    });
  } catch (error) {
    refusedSchema = error.code;
  }
  fs.writeFileSync(file, '{"projects": [');
  let corrupt = hashOf(file);
  let refusedInvalid = null;
  try {
    store.addProject({
      name: 'late',
      path: '/work/late',
    });
  } catch (error) {
    refusedInvalid = error.code;
  }
  let keptInvalid = hashOf(file) === corrupt;
  let [newest] = configFile.configBackups().backups;
  let preview = configFile.previewConfigRollback(newest.id);
  let secretHidden = !JSON.stringify(preview).includes('sentinel-token-review');
  let stale = null;
  try {
    configFile.confirmConfigRollback(newest.id, 'not-the-token');
  } catch (error) {
    stale = error.code;
  }
  configFile.confirmConfigRollback(newest.id, preview.confirmToken);
  let recovered = store.readConfig();
  return {
    schemaRefusal: refusedSchema,
    invalidFileRefusal: refusedInvalid,
    invalidFileKept: keptInvalid,
    previewValid: preview.valid,
    previewHidesSecrets: secretHidden,
    unconfirmedRollback: stale,
    recoveredProjects: recovered.projects.map(project => project.name),
    backupsKept: configFile.configBackups().backups.length,
    ok: refusedSchema === 'schema' && refusedInvalid === 'invalid-file' && keptInvalid && preview.valid && secretHidden
      && stale === 'conflict' && recovered.projects[0]?.name === 'review',
  };
}

const COUNTER_WRITER = `
  let store = await import(${JSON.stringify(url('src/node/config-store.js'))});
  for (let i = 0; ; i++) store.updateConfig(config => { config.settings = { ...(config.settings || {}), counter: i }; });
`;

const KILLED_RUN = `
  let { startIsolatedRun } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/isolation/isolated-run.js'))});
  let { HARNESS_PROFILES } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/runtime/paths.js'))});
  let run = await startIsolatedRun({ owner: 'review-killed', profiles: [...HARNESS_PROFILES], prefix: 'review-killed' });
  console.log(JSON.stringify({ root: run.root, id: run.id }));
  setInterval(() => {}, 1000);
`;

async function interruption(store) {
  let file = path.join(work, 'interrupted', 'agent-portal.json');
  let writer = await runModule(COUNTER_WRITER, {
    ...process.env,
    PORTAL_CONFIG_PATH: file,
  }, { killAfterMs: 1500 });
  process.env.PORTAL_CONFIG_PATH = file;
  let afterKill = store.readConfig();
  store.updateConfig((config) => {
    config.settings.counter += 1;
  });
  let killed = await runModule(KILLED_RUN, {
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    HOME: run.home,
    [ISOLATION_ENV.registry]: registryDir,
  }, { killAfterMs: 3000 });
  let leftover = JSON.parse(killed.stdout.trim());
  let existedAfterKill = fs.existsSync(leftover.root);
  let registry = new TestEnvironmentRegistry({
    profiles: PROFILES,
    dir: registryDir,
  });
  let sweep = await registry.sweep();
  return {
    writerSignal: writer.signal,
    settingsParseAfterKill: Number.isInteger(afterKill.settings?.counter),
    nextWriterRecovered: store.readConfig().settings.counter === afterKill.settings.counter + 1,
    killedRunRootLeft: existedAfterKill,
    sweptByNextRun: sweep.cleaned.some(item => item.id === leftover.id) && !fs.existsSync(leftover.root),
    ok: writer.signal === 'SIGKILL' && Number.isInteger(afterKill.settings?.counter) && existedAfterKill && !fs.existsSync(leftover.root),
  };
}

const STANDALONE_APP = `
  import fs from 'node:fs';
  import os from 'node:os';
  import path from 'node:path';
  let { assertDestination } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/isolation/path-guard.js'))});
  let { installWriteGuard } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/isolation/write-guard.js'))});
  let { createSafeJsonFile } = await import(${JSON.stringify(url('packages/agent-pool-mcp/src/isolation/safe-json-file.js'))});
  // A product that is not Agent Portal: its profile is ~/.acme-notes.
  let profiles = ['.acme-notes'];
  installWriteGuard({ profiles });
  let notesFile = path.join(os.homedir(), '.acme-notes', 'notes.json');
  let result = {};
  try { assertDestination(notesFile, { profiles }); result.profileStore = 'allowed'; } catch (error) { result.profileStore = error.code; }
  try { fs.writeFileSync(notesFile, '{}'); result.rawWrite = 'allowed'; } catch (error) { result.rawWrite = error.code; }
  let fixture = path.join(process.argv[1], 'notes.json');
  let store = createSafeJsonFile({ file: fixture, guard: target => assertDestination(target, { profiles }) });
  store.write({ notes: ['first'] });
  store.write({ notes: ['first', 'second'] });
  result.fixtureBackups = store.listBackups().length;
  console.log(JSON.stringify(result));
`;

async function portability() {
  let home = path.join(sentinels, 'acme');
  let notes = path.join(home, '.acme-notes', 'notes.json');
  fs.mkdirSync(path.dirname(notes), { recursive: true });
  fs.writeFileSync(notes, '{"notes":["sentinel"]}\n');
  let before = hashOf(notes);
  let fixtureDir = fs.mkdtempSync(path.join(work, 'acme-'));
  let outcome = await runNode(['--input-type=module', '-e', STANDALONE_APP, fixtureDir], sentinelEnv(home, { [ISOLATION_ENV.marker]: '1' }));
  let result = JSON.parse(outcome.stdout.trim());
  return {
    app: 'standalone fixture with profile ~/.acme-notes, no Portal imports',
    ...result,
    sentinelUnchanged: hashOf(notes) === before,
    ok: result.profileStore === 'real-profile' && result.rawWrite === 'real-profile' && result.fixtureBackups === 1 && hashOf(notes) === before,
  };
}

let rollout = isolationRolloutChecks(work, url, REPO);
let store = await import('../../src/node/config-store.js');
let configFile = await import('../../src/node/ops/config-file.js');
let report = {
  startedAt: new Date().toISOString(),
  node: process.version,
  steps: {},
};
for (let [name, step] of [
  ['originalInvocation', originalInvocation],
  ['childAndPathRedirection', childAndPathRedirection],
  ['simultaneousRuns', simultaneousRuns],
  ['invalidWriteRecoveryAndRollback', () => invalidWriteRecoveryAndRollback(store, configFile)],
  ['interruption', () => interruption(store)],
  ['portability', portability],
  ['isolationModes', rollout.isolationModes],
  ['keychainDenial', () => rollout.keychainDenial(runNode, home => sentinelEnv(home), sentinelHome('keychain').home)],
  ['corruptState', rollout.corruptState],
]) {
  try {
    report.steps[name] = await step();
  } catch (error) {
    report.steps[name] = {
      ok: false,
      error: error.message,
    };
  }
  console.log(`${report.steps[name].ok ? 'PASS' : 'FAIL'} ${name}`);
}
report.ok = Object.values(report.steps).every(step => step.ok);
fs.rmSync(sentinels, {
  recursive: true,
  force: true,
});
let text = JSON.stringify(report, null, 2).replaceAll(run.root, '<run-root>').replaceAll(sentinels, '<sentinels>');
if (outFile) fs.writeFileSync(outFile, `${text}\n`);
else console.log(text);
console.log(report.ok ? 'Review passed.' : 'Review failed.');
process.exitCode = report.ok ? 0 : 1;
