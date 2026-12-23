// The technical context step of a code stage (Revision 6, 4E): Project Graph findings for the card's
// checkout at its working revision, before work (orient: skeleton of the scope, usages, deps and expand of
// its symbols) and after edits (check: deadcode, complexity and similar on the touched files, with each
// dead code lead checked against its real consumers). The step runs no model. Its record carries the
// revision it belongs to, the commands it ran and what they found; a record whose revision or scope no
// longer matches the checkout is stale and is run again. The Project Graph cache of a step goes to its own
// temporary directory (PROJECT_GRAPH_CACHE_DIR), never into the checkout.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../git-command.js';
import { findConsumers } from './consumers.js';
import { isSourceFile, scopePath } from './skeleton-focus.js';

const SESSION_SCRIPT = fileURLToPath(new URL('./graph-session.js', import.meta.url));
export const BUNDLED_PROJECT_GRAPH = fileURLToPath(new URL('../../../packages/project-graph-mcp/', import.meta.url));
export const PROJECT_GRAPH_CACHE_FILE = '.project-graph-cache.json';
const CONSUMER_CHECKS = 12;

/**
 * @typedef {object} TechnicalContextPolicy
 * @property {boolean} enabled
 * @property {ReadonlyArray<string>} orientStages stages that get the findings before work
 * @property {ReadonlyArray<string>} checkStages stages that get the checks of the touched files
 * @property {number} maxDirs directories scanned per step
 * @property {number} maxSymbols symbols followed with usages and deps
 * @property {number} timeoutSeconds
 * @property {number} complexityMin
 * @property {number} similarThreshold
 */

/** @type {TechnicalContextPolicy} */
export const TECHNICAL_CONTEXT_DEFAULTS = Object.freeze({
  enabled: true,
  orientStages: Object.freeze([
    'scope',
    'orchestrate',
    'execute',
  ]),
  checkStages: Object.freeze([
    'audit',
  ]),
  maxDirs: 4,
  maxSymbols: 12,
  timeoutSeconds: 60,
  complexityMin: 10,
  similarThreshold: 80,
});

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Identify the bundled analyzer by its source bytes, including in desktop copies without Git metadata.
 * An unreadable bundle cannot authorize reuse of a previous result.
 *
 * @returns {Promise<string|null>}
 */
async function analyzerRevision() {
  let pending = ['src', 'vendor'];
  let files = ['package.json'];
  try {
    while (pending.length) {
      let directory = pending.pop();
      let entries = await fs.readdir(path.join(BUNDLED_PROJECT_GRAPH, directory), { withFileTypes: true });
      for (let entry of entries) {
        let relative = path.join(directory, entry.name);
        if (entry.isDirectory()) pending.push(relative);
        else if (entry.isFile()) files.push(relative);
      }
    }
    files.sort();
    let digest = crypto.createHash('sha256');
    for (let file of files) {
      let body = await fs.readFile(path.join(BUNDLED_PROJECT_GRAPH, file));
      digest.update(JSON.stringify([file, body.length])).update(body);
    }
    return digest.digest('hex');
  } catch {
    return null;
  }
}

/**
 * The revision the findings belong to: HEAD, plus a digest of the uncommitted changes when the tree is
 * dirty (tracked diff and untracked file contents).
 *
 * @param {string} checkout
 * @returns {Promise<{sha: string, dirty: boolean, digest: string|null, key: string}|null>} null outside git
 */
export async function workingRevision(checkout) {
  let head = await git(['rev-parse', 'HEAD'], checkout, { timeout: 5000 });
  if (!head.ok) return null;
  let sha = head.stdout.trim();
  let status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], checkout, { timeout: 15_000 });
  if (!status.ok) return null;
  if (!status.stdout) {
    return {
      sha,
      dirty: false,
      digest: null,
      key: sha,
    };
  }
  let diff = await git(['diff', 'HEAD', '--no-ext-diff', '--binary'], checkout, { timeout: 30_000 });
  if (!diff.ok) return null;
  let untracked = status.stdout.split('\0')
    .filter(entry => entry.startsWith('?? ')).map(entry => entry.slice(3));
  let contents = await Promise.all(untracked.map(async file => {
    let location = path.join(checkout, file);
    try {
      let stat = await fs.lstat(location);
      let body = stat.isSymbolicLink() ? await fs.readlink(location) : await fs.readFile(location);
      return `${file}:${sha256(body)}`;
    } catch {
      return null;
    }
  }));
  if (contents.some(content => content === null)) return null;
  let nested = await dirtySubmoduleKeys(checkout, status.stdout);
  if (!nested) return null;
  let digest = sha256([status.stdout, diff.stdout, ...contents, ...nested].join('\0')).slice(0, 12);
  return {
    sha,
    dirty: true,
    digest,
    key: `${sha}+${digest}`,
  };
}

/**
 * The files changed in a checkout since `baseRef` (committed, staged, unstaged and untracked).
 *
 * @param {string} checkout
 * @param {string|null} baseRef
 * @returns {Promise<string[]>}
 */
export async function changedFiles(checkout, baseRef) {
  // A submodule pointer is another repository's change, not a file of this checkout.
  let diff = await git(['diff', '--name-only', '-z', '--no-renames', '--relative', '--ignore-submodules=all', baseRef || 'HEAD'], checkout, { timeout: 15_000 });
  let untracked = await git(['ls-files', '-z', '--others', '--exclude-standard'], checkout, { timeout: 15_000 });
  return [...new Set([diff, untracked].flatMap(result => (result.ok ? result.stdout.split('\0') : [])).filter(Boolean))];
}

/**
 * The content a branch carries since its fork point with the base: every file changed since `baseSha`, committed or not,
 * with a digest of its current bytes. Submodule content is measured from that fork point, so a moved base pin does not count.
 * Unlike workingRevision it does not move when that content is committed, so a review stays valid across several commits.
 *
 * @param {string} checkout
 * @param {string|null} baseSha
 * @returns {Promise<string|null>} null when the fork point cannot be resolved
 */
export async function workingContentRevision(checkout, baseSha) {
  let base = await git(['rev-parse', '--verify', '--quiet', `${baseSha}^{commit}`], checkout, { timeout: 5000 });
  if (!base.ok) return null;
  let baseRef = base.stdout.trim();
  let submodules = await changedSubmoduleDigests(checkout, baseRef);
  if (!submodules) return null;
  return contentRevision(await changedFiles(checkout, baseRef), file => path.join(checkout, file), submodules);
}

/**
 * @param {string[]} files
 * @param {(file: string) => string} locate where the bytes of a file are read
 * @param {string[]} [submodules] the digests of changedSubmoduleDigests; without any the revision covers the files alone
 * @returns {Promise<string>}
 */
export async function contentRevision(files, locate, submodules = []) {
  let digests = await Promise.all([...files].sort().map(file => fs.readFile(locate(file))
    .then(body => `${file}:${sha256(body)}`, () => `${file}:deleted`)));
  return sha256([...digests, ...submodules].join('\0')).slice(0, 12);
}

async function hasCheckout(dir) {
  return fs.access(path.join(dir, '.git')).then(() => true, () => false);
}

async function dirtySubmoduleKeys(checkout, statusOutput) {
  let names = statusOutput.split('\0').filter(entry => entry.length > 3).map(entry => entry.slice(3));
  let keys = await Promise.all(names.map(async name => {
    let dir = path.join(checkout, name);
    if (!await hasCheckout(dir)) return '';
    let inner = await workingRevision(dir);
    return inner ? `${name}:${inner.key}` : null;
  }));
  return keys.includes(null) ? null : keys.filter(Boolean);
}

/**
 * Each submodule changed since the fork point with `baseRef`, digested by its content since its pin.
 * @param {string} checkout
 * @param {string} baseRef
 * @returns {Promise<string[]|null>} null when a submodule's content cannot be read
 */
export async function changedSubmoduleDigests(checkout, baseRef) {
  let fork = await git(['merge-base', baseRef, 'HEAD'], checkout, { timeout: 5000 });
  if (!fork.ok && fork.code !== 1) return null;
  let raw = await git(['diff', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', fork.stdout.trim() || baseRef], checkout, { timeout: 15_000 });
  if (!raw.ok) return null;
  let records = raw.stdout.split('\0').filter(Boolean);
  let links = records.flatMap((record, index) => {
    let match = index % 2 === 0 && record.match(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) \S+$/);
    return match && (match[1] === '160000' || match[2] === '160000')
      ? [{ path: records[index + 1], basePin: /^0+$/.test(match[3]) ? null : match[3], pin: match[4] }]
      : [];
  });
  let digests = await Promise.all(links.map(link => submoduleDigest(checkout, link)));
  return digests.includes(null) ? null : digests;
}

async function submoduleDigest(checkout, { path: name, basePin, pin }) {
  let dir = path.join(checkout, name);
  if (!await hasCheckout(dir)) return `${name}:absent:${pin}`;
  if (!basePin) {
    let files = await git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], dir, { timeout: 15_000 });
    return files.ok ? `${name}:added:${await contentRevision(files.stdout.split('\0').filter(Boolean), file => path.join(dir, file))}` : null;
  }
  let inner = await workingContentRevision(dir, basePin);
  return inner ? `${name}:${inner}` : null;
}

/**
 * The scope of a step: source files and the directories to scan, relative to the checkout.
 *
 * @param {string} checkout
 * @param {string[]} entries files or directories (relative, absolute or globbed)
 * @param {number} maxDirs
 * @returns {Promise<{files: string[], dirs: string[]}>}
 */
export async function stepScope(checkout, entries, maxDirs) {
  let files = [];
  let dirs = [];
  for (let entry of entries) {
    let relative = scopePath(checkout, entry);
    if (!relative) continue;
    let stat = await fs.stat(path.join(checkout, relative)).catch(() => null);
    if (stat?.isDirectory()) {
      files.push(relative);
      dirs.push(relative);
    } else if (isSourceFile(relative)) {
      files.push(relative);
      if (stat) dirs.push(path.posix.dirname(relative));
    }
  }
  // A directory scan covers its subdirectories, so a directory under another scanned one is dropped.
  let unique = [...new Set(dirs)].sort();
  let outermost = unique.filter(dir => !unique.some(other => other !== dir && (other === '.' || dir.startsWith(`${other}/`))));
  return {
    files: [...new Set(files)].sort(),
    dirs: outermost.slice(0, maxDirs),
  };
}

/**
 * Run one graph session in its own process, with its cache in a temporary directory.
 *
 * @param {string} checkout
 * @param {object} request orient and check parts of the session request
 * @param {object} options
 * @param {number} options.timeoutSeconds
 * @param {string} [options.packageDir]
 * @returns {Promise<{commands: object[], orient: object[]|null, check: object|null, pid: number|null, error: string|null}>}
 */
export async function runGraphSession(checkout, request, { timeoutSeconds, packageDir = BUNDLED_PROJECT_GRAPH }) {
  let workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-project-graph-'));
  let requestPath = path.join(workDir, 'request.json');
  let outputPath = path.join(workDir, 'output.json');
  let pid = null;
  let error = null;
  try {
    await fs.writeFile(requestPath, JSON.stringify({
      ...request,
      packageDir,
      root: checkout,
      outputPath,
    }));
    let exit = await new Promise((resolve) => {
      let child = spawn(process.execPath, [SESSION_SCRIPT, requestPath, `--workspace=${checkout}`], {
        cwd: checkout,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          PROJECT_GRAPH_CACHE_DIR: workDir,
        },
      });
      pid = child.pid ?? null;
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-2000);
      });
      let timer = setTimeout(() => child.kill('SIGKILL'), timeoutSeconds * 1000);
      child.on('error', (spawnError) => {
        clearTimeout(timer);
        resolve({ code: null, stderr: spawnError.message });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stderr });
      });
    });
    let output = await fs.readFile(outputPath, 'utf-8').then(JSON.parse, () => null);
    if (!output) {
      error = exit.signal === 'SIGKILL'
        ? `Project Graph session stopped after ${timeoutSeconds} s`
        : `Project Graph session failed (exit ${exit.code}): ${String(exit.stderr).trim().split('\n').at(-1) ?? ''}`;
    }
    return {
      commands: output?.commands ?? [],
      orient: output?.orient ?? null,
      check: output?.check ?? null,
      pid,
      error,
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Each dead code lead checked against its real consumers: an export counts consumers in other files,
 * anything else every consumer.
 *
 * @param {string} checkout
 * @param {object[]} deadcode
 * @returns {Promise<{verified: object[], commands: object[]}>}
 */
async function verifyDeadCode(checkout, deadcode) {
  let verified = [];
  let commands = [];
  for (let item of deadcode.slice(0, CONSUMER_CHECKS)) {
    let found = await findConsumers(checkout, item.name, {
      file: item.file,
      line: item.line,
    });
    if (!found) continue;
    commands.push({ command: found.command, ok: true });
    let used = item.type === 'export' ? found.external : found.count;
    verified.push({
      name: item.name,
      type: item.type,
      file: item.file,
      line: item.line,
      verdict: used > 0 ? 'used' : 'unused',
      kinds: found.kinds,
      consumers: found.consumers,
    });
  }
  return { verified, commands };
}

/**
 * Consumers of the focus symbols, which `usages` misses for functions, methods, tests and .mjs.
 *
 * @param {string} checkout
 * @param {object[]} orient
 * @returns {Promise<{consumers: object[], commands: object[]}>}
 */
async function focusConsumers(checkout, orient) {
  let consumers = [];
  let commands = [];
  let symbols = orient.flatMap(dir => dir.symbols).slice(0, CONSUMER_CHECKS);
  for (let symbol of symbols) {
    let found = await findConsumers(checkout, symbol.name, {
      file: symbol.file,
      line: symbol.line,
    });
    if (!found) continue;
    commands.push({ command: found.command, ok: true });
    consumers.push({
      symbol: symbol.name,
      count: found.count,
      kinds: found.kinds,
      consumers: found.consumers,
    });
  }
  return { consumers, commands };
}

/**
 * Names in the task text that the findings should expand: identifiers of the scope that the task names.
 *
 * @param {string} text
 * @returns {string[]}
 */
function namedIdentifiers(text) {
  return [...new Set(String(text || '').match(/[A-Za-z_$][\w$]{3,}/g) ?? [])].slice(0, 200);
}

/**
 * The technical context of one stage run: reused while its revision and scope match the checkout, else
 * run again.
 *
 * @param {object} input
 * @param {'orient'|'check'} input.phase
 * @param {string} input.checkout the card's checkout or worktree
 * @param {string[]} [input.entries] orient: the card's file scope
 * @param {string|null} [input.baseRef] check: the revision the work started from
 * @param {string} [input.taskText] title, body and acceptance of the task
 * @param {object|null} [input.previous] the card's last record of this phase
 * @param {TechnicalContextPolicy} [input.policy]
 * @param {(checkout: string, request: object, options: object) => Promise<object>} [input.runSession]
 * @param {() => number} [input.now]
 * @returns {Promise<object>} the record
 */
export async function prepareTechnicalContext({
  phase,
  checkout,
  entries = [],
  baseRef = null,
  taskText = '',
  previous = null,
  policy = TECHNICAL_CONTEXT_DEFAULTS,
  runSession = runGraphSession,
  now = Date.now,
}) {
  let started = now();
  let base = {
    phase,
    checkout,
    at: started,
  };
  let revision = await workingRevision(checkout);
  if (!revision) return { ...base, skipped: 'not_a_git_checkout' };
  let scopeEntries = phase === 'check' ? await changedFiles(checkout, baseRef) : entries;
  let scope = await stepScope(checkout, scopeEntries, policy.maxDirs);
  if (phase === 'check') scope.files = scope.files.filter(file => isSourceFile(file));
  if (!scope.dirs.length) {
    return { ...base, revision, skipped: phase === 'check' ? 'no_changed_source_files' : 'no_file_scope' };
  }
  let analyzer = await analyzerRevision();
  let key = sha256(JSON.stringify([
    phase, revision.key, scope.dirs, scope.files, baseRef, analyzer,
  ])).slice(0, 16);
  if (analyzer && previous?.key === key && !previous.error) {
    return {
      ...previous,
      refreshed: false,
      reusedAt: started,
    };
  }
  let request = phase === 'check'
    ? {
      check: {
        dirs: scope.dirs,
        files: scope.files,
        complexityMin: policy.complexityMin,
        similarThreshold: policy.similarThreshold,
      },
    }
    : {
      orient: {
        dirs: scope.dirs,
        files: scope.files,
        expand: namedIdentifiers(taskText),
        maxSymbols: policy.maxSymbols,
      },
    };
  let session = await runSession(checkout, request, {
    timeoutSeconds: policy.timeoutSeconds,
  });
  /**
   * @type {typeof base & {
   *   revision: typeof revision, analyzer: typeof analyzer, key: string, baseRef: typeof baseRef,
   *   scope: typeof scope, refreshed: boolean, staleRevision: string|null,
   *   pid: typeof session.pid, commands: typeof session.commands, error: typeof session.error,
   *   check?: typeof session.check, orient?: typeof session.orient, consumers?: object[], ms?: number
   * }}
   */
  let record = {
    ...base,
    revision,
    analyzer,
    key,
    baseRef: phase === 'check' ? baseRef : null,
    scope,
    refreshed: true,
    staleRevision: previous?.revision && previous.revision.key !== revision.key ? previous.revision.key : null,
    pid: session.pid,
    commands: session.commands,
    error: session.error,
  };
  if (phase === 'check' && session.check) {
    let { verified, commands } = await verifyDeadCode(checkout, session.check.deadcode);
    record.check = {
      ...session.check,
      deadcode: verified,
    };
    record.commands = [...record.commands, ...commands];
  }
  if (phase === 'orient' && session.orient) {
    let { consumers, commands } = await focusConsumers(checkout, session.orient);
    record.orient = session.orient;
    record.consumers = consumers;
    record.commands = [...record.commands, ...commands];
  }
  record.ms = now() - started;
  return record;
}
