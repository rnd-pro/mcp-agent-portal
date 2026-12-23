import { RUNNING_RUN_STATUSES } from './workflow-run-liveness.js';
import { isOrchestratorRun } from './workflow-orchestrator-return.js';

const NOT_ORDERING = { refusal: null, ordered: false };
const ORDERED = { refusal: null, ordered: true };
const ORDERABLE_TARGET_ACTIONS = new Set(['classify', 'scope', 'orchestrate']);
const REFUSED_CARD_ACTIONS = new Set(['execute', 'audit', 'publish', 'close', 'commit', 'await_human']);

/**
 * Decides whether an orchestrate run may order its child cards: link a dependency, or move the child through the board.
 * The run is resolved from the verified task binding, never from a model-given card id. A call from a task that belongs
 * to no workflow run is not an ordering call (NOT_ORDERING), so the existing gates decide.
 *
 * @param {object} input
 * @param {object} [input.args] the call arguments; an optional runId must name the resolved run
 * @param {string} input.cardId the dependent card of a link, or the moved card of a transition
 * @param {string[]} [input.upstreamIds] the upstream cards of a link; they must be children of the run card
 * @param {object|null} [input.board] the board of the moved card, for the target column of a transition
 * @param {string|null} [input.toColumnId] the transition target column
 * @param {{verifiedTaskId?: string}} input.context the hub binding of the call
 * @param {{kind?: string, id?: string}} input.principal
 * @param {object} deps board accessors
 * @param {(id: string) => object|undefined} deps.getCard
 * @param {() => object[]} deps.runs
 * @param {(cardId: string) => object|null|undefined} deps.leaseOf
 * @param {(cardId: string) => boolean} deps.hasActiveRun
 * @param {(cardId: string) => boolean} deps.isHeld
 * @param {() => number} deps.now
 * @returns {string|typeof NOT_ORDERING|typeof ORDERED} a refusal reason, or NOT_ORDERING for a call that is not an ordering call, or ORDERED
 */
function orderingVerdict({
  args = {},
  cardId,
  upstreamIds = [],
  board = null,
  toColumnId = null,
  context = {},
  principal,
}, deps) {
  let taskId = context.verifiedTaskId;
  let runId = typeof args.runId === 'string' ? args.runId.trim() : '';
  if (!taskId && !runId) return NOT_ORDERING;
  if (!taskId) return 'the call has no verified task identity';
  let owned = deps.runs().filter(run => run.taskIds?.includes(taskId));
  if (!owned.length && !runId) return NOT_ORDERING;
  if (args.force) return 'a forced move is not ordered by a run';
  if (principal?.kind !== 'agent') return 'only the orchestrator agent of the run may order child cards';
  let run = runId ? owned.find(item => item.id === runId) : (owned.find(isLiveOrchestrateRun) ?? owned[0]);
  if (!run) return 'the run id does not belong to the verified task';
  if (!isLiveOrchestrateRun(run)) return 'the run is not a live orchestrate run';
  if (run.roleRouting?.agent !== principal.id) return 'the run belongs to another agent';
  let lease = deps.leaseOf(run.cardId);
  if (!lease || lease.runId !== run.id || !(lease.leaseExpiresAt > deps.now())) return 'the run lease is not live';
  if (cardId === run.cardId && toColumnId) return NOT_ORDERING;
  if (!isStrictChild(deps.getCard(cardId), run.cardId, deps.getCard)) return `card ${cardId} is not a child card of the run card`;
  for (let upstreamId of upstreamIds) {
    if (!isStrictChild(deps.getCard(upstreamId), run.cardId, deps.getCard)) {
      return `upstream ${upstreamId} is not a child card of the run card`;
    }
  }
  if (deps.hasActiveRun(cardId)) return `card ${cardId} has an active run`;
  if (deps.isHeld(cardId)) return `card ${cardId} is paused or held`;
  if (deps.getCard(cardId)?.metadata?.awaitingHuman) return `card ${cardId} waits for the owner`;
  if (!toColumnId) return ORDERED;
  let current = board?.columns?.find(column => column.id === deps.getCard(cardId)?.columnId);
  if (REFUSED_CARD_ACTIONS.has(current?.automation?.action)) return 'the card is in a column that is not ordered by a run';
  let target = board?.columns?.find(column => column.id === toColumnId);
  if (!ORDERABLE_TARGET_ACTIONS.has(target?.automation?.action)) return `column ${toColumnId} is not ordered by a run`;
  return ORDERED;
}

/**
 * The ordering decision for a call: `refusal` names why an ordering call is refused; `ordered` is true only for an
 * allowed child move or link by the live orchestrate run. A call that is not an ordering call has neither.
 *
 * @param {Parameters<typeof orderingVerdict>[0]} input
 * @param {Parameters<typeof orderingVerdict>[1]} deps
 * @returns {{refusal: string|null, ordered: boolean}}
 */
export function childOrderingRefusal(input, deps) {
  let verdict = orderingVerdict(input, deps);
  if (verdict === NOT_ORDERING || verdict === ORDERED) return verdict;
  return { refusal: verdict, ordered: false };
}

/**
 * Whether a card is a strict descendant of an ancestor card along the parentCardId chain alone. metadata.rootCardId is
 * not parentage, so cardsBelow (which follows it) is not used here.
 *
 * @param {object|undefined} card
 * @param {string} ancestorId
 * @param {(id: string) => object|undefined} getCard
 * @returns {boolean}
 */
function isStrictChild(card, ancestorId, getCard) {
  let seen = new Set([card?.id]);
  let parentId = card?.parentCardId ?? null;
  while (parentId) {
    if (parentId === ancestorId) return true;
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    parentId = getCard(parentId)?.parentCardId ?? null;
  }
  return false;
}

function isLiveOrchestrateRun(run) {
  return RUNNING_RUN_STATUSES.has(run.status) && isOrchestratorRun(run);
}
