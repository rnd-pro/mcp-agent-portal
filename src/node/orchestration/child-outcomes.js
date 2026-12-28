// What a parent card hears about a child: that it closed, that it stopped, or that it asks a person. A finished
// stage run is progress of a child that its own orchestrator carries on; it is never reported.
import { hasActiveEscalation, isCardReply, isWakeDrivingReturn } from '../../iso/workflow-board.js';
import { isDecidingTurn } from '../workflow-orchestrator-return.js';
import { RESTART_CAP } from '../workflow-card-ordering.js';
import { DEAD_RUN_STATUSES } from './card-replies.js';

/**
 * @typedef {object} ChildOutcome
 * @property {string} key names the outcome of the child: the same closing is reported once, a later one again
 * @property {'completed'|'failed'|'discovered'} kind
 * @property {string} detail
 * @property {string} [eventId] original guard event for a restart stop
 * @property {boolean} [delivered] only the child receipt is missing
 * @property {object} [payload] original reason and source run
 * @property {number} at
 * @property {boolean} [delivered]
 * @property {{cause: string, runId: string}} [payload] the stop at the restart limit and its run
 */

/**
 * @param {object} board
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(cardId: string) => object[]} board.runsOf oldest first
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => object[]} board.workBelow the cards that carry the work below a card
 * @param {(cardId: string) => object[]} board.childrenOf
 * @param {(card: object) => {runId: string, at: number, reason: string}|null} board.heldRunOf
 * @param {ReturnType<typeof import('./stop-ladder.js').createStopLadder>} board.stopLadder
 */
export function createChildOutcomes({ cardOf, runsOf, closedAs, workBelow, childrenOf, heldRunOf, stopLadder }) {
  let outcomeId = (child, outcome) => `${child.id}:${outcome.key}`;

  // A closed child whose decomposed work is still open closes with the last card below it.
  function closing(child) {
    let closedAt = card => Number(card.metadata?.enteredColumnAt ?? card.updatedAt);
    let below = workBelow(child);
    if (below.some(card => !closedAs(card))) return null;
    let at = Math.max(closedAt(child), ...below.map(closedAt));
    let rejected = closedAs(child) === 'rejected';
    let reason = rejected ? child.metadata?.resolution?.reason : null;
    return {
      key: `closed:${at}`,
      kind: rejected ? 'failed' : 'completed',
      detail: `Card ${child.id} "${child.title}" closed as ${rejected ? 'rejected' : 'done'}${reason ? `: ${reason}` : '.'}`,
      at,
    };
  }

  /**
   * @param {object} child
   * @returns {ChildOutcome|null}
   */
  function outcomeOf(child) {
    if (closedAs(child)) return closing(child);
    let held = heldRunOf(child);
    if (held) {
      return {
        key: `held:${held.runId}`,
        kind: 'discovered',
        detail: `Card ${child.id} "${child.title}" is held: ${held.reason}`,
        at: held.at,
      };
    }
    let stop = stopLadder.stopOf(child);
    if (stop) {
      return {
        key: `stopped:${stop.key}`,
        kind: 'discovered',
        detail: `Card ${child.id} "${child.title}" stopped: ${stop.detail}`,
        at: stop.at,
        ...(stop.block?.cause === RESTART_CAP ? {
          payload: {
            cause: stop.block.cause,
            runId: stop.block.runId,
          },
        } : {}),
      };
    }
    let { orchestratorBlock, escalation } = child.metadata ?? {};
    if (orchestratorBlock || !hasActiveEscalation(child) || escalation.kind !== 'needs_human') return null;
    return {
      key: `asks:${escalation.lastAt}`,
      kind: 'discovered',
      detail: `Card ${child.id} "${child.title}" asks a person: ${escalation.detail}`,
      at: Number(escalation.lastAt),
    };
  }

  /**
   * The outcomes of its children that a turn starting now can read, recorded on its run.
   * @param {string} parentId
   * @returns {string[]}
   */
  function readableBy(parentId, seen = new Set([parentId])) {
    return childrenOf(parentId).filter(child => !seen.has(child.id)).flatMap(child => {
      seen.add(child.id);
      let outcome = outcomeOf(child);
      // A closed card has no turn any more: the level above it reads what is below.
      return [...(outcome ? [outcomeId(child, outcome)] : []), ...(closedAs(child) ? readableBy(child.id, seen) : [])];
    });
  }

  // An outcome carries the time its run ended, which can be before the turn although the board recorded it later. Only
  // a run of an earlier version, without the recorded outcomes, is judged by time.
  function wasReadable(turn, child, outcome) {
    return turn.childOutcomes ? turn.childOutcomes.includes(outcomeId(child, outcome)) : outcome.at < turn.startedAt;
  }

  /**
   * Whether a queued return is a finished stage of a child that is still open. Earlier versions queued those.
   * @param {object} item
   * @returns {boolean}
   */
  function isStageReturn(item) {
    if (item.kind !== 'completed' || !item.payload?.fromCardId || !isWakeDrivingReturn(item)) return false;
    let child = cardOf(item.payload.fromCardId);
    return Boolean(child) && (!closedAs(child) || workBelow(child).some(card => !closedAs(card)));
  }

  // Earlier versions sent a stop at the restart limit to the parent directly, or recorded it under its time alone.
  function isDeliveredBefore(parent, child) {
    let block = stopLadder.stopOf(child)?.block;
    if (block?.cause !== RESTART_CAP) return false;
    return child.metadata.reportedOutcome === `stopped:${block.at}`
      || Boolean(block.runId && parent.metadata?.returns?.some(item => item.payload?.fromCardId === child.id
        && item.payload.cause === RESTART_CAP && item.payload.runId === block.runId));
  }

  /**
   * The outcome of a child that its open parent has neither received nor read in a later turn. `delivered`: an earlier
   * version brought it, and only its record is missing.
   * @param {object} child
   * @returns {ChildOutcome|null}
   */
  function unreportedOutcome(child) {
    // A join card reports to its owner itself.
    let parent = child.kind === 'join' ? null : stopLadder.levelAbove(child);
    if (!parent) return null;
    let outcome = outcomeOf(child);
    // A card below a closed one closes with it.
    if (outcome?.kind === 'completed' && parent.id !== child.parentCardId) return null;
    if (!outcome || child.metadata?.reportedOutcome === outcome.key) return null;
    if (isDeliveredBefore(parent, child)) return { ...outcome, delivered: true };
    let turn = runsOf(parent.id).filter(isDecidingTurn).at(-1);
    if (turn) return wasReadable(turn, child, outcome) ? null : outcome;
    // A parent no orchestrator ever ran for is not started by a child that a person closed without running it.
    return runsOf(child.id).length ? outcome : null;
  }

  return {
    isStageReturn,
    outcomeOf,
    readableBy,
    unreportedOutcome,
  };
}

/**
 * Prompt block with the results of child cards that went only to turns that died or never started. The wake that
 * brought them named them once, in the prompt of its own turn.
 * @param {object} card
 * @param {object[]} runs
 * @returns {string}
 */
export function lostResultsBlock(card, runs) {
  let turns = runs.filter(isDecidingTurn);
  let isDead = run => DEAD_RUN_STATUSES.has(run.status);
  let lost = (card.metadata?.returns ?? []).filter(item => {
    if (!item.routed || !item.payload?.fromCardId || !item.consumedAt || !item.detail || isCardReply(item)) return false;
    // A turn in place that never started still carries the text.
    if (card.metadata.orchestratorTurn?.outcome?.includes(item.detail)) return false;
    let later = turns.filter(run => (run.completedAt ?? run.updatedAt) >= item.consumedAt);
    return later.some(isDead) && !later.some(run => run.taskIds.length && !isDead(run));
  });
  return lost.length ? [
    '',
    '',
    `Results of child cards that no finished turn has read (${lost.length}), oldest first:`,
    ...lost.map(item => `- ${item.kind}: ${item.detail}`),
  ].join('\n') : '';
}
