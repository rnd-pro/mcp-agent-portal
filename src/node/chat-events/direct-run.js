// The chat events of a direct adapter run (POST /api/adapter/run with a chatId): the requested route, then the
// run's events in the Agent Pool contract (instruction source with the local-fallback mark, init report,
// models, route violation, sub-agents, compaction, retries). Journal sessions also settle the direct
// result here. A browser never supplies the contents of a tool card or an assistant turn.
import crypto from 'node:crypto';

import { guardRecord } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { routeRequestEvent } from './config-events.js';
import { applyRunEvent } from './run-events.js';
import { redactPayload } from './redaction.js';

/**
 * @param {object} result trusted adapter result
 * @returns {Record<string, any>[]}
 */
export function directMessages(result) {
  let blocks = Array.isArray(result.events) ? result.events : [];
  let tools = blocks.filter(block => block.type === 'tool_use').map(block => ({
    role: 'tool', name: block.name, input: redactPayload(block.input), result: redactPayload(block.result),
    ...(block.id ? { toolUseId: block.id } : {}),
  }));
  let text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
    || result.response || result.error;
  if (text) tools.push({ role: 'agent', text });
  return tools;
}

/**
 * The wait of a direct run for capacity, once it is over (a restart ends the request, and its wait with it). It never
 * throws: the caller holds an adapter by then.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {object} capacityWait
 */
export function appendDirectWait(stateGraph, chatId, capacityWait) {
  guardRecord('direct run', () => stateGraph.appendChatEvent(chatId, {
    key: `direct:${crypto.randomUUID()}|wait`,
    class: 'observed',
    kind: 'wait',
    type: 'run_wait',
    source: 'portal',
    summary: `Wait ended: ${capacityWait.phases.at(-1).reason}`,
    status: 'ended',
    ts: capacityWait.startedAt,
    updatedTs: capacityWait.endedAt,
    capacityWait,
    links: {
      chatId,
    },
  }));
}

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
 * @param {string} [run.runId] idempotent direct-run identity
 * @returns {number} events stored
 */
export function appendDirectRunEvents(stateGraph, chatId, {
  type,
  runEvents = [],
  routing = null,
  model = null,
  reasoningEffort = null,
  runId = crypto.randomUUID(),
  startedAt = Date.now(),
}) {
  let chat = chatId ? stateGraph.getChat(chatId) : null;
  if (!chat) return 0;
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
