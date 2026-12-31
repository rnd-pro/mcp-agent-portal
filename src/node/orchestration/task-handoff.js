// Whether a task that was assigned to another worker can leave this one: nothing of its card tree runs any more, and its
// work is on a remote. The board state and the checkouts are only read.
import path from 'node:path';

import { checkPassed } from '../../iso/workflow-board.js';
import { quotedName } from '../branch-push/capped-lines.js';
import { compactRedacted } from '../chat-events/redaction.js';
import { SHARED_BRANCH } from '../shared-copy/copy-limit.js';
import { heldBy } from '../shared-copy/file-claims.js';
import { stopNeedsPerson } from '../workflow-run-end.js';
import { RUNNING_RUN_STATUSES, runWorkerState, taskWorkerState, WORKER_ALIVE, WORKER_EXITED } from '../workflow-run-liveness.js';
import { inspectCheckout, inspectDeclared } from './handoff-checkout.js';
import { createRemoteChecks } from './handoff-remote.js';

const SHOWN_ITEMS = 5;
const NAME_LENGTH = 100;
const REASON_LENGTH = 300;
const NOTE_LENGTH = 2000;
const PARALLEL_LOOKS = 4;
// A blocked task is looked at again after this time, however often the tracker is polled.
const FRESH_MS = 60_000;
// The recorded reason can hold the output of a hook or a remote, so the shared row gets a text of its own.
const PUSH_STOPS = {
  no_answer: 'the remote gave no answer',
  push_failed: 'the push failed',
  no_remote: 'the repository has no remote named origin',
  unknown_address: 'the remote is not one GitHub repository',
  not_permitted: 'the project context does not permit it',
  permission_malformed: 'the permission in the project context cannot be read',
  excluded_path: 'the permission excludes a changed file',
  content_refused: 'the changes hold content that may not be published',
  too_large: 'the changes are too large to be checked',
  foreign_commits: 'the branch holds commits the board did not record',
  remote_moved: 'the branch on the remote has other commits',
  submodule_missing: 'a submodule commit is on no remote',
  push_refused: 'the remote refused it',
  hook_refused: 'a hook refused it',
  branch_refused: 'the board did not make this branch',
};
const FAILED_CHECKS = [false, 'failed', 'fail', 'error', 'rejected'];

/**
 * @typedef {object} HandoffState
 * @property {'stopping'|'blocked'|'ready'} state
 * @property {string} detail the blocker, or the facts for the recipient
 * @property {string} [notice] what the source has to know about a release
 * @property {boolean} [isMissing] nothing is left that could be saved
 * @property {string[]} [unpushedCards] cards whose recorded commits are on no remote
 */

export function shortList(items) {
  let more = items.length - SHOWN_ITEMS;
  return [...items.slice(0, SHOWN_ITEMS), ...(more > 0 ? [`${more} more`] : [])].join('; ');
}

// Titles, check names and refusals are text of others, and the row is shared.
function shownText(text, limit = NAME_LENGTH) {
  return compactRedacted(String(text ?? ''), limit);
}

export function shownTitle(card) {
  return quotedName(shownText(card.title));
}

// A file named in the checkout a copy was made from is meant in the copy.
function inCopy(file, { repoRoot }) {
  let relative = repoRoot && path.isAbsolute(file) ? path.relative(repoRoot, file) : file;
  return relative.startsWith('..') ? file : relative;
}

function branchText({ repository, branch }) {
  return `${shownText(repository)}, ${branch ? `branch ${quotedName(shownText(branch))}` : 'no branch'}`;
}

async function mapLimited(items, work) {
  let results = [];
  let next = 0;
  async function takeTurns() {
    while (next < items.length) {
      let index = next++;
      results[index] = await work(items[index]);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_LOOKS }, takeTurns));
  return results;
}

/**
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {(card: object) => string|null} closedKind `rejected` or another kind for a closed card
 */
export function createTaskHandoff(service, closedKind) {
  let read = path => service.orchestration.stateGraph.get(path);
  /** @type {Map<string, { at: number, state: HandoffState }>} */
  let blocked = new Map();
  let startRemoteCheck = createRemoteChecks({
    now: service.now,
    keptMs: FRESH_MS,
  });

  // A paused run whose worker ended without an answer, for example over a restart, never reports its checkpoint.
  function isProvenLost(run) {
    let tasks = read('tasks') ?? {};
    return run.taskIds.length > 0 && runWorkerState(run, tasks) !== WORKER_ALIVE && run.taskIds.every(id => {
      let task = tasks[id];
      return ['lost', 'stale'].includes(task?.status)
        && (task.continuity?.outcome === 'lost' || taskWorkerState(task) === WORKER_EXITED);
    });
  }

  function mayStillWrite(run) {
    let { suspension, stopRequest } = run;
    return RUNNING_RUN_STATUSES.has(run.status)
      || (stopRequest?.state === 'unconfirmed' && !stopRequest.released)
      || (run.status === 'paused' && Boolean(suspension) && !suspension.reachedAt && !suspension.settledAt && !isProvenLost(run));
  }

  // The commits a person confirmed on the target branch stand for the finished card, also after a squash merge.
  function deliveredBy(card) {
    let { reconciled, targetBranch, commits } = card.metadata?.releaseRecord ?? {};
    let kind = closedKind(card);
    return kind && kind !== 'rejected' && reconciled === true && targetBranch && commits?.length ? commits : null;
  }

  function declaredBy(card) {
    return [...new Set([...(card.files ?? []), ...(card.entityRefs?.files ?? []), ...(card.metadata?.files ?? [])])];
  }

  // Where a card without a copy of its own worked.
  function foldersOf(card) {
    let { assignedCheckout, commitApproval } = card.metadata ?? {};
    let folders = service.getRunsForCard(card.id)
      .filter(run => (run.roleRouting?.stage ?? run.routing?.stage) === 'execute')
      .map(run => run.workingDir);
    return [...new Set([assignedCheckout?.path, commitApproval?.assigned?.path, ...folders].filter(Boolean))];
  }

  function inspectFiles(card, changes) {
    let { worktree } = card.metadata ?? {};
    return inspectDeclared({
      files: declaredBy(card),
      folders: worktree?.path ? [] : foldersOf(card),
      copies: worktree?.path ? [worktree.path, worktree.repoRoot].filter(Boolean) : [],
    }, changes);
  }

  /**
   * @param {any} card
   * @param {boolean} isRoot the card of the task itself
   * @returns {import('./handoff-checkout.js').HandoffCheckout[]}
   */
  function checkoutsOf(card, isRoot) {
    let { worktree, publication } = card.metadata ?? {};
    let push = read(`workflowBranchPushes/${card.id}`);
    let delivered = deliveredBy(card);
    let kind = closedKind(card);
    let projectFolder = card.cwd ?? read(`projects/${card.projectId}`)?.path;
    let common = {
      commits: delivered ? [] : publication?.commits ?? [],
      delivered,
      pushedPins: push?.state === 'pushed' ? push.submodules.map(pin => pin.sha) : [],
      foreign: [],
      baseSha: null,
      hasRecord: false,
      mayBeCleaned: false,
      isDropped: !isRoot && Boolean(kind) && (kind === 'rejected' || card.metadata.resolution?.status === 'cancelled'),
    };
    if (worktree?.path) {
      let copy = worktree.shared ? read(`workflowSharedCopies/${worktree.shared}`) : null;
      let parked = (copy?.parked ?? []).filter(entry => entry.cardId === card.id).map(entry => ({
        sha: entry.commit,
      }));
      return [
        {
          ...common,
          path: worktree.path,
          repositories: [worktree.repoRoot ?? projectFolder].filter(Boolean),
          branch: worktree.branch ?? null,
          baseSha: worktree.baseSha ?? null,
          isOwn: !worktree.shared,
          // A clean file can lose its claim, so the declared ones count too.
          files: worktree.shared ? [...(copy ? heldBy(copy, card.id) : []), ...declaredBy(card).map(file => inCopy(file, worktree))] : [],
          foreign: (copy?.claims ?? []).filter(claim => claim.cardId !== card.id).map(claim => claim.path),
          commits: [...common.commits, ...parked],
        },
      ];
    }
    // Without a copy of its own a card worked among the files of others, so only the files it declares are its work.
    let folders = foldersOf(card);
    let repositories = [push?.repoRoot, projectFolder, ...folders].filter(Boolean);
    let isOwnBranch = !card.metadata.assignedCheckout && Boolean(publication?.branch) && publication.branch !== SHARED_BRANCH;
    return [
      ...folders.map(folder => ({
        ...common,
        path: folder,
        repositories,
        branch: publication?.branch ?? null,
        isOwn: false,
        files: declaredBy(card),
        commits: [],
        delivered: null,
        hasRecord: Boolean(common.commits.length || delivered),
        mayBeCleaned: Boolean(kind),
      })),
      // The copy of the card was cleaned up, or it never had one.
      ...(common.commits.length || delivered ? [
        {
          ...common,
          path: null,
          repositories,
          branch: publication?.branch ?? null,
          isOwn: isOwnBranch,
          files: [],
        },
      ] : []),
    ];
  }

  function checksText(cards) {
    let texts = cards.flatMap(card => {
      let checks = Object.entries(read(`workflowChecks/${card.id}`)?.checks ?? {})
        .map(([name, value]) => [name, value?.status ?? value])
        .filter(([, value]) => ['string', 'boolean'].includes(typeof value));
      let shown = checks.map(([name, value]) => `${shownText(name)} ${checkPassed(value) ? 'passed' : FAILED_CHECKS.includes(value) ? 'failed' : 'other'}`);
      return shown.length ? [`${shownTitle(card)}: ${shownText(shown.join(', '), REASON_LENGTH)}`] : [];
    });
    return texts.length ? `Recorded checks: ${shortList(texts)}.` : 'No test results recorded.';
  }

  function resultsText(results) {
    let places = new Map(results.map(({ place, isReadable }) => [place, isReadable]));
    let unread = [...places.values()].filter(isReadable => !isReadable).length;
    return places.size ? [`Result files that stay on the source: ${places.size}${unread ? ` (missing or not readable: ${unread})` : ''}.`] : [];
  }

  function refusalText(cardId) {
    let push = read(`workflowBranchPushes/${cardId}`);
    return push?.state === 'stopped' ? ` (the board could not push it: ${PUSH_STOPS[push.code] ?? 'see the card on the source'})` : '';
  }

  async function confirmed(states) {
    let isOnRemote = startRemoteCheck();
    return mapLimited(states, async ({ state }) => {
      let branches = [];
      try {
        for (let tip of state.tips) {
          let { branch, problem } = await isOnRemote(tip);
          if (problem) return { problem };
          if (tip.sha === state.commit) branches.push(branch);
        }
      } catch {
        return {
          problem: 'the remote branches cannot be read',
        };
      }
      return {
        branch: branches[0] ?? state.branch,
      };
    });
  }

  /** @returns {Promise<HandoffState>} */
  async function savedState(cards) {
    let changes = new Map();
    let checkouts = cards.flatMap((card, index) => checkoutsOf(card, index === 0).map(checkout => ({
      card,
      checkout,
    })));
    let states = (await mapLimited(checkouts, async ({ card, checkout }) => ({
      card,
      state: await inspectCheckout(checkout, changes),
    }))).filter(item => item.state);
    let declared = await mapLimited(cards, card => inspectFiles(card, changes));
    states.push(...declared.flatMap((item, index) => item.states.map(state => ({
      card: cards[index],
      state,
    }))));
    let problems = states.filter(({ state }) => state.problems.length)
      .map(({ card, state }) => `${branchText(state)}: ${state.problems.join('; ')}${state.hasUnpushedRecord ? refusalText(card.id) : ''}`);
    let answers = problems.length ? [] : await confirmed(states);
    states.forEach(({ state }, index) => {
      if (answers[index]?.problem) problems.push(`${branchText(state)}: ${answers[index].problem}`);
    });
    if (problems.length) {
      return {
        state: 'blocked',
        detail: shownText(shortList([...new Set(problems)]), NOTE_LENGTH),
        isMissing: states.every(({ state }) => state.isMissing || !state.problems.length) && !answers.some(answer => answer.problem),
        unpushedCards: [...new Set(states.filter(({ state }) => state.hasUnpushedRecord).map(({ card }) => card.id))],
      };
    }
    let facts = states.filter(({ state }) => state.commit || !states.some(item => item.state.commit)).map(({ state }) => {
      let branch = answers[states.findIndex(item => item.state === state)].branch;
      let sha = state.commit?.slice(0, 12);
      return `${branchText({
        ...state,
        branch,
      })}, ${!sha ? 'no commit of this task' : state.isByFiles ? `newest pushed commit that changes its files: ${sha}` : `commit ${sha}, pushed`}`;
    });
    let loose = [...new Set(states.filter(({ state }) => state.loose || state.looseStashes || state.unread).map(({ state }) => {
      let counts = [
        ...(state.loose ? [`${state.loose} uncommitted ${state.loose === 1 ? 'file' : 'files'}`] : []),
        ...(state.looseStashes ? [`${state.looseStashes} ${state.looseStashes === 1 ? 'stash' : 'stashes'}`] : []),
        ...(state.unread ? [`${state.unread} not readable`] : []),
      ];
      return `${branchText(state)}: ${counts.join(', ')}`;
    }))];
    let notice = loose.length ? `This stays on the source and it is not known whether it belongs to this task: ${shortList(loose)}.` : null;
    let openCards = cards.filter(card => !closedKind(card));
    return {
      state: 'ready',
      detail: shownText([
        `Unfinished work (WIP): ${facts.length ? shortList([...new Set(facts)]) : 'no code changes recorded'}.`,
        ...(notice ? [notice] : []),
        ...resultsText(declared.flatMap(item => item.results)),
        ...(openCards.length ? [`Open work: ${shortList(openCards.map(shownTitle))}.`] : []),
        checksText(cards),
      ].join(' '), NOTE_LENGTH),
      ...(notice ? { notice: shownText(notice, NOTE_LENGTH) } : {}),
    };
  }

  /**
   * @param {string} cardId the card of the task
   * @returns {Promise<HandoffState>}
   */
  return async function handoffState(cardId) {
    let cards = [service.getCard(cardId), ...service.cardsBelow(cardId)];
    let active = cards.map(card => ({
      card,
      runs: service.getRunsForCard(card.id).filter(mayStillWrite),
    })).filter(item => item.runs.length);
    let unproven = active.filter(({ runs }) => runs.some(run => stopNeedsPerson(run, service.now())));
    if (active.length) {
      blocked.delete(cardId);
      return unproven.length ? {
        state: 'blocked',
        detail: `the end of a run is not confirmed on ${shortList(unproven.map(({ card }) => shownTitle(card)))}`,
      } : {
        state: 'stopping',
        detail: shortList(active.map(({ card }) => shownTitle(card))),
      };
    }
    let seen = blocked.get(cardId);
    if (seen && service.now() - seen.at < FRESH_MS) return seen.state;
    let state = await savedState(cards);
    if (state.state === 'blocked') {
      blocked.set(cardId, {
        at: service.now(),
        state,
      });
    } else blocked.delete(cardId);
    return state;
  };
}
