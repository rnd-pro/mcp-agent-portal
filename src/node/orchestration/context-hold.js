// The stop of a card whose orchestrator turn could not fit the context window of its model. It is a fact about
// the content and the window, so the board ends it by itself once another window (a changed model, setting or
// reported size) can hold the turn. Every other stop, and the counters of the card, stay as they are.
import { coalesceReturnEvents, normalizeWorkflowReturnEvent } from '../../iso/workflow-board.js';
import { withOrchestratorTurn } from '../workflow-orchestrator-return.js';

const CAUSE = 'orchestrator_route_refused';
const MAIN_UNDECIDED = ' MAIN could not decide on it: ';
// Earlier versions kept the reason only in the text, and refused a turn at the saved budget.
const STORED_TEXT = /^Agent Pool refused the orchestrate route of \S+ \(context context_budget_exceeded\): The mandatory context of this (?:MAIN|project orchestrator) turn \(about (\d+) tokens: /;

function storedText(text) {
  let match = STORED_TEXT.exec(text ?? '');
  return match ? { mandatoryTokens: Number(match[1]) } : null;
}

/**
 * @typedef {object} ContextStop
 * @property {number} mandatoryTokens what the refused turn could not do without
 * @property {number|null} [limitTokens] what the window held then; absent on a stop of an earlier version
 * @property {boolean} main the refused turn was MAIN's decision on another stop of a project card
 */

/**
 * @param {object} card
 * @returns {ContextStop|null} null when the card has no stop or stopped for another cause
 */
export function contextStopOf({ metadata }) {
  let { orchestratorBlock: block, mainStop } = metadata ?? {};
  if (block?.cause !== CAUSE) return null;
  let prefix = mainStop ? `${mainStop.reason}${MAIN_UNDECIDED}` : null;
  let ordered = Boolean(prefix && block.detail?.startsWith(prefix));
  let refused = block.context ?? storedText(ordered ? block.detail.slice(prefix.length) : block.detail);
  if (!refused) return null;
  // MAIN was asked about the same kind of stop: the project's own turn is the one to try again.
  let own = ordered ? mainStop.context ?? storedText(mainStop.reason) : null;
  return {
    ...own ?? refused,
    main: ordered && !own,
  };
}

/**
 * Whether the refused turn can start now. The limit must differ from the one it was refused at, so a card that
 * still cannot fit is not released and refused again.
 * @param {ContextStop} stop
 * @param {number|null} limitTokens what the window of the next turn holds; null when it is unknown
 * @returns {boolean}
 */
export function fitsNow({ mandatoryTokens, limitTokens: refusedAt }, limitTokens) {
  return limitTokens !== refusedAt && (limitTokens === null || mandatoryTokens <= limitTokens);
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
  metadata.returns = coalesceReturnEvents(
    metadata.returns?.filter(item => item.consumedAt || !item.eventId?.startsWith(`guard-${card.id}-`) || item.payload?.cause !== CAUSE),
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
  return withOrchestratorTurn(metadata, stop.main ? metadata.mainStop.reason : null, at);
}
