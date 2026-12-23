// What a MAIN card waits for while its child cards work, and when its result is ready for the owner. A child that
// decomposed further stands for the cards below it. MAIN is woken for a child that closed, stopped or asks, not
// for every stage a child completes; its card stays open until the owner accepts the result.
import { hasActiveEscalation } from '../../iso/workflow-board.js';
import { auditHolds } from '../owner-controls/independent-audit.js';
import { boundedAnswer, decidingTurn } from '../run-answer-turns.js';
import { isOrchestratorRun } from '../workflow-orchestrator-return.js';
import { lastWorkflowResult } from '../workflow-run-markers.js';

const SUMMARY_LIMIT = 3_500;
const WAIT_LINE = /^[ \t]*WAIT_FOR[ \t]*:/m;
const CONTROL_LINES = /^[ \t]*WORKFLOW_RESULT[ \t]*:.*$/gm;

/**
 * @param {object} board
 * @param {(cardId: string) => object[]} board.childrenOf
 * @param {(cardId: string) => object[]} board.runsOf oldest first
 * @param {(card: object) => boolean} board.isMain
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.asksOwner the card rests in the decision lane
 * @param {(cardId: string) => boolean} board.auditPassed
 * @param {(card: object) => number|null} board.revisionOf the input revision the card's work must match
 */
export function createMainResults({ childrenOf, runsOf, isMain, closedAs, asksOwner, auditPassed, revisionOf }) {
  function lastTurn(card) {
    return runsOf(card.id).filter(isOrchestratorRun).at(-1) ?? null;
  }

  // The cards that carry the work below a card.
  function workBelow(card) {
    return childrenOf(card.id).flatMap(child => {
      let below = closedAs(child) ? workBelow(child) : [];
      return below.length ? below : [child];
    });
  }

  function isOpen(child) {
    return !closedAs(child) || workBelow(child).some(card => !closedAs(card));
  }

  // When a card last closed, stopped or asked; null while its own orchestrator carries it on. A question counts from
  // when it was asked: the later move into the decision lane is no news.
  function changedAt(card) {
    let { enteredColumnAt, orchestratorBlock, escalation } = card.metadata ?? {};
    if (closedAs(card)) return enteredColumnAt ?? card.updatedAt;
    let askedAt = hasActiveEscalation(card) && escalation.kind === 'needs_human' ? escalation.lastAt ?? card.updatedAt : null;
    if (asksOwner(card)) return askedAt ?? enteredColumnAt ?? card.updatedAt;
    return orchestratorBlock ? orchestratorBlock.at : askedAt;
  }

  // A child outcome that no turn of MAIN has read.
  function hasUnreadOutcome(card) {
    let since = lastTurn(card)?.startedAt ?? 0;
    return workBelow(card).some(child => {
      let at = changedAt(child);
      return at !== null && at > since;
    });
  }

  function isDelivered(child) {
    if (closedAs(child) !== 'done' || auditHolds(child)) return false;
    let below = childrenOf(child.id);
    return below.every(isDelivered) && (below.length > 0 || auditPassed(child.id));
  }

  /**
   * The wait of a resting MAIN card for child cards that are still open, or null. A child outcome its last turn has
   * not read, or a newer input revision, ends it.
   * @param {object} card
   * @returns {{at: number, titles: string[]}|null}
   */
  function childWait(card) {
    if (!isMain(card) || card.metadata?.orchestratorTurn || card.recoveryFlags?.includes('needs_resume')) return null;
    let turn = lastTurn(card);
    if (turn?.status !== 'completed' || (turn.inputRevision ?? null) !== revisionOf(card)) return null;
    let open = childrenOf(card.id).filter(isOpen);
    if (!open.length || hasUnreadOutcome(card)) return null;
    return {
      at: turn.completedAt,
      titles: open.map(child => child.title),
    };
  }

  /**
   * The result a finished turn leaves for the owner, or null: MAIN reported `completed` without a wait, after it
   * could read the outcome of every child, and every child was delivered with a passed audit.
   * @param {object} card
   * @param {object} run
   * @param {string|null} answer
   * @param {number} at
   * @returns {{runId: string, revision: number|null, summary: string, at: number}|null}
   */
  function resultOf(card, run, answer, at) {
    let text = decidingTurn(answer);
    if (!isMain(card) || lastWorkflowResult(text) !== 'completed' || WAIT_LINE.test(text)) return null;
    let children = childrenOf(card.id);
    if (!children.length || !children.every(isDelivered) || hasUnreadOutcome(card)) return null;
    let revision = revisionOf(card);
    if ((run.inputRevision ?? null) !== revision) return null;
    return {
      runId: run.id,
      revision,
      summary: boundedAnswer(text.replace(CONTROL_LINES, '').trim(), SUMMARY_LIMIT),
      at,
    };
  }

  /**
   * The result that waits for the owner's acceptance. A newer turn, a newer input revision or a reopened child ends it.
   * @param {object} card
   * @returns {{runId: string, revision: number|null, summary: string, at: number}|null}
   */
  function pendingResult(card) {
    let result = card.metadata?.awaitingAcceptance;
    if (!result || closedAs(card) || !isMain(card)) return null;
    let current = lastTurn(card)?.id === result.runId && result.revision === revisionOf(card)
      && childrenOf(card.id).every(isDelivered);
    return current ? result : null;
  }

  /**
   * A closed child that was not delivered, for the reason of a stop.
   * @param {object} card
   * @returns {object|null}
   */
  function undeliveredChild(card) {
    if (!isMain(card)) return null;
    return childrenOf(card.id).find(child => !isOpen(child) && !isDelivered(child)) ?? null;
  }

  return {
    childWait,
    hasUnreadOutcome,
    pendingResult,
    resultOf,
    undeliveredChild,
    workBelow,
  };
}
