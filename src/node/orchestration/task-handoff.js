// Whether a task that was assigned to another worker can leave this one: nothing of its card tree runs any more, and its
// work is on a remote. The board state and the checkouts are only read.
import { checkPassed } from '../../iso/workflow-board.js';
import { stopNeedsPerson } from '../workflow-run-end.js';
import { RUNNING_RUN_STATUSES, runWorkerState, taskWorkerState, WORKER_ALIVE, WORKER_EXITED } from '../workflow-run-liveness.js';
import { inspectCheckout } from './handoff-checkout.js';

const SHOWN_TITLES = 5;

/**
 * @typedef {object} HandoffState
 * @property {'stopping'|'blocked'|'ready'} state
 * @property {string} detail the blocker, or the facts for the recipient
 */

function shortList(items) {
  let more = items.length - SHOWN_TITLES;
  return [...items.slice(0, SHOWN_TITLES), ...(more > 0 ? [`${more} more`] : [])].join('; ');
}

/**
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {(card: object) => boolean} isClosed
 */
export function createTaskHandoff(service, isClosed) {
  let read = path => service.orchestration.stateGraph.get(path);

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

  function checkoutsOf(card) {
    let { worktree, assignedCheckout, commitApproval, publication, files = [] } = card.metadata ?? {};
    let commits = (publication?.commits ?? []).map(commit => commit.sha);
    let scope = [...new Set([...(card.files ?? []), ...(card.entityRefs?.files ?? []), ...files])];
    if (worktree?.path) {
      let copy = worktree.shared ? read(`workflowSharedCopies/${worktree.shared}`) : null;
      let isOfCard = entry => entry.cardId === card.id;
      return [
        {
          path: worktree.path,
          repoRoot: worktree.repoRoot ?? worktree.path,
          branch: worktree.branch ?? null,
          baseSha: worktree.baseSha ?? null,
          isOwn: !worktree.shared,
          files: (copy?.claims ?? []).filter(isOfCard).map(claim => claim.path),
          commits: [...commits, ...(copy?.parked ?? []).filter(isOfCard).map(entry => entry.commit)],
        },
      ];
    }
    // Without a copy of its own a card worked among the files of others, so only the files it declares are its work.
    let folders = service.getRunsForCard(card.id)
      .filter(run => (run.roleRouting?.stage ?? run.routing?.stage) === 'execute')
      .map(run => run.workingDir);
    return [...new Set([assignedCheckout?.path, commitApproval?.assigned?.path, ...folders].filter(Boolean))].map(folder => ({
      path: folder,
      repoRoot: folder,
      branch: null,
      baseSha: null,
      isOwn: false,
      isUnlisted: !scope.length,
      files: scope,
      commits,
    }));
  }

  function checksText(cards) {
    let texts = cards.flatMap(card => {
      let checks = Object.entries(read(`workflowChecks/${card.id}`)?.checks ?? {})
        .filter(([, value]) => ['string', 'boolean'].includes(typeof (value?.status ?? value)));
      return checks.length ? [`${card.title}: ${checks.map(([name, value]) => `${name} ${checkPassed(value) ? 'passed' : value?.status ?? value}`).join(', ')}`] : [];
    });
    return texts.length ? `Recorded checks: ${shortList(texts)}.` : 'No test results recorded.';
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
    if (unproven.length) {
      return {
        state: 'blocked',
        detail: `the end of a run is not confirmed on ${shortList(unproven.map(({ card }) => `"${card.title}"`))}`,
      };
    }
    if (active.length) {
      return {
        state: 'stopping',
        detail: shortList(active.map(({ card }) => `"${card.title}"`)),
      };
    }
    let states = (await Promise.all(cards.flatMap(checkoutsOf).map(inspectCheckout))).filter(Boolean);
    let problems = [...new Set(states.map(item => item.problem).filter(Boolean))];
    if (problems.length) {
      return {
        state: 'blocked',
        detail: problems.join('. '),
      };
    }
    let facts = [...new Set(states.map(item => item.fact))];
    let openCards = cards.filter(card => !isClosed(card));
    return {
      state: 'ready',
      detail: [
        `Unfinished work (WIP): ${facts.length ? facts.join('; ') : 'no code changes recorded'}.`,
        ...(openCards.length ? [`Open work: ${shortList(openCards.map(card => card.title))}.`] : []),
        checksText(cards),
      ].join(' '),
    };
  };
}
