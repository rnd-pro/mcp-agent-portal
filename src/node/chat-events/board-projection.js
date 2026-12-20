// Board facts in the chats they concern (S2-4). The board journal (`workflowTransitions`) stays the source of
// truth; this projection copies a short list of its event types into the card's chat as compact chat events
// keyed by the journal id: stage transitions, owner commands (an independent audit with its chat link),
// escalations and decisions, task input revisions and intake. It also records a card's waits (start and end,
// from the board's derived waiting state), a run's owner pause (requested and reached), and a checkpoint
// fold in the orchestrator chat of its scope. It listens to StateGraph commits, so no board write path
// changes, and every write is idempotent by key: a repeated or replayed commit changes nothing.
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';

const JOURNAL_PREFIX = 'workflowTransitions/';
const CARD_PREFIX = 'workflowCards/';
const RUN_PREFIX = 'workflowRuns/';
const CHECKPOINT_PREFIX = 'orchestrationCheckpoints/';

/**
 * @param {object} event a journal event
 * @param {string} type
 */
function records(event, type) {
  return (Array.isArray(event?.sideEffects) ? event.sideEffects : []).filter(effect => effect?.type === type);
}

/**
 * @param {object} event a journal event
 * @param {object|null} card
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
function auditEvent(event, card) {
  let audit = records(event, 'independent_audit')[0];
  if (!audit) return null;
  let current = card?.metadata?.independentAudit;
  let auditChatId = current?.id === audit.auditId ? current.chatId ?? null : null;
  return {
    kind: 'audit',
    type: 'independent_audit',
    class: 'observed',
    source: 'owner',
    agent: audit.reviewer ?? null,
    summary: `Independent audit ${audit.outcome ?? 'reported'}${audit.reviewer ? `, reviewer ${audit.reviewer}` : ''}`,
    status: audit.outcome ?? null,
    details: {
      reviewer: audit.reviewer ?? null,
      outcome: audit.outcome ?? null,
      artifactRevision: audit.artifactRevision ? String(audit.artifactRevision).slice(0, 12) : null,
      scopeRevision: audit.scopeRevision ? String(audit.scopeRevision).slice(0, 12) : null,
    },
    links: {
      chatId: auditChatId,
    },
  };
}

/**
 * @param {object} event a journal event
 * @returns {import('./chat-event.js').ChatEventInput}
 */
function ownerCommandEvent(event) {
  let command = records(event, 'owner_command')[0] ?? {};
  return {
    kind: 'owner',
    type: 'owner_command',
    class: 'config',
    source: 'owner',
    summary: event.reason ?? `Owner command ${command.action ?? ''}`.trim(),
    status: command.status ?? command.outcome ?? null,
    details: {
      action: command.action ?? null,
      actor: command.actor ?? event.actor ?? null,
      outcome: command.status ?? command.outcome ?? null,
    },
  };
}

const JOURNAL_EVENTS = {
  transition: event => ({
    kind: 'stage',
    type: 'stage_transition',
    class: 'observed',
    source: 'board',
    summary: `${event.fromColumnId ?? '-'} -> ${event.toColumnId ?? '-'}${event.reason ? `: ${event.reason}` : ''}`,
    status: event.status ?? null,
    details: {
      fromColumn: event.fromColumnId ?? null,
      toColumn: event.toColumnId ?? null,
      mode: event.mode ?? null,
      actor: event.actor ?? null,
      reason: event.reason ?? null,
    },
  }),
  owner_command: (event, card) => auditEvent(event, card) ?? ownerCommandEvent(event),
  escalation: event => ({
    kind: 'approval',
    type: 'needs_decision',
    class: 'observed',
    source: 'board',
    summary: event.reason ?? 'A decision is needed',
    status: 'waiting',
    details: {
      reason: event.reason ?? null,
      actor: event.actor ?? null,
    },
  }),
  decision: event => ({
    kind: 'approval',
    type: 'decision_recorded',
    class: 'observed',
    source: 'board',
    summary: event.reason ?? 'Decision recorded',
    status: event.status ?? null,
    details: {
      reason: event.reason ?? null,
      actor: event.actor ?? null,
    },
  }),
  revision: (event) => {
    let revision = records(event, 'input_revision')[0] ?? {};
    return {
      kind: 'intake',
      type: 'input_revision',
      class: 'observed',
      source: 'board',
      summary: event.reason ?? `Task input revision ${revision.revision ?? ''}`.trim(),
      status: revision.outcome ?? null,
      details: {
        revision: revision.revision ?? null,
        previousRevision: revision.previousRevision ?? null,
        changed: Array.isArray(revision.changed) ? revision.changed : [],
        outcome: revision.outcome ?? null,
      },
    };
  },
  intake: event => ({
    kind: 'intake',
    type: 'intake',
    class: 'observed',
    source: 'board',
    summary: event.reason ?? 'Task taken in',
    details: {
      actor: event.actor ?? null,
    },
  }),
};

/**
 * The chat event of a journal event, for the card's chat, or null for the journal types not copied (D2).
 * @param {object} event a journal event
 * @param {object|null} card
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function boardJournalChatEvent(event, card) {
  let build = JOURNAL_EVENTS[event?.eventType];
  let chatEvent = build ? build(event, card) : null;
  if (!chatEvent || !event.id) return null;
  return {
    ...chatEvent,
    key: `board:${event.id}`,
    ts: Number.isFinite(event.createdAt) ? event.createdAt : undefined,
    links: {
      ...chatEvent.links,
      cardId: event.cardId ?? card?.id ?? null,
    },
  };
}

/**
 * A card's wait: started (status waiting) or ended, one event per wait keyed by its reason and start.
 * @param {string} cardId
 * @param {{reason: string, since: number|null, owner?: string|null, wakeOn?: string|null, dueAt?: number|null}} waiting
 * @param {'waiting'|'ended'} status
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function cardWaitEvent(cardId, waiting, status) {
  return {
    key: `wait:${cardId}:${waiting.reason}:${waiting.since ?? 0}`,
    kind: 'wait',
    type: 'card_wait',
    class: 'observed',
    source: 'board',
    summary: `${status === 'ended' ? 'Wait ended' : 'Waiting'}: ${waiting.reason}`,
    status,
    ts: status === 'waiting' && Number.isFinite(waiting.since) ? waiting.since : undefined,
    details: {
      waitReason: waiting.reason,
      waitOwner: waiting.owner ?? null,
      wakeOn: waiting.wakeOn ?? null,
      dueAt: Number.isFinite(waiting.dueAt) ? new Date(waiting.dueAt).toISOString() : null,
    },
    links: {
      cardId,
    },
  };
}

/**
 * A run's owner pause: requested, then reached. One event per pause request.
 * @param {object} run a workflow run
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function runPauseEvent(run) {
  let suspension = run?.suspension;
  if (!suspension?.requestedAt) return null;
  let reached = Boolean(suspension.reachedAt);
  return {
    key: `pause:${run.id}:${suspension.requestedAt}`,
    kind: 'pause',
    type: 'run_pause',
    class: 'observed',
    source: 'owner',
    summary: `${reached ? 'Paused' : 'Pause requested'}${suspension.reason ? `: ${suspension.reason}` : ''}`,
    status: reached ? 'paused' : 'pausing',
    ts: suspension.requestedAt,
    details: {
      reason: suspension.reason ?? null,
      requestedAt: new Date(suspension.requestedAt).toISOString(),
      reachedAt: reached ? new Date(suspension.reachedAt).toISOString() : null,
    },
    links: {
      cardId: run.cardId ?? null,
      runId: run.id,
    },
  };
}

/**
 * A checkpoint fold of an orchestrator scope.
 * @param {object} checkpoint
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function checkpointEvent(checkpoint) {
  let seq = checkpoint?.applied?.seq;
  if (!checkpoint?.scope || !Number.isFinite(seq) || seq < 1) return null;
  return {
    key: `memory:${checkpoint.scope}:${seq}`,
    kind: 'memory',
    type: 'checkpoint_updated',
    class: 'observed',
    source: 'portal',
    summary: `Checkpoint folded to journal event ${seq}`,
    ts: Number.isFinite(checkpoint.applied.at) ? checkpoint.applied.at : undefined,
    details: {
      scope: checkpoint.scope === MAIN_SCOPE ? 'MAIN' : checkpoint.projectId ?? checkpoint.scope,
      journalSeq: seq,
      decisions: Array.isArray(checkpoint.decisions) ? checkpoint.decisions.length : 0,
      blockers: Array.isArray(checkpoint.blockers) ? checkpoint.blockers.length : 0,
    },
  };
}

/**
 * Project board facts into chats on every StateGraph commit.
 * @param {object} stateGraph
 * @param {object} [options]
 * @param {(cardId: string) => object|null|undefined} [options.waitingOf] a card's derived waiting state; undefined
 * when the board service is not ready
 * @returns {() => void} detach
 */
export function attachBoardChatProjection(stateGraph, { waitingOf = () => undefined } = {}) {
  /** @type {Map<string, string|null>} the open wait event key of a card */
  let openWaits = new Map();

  let append = (chatId, event, upsert = false) => {
    if (chatId && event) stateGraph.appendChatEvent(chatId, event, { upsert });
  };

  function openWaitKey(cardId, chatId) {
    if (openWaits.has(cardId)) return openWaits.get(cardId);
    let messages = stateGraph.getChat(chatId)?.messages ?? [];
    let open = messages.findLast(message => message?.role === 'event'
      && message.key?.startsWith(`wait:${cardId}:`)
      && message.status === 'waiting');
    let key = open?.key ?? null;
    openWaits.set(cardId, key);
    return key;
  }

  function projectWait(card) {
    let chatId = card?.entityRefs?.chatId;
    if (!chatId) return;
    let waiting = waitingOf(card.id);
    if (waiting === undefined) return;
    let next = waiting?.reason ? cardWaitEvent(card.id, waiting, 'waiting') : null;
    let openKey = openWaitKey(card.id, chatId);
    if (openKey === (next?.key ?? null)) return;
    if (openKey) {
      let stored = stateGraph.getChat(chatId)?.messages?.find(message => message?.key === openKey);
      if (stored) {
        append(chatId, {
          ...cardWaitEvent(card.id, {
            reason: stored.details?.waitReason ?? 'wait',
            since: Number(openKey.split(':').at(-1)) || 0,
          }, 'ended'),
          key: openKey,
        }, true);
      }
    }
    if (next) append(chatId, next);
    openWaits.set(card.id, next?.key ?? null);
  }

  function onCommit({ ops } = {}) {
    for (let op of ops ?? []) {
      if (op?.op !== 'set' || typeof op.path !== 'string') continue;
      try {
        if (op.path.startsWith(JOURNAL_PREFIX)) {
          let card = op.value?.cardId ? stateGraph.get(`${CARD_PREFIX}${op.value.cardId}`) : null;
          append(card?.entityRefs?.chatId ?? op.value?.entityRefs?.chatId, boardJournalChatEvent(op.value, card), true);
        } else if (op.path.startsWith(CARD_PREFIX) && !op.path.slice(CARD_PREFIX.length).includes('/')) {
          projectWait(op.value);
        } else if (op.path.startsWith(RUN_PREFIX)) {
          append(op.value?.chatId, runPauseEvent(op.value), true);
        } else if (op.path.startsWith(CHECKPOINT_PREFIX)) {
          let scope = op.value?.scope;
          let chatId = scope === MAIN_SCOPE
            ? stateGraph.get('orchestrationMain')?.chatId
            : stateGraph.get(`projectOrchestrators/${scope}`)?.chatId;
          append(chatId, checkpointEvent(op.value));
        }
      } catch (err) {
        console.warn('[chat-events] board projection skipped an update:', err.message);
      }
    }
  }

  stateGraph.on('commit', onCommit);
  return () => stateGraph.off?.('commit', onCommit);
}
