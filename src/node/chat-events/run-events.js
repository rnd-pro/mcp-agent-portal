// Agent Pool task events (`notifications/task/event`, `data.type`) as chat changes: the streaming agent
// message, tool cards matched to their results by `tool_use_id`, system notes, and chat events for the run's
// init report, instructions, models, route checks, sub-agents, compaction and retries. Everything written is
// redacted here, before it is stored or sent.
import {
  compactRedacted,
  redactPayload,
  redactText,
} from './redaction.js';
import { waitEndedEvent, waitEvent } from './run-waits.js';
import { permissionDecisionEvent } from './permission-events.js';

/**
 * @typedef {object} StreamState
 * @property {string} phase
 * @property {string} [thinkingStatus]
 * @property {string} [lastToolName]
 */

/**
 * @typedef {object} RunEventChange
 * @property {boolean} changed the message list was changed
 * @property {{event: import('./chat-event.js').ChatEventInput, upsert?: boolean}[]} events
 */

/**
 * @param {string} taskId
 * @param {object} data
 * @param {string} name
 */
function eventKey(taskId, data, name) {
  return Number.isFinite(data?.seq) ? `${taskId}|pool:${data.seq}` : `${taskId}|${name}`;
}

/**
 * @param {unknown} value
 */
function list(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
}

function formatProviderProfile(profile = {}) {
  let provider = profile.provider || 'provider';
  let model = profile.model || 'default';
  return `${provider}/${model}`;
}

export function formatProviderFallbackMessage(event = {}) {
  let from = formatProviderProfile(event.from);
  let to = formatProviderProfile(event.to);
  let suffix = event.reason ? ` Reason: ${event.reason}` : '';
  return `Provider fallback: ${from} -> ${to}.${suffix}`;
}

export function summarizeToolResult(result) {
  if (result === undefined || result === null) return null;
  let value = typeof result === 'object'
    ? result.output ?? result.result ?? result.status ?? result
    : result;
  return compactRedacted(value);
}

export function missingToolResultReason(result) {
  if (result === undefined || result === null) return 'not_reported_by_runner';
  let value = typeof result === 'object' ? result.output ?? result.result ?? result.status : result;
  return String(value ?? '').trim() ? null : 'empty_result';
}

/**
 * A tool card of a call.
 * @param {string} taskId
 * @param {{id?: string|null, name: string, input: unknown, parentToolUseId?: string|null, ts?: number}} call
 * @returns {object} tool message scoped to this task and invocation
 */
export function toolCallMessage(taskId, call) {
  let input = call.input ?? {};
  return {
    role: 'tool',
    taskId,
    ...(call.id ? {
      toolUseId: call.id,
      key: `${taskId}|tool:${call.id}`,
    } : {}),
    name: call.name,
    input: redactPayload(input),
    inputChars: JSON.stringify(input).length,
    result: null,
    resultSummary: null,
    resultUnavailableReason: 'running',
    status: 'running',
    streaming: true,
    ...(call.parentToolUseId ? { parentToolUseId: call.parentToolUseId } : {}),
    ts: call.ts ?? Date.now(),
  };
}

/**
 * A tool card closed with its result.
 * @param {object} message
 * @param {{output: unknown, status?: string, permission?: object|null, ts?: number}} result
 * @returns {object} settled message with its original identity
 */
export function withToolResult(message, result) {
  let output = result.output ?? '';
  let reason = missingToolResultReason(output);
  return {
    ...message,
    result: redactPayload(output),
    resultSummary: summarizeToolResult(output),
    resultUnavailableReason: reason,
    status: result.status === 'error' ? 'error' : 'success',
    ...(result.permission ? {
      permission: {
        decision: result.permission.decision ?? null,
        source: result.permission.source ?? null,
      },
    } : {}),
    streaming: false,
    resultTs: result.ts ?? Date.now(),
  };
}

/**
 * Chat events for the event types that are not messages or tool cards.
 * @param {string} taskId
 * @param {object} data
 * @param {{agent?: string|null, chatId?: string|null}} context
 * @returns {{event: import('./chat-event.js').ChatEventInput, upsert?: boolean}[]}
 */
function runEventsOf(taskId, data, context) {
  let base = {
    taskId,
    agent: context.agent ?? null,
    ts: data.ts,
    links: {
      taskId,
      chatId: context.chatId ?? null,
    },
  };
  let build = {
    run_init: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, 'run_init'),
        class: 'observed',
        kind: 'context',
        type: 'run_init',
        source: 'claude-code',
        summary: `${data.model ?? 'model not reported'}: ${data.counts?.tools ?? 0} tools, ${data.counts?.skills ?? 0} skills, ${data.counts?.agents ?? 0} agents, ${data.counts?.mcpServers ?? 0} MCP servers available`,
        details: {
          model: data.model ?? null,
          permissionMode: data.permissionMode ?? null,
          version: data.version ?? null,
          tools: data.counts?.tools ?? 0,
          skills: data.counts?.skills ?? 0,
          agents: data.counts?.agents ?? 0,
          plugins: data.counts?.plugins ?? 0,
          mcpServers: data.counts?.mcpServers ?? 0,
          toolNames: list(data.names?.tools),
          skillNames: list(data.names?.skills),
          agentNames: list(data.names?.agents),
          pluginNames: list(data.names?.plugins),
          mcpServerNames: list(data.names?.mcpServers),
        },
      },
    }],
    run_instructions: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, 'run_instructions'),
        class: 'config',
        kind: 'context',
        type: 'run_instructions',
        source: 'agent-pool',
        summary: `Instructions passed: ${data.source ?? 'none'}${data.source === 'local-fallback' ? ' (local fallback, not from Team Memory)' : ''}`,
        status: data.source === 'local-fallback' ? 'fallback' : null,
        details: {
          instructionSource: data.source ?? null,
          localFallback: data.source === 'local-fallback',
          channel: data.channel ?? null,
          teamInstructionsChars: data.chars?.teamInstructions ?? 0,
          runContextChars: data.chars?.runContext ?? 0,
          systemPromptChars: data.chars?.systemPrompt ?? 0,
          resumed: Boolean(data.resumed),
          appliedConfirmed: false,
        },
      },
    }],
    model_observed: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, `model:${data.thread}:${data.model}`),
        class: 'observed',
        kind: 'model',
        type: data.previous ? 'model_changed' : 'model_observed',
        source: 'claude-code',
        summary: data.previous ? `${data.previous} -> ${data.model}` : String(data.model ?? ''),
        status: data.requested && data.model !== data.requested ? 'differs' : null,
        details: {
          model: data.model ?? null,
          previous: data.previous ?? null,
          thread: data.thread ?? 'main',
          requested: data.requested ?? null,
          matchesRequested: data.requested ? data.model === data.requested : null,
          reason: 'not reported by the runner',
        },
      },
    }],
    runner_warning: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, 'runner_warning'),
        class: 'observed',
        kind: 'run',
        type: 'runner_warning',
        source: 'agent-pool',
        summary: compactRedacted(data.content),
        status: 'warning',
      },
    }],
    route_violation: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, `route_violation:${data.attempt ?? 1}`),
        class: 'observed',
        kind: 'route',
        type: 'route_violation',
        source: 'agent-pool',
        summary: data.message ?? 'The run used a model outside its route.',
        status: data.stopped ? 'stopped' : 'flagged',
        details: {
          reason: data.reason ?? null,
          requested: data.requested ?? null,
          actual: list(data.actual),
          stopped: Boolean(data.stopped),
          failed: Boolean(data.failed),
          attempt: data.attempt ?? null,
        },
      },
    }],
    route_refused: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, `route_refused:${data.attempt ?? 1}`),
        class: 'observed',
        kind: 'route',
        type: 'route_refused',
        source: 'agent-pool',
        summary: data.message ?? 'The route was refused before the run started.',
        status: 'refused',
        details: {
          reason: data.reason ?? null,
          attempt: data.attempt ?? null,
        },
      },
    }],
    subagent: () => [{
      upsert: true,
      event: {
        ...base,
        key: `${taskId}|subagent:${data.task_id ?? data.tool_use_id ?? data.seq}`,
        class: 'observed',
        kind: 'subagent',
        type: 'subagent',
        source: 'claude-code',
        summary: `${data.subagent_type ?? 'sub-agent'}: ${data.status ?? 'reported'}`,
        status: data.status ?? null,
        details: {
          subagentType: data.subagent_type ?? null,
          description: data.description ?? null,
          toolUseId: data.tool_use_id ?? null,
          totalTokens: data.usage?.totalTokens ?? null,
          toolUses: data.usage?.toolUses ?? null,
          durationMs: data.usage?.durationMs ?? null,
        },
      },
    }],
    compaction: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, 'compaction'),
        class: 'observed',
        kind: 'compaction',
        type: 'compaction',
        source: 'claude-code',
        summary: `Context compacted${data.trigger ? ` (${data.trigger})` : ''}`,
        details: {
          trigger: data.trigger ?? null,
          preTokens: data.preTokens ?? null,
        },
      },
    }],
    rate_limit: () => [{
      event: {
        ...base,
        key: eventKey(taskId, data, `rate_limit:${data.status}:${data.rateLimitType}`),
        class: 'observed',
        kind: 'quota',
        type: 'rate_limit',
        source: 'claude-code',
        summary: `Rate limit ${data.status ?? 'reported'}${data.rateLimitType ? ` (${data.rateLimitType})` : ''}`,
        status: data.status === 'allowed' ? null : data.status === 'rejected' ? 'rejected' : 'warning',
        details: {
          limitStatus: data.status ?? null,
          rateLimitType: data.rateLimitType ?? null,
          resetsAt: Number.isFinite(data.resetsAt) ? new Date(data.resetsAt * 1000).toISOString() : null,
          overageStatus: data.overageStatus ?? null,
          usingOverage: data.usingOverage ?? null,
        },
      },
    }],
    api_retry: () => [{
      upsert: true,
      event: {
        ...base,
        key: `${taskId}|api_retry`,
        class: 'observed',
        kind: 'retry',
        type: 'api_retry',
        source: 'claude-code',
        summary: `Request retried, attempt ${data.attempt ?? '?'}${data.maxRetries ? ` of ${data.maxRetries}` : ''}`,
        details: {
          attempt: data.attempt ?? null,
          maxRetries: data.maxRetries ?? null,
          errorStatus: data.errorStatus ?? null,
          retryDelayMs: data.retryDelayMs ?? null,
          error: data.error ?? null,
        },
      },
    }],
  };
  return build[data.type]?.() ?? [];
}

/**
 * Apply one Agent Pool task event to a chat's messages (mutates `msgs` and `state`).
 *
 * @param {object[]} msgs
 * @param {string} taskId
 * @param {object} data
 * @param {StreamState} state
 * @param {{agent?: string|null, chatId?: string|null}} [context]
 * @returns {RunEventChange}
 */
export function applyRunEvent(msgs, taskId, data, state, context = {}) {
  let ts = Number.isFinite(data.ts) ? data.ts : Date.now();
  let change = {
    changed: false,
    events: [],
  };
  let parent = data.parent_tool_use_id ?? null;

  if (data.type === 'message' && data.role === 'system') {
    state.phase = 'thinking';
    state.thinkingStatus = compactRedacted(data.content ?? '');
    let wait = waitEvent(taskId, data, state, context, ts);
    if (wait) change.events.push(wait);
    return change;
  }
  if (state.wait) change.events.push(waitEndedEvent(taskId, state, context));

  if (data.type === 'message' && data.role === 'assistant' && parent) {
    // A native sub-agent's text is its report to the main thread: an event, not part of the answer.
    let text = data.content ?? data.text ?? '';
    if (!text) return change;
    change.events.push({
      event: {
        key: eventKey(taskId, data, `subagent_text:${parent}:${text.length}`),
        class: 'observed',
        kind: 'subagent',
        type: 'subagent_text',
        source: 'claude-code',
        taskId,
        agent: context.agent ?? null,
        ts,
        summary: text,
        details: {
          parentToolUseId: parent,
          chars: text.length,
        },
      },
    });
    return change;
  }

  if (data.type === 'message' && data.role === 'assistant') {
    let text = data.content ?? data.text ?? '';
    if (!text) return change;
    state.phase = 'responding';
    let lastIdx = msgs.length - 1;
    let last = lastIdx >= 0 ? msgs[lastIdx] : null;
    if (last && last.role === 'agent' && last.streaming && last.taskId === taskId) {
      // Cumulative CLI delivery replaces the streaming message's text.
      msgs[lastIdx] = {
        ...last,
        text,
        taskId,
      };
    } else {
      msgs.push({
        role: 'agent',
        text,
        taskId,
        streaming: true,
        ts,
      });
    }
    change.changed = true;
    return change;
  }

  if (data.type === 'tool_use') {
    let toolName = data.name ?? data.tool_name ?? data.toolCall?.name ?? data.tool_call?.name ?? data.function?.name ?? data.part?.name ?? data.part?.tool ?? 'unknown';
    let input = data.parameters ?? data.arguments ?? data.toolCall?.arguments ?? data.tool_call?.arguments ?? data.part?.parameters ?? data.part?.state?.input ?? {};
    let id = data.id ?? data.tool_use_id ?? data.tool_id ?? data.call_id ?? null;
    if (id && msgs.some(message => message?.role === 'tool' && message.taskId === taskId && message.toolUseId === id)) return change;
    state.phase = 'tool';
    state.lastToolName = toolName;
    msgs.push(toolCallMessage(taskId, {
      id,
      name: toolName,
      input,
      parentToolUseId: parent,
      ts,
    }));
    change.changed = true;
    return change;
  }

  if (data.type === 'tool_result') {
    state.phase = 'responding';
    let id = data.tool_use_id ?? data.tool_id ?? data.call_id ?? null;
    let index = id
      ? msgs.findLastIndex(message => message?.role === 'tool' && message.taskId === taskId && message.toolUseId === id)
      : msgs.findLastIndex(message => message?.role === 'tool' && message.taskId === taskId && message.streaming);
    if (index < 0) return change;
    msgs[index] = withToolResult(msgs[index], {
      output: data.output ?? '',
      status: data.status,
      permission: data.permission ?? null,
      ts,
    });
    let decision = permissionDecisionEvent(taskId, data, msgs[index].name ?? null, context, ts);
    if (decision) change.events.push(decision);
    change.changed = true;
    return change;
  }

  if (data.type === 'error') {
    let errText = data.message ?? data.error ?? JSON.stringify(data);
    msgs.push({
      role: 'system',
      text: `Error: ${redactText(errText)}`,
      taskId,
      source: 'agent-pool',
      ts,
    });
    change.changed = true;
    return change;
  }

  if (data.type === 'provider_fallback') {
    let text = redactText(formatProviderFallbackMessage(data));
    state.phase = 'thinking';
    state.thinkingStatus = text;
    msgs.push({
      role: 'system',
      text,
      taskId,
      source: 'agent-pool',
      ts,
    });
    change.changed = true;
    return change;
  }

  change.events.push(...runEventsOf(taskId, data, context));
  return change;
}
