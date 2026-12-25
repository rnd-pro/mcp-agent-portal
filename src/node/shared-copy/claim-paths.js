// Which paths a card may hold in a shared copy: exact files a commit can carry, named as Git names them.
import fs from 'node:fs/promises';
import path from 'node:path';

import { plainGit } from '../git-command.js';
import { isCommitForbiddenPath } from '../workflow-commit-policy.js';
import { CARD_FOLDERS } from './copy-files.js';

const NAMED = 5;

/**
 * A path as Git names it, or null when it is not a plain path of a file in the checkout.
 * @param {string} dir
 * @param {string} file absolute or relative to the checkout
 * @returns {string|null}
 */
function gitPath(dir, file) {
  let relative = path.isAbsolute(file) ? path.relative(dir, file) : path.normalize(file);
  let parts = relative.split(path.sep);
  if (!relative || relative === '.' || parts.includes('..') || path.isAbsolute(relative) || parts.at(-1) === '' || parts[0] === '.git') return null;
  return parts.join('/');
}

// The name on disk can differ in letter case, and a folder on the way can be a link: both would let two cards hold one file.
async function placeProblem(dir, file) {
  let current = dir;
  let parts = file.split('/');
  for (let index = 0; index < parts.length; index += 1) {
    let isLast = index === parts.length - 1;
    let names = await fs.readdir(current).catch(() => []);
    let part = parts[index];
    let same = names.find(name => name === part) ?? names.find(name => name.normalize('NFC').toLowerCase() === part.normalize('NFC').toLowerCase());
    if (!same) return null;
    let stat = await fs.lstat(path.join(current, part)).catch(() => null);
    if (same !== part && stat) return `is written ${[...parts.slice(0, index), same].join('/')} on disk`;
    if (!stat) return null;
    if (!isLast && stat.isSymbolicLink()) return 'is reached through a link';
    if (isLast && stat.isDirectory()) return 'is a folder; name each file';
    if (!isLast && !stat.isDirectory()) return 'needs a folder where a file is';
    current = path.join(current, part);
  }
  return null;
}

async function ignoredPaths(dir, files) {
  let ignored = [];
  for (let file of files) {
    // Git answers by its exit code, and says nothing when the file is not ignored. A tracked file is never ignored.
    let check = await plainGit(['check-ignore', '--quiet', '--', `./${file}`], dir);
    if (check.ok) ignored.push(file);
    else if (check.stderr.trim()) throw new Error(`the ignore rules for ${file} cannot be read: ${check.stderr.trim()}`);
  }
  return ignored;
}

/**
 * The files of a request as claim paths, or why the request cannot be granted.
 * @param {string} dir the shared copy
 * @param {string[]} files
 * @returns {Promise<{ paths: string[], problem: string|null }>}
 */
export async function claimPaths(dir, files) {
  let problems = [];
  let paths = [];
  for (let file of new Set(files)) {
    let named = gitPath(dir, file);
    let problem = !named || /[*?]/.test(named) ? 'is not the path of one file in the repository'
      : isCommitForbiddenPath(named) ? `is never committed; put it in the folder of the card under ${CARD_FOLDERS}/`
        : await placeProblem(dir, named);
    if (problem) problems.push(`${file} ${problem}`);
    else if (!paths.includes(named)) paths.push(named);
  }
  if (paths.length) {
    for (let file of await ignoredPaths(dir, paths)) problems.push(`${file} is ignored by Git; put it in the folder of the card under ${CARD_FOLDERS}/`);
  }
  let more = problems.length > NAMED ? ` and ${problems.length - NAMED} more` : '';
  return { paths, problem: problems.length ? `${problems.slice(0, NAMED).join('; ')}${more}` : null };
}
