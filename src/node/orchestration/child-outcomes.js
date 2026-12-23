// What a parent card hears about a child: that it closed, that it stopped, or that it asks a person. A finished
// stage run is progress of a child that its own orchestrator carries on; it is never reported.
import { hasActiveEscalation } from '../../iso/workflow-board.js';
import { isOrchestratorRun } from '../workflow-orchestrator-return.js';
import { RESTART_CAP } from '../workflow-card-ordering.js';

/**
 * @typedef {object} ChildOutcome
 * @property {string} key names the outcome of the child: the same closing is reported once, a later one again
 * @property {'completed'|'failed'|'discovered'} kind
 * @property {string} detail
 * @property {number} at
 */

/**
 * @param {object} board
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(cardId: string) => object[]} board.runsOf oldest first
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => object[]} board.workBelow the cards that carry the work below a card
 */
export function createChildOutcomes({ cardOf, runsOf, closedAs, workBelow }) {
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
    let { orchestratorBlock: stop, escalation } = child.metadata ?? {};
    // The convergence limit holds the parent too, and the restart limit is reported when it is reached.
    if (stop && !['root_convergence', RESTART_CAP].includes(stop.cause)) {
      return {
        key: `stopped:${stop.at}`,
        kind: 'discovered',
        detail: `Card ${child.id} "${child.title}" stopped: ${stop.detail}`,
        at: Number(stop.at),
      };
    }
    if (stop || !hasActiveEscalation(child) || escalation.kind !== 'needs_human') return null;
    return {
      key: `asks:${escalation.lastAt}`,
      kind: 'discovered',
      detail: `Card ${child.id} "${child.title}" asks a person: ${escalation.detail}`,
      at: Number(escalation.lastAt),
    };
  }

  /**
   * The outcome of a child that its open parent has neither received nor read in a later turn.
   * @param {object} child
   * @returns {ChildOutcome|null}
   */
  function unreportedOutcome(child) {
    // A join card reports to its owner itself.
    let parent = child.parentCardId && child.kind !== 'join' ? cardOf(child.parentCardId) : null;
    if (!parent || closedAs(parent)) return null;
    let outcome = outcomeOf(child);
    if (!outcome || child.metadata?.reportedOutcome === outcome.key) return null;
    let turn = runsOf(parent.id).filter(isOrchestratorRun).at(-1);
    if (turn) return outcome.at > turn.startedAt ? outcome : null;
    // A parent no orchestrator ever ran for is not started by a child that a person closed without running it.
    return runsOf(child.id).length ? outcome : null;
  }

  return {
    unreportedOutcome,
  };
}
