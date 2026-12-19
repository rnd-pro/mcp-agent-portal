// The chat at a run's end: tool cards completed from the run result by `tool_use_id` (a card already closed
// from the stream is kept, never duplicated), a run stopped on an unauthorized model marked as stopped, and
// the cancellation event.
import { toolCallMessage, withToolResult } from './run-events.js';

/**
 * The tool cards of a run, completed from its final result. Cards streamed with an id stay in place; a card
 * still open gets its result from the run result or the reason none was reported. Legacy cards without an id
 * are replaced by the result's list, as before. Mutates nothing; returns the new list.
 *
 * @param {object[]} messages
 * @param {string} taskId
 * @param {object|null} parsedResult
 * @returns {object[]}
 */
export function mergeRunToolMessages(messages, taskId, parsedResult) {
  let calls = Array.isArray(parsedResult?.toolCalls) ? parsedResult.toolCalls : [];
  let results = Array.isArray(parsedResult?.toolResults) ? parsedResult.toolResults : [];
  let resultOf = (call, index) => (call.id ? results.find(result => result?.id === call.id) : null)
    ?? (results.some(result => result?.id) ? null : results[index] ?? null);
  let now = Date.now();

  let msgs = messages
    .filter(message => !(message.taskId === taskId && message.role === 'tool'
      && message.streaming && !message.toolUseId))
    .map((message) => {
      if (message.role !== 'tool' || message.taskId !== taskId || !message.streaming) return message;
      let index = calls.findIndex(call => call.id === message.toolUseId);
      let result = index >= 0 ? resultOf(calls[index], index) : null;
      if (result) return withToolResult(message, result);
      return {
        ...message,
        status: '',
        resultUnavailableReason: 'not_reported_by_runner',
        streaming: false,
      };
    });

  let streamedIds = new Set(msgs
    .filter(message => message.role === 'tool' && message.taskId === taskId && message.toolUseId)
    .map(message => message.toolUseId));
  let missing = calls
    .map((call, index) => ({
      call,
      index,
    }))
    .filter(({ call }) => !call.id || !streamedIds.has(call.id));
  if (!missing.length) return msgs;

  let toolMessages = missing.map(({ call, index }) => {
    let message = {
      ...toolCallMessage(taskId, {
        id: call.id ?? null,
        name: call.name,
        input: call.args,
        ts: now,
      }),
      streaming: false,
    };
    let result = resultOf(call, index);
    return result ? withToolResult(message, result) : {
      ...message,
      status: '',
      resultUnavailableReason: 'not_reported_by_runner',
    };
  });
  let lastStreamingAgentIndex = msgs.findLastIndex(message => message.role === 'agent' && message.streaming);
  if (lastStreamingAgentIndex >= 0) msgs.splice(lastStreamingAgentIndex, 0, ...toolMessages);
  else msgs.push(...toolMessages);
  return msgs;
}

/**
 * A run the live model check stopped is not an ordinary answer: its agent message is marked stopped with the
 * reason. Mutates `messages`.
 *
 * @param {object[]} messages
 * @param {string} taskId
 * @param {object|null} parsedResult
 * @returns {boolean} the run was stopped
 */
export function markStoppedRun(messages, taskId, parsedResult) {
  let stop = parsedResult?.routeViolation ?? null;
  if (!stop) return false;
  let index = messages.findLastIndex(message => message.role === 'agent' && message.taskId === taskId);
  if (index >= 0) {
    messages[index] = {
      ...messages[index],
      status: 'stopped',
      stopReason: stop.reason ?? 'route_violation',
    };
  }
  return true;
}

/**
 * Close a cancelled run's open messages. Mutates nothing; returns the new list.
 * @param {object[]} messages
 * @param {string} taskId
 */
export function closeCancelledMessages(messages, taskId) {
  return messages.map((message) => {
    if (!message.streaming) return message;
    if (message.role === 'tool' && message.taskId === taskId) {
      return {
        ...message,
        status: '',
        resultUnavailableReason: 'cancelled',
        streaming: false,
      };
    }
    return {
      ...message,
      streaming: false,
    };
  });
}

/**
 * @param {string} taskId
 * @param {{chatId?: string|null, agent?: string|null, actor?: string|null}} [context]
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function cancelledEvent(taskId, { chatId = null, agent = null, actor = null } = {}) {
  return {
    key: `${taskId}|cancelled`,
    class: 'observed',
    kind: 'cancel',
    type: 'cancelled',
    source: actor ? 'owner' : 'agent-pool',
    taskId,
    agent,
    summary: actor ? `Cancelled by ${actor}` : 'Task cancelled',
    status: 'cancelled',
    details: {
      actor,
    },
    links: {
      taskId,
      chatId,
    },
  };
}
