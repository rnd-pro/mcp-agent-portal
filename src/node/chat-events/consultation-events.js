// A consultation answer as an event in the initiator's chat. Agent Pool `consult_peer` answers the Portal tool
// `request_consultation` with its structured result (consultation task, status, verdict, mode, route, tokens);
// the event carries those fields and nothing of the peer's response, which stays in the tool card. A refusal
// before the peer starts (limits, route, no initiator) and a failed peer (a route violation included) stay the
// failed tool result: the answer names no violation, only the consultation's status.
import { appendTaskChatEvent, chatOfTask, stateGraphOf } from './task-chat.js';

/**
 * @param {object} answer the `consult_peer` result
 * @param {{chatId: string, agent?: string|null, ts?: number}} context
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function consultationEvent(answer, { chatId, agent = null, ts = Date.now() }) {
  let result = answer?.structuredContent;
  if (!result?.taskId || result.refused) return null;
  let routing = result.routing ?? {};
  return {
    key: `consultation:${result.taskId}`,
    class: 'observed',
    kind: 'consultation',
    type: 'consultation',
    source: 'agent-pool',
    taskId: result.parentTaskId ?? null,
    agent,
    ts,
    summary: `Consultation (${result.mode ?? 'mode not reported'}): verdict ${result.verdict ?? 'not stated'}`,
    status: result.status ?? null,
    details: {
      consultationTask: String(result.taskId).slice(0, 8),
      verdict: result.verdict ?? null,
      mode: result.mode ?? null,
      provider: routing.provider ?? null,
      model: routing.model ?? null,
      tier: routing.tier ?? null,
      totalTokens: Number.isFinite(result.tokens) ? result.tokens : null,
    },
    links: {
      chatId,
    },
  };
}

/**
 * Record a consultation answer in the chat of the run that asked.
 * @param {object} answer
 * @param {object} options
 * @param {object|null} options.proxyManager
 * @param {string|null} options.parentTaskId the hub session's verified task
 * @param {string|null} [options.agent] the initiator's verified role
 * @param {object} [options.stateGraph]
 * @returns {Promise<object|null>} the stored event
 */
export async function recordConsultationAnswer(answer, { proxyManager, parentTaskId, agent = null, stateGraph = null, chatId: targetChatId = null }) {
  let result = answer?.structuredContent;
  if (!parentTaskId || !result?.taskId || result.parentTaskId !== parentTaskId) return null;
  let sg = await stateGraphOf(stateGraph ?? proxyManager?.stateGraph);
  let chatId = targetChatId ?? chatOfTask(proxyManager, sg, parentTaskId);
  if (!chatId) return null;
  let event = consultationEvent(answer, {
    chatId,
    agent: agent ?? sg.getChat(chatId)?.agent ?? null,
  });
  return event ? appendTaskChatEvent(proxyManager, sg, chatId, event) : null;
}
