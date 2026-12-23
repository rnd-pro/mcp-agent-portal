import { DISCUSSION_CARD_ID } from '../../iso/workflow-board.js';
import { cardReport } from '../tracker-queue/board-progress.js';
import { oneLine } from '../tracker-queue/board-report.js';
import { taskCardInput } from './proposal-record.js';
import { proposalList } from './tracker-row-proposals.js';

const NO_EFFECT = 'Edits in this row start nothing.';

/**
 * What one row should show. `texts` are compared with the sheet, so a person's change of them is noticed.
 * @typedef {object} RowContent
 * @property {{title: string, description: string}} fixed written once, with the row
 * @property {{status: string, stage: string, notification: string, output: string, commitId?: string}} texts
 * @property {number} [progress]
 * @property {number} [startedAt]
 * @property {number} [finishedAt]
 */

/**
 * The standing row of the discussion card.
 * @param {import('./tracker-row-proposals.js').ListedProposal[]} items
 * @param {import('./tracker-row-target.js').RowStatuses} statuses
 * @returns {RowContent}
 */
export function standingRow(items, statuses) {
  let open = items.filter(item => item.state === 'open').length;
  let review = items.filter(item => item.state === 'needs_review').length;
  let deferred = items.filter(item => item.state === 'deferred').length;
  let waiting = open + review > 0;
  let summary = [
    waiting ? 'Decide in Agent Portal, card "Improvement proposals".' : 'No improvement proposal waits for a decision.',
    waiting ? `Open: ${open}, needs review: ${review}.` : '',
    deferred ? `Deferred: ${deferred}.` : '',
    waiting || deferred ? NO_EFFECT : '',
  ].filter(Boolean).join(' ');
  return {
    fixed: {
      title: 'Improvement proposals',
      description: `The Portal card where the owner decides on improvement proposals. Agent Portal keeps this row. ${NO_EFFECT}`,
    },
    texts: {
      status: waiting ? statuses.waiting : statuses.idle,
      stage: waiting ? `To decide: ${open + review}` : 'Nothing to decide',
      notification: [
        summary,
        proposalList(items),
      ].filter(Boolean).join('\n\n'),
      output: `Card ${DISCUSSION_CARD_ID}`,
    },
  };
}

function cardOf(service, cardId) {
  try {
    return service.getCard(cardId);
  } catch {
    // A removed card: the item already holds that outcome.
    return null;
  }
}

function taskReport(service, task) {
  let card = cardOf(service, task.cardId);
  let report = card ? cardReport(service, card) : null;
  // The item decides whether its task is over: a decomposed task closes before its children do.
  if (task.status === 'created') return ['done', 'failed'].includes(report?.state) ? { state: 'running' } : report ?? { state: 'running' };
  return {
    ...(report?.state === task.status ? report : {}),
    state: task.status,
    reason: task.reason,
  };
}

/**
 * The row of one approved item's task.
 * @param {Record<string, any>} service the board service
 * @param {import('./proposal-record.js').Proposal} item
 * @param {import('./proposal-record.js').ProposalTask} task
 * @param {import('./tracker-row-target.js').RowStatuses} statuses
 * @returns {RowContent}
 */
export function taskRow(service, item, task, statuses) {
  let input = taskCardInput(item, task);
  let report = taskReport(service, task);
  let decision = report.state === 'waiting' && report.kind === 'decision';
  let cardLine = `Card ${task.cardId}`;
  let shown = {
    done: () => ({
      status: statuses.done,
      stage: 'Done',
      notification: report.notification ?? 'Done in Agent Portal.',
      output: report.output ?? cardLine,
    }),
    failed: () => ({
      status: statuses.failed,
      stage: oneLine(`Failed: ${report.reason ?? 'no reason given'}`),
      notification: `Failed: ${report.reason ?? 'no reason given'} The proposal is back for review in Agent Portal.`,
      output: report.output ?? cardLine,
    }),
    waiting: () => ({
      status: decision ? statuses.waiting : statuses.running,
      stage: report.stage ?? 'Waiting',
      notification: decision ? `Needs decision in Agent Portal: ${report.reason}` : `Waiting: ${report.reason}`,
      output: cardLine,
    }),
    running: () => ({
      status: statuses.running,
      stage: report.stage ?? 'Started',
      notification: `Approved in Agent Portal, which runs the task. ${NO_EFFECT}`,
      output: cardLine,
    }),
  }[report.state]();
  return {
    fixed: {
      title: input.title,
      description: `${input.body}\n\nAcceptance criteria:\n${item.acceptanceCriteria.map(entry => `- ${entry}`).join('\n')}`,
    },
    texts: {
      ...shown,
      ...(report.commitId !== undefined ? { commitId: report.commitId } : {}),
    },
    progress: report.state === 'done' ? 100 : report.progress,
    startedAt: task.approvedAt,
    finishedAt: task.settledAt ?? undefined,
  };
}
