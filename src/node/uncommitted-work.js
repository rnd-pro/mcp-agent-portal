// The uncommitted work of a project, for the prompt its orchestrator gets anyway. It only reads, wakes nobody and says
// nothing about files a run in progress may be writing.
import fs from 'node:fs/promises';
import path from 'node:path';

import { cappedLines, quotedName } from './branch-push/capped-lines.js';
import { changedPaths } from './workflow-commit-changes.js';

const TIMEOUT_MS = 5000;
const FRESH_MS = 60_000;
const OWN_COPIES_PER_TURN = 5;
const SHOWN_FILES = 3;

/**
 * @typedef {object} WorkCard
 * @property {string} id
 * @property {string} columnId
 * @property {string|null} ownCopy the folder of its own copy
 */

/**
 * @param {object} deps
 * @param {(projectId: string) => WorkCard[]} deps.cardsOf
 * @param {(projectId: string) => string|null} deps.folderOf the main checkout of a project
 * @param {(projectId: string) => import('./shared-copy/file-claims.js').CopyRecord[]} deps.sharedOf the shared copies its cards work in
 * @param {(cardId: string) => boolean} deps.isRunning
 * @param {(dir: string) => boolean} deps.hasRun whether a run works in a folder now
 * @param {(cardId: string) => number|null} deps.lastRunAt when the last run of a card ended
 * @param {() => number} deps.now
 * @returns {(projectId: string|null|undefined) => Promise<string>}
 */
export function createUncommittedWork({ cardsOf, folderOf, sharedOf, isRunning, hasRun, lastRunAt, now }) {
  /** @type {Map<string, { at: number, files: string[]|null }>} the last look at each folder; no files: it could not be read */
  let seen = new Map();

  async function look(dir) {
    if (now() - (seen.get(dir)?.at ?? -Infinity) < FRESH_MS) return;
    let at = now();
    // A project folder without a repository of its own, or a copy that is gone, holds nothing to report.
    let isCheckout = await fs.access(path.join(dir, '.git')).then(() => true, () => false);
    let changed = isCheckout ? await changedPaths(dir, { timeout: TIMEOUT_MS, isReadOnly: true }).catch(() => null) : { ok: true, entries: [] };
    seen.set(dir, { at, files: changed?.ok ? changed.entries.map(entry => entry.path) : null });
  }

  function text(files, since) {
    let names = files.slice(0, SHOWN_FILES).map(quotedName).join(', ') + (files.length > SHOWN_FILES ? ', ...' : '');
    return `${files.length} changed files${since ? ` since ${new Date(since).toISOString()}` : ''}: ${names}`;
  }

  function sharedLines(record, cards) {
    let changed = new Set(seen.get(record.path)?.files);
    let held = Map.groupBy(record.claims.filter(claim => changed.has(claim.path)), claim => claim.cardId);
    let lines = cards.filter(card => held.has(card.id) && !isRunning(card.id))
      .map(card => `- ${card.id} in ${card.columnId}, shared copy: ${text(held.get(card.id).map(claim => claim.path), lastRunAt(card.id))}`);
    // While a run works there, a file no card holds may be its own.
    let isQuiet = !hasRun(record.path) && !record.runs.length;
    let claimed = new Set(record.claims.map(claim => claim.path));
    let loose = isQuiet ? [...changed].filter(file => !claimed.has(file)) : [];
    let since = record.unassigned.filter(entry => loose.includes(entry.path)).map(entry => entry.at);
    return loose.length ? [...lines, `- shared copy, held by no card: ${text(loose, since.length ? Math.min(...since) : null)}`] : lines;
  }

  return async projectId => {
    if (!projectId) return '';
    let main = folderOf(projectId);
    let resting = () => cardsOf(projectId).filter(card => card.ownCopy && !isRunning(card.id) && !hasRun(card.ownCopy));
    // The ones not looked at for the longest time come first, so every copy has its turn.
    let due = resting().sort((left, right) => (seen.get(left.ownCopy)?.at ?? 0) - (seen.get(right.ownCopy)?.at ?? 0)).slice(0, OWN_COPIES_PER_TURN);
    await Promise.all([...new Set([...due.map(card => card.ownCopy), ...sharedOf(projectId).map(record => record.path), ...(main ? [main] : [])])].map(look));

    // Asked again: a run may have started during the look. What a card changed after the last look is unknown.
    let known = card => (seen.get(card.ownCopy)?.at >= (lastRunAt(card.id) ?? 0) ? seen.get(card.ownCopy).files : null);
    let own = resting();
    let unknown = own.filter(card => !known(card)).length + sharedOf(projectId).filter(record => !seen.get(record.path)?.files).length;
    let mainFiles = main && !hasRun(main) ? seen.get(main)?.files : [];
    let lines = [
      ...sharedOf(projectId).flatMap(record => sharedLines(record, cardsOf(projectId))),
      ...own.filter(card => known(card)?.length).map(card => `- ${card.id} in ${card.columnId}, own copy: ${text(known(card), lastRunAt(card.id))}`),
    ];
    let notes = [
      ...(mainFiles?.length ? [`- main checkout: ${mainFiles.length} changed files, perhaps of a person; leave them alone`] : []),
      ...(unknown || !mainFiles ? [`- not checked this time: ${unknown + (mainFiles ? 0 : 1)} copies`] : []),
    ];
    return lines.length || notes.length ? [
      '\n\nUncommitted work of this project outside running work. Bring finished parts to their review and commit; do not ask the owner about it:',
      ...cappedLines([...notes, ...lines]),
    ].join('\n') : '';
  };
}
