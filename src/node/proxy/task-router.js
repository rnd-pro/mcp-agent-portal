import { getStateGraph } from '../state-graph.js';
import { validSessionId } from '../session-id.js';
import { fetchTaskResult } from './mcp-helpers.js';
import { extractFinalAgentResponse } from './task-router-text.js';
import { runUsage, runCost, reportedEstimate } from './task-usage.js';
import { TASK_RECORD_TTL_MS, scheduleTaskRecordPurge, scheduleUnrefTimer } from './task-record-purge.js';
import { findChatForTask, replayTaskNotifications, streamMetaDelta } from './task-router-stream.js';
import { applyRunEvent } from '../chat-events/run-events.js';
import { persistProjectTransactions, updateDelegationLink } from './task-router-persist.js';
import { compactRedacted, redactPayload, redactText } from '../chat-events/redaction.js';
import { waitEndedEvent } from '../chat-events/run-waits.js';
import {
  cancelledEvent,
  closeCancelledMessages,
  markStoppedRun,
  mergeRunToolMessages,
} from '../chat-events/run-result.js';

export { extractFinalAgentResponse, runUsage, runCost, reportedEstimate };
export { formatProviderFallbackMessage } from '../chat-events/run-events.js';

function eventTimestamp(event = {}) {
  return event.ts ?? event.timestamp ?? event.time ?? event.createdAt ?? Date.now();
}

function copyDefined(target, source, keys) {
  for (let key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

const TERMINAL_TYPES = new Set(['done', 'error', 'cancelled', 'lost']);
const TASK_EVENT_CACHE_LIMIT = 200;
const ROUTE_EVENT_TYPES = new Set(['route_refused', 'route_violation']);

export function isTerminalTaskNotificationType(type) {
  return TERMINAL_TYPES.has(type);
}

function terminalStatusForType(type) {
  if (type === 'done') return 'done';
  if (type === 'error') return 'error';
  if (type === 'cancelled') return 'cancelled';
  if (type === 'lost') return 'lost';
  return null;
}

/** Routes task notifications from child servers to WebSocket subscribers. */
export class TaskRouter {
  /**
   * @param {object} mcpProxy - Reference to the main proxy manager
   */
  constructor(mcpProxy) {
    this.mcpProxy = mcpProxy;
    /** @type {Map<string, object[]>} taskId → cached notifications before subscription */
    this.pendingNotifications = new Map();
    /** @type {Map<string, object>} taskId → streaming state for live message building */
    this._streamState = new Map();
  }

  /**
   * Apply a streaming event to the chat on the server (src/node/chat-events/run-events.js) and return a
   * meta-delta for the WebSocket broadcast (lightweight, no content).
   *
   * @param {string} chatId
   * @param {string} taskId
   * @param {object} data - Raw event from agent-pool
   * @returns {object|null} Meta-delta for WS broadcast
   */
  _appendEventToChat(chatId, taskId, data) {
    let sg = this._getStateGraph();
    let chat = sg.getChat(chatId);
    if (!chat) return null;

    let msgs = chat.messages || [];
    let state = this._streamState.get(taskId) || { phase: 'thinking' };
    let change = applyRunEvent(msgs, taskId, data, state, {
      agent: chat.agent ?? null,
      chatId,
    });
    this._streamState.set(taskId, state);

    if (change.changed) {
      sg.replaceChatMessages(chatId, msgs);
    }
    for (let { event, upsert } of change.events) {
      sg.appendChatEvent(chatId, event, { upsert });
    }
    return streamMetaDelta(this, chatId, taskId);
  }

  _getStateGraph() {
    return this.mcpProxy?.stateGraph || getStateGraph();
  }

  /**
   * @param {object} notification
   */
  route(notification) {
    let { taskId, type, data } = notification.params || {};
    if (!taskId) return;

    let sg = this._getStateGraph();
    let meta = data?.meta;
    // Agent Pool numbers a task's events: one seen before (a replay of cached notifications, a reconnect) is
    // neither cached nor written to the chat again.
    let replayed = type === 'event' && Number.isFinite(data?.seq)
      && Number(sg.get(`tasks/${taskId}`)?.lastSeq) >= data.seq;

    // Cache ALL events in StateGraph for delta sync and recovery
    if (type === 'event' && data && !replayed) {
      try {
        // Compact event summary for a bounded task event tail.
        let summary = {
          type: data.type ?? 'unknown',
          ts: eventTimestamp(data),
        };
        copyDefined(summary, data, [
          'id',
          'tool_id',
          'tool_use_id',
          'call_id',
          'durationMs',
          'elapsedMs',
          'duration_ms',
          'elapsed_ms',
          'startedAt',
          'completedAt',
        ]);
        if (data.toolCall?.id && summary.id === undefined) summary.id = data.toolCall.id;
        if (data.tool_call?.id && summary.id === undefined) summary.id = data.tool_call.id;
        if (data.part?.id && summary.id === undefined) summary.id = data.part.id;
        if (Number.isFinite(data.seq)) summary.seq = data.seq;
        if (data.role) summary.role = data.role;
        let name = data.name
          ?? data.tool_name
          ?? data.toolCall?.name
          ?? data.tool_call?.name
          ?? data.function?.name
          ?? data.part?.name
          ?? data.part?.tool;
        if (name) summary.name = name;
        if (data.content && typeof data.content === 'string') {
          summary.content = compactRedacted(data.content);
        }
        let args = data.arguments
          ?? data.parameters
          ?? data.input
          ?? data.toolCall?.arguments
          ?? data.tool_call?.arguments
          ?? data.part?.parameters
          ?? data.part?.state?.input;
        if (args) summary.arguments = redactPayload(args);
        if (data.output) summary.output = compactRedacted(data.output);
        if (data.status) summary.status = data.status;
        if (ROUTE_EVENT_TYPES.has(data.type)) {
          copyDefined(summary, data, [
            'reason',
            'requested',
            'actual',
            'stopped',
            'failed',
            'attempt',
          ]);
          if (data.message) summary.message = compactRedacted(data.message);
        }
        if (data.type === 'provider_fallback') {
          if (data.from) summary.from = data.from;
          if (data.to) summary.to = data.to;
          if (data.reason) summary.reason = data.reason;
          if (data.resourceGroup) summary.resourceGroup = data.resourceGroup;
          if (data.attempt) summary.attempt = data.attempt;
          if (data.total) summary.total = data.total;
        }

        let task = sg.get(`tasks/${taskId}`);
        let events = Array.isArray(task?.events) ? task.events : [];
        let eventCount = Number.isFinite(task?.eventCount) ? task.eventCount + 1 : events.length + 1;
        sg.merge(`tasks/${taskId}`, {
          events: [...events, summary].slice(-TASK_EVENT_CACHE_LIMIT),
          eventCount,
          lastEventAt: summary.ts,
          ...(Number.isFinite(data.seq) ? { lastSeq: data.seq } : {}),
        }, 'task-event');
      } catch (err) {
        // Non-critical: event caching failure shouldn't break routing
        console.warn(`[TaskNotify] Event cache failed for ${taskId}:`, err.message);
      }
    }

    let sessionId = validSessionId(data?.sessionId);
    let sessionReport = type === 'session' && sessionId;
    if ((meta || isTerminalTaskNotificationType(type) || sessionReport) && type !== 'event') {
      let taskUpdate = {
        ...(meta || {}),
        type,
        updatedAt: Date.now(),
        ...(sessionReport ? { sessionId } : {}),
      };

      if (isTerminalTaskNotificationType(type)) {
        taskUpdate.status = terminalStatusForType(type);
        taskUpdate.completedAt = taskUpdate.completedAt || Date.now();
        scheduleTaskRecordPurge(sg, taskId, TASK_RECORD_TTL_MS);
      }
      let ops = [{ op: 'merge', path: `tasks/${taskId}`, value: taskUpdate }];
      try { sg.commit(ops, `agent-pool:${type}`); } catch (err) {
        console.error(`[TaskNotify] StateGraph commit failed for ${taskId}:`, err.message);
      }
    }

    let chatWsServer = this.mcpProxy.chatWsServer;
    let chatId = chatWsServer?.taskChatMap.get(taskId) ?? data?.meta?.chatId ?? findChatForTask(this, taskId);
    if (sessionReport && chatId) sg.updateChatSession(chatId, sessionId);

    // ── Phase 1: Atomically update chat.messages[] on server ──
    let metaDelta = null;
    if (type === 'event' && data && chatId) {
      metaDelta = replayed ? streamMetaDelta(this, chatId, taskId) : this._appendEventToChat(chatId, taskId, data);
    }

    let clients = chatWsServer ? chatWsServer.chatSubscriptions.get(taskId) : null;

    if (!clients || clients.size === 0) {
      if (!this.pendingNotifications.has(taskId)) {
        this.pendingNotifications.set(taskId, []);
        scheduleUnrefTimer(() => this.pendingNotifications.delete(taskId), 5000);
      }
      this.pendingNotifications.get(taskId).push(notification);

      if (isTerminalTaskNotificationType(type)) {
        if (chatId) {
          if (chatWsServer) chatWsServer.taskChatMap.delete(taskId);
          this._endStreamState(chatId, taskId);
          if (type === 'cancelled') {
            this._finalizeCancelledTask(chatId, taskId, chatWsServer);
            return;
          }
          fetchTaskResult(this.mcpProxy, taskId).then(result => {
            let text = result.content?.[0]?.text ?? '';
            let jsonStr = result.content?.find(c => c.text?.startsWith('__RESULT_JSON__:'))?.text;
            let parsedResult = jsonStr ? JSON.parse(jsonStr.substring(16)) : null;
            this._persistFinalTaskResult(chatId, taskId, text, data?.meta?.startedAt, parsedResult);
            this._getStateGraph().updateChatTask(chatId, null, { expectedTaskId: taskId });
          }).catch(err => {
            console.error(`[TaskRouter] Failed to fetch final task result:`, err.message);
            this._getStateGraph().updateChatTask(chatId, null, { expectedTaskId: taskId });
          });
        }
      }
      return;
    }

    if (isTerminalTaskNotificationType(type)) {
      if (type === 'cancelled') {
        if (chatId) chatWsServer.taskChatMap.delete(taskId);
        this._endStreamState(chatId, taskId);
        this._finalizeCancelledTask(chatId, taskId, chatWsServer);
        return;
      }

      // Clean up streaming state
      this._endStreamState(chatId, taskId);

      let method = type === 'done' ? 'chat.done' : 'chat.error';
      fetchTaskResult(this.mcpProxy, taskId).then(result => {
        let text = result.content?.[0]?.text ?? '';
        let jsonStr = result.content?.find(c => c.text?.startsWith('__RESULT_JSON__:'))?.text;
        let parsedResult = jsonStr ? JSON.parse(jsonStr.substring(16)) : null;

        if (chatId) {
          this._persistFinalTaskResult(chatId, taskId, text, data?.meta?.startedAt, parsedResult);
          this._getStateGraph().updateChatTask(chatId, null, { expectedTaskId: taskId });
        }
        if (chatWsServer) {
          chatWsServer.broadcastTaskEvent(taskId, method, { taskId, chatId });
        }
      }).catch(err => {
        console.error(`[TaskRouter] Failed to fetch final task result:`, err.message);
        if (chatId) this._getStateGraph().updateChatTask(chatId, null, { expectedTaskId: taskId });
        if (chatWsServer) {
          chatWsServer.broadcastTaskEvent(taskId, 'chat.error', {
            taskId,
            chatId,
            error: 'Failed to fetch final task result',
          });
        }
      }).finally(() => {
        if (chatId) chatWsServer.taskChatMap.delete(taskId);
        if (chatWsServer) chatWsServer.unsubscribe(taskId);
      });
    } else {
      // ── Phase 2: Send only meta-delta, NOT raw event data ──
      if (chatWsServer && metaDelta) {
        chatWsServer.broadcastTaskEvent(taskId, 'chat.meta', metaDelta);
      }
    }
  }

  /**
   * Forget a task's stream state at its end; a wait still open is closed in the chat.
   * @param {string|null} chatId
   * @param {string} taskId
   */
  _endStreamState(chatId, taskId) {
    let state = this._streamState.get(taskId);
    this._streamState.delete(taskId);
    if (!state?.wait || !chatId) return;
    let { event, upsert } = waitEndedEvent(taskId, state, {
      chatId,
    });
    this._getStateGraph().appendChatEvent(chatId, event, { upsert });
  }

  replayCachedNotifications(taskId) {
    replayTaskNotifications(this, taskId, isTerminalTaskNotificationType);
  }

  _finalizeCancelledTask(chatId, taskId, chatWsServer = this.mcpProxy.chatWsServer) {
    if (chatWsServer) {
      chatWsServer.broadcastTaskEvent(taskId, 'chat.error', {
        taskId,
        chatId,
        status: 'cancelled',
        error: 'Task cancelled',
      });
      chatWsServer.unsubscribe(taskId);
    }

    if (!chatId) return;

    let sg = this._getStateGraph();
    let chat = sg.getChat(chatId);
    if (chat) {
      sg.replaceChatMessages(chatId, closeCancelledMessages(chat.messages || [], taskId));
      sg.appendChatEvent(chatId, cancelledEvent(taskId, {
        chatId,
        agent: chat.agent ?? null,
      }));
    }
    sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
    sg.updateChat(chatId, { lastTaskStatus: 'cancelled' });
    if (chat) updateDelegationLink(this, chat, 'cancelled');
    this.mcpProxy.broadcastMonitor?.({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.updated', value: chatId } });
  }

  persistFinalTaskResult(chatId, taskId, text, startedAt, parsedResult) {
    this._persistFinalTaskResult(chatId, taskId, text, startedAt, parsedResult);
  }

  /**
   * @param {string} chatId 
   * @param {string} taskId
   * @param {string} text
   * @param {number} startedAt
   * @param {object} parsedResult
   */
  _persistFinalTaskResult(chatId, taskId, text, startedAt, parsedResult) {
    let sg = this._getStateGraph();
    let chat = sg.getChat(chatId);
    if (!chat) return;

    let msgs = [...(chat.messages || [])];
    

    msgs = msgs.filter(m => 
      !(m.role === 'system' && (m.text.startsWith('Waiting') || m.text.startsWith('Done')))
      && !(m.role === 'thinking' && !m.done)
    );

    msgs = mergeRunToolMessages(msgs, taskId, parsedResult);

    let meta = {};
    if (text) {
      let body = extractFinalAgentResponse(text);
      let lastAgentIndex = msgs.findLastIndex(m => m.role === 'agent' && m.taskId === taskId);
      let lastAgent = lastAgentIndex >= 0 ? msgs[lastAgentIndex] : [...msgs].reverse().find(m => m.role === 'agent');
      if (lastAgent?.taskId === taskId && body) {
        msgs[lastAgentIndex] = {
          ...lastAgent,
          text: body,
          taskId,
          streaming: false,
        };
      } else if (!lastAgent || !lastAgent.streaming) {
        msgs.push({ role: 'agent', text: body, taskId, streaming: false, ts: Date.now() });
      } else {
        lastAgent.text = body || lastAgent.text;
        lastAgent.taskId = taskId;
        lastAgent.streaming = false;
      }

      let modeMatch = text.match(/- Mode:\s*(.+)/i);
      if (modeMatch) meta.mode = modeMatch[1].trim();
      let footerText = parsedResult ? '' : text;
      let exitMatch = footerText.match(/- Exit code:\s*(\d+)/i);
      if (Number.isInteger(parsedResult?.exitCode)) meta.exitCode = parsedResult.exitCode;
      else if (exitMatch) meta.exitCode = parseInt(exitMatch[1], 10);
      let toolsMatch = footerText.match(/## Tools Used \((\d+)\)/i);
      if (Array.isArray(parsedResult?.toolCalls)) meta.tools = parsedResult.toolCalls.length;
      else if (toolsMatch) meta.tools = parseInt(toolsMatch[1], 10);
      let tokensMatch = footerText.match(/- Tokens:\s*(\d+)/i);
      if (tokensMatch) meta.tokens = parseInt(tokensMatch[1], 10);
      let estimate = parsedResult ? runCost(parsedResult.stats) : reportedEstimate(text);
      if (estimate !== null) meta.cost = estimate;
      let errorsMatch = text.match(/## Errors\n+([\s\S]*?)(?=\n+##|$)/i);
      if (errorsMatch) meta.errors = errorsMatch[1].trim();
      let failureBody = extractFinalAgentResponse(text);
      if (/^## (?:\[ERR\]|⚠️)?\s*Agent Failed/i.test(failureBody)) meta.errors = failureBody;
    }

    let sessionId = validSessionId(parsedResult?.sessionId);
    if (sessionId) {
      meta.sessionId = sessionId;
      sg.updateChatSession(chatId, sessionId);
    }

    // Persist the run-level token total onto the task record so the workflow board can aggregate it
    // onto the card's run (the chat meta is ephemeral). Prefer the structured runner stats the agent
    // pool reports (result.stats.tokens.total / total_tokens); fall back to the parsed summary line.
    // The breakdown (input, output, cache, sub-agents) and cost ride along when the runner reports them.
    let runTokens = parsedResult?.stats?.tokens?.total
      ?? parsedResult?.stats?.total_tokens
      ?? meta.tokens
      ?? null;
    if (Number.isFinite(Number(runTokens)) && Number(runTokens) >= 0) {
      if (meta.tokens == null) meta.tokens = Math.floor(Number(runTokens));
      let usage = runUsage(parsedResult?.stats);
      let cost = runCost(parsedResult?.stats);
      try {
        sg.merge(`tasks/${taskId}`, {
          tokens: Math.floor(Number(runTokens)),
          ...(usage ? { usage } : {}),
          ...(cost !== null ? { cost } : {}),
        });
      } catch { /* best effort */ }
    }
    // The models the run used compared with its route (Agent Pool's observed-model check; a run stopped
    // on an unauthorized model has no stats), and a suspension the run reached (an owner pause).
    let routeCheck = parsedResult?.stats?.routeCheck ?? parsedResult?.routeCheck;
    let suspended = parsedResult?.suspended ?? null;
    let effortCheck = parsedResult?.effortCheck ?? parsedResult?.stats?.effortCheck ?? null;
    if (effortCheck?.requested || effortCheck?.effective) {
      try {
        sg.merge(`tasks/${taskId}`, { effortCheck });
      } catch { /* best effort */ }
    }
    if (routeCheck?.checked || suspended) {
      try {
        sg.merge(`tasks/${taskId}`, {
          ...(routeCheck?.checked ? { routeCheck } : {}),
          ...(suspended ? {
            suspended: {
              ...suspended,
              sessionId: parsedResult.sessionId ?? null,
            },
          } : {}),
        });
      } catch { /* best effort */ }
    }

    // The models the run reported (observed), beside the route's model (requested), for the summary chips.
    let observed = parsedResult?.stats?.observed ?? null;
    let effectiveModel = observed?.mainModels?.at?.(-1) ?? observed?.initModel ?? null;
    if (effectiveModel) meta.model = effectiveModel;
    if (routeCheck?.requested) meta.requestedModel = routeCheck.requested;
    if (effortCheck?.effective) meta.effectiveEffort = effortCheck.effective;
    if (effortCheck?.requested) meta.requestedEffort = effortCheck.requested;
    if (meta.errors) meta.errors = redactText(meta.errors);
    let stopped = markStoppedRun(msgs, taskId, parsedResult);
    if (stopped) meta.stopped = parsedResult.routeViolation.reason ?? 'route_violation';

    let elapsedSec = startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
    let thinkingIndex = msgs.findLastIndex(m => m.role === 'thinking' && m.taskId === taskId && m.done);
    let thinkingMessage = {
      role: 'thinking',
      taskId,
      elapsed: elapsedSec,
      done: true,
      meta: Object.keys(meta).length > 0 ? meta : null,
      ts: Date.now(),
    };
    if (thinkingIndex >= 0) {
      msgs[thinkingIndex] = thinkingMessage;
    } else {
      msgs.push(thinkingMessage);
    }

    // Finalize all streaming flags
    msgs = msgs.map(m => m.streaming ? { ...m, streaming: false } : m);

    sg.replaceChatMessages(chatId, msgs);
    persistProjectTransactions(this, chat, taskId, text, parsedResult);
    sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
    

    let lastTaskStatus = 'done';
    if (stopped || (meta.exitCode !== undefined && meta.exitCode !== 0)) {
      lastTaskStatus = 'error';
    }
    sg.updateChat(chatId, { lastTaskStatus });
    updateDelegationLink(this, chat, lastTaskStatus);

    this.mcpProxy.broadcastMonitor({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.updated', value: chatId } });
  }

}

export default TaskRouter;
