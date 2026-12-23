import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainGit } from '../git-command.js';

// What the base changed under a card after its fork point, so that an audit of the card is not kept for other content.

const SUBMODULE_MODE = '160000';
const LINK_MODE = '120000';
const EXECUTABLE_MODE = '100755';

// Path to mode and object of the new side, from `git diff --raw -z`.
async function rawChanges(checkout, revisions) {
  let diff = await plainGit(['diff', '--raw', '--no-abbrev', '-z', '--no-renames', '--relative', '--ignore-submodules=dirty', ...revisions], checkout, { timeout: 15_000 });
  if (!diff.ok) return null;
  let fields = diff.stdout.split('\0');
  let changes = new Map();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    let [oldMode, mode, , object] = fields[index].slice(1).split(' ');
    changes.set(fields[index + 1], { object, mode, submodule: [oldMode, mode].includes(SUBMODULE_MODE) });
  }
  return changes;
}

// Git compares the index too, so it reports an untracked file or a submodule that is not staged although the checkout holds
// what the base does.
async function holdsEntry(checkout, file, { object, mode }) {
  let location = path.join(checkout, file);
  let stat = await fs.lstat(location).catch(() => null);
  if (stat?.isSymbolicLink()) {
    let target = await fs.readlink(location, { encoding: 'buffer' });
    let hash = createHash(object.length === 64 ? 'sha256' : 'sha1').update(`blob ${target.length}\0`).update(target);
    return mode === LINK_MODE && hash.digest('hex') === object;
  }
  if (stat?.isFile() && (mode === LINK_MODE || Boolean(stat.mode & 0o100) !== (mode === EXECUTABLE_MODE))) return false;
  let held = stat?.isFile() ? await plainGit(['hash-object', '--', file], checkout, { timeout: 15_000 })
    : stat?.isDirectory() ? await plainGit(['rev-parse', 'HEAD'], location, { timeout: 5000 }) : null;
  return Boolean(held?.ok) && held.stdout.trim() === object;
}

/**
 * The given files and the submodule pins of the checkout that the base changed after the fork point, with the content
 * the base holds now. What the base holds exactly as the checkout does, such as after the merge of the card's own commit,
 * is no drift.
 *
 * @param {string} checkout
 * @param {{ baseSha: string, baseHead: string|null, files: string[] }} change
 * @returns {Promise<string[]|null>} null when the base cannot be compared
 */
export async function baseDrift(checkout, { baseSha, baseHead, files }) {
  if (!baseHead || baseHead === baseSha) return [];
  let moved = await rawChanges(checkout, [baseSha, baseHead]);
  let own = moved?.size ? await rawChanges(checkout, [baseSha]) : new Map();
  if (!moved || !own) return null;
  let both = [...moved].filter(([file]) => files.includes(file) || own.get(file)?.submodule);
  if (!both.length) return [];
  let differs = await rawChanges(checkout, [baseHead]);
  if (!differs) return null;
  let drift = [];
  for (let [file, entry] of both) {
    if (differs.has(file) && !await holdsEntry(checkout, file, entry)) drift.push(`base:${file}:${entry.mode}:${entry.object}`);
  }
  return drift.sort();
}
