// Agent Pool wait notes (`[WAIT] ...`: admission and host capacity) as chat events: one event per wait,
// updated while the notes repeat and closed by the run's next event. The router's stream state of the task
// holds the open wait. A note that carries the wait's record (reasons, readings, start) is keyed by its start, so the
// wait stays one event over a restart, and its last note closes it.
import { cleanCapacityWait, endCapacityWait } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';

const WAIT_PREFIX = '[WAIT]';
// The runners' launch note ("[WAIT] Spawning Claude Code process...") starts every run: a status, not a wait.
const LAUNCH_NOTE_RE = /^\[WAIT\] Spawning /;

/**
 * An Agent Pool wait note (`[WAIT] ...`) as one event per wait, updated while
 * the notes repeat and closed by the run's next event. Mutates `state.wait`.
 * @param {string} taskId
 * @param {object} data
 * @param {{wait?: {key: string, summary: string, ts: number, capacityWait?: object}|null}} state
 * @param {{agent?: string|null, chatId?: string|null}} context
 * @param {number} ts
 * @returns {{event: import('./chat-event.js').ChatEventInput, upsert: boolean}|null}
 */
export function waitEvent(taskId, data, state, context, ts) {
  let text = String(data.content ?? '');
  if (!text.startsWith(WAIT_PREFIX) || LAUNCH_NOTE_RE.test(text)) return null;
  let record = cleanCapacityWait(data.capacityWait);
  let noteKey = Number.isFinite(data?.seq) ? `${taskId}|pool:${data.seq}` : `${taskId}|wait`;
  let summary = text.slice(WAIT_PREFIX.length).trim();
  state.wait ??= {
    key: record ? `${taskId}|wait:${record.startedAt}` : noteKey,
    ts: record?.startedAt ?? ts,
    summary,
  };
  if (record) state.wait.capacityWait = record;
  if (record?.endedAt) return waitEndedEvent(taskId, state, context);
  state.wait.summary = summary;
  return {
    upsert: true,
    event: {
      key: state.wait.key,
      class: 'observed',
      kind: 'wait',
      type: 'run_wait',
      source: 'agent-pool',
      taskId,
      agent: context.agent ?? null,
      ts: state.wait.ts,
      summary: state.wait.summary,
      status: 'waiting',
      details: {},
      capacityWait: state.wait.capacityWait,
      links: {
        taskId,
        chatId: context.chatId ?? null,
      },
    },
  };
}

/**
 * The wait of a task a chat still shows as open, for the stream state after a Portal restart.
 * @param {object[]} messages
 * @param {string} taskId
 * @returns {{key: string, summary: string, ts: number, capacityWait?: object}|null}
 */
export function openRunWait(messages, taskId) {
  let open = messages.findLast(message => message?.type === 'run_wait' && message.taskId === taskId && message.status === 'waiting');
  return open ? {
    key: open.key,
    summary: open.summary,
    ts: open.ts,
    capacityWait: open.capacityWait,
  } : null;
}

/**
 * @param {string} taskId
 * @param {{wait?: {key: string, summary: string, ts: number, capacityWait?: object}|null}} state
 * @param {{agent?: string|null, chatId?: string|null}} context
 */
export function waitEndedEvent(taskId, state, context) {
  let { key, summary, ts } = state.wait;
  let capacityWait = endCapacityWait(state.wait.capacityWait, Date.now());
  state.wait = null;
  return {
    upsert: true,
    event: {
      key,
      class: 'observed',
      kind: 'wait',
      type: 'run_wait',
      source: 'agent-pool',
      taskId,
      agent: context.agent ?? null,
      ts,
      summary,
      status: 'ended',
      details: {},
      capacityWait,
      updatedTs: capacityWait?.endedAt ?? undefined,
      links: {
        taskId,
        chatId: context.chatId ?? null,
      },
    },
  };
}
