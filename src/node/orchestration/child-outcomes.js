// What a parent card hears about a child: that it closed, that it stopped, or that it asks a person. A finished
// stage run is progress of a child that its own orchestrator carries on; it is never reported.
import { hasActiveEscalation, isCardReply, isWakeDrivingReturn } from '../../iso/workflow-board.js';
import { isOrchestratorRun } from '../workflow-orchestrator-return.js';
import { RESTART_CAP, restartCapAdvice } from '../workflow-card-ordering.js';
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
 */

/**
 * @param {object} board
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(cardId: string) => object[]} board.runsOf oldest first
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => object[]} board.workBelow the cards that carry the work below a card
 * @param {(cardId: string) => object[]} board.childrenOf
 */
export function createChildOutcomes({ cardOf, runsOf, closedAs, workBelow, childrenOf }) {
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
    let { orchestratorBlock: stop, escalation } = child.metadata ?? {};
    // Older boards routed some restart stops directly. Keep their event identity on replay.
    if (stop?.cause === RESTART_CAP) {
      let guard = child.metadata.returns?.findLast(item => item.payload?.cause === RESTART_CAP
        && item.payload.runId === stop.runId && item.raisedAt === stop.at);
      return {
        key: `stopped:${stop.at}`,
        eventId: guard?.eventId,
        payload: { cause: stop.cause, runId: stop.runId },
        kind: 'discovered',
        detail: `${stop.detail} ${restartCapAdvice(child.id)}`,
        at: Number(stop.at),
      };
    }
    if (stop && !['root_convergence', 'run_recovery'].includes(stop.cause)) {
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
   * The outcomes of its children that a turn starting now can read, recorded on its run.
   * @param {string} parentId
   * @returns {string[]}
   */
  function readableBy(parentId) {
    return childrenOf(parentId).flatMap(child => {
      let outcome = outcomeOf(child);
      return outcome ? [outcomeId(child, outcome)] : [];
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
    // Direct delivery on an older board left no reportedOutcome. The child history may have rotated.
    let runId = outcome.payload?.runId;
    if (runId && parent.metadata?.returns?.some(item => item.payload?.fromCardId === child.id
      && item.payload.cause === RESTART_CAP && item.payload.runId === runId)) return { ...outcome, delivered: true };
    let turn = runsOf(parent.id).findLast(run => isOrchestratorRun(run) && !run.diagnostic);
    if (turn) return wasReadable(turn, child, outcome) ? null : outcome;
    // A parent no orchestrator ever ran for is not started by a child that a person closed without running it.
    return runsOf(child.id).length ? outcome : null;
  }

  return {
    isStageReturn,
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
  let turns = runs.filter(run => isOrchestratorRun(run) && !run.diagnostic);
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
