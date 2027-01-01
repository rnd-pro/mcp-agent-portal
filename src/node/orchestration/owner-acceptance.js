// Whether the delivered result of a MAIN card ends the task without the owner. The tracker row has to allow it first
// (tracker-queue/owner-waiver.js). Here MAIN has to report that nothing is left for the owner, and the records of the board
// have to agree. Every doubt keeps the owner's review.
import { commandRunOn } from '../../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { openPreview } from '../../iso/design-preview.js';
import { cardPauses } from '../../iso/workflow-card-facts.js';
import { checkFailed, hasActiveEscalation } from '../../iso/workflow-board.js';
import { auditEvidence } from '../owner-controls/audit-evidence.js';
import { auditHolds, independentAuditOf, scopeRevision } from '../owner-controls/independent-audit.js';
import { decidingTurn } from '../run-answer-turns.js';
import { outsideFences } from '../workflow-run-markers.js';
import { timeOf } from '../workspace-lifecycle/card-journal.js';
import { eventRecords } from './orchestration-journal.js';

/** The line by which MAIN denies everything that would be left for the owner. Any other wording keeps the review. */
export const NOTHING_OPEN = 'OPEN_FOR_OWNER: no request, no question, no unfixed failure';
const OPEN_LINE = /^[ \t]*OPEN_FOR_OWNER[ \t]*:/i;
// The project has no place to push to, or its owner allows no push.
const PUSH_NOT_REQUIRED = new Set(['no_remote', 'not_permitted']);
// The app writes as the daemon, also when it passes on an answer from the row. Any other author may be a person.
const NO_PERSON = new Set(['agent', 'daemon']);

/**
 * @param {string} text the deciding turn of MAIN's answer
 * @returns {boolean} whether MAIN reports that the task, its context, the child cards and its own report ask the owner for nothing
 */
export function leavesNothingOpen(text) {
  let lines = outsideFences(decidingTurn(text).split(/\r?\n/)).lines.filter(line => OPEN_LINE.test(line));
  return lines.length === 1 && lines[0].trim().toLowerCase() === NOTHING_OPEN.toLowerCase();
}

function auditIsOld(card) {
  let audit = independentAuditOf(card);
  return Boolean(audit?.scopeRevision) && audit.scopeRevision !== scopeRevision(card);
}

/**
 * Why a result waits for the owner. `waitMs`: only for an open turn, which ends by itself; how long to wait for that.
 * @typedef {{ reason: string, waitMs?: number }} AcceptanceGap
 */

/**
 * @param {object} board
 * @param {any} board.stateGraph
 * @param {(card: object) => {nothingOpen?: boolean}|null} board.pendingResult
 * @param {(card: object) => boolean} board.unusedRoute
 * @param {(cardId: string) => object[]} board.childrenOf
 * @param {(cardId: string) => object[]} board.cardsBelow
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.hasOpenTurn a turn of the card runs, is queued or is due
 * @param {(card: object) => number} board.restGapOf how long a card may rest before its rest counts as a stop
 * @param {(cardId: string) => {reason: string}|null} board.waitingOf
 * @param {(card: object) => string|null} board.splitRefusal
 * @param {(card: object) => {commits: string[], noCommit: boolean}|null} board.deliveryOf the reviewed decision of a closed card
 * @param {(card: object) => {commits: string[], noCommit: boolean}|null} board.taskDelivery what the whole task delivered
 * @param {(cardId: string) => object[]} board.runsOf
 * @param {() => object[]} board.history finished operations of this host, oldest first
 * @returns {(card: object) => AcceptanceGap|null} null when nothing is left to accept
 */
export function createOwnerAcceptance(board) {
  let { stateGraph, closedAs, childrenOf } = board;

  // `mayPause`: a pause only delays the open turn of the card.
  function openRequest(card, mayPause = false) {
    let { metadata = {}, blockers = [] } = card;
    let pauses = mayPause ? cardPauses(card) : [];
    let isBlocked = blockers.some(blocker => !pauses.includes(blocker));
    if (hasActiveEscalation(card) || metadata.orchestratorBlock || metadata.awaitingHuman || isBlocked) return 'has an open question or stop';
    if (metadata.commitDecisionPending) return 'has an open commit decision';
    if (auditHolds(card) || auditIsOld(card)) return 'has no approved audit of its current state';
    if (openPreview(card)) return 'has a published preview to look at';
    let reviews = Object.values(stateGraph.get('reviewSets') ?? {}).filter(set => set.cardId === card.id);
    return reviews.length ? 'has a review by a person' : null;
  }

  // Read from the event log: the comments on a card are a short copy that an update can change. What a person wrote
  // before the task was taken from the row is part of its input.
  function personWrote(card) {
    let ids = new Set([card, ...board.cardsBelow(card.id)].map(item => item.id));
    let events = Object.values(stateGraph.get('workflowTransitions') ?? {}).filter(event => ids.has(event?.cardId));
    let taken = events.filter(event => event.cardId === card.id && event.eventType === 'intake'
      && eventRecords(event, 'intake').some(record => record.kind === 'ready')).map(event => event.createdAt);
    let since = Math.max(0, ...taken.filter(Number.isFinite));
    return events.some(event => event.eventType === 'comment' && timeOf(event.createdAt) >= since
      && !(eventRecords(event, 'comment').length && eventRecords(event, 'comment').every(comment => NO_PERSON.has(comment.authorRole))));
  }

  // The newest delivered commit with a finished `npm test` decides: a later commit without one does not undo a failure.
  function latestTestRun(commits) {
    return commits.toReversed().map(commit => ({
      commit,
      run: commandRunOn(board.history(), {
        commit,
        argv: ['npm', 'test'],
      }),
    })).find(item => item.run) ?? null;
  }

  function testGap(card, commits) {
    let record = stateGraph.get(`workflowChecks/${card.id}`);
    if (Object.values(record?.checks ?? {}).some(check => checkFailed(check) || check?.ok === false)) return 'has a failed check';
    if (!commits.length) return null;
    let latest;
    try {
      latest = latestTestRun(commits);
    } catch (error) {
      // It may hold a failure, and it must not stop the poll of the other rows.
      console.error(`[owner-acceptance] the operation history cannot be read: ${error.message}`);
      return 'has test runs that cannot be read: the operation history is damaged';
    }
    if (latest) {
      let { commit, run } = latest;
      if (run.commit !== commit || run.exitReason !== 'success' || run.exitCode !== 0) return 'has a failed test run';
      if (commit === commits.at(-1)) return null;
    }
    if (card.metadata.testingDecision?.mode === 'none') return null;
    let tests = {
      ...record,
      checks: {
        tests: record?.checks?.tests,
      },
    };
    let { artifactRevision } = card.metadata.commitDecision;
    let passed = auditEvidence(board.runsOf(card.id), tests, artifactRevision, card.id, true, scopeRevision(card))
      .some(item => item.source === 'verified_update' && item.passed);
    return passed ? null : 'has no recorded passed tests';
  }

  // A missing record proves nothing. The record names the last commit, whose push carries the earlier ones of the card.
  function pushGap(card, commits) {
    if (!commits.length) return null;
    let push = stateGraph.get(`workflowBranchPushes/${card.id}`);
    if (push?.sha !== commits.at(-1)) return 'has a commit without a recorded push';
    return push.state === 'pushed' || PUSH_NOT_REQUIRED.has(push.code) ? null : 'has a commit that is not pushed';
  }

  function deliveryGap(card) {
    let closed = closedAs(card);
    if (!closed) return 'is open';
    if (closed === 'rejected') return board.unusedRoute(card) ? null : 'was not delivered';
    let isSplit = childrenOf(card.id).length > 0;
    if (isSplit && board.splitRefusal(card)) return 'has no current audit of its parts';
    if (isSplit && !card.metadata.commitDecision) return testGap(card, []);
    let delivery = board.deliveryOf(card);
    if (!delivery) return 'has no delivery with a current independent audit';
    return pushGap(card, delivery.commits) ?? testGap(card, delivery.commits);
  }

  function gapBelow(card) {
    for (let child of board.cardsBelow(card.id)) {
      let gap = openRequest(child) ?? deliveryGap(child);
      if (gap) return `"${child.title}" ${gap}`;
    }
    return null;
  }

  // `isBusy`: an open turn explains what the card waits for.
  function lastingGap(card, isBusy) {
    let pending = board.pendingResult(card);
    if (!pending) return 'the card has no result that waits for acceptance';
    if (!pending.nothingOpen) return 'MAIN did not report that nothing is left for the owner';
    if (!isBusy && board.waitingOf(card.id)?.reason !== 'acceptance') return 'the card still waits for something else';
    let request = openRequest(card, isBusy);
    if (request) return `the task ${request}`;
    let gap = gapBelow(card);
    if (gap) return gap;
    if (personWrote(card)) return 'a person wrote on a card of the task';
    return board.taskDelivery(card)?.commits.length ? null : 'the task delivered no commit';
  }

  return card => {
    let busy = [card, ...board.cardsBelow(card.id)].find(board.hasOpenTurn);
    let reason = lastingGap(card, Boolean(busy));
    if (reason) return { reason };
    return busy ? {
      reason: `"${busy.title}" has a turn that is due, queued or running`,
      waitMs: board.restGapOf(card),
    } : null;
  };
}
