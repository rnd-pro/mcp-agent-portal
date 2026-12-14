// Comment anchors of a review set and their re-anchoring when a repository's head moves: lines outside every changed
// block move with the blocks before them and stay open; lines a block touches become outdated (the comment keeps its
// original text and gets a best match, labelled approximate); a file that left the range makes the comment orphaned.

export const COMMENT_STATES = [
  'open',
  'resolved',
  'outdated',
  'orphaned',
];

export const ANCHOR_CONTEXT_LINES = 2;

/**
 * @typedef {object} BlobHunk
 * @property {number} oldStart
 * @property {number} oldCount
 * @property {number} newStart
 * @property {number} newCount
 */

/**
 * The anchored lines with two lines of context on each side, from the file text the comment was made on.
 * @param {string|null} text
 * @param {number} startLine
 * @param {number} endLine
 * @returns {{ before: string[], lines: string[], after: string[] }}
 */
export function anchorExcerpt(text, startLine, endLine) {
  if (typeof text !== 'string') {
    return {
      before: [],
      lines: [],
      after: [],
    };
  }
  let all = text.split('\n');
  let first = Math.max(1, startLine);
  let last = Math.min(all.length, Math.max(first, endLine));
  return {
    before: all.slice(Math.max(0, first - 1 - ANCHOR_CONTEXT_LINES), first - 1),
    lines: all.slice(first - 1, last),
    after: all.slice(last, last + ANCHOR_CONTEXT_LINES),
  };
}

/**
 * Maps a line range through the changed blocks between two versions of a file.
 * @param {BlobHunk[]} hunks from `git diff -U0 old new`
 * @param {number} startLine
 * @param {number} endLine
 * @returns {{ moved: boolean, startLine: number, endLine: number }} moved is false when a block touches the range
 */
export function mapLineRange(hunks, startLine, endLine) {
  let offset = 0;
  for (let hunk of hunks) {
    // A pure insertion (oldCount 0) sits after old line oldStart; a change replaces oldStart..oldStart+oldCount-1.
    let changedFirst = hunk.oldCount === 0 ? hunk.oldStart + 0.5 : hunk.oldStart;
    let changedLast = hunk.oldCount === 0 ? hunk.oldStart + 0.5 : hunk.oldStart + hunk.oldCount - 1;
    if (changedLast < startLine) {
      offset += hunk.newCount - hunk.oldCount;
      continue;
    }
    if (changedFirst > endLine) break;
    return {
      moved: false,
      startLine,
      endLine,
    };
  }
  return {
    moved: true,
    startLine: startLine + offset,
    endLine: endLine + offset,
  };
}

/**
 * The line in a new text where the anchored lines best appear again, or null. Exact match of the first anchored line
 * nearest to the old position; it is a suggestion only.
 * @param {string|null} text
 * @param {{ lines: string[] }} excerpt
 * @param {number} near
 * @returns {number|null}
 */
export function bestMatchLine(text, excerpt, near) {
  let needle = excerpt?.lines?.find((line) => line.trim());
  if (typeof text !== 'string' || !needle) return null;
  let best = null;
  text.split('\n').forEach((line, index) => {
    if (line.trim() !== needle.trim()) return;
    let candidate = index + 1;
    if (best === null || Math.abs(candidate - near) < Math.abs(best - near)) best = candidate;
  });
  return best;
}

/**
 * The next state of one open comment on the head side after its file moved from `comment.blob` to `next`.
 * @param {object} comment
 * @param {{ present: boolean, blob: string|null, path: string, hunks: BlobHunk[]|null, text: string|null, revision: string }} next
 * @returns {object} the updated comment (a copy)
 */
export function reanchorComment(comment, next) {
  if (comment.state !== 'open' || comment.side !== 'modified') return comment;
  if (!next.present) {
    return {
      ...comment,
      state: 'orphaned',
    };
  }
  if (next.blob && next.blob === comment.blob) {
    return {
      ...comment,
      path: next.path,
      revision: next.revision,
    };
  }
  if (!next.hunks) {
    return {
      ...comment,
      state: 'outdated',
      suggestedLine: bestMatchLine(next.text, comment.excerpt, comment.startLine),
    };
  }
  let mapped = mapLineRange(next.hunks, comment.startLine, comment.endLine);
  if (!mapped.moved) {
    return {
      ...comment,
      state: 'outdated',
      suggestedLine: bestMatchLine(next.text, comment.excerpt, comment.startLine),
    };
  }
  return {
    ...comment,
    path: next.path,
    blob: next.blob,
    revision: next.revision,
    startLine: mapped.startLine,
    endLine: mapped.endLine,
  };
}
