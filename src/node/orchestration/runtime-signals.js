// What the runtime tells about a restart or an update: one notice in the journal before it, and one result in MAIN's
// durable inbox after it. The journal and the inbox can be written separately because both writes use one retained id.
import { MAIN_RIGHTS_STATE_PATH } from '../main-rights/right-record.js';
import { MAIN_SCOPE } from './checkpoint-fold.js';
import { appendJournalEvent, eventRecords, journalEvent, journalEventId } from './orchestration-journal.js';
import { createOrchestratorInboxes } from './orchestrator-inbox.js';

const SOURCE = 'runtime-continuity';
const SIGNAL_ID = /^[A-Za-z0-9._-]{1,128}$/;

export const RUNTIME_CHANNEL = Object.freeze({
  HANDOVER: 'desktop_handover',
  RESTART: 'managed_restart',
  SUPERVISOR: 'supervisor_failure',
});

const CHANNELS = new Set(Object.values(RUNTIME_CHANNEL));
const RESULT_PREFIX = Object.freeze({
  [RUNTIME_CHANNEL.HANDOVER]: 'handover',
  [RUNTIME_CHANNEL.RESTART]: 'restart',
});
const NOTICE_PREFIX = 'runtime-notice';
const STALL_PREFIX = 'runtime-stall';
const STALLED = 'stalled';

/**
 * @param {{type?: string, payload?: any}} event an inbox event
 * @returns {boolean} whether the runtime sent it to MAIN
 */
export function isRuntimeSignal(event) {
  return event.type === 'notification' && CHANNELS.has(event.payload?.channel);
}

/**
 * The result of a restart or an update from the journal, in the form of its inbox payload.
 * @param {object} stateGraph
 * @param {string} changeId
 * @returns {{channel: string, handoverId: string, outcome: string, journalId: string, at: number}|null} null before its end
 */
export function runtimeResultOf(stateGraph, changeId) {
  return signalOf(stateGraph, changeId, Object.values(RESULT_PREFIX));
}

/**
 * The notice that a restart or an update gave no result in its time, in the form of its inbox payload.
 * @param {object} stateGraph
 * @param {string} changeId
 * @returns {{channel: string, handoverId: string, outcome: string, journalId: string, at: number}|null}
 */
export function runtimeStallOf(stateGraph, changeId) {
  return signalOf(stateGraph, changeId, [STALL_PREFIX]);
}

function signalOf(stateGraph, changeId, prefixes) {
  let event = prefixes.map(prefix => journalEvent(stateGraph, journalEventId(prefix, changeId)))
    .find(found => found !== null);
  return event ? {
    ...eventRecords(event, 'notification')[0],
    journalId: event.id,
    at: event.createdAt,
  } : null;
}

/** What MAIN was told when it applied the change. The turn that reads the result can be a new session. */
function appliedFacts(stateGraph, change) {
  let changeId = change.id;
  let event = journalEvent(stateGraph, journalEventId(NOTICE_PREFIX, changeId));
  if (!event) return {};
  let { right, commit, runs } = eventRecords(event, 'notification')[0];
  let taskId = change.authorization?.taskId;
  let applied = stateGraph.get(`${MAIN_RIGHTS_STATE_PATH}/${changeId}`);
  let interrupted = change.interruptedDrainId && taskId && applied?.taskId === taskId
    && applied.action === 'apply' && applied.right === right && applied.failed && !applied.pending;
  return {
    ...(interrupted ? { interruptedDrainId: change.interruptedDrainId } : {}),
    applied: {
      right,
      commit,
      runs,
      cardId: event.cardId,
    },
  };
}

/**
 * The card whose turn applied the right. The target card of the right can be another one.
 * @param {object} stateGraph
 * @param {string} changeId
 * @returns {object|null}
 */
function askingCard(stateGraph, changeId) {
  let taskId = stateGraph.get(`${MAIN_RIGHTS_STATE_PATH}/${changeId}`)?.taskId;
  if (!taskId) return null;
  let run = Object.values(stateGraph.get('workflowRuns') ?? {}).find(item => item.taskIds?.includes(taskId));
  return run ? stateGraph.get(`workflowCards/${run.cardId}`) ?? null : null;
}

/**
 * Write the result to the journal, on the card that asked, and to MAIN's inbox. A card that waits for something else
 * gets no turn for it, so its history and its next turn have to show the result.
 * @param {object} stateGraph
 * @param {{channel: string, prefix: string, changeId: string, outcome: string, reason: string, facts?: Record<string, unknown>}} signal
 * @returns {boolean} whether the inbox accepted a new signal
 */
function signalMain(stateGraph, { channel, prefix, changeId, outcome, reason, facts = {} }) {
  let id = journalEventId(prefix, changeId);
  let identity = {
    channel,
    handoverId: changeId,
    outcome,
  };
  let card = askingCard(stateGraph, changeId);
  let { event } = appendJournalEvent(stateGraph, {
    id,
    eventType: 'notification',
    boardId: card?.boardId ?? null,
    cardId: card?.id ?? null,
    reason,
    records: [{
      type: 'notification',
      ...identity,
      ...facts,
    }],
    at: Date.now(),
    actor: SOURCE,
  }, SOURCE, { durable: true });
  let notification = event.sideEffects?.find(effect => effect.type === 'notification' && effect.channel === channel);
  if (notification?.handoverId !== changeId || notification.outcome !== outcome) {
    throw new Error('The runtime notification conflicts with its journal record.');
  }
  let inboxes = createOrchestratorInboxes({ stateGraph, source: SOURCE });
  return inboxes.enqueue(MAIN_SCOPE, {
    id,
    type: 'notification',
    payload: {
      ...identity,
      ...facts,
      journalId: id,
    },
  }, { durable: true, retainId: true }).queued;
}

function ended(record, phases) {
  return typeof record?.id === 'string' && SIGNAL_ID.test(record.id) && phases.includes(record.phase);
}

/**
 * Publish a verified desktop handover.
 * @param {object} stateGraph
 * @param {{id: string, phase: string, reason?: string|null, interruptedDrainId?: string, authorization?: object|null}} handover
 * @returns {boolean} whether the inbox accepted a new signal
 */
export function signalDesktopHandover(stateGraph, handover) {
  if (!ended(handover, ['committed', 'rolled_back', 'cancelled'])) return false;
  return signalMain(stateGraph, {
    channel: RUNTIME_CHANNEL.HANDOVER,
    prefix: RESULT_PREFIX[RUNTIME_CHANNEL.HANDOVER],
    changeId: handover.id,
    outcome: handover.phase,
    reason: 'The desktop handover has ended. MAIN should review interrupted work.',
    facts: {
      ...appliedFacts(stateGraph, handover),
      ...(handover.phase !== 'committed' && handover.reason ? { detail: handover.reason } : {}),
    },
  });
}

/**
 * Publish the result of a managed restart.
 * @param {object} stateGraph
 * @param {import('../runtime-continuity/managed-restart.js').RestartRecord} restart
 * @returns {boolean} whether the inbox accepted a new signal
 */
export function signalManagedRestart(stateGraph, restart) {
  if (!ended(restart, ['done', 'cancelled', 'failed'])) return false;
  return signalMain(stateGraph, {
    channel: RUNTIME_CHANNEL.RESTART,
    prefix: RESULT_PREFIX[RUNTIME_CHANNEL.RESTART],
    changeId: restart.id,
    outcome: restart.phase,
    reason: `The managed restart has ended: ${restart.phase}.`,
    facts: {
      cardId: restart.authorization?.cardId ?? null,
      durationMs: restart.updatedAt - restart.requestedAt,
      suspended: restart.drain?.suspended ?? 0,
      detail: restart.reason,
      ...appliedFacts(stateGraph, restart),
    },
  });
}

/**
 * Tell MAIN once that a restart or an update it started gave no result in its time. The change stays open: its result,
 * when it comes, is a signal of its own.
 * @param {object} stateGraph
 * @param {{id: string, right: string, phase: string, since: number, dueAt: number, detail: string}} change
 * @returns {boolean} whether the inbox accepted a new signal
 */
export function signalStalledChange(stateGraph, { id, right, phase, since, dueAt, detail }) {
  return signalMain(stateGraph, {
    channel: right === 'restart' ? RUNTIME_CHANNEL.RESTART : RUNTIME_CHANNEL.HANDOVER,
    prefix: STALL_PREFIX,
    changeId: id,
    outcome: STALLED,
    reason: `The Portal ${right} gave no result in its time. MAIN should diagnose it.`,
    facts: {
      right,
      phase,
      since,
      dueAt,
      detail,
    },
  });
}

/**
 * Publish that the desktop app had given up on the backend.
 * @param {object} stateGraph
 * @param {{id: string, at: number}} failure
 * @returns {boolean} whether the inbox accepted a new signal
 */
export function signalSupervisorFailure(stateGraph, { id, at }) {
  if (typeof id !== 'string' || !SIGNAL_ID.test(id)) return false;
  return signalMain(stateGraph, {
    channel: RUNTIME_CHANNEL.SUPERVISOR,
    prefix: 'supervisor',
    changeId: id,
    outcome: 'failed',
    reason: 'The desktop app had stopped starting the backend. It runs again.',
    facts: { at },
  });
}

/**
 * Tell in the journal of the card that a restart or an update begins.
 * @param {object} stateGraph
 * @param {{id: string, right: string, authorization: {cardId: string|null, commit: string|null}, runs: number|string, deadlineMs: number}} change
 * @returns {void}
 */
export function noticeRuntimeChange(stateGraph, { id, right, authorization, runs, deadlineMs }) {
  let at = Date.now();
  let card = authorization.cardId ? stateGraph.get(`workflowCards/${authorization.cardId}`) : null;
  appendJournalEvent(stateGraph, {
    id: journalEventId(NOTICE_PREFIX, id),
    eventType: 'notification',
    boardId: card?.boardId ?? null,
    cardId: authorization.cardId,
    reason: `MAIN starts a Portal ${right}. Running tasks (${runs}) stop at their next checkpoint and resume afterwards.`,
    records: [{
      type: 'notification',
      channel: 'runtime_notice',
      changeId: id,
      right,
      commit: authorization.commit,
      runs,
      deadlineAt: at + deadlineMs,
    }],
    at,
  }, SOURCE, { durable: true });
}

function timeText(at) {
  let date = new Date(at);
  return Number.isFinite(at) && !Number.isNaN(date.getTime()) ? ` at ${date.toISOString()}` : '';
}

function appliedText(applied) {
  if (!applied) return '';
  let { right, cardId, commit, runs } = applied;
  return ` You applied the right ${right} once (target card ${cardId ?? 'none'}, commit ${commit ?? 'unknown'}). The answer was `
    + `pending, with ${runs} running tasks to interrupt, your own included.`;
}

/**
 * The line MAIN's turn shows for a runtime signal.
 * @param {any} signal the payload of the inbox event
 * @returns {string}
 */
export function runtimeSignalText({ channel, handoverId, outcome, journalId, ...facts }) {
  if (outcome === STALLED) {
    return `Portal ${facts.right} ${handoverId} gave no result in its time: phase ${facts.phase}${timeText(facts.since)}, `
      + `due${timeText(facts.dueAt)}. ${facts.detail} (journal:${journalId}). Nothing was repeated. Diagnose it from this `
      + 'evidence and decide: wait for its result, name a next step, or ask the owner. A later result comes as its own notification.';
  }
  if (channel === RUNTIME_CHANNEL.RESTART) {
    return `Managed restart ${handoverId}: ${outcome} after ${Math.round(facts.durationMs / 1000)} s, `
      + `${facts.suspended} running tasks were suspended${facts.detail ? `. ${facts.detail}` : ''} (journal:${journalId}). `
      + `This is its one result.${appliedText(facts.applied)} Suspended work resumes by itself; do not repeat the restart without a new reason.`;
  }
  if (channel === RUNTIME_CHANNEL.SUPERVISOR) {
    return `The desktop app had stopped starting the backend${timeText(facts.at)} (journal:${journalId}). `
      + 'The backend runs again. Check interrupted work with its project owners and tell the owner.';
  }
  return `Desktop handover ${handoverId}: ${outcome}${facts.detail ? `. ${facts.detail}` : ''} `
    + `(journal:${journalId}).${appliedText(facts.applied)} Use this single durable notification to reassess interrupted work `
    + 'with its project owners. Decide what still needs resuming from current results. Never replay completed operations.';
}
