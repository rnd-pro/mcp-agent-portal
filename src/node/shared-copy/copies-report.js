// The checkouts of a repository that works with one shared copy, and whether its commit can be checked and integrated in the
// main checkout now. It only reads. The integration reports what stands in the way and waits: nothing here or in the board
// changes or cleans the main checkout.
import fs from 'node:fs/promises';
import path from 'node:path';

import { git, plainGit } from '../git-command.js';
import { upstreamOf } from '../newest-base.js';
import { changedIn } from './copy-files.js';
import { copiesOf, isSiteCheckout, MAX_COPIES, SHARED_BRANCH } from './copy-limit.js';
import { baseGapText } from './follow-base.js';

const WARN_COMMITS = 20;
const WARN_AGE_MS = 24 * 60 * 60_000;
const SHOWN_FILES = 20;
const OPERATIONS = {
  MERGE_HEAD: 'a merge',
  CHERRY_PICK_HEAD: 'a cherry-pick',
  REVERT_HEAD: 'a revert',
  'rebase-merge': 'a rebase',
  'rebase-apply': 'a rebase',
  'index.lock': 'another Git command',
};

export async function openOperation(dir) {
  for (let [name, label] of Object.entries(OPERATIONS)) {
    let file = await plainGit(['rev-parse', '--git-path', name], dir);
    if (file.ok && await fs.access(path.resolve(dir, file.stdout.trim())).then(() => true, () => false)) return label;
  }
  return null;
}

// Untracked files count: they would take part in the check.
async function checkoutState(dir) {
  try {
    let changed = await changedIn(dir);
    return { clean: !changed.length, changedCount: changed.length, changed: changed.slice(0, SHOWN_FILES), operation: await openOperation(dir) };
  } catch (error) {
    return { clean: false, changedCount: null, changed: [], operation: null, problem: error.message };
  }
}

// Against the base branch and its upstream as last fetched: a commit that one of them has is accepted already, and an
// integration that lacks one could not be pushed.
async function distance(dir, baseRef) {
  let upstream = await upstreamOf(dir, baseRef);
  let hasUpstream = upstream && (await plainGit(['rev-parse', '--verify', '--quiet', `${upstream.ref}^{commit}`], dir)).ok;
  let bases = [baseRef, ...(hasUpstream ? [upstream.ref] : [])];
  let count = async (...revisions) => {
    let counted = await plainGit(['rev-list', '--count', ...revisions], dir, { keepShallow: true });
    return counted.ok ? Number(counted.stdout.trim()) : null;
  };
  let [behind, ahead] = [await count(...bases, '^HEAD'), await count('HEAD', '--not', ...bases)];
  if (behind === null || ahead === null) return null;
  // A merge of the base brings no work of its own.
  let log = ahead ? await plainGit(['log', '--reverse', '--no-merges', '--format=%ct', 'HEAD', '--not', ...bases], dir, { keepShallow: true }) : null;
  let waiting = log?.ok ? log.stdout.split('\n').filter(Boolean) : [];
  return {
    ahead,
    behind,
    upstream: hasUpstream ? upstream.name : null,
    waiting: waiting.length,
    oldestAt: waiting.length ? Number(waiting[0]) * 1000 : null,
  };
}

/**
 * @param {object} record the stored record of the shared copy
 * @param {{ runsIn: (dir: string) => string[], now: number }} context `runsIn`: the active runs of the board in a folder
 */
export async function copiesReport(record, { runsIn, now }) {
  let copies = await copiesOf(record.repoRoot);
  let main = copies[0];
  let state = await checkoutState(main.path);
  let head = await git(['rev-parse', 'HEAD'], record.path);
  let commit = head.ok ? head.stdout.trim() : null;
  let gap = commit && record.baseRef ? await distance(record.path, record.baseRef) : null;
  let runs = runsIn(main.path);
  let blocked = [
    ...(state.problem ? [`the main checkout cannot be read: ${state.problem}`] : []),
    ...(state.changedCount ? [`the main checkout has ${state.changedCount} changed files`] : []),
    ...(state.operation ? [`${state.operation} is open in the main checkout`] : []),
    ...(runs.length ? [`runs of the board use the main checkout: ${runs.join(', ')}`] : []),
    ...(commit ? [] : ['the shared copy has no readable commit']),
  ];
  return {
    id: record.id,
    repoRoot: record.repoRoot,
    limit: MAX_COPIES,
    copies: copies.map(copy => ({
      ...copy,
      kind: copy === main ? 'main' : copy.branch === SHARED_BRANCH ? 'shared' : isSiteCheckout(copy) ? 'publication' : 'other',
    })),
    overLimit: copies.filter(copy => !isSiteCheckout(copy)).length > MAX_COPIES,
    main: { path: main.path, branch: main.branch, head: main.head, ...state, runs },
    shared: { path: record.path, branch: record.branch, baseRef: record.baseRef, commit, ...(gap ?? { ahead: null, behind: null, upstream: null, waiting: null, oldestAt: null }) },
    integration: {
      commit,
      ready: !blocked.length,
      blocked,
      // Otherwise the base moved. A card that starts in the free copy merges it into the shared branch.
      fastForward: Boolean(gap && gap.ahead && !gap.behind && main.branch === record.baseRef),
      note: 'Editors, terminals and people who use the main checkout cannot be detected.',
    },
    warnings: [
      ...(record.baseGap && (gap?.behind || record.baseGap.behind === 0) ? [baseGapText(record.baseGap)] : []),
      ...(record.baseNote ? [`at the last start of a card: ${record.baseNote}`] : []),
      ...(gap?.waiting > WARN_COMMITS ? [`${gap.waiting} commits wait for the integration`] : []),
      ...(gap?.oldestAt && now - gap.oldestAt > WARN_AGE_MS ? ['the oldest commit waits for the integration for more than a day'] : []),
      ...(record.unassigned.length ? [`${record.unassigned.length} changed files belong to no card`] : []),
    ],
    claims: record.claims,
    waits: record.waits,
    runs: record.runs.map(({ runId, cardId, edits, at }) => ({ runId, cardId, edits, at })),
    unassigned: record.unassigned,
    parked: record.parked,
  };
}
