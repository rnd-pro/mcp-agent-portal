import { WebSocketServer } from 'ws';
import path from 'node:path';
import { getStateGraph } from '../state-graph.js';
import { applyTaskSessionToChat, savedSessionOf } from '../session-id.js';
import { fetchTaskResult } from './mcp-helpers.js';
import { parsedMessage, reportSocketProblems } from './socket-problems.js';
import { normalizeResourceGroup, prepareDelegateTaskCall, resolveChatCreationAgent } from './chat-delegate-routing.js';
import { localOwnerPage } from '../server/caller-audit.js';
import { verifiedRequestContext } from '../server/agent-identity-resolver.js';
import { recordCreatedChat, recordOwnerMessage, recordOwnerRun, recordPersonMessage } from '../orchestration/chat-access.js';
import { guardChatRequest } from '../server/chat-limit-guard.js';
import { guardTaskStop, recordDelegation, taskLinkRefusal } from '../server/task-stop-scope.js';

function refusedStop(ws, chatId, error) {
  if (ws?.readyState === 1) ws.send(JSON.stringify({ method: 'chat.error', params: { chatId, error } }));
  return { ok: false, error };
}

function refusedChatSend(ws, chatLimit) {
  if (ws?.readyState === 1) ws.send(JSON.stringify({ method: 'chat.error', params: { error: chatLimit.error } }));
  return { ok: false, error: chatLimit.error, refusal: chatLimit.refusal };
}

/** WebSocket server for chat-based agent interactions. */
export class ChatWsServer {
  /**
   * @param {object} mcpProxy - Reference to the main proxy manager
   */
  constructor(mcpProxy) {
    this.mcpProxy = mcpProxy;
    /** @type {Map<string, Set<import('ws').WebSocket>>} taskId → chat WS clients */
    this.chatSubscriptions = new Map();
    /** @type {Map<string, string>} taskId → chatId */
    this.taskChatMap = new Map();
    this.runReaders = new Map();
  }

  handleUpgrade(req, socket, head) {
    let wss = new WebSocketServer({ noServer: true });
    let context = verifiedRequestContext(req, { ownPage: localOwnerPage });
    wss.handleUpgrade(req, socket, head, (ws) => {
      let report = reportSocketProblems(ws, '[ChatWS] client');
      ws.on('message', async (data) => {
        let msg = parsedMessage(data);
        if (!msg) {
          report('ignored a message that is not a JSON object');
          ws.send(JSON.stringify({ method: 'chat.error', params: { error: 'The message is not a JSON object.' } }));
          return;
        }
        try {
          if (msg.method === 'chat.send') {
            await this._handleChatSend(ws, msg.params || {}, context);
          } else if (msg.method === 'chat.restart') {
            await this._handleChatRestart(ws, msg.params || {}, context);
          } else if (msg.method === 'chat.resume') {
            await this._handleChatResume(ws, msg.params || {}, context);
          } else if (msg.method === 'chat.cancel') {
            await this._handleChatCancel(ws, msg.params || {}, context);
          }
        } catch (e) {
          console.error('[ChatWS] Message handler error:', e);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ method: 'chat.error', params: { error: e.message || 'Internal error' } }));
          }
        }
      });

      ws.on('close', () => {
        for (let [taskId, clients] of this.chatSubscriptions) {
          clients.delete(ws);
          if (clients.size === 0) this.chatSubscriptions.delete(taskId);
        }
      });
    });
  }

  // The command response and the live read are independent. A lost browser
  // connection must neither cancel the task nor start another one.
  /**
   * @param {'send'|'cancel'|'restart'} action
   * @param {Record<string, any>} params
   * @param {object|null} [context] verified context of the request
   * @returns {Promise<Record<string, any>>}
   */
  async runCommand(action, params, context = null) {
    let { chatId, taskId } = params;
    let refused = action === 'restart' ? this._chatRequestRefusal(params, context) : null;
    if (refused) return refusedChatSend(null, refused);
    if (action !== 'send') {
      let { refusal, result: answer } = await this._cancelTask(taskId, context);
      if (refusal) return refusedStop(null, chatId, refusal);
      if (answer.isError) return { ok: false, error: 'Cancellation failed' };
      if (action === 'cancel') return { ok: true, taskId };
    }
    return this._handleChatSend(null, { ...params, chatId }, context, action === 'restart');
  }

  _cancelTask(taskId, context) {
    return guardTaskStop({ sg: getStateGraph(), context, taskId }, () => this.mcpProxy.requestFromChild('agent-pool', 'tools/call', {
      name: 'cancel_task',
      arguments: { task_id: taskId },
    }));
  }

  _chatRequestRefusal(params, context) {
    return guardChatRequest({ sg: getStateGraph(), caller: context?.caller, params, projectRoot: this.mcpProxy.projectRoot });
  }

  /**
   * @param {string} chatId
   * @param {Function} deliver
   * @returns {() => void}
   */
  followRun(chatId, deliver) {
    let graph = getStateGraph();
    if (typeof chatId !== 'string' || !Object.hasOwn(graph.get('chats') ?? {}, chatId)) {
      throw new Error('Chat unavailable');
    }
    let chat = graph.getChat(chatId);
    let readers = this.runReaders.get(chatId) ?? new Set();
    this.runReaders.set(chatId, readers);
    readers.add(deliver);
    let taskId = chat.pendingTaskId;
    deliver({ method: 'chat.control', params: { chatId, taskId, control: graph.sessionControl(chatId) } });
    return () => {
      readers.delete(deliver);
      if (!readers.size) this.runReaders.delete(chatId);
    };
  }

  /**
   * @param {object|null} ws
   * @param {object} params
   * @param {object|null} [context] verified context of the request
   * @param {boolean} [preGuarded] true when the caller already passed the chat limit check
   */
  async _handleChatSend(ws, params, context = null, preGuarded = false) {
    let { chatId, prompt, sessionId, timeout, model, provider, approval_mode, resource_group, context_mode } = params;
    let reasoningEffort = params.reasoningEffort ?? params.reasoning_effort;
    let serviceTier = params.serviceTier ?? params.service_tier;
    let agentSlug = params.agent || params.agent_slug || null;
    if (!prompt) return;
    let hasResourceGroupOverride = resource_group !== undefined
      && resource_group !== null
      && String(resource_group).trim() !== '';
    resource_group = normalizeResourceGroup(resource_group);

    let sg = getStateGraph();
    if (!ws && !sg.readWorkingChat(chatId)) throw new Error('Chat unavailable');
    if (!preGuarded) {
      let refused = guardChatRequest({ sg, caller: context?.caller, params: { ...params, chatId }, projectRoot: this.mcpProxy.projectRoot });
      if (refused) return refusedChatSend(ws, refused);
    }
    if (!chatId || !sg.readWorkingChat(chatId)) {
      let cwd = params.cwd || this.mcpProxy.projectRoot;
      let proj = sg.addProject({ path: cwd, name: path.basename(cwd) });
      agentSlug = resolveChatCreationAgent({ adapter: 'pool', agent: agentSlug });
      let chat = sg.createChat({
        name: prompt.substring(0, 40) + (prompt.length > 40 ? '...' : ''),
        projectId: proj.id,
        agent: agentSlug && agentSlug !== 'none' ? agentSlug : null,
        provider: resource_group ? null : (provider || null),
        model: resource_group ? null : (model || null),
        reasoningEffort: resource_group ? null : (reasoningEffort ?? null),
        serviceTier: resource_group ? null : (serviceTier ?? null),
        approval_mode: approval_mode || null,
        resource_group,
      });
      chatId = chat.id;
      recordCreatedChat(sg, chatId, context);
      sg.appendChatMessage(chatId, { role: 'user', content: prompt });
    }

    // The prompt also holds the goal and queued messages, which agents can write.
    recordOwnerMessage(sg, chatId, params.ownerText, context?.caller);
    recordPersonMessage(sg, chatId, context?.caller);
    let resolvedCwd = ws ? params.cwd : null;
    if (!resolvedCwd) {
      let chat = sg.readWorkingChat(chatId);
      if (chat?.projectId) {
        let proj = sg.get(`projects/${chat.projectId}`);
        if (proj?.path) resolvedCwd = proj.path;
      }
    }
    if (!resolvedCwd) resolvedCwd = this.mcpProxy.projectRoot !== '/' ? this.mcpProxy.projectRoot : process.env.HOME;


    if (!provider || !model || !sessionId || reasoningEffort == null || serviceTier == null) {
      let chatData = sg.readWorkingChat(chatId);
      if (chatData) {
        if (!provider && chatData.provider) provider = chatData.provider;
        if (!model && chatData.model) model = chatData.model;
        if (reasoningEffort == null && chatData.reasoningEffort != null) reasoningEffort = chatData.reasoningEffort;
        if (serviceTier == null && chatData.serviceTier != null) serviceTier = chatData.serviceTier;
        if (!sessionId) sessionId = savedSessionOf(chatData);
        if (!approval_mode && chatData.approval_mode) approval_mode = chatData.approval_mode;
        if (!hasResourceGroupOverride && !resource_group && chatData.resource_group) {
          resource_group = normalizeResourceGroup(chatData.resource_group);
        }
        if ((!agentSlug || agentSlug === 'none') && chatData.agent) agentSlug = chatData.agent;
      }
    }

    let chatData = sg.readWorkingChat(chatId);
    if (chatData?.parentChatId) {
      agentSlug = agentSlug && agentSlug !== 'none' ? agentSlug : chatData.agent;
    } else {
      agentSlug = resolveChatCreationAgent({ adapter: 'pool', agent: agentSlug });
    }

    if (resource_group) {
      provider = null;
      model = null;
      reasoningEffort = null;
      serviceTier = null;
    }
    
    let delegateArgs = { prompt, timeout: timeout || 600, cwd: resolvedCwd };
    if (sessionId) delegateArgs.session_id = sessionId;
    if (model) delegateArgs.model = model;
    if (provider) delegateArgs.provider = provider;
    if (reasoningEffort != null) delegateArgs.reasoningEffort = reasoningEffort;
    if (serviceTier != null) delegateArgs.serviceTier = serviceTier;
    if (approval_mode) delegateArgs.approval_mode = approval_mode;
    if (resource_group) delegateArgs.resource_group = resource_group;
    if (context_mode === 'auto' || context_mode === 'off') delegateArgs.context_mode = context_mode;
    if (Array.isArray(params.files)) {
      let files = [...new Set(params.files.map(file => String(file || '').trim()).filter(Boolean))];
      if (files.length) delegateArgs.files = files;
    }
    
    // Agent selection: read from UI/MCP chat params or persisted chat metadata.
    if (agentSlug && agentSlug !== 'none') {
      delegateArgs.agent_slug = agentSlug;
      delegateArgs.chat_id = chatId;
    }

    delegateArgs = (await prepareDelegateTaskCall(this.mcpProxy, 'delegate_task', delegateArgs, { source: 'chat' })).args;

    try {
      let result = await this.mcpProxy.requestFromChild('agent-pool', 'tools/call', {
        name: 'delegate_task',
        arguments: delegateArgs,
      });
      let delegateText = result.content?.[0]?.text || '';
      
      if (result.isError) {
        if (!ws) return { ok: false, error: 'Delegation refused' };
        console.error('[Chat] delegate_task returned an error state:', delegateText);
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ method: 'chat.error', params: { chatId, error: delegateText } }));
        }
        return;
      }

      let taskIdMatch = ws && delegateText.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
      let taskId = result.structuredContent?.taskId ?? (ws ? taskIdMatch?.[1] : null);
      if (!ws && !taskId) throw new Error('Task identity unconfirmed. Check the current run.');

      // A fast task can finish while delegate_task is still resolving.
      let settled = !ws && sg.sessionSettled(chatId, taskId);
      if (settled) return { ok: true, chatId, taskId, settled };
      if (taskId) {
        sg.updateChatTask(chatId, taskId);
        recordDelegation(sg, context, { taskId, chatId });
        recordOwnerRun(sg, chatId, taskId, context?.caller);
        this.subscribe(taskId, ws, chatId);

        if (this.mcpProxy.taskRouter) {
          this.mcpProxy.taskRouter.replayCachedNotifications(taskId);
        }
      }
      
      if (!ws) return { ok: true, chatId, taskId };
      ws.send(JSON.stringify({
        method: 'chat.delegated',
        params: { chatId, taskId, text: delegateText },
      }));
    } catch (err) {
      if (!ws) throw err;
      console.error('[Chat] Error in delegate_task:', err);
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ method: 'chat.error', params: { chatId, error: err.message || 'Server error' } }));
      }
    }
  }

  async _handleChatRestart(ws, params, context = null) {
    let { chatId } = params;
    let refused = this._chatRequestRefusal({ ...params, chatId }, context);
    if (refused) return refusedChatSend(ws, refused);
    let taskId = params.taskId;
    if (!taskId && chatId) {
      let chat = getStateGraph().getChat(chatId);
      taskId = chat?.pendingTaskId;
    }
    if (taskId) {
      try {
        let { refusal } = await this._cancelTask(taskId, context);
        if (refusal) return refusedStop(ws, chatId, refusal);
      } catch (err) {
        console.error('[Chat] Failed to cancel task before restart:', err.message);
      }
    }
    await this._handleChatSend(ws, params, context, true);
  }

  async _handleChatResume(ws, params, context = null) {
    let { chatId, taskId } = params;
    if (!taskId) return;
    let linkRefusal = taskLinkRefusal({ sg: getStateGraph(), context, chatId, taskId });
    if (linkRefusal) return refusedStop(ws, chatId, linkRefusal);

    this.subscribe(taskId, ws, chatId);

    try {
      let result = await fetchTaskResult(this.mcpProxy, taskId);
      let text = result.content?.find(c => c.text && !c.text.startsWith('__EVENTS__:'))?.text || '';
      
      if (text && !text.includes('still running')) {
        if (text.includes('Task not found')) {
          this._recoverLostTask(ws, chatId, taskId);
        } else {
          ws.send(JSON.stringify({ method: 'chat.done', params: { chatId, taskId } }));
          this.unsubscribe(taskId);
          getStateGraph().updateChatTask(chatId, null, { expectedTaskId: taskId });
        }
      } else {
        // Task still running — client will start pulling messages via /api/chats/get
        ws.send(JSON.stringify({ method: 'chat.resumed', params: { chatId, taskId, status: 'running' } }));
      }
    } catch (err) {
      console.error('[Chat] Failed to fetch task result for resume:', err.message);
      this._recoverLostTask(ws, chatId, taskId);
    }
  }

  /**
   * Recover a lost task from StateGraph cached events.
   * When agent-pool restarts, tasks are lost from memory but their streaming
   * events are persisted in StateGraph via WAL.
   */
  _recoverLostTask(ws, chatId, taskId) {
    let sg = getStateGraph();
    let task = sg.get(`tasks/${taskId}`);
    // No need to replay raw events — chat.messages[] is already persisted
    // by TaskRouter._appendEventToChat. Client fetches via /api/chats/get.

    // Check if the task had a final status (done/error) in StateGraph
    let status = task?.status;
    if (status === 'done' || status === 'error' || status === 'lost') {
      // Task already completed — send done with whatever we have
      let errorMsg = task?.error;
      if (status === 'lost' && errorMsg) {
        ws.send(JSON.stringify({ method: 'chat.error', params: { taskId, text: `Task was lost: ${errorMsg}` } }));
      } else {
        ws.send(JSON.stringify({ method: 'chat.done', params: { taskId } }));
      }
      this.unsubscribe(taskId);
      sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
    } else {
      // Task status unknown — check if PID is still alive
      let pid = task?.pid;
      let alive = false;
      if (pid) {
        try { process.kill(pid, 0); alive = true; } catch (e) { /* dead */ }
      }
      if (alive) {
        ws.send(JSON.stringify({ method: 'chat.error', params: { taskId, text: 'Agent process is still running but connection was lost after server restart. Results will not be captured. Please try again.' } }));
      } else {
        ws.send(JSON.stringify({ method: 'chat.error', params: { taskId, text: 'Task was lost (server restart). Please try again.' } }));
      }
      this.unsubscribe(taskId);
      sg.updateChatTask(chatId, null, { expectedTaskId: taskId });
    }
  }

  async _handleChatCancel(ws, params, context = null) {
    let { chatId, taskId } = params;
    if (!taskId && chatId) {
      let chat = getStateGraph().getChat(chatId);
      taskId = chat?.pendingTaskId;
    }
    if (taskId) {
      try {
        let { refusal } = await this._cancelTask(taskId, context);
        if (refusal) return refusedStop(ws, chatId, refusal);
      } catch (e) { console.error('Failed to cancel task:', e); }
    }
  }

  subscribe(taskId, ws, chatId) {
    if (ws) {
      if (!this.chatSubscriptions.has(taskId)) this.chatSubscriptions.set(taskId, new Set());
      this.chatSubscriptions.get(taskId).add(ws);
    }
    if (chatId) {
      this.taskChatMap.set(taskId, chatId);
      applyTaskSessionToChat(getStateGraph(), taskId, chatId);
    }
  }

  unsubscribe(taskId) {
    this.chatSubscriptions.delete(taskId);
  }

  broadcastTaskEvent(taskId, method, params = {}) {
    let target = params?.chatId ?? this.taskChatMap.get(taskId);
    for (let reader of this.runReaders.get(target) ?? []) {
      reader({ method, params: { ...params, chatId: target, taskId } });
    }
    let clients = this.chatSubscriptions.get(taskId);
    if (clients) {
      let eventParams = params && typeof params === 'object' ? params : {};
      let chatId = eventParams.chatId ?? this.taskChatMap.get(taskId);
      let payload = JSON.stringify({ method, params: { ...eventParams, chatId } });
      for (let client of clients) {
        if (client.readyState === 1) {
          client.send(payload);
        }
      }
    }
  }
}

export default ChatWsServer;
