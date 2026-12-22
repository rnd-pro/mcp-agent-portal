import { tPortal } from '../../common/localization.js';
import { relativeTime } from './workflow-card-telemetry.js';

// What needs the owner comes first; finished items close the list. Rejected ones have their own collapsed list.
const STATE_ORDER = [
  'needs_review',
  'open',
  'deferred',
  'approved',
  'done',
];
const STATE_VARIANTS = {
  open: 'info',
  needs_review: 'warning',
  deferred: 'neutral',
  approved: 'info',
  done: 'success',
  rejected: 'neutral',
};
const APPROVABLE_STATES = new Set(['open', 'needs_review']);
const REJECTABLE_STATES = new Set(['open', 'needs_review', 'deferred']);
const REOPENABLE_STATES = new Set(['deferred', 'rejected', 'done']);
const KNOWN_REFUSALS = new Set([
  'stale_revision',
  'wrong_state',
  'project_required',
  'criteria_required',
  'task_not_created',
  'not_found',
]);

// A finished item whose finding came up again keeps its state; the owner sees it and may reopen it.
function seenAfterCompletion(item) {
  let settledAt = item.state === 'done' ? item.tasks.at(-1)?.settledAt : null;
  return settledAt ? item.evidence.filter((source) => source.at >= settledAt).length : 0;
}

/** What an item lacks for an approval; the server checks the same again. */
function missingForApproval(item) {
  if (!item.projectName) return 'project';
  return item.acceptanceCriteria.length ? '' : 'criteria';
}

/**
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
export function canApprove(item) {
  return APPROVABLE_STATES.has(item.state) && !missingForApproval(item);
}

/**
 * @param {Record<string, any>} item
 * @param {{ selected: boolean, notice: string }} view
 */
function proposalRow(item, { selected, notice }) {
  let task = item.tasks.at(-1);
  let approvable = canApprove(item);
  let seenAgain = seenAfterCompletion(item);
  let missing = APPROVABLE_STATES.has(item.state) ? missingForApproval(item) : '';
  return {
    proposalId: item.id,
    revision: item.revision,
    state: item.state,
    finding: item.finding,
    stateText: tPortal(`proposals.state.${item.state}`),
    stateVariant: STATE_VARIANTS[item.state],
    metaText: [
      tPortal(`proposals.kind.${item.kind}`),
      item.projectName || item.projectId || tPortal('proposals.noProject'),
      tPortal('proposals.revision', {
        revision: item.revision,
      }),
      item.repeats > 1 ? tPortal('proposals.repeats', {
        count: item.repeats,
      }) : '',
    ].filter(Boolean).join(' · '),
    proposedChange: item.proposedChange,
    expectedBenefit: item.expectedBenefit || '',
    criteria: item.acceptanceCriteria.map((text) => ({
      text,
    })),
    hasCriteria: item.acceptanceCriteria.length > 0,
    sourcesHeader: tPortal('proposals.sources', {
      count: item.evidence.length,
    }),
    sources: item.evidence.map((source) => ({
      type: tPortal(`proposals.source.${source.type}`),
      ref: source.type === 'url' ? '' : source.ref,
      href: source.type === 'url' ? source.ref : '',
      note: source.note || '',
    })),
    taskCardId: task?.cardId || '',
    failureText: item.state === 'needs_review' ? tPortal('proposals.taskFailed', {
      reason: task?.reason || item.history.at(-1)?.detail || '',
    }) : '',
    seenAgain,
    recurrenceText: seenAgain ? tPortal('proposals.seenAgain', {
      count: seenAgain,
    }) : '',
    missingText: missing ? tPortal(`proposals.missing.${missing}`) : '',
    noticeText: notice,
    selected,
    approvable,
    canDefer: APPROVABLE_STATES.has(item.state),
    canReject: REJECTABLE_STATES.has(item.state),
    canReopen: REOPENABLE_STATES.has(item.state),
  };
}

// An item seen again after completion stands with the open ones.
function listPlace({ state, seenAgain }) {
  return STATE_ORDER.indexOf(seenAgain ? 'open' : state);
}

/**
 * The lists of the discussion card: the current items and the rejected ones.
 * @param {Record<string, any>[]} items
 * @param {{ selection: Map<string, number>, notices: Map<string, string> }} view
 */
export function proposalLists(items, { selection, notices }) {
  let rows = items.map((item) => proposalRow(item, {
    selected: selection.has(item.id),
    notice: notices.get(item.id) || '',
  }));
  return {
    current: rows.filter((row) => row.state !== 'rejected')
      .sort((a, b) => listPlace(a) - listPlace(b)),
    rejected: rows.filter((row) => row.state === 'rejected'),
  };
}

/**
 * The choice that still holds after a reload: an item whose text changed has to be read and chosen again.
 * @param {Map<string, number>} selection id to the chosen revision
 * @param {Record<string, any>[]} items
 * @returns {Map<string, number>}
 */
export function keptSelection(selection, items) {
  return new Map(items
    .filter((item) => selection.get(item.id) === item.revision && canApprove(item))
    .map((item) => [item.id, item.revision]));
}

/**
 * @param {{ error?: string, message?: string }} result
 * @returns {string}
 */
export function refusalText({ error = '', message = '' }) {
  return KNOWN_REFUSALS.has(error) ? tPortal(`proposals.refused.${error}`) : message || error;
}

/**
 * @param {Record<string, any>[]} comments oldest first
 */
export function commentRows(comments) {
  return comments.map((comment) => ({
    author: comment.authorRole === 'human' ? tPortal('proposals.owner') : comment.author || '',
    time: comment.at ? relativeTime(new Date(comment.at).toISOString()) : '',
    body: comment.body || '',
  }));
}

const TRACKER_PROBLEMS = new Set([
  'tracker_missing',
  'source_unsupported',
  'workspace_missing',
  'write_permission_missing',
  'sign_in_required',
  'other_installation',
]);

/**
 * What the owner should know about the tracker rows: why none is written, and the rows left alone.
 * @param {{ enabled: boolean, problem: { code: string, message: string } | null,
 *   conflicts: { taskId: string, code: string, rows: string[], columns: string[] }[] }} status
 * @returns {{ text: string }[]}
 */
export function trackerNotices({ enabled, problem, conflicts }) {
  if (!enabled) return [];
  return [
    ...(problem ? [TRACKER_PROBLEMS.has(problem.code)
      ? tPortal(`proposals.rows.${problem.code}`)
      : tPortal('proposals.rows.failed', {
        message: problem.message,
      })] : []),
    ...conflicts.map(({ taskId, code, rows, columns }) => tPortal(`proposals.rows.${code}`, {
      id: taskId,
      rows: rows.join(', '),
      columns: columns.join(', '),
    })),
  ].map((text) => ({
    text,
  }));
}
