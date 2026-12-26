// One push of a commit to its own branch on the remote: asked first, checked again directly before it, never forced.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { compactRedacted } from '../chat-events/redaction.js';
import { plainGit } from '../git-command.js';
import { QUIET_ENV } from '../newest-base.js';
import { runProcessWithWatchdog } from '../ops/process.js';
import { withoutLinks } from '../preview-publication/preview-refusal.js';
import { repositoryHook } from '../shared-copy/commit-hooks.js';
import { rangeRefusal } from './push-range.js';

const READ_MS = 60_000;
const PUSH_MS = 5 * 60_000;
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
  async function network(args, dir, timeoutMs) {
    let isOwnSsh = process.env.GIT_SSH || (await plainGit(['config', '--get', 'core.sshCommand'], dir)).ok;
    let ssh = isOwnSsh ? [] : ['-c', 'core.sshCommand=ssh -o BatchMode=yes'];
    return runProcessWithWatchdog('git', ['-c', 'core.askPass=', ...ssh, ...args], {
      cwd: dir, env: { ...process.env, ...QUIET_ENV, LC_ALL: 'C' }, silent: true, collect: true, timeoutMs, inactivityMs: timeoutMs, label: `git ${args[0]}`,
    });
  }

  function unanswered(error) {
    throw new PushRefusal('no_answer', `the remote gave no answer: ${error.stderr || error.message}`, { isFinal: false });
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
    return { url, repository, excludedPaths: rule.excludedPaths };
  }

  async function branchesOf(dir, url) {
    let { stdout } = await network(['ls-remote', '--symref', url, 'HEAD', 'refs/heads/*'], dir, READ_MS).catch(unanswered);
    let heads = new Map([...stdout.matchAll(/^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/gm)].map(([, sha, name]) => [name, sha]));
    return { heads, main: stdout.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] ?? null };
  }

  let isKnown = async (dir, sha) => (await plainGit(['cat-file', '-e', `${sha}^{commit}`], dir)).ok;
  let contains = async (dir, sha, part) => (await plainGit(['merge-base', '--is-ancestor', part, sha], dir, { keepShallow: true })).ok;

  // The commits behind the names that matter here. No branch moves: they are only read.
  async function fetchUnknown(dir, url, heads, names) {
    let missing = [];
    for (let name of new Set(names)) {
      if (heads.has(name) && !await isKnown(dir, heads.get(name))) missing.push(`refs/heads/${name}`);
    }
    if (!missing.length) return;
    await network([
      '-c', 'core.hooksPath=/dev/null', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', url, ...missing,
    ], dir, READ_MS).catch(unanswered);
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
    let { url, excludedPaths } = allowed;
    let { heads, main } = await branchesOf(dir, url);
    if ([main, baseRef].includes(branch)) throw new PushRefusal('branch_refused', `${branch} is the base or the default branch`);
    await fetchUnknown(dir, url, heads, [main, baseRef, branch].filter(Boolean));
    let head = heads.get(branch);
    if (head && await contains(dir, head, sha)) return;
    if (head && !await contains(dir, sha, head)) {
      throw new PushRefusal('remote_moved', `${branch} on the remote has commits this machine does not have; nothing was forced or merged`);
    }
    let refusal = await rangeRefusal({ dir, sha, heads: [...heads.values()], isRecorded, excludedPaths });
    if (refusal) throw new PushRefusal(refusal.code, refusal.reason);
    let hook = isShared ? await repositoryHook(dir, ['pre-push']) : null;
    if (hook) throw new PushRefusal('repository_hook', `the repository has a hook of its own (${path.basename(hook)}) that would run among the files of others`);
    if (!isDeepStrictEqual(await permitted(dir), allowed)) {
      throw new PushRefusal('permission_changed', 'the address or the permission changed during the checks', { isFinal: false });
    }
    await network(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=check', 'origin', `${sha}:refs/heads/${branch}`], dir, pushMs)
      .catch(error => { throw pushFailure(error); });
  };
}
