import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainGit, plainGitOver } from './git-command.js';

// The one rule for the content of a card commit, in the parent and in a submodule: each blob holds the bytes on disk that
// the audit read. Git can store other bytes in many ways (filters, encodings, keywords, hooks), so the result is compared
// and the settings are not judged. Two differences can be proved from the file on disk alone and are allowed: CRLF stored
// as LF in a file without NUL bytes, and the Git LFS pointer of that file.

const CONCURRENCY = 16;
const NAMED_PATHS = 5;
const LINK = '120000';
const GITLINK = '160000';
const EXECUTABLE = '100755';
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
  let binary = false;
  for await (let chunk of createReadStream(file)) {
    raw.update(chunk);
    content.update(chunk);
    read += chunk.length;
    binary ||= chunk.includes(0);
  }
  if (read !== size) return false;
  if (raw.digest('hex') === sha) return true;
  let pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${content.digest('hex')}\nsize ${size}\n`;
  if (blobHash(sha, pointer.length).update(pointer).digest('hex') === sha) return true;
  if (binary) return false;
  let normalizedSize = 0;
  for await (let chunk of withLineFeeds(file)) normalizedSize += chunk.length;
  if (normalizedSize === size) return false;
  let normalized = blobHash(sha, normalizedSize);
  for await (let chunk of withLineFeeds(file)) normalized.update(chunk);
  return normalized.digest('hex') === sha;
}

// Reads names on disk as they are: a folder that is a symlink holds none of the paths below it.
function diskReader(dir) {
  let folders = new Map();
  let names = new Map();
  let once = (cache, key, read) => {
    if (!cache.has(key)) cache.set(key, read());
    return cache.get(key);
  };
  let stat = async file => fs.lstat(path.join(dir, file)).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  let isFolder = folder => folder === '.' || once(folders, folder, async () => (
    await isFolder(path.posix.dirname(folder)) && Boolean((await stat(folder))?.isDirectory())
  ));
  // A file system that ignores case finds `A.txt` for `a.txt`.
  let isNamed = async file => file === '.' || (await isNamed(path.posix.dirname(file))
    && (await once(names, path.posix.dirname(file), async () => (
      new Set((await fs.readdir(path.join(dir, path.posix.dirname(file)))).map(name => name.normalize()))
    ))).has(path.posix.basename(file).normalize()));
  return {
    stat: async file => (await isFolder(path.posix.dirname(file)) ? stat(file) : null),
    isNamed,
  };
}

const CAUSES = {
  content: 'the stored bytes differ from the file on disk. A Git filter, an encoding or keyword rule, or a change during the commit causes this; '
    + 'do not change the Git settings, ask the owner of the project to decide how these files are committed',
  leftover: 'the commit removes the file, but it is still on disk',
  missing: 'the commit holds the file, but it is not on disk',
  kind: 'the commit holds another kind of file than the disk',
  target: 'the symlink on disk has another target',
  executable: 'the commit makes the file executable, but it is not executable on disk',
  submodule: 'the submodule is checked out at another commit',
  unreadable: 'the file on disk cannot be read',
};

async function differenceOf(dir, disk, { oldMode, mode, sha, file }, pinMove) {
  // After a pin move a removed path can stay on disk as an untracked or ignored file.
  if (!sha && pinMove) return null;
  let stat = await disk.stat(file);
  if (!sha) return stat && !stat.isDirectory() && await disk.isNamed(file) ? 'leftover' : null;
  let location = path.join(dir, file);
  if (mode === GITLINK) {
    if (!await fs.access(path.join(location, '.git')).then(() => true, () => false)) return null;
    return (await plainGit(['rev-parse', 'HEAD'], location)).stdout.trim() === sha ? null : 'submodule';
  }
  if (!stat) return 'missing';
  if (mode === LINK) {
    if (!stat.isSymbolicLink()) return 'kind';
    let target = await fs.readlink(location, { encoding: 'buffer' });
    return blobHash(sha, target.length).update(target).digest('hex') === sha ? null : 'target';
  }
  if (!stat.isFile()) return 'kind';
  if (!await holdsFile(sha, location, stat.size)) return 'content';
  // With core.fileMode=false the index can hold a bit that the disk does not show; an update of a submodule may bring one.
  return !pinMove && mode === EXECUTABLE && oldMode !== EXECUTABLE && !(stat.mode & 0o100) ? 'executable' : null;
}

function treeEntries(output) {
  return output.split('\0').filter(Boolean).map(record => {
    let [, mode, sha, file] = record.match(/^(\d+) \w+ ([0-9a-f]+)\t([^]*)$/);
    return { oldMode: mode, mode, sha, file };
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
    let [oldMode, mode, , sha] = records[at].slice(1).split(' ');
    entries.push({ oldMode, mode, sha: /^0+$/.test(sha) ? null : sha, file: records[at + 1] });
  }
  return entries;
}

// A listed file that the tree does not change: something hid its change, unless the tree holds the file as it is on disk.
async function unchangedEntries(dir, tree, files) {
  if (!files.length) return [];
  let listed = await plainGitOver(['--literal-pathspecs', 'ls-tree', '-z', tree], files, dir, { timeout: 30_000 });
  if (!listed.ok) return null;
  let found = new Map(treeEntries(listed.stdout).map(entry => [entry.file, entry]));
  return files.map(file => found.get(file) ?? { mode: null, sha: null, file });
}

/**
 * Why a tree may not be committed: a file it changes, or a listed file, does not hold the bytes on disk.
 * @param {string} dir the checkout
 * @param {{ base: string|null, tree: string, paths?: string[], except?: string[], pinMove?: boolean }} input `base` null checks
 *   every file of the tree; `except` names files that another tree commits; `pinMove` marks commits that already exist in a submodule
 * @returns {Promise<string|null>}
 */
export async function committedBytesRefusal(dir, { base, tree, paths = [], except = [], pinMove = false }) {
  let changed = await changedEntries(dir, base, tree);
  let known = new Set(changed?.map(entry => entry.file));
  let unchanged = changed && await unchangedEntries(dir, tree, paths.filter(file => !known.has(file)));
  if (!unchanged) return 'cannot compare the staged files with the files on disk';
  let skipped = new Set(except);
  let queue = [...changed, ...unchanged].filter(entry => !skipped.has(entry.file));
  let disk = diskReader(dir);
  let different = new Map();
  let work = async () => {
    for (let entry = queue.pop(); entry; entry = queue.pop()) {
      let cause = await differenceOf(dir, disk, entry, pinMove).catch(() => 'unreadable');
      if (cause) different.set(cause, [...(different.get(cause) ?? []), entry.file]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  if (!different.size) return null;
  let parts = Object.keys(CAUSES).filter(cause => different.has(cause)).map(cause => {
    let files = different.get(cause).sort();
    let more = files.length > NAMED_PATHS ? ` and ${files.length - NAMED_PATHS} more` : '';
    return `${files.slice(0, NAMED_PATHS).join(', ')}${more}: ${CAUSES[cause]}`;
  });
  return `the commit would not hold the audited files. ${parts.join('. ')}`;
}
