import { RUNNING_RUN_STATUSES } from './workflow-run-liveness.js';
import { isOrchestratorRun } from './workflow-orchestrator-return.js';
import { MAIN_SCOPE } from './orchestration/checkpoint-fold.js';
import { isStoppedByPerson } from './orchestration/next-actor.js';

const NOT_ORDERING = {
  refusal: null,
  ordered: false,
};
const PLANNING_ACTIONS = new Set(['classify', 'scope', 'orchestrate']);
const STAGE_ACTIONS = new Set(['execute', 'audit']);
/** The hold of a card that ended a restarted turn without a stage decision once more. */
export const RESTART_CAP = 'restart_cap';
/** What an orchestrator does about such a card. The owner answers on the task of the tracker row, not on the card. */
export let restartCapAdvice = cardId => `Card ${cardId} stopped again after its one restart. Do not start it or wait for it. `
  + 'If you know what to change, create at most one replacement with decompose. Otherwise ask the owner: end with '
  + 'WORKFLOW_RESULT: needs_human and name the card and its problem in ESCALATION_DETAIL. The answer allows one more restart.';

/** How an orchestrator orders cards, for its turn instructions. */
export const CARD_ORDERING_RULE = 'Moving, linking and scheduling your cards is your job. Never ask a person to move a card. '
  + 'Use workflow_board: `decompose` with `id` and `dependsOn` on the child items creates cards that start one after another. On an execution task omit childColumnId for automatic admission. After an accepted split end the turn without a stage request. Wait for the child outcomes before requesting the final audit. '
  + '`link_dependency` with cardId and dependsOn lets a card start by itself when the other cards are done; '
  + '`transition` with cardId and toColumnId starts a card in an orchestrate column such as ready, and with the column '
  + 'the card rests in it restarts, once, a card that stopped without a stage decision. '
  + 'To drop an open part below a card that is no longer needed, use `transition` to the reject column with a reason; a part with changed files, a run or cards that wait for it is refused. '
  + 'If a project orchestrator below your task stopped for insufficient_permission, first verify what changed. '
  + 'Only then use transition to its current column with boardId, cardId, expectedVersion and reason stating the new evidence or authorized route. This grants no permission. '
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
 * @property {(card: object) => string|null} rejectColumnId the column of the card's board for discarded work
 * @property {(card: object) => 'done'|'rejected'|null} closedAs
 * @property {(cardId: string) => string[]} openBelow the open cards below a card
 * @property {(cardId: string) => string[]} openDependents the open cards that wait for a card
 * @property {(card: object) => boolean} waitsForOwner
 * @property {(card: object) => boolean} restartSpent a previous order has not led to a stage yet
 * @property {(card: object) => boolean} restartHeld the board is paused or the card already has work pending
 * @property {(run: object) => boolean} endedBySplit the newest run of its card, ended by the decompose call that closed the card
 * @property {(taskId: string) => boolean} isRunTask a task of a workflow run, or one that such a task delegated
 * @property {() => number} now
 */

/**
 * @param {object|null|undefined} card
 * @returns {boolean} the card rests until an orchestrator orders it: its last turn named no next step, or its recovery
 *   ended without one. A recovery that ended after such an order already is ordered no more.
 */
export function isUndecided(card) {
  let { orchestratorBlock: block, orchestratorReturns } = card?.metadata ?? {};
  return block?.cause === 'undecided' || (block?.cause === 'run_recovery' && !orchestratorReturns?.restartedAt);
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

// MAIN manages every card below its global tasks, a project orchestrator the cards of its project.
function scopeOf(run, deps) {
  let main = run.projectOrchestrator === MAIN_SCOPE;
  let above = card => parentsOf(card, deps.getCard);
  let manages = card => Boolean(card) && !deps.isMain(card) && (main
    ? above(card).some(deps.isMain)
    : Boolean(run.projectOrchestrator) && deps.orchestratorKeyOf(card) === run.projectOrchestrator);
  let outside = id => `Card ${id} is not yours to order: ${main
    ? 'you manage the cards below your global tasks. Create the work there with decompose.'
    : 'you manage the cards of your project. Name the order you need in your answer; MAIN orders work across projects.'}`;
  return {
    main,
    above,
    manages,
    outside,
    // Why another card than the run's own takes no order now.
    unavailable(cardId) {
      let card = deps.getCard(cardId);
      if (!manages(card)) return outside(cardId);
      if (deps.hasActiveRun(cardId)) return `Card ${cardId} has an active run. End your turn and order it when the run is over.`;
      if (deps.isHeld(cardId)) return `Card ${cardId} is paused. Only its pause's owner lifts it; continue with other work.`;
      let asking = [card, ...above(card).filter(parent => parent.id !== run.cardId)].find(deps.waitsForOwner);
      return asking ? `Card ${asking.id} waits for the owner. Order ${cardId} after the owner's answer.` : null;
    },
  };
}

function prerequisiteRefusal({ run, card, upstreamIds }, deps) {
  let { main, above, manages, outside } = scopeOf(run, deps);
  for (let id of upstreamIds) {
    let upstream = deps.getCard(id);
    if (!upstream) return `${id} is not a card. Read the card ids with get_board.`;
    if (above(upstream).some(parent => parent.id === card.id) || above(card).some(parent => parent.id === id)) {
      return `Cards ${card.id} and ${id} are parent and child. A parent needs no link: the board wakes it for its child cards.`;
    }
    if (!manages(upstream) && !(main && card.id === run.cardId)) {
      return main ? `Card ${id} is not below your global tasks, so no child card can wait for it. Let your own card wait: `
        + `end with WAIT_FOR: ${id} | <reason>, or use link_dependency on your card. Create the child cards after that.` : outside(id);
    }
  }
  return null;
}

// A technical stop belongs to the turn that raised it. Only its own chain can supply a changed condition.
function permissionRestartRefusal(run, card, args, deps) {
  let { orchestratorBlock: block, escalation, runRecovery } = card.metadata;
  let parent = parentsOf(card, deps.getCard).find(item => item.id === run.cardId);
  if (!parent || deps.waitsForOwner(parent)) return `Only the responsible parent can restart ${card.id} after any owner decision.`;
  if (args.boardId !== card.boardId || args.expectedVersion !== card.version) {
    return `Read the current boardId and expectedVersion of ${card.id} before ordering a restart.`;
  }
  let source = deps.runs().find(item => item.id === block.runId);
  if (block.actor !== 'Orchestrator' || !isOrchestratorRun(source) || source.cardId !== card.id || source.status !== 'completed'
    || runRecovery || (escalation && (escalation.kind !== block.cause || escalation.humanEscalated || escalation.lastRunId !== block.runId))) {
    return `The stop on ${card.id} does not match a completed project orchestrator refusal. Check its current state.`;
  }
  if (deps.restartHeld(card)) return `Card ${card.id} is held or already scheduled. Do not repeat the order.`;
  if (deps.restartSpent(card)) return `Card ${card.id} already restarted without advancing. Resolve the refusal before continuing.`;
  let reason = typeof args.reason === 'string' && args.reason.trim();
  if (!reason || reason === block.detail || reason === escalation?.detail) {
    return `Give a reason stating what changed for ${card.id}: new evidence or an authorized route.`;
  }
  return null;
}

// A rejected card delivers nothing, so it must be a part that no other open card counts on.
function rejectionRefusal(card, args, deps) {
  let closed = deps.closedAs(card);
  if (closed === 'rejected') return null;
  if (closed) return `Card ${card.id} is closed as done. Only open work can be rejected.`;
  if (!card.parentCardId || card.metadata?.tracker) return `Card ${card.id} is a task of its own, not a part of one. Its own turn or a person ends it.`;
  if (typeof args.reason !== 'string' || !args.reason.trim()) return `Give a reason for rejecting card ${card.id}. The audit of the whole reads it.`;
  let below = deps.openBelow(card.id);
  if (below.length) return `Card ${card.id} has open cards below it: ${below.join(', ')}. Finish or reject them first.`;
  let dependents = deps.openDependents(card.id);
  if (dependents.length) return `Open cards wait for ${card.id}: ${dependents.join(', ')}. Finish or reject them first.`;
  return null;
}

/**
 * Why a run may not order a card, or null. On its own card a run only adds prerequisites. The scope comes from the run
 * and the board.
 *
 * @param {object} order
 * @param {object} order.run the orchestrate run that gives the order
 * @param {object} [order.args] board, version and changed condition for a technical restart, or the reason of a rejection
 * @param {string} order.cardId the card to link or to move
 * @param {string[]} [order.upstreamIds] the prerequisites of a link
 * @param {string|null} [order.toColumnId] the target of a move; the card's own column restarts an undecided card
 * @param {OrderingDeps} deps
 * @returns {string|null}
 */
export function orderingRefusal({
  run,
  args = {},
  cardId,
  upstreamIds = [],
  toColumnId = null,
}, deps) {
  let card = deps.getCard(cardId);
  if (cardId !== run.cardId) {
    let unavailable = scopeOf(run, deps).unavailable(cardId);
    if (unavailable) return unavailable;
    if (isStoppedByPerson(card)) return `The owner stopped card ${cardId}. Only a person starts it again. Go on without it, or ask the owner.`;
    if (toColumnId && toColumnId === deps.rejectColumnId(card)) return rejectionRefusal(card, args, deps);
    let cause = card.metadata?.orchestratorBlock?.cause;
    if (cause === RESTART_CAP || (cause === 'run_recovery' && !isUndecided(card))) return restartCapAdvice(cardId);
    let action = deps.columnAction(card, card.columnId);
    let stage = PLANNING_ACTIONS.has(action) || STAGE_ACTIONS.has(action);
    let restartable = isUndecided(card) && stage;
    let restart = toColumnId === card.columnId;
    if (restart && stage && card.metadata?.orchestratorBlock?.cause === 'insufficient_permission') {
      return permissionRestartRefusal(run, card, args, deps);
    }
    if (restart && !restartable) return `Card ${cardId} already rests in ${toColumnId}. Do not repeat the move; the board starts it when it can.`;
    if (!restart && !PLANNING_ACTIONS.has(action) && (toColumnId || !restartable)) {
      return `Card ${cardId} is past planning in column ${card.columnId}. ${restartable
        ? `Restart it with toColumnId ${card.columnId}.` : 'Its own orchestrator turn takes it through the gates from there.'}`;
    }
    if (toColumnId && !restart && !PLANNING_ACTIONS.has(deps.columnAction(card, toColumnId))) {
      return `Column ${toColumnId} is entered only by the card's own stage request. Move ${cardId} to an orchestrate column instead.`;
    }
  }
  return prerequisiteRefusal({
    run,
    card,
    upstreamIds,
  }, deps);
}

// Why a run may not create these child cards below a card, or null.
function splitRefusal({ run, cardId, children }, deps) {
  let created = new Map(children.map(child => [child.id, child]));
  let withCreated = {
    ...deps,
    getCard: id => created.get(id) ?? deps.getCard(id),
  };
  let { manages, outside, unavailable } = scopeOf(run, withCreated);
  let refusal = cardId === run.cardId ? null : unavailable(cardId);
  if (refusal) return refusal;
  for (let child of children) {
    if (!manages(child)) return outside(child.id);
    if (!PLANNING_ACTIONS.has(deps.columnAction(child, child.columnId))) {
      return `Column ${child.columnId} is entered only by the card's own stage request. Create ${child.id} in Backlog or an orchestrate column.`;
    }
    refusal = prerequisiteRefusal({
      run,
      card: child,
      upstreamIds: child.dependsOn.map(dep => dep.cardId),
    }, withCreated);
    if (refusal) return refusal;
    let after = new Set(child.dependsOn.map(dep => dep.cardId));
    for (let id of after) for (let dep of withCreated.getCard(id)?.dependsOn ?? []) after.add(dep.cardId);
    if (after.has(child.id)) return `Card ${child.id} would wait for itself through its prerequisites. Remove one dependsOn entry.`;
  }
  return null;
}

/**
 * The ordering decision for a link, move or decompose call. The run comes from the verified task binding of the call. A
 * call from a task outside the workflow runs, and a move of the run's own card, are no orders: the existing gates decide.
 *
 * @param {object} input
 * @param {object} [input.args] the call arguments; an optional runId must name the resolved run
 * @param {string} input.cardId
 * @param {string[]} [input.upstreamIds]
 * @param {string|null} [input.toColumnId]
 * @param {object[]} [input.children] the cards a decompose call creates below the card
 * @param {boolean} [input.claim] an additive file claim for the next execution
 * @param {{verifiedTaskId?: string, verifiedScope?: object}} [input.context] the hub binding of the call
 * @param {{kind?: string, id?: string}} input.principal
 * @param {OrderingDeps} deps
 * @returns {{refusal: string|null, ordered: boolean}} `ordered` for an accepted order on another card
 */
export function cardOrdering({
  args = {},
  cardId,
  upstreamIds = [],
  toColumnId = null,
  children = null,
  claim = false,
  context = {},
  principal,
}, deps) {
  let refuse = refusal => ({
    refusal,
    ordered: false,
  });
  let taskId = context.verifiedTaskId;
  let runId = typeof args.runId === 'string' ? args.runId.trim() : '';
  if (claim && !taskId) return refuse('A file claim requires a verified orchestrator turn.');
  if (!taskId) return runId ? refuse('The call has no verified task, so runId names no run of yours. Omit runId.') : NOT_ORDERING;
  let owned = deps.runs().filter(run => run.taskIds?.includes(taskId));
  if (!owned.length && !runId) {
    return claim || context.verifiedScope?.stage || deps.isRunTask(taskId)
      ? refuse('The board knows no orchestrator turn for this task. Name the order you need in your answer.') : NOT_ORDERING;
  }
  if (args.force) return refuse('A run cannot force a move. Repeat it without force.');
  // A planning turn of an idea is no orchestrate run, but it creates the child cards of the plan.
  let isLive = run => RUNNING_RUN_STATUSES.has(run.status)
    && (isOrchestratorRun(run) || Boolean(children && run.projectOrchestrator));
  let run = runId ? owned.find(item => item.id === runId) : (owned.find(isLive) ?? owned[0]);
  if (!run) return refuse('This runId is not your run. Omit runId; the board knows your run.');
  let lease = deps.leaseOf(run.cardId);
  let holdsCard = isLive(run) && lease?.runId === run.id && lease.leaseExpiresAt > deps.now();
  // Processing an intake idea can end its run. Execution splits retain the live lease.
  let splitting = children && cardId === run.cardId && run.projectOrchestrator && deps.endedBySplit(run);
  if (principal?.kind !== 'agent' || run.roleRouting?.agent !== principal.id || !(holdsCard || splitting)) {
    return refuse('Only a live orchestrator turn orders cards. Name the order you need in your answer; the orchestrator decides.');
  }
  let own = cardId === run.cardId;
  if (claim) {
    let denial = own ? null : scopeOf(run, deps).unavailable(cardId);
    return denial ? refuse(denial) : { ordered: !own, refusal: null };
  }
  if (own && toColumnId) return NOT_ORDERING;
  let refusal = children ? splitRefusal({
    run,
    cardId,
    children,
  }, deps) : orderingRefusal({
    run,
    args,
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
