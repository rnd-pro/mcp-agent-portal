// The stop of a card whose orchestrator turn could not fit the context window of its model. It is a fact about
// the content and the window, so the board ends it by itself once another window (a changed model, setting or
// reported size) can hold the turn. Every other stop, and the counters of the card, stay as they are.
import { coalesceReturnEvents, normalizeWorkflowReturnEvent } from '../../iso/workflow-board.js';
import { withOrchestratorTurn } from '../workflow-orchestrator-return.js';

const CAUSE = 'orchestrator_route_refused';
const RECOVERY = 'run_recovery';
const MAIN_UNDECIDED = ' MAIN could not decide on it: ';
// Earlier versions kept the reason only in the text, and refused a turn at the saved budget.
const TURN_SIZE = /The mandatory context of this (?:MAIN|project orchestrator) turn \(about (\d+) tokens: /;
const STORED_TEXT = new RegExp(`^Agent Pool refused the orchestrate route of \\S+ \\(context context_budget_exceeded\\): ${TURN_SIZE.source}`);
const STORED_RECOVERY = new RegExp(`^(?:Recovery of \\S+|MAIN) failed on \\S+: (?:${TURN_SIZE.source}[^)]*\\) exceeds the context budget of |Retrying the original session exceeds the context budget\\.)`);

function storedStop(pattern, text) {
  let match = pattern.exec(text ?? '');
  // A pinned conversation had no measured size. The provider compacts it now, so nothing refuses it for its size.
  return match ? { mandatoryTokens: Number(match[1] ?? 0) } : null;
}

/**
 * @typedef {object} ContextStop
 * @property {number} mandatoryTokens what the refused turn could not do without
 * @property {number} [limitTokens] what the window held then; absent on a stop of an earlier version
 * @property {boolean} [main] the refused turn was MAIN's decision on another stop of a project card
 * @property {object} [recovery] the recovery whose turn was refused
 * @property {string} [facts] what the deciding turn reads about a failed run that no recovery can continue
 */

/**
 * @param {object} card
 * @returns {ContextStop|null} null when the card has no stop or stopped for another cause
 */
export function contextStopOf({ metadata }) {
  let { orchestratorBlock: block, mainStop } = metadata ?? {};
  // MAIN read the stop and left it as it is.
  if (block?.cause === 'undecided' && block.actor === 'MAIN' && mainStop) return ownStop(mainStop);
  if (block?.cause === RECOVERY) {
    return block.context ? {
      ...block.context,
      recovery: block.recovery,
    } : storedStop(STORED_RECOVERY, block.detail);
  }
  if (block?.cause !== CAUSE) return null;
  let prefix = mainStop ? `${mainStop.reason}${MAIN_UNDECIDED}` : null;
  let ordered = Boolean(prefix && block.detail?.startsWith(prefix));
  let refused = block.context ?? storedStop(STORED_TEXT, ordered ? block.detail.slice(prefix.length) : block.detail);
  if (!refused) return null;
  // MAIN was asked about the same kind of stop: the project's own turn is the one to try again.
  let own = ordered ? ownStop(mainStop) : null;
  return own ?? {
    ...refused,
    main: ordered,
  };
}

function ownStop({ context, reason }) {
  return context ?? storedStop(STORED_TEXT, reason);
}

/**
 * Whether the refused turn can start now. An unknown window is left to the provider.
 * @param {ContextStop} stop
 * @param {number|null|undefined} limitTokens what the window of the next turn holds; null when it is unknown, undefined
 *   when no route can run the turn
 * @returns {boolean}
 */
export function fitsNow({ mandatoryTokens }, limitTokens) {
  return limitTokens === null || mandatoryTokens <= limitTokens;
}

/**
 * The card's metadata without the stop, with the refused turn due again.
 * @param {object} card
 * @param {ContextStop} stop
 * @param {number} at
 * @returns {object}
 */
export function withoutContextStop(card, stop, at) {
  let { orchestratorBlock, routeRefusal, ...metadata } = card.metadata;
  metadata.returns = metadata.returns?.filter(item => item.consumedAt || !item.eventId?.startsWith(`guard-${card.id}-`)
    || item.payload?.cause !== orchestratorBlock.cause);
  // The board starts an open recovery by itself. A return would count as news and replace it.
  if (stop.recovery) {
    return withOrchestratorTurn({
      ...metadata,
      runRecovery: stop.recovery,
    }, null, at);
  }
  metadata.returns = coalesceReturnEvents(
    metadata.returns,
    normalizeWorkflowReturnEvent({
      kind: 'discovered',
      detail: 'The turn that did not fit the context window can start now.',
    }, {
      now: at,
      correlationId: card.id,
      raisedBy: 'board',
      eventId: `context-fits-${card.id}-${at}`,
    }),
  );
  if (stop.main) metadata.mainStop = { ...metadata.mainStop, due: true };
  return withOrchestratorTurn(metadata, stop.main ? metadata.mainStop.reason : stop.facts ?? null, at);
}
