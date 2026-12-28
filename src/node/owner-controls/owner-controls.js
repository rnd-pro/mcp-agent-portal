// Owner controls of a card, shared by both board views: list what the owner may do with the reason an
// action is unavailable, preview its effect, and apply it once. Every command goes through the same
// server-side permission gate, card revision check and journal deduplication as a tracker event, and is
// logged with its actor, time, reason, before and after values and outcome. The actions themselves
// reuse the board's control, revision, update and queue paths (owner-control-actions.js).
import { appendJournalEvent, journalEventId } from '../orchestration/orchestration-journal.js';
import { OWNER_ACTIONS, createOwnerActions } from './owner-control-actions.js';
import { RUNTIME_ACTIONS } from './runtime-activation-action.js';

export { OWNER_ACTIONS };

// Commands being applied in this process: a second identical click waits for nothing and is refused.
const inFlight = new Set();

/**
 * @typedef {object} OwnerControlDeps board internals the controls use
 * @property {(type: string, context: object, extra?: object) => {ok: boolean, failures?: object[]}} authorize
 * @property {(context: object) => {label: string, kind: string}} principalOf
 * @property {(cardId: string) => object[]} runsOf
 * @property {() => object[]} cards
 * @property {(board: object, columnId: string|null) => boolean} isTerminal
 * @property {(board: object, card: object) => string|null} columnAction
 * @property {(board: object, card: object) => string[]} stageAgents
 * @property {(board: object) => string[]} auditAgents
 * @property {(card: object) => number} effectivePriority
 * @property {(cardId: string, patch: object, context: object) => object} writeCard
 * @property {(card: object, choice: {provider?: string|null, model?: string|null}) => object} routeCheck
 * @property {(card: object) => Promise<string|null>} artifactRevision
 * @property {(input: object) => Promise<{taskId: string|null, chatId: string|null, routing: object|null, error: string|null}>} delegateReview
 * @property {(taskIds: string[], runtimeTasks: Map<string, object>) => string|null} finalAnswerText
 * @property {() => Map<string, object>} runtimeTasks
 * @property {() => object|null} [runtimeActivation] the runtime activation (default: this backend's)
 */

/**
 * @param {object} options
 * @param {object} options.service the workflow board service
 * @param {object} options.stateGraph
 * @param {() => number} options.now
 * @param {OwnerControlDeps} options.deps
 */
export function createOwnerControls({ service, stateGraph, now, deps }) {
  let actions = createOwnerActions({ service, stateGraph, now, deps });

  function cardState(cardId) {
    let card = service.getCard(cardId);
    let board = service.ensureBoard(card.boardId);
    let cards = deps.cards().filter(item => item.boardId === board.id);
    let runs = deps.runsOf(card.id);
    let descendants = [];
    let frontier = [card.id];
    while (frontier.length) {
      let parentId = frontier.shift();
      for (let child of cards.filter(item => item.parentCardId === parentId)) {
        if (descendants.some(item => item.id === child.id)) continue;
        descendants.push(child);
        frontier.push(child.id);
      }
    }
    return {
      card,
      board,
      cards,
      runs,
      running: runs.some(run => ['requested', 'running', 'recovering'].includes(run.status)),
      terminal: deps.isTerminal(board, card.columnId),
      descendants,
    };
  }

  function permitted(action, context, cardId) {
    let verdict = deps.authorize(actions.intentOf(action), context, { cardId });
    return verdict.ok ? null : {
      reason: 'not_permitted',
      detail: verdict.failures?.[0]?.reason ?? null,
    };
  }

  function unavailable(state, action, params, context) {
    if (!OWNER_ACTIONS.includes(action) && !RUNTIME_ACTIONS.includes(action)) {
      return {
        reason: 'unknown_action',
        detail: null,
      };
    }
    let denied = permitted(action, context, state.card.id);
    if (denied) return denied;
    if (state.card.metadata?.handoff?.phase === 'stopping' && action !== 'cancel_descendants') {
      return {
        reason: 'handoff_pending',
        detail: state.card.metadata.handoff.to,
      };
    }
    return actions.unavailable(action, state, params, context);
  }

  /**
   * Every owner action of a card with its availability.
   * @param {{cardId: string}} args
   * @param {object} [context]
   * @returns {{ok: true, cardId: string, version: number, actions: Array<{action: string, available: boolean, reason: string|null, detail: string|null}>, handoff: object|null, audit: object|null}}
   */
  function list(args, context = {}) {
    let state = cardState(args.cardId);
    return {
      ok: true,
      cardId: state.card.id,
      version: state.card.version,
      actions: OWNER_ACTIONS.map(action => {
        let blocked = unavailable(state, action, {}, context);
        return {
          action,
          available: !blocked,
          reason: blocked?.reason ?? null,
          detail: blocked?.detail ?? null,
          ...actions.options(action, state),
        };
      }),
      handoff: state.card.metadata?.handoff ?? null,
      audit: state.card.metadata?.independentAudit ?? null,
    };
  }

  /**
   * What an action would change, without changing anything.
   * @param {{cardId: string, action: string, params?: object}} args
   * @param {object} [context]
   * @returns {Promise<object>}
   */
  async function preview(args, context = {}) {
    let state = cardState(args.cardId);
    let params = args.params ?? {};
    let blocked = unavailable(state, args.action, params, context);
    let base = {
      ok: true,
      cardId: state.card.id,
      action: args.action,
      version: state.card.version,
      available: !blocked,
      reason: blocked?.reason ?? null,
      detail: blocked?.detail ?? null,
    };
    if (blocked?.reason === 'unknown_action' || blocked?.reason === 'not_permitted') return base;
    return {
      ...base,
      ...(await actions.preview(args.action, state, params)),
      dependencies: actions.dependencies(state),
    };
  }

  function currentSummary(cardId) {
    let card = service.getCard(cardId);
    return {
      version: card.version,
      columnId: card.columnId,
      priority: card.priority ?? 'normal',
      provider: card.provider ?? null,
      model: card.model ?? null,
      assignedAgent: card.assignedAgent ?? null,
      blockers: card.blockers ?? [],
      handoff: card.metadata?.handoff ?? null,
      audit: card.metadata?.independentAudit ?? null,
    };
  }

  function record(eventId, state, args, actor, outcome) {
    return appendJournalEvent(stateGraph, {
      id: eventId,
      eventType: 'owner_command',
      boardId: state.board.id,
      cardId: state.card.id,
      reason: args.reason || `Owner command ${args.action}.`,
      actor,
      at: now(),
      records: [
        {
          type: 'owner_command',
          action: args.action,
          commandId: args.commandId,
          actor,
          reason: args.reason ?? null,
          params: args.params ?? {},
          ...outcome,
        },
      ],
    }, 'owner-controls').event;
  }

  /**
   * Apply an owner command once. A repeated command id returns the first outcome; a command made for an
   * older card version, or while a handoff is pending, is refused with the current state.
   * @param {{cardId: string, action: string, commandId: string, expectedVersion: number, params?: object, reason?: string}} args
   * @param {object} [context]
   * @returns {Promise<object>}
   */
  async function apply(args, context = {}) {
    let commandId = String(args.commandId ?? '').trim();
    if (!commandId) throw new Error('An owner command needs a commandId.');
    let eventId = journalEventId('owner', `${args.cardId}:${commandId}`);
    let done = stateGraph.get(`workflowTransitions/${eventId}`);
    if (done || inFlight.has(eventId)) {
      return {
        ok: false,
        status: 'duplicate',
        event: done ?? null,
        current: currentSummary(args.cardId),
      };
    }
    let state = cardState(args.cardId);
    let params = args.params ?? {};
    if (!Number.isInteger(args.expectedVersion) || args.expectedVersion !== state.card.version) {
      return {
        ok: false,
        status: 'stale',
        reason: 'stale',
        current: currentSummary(state.card.id),
      };
    }
    let blocked = unavailable(state, args.action, params, context);
    if (blocked) {
      return {
        ok: false,
        status: blocked.reason === 'handoff_pending' ? 'conflict' : 'unavailable',
        ...blocked,
        current: currentSummary(state.card.id),
      };
    }
    let refused = deps.refuseStops?.(actions.stoppedCards(args.action, state, params), context, `card:${state.card.id}`);
    if (refused) {
      return {
        ok: false,
        status: 'unavailable',
        reason: 'not_permitted',
        detail: refused.reason,
        current: currentSummary(state.card.id),
      };
    }
    inFlight.add(eventId);
    try {
      let actor = deps.principalOf(context).label;
      let before = currentSummary(state.card.id);
      let applied = await actions.apply(args.action, state, params, {
        ...context,
        commandReason: args.reason ?? null,
        commandId,
        actor,
      });
      let after = currentSummary(state.card.id);
      let event = record(eventId, state, args, actor, {
        outcome: applied.outcome,
        affected: applied.affected ?? [state.card.id],
        before,
        after,
      });
      return {
        ok: applied.ok !== false,
        status: applied.outcome,
        event,
        current: after,
        ...(applied.detail ? { detail: applied.detail } : {}),
      };
    } finally {
      inFlight.delete(eventId);
    }
  }

  /**
   * Advance the controls that wait for the runtime: a handoff waiting for the previous worker to stop and
   * an audit waiting for its reviewer or for a new audit request. Deterministic, no model call.
   * @param {{boardId?: string}} [args]
   * @param {object} [context]
   * @returns {Promise<{handoffs: string[], audits: string[]}>}
   */
  async function reconcile(args = {}, context = {}) {
    let runtimeTasks = deps.runtimeTasks();
    let handoffs = [];
    let audits = [];
    for (let card of deps.cards()) {
      if (args.boardId && card.boardId !== args.boardId) continue;
      if (card.metadata?.handoff?.phase === 'stopping') {
        let result = await actions.continueHandoff(cardState(card.id), runtimeTasks, context);
        if (result) handoffs.push(card.id);
      }
      if (card.metadata?.independentAudit && card.metadata.independentAudit.status !== 'failed') {
        let result = await actions.continueAudit(cardState(card.id), runtimeTasks, context);
        if (result) audits.push(card.id);
      }
    }
    return {
      handoffs,
      audits,
    };
  }

  return {
    list,
    preview,
    apply,
    reconcile,
  };
}
