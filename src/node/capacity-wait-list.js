// The capacity waits of a period, by reason and by length. It reads the records where they are: the wait events of
// cards and runs in their chats, the queue entries of cards without a chat, and the registered operations in Agent
// Pool's ledger and history. Waits recorded
// before the readings were kept count as `not_recorded`.
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { cleanCapacityWait } from '../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { cardLine, treePause } from './orchestration/card-pause.js';
import { journalEvents } from './orchestration/orchestration-journal.js';

const NOT_RECORDED = 'not_recorded';
const LENGTH_CLASSES = [
  60_000,
  600_000,
  3_600_000,
  null,
];

/** Starts that can wait for capacity without a record. */
const NOT_COVERED = [
  'pool_schedules',
  'pipeline_steps',
  'telegram_replies',
  'direct_runs_without_chat',
  'tasks_without_chat',
  'cards_ended_without_chat',
];

/**
 * @typedef {object} ListedWait
 * @property {'card'|'agent'|'operation'} kind
 * @property {string|null} id card, task or lease id
 * @property {number} startedAt
 * @property {number|null} endedAt null while it waits, or when its end is unknown
 * @property {boolean} [unknownEnd] recorded as open, but it waits no longer
 * @property {import('../../packages/agent-pool-mcp/src/runner/capacity-wait.js').CapacityWait|null} record
 */

/**
 * @param {Record<string, any>} chat
 * @returns {ListedWait[]}
 */
function chatWaits(chat) {
  let events = (chat.messages ?? []).filter(message => message?.role === 'event' && ['card_wait', 'run_wait'].includes(message.type));
  return events.flatMap((event) => {
    let card = event.type === 'card_wait';
    if (card && event.details?.waitReason !== 'capacity') return [];
    let id = card ? event.links?.cardId ?? null : event.taskId ?? null;
    let record = cleanCapacityWait(event.capacityWait);
    let endedAt = event.status === 'waiting' ? null : event.updatedTs ?? event.ts;
    if (card && (!record || endedAt === null)) {
      // An old end may come after the card's next wait, or be missing.
      let next = events.find(other => other.type === 'card_wait' && other.links?.cardId === id && other.ts > event.ts);
      endedAt = next ? Math.min(endedAt ?? Infinity, next.ts) : endedAt;
    }
    return [{
      kind: card ? 'card' : 'agent',
      id,
      startedAt: event.ts,
      endedAt,
      record,
    }];
  });
}

/**
 * The open waits of queued cards: a card that was not asked for yet has no chat, only its queue entry.
 * @param {any[]} entries
 * @returns {ListedWait[]}
 */
function queueWaits(entries) {
  return entries.flatMap((entry) => {
    let record = cleanCapacityWait(entry.capacityWait?.record);
    let startedAt = record?.startedAt ?? entry.capacityWait?.since;
    return Number.isFinite(startedAt) ? [{
      kind: 'card',
      id: entry.cardId,
      startedAt,
      endedAt: null,
      record,
    }] : [];
  });
}

/**
 * @param {Record<string, any>} leases
 * @returns {ListedWait[]}
 */
function leaseWaits(leases) {
  return Object.values(leases).flatMap((lease) => {
    let record = cleanCapacityWait(lease?.capacityWait);
    let waiting = lease?.state === 'waiting';
    if (!record && !lease?.waitReasons?.length) return [];
    let startedAt = record?.startedAt ?? lease.requestedAt;
    let endedAt = record?.endedAt ?? (waiting ? lease.holderLost?.at : lease.grantedAt) ?? null;
    if (endedAt === startedAt) return [];
    return [{
      kind: 'operation',
      id: lease.leaseId,
      startedAt,
      endedAt,
      unknownEnd: !waiting && endedAt === null,
      record,
    }];
  });
}

/**
 * @param {import('../../packages/agent-pool-mcp/src/operations/operation-records.js').HistoryWait[]} waits
 * @returns {ListedWait[]}
 */
function finishedWaits(waits) {
  return waits.map(({ leaseId, startedAt, endedAt, capacityWait }) => ({
    kind: 'operation',
    id: leaseId,
    startedAt,
    endedAt,
    unknownEnd: endedAt === null,
    record: cleanCapacityWait(capacityWait),
  }));
}

/**
 * When each card itself was paused, from the board's journal. A pause the card no longer has, although the journal
 * lacks its end, ended by the card's last write.
 * @param {object} stateGraph
 * @returns {Map<string, {from: number, to: number}[]>}
 */
function readPauses(stateGraph) {
  let pauses = new Map();
  for (let { cardId, createdAt, sideEffects } of journalEvents(stateGraph)) {
    for (let { control } of sideEffects ?? []) {
      let last = pauses.get(cardId)?.at(-1);
      if (control === 'pause' && !(last?.to === Infinity)) {
        pauses.set(cardId, [...pauses.get(cardId) ?? [], {
          from: createdAt,
          to: Infinity,
        }]);
      }
      if (control === 'resume' && last?.to === Infinity) last.to = createdAt;
    }
  }
  let cardOf = id => stateGraph.get(`workflowCards/${id}`);
  for (let [cardId, times] of pauses) {
    let last = times.at(-1);
    if (last.to === Infinity && !treePause(cardOf(cardId), cardOf)) last.to = cardOf(cardId)?.updatedAt ?? last.from;
  }
  return pauses;
}

/**
 * The part of a wait from `startedAt` to `endedAt`. Its record does not say how many attempts fell into it.
 * @param {ListedWait} wait
 * @param {number} startedAt
 * @param {number|null} endedAt
 * @returns {ListedWait}
 */
function partOf(wait, startedAt, endedAt) {
  let end = endedAt ?? Infinity;
  return {
    ...wait,
    startedAt,
    endedAt,
    record: wait.record && {
      ...wait.record,
      attempts: endedAt === wait.endedAt ? wait.record.attempts : null,
      phases: wait.record.phases.filter(phase => phase.at < end && (phase.until ?? Infinity) > startedAt).map(phase => ({
        ...phase,
        at: Math.max(phase.at, startedAt),
        until: phase.until === null || phase.until > end ? endedAt : phase.until,
      })),
    },
  };
}

/**
 * A pause of the card or of one above it is no wait for capacity: the wait ends when it begins, and a new one starts
 * after it.
 * @param {ListedWait} wait
 * @param {{from: number, to: number}[]} pauses
 * @returns {ListedWait[]}
 */
function withoutPauses(wait, pauses) {
  let end = wait.endedAt ?? Infinity;
  let within = pauses.filter(({ from, to }) => to > wait.startedAt && from < end).sort((a, b) => a.from - b.from);
  if (!within.length || wait.unknownEnd) return [wait];
  let parts = [];
  let start = wait.startedAt;
  for (let { from, to } of within) {
    if (from > start) parts.push(partOf(wait, start, from));
    start = Math.max(start, to);
  }
  return start < end ? [...parts, partOf(wait, start, wait.endedAt)] : parts;
}

/**
 * How long each reason held a wait; time without a recorded reason counts as `not_recorded`, and time up to an
 * unknown end does not count.
 * @param {ListedWait} wait
 * @param {number|null} end
 * @returns {Map<string, number>}
 */
function reasonTimes(wait, end) {
  let times = new Map();
  let add = (reason, ms) => times.set(reason, (times.get(reason) ?? 0) + ms);
  let left = end === null ? 0 : end - wait.startedAt;
  for (let phase of wait.record?.phases ?? []) {
    let ms = Math.max(0, (phase.until ?? end ?? phase.at) - phase.at);
    add(phase.reason, ms);
    left -= ms;
  }
  if (left > 0 || !times.size) add(NOT_RECORDED, Math.max(0, left));
  return times;
}

/**
 * The waits of the chats written since `from`, and of `always`.
 * @param {object} stateGraph
 * @param {number} from
 * @param {Set<string>} always
 */
async function readChatWaits(stateGraph, from, always) {
  let found = [];
  let unreadable = 0;
  for (let chat of stateGraph.listChats()) {
    if (!((chat.updatedAt ?? 0) >= from) && !always.has(chat.id)) continue;
    let waits = null;
    try {
      waits = stateGraph.chatFact(chat.id, 'capacityWaits', chatWaits);
    } catch {
      // counted below
    }
    if (waits) found.push(...waits);
    else unreadable += 1;
    await yieldTurn();
  }
  return {
    found,
    unreadable,
  };
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {{read: () => {operations: Record<string, any>, waiters?: Record<string, any>}, waitHistory: () => {waits: any[], completeFrom: number|null}}} options.operations
 * @param {number} options.from
 * @param {number} options.to
 * @param {number} [options.now]
 */
export async function listCapacityWaits({ stateGraph, operations, from, to, now = Date.now() }) {
  let entries = Object.values(stateGraph.get('workflowQueueEntries') ?? {})
    .filter(entry => entry?.cardId && stateGraph.get(`workflowCards/${entry.cardId}`));
  let queued = new Set(entries.map(entry => entry.cardId));
  // A chat not written since `from` can only hold a wait of the period that is still open: of a card in the queue, in
  // its chat or the chat of an earlier run, or of a task among the waiters.
  let { operations: leases, waiters = {} } = operations.read();
  let waitingTasks = new Set(Object.values(waiters).map(waiter => waiter.taskId));
  let always = new Set([
    ...entries.map(entry => stateGraph.get(`workflowCards/${entry.cardId}`).entityRefs?.chatId),
    ...Object.values(stateGraph.get('workflowRuns') ?? {}).filter(run => queued.has(run?.cardId)).map(run => run.chatId),
    ...[...waitingTasks].map(taskId => stateGraph.get(`tasks/${taskId}`)?.chatId),
  ]);
  let { found: recorded, unreadable } = await readChatWaits(stateGraph, from, always);
  for (let wait of recorded) {
    if (wait.endedAt === null) wait.unknownEnd = !(wait.kind === 'card' ? queued : waitingTasks).has(wait.id);
  }
  let pauses = readPauses(stateGraph);
  let cardOf = id => stateGraph.get(`workflowCards/${id}`);
  let parts = waits => waits.flatMap((wait) => {
    if (wait.kind !== 'card') return [wait];
    let line = [...cardLine(cardOf(wait.id), cardOf)];
    return withoutPauses(wait, line.flatMap(card => pauses.get(card.id) ?? [])).map(part => ({
      ...part,
      // Paused, but the journal does not say since when.
      unknownEnd: part.unknownEnd || part.endedAt === null && Boolean(treePause(line[0], cardOf)),
    }));
  });
  let chatParts = parts(recorded);
  // The chat may have the wait of an entry in several parts, each begun a moment later.
  let inChat = part => chatParts.some(wait => wait.kind === 'card' && wait.id === part.id && (wait.startedAt >= part.startedAt
    ? wait.startedAt < (part.endedAt ?? Infinity)
    : (wait.endedAt ?? Infinity) > part.startedAt));
  let { waits: finished, completeFrom } = operations.waitHistory();
  let found = [
    ...chatParts,
    ...parts(queueWaits(entries)).filter(part => !inChat(part)),
    ...leaseWaits(leases),
    ...finishedWaits(finished),
  ];
  let byReason = new Map();
  let byLength = LENGTH_CLASSES.map(underMs => ({
    underMs,
    waits: 0,
  }));
  let waits = found
    .filter(wait => wait.startedAt <= to && (wait.endedAt ?? now) >= from)
    .map((wait) => {
      let { kind, id, startedAt, endedAt, unknownEnd, record } = wait;
      let end = unknownEnd ? null : endedAt ?? now;
      let ms = end === null ? null : end - startedAt;
      for (let [reason, reasonMs] of reasonTimes(wait, end)) {
        let total = byReason.get(reason) ?? {
          reason,
          waits: 0,
          ms: 0,
        };
        total.waits += 1;
        total.ms += reasonMs;
        byReason.set(reason, total);
      }
      if (ms !== null) byLength.find(({ underMs }) => underMs === null || ms < underMs).waits += 1;
      return {
        kind,
        id,
        startedAt,
        endedAt,
        end: unknownEnd ? 'unknown' : endedAt === null ? 'open' : 'known',
        ms,
        attempts: record?.attempts ?? null,
        profile: record?.waiter?.profile ?? null,
        phases: record?.phases ?? [],
      };
    })
    .sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1));
  return {
    from,
    to,
    byReason: [...byReason.values()].sort((a, b) => b.ms - a.ms || a.reason.localeCompare(b.reason)),
    byLength,
    waits,
    // From when each source has every wait it covers; null when nothing was cut from it.
    sources: [
      {
        source: 'chats',
        completeFrom: null,
        except: ['deleted_chats'],
        unreadable,
      },
      {
        source: 'queue',
        completeFrom: null,
      },
      {
        source: 'operations',
        completeFrom,
      },
    ],
    notCovered: NOT_COVERED,
  };
}
