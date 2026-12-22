const CALLS = 'improvementProposalCalls';
const CALL_LIMIT = 1000;
const RUN_COLLECTIONS = [
  'workflowRuns',
  'tasks',
  'workflowQueueEntries',
];

/**
 * @typedef {{at: number, by: string, taskId: string|null, action: string, result: string, started: number}} ProposalCall
 *   one tool call of an agent; `started` counts the runs, tasks, queue entries and orchestrator wake events that
 *   appeared while it was handled
 */

function activity(graph) {
  let runs = RUN_COLLECTIONS.reduce((sum, root) => sum + Object.keys(graph.get(root) ?? {}).length, 0);
  let wakes = Object.values(graph.get('orchestratorInboxes') ?? {}).reduce((sum, inbox) => sum + (inbox.events?.length ?? 0), 0);
  return runs + wakes;
}

/**
 * Handles one agent call and keeps its outcome. The call is synchronous, so whatever appeared in between is its own.
 * @param {object} deps
 * @param {{get: Function, commit: Function}} deps.stateGraph
 * @param {() => number} deps.now
 * @param {{by: string, taskId: string|null, action: string}} call
 * @param {() => Record<string, any>} handle
 * @returns {Record<string, any>}
 */
export function countedCall({ stateGraph, now }, call, handle) {
  let before = activity(stateGraph);
  let result = handle();
  let entry = {
    at: now(),
    ...call,
    result: result.ok ? 'ok' : result.error,
    started: activity(stateGraph) - before,
  };
  stateGraph.commit([
    {
      op: 'set',
      path: CALLS,
      value: [...(stateGraph.get(CALLS) ?? []), entry].slice(-CALL_LIMIT),
    },
  ], 'improvement-proposals');
  return result;
}

/**
 * The counters of the trial, from the items' own history and the kept agent calls.
 * @param {{get: Function}} graph
 * @param {import('./proposal-record.js').Proposal[]} items
 * @param {{since?: number, cardId: string}} options
 */
export function proposalCounters(graph, items, { since = 0, cardId }) {
  let history = items.flatMap(item => item.history).filter(entry => entry.at >= since);
  let calls = /** @type {ProposalCall[]} */ (graph.get(CALLS) ?? []).filter(call => call.at >= since);
  let count = action => history.filter(entry => entry.action === action).length;
  let refusals = {};
  for (let { result } of calls) {
    if (result !== 'ok') refusals[result] = (refusals[result] ?? 0) + 1;
  }
  return {
    since,
    recorded: count('recorded'),
    duplicatesMerged: count('repeated'),
    revised: count('revised'),
    decisions: {
      approved: count('approved'),
      deferred: count('defer'),
      rejected: count('reject'),
      reopened: count('reopen'),
    },
    tasksCreated: items.flatMap(item => item.tasks)
      .filter(task => task.status !== 'reserved' && task.approvedAt >= since).length,
    agentCalls: calls.length,
    refusals,
    startedByAgentCalls: calls.reduce((sum, call) => sum + call.started, 0),
    runsOfDiscussionCard: Object.values(graph.get('workflowRuns') ?? {}).filter(run => run.cardId === cardId).length,
  };
}
