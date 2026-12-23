/**
 * demo-adapter.js — Mock adapter for Agent Portal demo.
 *
 * Intercepts fetch() and WebSocket to serve mock data,
 * enabling a fully interactive demo without a backend.
 */
import { chats, generateEvent } from './mock-data.js';
import { answerDemoRequest } from './demo-routes.js';

// ── Fetch Interceptor ────────────────────────────────────────────

const _realFetch = window.fetch.bind(window);

/**
 * Answers /api requests from the demo routes and passes everything else to the browser.
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function mockFetch(input, init) {
  let request = input instanceof Request ? input : null;
  let url = new URL(request ? request.url : String(input), location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return _realFetch(input, init);

  let body = {};
  try {
    body = JSON.parse(String(init?.body ?? (request ? await request.clone().text() : '{}'))) || {};
  } catch {
    // The demo reads JSON bodies only.
  }
  let method = (init?.method || request?.method || 'GET').toUpperCase();
  let { data, status } = await answerDemoRequest(method, url, body);
  init?.signal?.throwIfAborted();
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

window.fetch = mockFetch;

// ── WebSocket Interceptor ────────────────────────────────────────

const _RealWebSocket = window.WebSocket;

class MockWebSocket extends EventTarget {
  constructor(url, protocols) {
    super();
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.CONNECTING = 0;
    this.OPEN = 1;
    this.CLOSING = 2;
    this.CLOSED = 3;
    this._timers = [];

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      parsedUrl = { pathname: url };
    }

    let isMonitor = parsedUrl.pathname?.includes('/ws/monitor');
    let isState = parsedUrl.pathname?.includes('/ws/state');
    let isChat = parsedUrl.pathname?.includes('/ws/chat');

    if (!isMonitor && !isState && !isChat) {
      // Not a known WS endpoint — try real WS (will likely fail in demo)
      // Instead of erroring, just simulate a silent open+close
      setTimeout(() => {
        this.readyState = 1;
        this._emit('open', new Event('open'));
        // Stay open silently
      }, 50);
      return;
    }

    // Simulate open
    setTimeout(() => {
      this.readyState = 1;
      this._emit('open', new Event('open'));

      if (isState) {
        // Send initial state snapshot
        this._send({
          method: 'snapshot',
          params: {
            v: 1,
            serverVersion: '1.0.0-alpha.4+demo',
            state: {
              tasks: {},
              chats: Object.fromEntries(chats.map(c => [c.id, { id: c.id, name: c.name, projectId: c.projectId, adapter: c.adapter, status: 'idle' }])),
              ui: { theme: 'dark' },
            },
          },
        });
      }

      if (isMonitor) {
        // Send initial snapshot
        this._send({
          method: 'snapshot',
          params: {
            state: {
              project: {
                name: 'mcp-agent-portal',
                path: '/workspace/agent-portal',
                color: '#4c8bf5',
                agents: 2,
                pid: 41200,
              },
            },
          },
        });

        // Simulate periodic events
        let eventIdx = 30;
        let timer = setInterval(() => {
          if (this.readyState !== 1) return;
          let evt = generateEvent(eventIdx++);
          this._send({ method: 'event', params: evt });
        }, 4000 + Math.random() * 3000);
        this._timers.push(timer);

        // Simulate agent count changes
        let agentTimer = setInterval(() => {
          if (this.readyState !== 1) return;
          let agents = Math.floor(Math.random() * 4);
          this._send({
            method: 'patch',
            params: { path: 'project.agents', value: agents },
          });
        }, 8000 + Math.random() * 5000);
        this._timers.push(agentTimer);
      }
    }, 100);
  }

  _send(data) {
    if (this.readyState !== 1) return;
    let event = new MessageEvent('message', { data: JSON.stringify(data) });
    this._emit('message', event);
  }

  _emit(type, event) {
    this.dispatchEvent(event);
    let handler = this['on' + type];
    if (typeof handler === 'function') handler.call(this, event);
  }

  send(data) {
    // Ignore sends from the app — demo doesn't process incoming messages
  }

  close(code, reason) {
    this.readyState = 3;
    for (let t of this._timers) clearInterval(t);
    this._timers = [];
    let event = new CloseEvent('close', { code: code || 1000, reason: reason || '' });
    this._emit('close', event);
  }
}

// Replace global WebSocket
window.WebSocket = MockWebSocket;

// ── Demo Badge ───────────────────────────────────────────────────

customElements.whenDefined('app-shell').then(() => {
  let badge = document.createElement('span');
  badge.className = 'app-env-badge';
  badge.textContent = 'Live demo';
  document.querySelector('app-shell .topbar-left').append(badge);
});

console.log(
  '%c🚀 Agent Portal — LIVE DEMO MODE%c\nAll data is simulated. No backend required.',
  'color: #a855f7; font-size: 14px; font-weight: bold;',
  'color: #888; font-size: 12px;'
);
