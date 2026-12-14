import {
  WORKTREE,
  readBlobHunks,
  readBlobText,
  readRangeChanges,
  readWorkingText,
} from './git-review-range.js';
import { anchorExcerpt, reanchorComment, reanchorWorkingComment } from './review-anchors.js';
import { entryDir } from './review-entries.js';
import { WORKTREE_ENTRY, currentRound, makeReviewId, reviewError } from './review-store.js';

// Anchored comments of a review set: added on one side of a file's diff with the anchored text and its context,
// resolved only by the owner, and re-anchored when a head moves (section 7 "Re-anchoring").

/**
 * @param {unknown} value
 * @returns {number}
 */
function lineOf(value) {
  let line = Number(value);
  if (!Number.isInteger(line) || line < 1) throw reviewError(`Invalid line: ${value}`);
  return line;
}

/**
 * The comments after the entries' heads moved from `previous` to `next`: open head-side comments follow their lines,
 * become outdated when their lines changed, or orphaned when their file or range is gone.
 * @param {object} input
 * @param {Array<object>} input.comments
 * @param {Array<object>} input.previous entries before the move
 * @param {Array<object>} input.next entries after the move
 * @param {string} input.projectDir
 * @returns {Promise<Array<object>>}
 */
export async function reanchorComments({ comments, previous, next, projectDir }) {
  let before = new Map(previous.map((entry) => [entry.id, entry]));
  let after = new Map(next.map((entry) => [entry.id, entry]));
  let moves = new Map();
  let movesOf = async (entry, from) => {
    if (!moves.has(entry.id)) moves.set(entry.id, (await readRangeChanges(entryDir(projectDir, entry), from, entry.head)).changes);
    return moves.get(entry.id);
  };
  let result = [];
  for (let comment of comments) {
    let old = before.get(comment.entryId);
    let current = after.get(comment.entryId);
    if (comment.state !== 'open' || comment.side !== 'modified' || !old || old.head === current?.head) {
      result.push(comment);
      continue;
    }
    if (!current || current.available === false) {
      result.push(reanchorComment(comment, {
        present: false,
        blob: null,
        path: comment.path,
        hunks: null,
        text: null,
        revision: current?.head ?? '',
      }));
      continue;
    }
    let dir = entryDir(projectDir, current);
    let change = (await movesOf(current, old.head)).find((item) => item.oldPath === comment.path || item.path === comment.path);
    let present = change?.status !== 'deleted';
    let blob = change ? change.newBlob : comment.blob;
    result.push(reanchorComment(comment, {
      present,
      blob,
      path: change?.path ?? comment.path,
      hunks: change && present ? await readBlobHunks(dir, comment.blob, blob) : null,
      text: change && present ? await readBlobText(dir, blob) : null,
      revision: current.head,
    }));
  }
  return result;
}

/**
 * @param {object} comment
 * @returns {boolean} whether the comment follows the content of an uncommitted file
 */
export function followsWorkingTree(comment) {
  return comment.entryId === WORKTREE_ENTRY && comment.state === 'open' && comment.side === 'modified';
}

/**
 * The comments after the uncommitted files of the checkout changed: an open comment on a working-tree file follows its
 * excerpt when the file's content changed, becomes outdated when its lines changed, or orphaned when the file (or every
 * uncommitted change) is gone. Commit ranges are left to `reanchorComments`.
 * @param {object} input
 * @param {Array<object>} input.comments
 * @param {object|null} input.entry the working-tree entry as it is now, null for a clean checkout
 * @param {string} input.projectDir
 * @returns {Promise<{ comments: Array<object>, changed: boolean }>}
 */
export async function reanchorWorktreeComments({ comments, entry, projectDir }) {
  let { changes } = entry ? await readRangeChanges(projectDir, entry.base, WORKTREE) : { changes: [] };
  let changed = false;
  let result = [];
  for (let comment of comments) {
    if (!followsWorkingTree(comment)) {
      result.push(comment);
      continue;
    }
    let change = changes.find((item) => item.path === comment.path || item.oldPath === comment.path);
    let present = Boolean(change) && change.status !== 'deleted';
    let blob = change?.newBlob ?? null;
    let next = reanchorWorkingComment(comment, {
      present,
      blob,
      path: change?.path ?? comment.path,
      text: present && blob !== comment.blob ? await readWorkingText(projectDir, change.path) : null,
    });
    if (JSON.stringify(next) !== JSON.stringify(comment)) changed = true;
    result.push(next);
  }
  return {
    comments: result,
    changed,
  };
}

/**
 * @param {object} context
 * @param {ReturnType<typeof import('./review-store.js').createReviewStore>} context.store
 * @param {(id: string) => object} context.load
 * @param {(set: object, entryId: string) => Promise<{ entry: object, dir: string }>} context.entryOf
 * @param {(dir: string, entry: object, filePath: string) => Promise<object>} context.changeOf
 * @param {() => number} context.now
 */
export function createCommentOperations({ store, load, entryOf, changeOf, now }) {
  /**
   * An anchored comment of the open round on one side of a file's diff.
   * @param {string} id
   * @param {{ entry: string, path: string, side: string, startLine: number, endLine?: number, hunkHeader?: string, body: string }} input
   * @param {{ principal?: { label?: string } }} [context]
   */
  function addComment(id, input, context = {}) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let body = String(input.body ?? '').trim();
      if (!body) throw reviewError('The comment is empty.');
      let side = input.side === 'original' ? 'original' : 'modified';
      let startLine = lineOf(input.startLine);
      let endLine = input.endLine === undefined || input.endLine === null ? startLine : lineOf(input.endLine);
      if (endLine < startLine) throw reviewError('The comment ends before it starts.');
      let { entry, dir } = await entryOf(set, input.entry);
      let change = await changeOf(dir, entry, input.path);
      let blob = side === 'original' ? change.oldBlob : change.newBlob;
      let text = side === 'modified' && entry.head === WORKTREE ? await readWorkingText(dir, change.path) : await readBlobText(dir, blob);
      if (text !== null && endLine > text.split('\n').length) throw reviewError('The comment is outside the file.');
      let comment = {
        id: makeReviewId('comment'),
        round: currentRound(set).number,
        entryId: entry.id,
        repoLabel: entry.kind === 'worktree' ? `${entry.label} (working tree)` : entry.label,
        path: change.path,
        side,
        revision: side === 'original' ? entry.base : entry.head,
        blob,
        startLine,
        endLine,
        hunkHeader: String(input.hunkHeader ?? '').slice(0, 300),
        excerpt: anchorExcerpt(text, startLine, endLine),
        body: body.slice(0, 20_000),
        state: 'open',
        author: context.principal?.label ?? 'human',
        createdAt: now(),
      };
      set.comments.push(comment);
      store.save(set);
      return comment;
    });
  }

  function updateComment(id, commentId, change) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let comment = set.comments.find((item) => item.id === commentId);
      if (!comment) throw reviewError(`Unknown comment: ${commentId}`, 'not_found');
      let result = change(set, comment);
      store.save(set);
      return result;
    });
  }

  /**
   * Only the owner resolves a comment; it stays in its round and is listed as resolved in the current one.
   * @param {string} id
   * @param {{ commentId: string }} input
   */
  function resolveComment(id, { commentId }) {
    return updateComment(id, commentId, (set, comment) => {
      if (comment.state === 'resolved') return comment;
      comment.stateBeforeResolve = comment.state;
      comment.state = 'resolved';
      comment.resolvedRound = currentRound(set).number;
      return comment;
    });
  }

  /**
   * A comment of the open round can be withdrawn before the round is submitted.
   * @param {string} id
   * @param {{ commentId: string }} input
   */
  function removeComment(id, { commentId }) {
    return updateComment(id, commentId, (set, comment) => {
      if (comment.round !== currentRound(set).number) throw reviewError('Only a comment of the open round can be removed.');
      set.comments = set.comments.filter((item) => item.id !== commentId);
      return { removed: commentId };
    });
  }

  return {
    addComment,
    resolveComment,
    removeComment,
  };
}
