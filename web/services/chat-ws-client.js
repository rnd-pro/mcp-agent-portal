import { emit as dashEmit } from '../dashboard-state.js';
import { portalCycle, runCommand } from './portal-client.js';
import { trackChatRun } from './chat-run.js';

/** @typedef {'idle' | 'connecting' | 'open' | 'closed'} ChatSocketStatus `idle` before the first send or resume */
/** @typedef {'run' | 'connection' | 'timeout'} RunEndReason Server-reported failure, lost socket, or no answer in time */

/** @param {RunEndReason} reason */
let runEndError = (reason) => Object.assign(new Error(''), { reason });

/**
 * Server-authoritative chat WS client.
 * 
 * The server (TaskRouter) is the single source of truth for chat.messages[].
 * This client receives only lightweight meta-deltas (phase, messageCount, lastToolName)
 * and fetches full messages from the server on demand.
 * 
 * WS protocol:
 *   → chat.send    { chatId, prompt, ... }
 *   → chat.resume  { chatId, taskId }
 *   → chat.cancel  { chatId, taskId }
 *   ← chat.delegated  { chatId, taskId }
 *   ← chat.meta       { chatId, phase, messageCount, lastToolName }
 *   ← chat.projectTransaction { chatId, projectId, transaction }
 *   ← chat.done       { chatId, taskId }
 *   ← chat.error      { chatId, error }
 */
export class ChatWsClient {
  constructor(opts) {
    this.opts = opts;
    /*
      opts:
      isOpenChat: (chatId) => boolean  (view callbacks run only for the chat the panel shows)
      getMessages: () => Array
      setMessages: (Array) => void
      onSessionId: (id) => void
      onBackgroundToggle: (isActive) => void
      onMetaHtml: (html) => void
      onDone: () => void
      onError: (errText, { reason, taskId, chatId }) => void  (errText is the server's text, '' when it sent none)
      onStatus: (status: ChatSocketStatus) => void
      onMeta: ({ phase, messageCount, lastToolName, thinkingStatus }) => void
      onProjectTransaction: ({ chatId, projectId, transaction }) => void
      pullMessages: (chatId, { final }) => Promise<void>
      onPulledChat: (chat, { final }) => Array|Promise<Array>
      buildSessionMetaHtml: (text) => string
    */
    this._chatWs = null;
    /** @type {ChatSocketStatus} */
    this._status = 'idle';
    /** @type {Map<string, ReturnType<typeof setInterval>>} Periodic pull timers per streaming chat */
    this._pullTimers = new Map();
    /** @type {Map<string, () => string>} Chats with a live listener, with the task id it follows */
    this._followedChats = new Map();
    /** @type {number} Last known messageCount from server */
    this._lastMessageCount = 0;
    this._chatCounts = new Map();
    /** @type {Set<() => void>} Ends a live listener of send or resume without a view update */
    this._liveListenerReleases = new Set();
    /** @type {number} Handed-over sends that still need the socket */
    this._handOverHolds = 0;
    this._disposeWhenIdle = false;
  }

  /**
   * Releases every live listener, pull timer and the socket without view updates, for a destroyed panel.
   * Runs go on in the server; the next send or resume opens a new socket.
   */
  dispose() {
    this._disposeWhenIdle = false;
    for (let release of [...this._liveListenerReleases]) release();
    for (let chatId of [...this._pullTimers.keys()]) this._stopPull(chatId);
    let ws = this._chatWs;
    this._chatWs = null;
    this._status = 'idle';
    if (!ws) return;
    ws.onopen = null;
    ws.onclose = null;
    try { ws.close(); } catch { /* already closed */ }
  }

  /**
   * A handed-over send keeps the socket until it is accepted, fails or ends. The returned release is called once.
   * @returns {() => void}
   */
  holdForHandOver() {
    this._handOverHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._handOverHolds -= 1;
      if (this._handOverHolds === 0 && this._disposeWhenIdle) this.dispose();
    };
  }

  /** Disposes at once when no handed-over send holds the socket, otherwise after the last one releases it. */
  disposeWhenIdle() {
    this._disposeWhenIdle = true;
    if (this._handOverHolds === 0) this.dispose();
  }

  /** The panel is in use again: a pending disposal request no longer closes the socket. */
  keepInUse() {
    this._disposeWhenIdle = false;
  }

  /** @returns {ChatSocketStatus} */
  get status() {
    return this._status;
  }

  /** @param {ChatSocketStatus} status */
  _setStatus(status) {
    if (this._status === status) return;
    this._status = status;
    this.opts.onStatus?.(status);
  }

  /**
   * View callbacks (status, sending state, messages) belong to the chat the panel shows.
   * @param {string} chatId
   * @returns {boolean}
   */
  _isOpenChat(chatId) {
    return this.opts.isOpenChat ? this.opts.isOpenChat(chatId) : true;
  }

  /**
   * Calls a view callback only while its chat is open.
   * @param {string} chatId
   * @param {string} name Option name, for example 'onMeta'
   * @param {...any} args
   */
  _notifyView(chatId, name, ...args) {
    if (this._isOpenChat(chatId)) this.opts[name]?.(...args);
  }

  _ensureChatWs() {
    if (this._chatWs && this._chatWs.readyState === WebSocket.OPEN) return this._chatWs;
    if (this._chatWs) {
      try { this._chatWs.close(); } catch (e) { /* already closed */ }
    }

    let base = new URL('.', location.href).href.replace(/^http/, 'ws');
    let ws = new WebSocket(`${base}ws/chat`);
    this._chatWs = ws;
    this._setStatus('connecting');
    ws.onopen = () => {
      if (this._chatWs === ws) this._setStatus('open');
    };
    ws.onclose = () => {
      if (this._chatWs !== ws) return;
      this._chatWs = null;
      this._setStatus('closed');
    };
    ws.onerror = () => {};
    return ws;
  }

  /**
   * Fetch current messages from server and update UI.
   * @param {string} chatId
   */
  async _pullMessages(chatId, detail = {}) {
    try {
      if (this.opts.pullMessages) {
        let changed = await this.opts.pullMessages(chatId, detail);
        if (changed === false) return;
        dashEmit("chat-live-updated", {
          id: chatId,
          chatId,
          final: detail.final === true,
          source: "pull",
          messageCount: this._lastMessageCount,
        });
        return;
      }
      let res = await fetch('/api/chats/get', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: chatId }),
      });
      if (!res.ok) return;
      let chat = await res.json();
      if (chat?.messages && this._isOpenChat(chatId)) {
        let messages = this.opts.onPulledChat
          ? await this.opts.onPulledChat(chat, detail)
          : chat.messages;
        this.opts.setMessages(messages || chat.messages);
        dashEmit("chat-live-updated", {
          id: chatId,
          chatId,
          final: detail.final === true,
          source: "pull",
          messageCount: chat.messageCount ?? chat.messages.length,
        });
        if (chat.sessionId && this.opts.onSessionId) {
          this.opts.onSessionId(chat.sessionId);
        }
      }
    } catch { /* A failed pull keeps the shown messages; the next pull retries */ }
  }

  /** @param {string} chatId Pulls its messages periodically while it streams */
  _startPull(chatId) {
    this._stopPull(chatId);
    this._pullTimers.set(chatId, setInterval(() => this._pullMessages(chatId), 30000));
  }

  /** @param {string} chatId */
  _stopPull(chatId) {
    clearInterval(this._pullTimers.get(chatId));
    this._pullTimers.delete(chatId);
    this._chatCounts.delete(chatId);
  }

  /**
   * A lightweight status update (no message content): live-update event for other views, live status for the chat.
   * @param {string} chatId
   * @param {{ phase?: string, messageCount?: number, lastToolName?: string, thinkingStatus?: string, taskId?: string }} params
   * @param {string} taskId
   */
  _applyMeta(chatId, params, taskId) {
    let { phase, messageCount, lastToolName, thinkingStatus } = params;
    if (this._chatCounts.get(chatId) !== messageCount && this._pullTimers.has(chatId) && this._isOpenChat(chatId)) {
      this._pullMessages(chatId);
    }
    this._chatCounts.set(chatId, messageCount);
    this._lastMessageCount = messageCount;
    dashEmit("chat-live-updated", {
      id: chatId,
      chatId,
      taskId: taskId || params.taskId || null,
      phase,
      messageCount,
      lastToolName,
      source: "meta",
    });
    this._notifyView(chatId, 'onMeta', { phase, messageCount, lastToolName, thinkingStatus });
  }

  /**
   * Ends the view's streaming state of a chat (background mark and live status).
   * @param {string} chatId
   */
  _endView(chatId) {
    this._notifyView(chatId, 'onBackgroundToggle', false);
    this._notifyView(chatId, 'onMeta', null);
  }

  /**
   * Marks a chat as followed by a live listener until the returned release runs.
   * @param {string} chatId
   * @param {() => string} taskId Task id the listener follows, '' while unknown
   * @returns {() => void}
   */
  _follow(chatId, taskId) {
    this._followedChats.set(chatId, taskId);
    return () => {
      if (this._followedChats.get(chatId) === taskId) this._followedChats.delete(chatId);
    };
  }

  send(chatId, prompt, chatParams, sessionId, options = {}) {
    if (portalCycle) {
      return trackChatRun(this, chatId, {
        prompt,
        params: chatParams,
        taskId: options.taskId,
        restart: options.method === 'chat.restart',
        onAccepted: options.onAccepted,
      });
    }
    return new Promise((resolve, reject) => {
      let ws = this._ensureChatWs();
      let startTime = Date.now();
      let activeTaskId = '';
      let ignoredTaskId = options.cancelTaskId || options.taskId || '';
      let timeout = null;
      let openErrorHandler = null;
      let onMessage = null;
      let onClose = null;
      let release = this._follow(chatId, () => activeTaskId);
      let isFinished = false;
      let accepted = false;
      let abandon = () => {
        if (isFinished) return;
        isFinished = true;
        cleanup();
        if (accepted) resolve('');
        else reject(runEndError('connection'));
      };
      this._liveListenerReleases.add(abandon);
      let cleanup = () => {
        this._liveListenerReleases.delete(abandon);
        this._stopPull(chatId);
        release();
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
        if (onMessage) ws.removeEventListener('message', onMessage);
        if (onClose) ws.removeEventListener('close', onClose);
        if (openErrorHandler) ws.removeEventListener('error', openErrorHandler);
      };
      this._notifyView(chatId, 'onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: '' });

      let sendMsg = () => {
        let params = { ...chatParams, chatId, prompt };
        if (!params.timeout) params.timeout = 600;
        if (sessionId) params.sessionId = sessionId;
        if (options.taskId) params.taskId = options.taskId;
        ws.send(JSON.stringify({ method: options.method || 'chat.send', params }));
      };

      // The socket closed before the run ended: the view ends the stop mode and says the connection was lost.
      onClose = () => {
        if (isFinished) return;
        isFinished = true;
        cleanup();
        this._endView(chatId);
        this._pullMessages(chatId, { final: true });
        if (!accepted) {
          reject(runEndError('connection'));
          return;
        }
        this._notifyView(chatId, 'onError', '', { chatId, taskId: activeTaskId, reason: 'connection' });
        resolve('');
      };
      ws.addEventListener('close', onClose);

      onMessage = (e) => {
        try {
          let msg = JSON.parse(e.data);
          let evChatId = msg.params?.chatId;
          if (evChatId && evChatId !== chatId) return;
          let eventTaskId = msg.params?.taskId || '';
          if (eventTaskId && ignoredTaskId && eventTaskId === ignoredTaskId) return;
          if (eventTaskId && activeTaskId && eventTaskId !== activeTaskId) return;
          
          switch (msg.method) {
            case 'chat.delegated': {
              // Server created the task — start periodic pulling for messages
              activeTaskId = msg.params?.taskId || activeTaskId;
              accepted = true;
              this._notifyView(chatId, 'onTaskStarted', msg.params || {});
              this._startPull(chatId);
              options.onAccepted?.();
              break;
            }

            case 'chat.meta': {
              this._applyMeta(chatId, msg.params, eventTaskId || activeTaskId);
              break;
            }

            case 'chat.projectTransaction': {
              this._notifyView(chatId, 'onProjectTransaction', msg.params);
              break;
            }

            case 'chat.done': {
              isFinished = true;
              cleanup();
              this._endView(chatId);

              // Fetch final messages from server — single source of truth
              setTimeout(() => {
                this._pullMessages(chatId, { final: true }).then(() => {
                  dashEmit("chats-updated");
                }).catch(() => {
                  dashEmit("chats-updated");
                }).finally(() => {
                  this._notifyView(chatId, 'onDone', msg.params || {});
                  resolve('');
                });
              }, 500);

              break;
            }

            case 'chat.error': {
              isFinished = true;
              cleanup();
              this._endView(chatId);

              // Fetch current state from server
              this._pullMessages(chatId).then(() => {
                dashEmit("chats-updated");
                this._notifyView(chatId, 'onDone', msg.params || {});
              }).catch(() => {
                this._notifyView(chatId, 'onDone', msg.params || {});
              });

              let errText = msg.params?.text || msg.params?.error || '';
              this._notifyView(chatId, 'onError', errText, { ...msg.params, reason: 'run' });
              resolve(errText);
              break;
            }

          case 'chat.resumed': {
            // Resume confirmed — start pulling
            this._notifyView(chatId, 'onTaskStarted', msg.params || {});
            this._startPull(chatId);
              break;
            }
          }
        } catch (e) { console.error('[ChatWsClient] WS message parse error:', e); }
      };

      ws.addEventListener('message', onMessage);

      timeout = setTimeout(() => {
        if (isFinished) return;
        isFinished = true;
        cleanup();
        this._endView(chatId);
        if (!accepted) {
          reject(runEndError('timeout'));
          return;
        }
        this._notifyView(chatId, 'onError', '', { chatId, taskId: activeTaskId, reason: 'timeout' });
        resolve('');
      }, 600_000);

      if (ws.readyState === WebSocket.OPEN) {
        sendMsg();
      } else {
        ws.addEventListener('open', () => sendMsg(), { once: true });
        openErrorHandler = () => {
          isFinished = true;
          cleanup();
          reject(runEndError('connection'));
        };
        ws.addEventListener('error', openErrorHandler, { once: true });
      }
    });
  }

  restart(chatId, prompt, chatParams, sessionId, taskId, onAccepted) {
    return this.send(chatId, prompt, chatParams, sessionId, {
      method: 'chat.restart',
      taskId,
      cancelTaskId: taskId,
      onAccepted,
    });
  }

  stop(chatId, taskId) {
    if (portalCycle) {
      return runCommand('cancel', { chatId, taskId }).then(result => {
        if (!result.ok) throw new Error(result.error);
      }).catch(error => this._notifyView(chatId, 'onError', error.message, { chatId, taskId, reason: 'run' }));
    }
    let ws = this._ensureChatWs();
    let sendCancel = () => ws.send(JSON.stringify({ method: 'chat.cancel', params: { chatId, taskId } }));
    if (ws.readyState === WebSocket.OPEN) sendCancel();
    else ws.addEventListener('open', sendCancel, { once: true });
  }

  resume(chatId, taskId) {
    this._notifyView(chatId, 'onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: 'Reconnecting...' });
    this._notifyView(chatId, 'onBackgroundToggle', true);

    // A listener of this client already follows the chat (for example A, B, A during a run): no second one.
    let followedTaskId = this._followedChats.get(chatId)?.();
    if (followedTaskId !== undefined && (!followedTaskId || followedTaskId === taskId)) return;
    if (portalCycle) return trackChatRun(this, chatId, { taskId });

    let ws = this._ensureChatWs();
    let timeout = null;
    let onMessage = null;
    let onClose = null;
    let release = this._follow(chatId, () => taskId);
    let cleanup = () => {
      this._liveListenerReleases.delete(cleanup);
      this._stopPull(chatId);
      release();
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      if (onMessage) ws.removeEventListener('message', onMessage);
      if (onClose) ws.removeEventListener('close', onClose);
    };

    let sendMsg = () => {
      ws.send(JSON.stringify({ method: 'chat.resume', params: { chatId, taskId } }));
    };

    this._liveListenerReleases.add(cleanup);

    // A closed socket ends the resume: the view leaves the stop mode and offers Retry (the task may still run).
    onClose = () => {
      cleanup();
      this._endView(chatId);
      this._notifyView(chatId, 'onError', '', { chatId, taskId, reason: 'connection' });
    };
    ws.addEventListener('close', onClose);

    timeout = setTimeout(() => {
      cleanup();
      this._endView(chatId);
      this._notifyView(chatId, 'onError', '', { chatId, taskId, reason: 'timeout' });
    }, 600_000);

    onMessage = (e) => {
      try {
        let msg = JSON.parse(e.data);
        let evChatId = msg.params?.chatId;
        if (evChatId && evChatId !== chatId) return;

        switch (msg.method) {
          case 'chat.resumed': {
            // Resume confirmed — start periodic message pulling
            this._startPull(chatId);
            this._notifyView(chatId, 'onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: 'Reconnected' });
            break;
          }

          case 'chat.meta': {
            this._applyMeta(chatId, msg.params, msg.params?.taskId || taskId);
            break;
          }

          case 'chat.projectTransaction': {
            this._notifyView(chatId, 'onProjectTransaction', msg.params);
            break;
          }

          case 'chat.done': {
            cleanup();
            this._endView(chatId);
            this._pullMessages(chatId, { final: true }).then(() => {
              dashEmit("chats-updated");
            }).catch(() => {
              dashEmit("chats-updated");
            }).finally(() => {
              this._notifyView(chatId, 'onDone', msg.params || {});
            });
            break;
          }

          case 'chat.error': {
            cleanup();
            this._endView(chatId);
            this._pullMessages(chatId);

            let errText = msg.params?.text || msg.params?.error || '';
            this._notifyView(chatId, 'onError', errText, { chatId, taskId, reason: 'run' });
            break;
          }
        }
      } catch (e) { console.error('[ChatWsClient] WS message parse error:', e); }
    };
    ws.addEventListener('message', onMessage);

    if (ws.readyState === WebSocket.OPEN) {
      sendMsg();
    } else {
      ws.addEventListener('open', sendMsg, { once: true });
    }
  }
}
