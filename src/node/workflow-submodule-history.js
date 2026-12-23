import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from './git-command.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';

// Which commits a submodule pin moves to, and which of them its remote already publishes. A card can write its own
// clone, its .gitmodules and the Git directory it shares with the base checkout, so none of them says what is published
// or what a commit holds. The commits are read in a temporary repository that borrows only the objects of the clone: its
// refs, config, attributes, hooks, grafts and shallow list are not there. The URL comes from the commit the base checkout
// is on.

const REMOTE_TIMEOUT = 30_000;
// Any other form reaches a local path, a helper command or an unencrypted host.
const REMOTE_URL = /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:(?!:))[^\s]+$/;

// The one environment of every Git call of this check: commits as they are stored, and no question to anyone.
const PLAIN_ENV = Object.freeze({
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: os.devNull,
  GIT_SHALLOW_FILE: os.devNull,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
});
const PLAIN_CONFIG = [
  'core.commitGraph=false',
  'core.fsmonitor=false',
  `core.hooksPath=${os.devNull}`,
  'core.askPass=',
  'credential.helper=',
  'gc.auto=0',
  'maintenance.auto=false',
  'log.showRoot=true',
].flatMap(setting => ['-c', setting]);

/**
 * Runs Git for a check that must not believe or ask anyone.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ timeout?: number, env?: Record<string, string> }} [options]
 */
export function plainGit(args, cwd, { timeout = 10_000, env = {} } = {}) {
  return git([...PLAIN_CONFIG, ...args], cwd, { timeout, env: { ...env, ...PLAIN_ENV } });
}

function firstLine(result) {
  let line = (result.stderr || '').trim().split('\n')[0] || (result.killed ? 'timed out' : `exit code ${result.code}`);
  return line.replace(/\/\/[^/@\s]*@/g, '//');
}

async function recordedUrl(repoRoot, linkPath) {
  let read = args => plainGit(['config', '--blob', 'HEAD:.gitmodules', ...args], repoRoot);
  let paths = await read(['-z', '--get-regexp', '^submodule\\..*\\.path$']);
  let names = paths.stdout.split('\0').map(entry => entry.split('\n'))
    .filter(([, value]) => value === linkPath).map(([key]) => key.slice('submodule.'.length, -'.path'.length));
  if (names.length !== 1) return { ok: false, detail: 'the base checkout does not record this submodule' };
  let url = (await read(['--get', `submodule.${names[0]}.url`])).stdout.trim();
  return REMOTE_URL.test(url) ? { ok: true, url }
    : { ok: false, detail: 'only an https or ssh url in the .gitmodules of the base checkout is read' };
}

/**
 * Runs the callback with a Git runner in a temporary repository that holds the objects of the clone and nothing else of it.
 * @template {{ ok: boolean }} T
 * @param {string} dir
 * @param {(history: (args: string[], options?: { timeout?: number, env?: Record<string, string> }) => ReturnType<typeof git>) => Promise<T>} run
 * @returns {Promise<T|{ ok: false, detail: string }>}
 */
async function withHistory(dir, run) {
  let clone = await plainGit(['rev-parse', '--show-object-format', '--path-format=absolute', '--git-path', 'objects'], dir);
  if (!clone.ok) return { ok: false, detail: firstLine(clone) };
  let [format, objects] = clone.stdout.trim().split('\n');
  let scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'card-history-'));
  try {
    let created = await plainGit(['init', '-q', '--bare', '--template=', `--object-format=${format}`, scratch], scratch);
    if (!created.ok) return { ok: false, detail: firstLine(created) };
    await fs.mkdir(path.join(scratch, 'objects/info'), { recursive: true });
    await fs.writeFile(path.join(scratch, 'objects/info/alternates'), `${objects}\n`);
    return await run((args, options) => plainGit([`--git-dir=${scratch}`, ...args], scratch, options));
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

function lines(result, separator) {
  return result.stdout.split(separator).filter(Boolean);
}

// The paths any commit of the range adds or changes, also those a later commit deletes again. A merge counts with the
// paths that differ from all its parents: the others belong to the commits it merges.
async function writtenPaths(history, range) {
  let log = await history([
    'log', '--ignore-missing', '-c', '--no-renames', '--diff-filter=d', '--name-only', '--format=', '-z', ...range, '--',
  ], { timeout: REMOTE_TIMEOUT });
  return log.ok ? { ok: true, paths: [...new Set(lines(log, '\0'))] } : { ok: false, paths: [], detail: firstLine(log) };
}

// BatchMode is added to the ssh command the owner configured, which may name a key or a proxy.
async function sshEnv(history) {
  let configured = process.env.GIT_SSH_COMMAND || (await history(['config', '--get', 'core.sshCommand'])).stdout.trim();
  let program = process.env.GIT_SSH ? `'${process.env.GIT_SSH.replaceAll("'", "'\\''")}'` : 'ssh';
  return { GIT_SSH_COMMAND: `${configured || program} -o BatchMode=yes` };
}

async function unpublishedPaths(history, { repoRoot, linkPath, from, to }) {
  let recorded = await recordedUrl(repoRoot, linkPath);
  if (!recorded.ok) return recorded;
  let env = await sshEnv(history);
  let listed = await history(['ls-remote', '--heads', '--tags', '--', recorded.url], { timeout: REMOTE_TIMEOUT, env });
  if (!listed.ok) return { ok: false, detail: firstLine(listed) };
  let tips = [...new Set(lines(listed, '\n').map(line => line.split('\t')[0]))];
  let known = await writtenPaths(history, [`${from}..${to}`, '--not', ...tips]);
  if (!known.ok || !known.paths.some(isCommitForbiddenPath)) return known;
  // The clone may lack a published tip, and then does not know what that tip contains.
  let fetched = await history(
    ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--', recorded.url, '+refs/heads/*:refs/published/heads/*', '+refs/tags/*:refs/published/tags/*'],
    { timeout: 120_000, env },
  );
  if (!fetched.ok) return { ok: false, detail: firstLine(fetched) };
  return writtenPaths(history, [`${from}..${to}`, '--not', '--glob=refs/published/*']);
}

// Commits the submodule's remote already publishes are exempt from the path policy. When the remote cannot be read, every
// commit of the move is judged and the reason says so.
async function rangeRefusal(history, move, files, written) {
  let span = `the range ${move.from}..${move.to} of submodule ${move.linkPath}`;
  let atEnds = files.filter(isCommitForbiddenPath);
  let forbidden = atEnds.length ? atEnds : written.filter(isCommitForbiddenPath);
  if (!forbidden.length) return null;
  let unpublished = await unpublishedPaths(history, move);
  if (!unpublished.ok) {
    return `forbidden paths in ${atEnds.length ? span : `the commits of ${span}`}: ${forbidden.join(', ')}; `
      + `cannot read the published commits of the submodule, so all were checked: ${unpublished.detail}`;
  }
  let left = unpublished.paths.filter(isCommitForbiddenPath);
  return left.length ? `forbidden paths in the commits of ${span}: ${left.join(', ')}; a push would publish them` : null;
}

async function unreadable(dir, linkPath, detail) {
  let shallow = await git(['rev-parse', '--is-shallow-repository'], dir, { timeout: 5000 });
  let hint = shallow.stdout.trim() === 'true' ? '; the clone is shallow, run git fetch --unshallow in it' : '';
  return { ok: false, reason: `cannot read the commits of submodule ${linkPath}: ${detail}${hint}` };
}

/**
 * The files between two pins, why the path policy refuses the move, and the commits of the current pin it drops.
 * @param {{ repoRoot: string, linkPath: string, dir: string, from: string, to: string }} move
 * @returns {Promise<{ ok: boolean, reason?: string, paths?: string[], dropped?: string[] }>}
 */
export async function pinRange(move) {
  let { linkPath, dir, from, to } = move;
  let read = await withHistory(dir, async history => {
    let files = await history(['diff', '--no-renames', '--name-only', '-z', from, to]);
    if (!files.ok) return { ok: false, detail: firstLine(files) };
    let written = await writtenPaths(history, [`${from}..${to}`]);
    if (!written.ok) return written;
    let dropped = await history(['log', '--format=%H %s', `${to}..${from}`, '--']);
    if (!dropped.ok) return { ok: false, detail: firstLine(dropped) };
    let paths = lines(files, '\0');
    return {
      ok: true,
      paths,
      dropped: lines(dropped, '\n').map(line => `${line.slice(0, 12)}${line.slice(line.indexOf(' '))}`),
      refusal: await rangeRefusal(history, move, paths, written.paths),
    };
  });
  if (!read.ok) return unreadable(dir, linkPath, read.detail);
  return read.refusal ? { ok: false, reason: read.refusal } : { ok: true, paths: read.paths, dropped: read.dropped };
}

/**
 * Every file of a commit, for a submodule the parent does not commit yet.
 * @param {string} dir
 * @param {string} linkPath
 * @param {string} sha
 * @returns {Promise<{ ok: boolean, reason?: string, paths?: string[] }>}
 */
export async function commitFiles(dir, linkPath, sha) {
  let read = await withHistory(dir, async history => {
    let tree = await history(['ls-tree', '-r', '--name-only', '-z', sha]);
    return tree.ok ? { ok: true, paths: lines(tree, '\0') } : { ok: false, detail: firstLine(tree) };
  });
  return read.ok ? read : unreadable(dir, linkPath, read.detail);
}

/**
 * @param {string} dir
 * @param {string} ancestor
 * @param {string} sha
 * @returns {Promise<boolean>} false also when the clone lacks the commits to tell
 */
export async function isAncestor(dir, ancestor, sha) {
  return (await plainGit(['merge-base', '--is-ancestor', ancestor, sha], dir)).ok;
}
