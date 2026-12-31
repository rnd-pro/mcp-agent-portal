// One push of a commit to its own branch on the remote: asked first, checked again directly before it, never forced.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { compactRedacted } from '../chat-events/redaction.js';
import { git, plainGit } from '../git-command.js';
import { QUIET_ENV } from '../newest-base.js';
import { runProcessWithWatchdog } from '../ops/process.js';
import { withoutLinks } from '../preview-publication/preview-refusal.js';
import { OWN_SCOPES, repositoryHook } from '../shared-copy/commit-hooks.js';
import { quotedName } from './capped-lines.js';
import { rangeRefusal } from './push-range.js';

const READ_MS = 60_000;
const PUSH_MS = 5 * 60_000;
const SSH = 'core.sshcommand';
// Settings that lead a push elsewhere, add to it, weaken its encryption or run a command. A card can write them into the
// repository. The other keys of `push` and `remote` say nothing about a push with a commit, a branch and these options.
const WAY = '^(core\\.sshcommand|http\\.(.*\\.)?(proxy|sslverify|sslcainfo|sslcapath|curloptresolve)|credential\\.(.*\\.)?helper|remote\\..*\\.(proxy|vcs|receivepack|uploadpack)|remote\\.origin\\.mirror|push\\.(gpgsign|pushoption))$';
// Switched off, these two do nothing. A key without a value is on.
const SWITCHES = ['remote.origin.mirror', 'push.gpgsign'];
const OFF = ['false', 'no', 'off', '0', ''];
const GITHUB = /^(?:https:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

/** Why a push did not happen. A final one is not tried again. */
export class PushRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} reason
   * @param {{ isFinal?: boolean }} [options]
   */
  constructor(code, reason, { isFinal = true } = {}) {
    super(compactRedacted(withoutLinks(reason), 600));
    this.code = code;
    this.isFinal = isFinal;
  }
}

/**
 * @param {string} url the address Git contacts
 * @returns {string|null} `owner/name`, or null when it is not on GitHub, where the names in the permissions are
 */
export function githubRepository(url) {
  return url.match(GITHUB)?.[1] ?? null;
}

async function network(args, dir, { ssh, pins }, timeoutMs) {
  return runProcessWithWatchdog('git', ['-c', 'core.askPass=', ...(ssh ? ['-c', `core.sshCommand=${ssh}`] : []), ...pins, ...args], {
    cwd: dir, env: { ...process.env, ...QUIET_ENV, LC_ALL: 'C' }, silent: true, collect: true, timeoutMs, inactivityMs: timeoutMs, label: `git ${args[0]}`,
  });
}

function unanswered(error) {
  throw new PushRefusal('no_answer', `the remote gave no answer: ${error.stderr || error.message}`, { isFinal: false });
}

/**
 * @typedef {object} RemoteWay
 * @property {string} url
 * @property {string|null} ssh null: what Git is set to
 * @property {string[]} pins
 * @property {number} [readMs] the time limit of one read
 */

/**
 * @param {string} dir
 * @param {RemoteWay} way
 * @returns {Promise<{ heads: Map<string, string>, main: string|null }>} the branches and the name of the default one
 */
export async function branchesOf(dir, way) {
  let { stdout } = await network(['ls-remote', '--symref', '--', way.url, 'HEAD', 'refs/heads/*'], dir, way, way.readMs ?? READ_MS).catch(unanswered);
  let heads = new Map([...stdout.matchAll(/^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/gm)].map(([, sha, name]) => [name, sha]));
  return { heads, main: stdout.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] ?? null };
}

let isKnown = async (dir, sha) => (await plainGit(['cat-file', '-e', `${sha}^{commit}`], dir)).ok;

/**
 * @param {string} dir
 * @param {string} sha
 * @param {string} part
 * @returns {Promise<boolean>} whether the commit has the part in its history
 */
export let contains = async (dir, sha, part) => (await plainGit(['merge-base', '--is-ancestor', part, sha], dir, { keepShallow: true })).ok;

/**
 * Reads the commits behind the names that matter here. No branch moves.
 * @param {string} dir
 * @param {RemoteWay} way
 * @param {Map<string, string>} heads
 * @param {string[]} names
 * @returns {Promise<void>}
 */
export async function fetchUnknown(dir, way, heads, names) {
  let missing = [];
  for (let name of new Set(names)) {
    if (heads.has(name) && !await isKnown(dir, heads.get(name))) missing.push(`refs/heads/${name}`);
  }
  if (!missing.length) return;
  await network([
    '-c', 'core.hooksPath=/dev/null', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--', way.url, ...missing,
  ], dir, way, way.readMs ?? READ_MS).catch(unanswered);
}

/**
 * @typedef {object} PushTarget
 * @property {string} dir the checkout to push from
 * @property {string} sha
 * @property {string} branch the branch on the remote
 * @property {string|null} baseRef
 * @property {boolean} isShared the folder holds files that are not of this card
 */

/**
 * @param {object} deps
 * @param {(repository: string) => Promise<any>} deps.ruleOf see milestoneSavesRule
 * @param {(sha: string) => boolean} deps.isRecorded
 * @param {(url: string) => string|null} [deps.repositoryOf]
 * @param {number} [deps.pushMs]
 * @returns {(target: PushTarget) => Promise<void>} throws a PushRefusal
 */
export function createRemoteBranch({ ruleOf, isRecorded, repositoryOf = githubRepository, pushMs = PUSH_MS }) {
  // The ssh command of the user or the machine; the one of the repository has no say.
  async function sshCommand(dir) {
    let read = await git(['config', '--show-scope', '-z', '--get-regexp', WAY], dir);
    if (!read.ok && read.code !== 1) throw new Error(`the Git settings cannot be read: ${read.stderr.trim()}`);
    let fields = read.stdout.split('\0');
    let own = [];
    let ssh;
    for (let index = 0; index + 1 < fields.length; index += 2) {
      let [name, ...value] = fields[index + 1].split('\n');
      if (SWITCHES.includes(name) && value.length && OFF.includes(value.join('\n').toLowerCase())) continue;
      if (!OWN_SCOPES.includes(fields[index])) ssh = name === SSH ? value.join('\n') : ssh;
      else if (name !== SSH) own.push(quotedName(name));
    }
    if (own.length) throw new PushRefusal('repository_config', `the way to the remote is set by the repository instead of the user: ${own.join(', ')}`);
    let program = process.env.GIT_SSH;
    return ssh ?? (program ? `'${program.replaceAll('\'', '\'\\\'\'')}'` : 'ssh -o BatchMode=yes');
  }

  // Keeps the name `origin`, which hooks, tracking refs and the submodule check need, and binds it to the checked address.
  // An empty value takes the other addresses away; before Git 2.46 it is an address itself.
  async function pinned(dir, url) {
    let address = ['-c', `remote.origin.pushurl=${url}`, '-c', `url.${url}.insteadOf=${url}`];
    for (let pins of [['-c', 'remote.origin.pushurl=', ...address], address]) {
      if ((await plainGit([...pins, 'remote', 'get-url', '--push', '--all', 'origin'], dir)).stdout === `${url}\n`) return pins;
    }
    throw new PushRefusal('unknown_address', 'the push address of origin cannot be fixed for the push');
  }

  // The address Git will contact, after every rewriting of the configuration, and what the owner allows for it.
  async function permitted(dir) {
    let listed = await plainGit(['remote', 'get-url', '--push', '--all', 'origin'], dir);
    if (!listed.ok) throw new PushRefusal('no_remote', 'the repository has no remote named origin');
    let url = listed.stdout.trim();
    let again = await plainGit(['ls-remote', '--get-url', url], dir);
    let repository = url.includes('\n') || again.stdout.trim() !== url ? null : repositoryOf(url);
    if (!repository) throw new PushRefusal('unknown_address', 'the push address of origin is not one GitHub repository');
    let rule = await ruleOf(repository).catch(() => {
      throw new PushRefusal('permission_unreadable', `the permission for ${repository} cannot be read now`, { isFinal: false });
    });
    if (!rule || rule.missing) {
      let error = new PushRefusal('not_permitted', `the project context has no entry "Milestone saves to development branches" that names ${repository}`);
      throw Object.assign(error, { repository });
    }
    if (!rule.excludedPaths) throw new PushRefusal('permission_malformed', `"Excluded paths" in the permission for ${repository} cannot be read; it needs the form "Excluded paths: folder/, other/folder/."`);
    return { url, repository, excludedPaths: rule.excludedPaths, ssh: await sshCommand(dir), pins: await pinned(dir, url) };
  }

  function pushFailure(error) {
    let text = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
    if (/not be found on any remote/.test(text)) return new PushRefusal('submodule_missing', 'a submodule commit it pins is on no remote');
    // A line with `!` is the answer of the remote. Without one and without `fatal:` a hook of this machine said no.
    let isRemote = /^!\t/m.test(text);
    let isFinal = isRemote || typeof error.code === 'number' && !/^fatal: /m.test(text);
    return new PushRefusal(isRemote ? 'push_refused' : isFinal ? 'hook_refused' : 'no_answer', `the push failed: ${text.trim() || error.message}`, { isFinal });
  }

  return async ({ dir, sha, branch, baseRef, isShared }) => {
    let allowed = await permitted(dir);
    let { heads, main } = await branchesOf(dir, allowed);
    if ([main, baseRef].includes(branch)) throw new PushRefusal('branch_refused', `${branch} is the base or the default branch`);
    await fetchUnknown(dir, allowed, heads, [main, baseRef, branch].filter(Boolean));
    let head = heads.get(branch);
    if (head && await contains(dir, head, sha)) return;
    if (head && !await contains(dir, sha, head)) {
      throw new PushRefusal('remote_moved', `${branch} on the remote has commits this machine does not have; nothing was forced or merged`);
    }
    let refusal = await rangeRefusal({ dir, sha, heads: [...heads.values()], isRecorded, excludedPaths: allowed.excludedPaths });
    if (refusal) throw new PushRefusal(refusal.code, refusal.reason);
    let hook = isShared ? await repositoryHook(dir, ['pre-push', 'reference-transaction']) : null;
    if (hook) throw new PushRefusal('repository_hook', `the repository has a hook of its own (${path.basename(hook)}) that would run among the files of others`);
    if (!isDeepStrictEqual(await permitted(dir), allowed)) {
      throw new PushRefusal('permission_changed', 'the address or the permission changed during the checks', { isFinal: false });
    }
    await network(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=check', 'origin', `${sha}:refs/heads/${branch}`], dir, allowed, pushMs)
      .catch(error => { throw pushFailure(error); });
  };
}
