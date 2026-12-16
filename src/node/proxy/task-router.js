import { getStateGraph } from '../state-graph.js';
import { isProcessAlive } from '../ops/process.js';
import { fetchTaskResult } from './mcp-helpers.js';
import {
  createPortalTransactionKey,
  extractPortalProjectTransactions,
} from '../project-transactions.js';
import { normalizeWorkflowUsage } from '../../iso/workflow-board.js';
import { compactRedacted, redactPayload, redactText } from '../chat-events/redaction.js';
import { applyRunEvent } from '../chat-events/run-events.js';
import { waitEndedEvent } from '../chat-events/run-waits.js';
import { delegationEvent } from '../chat-events/config-events.js';
import {
  cancelledEvent,
  closeCancelledMessages,
  markStoppedRun,
  mergeRunToolMessages,
} from '../chat-events/run-result.js';

export { formatProviderFallbackMessage } from '../chat-events/run-events.js';

const TERMINAL_TYPES = new Set(['done', 'error', 'cancelled', 'lost']);
const TASK_EVENT_CACHE_LIMIT = 200;
const ROUTE_EVENT_TYPES = new Set(['route_refused', 'route_violation']);
const SESSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/**
 * Accepts a session id of 8 to 128 characters: letters, digits, `_` and `-`, starting with a letter or digit.
 * Used by both the completion path and the session event path before a chat stores the id.
 * @param {unknown} value
 * @returns {string | null}
 */
function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID_SHAPE.test(value) ? value : null;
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

function progressPrefaceLine(line = '') {
  let lower = String(line || '').trim().toLowerCase();
  return /\bi(?:'|\u2019)ll\b|\bi will\b|\bi(?:'|\u2019)m\b|\bi am\b/.test(lower);
}

function hasPendingProgressIntent(text = '') {
  let normalized = String(text || '').replace(/\s+/g, ' ').toLowerCase();
  return [
    /\bi(?:'|\u2019)ll\s+(?:collect|classify|pull|read|stop|use|verify|check|finalize|wait|locate)\b/,
    /\bi will\s+(?:collect|classify|pull|read|stop|use|verify|check|finalize|wait|locate)\b/,
    /\bi(?:'|\u2019)m\s+(?:now\s+)?(?:reading|checking|switching|giving|collecting|pulling)\b/,
    /\bi(?:'|\u2019)m\s+checking\b/,
    /\bone more interval\b/,
    /\bstill\s+(?:running|slow|not yielding|hung)\b/,
  ].some(pattern => pattern.test(normalized));
}

function closureHeadingLine(line = '') {
  let value = String(line || '').trim();
  return /^#{1,6}\s+\S/.test(value) || /^\*\*[^*]+\*\*$/.test(value);
}

function stripProgressPreface(body = '') {
  if (!/\bWORKFLOW_RESULT\s*:/i.test(body)) return body;
  let lines = String(body || '').split(/\r?\n/);
  let firstClosureIndex = lines.findIndex((line, index) => {
    if (!closureHeadingLine(line)) return false;
    return lines.slice(index).some(item => /\bWORKFLOW_RESULT\s*:/i.test(item));
  });
  if (firstClosureIndex <= 0) return body;
  let prefix = lines.slice(0, firstClosureIndex);
  let progressLineCount = prefix.filter(progressPrefaceLine).length;
  if (progressLineCount < 2 || !hasPendingProgressIntent(prefix.join('\n'))) return body;
  return lines.slice(firstClosureIndex).join('\n').trim();
}

export function extractFinalAgentResponse(text = '') {
  let body = text || '';
  let failureIdx = body.search(/## (?:\[ERR\]|⚠️)?\s*Agent Failed/i);
  if (failureIdx >= 0) {
    body = body.substring(failureIdx).trim();
    let statsIdx = body.search(/\n+(?:---\n+)?## Stats/i);
    if (statsIdx > 0) {
      body = body.substring(0, statsIdx).trim();
    }
    return body.replace(/\n+---\n+/g, '\n\n').trim();
  }

  let startIdx = body.indexOf('## Agent Response');
  if (startIdx >= 0) {
    body = body.substring(startIdx + '## Agent Response'.length).trim();
  }
  let endIdx = body.search(/\n+(?:(?:---\n+)?(?:## Tools Used|## Errors|## Stats))/i);
  if (endIdx > 0) {
    body = body.substring(0, endIdx).trim();
  }
  return stripProgressPreface(body);
}

function eventTimestamp(event = {}) {
  return event.ts ?? event.timestamp ?? event.time ?? event.createdAt ?? Date.now();
}

function copyDefined(target, source, keys) {
  for (let key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

function scheduleUnrefTimer(callback, delayMs) {
  let timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return timer;
}

const TASK_RECORD_TTL_MS = 10 * 60 * 1000;

/**
 * Deletes a finished task's stored record. A soft-timed-out record stays while its worker process lives, since its late
 * result may still arrive; returns false when it was kept.
 * @param {{get: Function, del: Function}} sg
 * @param {string} taskId
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {boolean}
 */
function purgeFinishedTaskRecord(sg, taskId, isAlive = isProcessAlive) {
  let task = sg.get(`tasks/${taskId}`);
  if (!task) return true;
  if (task.softTimeout === true && isAlive(task.pid)) return false;
  try { sg.del(`tasks/${taskId}`, 'task-ttl'); } catch (e) { console.warn(`[TaskNotify] TTL cleanup failed for ${taskId}:`, e.message); }
  return true;
}

function scheduleTaskRecordPurge(sg, taskId, delayMs) {
  scheduleUnrefTimer(() => {
    if (!purgeFinishedTaskRecord(sg, taskId)) scheduleTaskRecordPurge(sg, taskId, delayMs);
  }, delayMs);
}

/** Routes task notifications from child servers to WebSocket subscribers. */
/**
 * The task record's usage breakdown from Agent Pool run stats, or null when the runner reported none.
 *
 * @param {object|null|undefined} stats
 * @returns {object|null}
 */
export function runUsage(stats) {
  let tokens = stats?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  return normalizeWorkflowUsage({
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead ?? tokens.cachedInput,
    cacheWrite: tokens.cacheWrite,
    subagents: stats.subagents?.count,
    subagentTokens: stats.subagents?.tokens,
    helperTokens: stats.helper?.tokens,
    consultations: stats.consultations?.count,
    consultTokens: stats.consultations?.tokens,
    guardRefusals: stats.guard?.refused,
    models: stats.models,
    subagentItems: stats.subagentItems,
    consultationTaskIds: stats.consultations?.taskIds,
  });
}

/**
 * The run's API-equivalent estimate in USD from Agent Pool run stats, or null when the runner reported none
 * (unknown, never 0). It is an estimate at API prices, not a charge.
 *
 * @param {object|null|undefined} stats
 * @returns {number|null}
 */
export function runCost(stats) {
  let value = stats?.cost;
  if (value === null || value === undefined || value === '') return null;
  let cost = Number(value);
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * The API-equivalent estimate in USD that an Agent Pool run summary reports, or null. Agent Pool writes
 * "- API-equivalent estimate: $X"; summaries of earlier versions wrote "- Cost: $X".
 *
 * @param {string} text
 * @returns {number|null}
 */
export function reportedEstimate(text) {
  let match = String(text ?? '').match(/^- (?:API-equivalent estimate|Cost):\s*\$?([\d.]+)/im);
  return match ? parseFloat(match[1]) : null;
}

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

    if ((meta || isTerminalTaskNotificationType(type)) && type !== 'event') {
      let taskUpdate = {
        ...(meta || {}),
        type,
        updatedAt: Date.now(),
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
    let chatId = chatWsServer?.taskChatMap.get(taskId) ?? data?.meta?.chatId ?? this._findChatForTask(taskId);
    let sessionId = validSessionId(data?.sessionId);
    if (type === 'session' && chatId && sessionId) sg.updateChatSession(chatId, sessionId);

    // ── Phase 1: Atomically update chat.messages[] on server ──
    let metaDelta = null;
    if (type === 'event' && data && chatId) {
      metaDelta = replayed ? this._metaDelta(chatId, taskId) : this._appendEventToChat(chatId, taskId, data);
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
    return this._metaDelta(chatId, taskId);
  }

  /**
   * @param {string} chatId
   * @param {string} taskId
   */
  _metaDelta(chatId, taskId) {
    let state = this._streamState.get(taskId) || { phase: 'thinking' };
    let messageCount = this._getStateGraph().get(`chats/${chatId}`)?.messageCount
      ?? this._getStateGraph().getChat(chatId)?.messages?.length
      ?? 0;
    return {
      chatId,
      taskId,
      phase: state.phase,
      messageCount,
      lastToolName: state.lastToolName ?? null,
      thinkingStatus: state.thinkingStatus ?? null,
    };
  }

  replayCachedNotifications(taskId) {
    let cached = this.pendingNotifications.get(taskId);
    if (cached && cached.length > 0) {
      // Separate terminal notifications from streaming events
      let streamingNotes = [];
      let terminalNotes = [];
      for (let note of cached) {
        let type = note.params?.type;
        if (isTerminalTaskNotificationType(type)) {
          terminalNotes.push(note);
        } else {
          streamingNotes.push(note);
        }
      }

      // Replay streaming events immediately
      for (let note of streamingNotes) {
        this.route(note);
      }

      // Delay terminal notifications so UI can process intermediate events first
      if (terminalNotes.length > 0) {
        scheduleUnrefTimer(() => {
          for (let note of terminalNotes) {
            this.route(note);
          }
        }, 200);
      }

      this.pendingNotifications.delete(taskId);
    }
  }

  _findChatForTask(taskId) {
    let sg = this._getStateGraph();
    let chats = sg.listChats();
    for (let chat of chats) {
      if (chat.pendingTaskId === taskId) {
        return chat.id;
      }
    }
    return null;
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
    if (chat) this._updateDelegationLink(chat, 'cancelled');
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
    this._persistProjectTransactions(chat, taskId, text, parsedResult);
    sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
    

    let lastTaskStatus = 'done';
    if (stopped || (meta.exitCode !== undefined && meta.exitCode !== 0)) {
      lastTaskStatus = 'error';
    }
    sg.updateChat(chatId, { lastTaskStatus });
    this._updateDelegationLink(chat, lastTaskStatus);


    this.mcpProxy.broadcastMonitor({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.updated', value: chatId } });
  }

  /**
   * The parent chat's link to this child chat takes the child's run status.
   * @param {object} chat
   * @param {string} status
   */
  _updateDelegationLink(chat, status) {
    if (!chat?.parentChatId) return;
    let sg = this._getStateGraph();
    let event = delegationEvent({
      id: chat.id,
      name: chat.name,
      agent: chat.agent ?? null,
      parentChatId: chat.parentChatId,
    }, status);
    let linked = sg.getChat(chat.parentChatId)?.messages?.some(message => message?.role === 'event' && message.key === event.key);
    if (linked) sg.appendChatEvent(chat.parentChatId, event, { upsert: true });
  }

  _persistProjectTransactions(chat, taskId, text, parsedResult) {
    let projectId = chat.projectId || null;
    let applied = new Set(
      (chat.projectTransactions || []).map((transaction) => createPortalTransactionKey(projectId, transaction)),
    );
    let { accepted, rejected } = extractPortalProjectTransactions({
      text,
      parsedResult,
      projectId,
      applied,
    });

    for (let rejection of rejected) {
      console.warn('[TaskRouter] Rejected project transaction:', rejection);
    }

    let saved = this._getStateGraph().appendChatProjectTransactions(chat.id, accepted);
    if (saved.length === 0) return;

    for (let transaction of saved) {
      this.mcpProxy.chatWsServer?.broadcastTaskEvent(taskId, 'chat.projectTransaction', {
        taskId,
        chatId: chat.id,
        projectId,
        transaction,
      });
    }
  }
}

export default TaskRouter;
