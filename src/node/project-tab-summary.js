// Compact per-project counts for the project tabs and the project list, read from the workflow board state:
// cards with a running run, cards waiting for the owner's decision, cards whose latest run failed, and
// settled cards the owner has not looked at since the project board was last opened. Cards without a
// registered project count under Home.
import { isDiscussionCard } from '../iso/workflow-board.js';
import { isInternalOperationCard } from '../iso/workflow-board-overview.js';

export const HOME_SUMMARY_KEY = 'home';

const RUNNING_RUN_STATUSES = new Set([
  'requested',
  'running',
  'recovering',
]);
const FAILED_RUN_STATUSES = new Set([
  'failed',
  'error',
]);

function runTime(run) {
  return Number(run?.updatedAt ?? run?.completedAt ?? run?.startedAt ?? run?.createdAt) || 0;
}

/**
 * @typedef {object} ProjectTabCounts
 * @property {number} running
 * @property {number} decision
 * @property {number} error
 * @property {number} unseen
 */

/**
 * @param {object} stateGraph
 * @returns {Record<string, ProjectTabCounts>} counts per registry project id, plus `home` for the rest
 */
export function projectTabSummary(stateGraph) {
  let projects = stateGraph.get('projects') ?? {};
  let boards = stateGraph.get('workflowBoards') ?? {};
  let runsByCard = new Map();
  for (let run of Object.values(stateGraph.get('workflowRuns') ?? {})) {
    if (!run?.cardId) continue;
    let activity = runsByCard.get(run.cardId) ?? { running: false, latest: null };
    if (RUNNING_RUN_STATUSES.has(run.status)) activity.running = true;
    if (!activity.latest || runTime(run) >= runTime(activity.latest)) activity.latest = run;
    runsByCard.set(run.cardId, activity);
  }

  let summary = {};
  for (let card of Object.values(stateGraph.get('workflowCards') ?? {})) {
    if (!card || isInternalOperationCard(card) || isDiscussionCard(card)) continue;
    let projectId = card.projectId && Object.hasOwn(projects, card.projectId) ? card.projectId : null;
    let key = projectId ?? HOME_SUMMARY_KEY;
    let counts = summary[key] ??= {
      running: 0,
      decision: 0,
      error: 0,
      unseen: 0,
    };
    let action = boards[card.boardId]?.columns?.find(column => column.id === card.columnId)?.automation?.action ?? null;
    let { running, latest } = runsByCard.get(card.id) ?? {};
    if (running) counts.running += 1;
    if (action === 'await_human') counts.decision += 1;
    if (action !== 'close' && latest && FAILED_RUN_STATUSES.has(latest.status)) counts.error += 1;
    let seenSince = projectId ? (projects[projectId].tab?.seenAt ?? projects[projectId].tab?.openedAt ?? null) : null;
    if (action === 'close' && seenSince !== null && (Number(card.updatedAt) || 0) > seenSince) counts.unseen += 1;
  }
  return summary;
}
