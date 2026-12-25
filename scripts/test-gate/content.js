// What a gate result stands for: the content the tests see. Only a run whose content is fully known can be reused.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { HARNESS_CLEAR_VARIABLES } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { RUNNING_PORTAL_VARIABLES } from '../../test/setup/running-portal.js';

/** Variables of the caller that reach the tests and can change their result. */
const KEY_VARIABLES = /^(AGENT_.*|PORTAL_.*|CHROME_PATH|LANG|LC_ALL|PUPPETEER_CACHE_DIR|TMPDIR|TZ)$/;
/** The test preload removes these, and they differ in every session. */
const REMOVED_VARIABLES = new Set([...HARNESS_CLEAR_VARIABLES, ...RUNNING_PORTAL_VARIABLES]);

/** @param {string|Buffer} text */
function hash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * The environment of the caller, for the key. The operation changes it, so the caller hands the hash to the run.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function environmentHash(env = process.env) {
  return hash(JSON.stringify(Object.entries(env)
    .filter(([name]) => KEY_VARIABLES.test(name) && !REMOVED_VARIABLES.has(name)).sort()));
}

/**
 * @typedef {object} Content
 * @property {string} commit
 * @property {string} tree
 * @property {string} key hash of everything the result depends on
 * @property {string[]} unknown why the content is not fully known; such a run is never reused
 */

/**
 * Git without the settings of the user, so that the caller and the isolated run read the same state.
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
export function git(root, args) {
  let env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string[]}
 */
function gitList(root, args) {
  return git(root, args).split('\0').filter(Boolean);
}

/** @param {string} root */
function changedFiles(root) {
  return gitList(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no', '--ignore-submodules=none'])
    .map((line) => line.slice(3));
}

/**
 * Only the ignore rules of the repository count: a file hidden by a private rule is still seen by the tests.
 * @param {string} root
 */
function untrackedFiles(root) {
  return gitList(root, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore']);
}

/** @param {string} file */
function fileHash(file) {
  return fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
}

/**
 * The files of a folder with their content, without the build time in the manifest of a build.
 * @param {string} folder
 */
function folderHash(folder) {
  if (!fs.existsSync(folder)) return null;
  return hash(JSON.stringify(fs.readdirSync(folder, { recursive: true }).map(String).sort()
    .filter((name) => name !== 'build-manifest.json' && fs.statSync(path.join(folder, name)).isFile())
    .map((name) => [name, fileHash(path.join(folder, name))])));
}

/**
 * The installed packages of a checkout: what npm recorded about them, and where the linked ones lead.
 * @param {string} root
 * @param {string} checkout
 * @param {string[]} unknown
 */
function installedPackages(root, checkout, unknown) {
  let folder = path.join(checkout, 'node_modules');
  if (!fs.existsSync(folder) && checkout !== root) return null;
  let installed = fileHash(path.join(folder, '.package-lock.json'));
  if (!installed) {
    unknown.push('the installed packages have no npm record');
    return null;
  }
  let names = fs.readdirSync(folder).flatMap((name) => name.startsWith('@')
    ? fs.readdirSync(path.join(folder, name)).map((scoped) => `${name}/${scoped}`)
    : [name]);
  let links = names.filter((name) => fs.lstatSync(path.join(folder, name)).isSymbolicLink()).map((name) => {
    let link = path.join(folder, name);
    let target = fs.existsSync(link) ? path.relative(root, fs.realpathSync(link)) : '..';
    if (target.startsWith('..')) unknown.push(`the linked package ${name} is outside this checkout`);
    return [name, target];
  });
  return {
    installed,
    links,
  };
}

/**
 * What Git does not tell about a checkout by its commit.
 * @param {string} checkout
 * @returns {string[]}
 */
function checkoutProblems(checkout) {
  let changed = changedFiles(checkout).length;
  let untracked = untrackedFiles(checkout).length;
  return [
    ...(changed ? [`uncommitted changes (${changed})`] : []),
    ...(untracked ? [`untracked files (${untracked})`] : []),
    ...(/^[a-zS] /m.test(git(checkout, ['ls-files', '-v'])) ? ['Git is told to hide changes of some files'] : []),
  ];
}

/** @param {string} root */
async function browserIdentity(root) {
  let finder = path.join(root, 'test', 'browser', 'support', 'chrome.js');
  if (!fs.existsSync(finder)) return null;
  let chrome = (await import(pathToFileURL(finder).href)).findChrome();
  if (!chrome) return null;
  let { size, mtimeMs } = fs.statSync(chrome);
  return [chrome, size, mtimeMs];
}

/**
 * @param {string} root
 * @param {object} subject
 * @param {string} subject.gate
 * @param {string[]} subject.files test files the gate runs, relative to the root
 * @param {string} [subject.environment] hash of the environment of the caller
 * @returns {Promise<Content>}
 */
export async function readContent(root, { gate, files, environment = environmentHash() }) {
  let [commit, tree] = git(root, ['rev-parse', 'HEAD', 'HEAD^{tree}']).trim().split('\n');
  let unknown = checkoutProblems(root);
  let tracked = new Set(gitList(root, ['ls-files', '-z']));
  if (files.some((file) => !tracked.has(file))) unknown.push('a test file is not tracked');
  let submodules = git(root, ['submodule', 'status', '--recursive']).split('\n').filter(Boolean).map((line) => {
    let [, state, checkedOut, folder] = line.match(/^(.)(\w+) (.+?)(?: \([^()]*\))?$/);
    if (state === '-') return [folder];
    let checkout = path.join(root, folder);
    let problems = checkoutProblems(checkout);
    let packages = installedPackages(root, checkout, problems);
    unknown.push(...problems.map((problem) => `${folder}: ${problem}`));
    return [folder, checkedOut, packages];
  });
  let subject = {
    gate,
    files,
    tree,
    submodules,
    packages: installedPackages(root, root, unknown),
    node: process.version,
    host: [process.platform, process.arch, os.release()],
    environment,
    // The browser gate builds the web bundle; the servers of the other gates serve the one that is there.
    built: gate === 'browser' ? await browserIdentity(root) : folderHash(path.join(root, 'dist', 'web')),
  };
  return {
    commit,
    tree,
    key: hash(JSON.stringify(subject)),
    unknown,
  };
}

/**
 * What neither the app nor the browser tests load. The demo shows the root README and ARCHITECTURE, so those are not
 * here; a new folder needs the browser gate until it is named.
 */
const NO_BROWSER_PATHS = /^(\.github|desktop|docs|test\/unit|test\/integration)\/|^(CHANGELOG|CODE_OF_CONDUCT|CONTRIBUTING|SECURITY)\.md$|^LICENSE$|^eslint\.config\.js$/;

/**
 * The gates the changes since the base need. Any change needs the full gate.
 * @param {string} root
 * @param {string} base
 * @returns {string[]}
 */
export function neededGates(root, base) {
  let start = git(root, ['merge-base', 'HEAD', base]).trim();
  let paths = [
    ...gitList(root, ['diff', '--name-only', '--no-renames', '-z', start, 'HEAD']),
    ...changedFiles(root),
    ...untrackedFiles(root),
  ];
  if (!paths.length) return [];
  return paths.every((file) => NO_BROWSER_PATHS.test(file)) ? ['full'] : ['browser', 'full'];
}
