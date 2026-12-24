// A card's waits as chat events: one event per wait with its own owner, start and end, and for a capacity wait the
// reason, readings and limit of each decision (the record of the card's queue entry). The board's derived waiting
// state says whether the card waits; the queue entry says whether a capacity wait is over or only in a start attempt.
import { cleanCapacityWait, endCapacityWait } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';

const CARD_PREFIX = 'workflowCards/';
const ENTRY_PREFIX = 'workflowQueueEntries/';
const QUEUED_LIFECYCLES = [
  'queued',
  'admitting',
];
/** After a restart an open wait is looked for in the card's chat and in the chats of this many newest runs. */
const RUN_CHATS = 3;

/**
 * @typedef {object} OpenWait
 * @property {string|null} key null until it is written
 * @property {string|null} chatId the chat it was written to
 * @property {number} ts its start
 * @property {number} seenAt when it was last known to hold
 * @property {{reason: string, owner?: string|null, wakeOn?: string|null, dueAt?: number|null}} waiting
 * @property {import('../../../packages/agent-pool-mcp/src/runner/capacity-wait.js').CapacityWait|null} capacityWait
 * @property {number} phases the reason changes written so far
 */

/**
 * A card's wait: started (status waiting) or ended.
 * @param {string} cardId
 * @param {OpenWait} wait
 * @param {number|null} endedAt null while it waits
 * @returns {import('./chat-event.js').ChatEventInput}
 */
function cardWaitEvent(cardId, { key, ts, waiting, capacityWait }, endedAt) {
  return {
    key,
    kind: 'wait',
    type: 'card_wait',
    class: 'observed',
    source: 'board',
    summary: `${endedAt === null ? 'Waiting' : 'Wait ended'}: ${waiting.reason}`,
    status: endedAt === null ? 'waiting' : 'ended',
    ts,
    updatedTs: endedAt ?? undefined,
    details: {
      waitReason: waiting.reason,
      waitOwner: waiting.owner ?? null,
      wakeOn: waiting.wakeOn ?? null,
      dueAt: Number.isFinite(waiting.dueAt) ? new Date(waiting.dueAt).toISOString() : null,
    },
    capacityWait: endedAt === null ? capacityWait : endCapacityWait(capacityWait, endedAt),
    links: {
      cardId,
    },
  };
}

/**
 * The part of a queue entry's record that belongs to a wait begun at `ts`: a pause may have split the queueing.
 * @param {object|null|undefined} record
 * @param {number} ts
 */
function recordSince(record, ts) {
  let wait = cleanCapacityWait(record);
  if (!wait) return null;
  return {
    ...wait,
    startedAt: ts,
    phases: wait.phases.filter(phase => phase.until === null || phase.until > ts).map(phase => ({
      ...phase,
      at: Math.max(phase.at, ts),
    })),
  };
}

function phaseCount(wait) {
  return wait ? wait.phases.length + (wait.dropped ?? 0) : 0;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @param {object} stateGraph
 * @param {object} options
 * @param {(cardId: string) => object|null|undefined} options.waitingOf undefined when the board service is not ready
 * @param {() => number} [options.now]
 * @returns {(ops: object[]) => void} project the waits a commit changed
 */
export function createCardWaits(stateGraph, { waitingOf, now = Date.now }) {
  /** @type {Map<string, OpenWait|null>} */
  let open = new Map();
  /** @type {Map<string, number>} the end of a card's last wait */
  let lastEnds = new Map();
  /** @type {Map<string, {admissionId: string, live: boolean, record: object|null}>} by card */
  let entries = new Map();
  /** @type {Map<string, string>} admission id to card */
  let entryCards = new Map();

  function noteEntry(admissionId, entry) {
    if (!entry?.cardId) return null;
    entryCards.set(admissionId, entry.cardId);
    entries.set(entry.cardId, {
      admissionId,
      live: true,
      record: entry.capacityWait?.record ?? null,
    });
    return entry.cardId;
  }

  // The last record of a removed entry still closes its wait.
  function dropEntry(admissionId) {
    let cardId = entryCards.get(admissionId);
    entryCards.delete(admissionId);
    let entry = entries.get(cardId);
    if (entry?.admissionId === admissionId) entry.live = false;
    return cardId ?? null;
  }

  for (let [admissionId, entry] of Object.entries(stateGraph.get('workflowQueueEntries') ?? {})) noteEntry(admissionId, entry);

  function storedWaits(card) {
    let runs = Object.values(stateGraph.get('workflowRuns') ?? {})
      .filter(run => run?.cardId === card.id && run.chatId)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    let chatIds = new Set([card.entityRefs?.chatId, ...runs.slice(0, RUN_CHATS).map(run => run.chatId)].filter(Boolean));
    return [...chatIds].flatMap(chatId => (stateGraph.readChatSnapshot(chatId)?.messages ?? [])
      .filter(message => message?.role === 'event' && message.key?.startsWith(`wait:${card.id}:`))
      .map(message => ({
        chatId,
        message,
      })));
  }

  function openWait(card) {
    if (open.has(card.id)) return open.get(card.id);
    let newest = null;
    for (let stored of storedWaits(card)) {
      if (!newest || stored.message.ts >= newest.message.ts) newest = stored;
    }
    let wait = null;
    if (newest?.message.status === 'waiting') {
      let { message, chatId } = newest;
      wait = {
        key: message.key,
        chatId,
        ts: message.ts,
        seenAt: message.updatedTs ?? message.ts,
        waiting: {
          reason: message.details?.waitReason ?? 'wait',
        },
        capacityWait: message.capacityWait ?? null,
        phases: phaseCount(message.capacityWait),
      };
    } else if (newest) {
      lastEnds.set(card.id, newest.message.updatedTs ?? newest.message.ts);
    }
    open.set(card.id, wait);
    return wait;
  }

  function write(cardId, wait, chatId, endedAt = null) {
    wait.chatId ??= chatId ?? null;
    if (!wait.chatId) return;
    if (!wait.key) {
      let taken = new Set((stateGraph.readChatSnapshot(wait.chatId)?.messages ?? []).map(message => message?.key));
      let keyOf = ts => `wait:${cardId}:${wait.waiting.reason}:${ts}`;
      while (taken.has(keyOf(wait.ts))) wait.ts += 1;
      wait.key = keyOf(wait.ts);
    }
    wait.phases = phaseCount(wait.capacityWait);
    stateGraph.appendChatEvent(wait.chatId, cardWaitEvent(cardId, wait, endedAt === null ? null : Math.max(endedAt, wait.ts)), {
      upsert: true,
    });
  }

  function close(cardId, wait, chatId, at) {
    let entry = entries.get(cardId);
    if (wait.waiting.reason === 'capacity') wait.capacityWait = recordSince(entry?.record, wait.ts) ?? wait.capacityWait;
    write(cardId, wait, chatId, at);
    open.set(cardId, null);
    lastEnds.set(cardId, Math.max(at, wait.ts));
    if (entry && !entry.live) entries.delete(cardId);
  }

  function project(cardId) {
    let card = stateGraph.get(`${CARD_PREFIX}${cardId}`);
    let at = now();
    if (!card) {
      let left = open.get(cardId);
      if (left) close(cardId, left, null, at);
      open.delete(cardId);
      lastEnds.delete(cardId);
      return;
    }
    let waiting = waitingOf(cardId);
    if (waiting === undefined) return;
    let next = waiting?.reason ? waiting : null;
    let current = openWait(card);
    let entry = entries.get(cardId);
    // A start attempt is under way: the card is still queued, and its entry goes only when it starts.
    if (!next && current?.waiting.reason === 'capacity' && entry?.live && QUEUED_LIFECYCLES.includes(card.lifecycle)) return;
    let chatId = card.entityRefs?.chatId ?? null;
    let since = finite(next?.since) ? next.since : null;
    let continues = current && next && current.waiting.reason === next.reason && (since === null || since <= current.ts);
    if (continues) {
      current.seenAt = at;
      current.waiting = next;
      if (next.reason === 'capacity') current.capacityWait = recordSince(entry?.record, current.ts) ?? current.capacityWait;
      if (!current.chatId || phaseCount(current.capacityWait) !== current.phases) write(cardId, current, chatId);
      return;
    }
    let start = since !== null && since <= at ? since : at;
    if (current) {
      // The next wait may have begun before this commit showed it, but not before the open one was last seen.
      let end = next && start > current.seenAt ? start : at;
      close(cardId, current, chatId, end);
      start = end;
    } else if (start <= (lastEnds.get(cardId) ?? -Infinity)) {
      start = at;
    }
    if (!next) return;
    let wait = {
      key: null,
      chatId: null,
      ts: start,
      seenAt: at,
      waiting: next,
      capacityWait: next.reason === 'capacity' ? recordSince(entry?.record, start) : null,
      phases: 0,
    };
    open.set(cardId, wait);
    write(cardId, wait, chatId);
  }

  return function projectWaits(ops) {
    let cardIds = new Set();
    for (let { op, path, value } of ops) {
      if (typeof path !== 'string' || op !== 'set' && op !== 'delete') continue;
      if (path.startsWith(ENTRY_PREFIX)) {
        let admissionId = path.slice(ENTRY_PREFIX.length);
        cardIds.add(op === 'set' ? noteEntry(admissionId, value) : dropEntry(admissionId));
      } else if (path.startsWith(CARD_PREFIX)) {
        let cardId = path.slice(CARD_PREFIX.length);
        if (!cardId.includes('/')) cardIds.add(cardId);
      }
    }
    cardIds.delete(null);
    for (let cardId of cardIds) {
      try {
        project(cardId);
      } catch (err) {
        console.warn('[chat-events] board projection skipped a wait:', err.message);
      }
    }
  };
}
