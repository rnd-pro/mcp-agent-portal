// Paused workflow runs with their task, project and card lease, from the state graph. The snapshot receives this
// lookup by injection; the service and the paused-run logic never import the state graph.
import { getStateGraph } from '../state-graph.js';
import { taskBinding } from './task-binding.js';

/**
 * The tasks of the run. A damaged list reads as none: the run is then shown in an unknown state.
 * @param {object} run
 * @returns {string[]}
 */
function taskIdsOf(run) {
  let taskIds = Array.isArray(run.suspension?.taskIds) ? run.suspension.taskIds : run.taskIds;
  return Array.isArray(taskIds) ? taskIds.filter(taskId => typeof taskId === 'string') : [];
}

/**
 * @returns {Array<import('./paused-runs.js').PausedRunInput>}
 */
export function pausedRunsOf() {
  let stateGraph = getStateGraph();
  let owner = taskBinding(stateGraph);
  let runs = Object.values(stateGraph.get('workflowRuns') ?? {});
  return runs
    .filter(run => run?.status === 'paused')
    .map(run => {
      let taskIds = taskIdsOf(run);
      let owners = taskIds.map(taskId => owner(taskId)).filter(Boolean);
      return {
        runId: run.id,
        cardId: run.cardId ?? null,
        projectId: owners.find(item => item.projectId)?.projectId ?? null,
        agent: owners.find(item => item.agent)?.agent ?? null,
        taskIds,
        lease: stateGraph.get(`workflowLeases/${run.cardId}`) ?? null,
      };
    });
}
