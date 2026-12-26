import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainGit } from '../git-command.js';
import { baseDrift } from './base-drift.js';

// The revisions of a checkout that findings, audits and commit approvals are bound to.

/**
 * @param {string} text
 * @returns {string}
 */
export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// The workingContentRevision of a checkout that changed nothing since its fork point.
export const NO_CONTENT_REVISION = sha256('').slice(0, 12);

/**
 * The revision the findings belong to: HEAD, plus a digest of the uncommitted changes when the tree is
 * dirty (tracked diff and untracked file contents).
 *
 * @param {string} checkout
 * @param {Record<string, string>|null} [env] index selection, for example GIT_INDEX_FILE of a scratch index
 * @returns {Promise<{sha: string, dirty: boolean, digest: string|null, key: string}|null>} null outside git
 */
export async function workingRevision(checkout, env = null) {
  let head = await plainGit(['rev-parse', 'HEAD'], checkout, { timeout: 5000 });
  if (!head.ok) return null;
  let sha = head.stdout.trim();
  let status = await plainGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], checkout, { timeout: 15_000, env });
  if (!status.ok) return null;
  if (!status.stdout) {
    return {
      sha,
      dirty: false,
      digest: null,
      key: sha,
    };
  }
  let diff = await plainGit(['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--binary'], checkout, { timeout: 30_000, env });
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
  let diff = await plainGit(['diff', '--name-only', '-z', '--no-renames', '--relative', '--ignore-submodules=all', baseRef || 'HEAD'], checkout, { timeout: 15_000 });
  let untracked = await plainGit(['ls-files', '-z', '--others', '--exclude-standard'], checkout, { timeout: 15_000 });
  return [...new Set([diff, untracked].flatMap(result => (result.ok ? result.stdout.split('\0') : [])).filter(Boolean))];
}

/**
 * The content a branch carries since its fork point with the base: every file changed since `baseSha`, committed or not,
 * with a digest of its current bytes. Submodule content is measured from that fork point, so a moved base pin does not count.
 * Unlike workingRevision it does not move when that content is committed, so a review stays valid across several commits.
 * It changes when the base changes one of those files after the fork point, because the reviewed change then lands on other
 * content.
 *
 * @param {string} checkout
 * @param {string|null} baseSha
 * @param {string|null} [baseHead] the current commit of the base
 * @returns {Promise<string|null>} null when the fork point cannot be resolved
 */
export async function workingContentRevision(checkout, baseSha, baseHead = null) {
  if (!baseSha) return null;
  let base = await plainGit(['rev-parse', '--verify', '--quiet', `${baseSha}^{commit}`], checkout, { timeout: 5000 });
  if (!base.ok) return null;
  let baseRef = base.stdout.trim();
  let submodules = await changedSubmoduleDigests(checkout, baseRef);
  if (!submodules) return null;
  let files = await changedFiles(checkout, baseRef);
  let drift = await baseDrift(checkout, { baseSha, baseHead, files });
  if (!drift) return null;
  return contentRevision(files, file => path.join(checkout, file), [...submodules, ...drift]);
}

/**
 * @param {string[]} files
 * @param {(file: string) => string} locate where the bytes of a file are read
 * @param {string[]} [others] the digests of changedSubmoduleDigests, then those of baseDrift; without any the revision
 *   covers the files alone
 * @returns {Promise<string>}
 */
export async function contentRevision(files, locate, others = []) {
  let digests = await Promise.all([...files].sort().map(file => fs.readFile(locate(file))
    .then(body => `${file}:${sha256(body)}`, () => `${file}:deleted`)));
  return sha256([...digests, ...others].join('\0')).slice(0, 12);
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
  let fork = await plainGit(['merge-base', baseRef, 'HEAD'], checkout, { timeout: 5000, keepShallow: true });
  if (!fork.ok && fork.code !== 1) return null;
  let raw = await plainGit(['diff', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', fork.stdout.trim() || baseRef], checkout, { timeout: 15_000 });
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
    let files = await plainGit(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], dir, { timeout: 15_000 });
    return files.ok ? `${name}:added:${await contentRevision(files.stdout.split('\0').filter(Boolean), file => path.join(dir, file))}` : null;
  }
  let inner = await workingContentRevision(dir, basePin);
  return inner ? `${name}:${inner}` : null;
}
