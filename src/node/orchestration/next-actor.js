// Who acts next on a card, and whether the board may start that now. Both loops that start turns, for a recovery and for
// news, ask here, so no card is left to the other one.
import { hasActiveEscalation, PERSON_STOP } from '../../iso/workflow-board.js';
import { REPLACED } from './recovery-settlement.js';

/**
 * @typedef {object} NextActor
 * @property {'nobody'|'person'|'level'|'upstream'|'recovery'|'orchestrator'} actor `level`: the card stopped and the levels
 *   above it decide; `orchestrator`: the card's own orchestrator, once it has news
 * @property {boolean} mayStart the board can start the turn of that actor now
 */

/**
 * Only a person starts such a card again. It is a fact for the card above it, and no question.
 * @param {object|null|undefined} card
 * @returns {boolean}
 */
export function isStoppedByPerson(card) {
  return card?.metadata?.orchestratorBlock?.cause === PERSON_STOP;
}

// A diagnosis reads one failed run, and an approved orchestrator turn is itself a decision.
function decidesInRecovery(recovery) {
  return Boolean(recovery) && (recovery.phase === 'diagnose' || Boolean(recovery.interrupted) || recovery.stage === 'orchestrate');
}

/**
 * Whether the next turn of a card decides on it, so that it waits for no prerequisite: the decision may be about that.
 * @param {object} card
 * @returns {boolean}
 */
export function decidesDespiteUpstream(card) {
  let { dependencyDecision, runRecovery, orchestratorTurn, orchestratorReturns, mainStop } = card.metadata ?? {};
  return Boolean(dependencyDecision) || decidesInRecovery(runRecovery) || Boolean(mainStop?.due)
    || (Boolean(orchestratorTurn) && orchestratorReturns?.cause === REPLACED);
}

/**
 * @param {object} board
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.isTaskOver
 * @param {(card: object) => boolean} board.isHeld paused, or with a blocker
 * @param {(card: object) => boolean} board.isBusy a turn runs or is queued
 * @param {(card: object) => boolean} board.waitsForUpstream
 * @returns {(card: object) => NextActor}
 */
export function createNextActor({ closedAs, isTaskOver, isHeld, isBusy, waitsForUpstream }) {
  let answer = (actor, mayStart = false) => ({
    actor,
    mayStart,
  });
  return card => {
    if (closedAs(card) || isTaskOver(card)) return answer('nobody');
    let { orchestratorBlock: block, runRecovery: recovery, escalation } = card.metadata ?? {};
    if (isStoppedByPerson(card)) return answer('person');
    if (block) return answer('level');
    if (!recovery) return answer('orchestrator', !isBusy(card));
    if (isHeld(card) || (hasActiveEscalation(card) && escalation.kind === 'needs_human')) return answer('person');
    if (!decidesInRecovery(recovery) && waitsForUpstream(card)) return answer('upstream');
    return answer('recovery', !isBusy(card));
  };
}
