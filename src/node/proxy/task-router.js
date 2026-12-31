import { extractChatTitleFromAgentText } from 'symbiote-ui/chat/chat-title.js';
import { portalCycleEnabled } from '../ops/isolation.js';
import { getStateGraph } from '../state-graph.js';
import { exitEvidence, recoveryFinal, resumeEvidence } from '../orchestration/run-recovery.js';
import { validSessionId } from '../session-id.js';
import { fetchTaskResult } from './mcp-helpers.js';
import { noteMissingConversation } from './missing-conversation.js';
import { endedRunAnswer, extractFinalAgentResponse } from './task-router-text.js';
import { recordContextWindow, recordSessionSize } from '../resource-policy/context-budget.js';
import { runUsage, runCost, reportedEstimate } from './task-usage.js';
import { scheduleTaskRecordPurge, scheduleUnrefTimer } from './task-record-purge.js';
import { findChatForTask, replayTaskNotifications, streamMetaDelta, taskEventSummary } from './task-router-stream.js';
import { applyRunEvent } from '../chat-events/run-events.js';
import { persistProjectTransactions, updateDelegationLink } from './task-router-persist.js';
import { redactText } from '../chat-events/redaction.js';
import { guardRecord } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { isCriticalError } from '../../../packages/agent-pool-mcp/src/runner/critical-errors.js';
import { openRunWait, waitEndedEvent } from '../chat-events/run-waits.js';
import {
  cancelledEvent,
  closeCancelledMessages,
  markStoppedRun,
  mergeRunToolMessages,
} from '../chat-events/run-result.js';

export { extractFinalAgentResponse, runUsage, runCost, reportedEstimate };
export { formatProviderFallbackMessage } from '../chat-events/run-events.js';

const TERMINAL_TYPES = new Set(['done', 'error', 'cancelled', 'lost']);
const TASK_EVENT_CACHE_LIMIT = 200;
const DEFAULT_CHAT_NAMES = new Set(['', 'New Chat', 'Новый чат', 'Nuevo chat']);

function isDefaultChatName(name) {
  let value = String(name ?? '').trim();
  return DEFAULT_CHAT_NAMES.has(value) || value.endsWith(' — Chat');
}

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

/** @param {object} proxy @param {string} taskId @param {string} type the end Agent Pool reported */
async function settledResult(proxy, taskId, type) {
  let structured = portalCycleEnabled();
  let report = await fetchTaskResult(proxy, taskId, { structured });
  if (structured) {
    let record = report.structuredContent;
    if (record?.schema !== 'portal-session/v1' || record.taskId !== taskId
      || !['done', 'error'].includes(record.status) || !record.result) {
      throw new Error('No verified settlement for this task.');
    }
    let parsedResult = { ...record.result, status: record.status, mode: record.mode };
    let text = record.status === 'error' ? redactText(record.error || parsedResult.errors?.join('\n') || '')
      : parsedResult.response ?? '';
    return { text, parsedResult, structured };
  }
  let text = report.content?.[0]?.text ?? '';
  let payload = report.content?.find(item => item.text?.startsWith('__RESULT_JSON__:'))?.text;
  let parsedResult = { ...(payload ? JSON.parse(payload.substring(16)) : {}), status: type === 'done' ? 'done' : 'error' };
  return { text, parsedResult, structured };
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
    let chat = sg.readWorkingChat(chatId);
    if (!chat) return null;

    let msgs = [...(chat.messages || [])];
    let state = this._streamState.get(taskId) || {
      phase: 'thinking',
      wait: openRunWait(msgs, taskId),
    };
    let change = applyRunEvent(msgs, taskId, data, state, {
      agent: chat.agent ?? null,
      chatId,
    });
    this._streamState.set(taskId, state);

    if (change.changed) {
      sg.replaceChatMessages(chatId, msgs);
    }
    for (let { event, upsert } of change.events) {
      let append = () => sg.appendChatEvent(chatId, event, { upsert });
      if (event.type === 'run_wait') guardRecord('run wait', append);
      else append();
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
    let chatWsServer = this.mcpProxy.chatWsServer;
    let chatId = chatWsServer?.taskChatMap.get(taskId) ?? meta?.chatId ?? findChatForTask(this, taskId);
    if (chatId && sg.sessionSettled?.(chatId, taskId)) return;
    // Agent Pool numbers a task's events: one seen before (a replay of cached notifications, a reconnect) is
    // neither cached nor written to the chat again.
    let replayed = type === 'event' && Number.isFinite(data?.seq)
      && Number(sg.get(`tasks/${taskId}`)?.lastSeq) >= data.seq;

    // Cache ALL events in StateGraph for delta sync and recovery
    if (type === 'event' && data && !replayed) {
      try {
        let summary = taskEventSummary(data);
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
    let previous = sg.get(`tasks/${taskId}`);
    if (['completed', 'cancelled', 'error', 'done', 'failed'].includes(previous?.status)
      && (type === 'session' || isTerminalTaskNotificationType(type))) return;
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
        // With the status in one commit: the board judges the end of the run as soon as it sees it.
        if (data?.result?.providerLimit) taskUpdate.providerLimit = data.result.providerLimit;
        // A run that ended at its checkpoint is told apart from a finished one in the same way (runtime-continuity/drain.js).
        let result = data?.result ?? data;
        if (result?.unpackFailed) taskUpdate.unpackFailed = true;
        if (result?.stopped) taskUpdate.stopped = result.stopped;
        Object.assign(taskUpdate, resumeEvidence(result));
        if (type === 'error') Object.assign(taskUpdate, exitEvidence(result, taskId));
        if (type === 'done') Object.assign(taskUpdate, { reviewFinal: null }, recoveryFinal(data?.error ? null : result, taskId));
        if (validSessionId(result?.sessionId)) taskUpdate.sessionId = result.sessionId;
        if (type === 'error' && typeof data?.error === 'string') taskUpdate.error = data.error.slice(0, 400);
        if (result?.suspended) taskUpdate.suspended = { ...result.suspended, sessionId: result.sessionId ?? null };
      }
      let ops = [{ op: 'merge', path: `tasks/${taskId}`, value: taskUpdate }];
      try {
        sg.commit(ops, `agent-pool:${type}`);
        if (isTerminalTaskNotificationType(type)) {
          scheduleTaskRecordPurge(sg, taskId, taskUpdate.completedAt);
          if (chatId) noteMissingConversation(sg, chatId, taskId, taskUpdate.resumeFailure);
        }
      } catch (err) {
        console.error(`[TaskNotify] StateGraph commit failed for ${taskId}:`, err.message);
      }
    }

    if (sessionReport && chatId && ownsSession(sg, chatId, taskId)) sg.updateChatSession(chatId, sessionId);

    // ── Phase 1: Atomically update chat.messages[] on server ──
    let metaDelta = null;
    if (type === 'event' && data && chatId) {
      metaDelta = replayed ? streamMetaDelta(this, chatId, taskId) : this._appendEventToChat(chatId, taskId, data);
    }

    let clients = chatWsServer ? chatWsServer.chatSubscriptions.get(taskId) : null;

    // A reader can join while a final result is being fetched. Deliver to the
    // readers present at settlement, even if the socket was absent at dispatch.
    let liveTerminal = chatWsServer && chatId && portalCycleEnabled() && isTerminalTaskNotificationType(type);
    if (!liveTerminal && !clients?.size && !chatWsServer?.runReaders?.get(chatId)?.size) {
      if (!replayed && (!chatId || !portalCycleEnabled())) {
        if (!this.pendingNotifications.has(taskId)) {
          this.pendingNotifications.set(taskId, []);
          scheduleUnrefTimer(() => this.pendingNotifications.delete(taskId), 5000);
        }
        this.pendingNotifications.get(taskId).push(notification);
      }

      if (isTerminalTaskNotificationType(type)) {
        if (chatId) {
          if (chatWsServer) chatWsServer.taskChatMap.delete(taskId);
          this._endStreamState(chatId, taskId);
          if (type === 'cancelled') {
            this._finalizeCancelledTask(chatId, taskId, chatWsServer);
            return;
          }
          settledResult(this.mcpProxy, taskId, type).then(({ text, parsedResult, structured }) => {
            this._persistFinalTaskResult(chatId, taskId, text, data?.meta?.startedAt, parsedResult, structured);
          }).catch(err => {
            console.error(`[TaskRouter] Failed to fetch final task result:`, err.message);
            if (!portalCycleEnabled()) sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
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
      settledResult(this.mcpProxy, taskId, type).then(({ text, parsedResult, structured }) => {
        if (chatId) {
          if (sg.sessionSettled?.(chatId, taskId)) return;
          this._persistFinalTaskResult(chatId, taskId, text, data?.meta?.startedAt, parsedResult, structured);
        }
        if (chatWsServer) {
          chatWsServer.broadcastTaskEvent(taskId, method, { taskId, chatId });
        }
      }).catch(err => {
        console.error(`[TaskRouter] Failed to fetch final task result:`, err.message);
        if (chatId && !portalCycleEnabled()) sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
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
    if (!chatId) return;
    guardRecord('run wait', () => {
      let sg = this._getStateGraph();
      let wait = state ? state.wait : openRunWait(sg.readChatSnapshot(chatId)?.messages ?? [], taskId);
      if (!wait) return;
      let { event, upsert } = waitEndedEvent(taskId, { wait }, {
        chatId,
      });
      sg.appendChatEvent(chatId, event, { upsert });
    });
  }

  replayCachedNotifications(taskId) {
    replayTaskNotifications(this, taskId, isTerminalTaskNotificationType);
  }

  _finalizeCancelledTask(chatId, taskId, chatWsServer = this.mcpProxy.chatWsServer) {
    if (chatId && this._getStateGraph().sessionSettled?.(chatId, taskId)) return;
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
    let chat = sg.readWorkingChat(chatId);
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
   * @param {boolean} [structured]
   */
  _persistFinalTaskResult(chatId, taskId, text, startedAt, parsedResult, structured = false) {
    let sg = this._getStateGraph();
    if (sg.sessionSettled?.(chatId, taskId)) return;
    let chat = sg.readWorkingChat(chatId);
    if (!chat) return;

    let msgs = [...(chat.messages || [])];
    

    msgs = msgs.filter(m => 
      !(m.role === 'system' && (m.text.startsWith('Waiting') || m.text.startsWith('Done')))
      && !(m.role === 'thinking' && !m.done)
    );

    msgs = mergeRunToolMessages(msgs, taskId, parsedResult);

    let meta = {};
    let failed = parsedResult?.status === 'error';
    let response = typeof parsedResult?.response === 'string' ? parsedResult.response : null;
    if (text || failed || response !== null) {
      let lastAgentIndex = msgs.findLastIndex(m => m.role === 'agent' && m.taskId === taskId);
      if (lastAgentIndex < 0) lastAgentIndex = msgs.findLastIndex(m => m.role === 'agent');
      let lastAgent = msgs[lastAgentIndex];
      let body = structured && !failed && text ? text : endedRunAnswer({
        text, response, failed, said: lastAgent?.taskId === taskId ? lastAgent.text : '',
      });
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
        msgs[lastAgentIndex] = {
          ...lastAgent,
          text: body || lastAgent.text,
          taskId,
          streaming: false,
        };
      }

    }
    if (structured) {
      if (parsedResult.mode) meta.mode = parsedResult.mode;
      if (Number.isInteger(parsedResult.exitCode)) meta.exitCode = parsedResult.exitCode;
      if (Array.isArray(parsedResult.toolCalls)) meta.tools = parsedResult.toolCalls.length;
      if (parsedResult.errors?.length) meta.errors = parsedResult.errors.join('\n');
      let estimate = runCost(parsedResult.stats);
      if (estimate !== null) meta.cost = estimate;
    } else if (text) {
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
      if (!portalCycleEnabled()) meta.sessionId = sessionId;
      if (ownsSession(sg, chatId, taskId)) sg.updateChatSession(chatId, sessionId);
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
        recordContextWindow(sg, parsedResult?.stats?.contextWindow);
        if (ownsSession(sg, chatId, taskId)) recordSessionSize(sg, chatId, sessionId, parsedResult?.stats);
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
    let criticalViolation = isCriticalError(parsedResult?.routeViolation?.reason)
      ? { reason: parsedResult.routeViolation.reason, message: redactText(String(parsedResult.routeViolation.message ?? '')) }
      : null;
    if (routeCheck?.checked || suspended || criticalViolation) {
      try {
        sg.merge(`tasks/${taskId}`, {
          ...(routeCheck?.checked ? { routeCheck } : {}),
          ...(suspended ? {
            suspended: {
              ...suspended,
              sessionId: parsedResult.sessionId ?? null,
            },
          } : {}),
          ...(criticalViolation ? { routeViolation: criticalViolation } : {}),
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

    let generatedTitle = '';
    if (!chat.parentChatId && !chat.workItemKey) {
      let agentIndex = msgs.findLastIndex(m => m.role === 'agent' && m.taskId === taskId && m.text);
      if (agentIndex >= 0) {
        let parsed = extractChatTitleFromAgentText(msgs[agentIndex].text);
        if (parsed.title && parsed.changed) {
          let isFirstAgentTurn = msgs.filter(m => m.role === 'agent').length === 1;
          if (isFirstAgentTurn || isDefaultChatName(chat.name)) {
            msgs[agentIndex] = { ...msgs[agentIndex], text: parsed.text };
            generatedTitle = parsed.title;
          }
        }
      }
    }

    // The status Agent Pool reported decides; only a result without one is judged by its exit code.
    let isError = parsedResult?.status ? failed : meta.exitCode !== undefined && meta.exitCode !== 0;
    let lastTaskStatus = stopped || isError ? 'error' : 'done';
    sg.replaceChatMessages(chatId, msgs, {
      kind: 'turn/end', taskId, status: lastTaskStatus, requestId: 'terminal:' + taskId,
    });
    persistProjectTransactions(this, chat, taskId, text, parsedResult);
    sg.updateChatTask(chatId, null, { expectedTaskId: taskId });

    sg.updateChat(chatId, {
      lastTaskStatus,
      ...(generatedTitle ? { name: generatedTitle } : {}),
    });
    updateDelegationLink(this, chat, lastTaskStatus);

    this.mcpProxy.broadcastMonitor({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.updated', value: chatId } });
  }

}

export default TaskRouter;

// A late report of an earlier task never replaces the session of the task that runs now. A session can be reported
// before the chat names its task.
function ownsSession(sg, chatId, taskId) {
  let pendingTaskId = sg.readWorkingChat?.(chatId)?.pendingTaskId;
  return !pendingTaskId || pendingTaskId === taskId;
}
