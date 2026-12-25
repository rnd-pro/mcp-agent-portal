// What a gate result stands for: the content the tests see. Only a run whose content is fully known can be reused.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Variables of the caller that reach the tests and can change their result; the key holds them only inside its hash. */
const KEY_VARIABLES = [
  'CHROME_PATH',
  'LANG',
  'LC_ALL',
  'PUPPETEER_CACHE_DIR',
  'TZ',
];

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
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
}

/**
 * The installed packages: what npm recorded about them, and where the linked ones lead.
 * @param {string} root
 * @param {string[]} unknown
 */
function installedPackages(root, unknown) {
  let folder = path.join(root, 'node_modules');
  let installed = fileHash(path.join(folder, '.package-lock.json'));
  if (!installed) {
    unknown.push('the installed packages have no npm record');
    return null;
  }
  let links = fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map(({ name }) => {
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
 * @returns {Promise<Content>}
 */
export async function readContent(root, { gate, files }) {
  let unknown = [];
  let [commit, tree] = git(root, ['rev-parse', 'HEAD', 'HEAD^{tree}']).trim().split('\n');
  let changed = changedFiles(root);
  if (changed.length) unknown.push(`uncommitted changes (${changed.length})`);
  let untracked = untrackedFiles(root);
  if (untracked.length) unknown.push(`untracked files (${untracked.length})`);
  if (/^[a-zS] /m.test(git(root, ['ls-files', '-v']))) unknown.push('Git is told to hide changes of some files');
  let tracked = new Set(gitList(root, ['ls-files', '-z']));
  if (files.some((file) => !tracked.has(file))) unknown.push('a test file is not tracked');
  let submodules = git(root, ['submodule', 'status', '--recursive']).split('\n').filter(Boolean)
    .map((line) => {
      let [, state, checkedOut, folder] = line.match(/^(.)(\w+) (.+?)(?: \([^()]*\))?$/);
      return {
        state,
        checkedOut,
        folder,
        installed: fileHash(path.join(root, folder, 'node_modules', '.package-lock.json')),
      };
    });
  let packages = installedPackages(root, unknown);
  let subject = {
    gate,
    files,
    tree,
    submodules,
    packages,
    node: process.version,
    host: [process.platform, process.arch, os.release()],
    variables: KEY_VARIABLES.map((name) => process.env[name] ?? null),
    // The browser gate builds the web bundle; the servers of the other gates serve the one that is there.
    built: gate === 'browser' ? await browserIdentity(root) : fileHash(path.join(root, 'dist', 'web', 'index.html')),
  };
  return {
    commit,
    tree,
    key: crypto.createHash('sha256').update(JSON.stringify(subject)).digest('hex'),
    unknown,
  };
}

/** Changes that reach the browser suite: the web client, the demo, the UI packages and the server behind them. */
const BROWSER_PATHS = /^(web|demo|test\/browser|test\/setup|src\/(node\/server|iso)|packages\/symbiote-(ui|engine))(\/|$)|^scripts\/(build-web|web-runtime-assets|link-submodule-packages)\.js$|^package(-lock)?\.json$/;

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
  return paths.some((file) => BROWSER_PATHS.test(file)) ? ['browser', 'full'] : ['full'];
}
