// What a push would publish: every commit the remote does not have, not only the one that is pushed.
import { plainGit } from '../git-command.js';
import { fileHit, searchableText } from '../preview-publication/preview-content.js';
import { createPacer } from '../workspace-lifecycle/sliced.js';
import { quotedName } from './capped-lines.js';
import { harmlessLength } from './harmless-values.js';

const SHOWN = 5;
const TIMEOUT_MS = 60_000;
// One file is checked without a pause: this much takes about 150 ms.
const FILE_LENGTH = 8_000_000;
const DIFF_TREE = ['-c', 'core.quotePath=false', 'diff-tree', '--stdin', '-r', '--root', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv'];

async function read(args, dir, input) {
  let result = await plainGit(args, dir, { timeout: TIMEOUT_MS, keepShallow: true, input });
  if (!result.ok) throw new Error(`the outgoing commits cannot be read: ${(result.stderr || result.error?.message || '').trim()}`, { cause: result.error });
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
async function addedText(patch, pace) {
  let added = new Map();
  let file = '';
  let isHunk = false;
  for (let start = 0, end; start < patch.length; start = end + 1) {
    await pace();
    end = patch.indexOf('\n', start);
    if (end < 0) end = patch.length;
    let line = patch.slice(start, end);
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
  if (!commits.length) return null;
  let own = commits.filter(([, ...parents]) => parents.length < 2).map(([commit]) => `${commit}\n`).join('');
  let fields = (await read([...DIFF_TREE, '--name-status', '-z'], dir, own)).split('\0');
  let files = new Set(fields.filter((_, index) => index % 2));
  let excluded = [...files].filter(file => excludedPaths.some(folder => isIn(folder, file)));
  if (excluded.length) return { code: 'excluded_path', reason: `the permission keeps these files out of a push: ${shown(excluded.map(quotedName))}` };
  let patch = await read([...DIFF_TREE, '-p', '-U0', '--text', '--src-prefix=a/', '--dst-prefix=b/'], dir, own).catch(error => {
    if (error.cause?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    return null;
  });
  if (patch === null) return { code: 'too_large', reason: 'the outgoing changes are too large to be checked' };
  let pace = createPacer();
  let added = await addedText(patch, pace);
  let large = [...added].filter(([, text]) => text.length > FILE_LENGTH).map(([file]) => quotedName(file));
  if (large.length) return { code: 'too_large', reason: `the added text of these files is too large to be checked: ${shown(large)}` };
  // Also a file without an added line has a name. A name that goes away is on the remote, or came with an earlier of these commits.
  for (let [index, file] of fields.entries()) if (index % 2 && fields[index - 1] !== 'D' && !added.has(file)) added.set(file, '');
  let texts = [...added].map(([file, text]) => [file, text, quotedName(file)]);
  texts.push(['', await read(['log', '--no-walk', '--format=%B', '--stdin'], dir, commits.map(([commit]) => `${commit}\n`).join('')), 'the commit message']);
  let hits = [];
  for (let [file, text, name] of texts) {
    await pace();
    let hit = fileHit(file, searchableText(Buffer.from(text)), harmlessLength);
    if (hit) hits.push(`${name} (${hit})`);
  }
  return hits.length ? { code: 'content_refused', reason: `outgoing changes hold content that may not be published: ${shown(hits)}` } : null;
}
