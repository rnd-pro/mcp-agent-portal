// The capacity waits of a period, by reason and by length. It reads the records where they are: the wait events of
// cards and runs in their chats, and the registered operations in Agent Pool's ledger and history. Waits recorded
// before the readings were kept count as `not_recorded`.
import { setImmediate as yieldTurn } from 'node:timers/promises';

const NOT_RECORDED = 'not_recorded';
const LENGTH_CLASSES = [
  60_000,
  600_000,
  3_600_000,
  null,
];

/**
 * @typedef {object} ListedWait
 * @property {'card'|'agent'|'operation'} kind
 * @property {string|null} id card, task or lease id
 * @property {number} startedAt
 * @property {number|null} endedAt null while it waits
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
    let endedAt = event.status === 'waiting' ? null : event.updatedTs ?? event.ts;
    if (card && !event.capacityWait) {
      // An old end may come after the card's next wait, or be missing.
      let next = events.find(other => other.type === 'card_wait' && other.links?.cardId === id && other.ts > event.ts);
      endedAt = next ? Math.min(endedAt ?? Infinity, next.ts) : endedAt;
    }
    return [{
      kind: card ? 'card' : 'agent',
      id,
      startedAt: event.ts,
      endedAt,
      record: event.capacityWait ?? null,
    }];
  });
}

/**
 * @param {{read: () => {operations: Record<string, any>}, history: () => any[]}} operations
 * @returns {ListedWait[]}
 */
function operationWaits(operations) {
  return [...Object.values(operations.read().operations), ...operations.history()].flatMap((lease) => {
    let record = lease.capacityWait ?? null;
    if (!record && !(lease.waitReasons?.length && lease.queueMs)) return [];
    return [{
      kind: 'operation',
      id: lease.leaseId,
      startedAt: record?.startedAt ?? lease.requestedAt,
      endedAt: record ? record.endedAt : lease.requestedAt + lease.queueMs,
      record,
    }];
  });
}

/**
 * How long each reason held a wait; time without a recorded reason counts as `not_recorded`.
 * @param {ListedWait} wait
 * @param {number} now
 * @returns {Map<string, number>}
 */
function reasonTimes(wait, now) {
  let times = new Map();
  let add = (reason, ms) => times.set(reason, (times.get(reason) ?? 0) + ms);
  let left = (wait.endedAt ?? now) - wait.startedAt;
  for (let phase of wait.record?.phases ?? []) {
    let ms = Math.max(0, (phase.until ?? wait.endedAt ?? now) - phase.at);
    add(phase.reason, ms);
    left -= ms;
  }
  if (left > 0 || !times.size) add(NOT_RECORDED, Math.max(0, left));
  return times;
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {Parameters<typeof operationWaits>[0]} options.operations
 * @param {number} options.from
 * @param {number} options.to
 * @param {number} [options.now]
 */
export async function listCapacityWaits({ stateGraph, operations, from, to, now = Date.now() }) {
  // A chat not written since `from` can only hold a wait of the period that is still open.
  let queued = new Set(Object.values(stateGraph.get('workflowQueueEntries') ?? {})
    .map(entry => stateGraph.get(`workflowCards/${entry.cardId}`)?.entityRefs?.chatId));
  let found = operationWaits(operations);
  for (let chat of stateGraph.listChats()) {
    if (!((chat.updatedAt ?? 0) >= from) && !queued.has(chat.id)) continue;
    found.push(...stateGraph.chatFact(chat.id, 'capacityWaits', chatWaits) ?? []);
    await yieldTurn();
  }
  let byReason = new Map();
  let byLength = LENGTH_CLASSES.map(underMs => ({
    underMs,
    waits: 0,
  }));
  let waits = found
    .filter(wait => wait.startedAt <= to && (wait.endedAt ?? now) >= from)
    .map((wait) => {
      let ms = (wait.endedAt ?? now) - wait.startedAt;
      for (let [reason, reasonMs] of reasonTimes(wait, now)) {
        let total = byReason.get(reason) ?? {
          reason,
          waits: 0,
          ms: 0,
        };
        total.waits += 1;
        total.ms += reasonMs;
        byReason.set(reason, total);
      }
      byLength.find(({ underMs }) => underMs === null || ms < underMs).waits += 1;
      let { kind, id, startedAt, endedAt, record } = wait;
      return {
        kind,
        id,
        startedAt,
        endedAt,
        ms,
        attempts: record?.attempts ?? null,
        profile: record?.waiter?.profile ?? null,
        phases: record?.phases ?? [],
      };
    })
    .sort((a, b) => b.ms - a.ms);
  return {
    from,
    to,
    byReason: [...byReason.values()].sort((a, b) => b.ms - a.ms),
    byLength,
    waits,
  };
}
