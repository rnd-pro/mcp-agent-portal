import { ICONS } from '../common/icons.js';
import { emit as dashEmit } from '../dashboard-state.js';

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
      onError: (errText) => void
      onMeta: ({ phase, messageCount, lastToolName, thinkingStatus }) => void
      onProjectTransaction: ({ chatId, projectId, transaction }) => void
      pullMessages: (chatId, { final }) => Promise<void>
      onPulledChat: (chat, { final }) => Array|Promise<Array>
      buildSessionMetaHtml: (text) => string
    */
    this._chatWs = null;
    /** @type {Map<string, ReturnType<typeof setInterval>>} Periodic pull timers per streaming chat */
    this._pullTimers = new Map();
    /** @type {Map<string, () => string>} Chats with a live listener, with the task id it follows */
    this._followedChats = new Map();
    /** @type {number} Last known messageCount from server */
    this._lastMessageCount = 0;
    /** @type {Set<() => void>} Ends a live listener of send or resume without a view update */
    this._liveListenerReleases = new Set();
  }

  /**
   * Releases every live listener, pull timer and the socket without view updates, for a destroyed panel.
   * Runs go on in the server; the next send or resume opens a new socket.
   */
  dispose() {
    for (let release of [...this._liveListenerReleases]) release();
    for (let chatId of [...this._pullTimers.keys()]) this._stopPull(chatId);
    let ws = this._chatWs;
    this._chatWs = null;
    if (!ws) return;
    ws.onclose = null;
    try { ws.close(); } catch { /* already closed */ }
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
    this._chatWs = new WebSocket(`${base}ws/chat`);
    this._chatWs.onclose = () => { this._chatWs = null; };
    this._chatWs.onerror = () => {};
    return this._chatWs;
  }

  /**
   * Fetch current messages from server and update UI.
   * @param {string} chatId
   */
  async _pullMessages(chatId, detail = {}) {
    try {
      if (this.opts.pullMessages) {
        await this.opts.pullMessages(chatId, detail);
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
    } catch (e) {
      // Non-critical: pull failure doesn't break the flow
    }
  }

  /**
   * Start periodic message pulling during streaming.
   * @param {string} chatId
   */
  _startPull(chatId) {
    this._stopPull(chatId);
    this._pullTimers.set(chatId, setInterval(() => this._pullMessages(chatId), 2000));
  }

  /**
   * @param {string} chatId
   */
  _stopPull(chatId) {
    clearInterval(this._pullTimers.get(chatId));
    this._pullTimers.delete(chatId);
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
      let abandon = () => {
        if (isFinished) return;
        isFinished = true;
        cleanup();
        resolve('');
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
      
      // Show initial thinking indicator via onMeta
      this._notifyView(chatId, 'onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: '' });

      let sendMsg = () => {
        let params = { ...chatParams, chatId, prompt };
        if (!params.timeout) params.timeout = 600;
        if (sessionId) params.sessionId = sessionId;
        if (options.taskId) params.taskId = options.taskId;
        ws.send(JSON.stringify({ method: options.method || 'chat.send', params }));
      };

      onClose = () => {
        if (isFinished) return;
        isFinished = true;
        cleanup();
        this._endView(chatId);

        // Fetch final state from server
        this._pullMessages(chatId, { final: true }).then(() => {
          if (!this._isOpenChat(chatId)) return;
          let msgs = [...this.opts.getMessages()];
          msgs.push({ role: 'system', text: `${ICONS.WAIT} Process crashed or connection closed unexpectedly.` });
          this.opts.setMessages(msgs);
        });
        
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
              this._notifyView(chatId, 'onTaskStarted', msg.params || {});
              this._startPull(chatId);
              break;
            }

            case 'chat.meta': {
              // Lightweight status update — no message content
              let { phase, messageCount, lastToolName, thinkingStatus } = msg.params;
              this._lastMessageCount = messageCount;
              dashEmit("chat-live-updated", {
                id: chatId,
                chatId,
                taskId: eventTaskId || activeTaskId || msg.params?.taskId || null,
                phase,
                messageCount,
                lastToolName,
                source: "meta",
              });
              this._notifyView(chatId, 'onMeta', { phase, messageCount, lastToolName, thinkingStatus });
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

              let errText = msg.params?.text || msg.params?.error || 'Unknown error';
              this._notifyView(chatId, 'onError', errText, msg.params || {});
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
        resolve('');
      }, 600_000);

      if (ws.readyState === WebSocket.OPEN) {
        sendMsg();
      } else {
        ws.addEventListener('open', () => sendMsg(), { once: true });
        openErrorHandler = () => {
          isFinished = true;
          cleanup();
          reject(new Error('WebSocket connection failed'));
        };
        ws.addEventListener('error', openErrorHandler, { once: true });
      }
    });
  }

  restart(chatId, prompt, chatParams, sessionId, taskId) {
    return this.send(chatId, prompt, chatParams, sessionId, {
      method: 'chat.restart',
      taskId,
      cancelTaskId: taskId,
    });
  }

  stop(chatId, taskId) {
    let ws = this._ensureChatWs();
    let sendCancel = () => {
      ws.send(JSON.stringify({ method: 'chat.cancel', params: { chatId, taskId } }));
    };
    if (ws.readyState === WebSocket.OPEN) {
      sendCancel();
    } else {
      ws.addEventListener('open', sendCancel, { once: true });
    }
  }

  resume(chatId, taskId) {
    this._notifyView(chatId, 'onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: 'Reconnecting...' });
    this._notifyView(chatId, 'onBackgroundToggle', true);

    // A listener of this client already follows the chat (for example A, B, A during a run): no second one.
    let followedTaskId = this._followedChats.get(chatId)?.();
    if (followedTaskId !== undefined && (!followedTaskId || followedTaskId === taskId)) return;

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

    onClose = () => {
      cleanup();
      this._endView(chatId);
    };
    ws.addEventListener('close', onClose);

    timeout = setTimeout(() => {
      cleanup();
      this._endView(chatId);
      this._notifyView(chatId, 'onError', 'Task resume timed out.');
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
            let { phase, messageCount, lastToolName, thinkingStatus } = msg.params;
            this._lastMessageCount = messageCount;
            dashEmit("chat-live-updated", {
              id: chatId,
              chatId,
              taskId: msg.params?.taskId || taskId || null,
              phase,
              messageCount,
              lastToolName,
              source: "meta",
            });
            this._notifyView(chatId, 'onMeta', { phase, messageCount, lastToolName, thinkingStatus });
            break;
          }

          case 'chat.projectTransaction': {
            this._notifyView(chatId, 'onProjectTransaction', msg.params);
            break;
          }

          case 'chat.done': {
            cleanup();
            this._endView(chatId);

            // Fetch final state from server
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
            
            // Fetch current state from server
            this._pullMessages(chatId);

            let errText = msg.params?.text || msg.params?.error || 'Task failed';
            this._notifyView(chatId, 'onError', errText);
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
