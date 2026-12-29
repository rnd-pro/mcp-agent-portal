// A small Git repository with its own npm scripts for the test gate, an operation ledger of its own, and a file outside
// the repository where every started suite leaves a line.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = fileURLToPath(new URL('../../../scripts/test-gate.js', import.meta.url));
const POOL = fileURLToPath(new URL('../../../packages/agent-pool-mcp/src/operations/cli.js', import.meta.url));
const BROWSER_STUB = new URL('./managed-browser-stub.js', import.meta.url).href;
export const SECRET = 'fixture-secret-value';

const SIGNALS = {
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

const NOTE = `import fs from 'node:fs';
export let note = (name) => fs.appendFileSync(process.env.FIXTURE_RUNS, name + '\\n');
export let flag = (name) => fs.existsSync(process.env.FIXTURE_FLAGS + '/' + name);
`;

const FILES = {
  '.gitignore': 'node_modules/\ndist/\n',
  'package-lock.json': '{}\n',
  'package.json': JSON.stringify({
    name: 'gate-fixture',
    type: 'module',
    scripts: {
      build: 'node scripts/build.js',
      'test:unit': 'node --test --test-concurrency 2 test/unit/*.test.js',
      'test:integration': 'node --test test/integration/*.test.js',
      'test:audit': 'node scripts/audit.js && npm run types',
      types: 'node scripts/types.js',
      'test:browser': 'npm run build && node --test test/browser/*.test.js',
    },
  }),
  'source.js': 'export let value = 1;\n',
  'note.js': NOTE,
  'scripts/build.js': 'import { note } from \'../note.js\'; note(\'build\');\n',
  'scripts/audit.js': 'import { note } from \'../note.js\'; note(\'audit\');\n',
  'scripts/types.js': 'import { note } from \'../note.js\'; note(\'types\');\n',
  'test/unit/one.test.js': `import { describe, it } from 'node:test';
import { flag, note } from '../../note.js';
note('unit');
console.log(process.env.FIXTURE_SECRET);
it('passes', () => {});
it('follows the flag', () => { if (flag('fail')) throw new Error('details ' + process.env.FIXTURE_SECRET); });
it('is slow on request', async () => {
  if (!flag('slow')) return;
  note('slow ' + process.pid);
  await new Promise((resolve) => { let timer = setInterval(() => { if (!flag('slow')) { clearInterval(timer); resolve(); } }, 50); });
});
it('waits for work', { todo: true }, () => { throw new Error('not yet'); });
describe('needs another system', { skip: 'not here' }, () => { it('never runs', () => {}); });
`,
  'test/unit/two.test.js': `import { it } from 'node:test';
it('passes too', () => {});
it('is left out', { skip: true }, () => {});
`,
  'test/integration/three.test.js': `import { it } from 'node:test';
import { note } from '../../note.js';
note('integration');
it('works together', () => {});
`,
  'test/browser/support/shared.js': `import { it } from 'node:test';
export let define = () => it('shows a page', () => {});
`,
  'test/browser/five.test.js': `import { define } from './support/shared.js';
define();
`,
  'test/browser/four.test.js': `import { note } from '../../note.js';
note('browser');
import { define } from './support/shared.js';
define();
`,
};

/** @param {number} pid */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @template T
 * @param {() => T} check
 * @returns {Promise<T>}
 */
export async function until(check) {
  for (let end = Date.now() + 20_000; Date.now() < end;) {
    let value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('condition not met in time');
}

/** @param {{after: (fn: () => Promise<void>) => void}} test the test that owns it */
export function createGateFixture(test) {
  let folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-gate-')));
  let root = path.join(folder, 'repository');
  let runs = path.join(folder, 'runs');
  let flags = path.join(folder, 'flags');
  let config = path.join(folder, 'agent-portal.json');
  let records = path.join(root, '.git', 'test-gate');
  let started = [];
  fs.mkdirSync(flags);
  fs.writeFileSync(runs, '');
  fs.writeFileSync(config, JSON.stringify({ agentPortal: { hostResources: { heartbeatMs: 500, rampMs: 0 } } }));

  let git = (args, cwd = root) => execFileSync('git', [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'protocol.file.allow=always',
    ...args,
  ], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  let write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  let commit = (files) => {
    for (let [file, text] of Object.entries(files)) write(file, text);
    git(['add', '--all']);
    git(['commit', '--quiet', '-m', 'change']);
  };
  fs.mkdirSync(root);
  git(['init', '--quiet', '-b', 'main']);
  commit(FILES);
  write('node_modules/.package-lock.json', '{}\n');

  let env = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${BROWSER_STUB}`.trim(),
    PORTAL_CONFIG_PATH: config,
    AGENT_POOL_LEDGER_DIR: path.join(folder, 'ledger'),
    AGENT_POOL_INJECTED_SIGNALS: JSON.stringify(SIGNALS),
    FIXTURE_RUNS: runs,
    FIXTURE_FLAGS: flags,
    FIXTURE_SECRET: SECRET,
  };

  /**
   * @param {string[]} args
   * @param {{env?: NodeJS.ProcessEnv, signals?: object, cwd?: string}} [options]
   */
  let start = (args, options = {}) => {
    let child = spawn(process.execPath, [GATE, ...args, '--base', 'main'], {
      cwd: options.cwd ?? root,
      env: {
        ...env,
        ...options.env,
        ...(options.signals ? { AGENT_POOL_INJECTED_SIGNALS: JSON.stringify({ ...SIGNALS, ...options.signals }) } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    started.push(child.pid);
    let call = {
      child,
      output: '',
      done: new Promise((resolve) => child.once('close', (code) => resolve({
        code,
        output: call.output,
      }))),
    };
    for (let stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { call.output += text; });
    return call;
  };

  let storedRuns = () => fs.readdirSync(records).filter((name) => /^\d/.test(name)).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(records, name, 'record.json'), 'utf8')));

  test.after(async () => {
    fs.rmSync(flags, { recursive: true, force: true });
    for (let pid of started) if (isAlive(pid)) process.kill(pid, 'SIGTERM');
    await until(() => !started.some(isAlive));
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Keep the shared browser busy until the flag `busy` is gone. */
  let holdBrowser = () => {
    fs.writeFileSync(path.join(flags, 'busy'), '');
    let wait = `let timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(path.join(flags, 'busy'))})) clearInterval(timer); }, 30);`;
    let holder = spawn(process.execPath, [POOL, 'op', 'run', '--profile', 'browser', '--', process.execPath, '-e', wait], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    started.push(holder.pid);
    return new Promise((resolve) => holder.stderr.setEncoding('utf8').on('data', (text) => { if (text.includes('granted')) resolve(); }));
  };

  /** A second worktree with its own copy of the installed packages. */
  let addWorktree = () => {
    let other = path.join(folder, 'other');
    git(['worktree', 'add', '--quiet', '--detach', other]);
    fs.cpSync(path.join(root, 'node_modules'), path.join(other, 'node_modules'), { recursive: true });
    return other;
  };

  return {
    root,
    env,
    holdBrowser,
    addWorktree,
    folder,
    records,
    storedRuns,
    onlyRun: () => {
      let found = storedRuns();
      if (found.length !== 1) throw new Error(`${found.length} runs instead of one`);
      return found[0];
    },
    git,
    write,
    commit,
    start,
    gate: (args, options) => start(args, options).done,
    raise: (name) => fs.writeFileSync(path.join(flags, name), ''),
    lower: (name) => fs.rmSync(path.join(flags, name), { force: true }),
    /** @param {string} name */
    count: (name) => fs.readFileSync(runs, 'utf8').split('\n').filter((line) => line === name).length,
    order: () => fs.readFileSync(runs, 'utf8').split('\n').filter(Boolean),
    slowPids: () => fs.readFileSync(runs, 'utf8').split('\n').filter((line) => line.startsWith('slow ')).map((line) => Number(line.slice(5))),
  };
}
