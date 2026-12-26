// The files of a design preview in a shared copy. Only files of the card are published: the audit covered nothing else, and
// other cards change the same checkout.
import fs from 'node:fs/promises';
import path from 'node:path';

import { plainGit } from '../git-command.js';
import { PreviewRefusal } from '../preview-publication/preview-refusal.js';
import { withScratchIndex } from '../workflow-commit-changes.js';
import { ABSENT, commitAt, filesRevision, heldAt } from './copy-files.js';

const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

function unreadable(what) {
  return new PreviewRefusal('worktree_unreadable', `${what}; ask again`);
}

/**
 * @typedef {object} PreviewSource
 * @property {boolean} committed the files come from the commit of the card, so what the checkout holds does not count
 * @property {(folder: string, listed: string[], target: string) => Promise<{ files: string[], from: string }>} open the files of the
 *   preview and the folder to read them from; `listed`: the files on disk, none for a committed preview
 * @property {(folder: string, copied: string[], target: string) => Promise<string>} revision the revision the audit of the card
 *   records, with the copied bytes in place of those on disk
 */

/**
 * @param {object} input
 * @param {string} input.dir the shared copy
 * @param {string[]} input.held the files the card holds
 * @param {{ sha: string, paths: string[] }|null} input.commit the commit that holds the files of the card, once it landed
 * @param {string[]} input.paths the files the card changed
 * @param {{ sha: string, paths?: string[] }[]} input.ownCommits all commits of the card, oldest first
 * @param {(file: string) => string|null} input.otherHolder another card that holds the file
 * @returns {PreviewSource}
 */
export function createPreviewSource({ dir, held, commit, paths, ownCommits, otherHolder }) {
  /** @type {Map<string, { mode: string, object: string }>} the committed files of the folder */
  let stored = new Map();

  async function readStored(sha, folder) {
    let tree = await plainGit(['ls-tree', '-r', '-z', '--full-tree', sha, '--', folder], dir, { env: LITERAL });
    if (!tree.ok) throw unreadable('the committed files of the preview cannot be read');
    for (let line of tree.stdout.split('\0').filter(Boolean)) {
      let [mode, , object] = line.slice(0, line.indexOf('\t')).split(' ');
      let file = line.slice(line.indexOf('\t') + 1);
      if (path.basename(file) !== '.DS_Store') stored.set(file, { mode, object });
    }
  }

  // An unchanged file of an earlier commit of the card.
  async function isFromOwnCommit(sha, file) {
    if (!stored.has(file) || !ownCommits.length) return false;
    let last = await plainGit(['log', '-1', '--format=%H', sha, '--', file], dir, { env: LITERAL, keepShallow: true });
    return last.ok && ownCommits.some(({ sha: own }) => own === last.stdout.trim());
  }

  async function assertOwn(sha, files) {
    let own = new Set(paths);
    for (let file of files) {
      if (own.has(file)) continue;
      // The files of a commit stay as they are, whoever holds them now.
      let holder = commit ? null : otherHolder(file);
      if (!holder && await isFromOwnCommit(sha, file)) continue;
      throw new PreviewRefusal('foreign_file', `${file} ${holder ? `belongs to card ${holder}` : 'is no change of this card, so its audit did not cover it'}. `
        + 'A preview from the shared copy holds only files this card made or changed: put it in a folder of its own.');
    }
  }

  // The preview would go live without a file the card made, when someone else deleted it. The newest commit of the card that
  // names a file tells whether the card deleted it itself.
  async function assertNoneGone(folder) {
    let seen = new Set(paths);
    for (let { sha, paths: committed = [] } of [...ownCommits].reverse()) {
      let named = committed.filter(file => file.startsWith(`${folder}/`) && !seen.has(file));
      named.forEach(file => seen.add(file));
      let held = await heldAt(dir, sha, named).catch(() => {
        throw unreadable('an earlier commit of the card cannot be read');
      });
      let gone = named.find(file => held.get(file) !== ABSENT && !stored.has(file) && path.basename(file) !== '.DS_Store');
      if (gone) {
        throw new PreviewRefusal('foreign_file', `${gone} is gone: this card committed it, and another change deleted it, so its audit did not cover that. `
          + 'Restore the file in this card, or put the preview in a folder of its own.');
      }
    }
  }

  // Other cards may have changed the files since the commit, also the attributes that say how Git writes them.
  async function extract(sha, target) {
    let files = [...stored.keys()];
    let written = await withScratchIndex(dir, async index => {
      let env = { ...index, GIT_ATTR_SOURCE: sha };
      let read = await plainGit(['read-tree', sha], dir, { env });
      return read.ok ? plainGit(['checkout-index', '-z', '--stdin', `--prefix=${target}/`], dir, { env, timeout: 120_000, input: files.join('\0') }) : read;
    });
    if (!written.ok || !written.value.ok) throw unreadable('the committed preview cannot be copied');
    for (let [file, { mode }] of stored) if (mode === '100755') await fs.chmod(path.join(target, file), 0o644);
    return files;
  }

  return {
    committed: Boolean(commit),

    async open(folder, listed, target) {
      let sha = commit?.sha ?? await commitAt(dir);
      await readStored(sha, folder);
      if (commit && !stored.size) throw new PreviewRefusal('invalid_path', 'the commit of the card holds no such preview folder');
      if (commit && stored.has(folder)) throw new PreviewRefusal('outside_preview', 'the preview folder must be a real folder in the commit of the card');
      await assertOwn(sha, new Set([...listed, ...stored.keys()]));
      await assertNoneGone(folder);
      return commit ? { files: await extract(sha, target), from: target } : { files: listed, from: dir };
    },

    async revision(folder, copied, target) {
      if (commit) return (await filesRevision(dir, commit.paths, { commit: commit.sha })).key;
      let copyOf = file => (file.startsWith(`${folder}/`) ? path.join(target, file) : null);
      let revision = await filesRevision(dir, held, { copyOf });
      let known = new Set(revision.paths);
      let rest = [...new Set([...copied, ...stored.keys()])].filter(file => !known.has(file));
      let hashed = await Promise.all(rest.map(file => (copied.includes(file)
        ? plainGit(['hash-object', `--path=${file}`, '--', path.join(target, file)], dir) : null)));
      let unseen = rest.find((file, index) => (hashed[index]?.ok ? hashed[index].stdout.trim() : ABSENT) !== stored.get(file)?.object);
      if (unseen) throw new PreviewRefusal('not_audited', `the audit was not shown this version of the file: ${unseen}`);
      return revision.key;
    },
  };
}
