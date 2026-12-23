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
 * @param {(card: object) => {reason: string|null, upstream: object[]}|null} board.restOf why an open card rests and the
 *   open cards it depends on; null while it goes on by itself, is paused or waits for a person
 */
export function createMainResults({ childrenOf, runsOf, isMain, closedAs, asksOwner, auditPassed, revisionOf, restOf }) {
  function lastTurn(card) {
    return runsOf(card.id).filter(isOrchestratorRun).at(-1) ?? null;
  }

  // The cards that carry the work below a card.
  function workBelow(card, seen = new Set([card.id])) {
    return childrenOf(card.id).filter(child => !seen.has(child.id)).flatMap(child => {
      seen.add(child.id);
      let below = closedAs(child) ? workBelow(child, seen) : [];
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

  // The card that holds up an open card and why, or null while it or a card below it goes on.
  function stopOf(card, seen) {
    if (seen.has(card.id)) return seen.get(card.id);
    let stopped = reason => ({
      title: card.title,
      reason,
    });
    seen.set(card.id, stopped('It waits for a card that waits for it.'));
    let stop = null;
    if (!closedAs(card)) {
      let rest = restOf(card);
      stop = rest?.reason ? stopped(rest.reason) : null;
      for (let upstream of stop ? [] : rest?.upstream ?? []) {
        let held = isOpen(upstream) && stopOf(upstream, seen);
        if (held) stop ??= stopped(`It waits for "${held.title}": ${held.reason}`);
      }
    }
    if (stop || closedAs(card)) {
      let below = childrenOf(card.id).filter(isOpen).map(child => stopOf(child, seen));
      stop = below.includes(null) ? null : stop ?? below[0] ?? null;
    }
    seen.set(card.id, stop);
    return stop;
  }

  // The open child cards a finished turn of MAIN left, once it has read every outcome and the newest input.
  function openChildren(card) {
    if (!isMain(card) || card.metadata?.orchestratorTurn || card.recoveryFlags?.includes('needs_resume')) return [];
    let turn = lastTurn(card);
    if (turn?.status !== 'completed' || (turn.inputRevision ?? null) !== revisionOf(card)) return [];
    let open = childrenOf(card.id).filter(isOpen);
    return open.length && !hasUnreadOutcome(card) ? open : [];
  }

  /**
   * The wait of a resting MAIN card for its open child cards, or null. It lasts while the work of at least one of them
   * goes on, is paused or waits for a person.
   * @param {object} card
   * @returns {{at: number, titles: string[]}|null}
   */
  function childWait(card) {
    let open = openChildren(card);
    let seen = new Map();
    if (!open.some(child => !stopOf(child, seen))) return null;
    return {
      at: lastTurn(card).completedAt,
      titles: open.map(child => child.title),
    };
  }

  /**
   * What stopped each open child card of a resting MAIN card, when nothing starts any of them again. MAIN has read
   * it, so only the owner can go on.
   * @param {object} card
   * @returns {Array<{title: string, reason: string}>}
   */
  function childStops(card) {
    let seen = new Map();
    let stops = openChildren(card).map(child => stopOf(child, seen));
    return stops.includes(null) ? [] : stops;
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
    childStops,
    childWait,
    hasUnreadOutcome,
    isOpen,
    pendingResult,
    resultOf,
    undeliveredChild,
    workBelow,
  };
}
