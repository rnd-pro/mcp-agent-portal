// The chat events of a direct adapter run (POST /api/adapter/run with a chatId): the requested route, then the
// run's events in the Agent Pool contract (instruction source with the local-fallback mark, init report,
// models, route violation, sub-agents, compaction, retries). Messages and tool cards stay with the client,
// which saves them through PUT /api/chats/messages; the merge keeps these events.
import crypto from 'node:crypto';

import { routeRequestEvent } from './config-events.js';
import { applyRunEvent } from './run-events.js';

/**
 * @param {object} stateGraph
 * @param {string|null|undefined} chatId
 * @param {object} run
 * @param {string} run.type adapter type
 * @param {object[]} [run.runEvents] the adapter's events (adapters/claude.js)
 * @param {object|null} [run.routing] the route the adapter pool resolved
 * @param {string|null} [run.model] the requested model
 * @param {string|null} [run.reasoningEffort] the requested effort
 * @param {number} [run.startedAt]
 * @returns {number} events stored
 */
export function appendDirectRunEvents(stateGraph, chatId, {
  type,
  runEvents = [],
  routing = null,
  model = null,
  reasoningEffort = null,
  startedAt = Date.now(),
}) {
  let chat = chatId ? stateGraph.getChat(chatId) : null;
  if (!chat) return 0;
  let runId = crypto.randomUUID();
  let agent = chat.agent ?? null;
  let local = event => ({
    ...event,
    taskId: null,
    links: {
      chatId,
    },
  });
  let stored = 0;
  let route = routeRequestEvent({
    route: routing,
    provider: type,
    model,
    reasoningEffort,
    agent_slug: agent,
  }, {
    chatId,
    at: startedAt,
  });
  if (stateGraph.appendChatEvent(chatId, local({
    ...route,
    key: `direct:${runId}|route`,
    ts: startedAt,
  }))) stored += 1;

  let state = { phase: 'thinking' };
  let endedAt = Date.now();
  runEvents.forEach((data, index) => {
    let change = applyRunEvent([], `direct:${runId}`, {
      ...data,
      seq: index + 1,
      ts: endedAt,
    }, state, {
      agent,
      chatId,
    });
    for (let { event, upsert } of change.events) {
      if (stateGraph.appendChatEvent(chatId, local(event), { upsert })) stored += 1;
    }
  });
  return stored;
}
