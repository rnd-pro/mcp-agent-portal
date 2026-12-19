/**
 * Embedded before the Portal bundle in the temporary test document. Keep this function self-contained.
 * @param {{ mode: string, browser: string, build: string, projects: string[] }} options
 * @returns {Promise<void>} Navigates to the local report once measurements finish.
 */
export async function comparePortal({ browser, mode, build, projects }) {
  let sockets = [];
  let errors = 0;
  let boardLoads = 0;
  document.addEventListener('workflow-board-loaded', () => boardLoads++);
  let bytes = 0;
  let frames = 0;
  let encoder = new TextEncoder();
  let initiallyHidden = document.hidden;
  let hidden = false;
  window.addEventListener('error', () => errors++);
  window.addEventListener('unhandledrejection', () => errors++);
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      sockets.push(this);
      this.addEventListener('message', event => {
        frames++;
        bytes += typeof event.data === 'string' ? encoder.encode(event.data).length : event.data.size ?? event.data.byteLength;
      });
    }
  };
  let traffic = () => {
    let entries = performance.getEntriesByType('resource');
    let api = {};
    for (let entry of entries) {
      let path = new URL(entry.name).pathname;
      if (path.startsWith('/api/')) api[path] = (api[path] || 0) + 1;
    }
    let httpBytes = entries.every(entry => Number.isFinite(entry.transferSize))
      ? entries.reduce((sum, entry) => sum + entry.transferSize, 0) : null;
    let result = { requests: entries.length, api, httpBytes, wsReceivedBytes: bytes, wsReceivedFrames: frames, boardLoads };
    boardLoads = 0;
    frames = bytes = 0;
    performance.clearResourceTimings();
    return result;
  };
  let frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  let wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let tab = id => document.querySelector('project-tabs')?.getTabsElements?.().find(item => item.$?.id === id);
  let visibleCard = index => {
    let id = index === 0 ? 'fixture-card-1' : 'fixture-card-3';
    return document.querySelector('[data-sn-board-card-id="' + id + '"]')?.getClientRects().length;
  };
  let show = async (index, navigate) => {
    let id = projects[index];
    let route = '#workflow-board?project=' + id;
    let start = performance.now();
    if (navigate === 'click') tab(id).click();
    if (navigate === 'warm') location.hash = route;
    while (new URLSearchParams(location.hash.split('?')[1]).get('project') !== id
      || tab(id)?.getAttribute('aria-selected') !== 'true' || !visibleCard(index)) {
      if (performance.now() - start > 10000) throw new Error('Board or active tab did not appear');
      await frame();
    }
    await frame();
    if (!visibleCard(index) || visibleCard(1 - index)) throw new Error('Unexpected board after navigation');
    let end = performance.now();
    await wait(150);
    return Math.round(navigate ? end - start : end);
  };

  let result = { browser, mode, build, userAgent: navigator.userAgent, initiallyHidden, ok: false };
  let observeWindow = async () => {
    // A WKWebView can load the document before its window is on screen.
    if (document.hidden) {
      await new Promise((resolve, reject) => {
        let timeout = setTimeout(() => reject(new Error('Window did not become visible')), 10000);
        document.addEventListener('visibilitychange', () => {
          clearTimeout(timeout);
          resolve();
        }, { once: true });
      });
    }
    document.addEventListener('visibilitychange', () => { hidden ||= document.hidden; });
    result.viewport = [innerWidth, innerHeight];
    result.scale = devicePixelRatio;
  };
  let checkWindow = () => {
    if (hidden || document.hidden) throw new Error('Window hidden during measurement');
    if (errors) throw new Error('Browser errors during measurement');
    if (result.viewport[0] !== innerWidth || result.viewport[1] !== innerHeight || result.scale !== devicePixelRatio) {
      throw new Error('Viewport changed during measurement');
    }
  };
  let measureColdStart = async () => {
    let usableMs = await show(0);
    result.locale = document.documentElement.lang;
    if (result.locale !== 'ru') throw new Error('Expected ru locale');
    result.cold = {
      firstContentfulPaintMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      navigationBytes: performance.getEntriesByType('navigation')[0]?.transferSize ?? null,
      usableMs,
      ...traffic(),
    };
  };
  let measureSwitches = async () => {
    // Visit each board by URL first, so both tabs remember their board routes.
    await show(1, 'warm');
    await show(0, 'warm');
    traffic();
    let samples = [];
    for (let i = 0; i < 30; i++) samples.push(await show(1 - i % 2, 'click'));
    let sorted = [...samples].sort((a, b) => a - b);
    result.switches = { samples, medianMs: (sorted[14] + sorted[15]) / 2, p95Ms: sorted[28], worstMs: sorted[29], ...traffic() };
  };
  let assertMux = index => {
    if (sockets.length !== index + 1 || sockets[index].readyState !== WebSocket.OPEN
      || new URL(sockets[index].url).pathname !== '/portal/mux') throw new Error('Expected one open mux socket');
  };
  let reconnect = async () => {
    // Reconnect after the idle sample. Require a new board publication on the original route.
    let start = performance.now();
    sockets[0].close(4000, 'Comparison reconnect');
    while (sockets[1]?.readyState !== WebSocket.OPEN || !boardLoads || !visibleCard(0)) {
      if (performance.now() - start > 10000) throw new Error('Board did not recover after disconnect');
      await frame();
    }
    let recoveredMs = Math.round(performance.now() - start);
    await wait(150);
    result.reconnect = { recoveredMs, ...traffic() };
    assertMux(1);
    if (sockets[0].readyState !== WebSocket.CLOSED || tab(projects[0])?.getAttribute('aria-selected') !== 'true'
      || !visibleCard(0) || visibleCard(1)) throw new Error('Unexpected state after reconnect');
  };
  let checkTransport = async enabled => {
    result.sockets = sockets.map(socket => new URL(socket.url).pathname);
    if (enabled) {
      assertMux(0);
      await reconnect();
      for (let { api } of [result.switches, result.idle, result.reconnect]) {
        if (api['/api/workflow-board'] || api['/api/projects/tabs/summary']) throw new Error('Redundant board or summary fetch');
      }
    } else if (!result.sockets.includes('/ws/state') || result.sockets.includes('/portal/mux')) {
      throw new Error('Expected the fallback transport');
    }
  };

  try {
    let enabled = document.querySelector('meta[name="portal-cycle"]')?.content === '1';
    if (enabled !== (mode === 'mux')) throw new Error('Unexpected transport mode');
    performance.setResourceTimingBufferSize(2000);
    await observeWindow();
    await measureColdStart();
    await measureSwitches();
    checkWindow();
    await wait(60000);
    result.idle = { seconds: 60, ...traffic() };
    await checkTransport(enabled);
    checkWindow();
    if (result.switches.p95Ms >= 300) throw new Error('p95 outside the target');
    result.ok = true;
  } catch (error) {
    result.failure = error.message;
  }
  result.errors = errors;
  // Keep the report in the browser fragment. Only the pass/fail bit goes to the server.
  location.replace('/comparison.html?ok=' + Number(result.ok) + '#' + encodeURIComponent(JSON.stringify(result)));
}
