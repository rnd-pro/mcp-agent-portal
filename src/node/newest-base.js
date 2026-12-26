// The newest accepted commit of a base branch: that of the local branch or of its upstream, whichever contains the other.
// The checkout of the person and its local branch stay as they are; only the remote-tracking branch moves, as with any fetch.
import { git, plainGit } from './git-command.js';

const FETCH_TIMEOUT_MS = 60_000;
// After a kill Git's own helpers can still hold its output open.
const FETCH_END_MS = 62_000;
// The board starts cards one after the other. A slower fetch goes on, and a later start has its result.
const START_WAIT_MS = 5000;
const FRESH_MS = 30_000;
// An unreachable remote is not asked at every start.
const FAILED_MS = 5 * 60_000;
const QUIET_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
};

/**
 * @typedef {object} Fetch
 * @property {number} at
 * @property {number} startedAt the real time
 * @property {boolean|null} isFetched null while it runs
 * @property {Promise<boolean>} done
 */

/** @type {Map<string, Fetch>} the last fetch of each remote branch */
let fetches = new Map();

/**
 * @typedef {object} NewestBase
 * @property {string} name the branch the commit is from, for texts and `git show`
 * @property {string|null} sha
 * @property {string|null} note why the base may be old or incomplete
 */

/**
 * @param {string} dir a checkout of the repository
 * @param {string} branch
 * @returns {Promise<{ ref: string, name: string, remote: string, remoteRef: string }|null>} null: no upstream is configured
 */
export async function upstreamOf(dir, branch) {
  let format = ['upstream', 'upstream:short', 'upstream:remotename', 'upstream:remoteref'].map(field => `%(${field})`).join('%00');
  let found = await plainGit(['for-each-ref', `--format=${format}`, `refs/heads/${branch}`], dir);
  let [ref, name, remote, remoteRef] = found.stdout.split('\n')[0].split('\0');
  return found.ok && ref ? { ref, name, remote, remoteRef } : null;
}

/**
 * @param {Promise<boolean>} work
 * @param {number} ms
 * @returns {Promise<boolean>} false when the work takes longer
 */
async function within(work, ms) {
  let timer;
  let late = new Promise(resolve => {
    timer = setTimeout(resolve, ms, false);
  });
  let isDone = await Promise.race([work, late]);
  clearTimeout(timer);
  return isDone;
}

function runFetch(dir, { remote, remoteRef }) {
  let fetched = git([
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.askPass=', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
    '--no-auto-maintenance', '--', remote, remoteRef,
  ], dir, { timeout: FETCH_TIMEOUT_MS, env: QUIET_ENV });
  return within(fetched.then(result => result.ok), FETCH_END_MS);
}

// One fetch at a time for a branch, and none when one ran moments ago.
async function refresh(dir, upstream, now) {
  let folder = await plainGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
  let key = `${folder.stdout.trim()}\0${upstream.ref}`;
  let entry = fetches.get(key);
  let age = entry ? now() - entry.at : Infinity;
  let isKnown = entry && (entry.isFetched === null || age >= 0 && age < (entry.isFetched ? FRESH_MS : FAILED_MS));
  if (!isKnown) {
    let started = { at: now(), startedAt: Date.now(), isFetched: null, done: runFetch(dir, upstream) };
    started.done.then(isFetched => {
      Object.assign(started, { at: now(), isFetched });
    });
    fetches.set(key, started);
    entry = started;
  }
  return entry.isFetched ?? within(entry.done, Math.max(0, START_WAIT_MS - (Date.now() - entry.startedAt)));
}

/**
 * @param {string} dir the main checkout
 * @param {string} baseRef its base branch, or a commit
 * @param {{ now?: () => number }} [options]
 * @returns {Promise<NewestBase>}
 */
export async function newestBase(dir, baseRef, { now = Date.now } = {}) {
  let commitOf = async ref => {
    let commit = await plainGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
    return commit.ok ? commit.stdout.trim() : null;
  };
  let known = async note => ({ name: baseRef, sha: await commitOf(baseRef), note });
  let upstream = await upstreamOf(dir, baseRef);
  if (!upstream) {
    let remotes = await plainGit(['remote'], dir);
    return known(remotes.stdout.trim() ? `${baseRef} has no upstream branch, so nothing newer can be fetched and it may be old` : null);
  }
  // An upstream in the same repository needs no fetch.
  let isFetched = upstream.remote === '.' || await refresh(dir, upstream, now);
  let note = isFetched ? null : `${upstream.name} could not be fetched in time, so the newest known commit may be old`;
  let [local, remote] = [await commitOf(`refs/heads/${baseRef}`), await commitOf(upstream.ref)];
  if (!local || !remote || local === remote) return known(note);
  let counts = await plainGit(['rev-list', '--left-right', '--count', `${local}...${remote}`], dir, { keepShallow: true });
  let [own, newer] = counts.stdout.trim().split(/\s+/).map(Number);
  if (!counts.ok || own && newer) {
    let apart = `${baseRef} and ${upstream.name} have diverged (${own} and ${newer} commits of their own), so the copy follows ${baseRef} only`;
    return known([counts.ok ? apart : `${baseRef} and ${upstream.name} cannot be compared`, note].filter(Boolean).join('; '));
  }
  return newer ? { name: upstream.name, sha: remote, note } : known(note);
}
