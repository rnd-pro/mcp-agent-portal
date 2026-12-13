// Agent Pool wait notes (`[WAIT] ...`: admission and host capacity) as chat events: one event per wait,
// updated while the notes repeat and closed by the run's next event. The router's stream state of the task
// holds the open wait.

const WAIT_PREFIX = '[WAIT]';
// The runners' launch note ("[WAIT] Spawning Claude Code process...") starts every run: a status, not a wait.
const LAUNCH_NOTE_RE = /^\[WAIT\] Spawning /;

/**
 * An Agent Pool wait note (`[WAIT] ...`) as one event per wait, updated while
 * the notes repeat and closed by the run's next event. Mutates `state.wait`.
 * @param {string} taskId
 * @param {object} data
 * @param {{wait?: {key: string, summary: string, ts: number}|null}} state
 * @param {{agent?: string|null, chatId?: string|null}} context
 * @param {number} ts
 * @returns {{event: import('./chat-event.js').ChatEventInput, upsert: boolean}|null}
 */
export function waitEvent(taskId, data, state, context, ts) {
  let text = String(data.content ?? '');
  if (!text.startsWith(WAIT_PREFIX) || LAUNCH_NOTE_RE.test(text)) return null;
  state.wait ??= {
    key: Number.isFinite(data?.seq) ? `${taskId}|pool:${data.seq}` : `${taskId}|wait`,
    ts,
  };
  state.wait.summary = text.slice(WAIT_PREFIX.length).trim();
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
      links: {
        taskId,
        chatId: context.chatId ?? null,
      },
    },
  };
}

/**
 * @param {string} taskId
 * @param {{wait?: {key: string, summary: string, ts: number}|null}} state
 * @param {{agent?: string|null, chatId?: string|null}} context
 */
export function waitEndedEvent(taskId, state, context) {
  let { key, summary, ts } = state.wait;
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
      links: {
        taskId,
        chatId: context.chatId ?? null,
      },
    },
  };
}
