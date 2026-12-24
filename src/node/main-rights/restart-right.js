import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { RightRefusal } from './rights.js';

function assertBackend(runtime) {
  if (!runtime.portalPort()) throw new RightRefusal('not_in_backend', 'This process is not the listening Portal backend');
}

/** The runs a restart interrupts, MAIN's own included. */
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
    assertBackend(runtime);
    return { target: 'portal', change: {}, notes: { interruptedRuns: runningRuns(sg) } };
  },

  apply({ runtime }, _change, { announce, fail }) {
    assertBackend(runtime);
    announce();
    runtime.restart(fail);
  },
};
