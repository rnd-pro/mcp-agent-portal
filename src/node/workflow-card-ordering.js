import { RUNNING_RUN_STATUSES } from './workflow-run-liveness.js';
import { isOrchestratorRun } from './workflow-orchestrator-return.js';
import { MAIN_SCOPE } from './orchestration/checkpoint-fold.js';

const NOT_ORDERING = {
  refusal: null,
  ordered: false,
};
const PLANNING_ACTIONS = new Set(['classify', 'scope', 'orchestrate']);
const STAGE_ACTIONS = new Set(['execute', 'audit']);

/** How an orchestrator orders cards, for its turn instructions. */
export const CARD_ORDERING_RULE = 'Moving, linking and scheduling your cards is your job. Never ask a person to move a card. '
  + 'Use workflow_board: `decompose` with `id` and `dependsOn` on the child items creates cards that start one after another; '
  + '`link_dependency` with cardId and dependsOn lets a card start by itself when the other cards are done; '
  + '`transition` with cardId and toColumnId starts a card in an orchestrate column such as ready, and with the column '
  + 'the card rests in it restarts a card that stopped without a stage decision. '
  + 'Do not repeat an accepted call. A refusal says what to do instead.';

/**
 * @typedef {object} OrderingDeps
 * @property {(id: string) => object|null} getCard a work card; internal cards are not orderable
 * @property {() => object[]} runs
 * @property {(cardId: string) => object|null|undefined} leaseOf
 * @property {(cardId: string) => boolean} hasActiveRun
 * @property {(cardId: string) => boolean} isHeld paused, by itself or through a card above it
 * @property {(card: object) => boolean} isMain a global task card of MAIN
 * @property {(card: object) => string} orchestratorKeyOf the project orchestrator of a card
 * @property {(card: object, columnId: string) => string|null} columnAction
 * @property {(card: object) => boolean} waitsForOwner
 * @property {() => number} now
 */

/**
 * @param {object|null|undefined} card
 * @returns {boolean} the card rests because its last orchestrator turn named no next step
 */
export function isUndecided(card) {
  return card?.metadata?.orchestratorBlock?.cause === 'undecided';
}

// Parentage is the parentCardId chain alone: metadata.rootCardId is not checked when a card is written.
function parentsOf(card, getCard) {
  let parents = [];
  let parent = card?.parentCardId ? getCard(card.parentCardId) : null;
  while (parent && !parents.some(item => item.id === parent.id)) {
    parents.push(parent);
    parent = parent.parentCardId ? getCard(parent.parentCardId) : null;
  }
  return parents;
}

/**
 * Why a run may not order a card, or null. MAIN manages every card below its global tasks, a project orchestrator the
 * cards of its project; on its own card a run only adds prerequisites. The scope comes from the run and the board.
 *
 * @param {object} order
 * @param {object} order.run the orchestrate run that gives the order
 * @param {string} order.cardId the card to link or to move
 * @param {string[]} [order.upstreamIds] the prerequisites of a link
 * @param {string|null} [order.toColumnId] the target of a move; the card's own column restarts an undecided card
 * @param {OrderingDeps} deps
 * @returns {string|null}
 */
export function orderingRefusal({
  run,
  cardId,
  upstreamIds = [],
  toColumnId = null,
}, deps) {
  let main = run.projectOrchestrator === MAIN_SCOPE;
  let own = cardId === run.cardId;
  let card = deps.getCard(cardId);
  let above = target => parentsOf(target, deps.getCard);
  let manages = target => Boolean(target) && !deps.isMain(target) && (main
    ? above(target).some(deps.isMain)
    : Boolean(run.projectOrchestrator) && deps.orchestratorKeyOf(target) === run.projectOrchestrator);
  let outside = id => `Card ${id} is not yours to order: ${main
    ? 'you manage the cards below your global tasks. Create the work there with decompose.'
    : 'you manage the cards of your project. Name the order you need in your answer; MAIN orders work across projects.'}`;
  if (!own) {
    if (!manages(card)) return outside(cardId);
    if (deps.hasActiveRun(cardId)) return `Card ${cardId} has an active run. End your turn and order it when the run is over.`;
    if (deps.isHeld(cardId)) return `Card ${cardId} is paused. Only its pause's owner lifts it; continue with other work.`;
    let asking = [card, ...above(card).filter(parent => parent.id !== run.cardId)].find(deps.waitsForOwner);
    if (asking) return `Card ${asking.id} waits for the owner. Order ${cardId} after the owner's answer.`;
    let action = deps.columnAction(card, card.columnId);
    let restartable = isUndecided(card) && (PLANNING_ACTIONS.has(action) || STAGE_ACTIONS.has(action));
    let restart = toColumnId === card.columnId;
    if (restart && !restartable) return `Card ${cardId} already rests in ${toColumnId}. Do not repeat the move; the board starts it when it can.`;
    if (!restart && !PLANNING_ACTIONS.has(action) && (toColumnId || !restartable)) {
      return `Card ${cardId} is past planning in column ${card.columnId}. ${restartable
        ? `Restart it with toColumnId ${card.columnId}.` : 'Its own orchestrator turn takes it through the gates from there.'}`;
    }
    if (toColumnId && !restart && !PLANNING_ACTIONS.has(deps.columnAction(card, toColumnId))) {
      return `Column ${toColumnId} is entered only by the card's own stage request. Move ${cardId} to an orchestrate column instead.`;
    }
  }
  for (let id of upstreamIds) {
    let upstream = deps.getCard(id);
    if (!upstream) return `${id} is not a card. Read the card ids with get_board.`;
    if (above(upstream).some(parent => parent.id === cardId) || above(card).some(parent => parent.id === id)) {
      return `Cards ${cardId} and ${id} are parent and child. A parent needs no link: the board wakes it for its child cards.`;
    }
    if (!manages(upstream) && !(main && own)) return outside(id);
  }
  return null;
}

/**
 * The ordering decision for a link or move call. The run comes from the verified task binding of the call. A call from
 * a task of no workflow run, and a move of the run's own card, are no orders: the existing gates decide.
 *
 * @param {object} input
 * @param {object} [input.args] the call arguments; an optional runId must name the resolved run
 * @param {string} input.cardId
 * @param {string[]} [input.upstreamIds]
 * @param {string|null} [input.toColumnId]
 * @param {{verifiedTaskId?: string}} [input.context] the hub binding of the call
 * @param {{kind?: string, id?: string}} input.principal
 * @param {OrderingDeps} deps
 * @returns {{refusal: string|null, ordered: boolean}} `ordered` for an accepted order on another card
 */
export function cardOrdering({
  args = {},
  cardId,
  upstreamIds = [],
  toColumnId = null,
  context = {},
  principal,
}, deps) {
  let refuse = refusal => ({
    refusal,
    ordered: false,
  });
  let taskId = context.verifiedTaskId;
  let runId = typeof args.runId === 'string' ? args.runId.trim() : '';
  if (!taskId) return runId ? refuse('The call has no verified task, so runId names no run of yours. Omit runId.') : NOT_ORDERING;
  let owned = deps.runs().filter(run => run.taskIds?.includes(taskId));
  if (!owned.length && !runId) return NOT_ORDERING;
  if (args.force) return refuse('A run cannot force a move. Repeat it without force.');
  let isLive = run => RUNNING_RUN_STATUSES.has(run.status) && isOrchestratorRun(run);
  let run = runId ? owned.find(item => item.id === runId) : (owned.find(isLive) ?? owned[0]);
  if (!run) return refuse('This runId is not your run. Omit runId; the board knows your run.');
  let lease = deps.leaseOf(run.cardId);
  if (principal?.kind !== 'agent' || run.roleRouting?.agent !== principal.id || !isLive(run)
    || lease?.runId !== run.id || !(lease.leaseExpiresAt > deps.now())) {
    return refuse('Only a live orchestrator turn orders cards. Name the order you need in your answer; the orchestrator decides.');
  }
  let own = cardId === run.cardId;
  if (own && toColumnId) return NOT_ORDERING;
  let refusal = orderingRefusal({
    run,
    cardId,
    upstreamIds,
    toColumnId,
  }, deps);
  if (refusal) return refuse(refusal);
  return {
    refusal: null,
    ordered: !own,
  };
}
