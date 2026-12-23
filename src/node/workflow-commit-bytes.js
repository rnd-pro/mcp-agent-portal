import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainGit } from './git-command.js';

// The one rule for the content of a card commit, in the parent and in a submodule: each blob holds the bytes on disk that
// the audit read. Git can store other bytes in many ways (filters, encodings, keywords, hooks), so the result is compared
// and the settings are not judged. Two differences can be proved from the file on disk alone and are allowed: CRLF stored
// as LF, and the Git LFS pointer of that file.

const CONCURRENCY = 16;
const NAMED_PATHS = 5;
const LINK = '120000';
const GITLINK = '160000';
const CR = 13;
const LF = 10;

function blobHash(sha, size) {
  return createHash(sha.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`);
}

// The chunks of a file with each CRLF as LF. A CR at the end of a chunk waits for the next one.
async function* withLineFeeds(file) {
  let carried = false;
  for await (let chunk of createReadStream(file)) {
    let output = Buffer.allocUnsafe(chunk.length + 1);
    let length = 0;
    for (let byte of chunk) {
      if (carried && byte !== LF) output[length++] = CR;
      carried = byte === CR;
      if (!carried) output[length++] = byte;
    }
    yield output.subarray(0, length);
  }
  if (carried) yield Buffer.from([CR]);
}

async function holdsFile(sha, file, size) {
  let raw = blobHash(sha, size);
  let content = createHash('sha256');
  let read = 0;
  for await (let chunk of createReadStream(file)) {
    raw.update(chunk);
    content.update(chunk);
    read += chunk.length;
  }
  if (read !== size) return false;
  if (raw.digest('hex') === sha) return true;
  let pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${content.digest('hex')}\nsize ${size}\n`;
  if (blobHash(sha, pointer.length).update(pointer).digest('hex') === sha) return true;
  let normalizedSize = 0;
  for await (let chunk of withLineFeeds(file)) normalizedSize += chunk.length;
  if (normalizedSize === size) return false;
  let normalized = blobHash(sha, normalizedSize);
  for await (let chunk of withLineFeeds(file)) normalized.update(chunk);
  return normalized.digest('hex') === sha;
}

async function matchesDisk(dir, { mode, sha, file }) {
  let location = path.join(dir, file);
  let stat = await fs.lstat(location).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!sha) return !stat || stat.isDirectory();
  if (mode === GITLINK) {
    if (!await fs.access(path.join(location, '.git')).then(() => true, () => false)) return true;
    return (await plainGit(['rev-parse', 'HEAD'], location)).stdout.trim() === sha;
  }
  if (mode === LINK) {
    if (!stat?.isSymbolicLink()) return false;
    let target = await fs.readlink(location, { encoding: 'buffer' });
    return blobHash(sha, target.length).update(target).digest('hex') === sha;
  }
  return Boolean(stat?.isFile()) && holdsFile(sha, location, stat.size);
}

function treeEntries(output) {
  return output.split('\0').filter(Boolean).map(record => {
    let [, mode, sha, file] = record.match(/^(\d+) \w+ ([0-9a-f]+)\t([^]*)$/);
    return { mode, sha, file };
  });
}

async function changedEntries(dir, base, tree) {
  if (!base) {
    let all = await plainGit(['ls-tree', '-r', '-z', tree], dir, { timeout: 30_000 });
    return all.ok ? treeEntries(all.stdout) : null;
  }
  let diff = await plainGit(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', base, tree], dir, { timeout: 30_000 });
  if (!diff.ok) return null;
  let records = diff.stdout.split('\0');
  let entries = [];
  for (let at = 0; at + 1 < records.length; at += 2) {
    let [, mode, , sha] = records[at].split(' ');
    entries.push({ mode, sha: /^0+$/.test(sha) ? null : sha, file: records[at + 1] });
  }
  return entries;
}

// A listed file that the tree does not change: something hid its change, unless the tree holds the file as it is on disk.
async function unchangedEntries(dir, tree, files) {
  if (!files.length) return [];
  let listed = await plainGit(['--literal-pathspecs', 'ls-tree', '-z', tree, '--', ...files], dir, { timeout: 30_000 });
  if (!listed.ok) return null;
  let found = new Map(treeEntries(listed.stdout).map(entry => [entry.file, entry]));
  return files.map(file => found.get(file) ?? { mode: null, sha: null, file });
}

/**
 * Why a tree may not be committed: a file it changes, or a listed file, does not hold the bytes on disk.
 * @param {string} dir the checkout
 * @param {{ base: string|null, tree: string, paths?: string[], except?: string[] }} input `base` null checks every file of
 *   the tree; `except` names files that another tree commits
 * @returns {Promise<string|null>}
 */
export async function committedBytesRefusal(dir, { base, tree, paths = [], except = [] }) {
  let changed = await changedEntries(dir, base, tree);
  let known = new Set(changed?.map(entry => entry.file));
  let unchanged = changed && await unchangedEntries(dir, tree, paths.filter(file => !known.has(file)));
  if (!unchanged) return 'cannot compare the staged files with the files on disk';
  let skipped = new Set(except);
  let queue = [...changed, ...unchanged].filter(entry => !skipped.has(entry.file));
  let different = [];
  let work = async () => {
    for (let entry = queue.pop(); entry; entry = queue.pop()) {
      if (!await matchesDisk(dir, entry).catch(() => false)) different.push(entry.file);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  if (!different.length) return null;
  different.sort();
  let more = different.length > NAMED_PATHS ? ` and ${different.length - NAMED_PATHS} more` : '';
  return `the commit would not hold the audited bytes of ${different.slice(0, NAMED_PATHS).join(', ')}${more}: a Git filter, an encoding or `
    + 'keyword rule, or a change during the commit makes the stored file differ from the file on disk; do not change the Git settings, '
    + 'ask the owner of the project to decide how these files are committed';
}
