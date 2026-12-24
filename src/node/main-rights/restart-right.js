import { noticeRuntimeChange } from '../orchestration/runtime-signals.js';
import { DRAIN_DEADLINE_MS } from '../runtime-continuity/managed-restart.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { RightRefusal } from './rights.js';
import { authorizingCard } from './update-authorization.js';

function assertRestartable(runtime) {
  if (!runtime.portalPort()) throw new RightRefusal('not_in_backend', 'This process is not the listening Portal backend');
  let refused = runtime.restart.refusal();
  if (refused) throw new RightRefusal(refused.reason, refused.message);
}

/** The runs a restart interrupts at their next checkpoint, MAIN's own included. They resume afterwards. */
export function runningRuns(sg) {
  try {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => RUNNING_RUN_STATUSES.has(run.status)).length;
  } catch {
    return 'unknown';
  }
}

/** @type {import('./main-rights-service.js').RightHandler} */
export const restartRight = {
  preview({ sg, runtime, caller }, { cardId = null }) {
    assertRestartable(runtime);
    // A restart changes no code: the card and MAIN's task are the proof.
    let authorization = {
      cardId: cardId === null ? null : authorizingCard(sg, cardId).id,
      taskId: caller.taskId,
      commit: runtime.commit(),
    };
    return {
      target: 'portal',
      change: { authorization },
      notes: { interruptedRuns: runningRuns(sg) },
    };
  },

  apply({ sg, runtime, caller }, { change }, { announce, fail }) {
    assertRestartable(runtime);
    let { authorization } = change;
    let id = announce();
    noticeRuntimeChange(sg, {
      id,
      right: 'restart',
      authorization,
      runs: runningRuns(sg),
      deadlineMs: DRAIN_DEADLINE_MS,
    });
    let started = runtime.restart.start({
      id,
      actor: 'main',
      taskId: caller.taskId,
      authorization,
      onNotRestarted: fail,
    });
    if (!started.ok) throw new Error(started.message);
  },

  outcome({ runtime }, { id }) {
    return runtime.changeOutcome(id);
  },
};
