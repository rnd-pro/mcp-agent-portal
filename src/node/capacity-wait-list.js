// The capacity waits of a period, by reason and by length. It reads the records where they are: the wait events of
// cards and runs in their chats, the queue entries of cards without a chat, and the registered operations in Agent
// Pool's ledger and history. Waits recorded before the readings were kept count as `not_recorded`.
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { cleanCapacityWait } from '../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { deriveWorkflowWaiting } from '../iso/workflow-board.js';
import { cardLine, treePause } from './orchestration/card-pause.js';
import { journalEvents } from './orchestration/orchestration-journal.js';

const NOT_RECORDED = 'not_recorded';
const LENGTH_CLASSES = [
  60_000,
  600_000,
  3_600_000,
  null,
];

/**
 * What the list cannot tell: starts that can wait for capacity without a record, and holds of a card that left no
 * journal event when they were cleared (their time can count as waiting).
 */
const NOT_COVERED = [
  'pool_schedules',
  'pipeline_steps',
  'telegram_replies',
  'direct_runs_without_chat',
  'tasks_without_chat',
  'cards_ended_without_chat',
  'cleared_holds',
];

/**
 * @typedef {object} ListedWait
 * @property {'card'|'agent'|'operation'} kind
 * @property {string|null} id card, task or lease id
 * @property {number} startedAt
 * @property {number|null} endedAt null while it waits, or when its end is unknown
 * @property {boolean} [unknownEnd] recorded as open, but it waits no longer
 * @property {number|null} [overAt] with an unknown end: when the recorded wait was over at the latest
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
 * A time in which a card did not wait for capacity.
 * @typedef {object} Hold
 * @property {number} from
 * @property {number} to Infinity while it lasts
 * @property {boolean} [lost] it is over, but the journal lacks its end
 */

/** The columns whose cards wait for a person (the board's `human` and `hold` waits). */
const HOLD_ACTIONS = [
  'await_human',
  'publish',
];

/**
 * When each card itself was paused, and when it rested in a column that waits for a person, from the board's journal.
 * @param {object} stateGraph
 * @returns {{pauses: Map<string, Hold[]>, rests: Map<string, Hold[]>, restsNow: (card: any) => boolean}}
 */
function readHolds(stateGraph) {
  let holdColumns = new Set(Object.values(stateGraph.get('workflowBoards') ?? {}).flatMap(board => (board?.columns ?? [])
    .filter(column => HOLD_ACTIONS.includes(column?.automation?.action)).map(column => `${board.id} ${column.id}`)));
  let pauses = new Map();
  let rests = new Map();
  let begin = (holds, cardId, from) => {
    if (!holds.has(cardId)) holds.set(cardId, []);
    let times = holds.get(cardId);
    if (times.at(-1)?.to !== Infinity) times.push({
      from,
      to: Infinity,
    });
  };
  let end = (holds, cardId, to) => {
    let last = holds.get(cardId)?.at(-1);
    if (last?.to === Infinity) last.to = to;
  };
  for (let { cardId, boardId, fromColumnId, toColumnId, status, createdAt, sideEffects } of journalEvents(stateGraph)) {
    for (let { control } of sideEffects ?? []) {
      if (control === 'pause') begin(pauses, cardId, createdAt);
      if (control === 'resume') end(pauses, cardId, createdAt);
    }
    if (status === 'accepted' && toColumnId !== fromColumnId) {
      (holdColumns.has(`${boardId} ${toColumnId}`) ? begin : end)(rests, cardId, createdAt);
    }
  }
  let cardOf = id => stateGraph.get(`workflowCards/${id}`);
  let markLost = (holds, holdsNow) => {
    for (let [cardId, times] of holds) times.at(-1).lost = times.at(-1).to === Infinity && !holdsNow(cardOf(cardId));
  };
  markLost(pauses, card => treePause(card, cardOf));
  let restsNow = card => holdColumns.has(`${card?.boardId} ${card?.columnId}`);
  markLost(rests, restsNow);
  return {
    pauses,
    rests,
    restsNow,
  };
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
 * A hold is no wait for capacity: the wait ends when it begins, and a new one starts after it. When the end of the
 * hold is lost, the next start or refusal recorded shows that the card waited again; without one the rest has no known
 * length.
 * @param {ListedWait} wait
 * @param {Hold[]} holds
 * @returns {ListedWait[]}
 */
function withoutHolds(wait, holds) {
  let end = wait.endedAt ?? Infinity;
  let waitedAgain = from => [wait.startedAt, ...(wait.record?.phases ?? []).map(phase => phase.at)].find(at => at > from);
  let within = holds.map(({ from, to, lost }) => ({
    from,
    to: lost ? waitedAgain(from) ?? Infinity : to,
    lost,
  })).filter(({ from, to }) => to > wait.startedAt && from < end).sort((a, b) => a.from - b.from);
  if (!within.length || wait.unknownEnd) return [wait];
  let parts = [];
  let start = wait.startedAt;
  for (let { from, to } of within) {
    if (from > start) parts.push(partOf(wait, start, from));
    start = Math.max(start, to);
  }
  if (start < end) return [...parts, partOf(wait, start, wait.endedAt)];
  let lost = within.find(hold => hold.lost && hold.to === Infinity);
  if (!lost) return parts;
  let rest = partOf(wait, lost.from, null);
  for (let phase of rest.record?.phases ?? []) phase.until = null;
  return [...parts, {
    ...rest,
    unknownEnd: true,
    overAt: wait.endedAt,
  }];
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
  let { pauses, rests, restsNow } = readHolds(stateGraph);
  let cardOf = id => stateGraph.get(`workflowCards/${id}`);
  let parts = (wait, holds = [], held = false) => {
    if (wait.kind !== 'card') return [wait];
    let card = cardOf(wait.id);
    let paused = [...cardLine(card, cardOf)].flatMap(item => pauses.get(item.id) ?? []);
    return withoutHolds(wait, [...paused, ...holds]).map(part => ({
      ...part,
      // Paused or held, but nothing recorded says since when.
      unknownEnd: part.unknownEnd || part.endedAt === null && (held || Boolean(treePause(card, cardOf))),
    }));
  };
  // The chat of a card has its holds already; a queue entry goes on over them. A hold before the wait does not fit it.
  let queueParts = (entry) => {
    let card = cardOf(entry.cardId);
    let waiting = deriveWorkflowWaiting(card, {
      capacityWait: entry.capacityWait,
      inHumanLane: restsNow(card),
    });
    let held = waiting?.reason !== 'capacity';
    return queueWaits([entry]).flatMap(wait => parts(wait, [
      ...rests.get(wait.id) ?? [],
      ...held && waiting?.since > wait.startedAt ? [{
        from: waiting.since,
        to: Infinity,
      }] : [],
    ], held));
  };
  let chatParts = recorded.flatMap(wait => parts(wait));
  // The chat may have the wait of an entry in several parts, each begun a moment later.
  let inChat = part => chatParts.some(wait => wait.kind === 'card' && wait.id === part.id && (wait.startedAt >= part.startedAt
    ? wait.startedAt < (part.endedAt ?? Infinity)
    : (wait.endedAt ?? Infinity) > part.startedAt));
  let { waits: finished, completeFrom } = operations.waitHistory();
  let found = [
    ...chatParts,
    ...entries.flatMap(queueParts).filter(part => !inChat(part)),
    ...leaseWaits(leases),
    ...finishedWaits(finished),
  ];
  let byReason = new Map();
  let byLength = LENGTH_CLASSES.map(underMs => ({
    underMs,
    waits: 0,
  }));
  let waits = found
    .filter(wait => wait.startedAt <= to && (wait.endedAt ?? wait.overAt ?? now) >= from)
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
