import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from './git-command.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';

// Which commits a submodule pin moves to, and which of them its remote already publishes. A card can write its own
// clone, its .gitmodules and the Git config it shares with the base checkout, so none of them says what is published:
// the URL comes from the commit the base checkout is on, and the remote is read outside every repository.

// Commits are read as they are stored: a replace ref or a graft could show another history.
export const PLAIN_HISTORY = Object.freeze({ GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: os.devNull });
const REMOTE_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: '0' });
const REMOTE_TIMEOUT = 30_000;
// Any other form reaches a local path, a helper command or an unencrypted host.
const REMOTE_URL = /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:(?!:))[^\s]+$/;

function firstLine(result) {
  let line = (result.stderr || '').trim().split('\n')[0] || (result.killed ? 'timed out' : `exit code ${result.code}`);
  return line.replace(/\/\/[^/@\s]*@/g, '//');
}

async function recordedUrl(repoRoot, linkPath) {
  let paths = await git(['config', '--blob', 'HEAD:.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$'], repoRoot, { timeout: 5000 });
  let names = paths.stdout.split('\0').map(entry => entry.split('\n'))
    .filter(([, value]) => value === linkPath).map(([key]) => key.slice('submodule.'.length, -'.path'.length));
  if (names.length !== 1) return { ok: false, reason: 'the base checkout does not record this submodule' };
  let url = await git(['config', '--blob', 'HEAD:.gitmodules', '--get', `submodule.${names[0]}.url`], repoRoot, { timeout: 5000 });
  let value = url.stdout.trim();
  return REMOTE_URL.test(value) ? { ok: true, url: value }
    : { ok: false, reason: 'only an https or ssh url in the .gitmodules of the base checkout is read' };
}

/**
 * The paths any commit of the range adds or changes, also those a later commit deletes again. A merge counts with the
 * paths that differ from all its parents: the others belong to the commits it merges.
 * @param {string} dir
 * @param {string[]} range
 * @returns {Promise<{ ok: boolean, paths: string[], detail?: string }>}
 */
async function writtenPaths(dir, range) {
  let log = await git([
    '-c', 'log.showRoot=true', '-c', 'core.commitGraph=false', 'log', '--ignore-missing', '-c', '--no-renames', '--diff-filter=d',
    '--name-only', '--format=', '-z', ...range, '--',
  ], dir, { timeout: REMOTE_TIMEOUT, env: PLAIN_HISTORY });
  if (!log.ok) return { ok: false, paths: [], detail: firstLine(log) };
  return { ok: true, paths: [...new Set(log.stdout.split('\0').filter(Boolean))] };
}

// The card clone may lack a published tip, and then does not know what that tip contains. The tips are fetched into a
// temporary repository that borrows the objects of the clone, so the clone itself gets no ref.
async function withFetchedTips(dir, url, run) {
  let objects = await git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], dir, { timeout: 5000 });
  if (!objects.ok) return { ok: false, detail: firstLine(objects) };
  let scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'card-published-'));
  try {
    let created = await git(['init', '-q', '--bare', scratch], scratch, { timeout: 5000 });
    if (!created.ok) return { ok: false, detail: firstLine(created) };
    await fs.writeFile(path.join(scratch, 'objects/info/alternates'), `${objects.stdout.trim()}\n`);
    let fetched = await git(
      ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--', url, '+refs/heads/*:refs/published/heads/*', '+refs/tags/*:refs/published/tags/*'],
      scratch, { timeout: 120_000, env: REMOTE_ENV },
    );
    return fetched.ok ? await run(scratch) : { ok: false, detail: firstLine(fetched) };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function unpublishedPaths(repoRoot, linkPath, dir, from, to) {
  let recorded = await recordedUrl(repoRoot, linkPath);
  if (!recorded.ok) return { ok: false, detail: recorded.reason };
  let listed = await git(['ls-remote', '--heads', '--tags', '--', recorded.url], path.parse(repoRoot).root, { timeout: REMOTE_TIMEOUT, env: REMOTE_ENV });
  if (!listed.ok) return { ok: false, detail: firstLine(listed) };
  let tips = [...new Set(listed.stdout.split('\n').map(line => line.split('\t')[0]).filter(Boolean))];
  let known = await writtenPaths(dir, [`${from}..${to}`, '--not', ...tips]);
  if (!known.ok || !known.paths.some(isCommitForbiddenPath)) return known;
  return withFetchedTips(dir, recorded.url, scratch => writtenPaths(scratch, [`${from}..${to}`, '--not', '--glob=refs/published/*']));
}

/**
 * Why the path policy refuses a pin move. Commits the submodule's remote already publishes are exempt; when the remote
 * cannot be read, every commit of the move is judged and the reason says so.
 * @param {{ repoRoot: string, linkPath: string, dir: string, from: string, to: string, files: string[] }} move `files` differ between both ends
 * @returns {Promise<string|null>}
 */
export async function pinRangeRefusal({ repoRoot, linkPath, dir, from, to, files }) {
  let span = `the range ${from}..${to} of submodule ${linkPath}`;
  let written = await writtenPaths(dir, [`${from}..${to}`]);
  if (!written.ok) return `cannot read the commits of ${span}: ${written.detail}`;
  let forbidden = files.filter(isCommitForbiddenPath);
  let where = forbidden.length ? span : `the commits of ${span}`;
  if (!forbidden.length) forbidden = written.paths.filter(isCommitForbiddenPath);
  if (!forbidden.length) return null;
  let unpublished = await unpublishedPaths(repoRoot, linkPath, dir, from, to);
  if (!unpublished.ok) {
    return `forbidden paths in ${where}: ${forbidden.join(', ')}; cannot read the published commits of the submodule, so all were checked: ${unpublished.detail}`;
  }
  let left = unpublished.paths.filter(isCommitForbiddenPath);
  return left.length ? `forbidden paths in the commits of ${span}: ${left.join(', ')}; a push would publish them` : null;
}

/**
 * @param {string} dir
 * @param {string} ancestor
 * @param {string} sha
 * @returns {Promise<boolean>} false also when one of the commits is not in this clone
 */
export async function isAncestor(dir, ancestor, sha) {
  return (await git(['merge-base', '--is-ancestor', ancestor, sha], dir, { timeout: 10_000, env: PLAIN_HISTORY })).ok;
}

/**
 * The commits of the current pin that the new pin does not contain.
 * @param {string} dir
 * @param {string} from
 * @param {string} to
 * @returns {Promise<{ ok: boolean, commits: string[], detail?: string }>}
 */
export async function droppedCommits(dir, from, to) {
  let log = await git(['log', '--format=%H %s', `${to}..${from}`, '--'], dir, { timeout: 10_000, env: PLAIN_HISTORY });
  if (!log.ok) return { ok: false, commits: [], detail: firstLine(log) };
  return { ok: true, commits: log.stdout.split('\n').filter(Boolean).map(line => `${line.slice(0, 12)}${line.slice(line.indexOf(' '))}`) };
}
