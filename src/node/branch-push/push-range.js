// What a push would publish: every commit the remote does not have, not only the one that is pushed.
import { plainGit } from '../git-command.js';
import { fileHit, searchableText } from '../preview-publication/preview-content.js';
import { harmlessLength } from './harmless-values.js';

const SHOWN = 5;
const TIMEOUT_MS = 60_000;
const DIFF_TREE = ['-c', 'core.quotePath=false', 'diff-tree', '--stdin', '-r', '--root', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv'];

async function read(args, dir, input) {
  let result = await plainGit(args, dir, { timeout: TIMEOUT_MS, keepShallow: true, input });
  if (!result.ok) throw new Error(`the outgoing commits cannot be read: ${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout;
}

function shown(items) {
  return items.slice(0, SHOWN).join(', ') + (items.length > SHOWN ? ` and ${items.length - SHOWN} more` : '');
}

// The merge the shared copy makes of its base: exactly what Git makes of the two parents, so it adds nothing of its own.
async function isPlainMerge(dir, commit, parents) {
  if (parents.length !== 2) return false;
  let merged = await plainGit(['merge-tree', '--write-tree', '--no-messages', ...parents], dir, { timeout: TIMEOUT_MS, keepShallow: true });
  return merged.ok && merged.stdout.trim() === (await read(['rev-parse', `${commit}^{tree}`], dir)).trim();
}

function isIn(folder, file) {
  let plain = text => text.normalize('NFC').toLowerCase();
  return `${plain(file)}/`.startsWith(plain(folder));
}

// The added lines by file. Inside a hunk no line starts with `diff`.
function addedText(patch) {
  let added = new Map();
  let file = '';
  let isHunk = false;
  for (let line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) isHunk = false;
    else if (line.startsWith('@@ ')) isHunk = true;
    else if (!isHunk && line.startsWith('+++ ')) file = line.slice(4).replace(/^"?b\/|"?\t?$/g, '');
    else if (isHunk && line.startsWith('+')) added.set(file, `${added.get(file) ?? ''}${line.slice(1)}\n`);
  }
  return added;
}

/**
 * Why the commits of a push may not leave the machine, or null.
 * @param {object} range
 * @param {string} range.dir a checkout of the repository
 * @param {string} range.sha the commit to push
 * @param {string[]} range.heads the commits the branches of the remote are on; one that is not known here counts for nothing
 * @param {(sha: string) => boolean} range.isRecorded whether a card made this commit
 * @param {string[]} range.excludedPaths
 * @returns {Promise<{ code: string, reason: string }|null>}
 */
export async function rangeRefusal({ dir, sha, heads, isRecorded, excludedPaths }) {
  let list = await read(['rev-list', '--parents', '--ignore-missing', '--stdin'], dir, [sha, ...heads.map(head => `^${head}`), ''].join('\n'));
  let commits = list.split('\n').filter(Boolean).map(line => line.split(' '));
  let foreign = [];
  for (let [commit, ...parents] of commits) {
    if (!isRecorded(commit) && !await isPlainMerge(dir, commit, parents)) foreign.push(commit.slice(0, 12));
  }
  if (foreign.length) {
    return {
      code: 'foreign_commits',
      reason: `the push would also publish commits no card made and the remote does not have: ${shown(foreign)}`,
    };
  }
  let own = commits.filter(([, ...parents]) => parents.length < 2).map(([commit]) => commit);
  if (!own.length) return null;
  let input = `${own.join('\n')}\n`;
  let files = [...new Set((await read([...DIFF_TREE, '--name-only', '-z'], dir, input)).split('\0').filter(Boolean))];
  let excluded = files.filter(file => excludedPaths.some(folder => isIn(folder, file)));
  if (excluded.length) return { code: 'excluded_path', reason: `the permission keeps these files out of a push: ${shown(excluded)}` };
  let added = addedText(await read([...DIFF_TREE, '-p', '-U0', '--text', '--src-prefix=a/', '--dst-prefix=b/'], dir, input));
  added.set('the commit message', await read(['log', '--no-walk', '--format=%B', '--stdin'], dir, input));
  let hits = [...added].map(([file, text]) => [file, fileHit(file, searchableText(Buffer.from(text)), harmlessLength)]).filter(([, hit]) => hit);
  return hits.length ? { code: 'content_refused', reason: `outgoing changes hold content that may not be published: ${shown(hits.map(([file, hit]) => `${file} (${hit})`))}` } : null;
}
