// Resolves a Portal task to its project and workflow card from the state graph. The snapshot receives this lookup by
// injection; the service and attribution never import the state graph.
import { getStateGraph } from '../state-graph.js';

/**
 * The workflow run that holds the task: the task's own run id, else the run whose task list names it.
 * @param {object} stateGraph
 * @param {string} taskId
 * @param {object} task
 * @returns {object|null}
 */
function runOfTask(stateGraph, taskId, task) {
  if (task.workflowRunId) return stateGraph.get(`workflowRuns/${task.workflowRunId}`) ?? null;
  let runs = stateGraph.get('workflowRuns') ?? {};
  return Object.values(runs).find(run => Array.isArray(run?.taskIds) && run.taskIds.includes(taskId)) ?? null;
}

/**
 * @param {object} stateGraph
 * @returns {(taskId: string) => {projectId: string|null, cardId: string|null}|null}
 */
export function taskBinding(stateGraph) {
  return taskId => {
    let task = stateGraph.get(`tasks/${taskId}`);
    if (!task) return null;
    let run = runOfTask(stateGraph, taskId, task);
    return {
      projectId: task.projectId ?? null,
      cardId: run?.cardId ?? task.workflowCardId ?? null,
      agent: task.workflowAgent ?? null,
    };
  };
}

/**
 * @param {string} taskId
 * @returns {{projectId: string|null, cardId: string|null}|null}
 */
export function taskOwnerOf(taskId) {
  return taskBinding(getStateGraph())(taskId);
}
