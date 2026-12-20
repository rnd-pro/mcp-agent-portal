// The durable inbox of a project orchestrator chat. An event makes work available: it is queued here once
// (deduplicated by its id) and the orchestrator consumes it in its single active turn. Entering the waiting
// state commits the processed cursor, the checkpoint and the waiting record in one state commit and refuses
// when an event arrived meanwhile, so a result racing with the end of a turn is consumed, never lost.
// Nothing here runs a model: queueing, deduplication and the wait transition are programmatic.

const INBOX_PATH = 'orchestratorInboxes';

/**
 * @typedef {object} InboxEvent
 * @property {string} id stable event id; a repeated delivery has the same id
 * @property {string} type result, requirement, owner-reply, failure, intake, ...
 * @property {string|null} [taskId]
 * @property {object} [payload]
 * @property {number} at
 */

/**
 * @typedef {object} InboxRecord
 * @property {string} key project orchestrator key
 * @property {InboxEvent[]} events queued, in arrival order, not yet consumed
 * @property {string[]} seen ids of the events already queued or consumed (bounded)
 * @property {string|null} cursor id of the last consumed event
 * @property {{since: number, reason: string, waitingFor: string[]}|null} waiting
 * @property {object|null} checkpoint
 * @property {string|null} [runId]
 * @property {string[]} turnIds events present when the running turn started
 * @property {number} wakes single scheduled wakes requested while a turn ends
 * @property {string[]} [retainedIds] ids that must remain deduplicated after the recent history expires
 */

const SEEN_LIMIT = 500;

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {() => number} [options.now]
 * @param {string} [options.source]
 */
export function createOrchestratorInboxes({ stateGraph, now = () => Date.now(), source = 'orchestration' }) {
  function read(key) {
    return /** @type {InboxRecord} */ (stateGraph.get(`${INBOX_PATH}/${key}`) ?? {
      key,
      events: [],
      seen: [],
      cursor: null,
      waiting: null,
      checkpoint: null,
      turnIds: [],
      wakes: 0,
    });
  }

  function write(record, durable = false) {
    stateGraph.commit([{ op: 'set', path: `${INBOX_PATH}/${record.key}`, value: record }], source, { durable });
    return record;
  }

  /**
   * Queue an event for the orchestrator. A duplicate delivery is ignored. A waiting orchestrator is woken
   * by exactly one request however many events arrive before its turn starts.
   * @param {string} key
   * @param {Omit<InboxEvent, 'at'> & {at?: number}} event
   * @param {{durable?: boolean, retainId?: boolean}} [options]
   * @returns {{queued: boolean, wake: boolean}} wake: the caller starts the orchestrator's turn
   */
  function enqueue(key, event, { durable = false, retainId = false } = {}) {
    let record = read(key);
    // Admission retries create new run ids for the same pending board signal.
    if (event.type === 'card-ready' && event.taskId && record.events.some(item =>
      item.type === event.type && item.taskId === event.taskId && item.payload?.stage === event.payload?.stage
      && !record.turnIds.includes(item.id))) return { queued: false, wake: false };
    if (record.seen.includes(event.id) || record.retainedIds?.includes(event.id)) {
      return { queued: false, wake: false };
    }
    let wake = Boolean(record.waiting) && record.wakes === 0;
    write({
      ...record,
      events: [...record.events, { at: now(), ...event }],
      seen: [...record.seen, event.id].slice(-SEEN_LIMIT),
      ...(retainId ? { retainedIds: [...(record.retainedIds ?? []), event.id] } : {}),
      waiting: null,
      wakes: wake ? record.wakes + 1 : record.wakes,
    }, durable);
    return { queued: true, wake };
  }

  /**
   * Take the queued events for the next (or the current) turn. The cursor moves when the turn settles
   * through `enterWaiting` or `settle`, not here, so a crashed turn sees them again.
   * @param {string} key
   * @returns {InboxEvent[]}
   */
  function pending(key) {
    return read(key).events;
  }

  /**
   * A turn starts: the waiting state ends and the wake request is spent.
   * @param {string} key
   * @param {string|null} [runId]
   * @param {string|null} [cardId] Only acknowledge readiness for the admitted card.
   */
  function startTurn(key, runId = null, cardId = null) {
    let record = read(key);
    let events = record.events.filter(event => !cardId || event.type !== 'card-ready' || event.taskId === cardId);
    write({ ...record, runId, waiting: null, wakes: 0, turnIds: events.map(event => event.id) });
    return events;
  }

  /**
   * Settle a turn that continues (no waiting): events consumed by the turn leave the queue.
   * @param {string} key
   * @param {string[]} consumedIds
   */
  function settle(key, consumedIds) {
    let record = read(key);
    let consumed = new Set(consumedIds);
    let last = [...record.events].reverse().find(event => consumed.has(event.id));
    write({
      ...record,
      events: record.events.filter(event => !consumed.has(event.id)),
      cursor: last?.id ?? record.cursor,
    });
  }

  /**
   * End the turn by waiting. One commit holds the consumed cursor, the checkpoint and the waiting record.
   * When an event is queued that this turn did not consume, nothing changes and the caller must handle it
   * first; the orchestrator never waits with unread work.
   * @param {string} key
   * @param {object} state
   * @param {string[]} state.consumedIds events this turn processed
   * @param {object|null} [state.checkpoint]
   * @param {string} state.reason why it waits
   * @param {string[]} [state.waitingFor] objects of the wait (task ids, roles)
   * @returns {{waiting: true} | {waiting: false, unread: InboxEvent[]}}
   */
  function enterWaiting(key, { consumedIds, checkpoint = null, reason, waitingFor = [] }) {
    let record = read(key);
    let consumed = new Set(consumedIds);
    let unread = record.events.filter(event => !consumed.has(event.id));
    if (unread.length) return { waiting: false, unread };
    let last = [...record.events].reverse().find(event => consumed.has(event.id));
    write({
      ...record,
      events: [],
      cursor: last?.id ?? record.cursor,
      checkpoint: checkpoint ?? record.checkpoint,
      turnIds: [],
      runId: null,
      waiting: reason ? { since: now(), reason, waitingFor } : null,
      wakes: 0,
    });
    return { waiting: true };
  }

  /**
   * The turn settled: the events it started with are consumed. With nothing new queued the orchestrator
   * enters waiting in one commit; otherwise it stays queued for its next turn.
   * @param {string} key
   * @param {{reason?: string, waitingFor?: string[], checkpoint?: object|null}} [waiting]
   */
  function endTurn(key, { reason = 'awaiting results', waitingFor = [], checkpoint = null } = {}) {
    let record = read(key);
    if (!record.turnIds.length && !record.events.length && record.waiting) return { waiting: true };
    let result = enterWaiting(key, {
      consumedIds: record.turnIds,
      checkpoint,
      reason,
      waitingFor,
    });
    if (!result.waiting) {
      let consumed = new Set(record.turnIds);
      let last = record.events.filter(event => consumed.has(event.id)).at(-1);
      write({ ...record, cursor: last?.id ?? record.cursor, events: result.unread,
        checkpoint: checkpoint ?? record.checkpoint, waiting: null, turnIds: [], runId: null, wakes: 1 });
    }
    return result;
  }

  /**
   * The state of an orchestrator for the UI: working, waiting (with reason and object) or idle.
   * @param {string} key
   */
  function state(key) {
    let record = read(key);
    if (record.runId) return { status: 'working', queued: record.events.length };
    if (record.waiting) return { status: 'waiting', ...record.waiting, queued: record.events.length };
    return { status: record.events.length ? 'queued' : 'idle', queued: record.events.length };
  }

  return {
    enqueue,
    abandon(key, runId) {
      let record = read(key);
      if (record.runId === runId) write({ ...record, runId: null, turnIds: [] });
    },
    pending,
    read,
    startTurn,
    settle,
    endTurn,
    enterWaiting,
    state,
  };
}
