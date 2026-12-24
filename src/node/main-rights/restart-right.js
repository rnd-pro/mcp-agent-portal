import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { RightRefusal } from './rights.js';

function assertRestartable(runtime) {
  if (!runtime.portalPort()) throw new RightRefusal('not_in_backend', 'This process is not the listening Portal backend');
  let refused = runtime.restart.refusal();
  if (refused) throw new RightRefusal(refused.reason, refused.message);
}

/** The runs a restart interrupts at their next checkpoint, MAIN's own included. They resume afterwards. */
function runningRuns(sg) {
  try {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => RUNNING_RUN_STATUSES.has(run.status)).length;
  } catch {
    return 'unknown';
  }
}

/** @type {import('./main-rights-service.js').RightHandler} */
export const restartRight = {
  preview({ sg, runtime }) {
    assertRestartable(runtime);
    return { target: 'portal', change: {}, notes: { interruptedRuns: runningRuns(sg) } };
  },

  apply({ runtime, caller }, _change, { announce, fail }) {
    assertRestartable(runtime);
    announce();
    let started = runtime.restart.start({
      actor: 'main',
      taskId: caller.taskId,
      onNotRestarted: fail,
    });
    if (!started.ok) throw new Error(started.message);
  },
};
