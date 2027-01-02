// Which card may change which path of a shared copy. The record of a copy is plain data and every function here returns a
// new one, so the caller can read, decide and write it in one step without another card in between.

import { fileKey as keyOf } from '../../../packages/agent-pool-mcp/src/runner/shared-copy-guard.js';

/**
 * @typedef {{ path: string, cardId: string, at: number }} Claim
 * @typedef {{ cardId: string, paths: string[], holders: string[], at: number }} Wait a card that needs held paths
 * @typedef {object} CopyRecord
 * @property {string} id
 * @property {string} repository the common Git folder
 * @property {string} repoRoot the main checkout
 * @property {string} path
 * @property {string} branch
 * @property {string|null} baseRef the branch the shared branch returns to
 * @property {Claim[]} claims
 * @property {Wait[]} waits
 * @property {RunStart[]} runs the runs that work in the copy now
 * @property {Unassigned[]} unassigned changed paths no card holds
 *
 * @typedef {object} RunStart
 * @property {string} runId
 * @property {string} cardId
 * @property {boolean} edits
 * @property {Record<string, string>} changed the changed paths at its start, with what they held
 * @property {string[]} beside other cards whose edits ran at the same time
 * @property {number} at
 * @property {boolean} [reportOnly] it started without files to write a report, so no project file it changes is its own
 *
 * @typedef {{ path: string, cards: string[], at: number }} Unassigned
 */

// A file cannot be held beside a file that would need a folder of the same name.
function overlap(left, right) {
  let [a, b] = [keyOf(left), keyOf(right)];
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * @param {CopyRecord} record
 * @param {string} cardId
 * @returns {string[]}
 */
export function heldBy(record, cardId) {
  return record.claims.filter(claim => claim.cardId === cardId).map(claim => claim.path);
}

/**
 * @param {CopyRecord} record
 * @param {string} path
 * @returns {string|null} the card that holds the path
 */
export function holderOf(record, path) {
  return record.claims.find(claim => keyOf(claim.path) === keyOf(path))?.cardId ?? null;
}

/**
 * The claims of other cards that keep a card from holding the paths.
 * @param {CopyRecord} record
 * @param {string} cardId
 * @param {string[]} paths
 * @returns {Claim[]}
 */
export function claimConflicts(record, cardId, paths) {
  return record.claims.filter(claim => claim.cardId !== cardId && paths.some(path => overlap(path, claim.path)));
}

/**
 * Takes all paths for a card. The caller has checked claimConflicts in the same step.
 * @param {CopyRecord} record
 * @param {string} cardId
 * @param {string[]} paths
 * @param {number} at
 * @returns {CopyRecord}
 */
export function withClaims(record, cardId, paths, at) {
  if (claimConflicts(record, cardId, paths).length) throw new Error('a path is held by another card');
  let fresh = [...new Set(paths)].filter(path => holderOf(record, path) !== cardId);
  return {
    ...record,
    claims: [...record.claims, ...fresh.map(path => ({ path, cardId, at }))],
    waits: record.waits.filter(wait => wait.cardId !== cardId),
    unassigned: record.unassigned.filter(entry => !fresh.some(path => keyOf(path) === keyOf(entry.path))),
  };
}

/**
 * @param {CopyRecord} record
 * @param {string} cardId
 * @param {string[]|null} [paths] all paths of the card without it
 * @returns {CopyRecord}
 */
export function withoutClaims(record, cardId, paths = null) {
  let given = paths && new Set(paths);
  let claims = record.claims.filter(claim => claim.cardId !== cardId || given && !given.has(claim.path));
  return {
    ...record,
    claims,
    waits: record.waits.filter(wait => given || wait.cardId !== cardId).flatMap(wait => {
      let left = claims.filter(claim => wait.paths.some(path => keyOf(path) === keyOf(claim.path)));
      return left.length ? [{ ...wait, paths: left.map(claim => claim.path), holders: [...new Set(left.map(claim => claim.cardId))] }] : [];
    }),
  };
}

/**
 * Gives claims the names Git uses: a file can be made in another letter case or Unicode form than it was asked for.
 * @param {CopyRecord} record
 * @param {string[]} changed
 * @returns {CopyRecord}
 */
export function withGitNames(record, changed) {
  let names = new Map(changed.map(path => [keyOf(path), path]));
  let exact = new Set(changed);
  return {
    ...record,
    claims: record.claims.map(claim => (exact.has(claim.path) ? claim : { ...claim, path: names.get(keyOf(claim.path)) ?? claim.path })),
  };
}

/**
 * Records that a card needs paths others hold. Without conflicts its earlier request ends.
 * @param {CopyRecord} record
 * @param {string} cardId
 * @param {Claim[]} conflicts
 * @param {number} at
 * @returns {CopyRecord}
 */
export function withWait(record, cardId, conflicts, at) {
  let others = record.waits.filter(wait => wait.cardId !== cardId);
  return {
    ...record,
    waits: conflicts.length ? [...others, {
      cardId,
      paths: conflicts.map(claim => claim.path),
      holders: [...new Set(conflicts.map(claim => claim.cardId))],
      at,
    }] : others,
  };
}

/**
 * The cards that would wait for each other if this card waited for these holders.
 * @param {CopyRecord} record
 * @param {string} cardId
 * @param {string[]} holders
 * @returns {string[]|null} from the card along its holders back to it, or null
 */
export function waitCycle(record, cardId, holders) {
  let seen = new Set();
  let follow = (holder, chain) => {
    if (holder === cardId) return chain;
    if (seen.has(holder)) return null;
    seen.add(holder);
    let next = record.waits.find(wait => wait.cardId === holder)?.holders ?? [];
    for (let other of next) {
      let found = follow(other, [...chain, holder]);
      if (found) return found;
    }
    return null;
  };
  for (let holder of holders) {
    let found = follow(holder, [cardId]);
    if (found) return found;
  }
  return null;
}

/**
 * Records the start of a run. Runs that edit at the same time cannot be told apart by a later comparison, so each notes
 * the cards of the others.
 * @param {CopyRecord} record
 * @param {Omit<RunStart, 'beside'>} run
 * @returns {CopyRecord}
 */
export function withRun(record, run) {
  let others = record.runs.filter(other => other.runId !== run.runId);
  let editing = others.filter(other => other.edits);
  return {
    ...record,
    runs: [
      ...others.map(other => (run.edits && other.cardId !== run.cardId
        ? { ...other, beside: [...new Set([...other.beside, run.cardId])] } : other)),
      { ...run, beside: [...new Set(editing.map(other => other.cardId))].filter(id => id !== run.cardId) },
    ],
  };
}

/**
 * Sorts what changed in the copy during a run that ended.
 * @param {CopyRecord} record
 * @param {RunStart} run
 * @param {Record<string, string>} changed the changed paths now
 * @returns {{ own: string[], unassigned: string[], foreign: Claim[] }} `own`: changed by this run alone, held by nobody;
 *   `unassigned`: more than one card could have made it, its folder is a file another card holds, or the run was to write
 *   a report only; `foreign`: held by a card that did not run in that time
 */
export function changesOfRun(record, run, changed) {
  let touched = Object.keys(changed).filter(path => run.changed[path] !== changed[path]);
  let free = touched.filter(path => !holderOf(record, path));
  let foreign = record.claims.filter(claim => claim.cardId !== run.cardId && claim.at <= run.at
    && !run.beside.includes(claim.cardId) && touched.some(path => keyOf(path) === keyOf(claim.path)));
  let isSure = run.edits && !run.beside.length && !run.reportOnly;
  let isOpen = path => !claimConflicts(record, run.cardId, [path]).length;
  // An auditor changes nothing. Beside an editing run the change is judged when that run ends.
  let isJudged = run.edits || !run.beside.length;
  return {
    own: isSure ? free.filter(isOpen) : [],
    unassigned: isJudged ? free.filter(path => !isSure || !isOpen(path)) : [],
    foreign,
  };
}
