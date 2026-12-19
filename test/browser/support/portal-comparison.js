/**
 * Embedded before the Portal bundle in the temporary test document. Keep this function self-contained.
 * @param {{ mode: string, browser: string, build: string, projects: string[] }} options
 * @returns {Promise<void>} Navigates to the local report once measurements finish.
 */
export async function comparePortal({ browser, mode, build, projects }) {
  let sockets = [];
  let errors = 0;
  let bytes = 0;
  let frames = 0;
  let encoder = new TextEncoder();
  let hidden = document.hidden;
  document.addEventListener('visibilitychange', () => { hidden ||= document.hidden; });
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
    let result = { requests: entries.length, api, httpBytes, wsReceivedBytes: bytes, wsReceivedFrames: frames };
    frames = bytes = 0;
    performance.clearResourceTimings();
    return result;
  };
  let frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  let wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let tab = id => document.querySelector('project-tabs')?.getTabsElements?.().find(item => item.$?.id === id);
  let show = async (index, navigate) => {
    let id = projects[index];
    let route = '#workflow-board?project=' + id;
    let selector = index === 0 ? '[data-sn-board-card-id="fixture-card-1"]' : '[data-sn-board-card-id="fixture-card-3"]';
    let start = performance.now();
    if (navigate === 'click') tab(id).click();
    if (navigate === 'warm') location.hash = route;
    while (new URLSearchParams(location.hash.split('?')[1]).get('project') !== id
      || tab(id)?.getAttribute('aria-selected') !== 'true' || !document.querySelector(selector)?.getClientRects().length) {
      if (performance.now() - start > 10000) throw new Error('Board or active tab did not appear');
      await frame();
    }
    await frame();
    let end = performance.now();
    await wait(150);
    return Math.round(navigate ? end - start : end);
  };

  let result = { browser, mode, build, userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], ok: false };
  try {
    let enabled = document.querySelector('meta[name="portal-cycle"]')?.content === '1';
    if (enabled !== (mode === 'mux')) throw new Error('Unexpected transport mode');
    performance.setResourceTimingBufferSize(2000);
    let usableMs = await show(0);
    result.locale = document.documentElement.lang;
    if (result.locale !== 'ru') throw new Error('Expected ru locale');
    result.cold = {
      firstContentfulPaintMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      navigationBytes: performance.getEntriesByType('navigation')[0]?.transferSize ?? null,
      usableMs,
      ...traffic(),
    };
    // Visit each board by URL first, so both tabs remember their board routes.
    await show(1, 'warm');
    await show(0, 'warm');
    traffic();
    let samples = [];
    for (let i = 0; i < 30; i++) samples.push(await show(1 - i % 2, 'click'));
    let sorted = [...samples].sort((a, b) => a - b);
    result.switches = { samples, medianMs: (sorted[14] + sorted[15]) / 2, p95Ms: sorted[28], worstMs: sorted[29], ...traffic() };
    await wait(60000);
    result.idle = { seconds: 60, ...traffic() };
    result.sockets = sockets.map(socket => new URL(socket.url).pathname);
    result.errors = errors;
    if (hidden || errors) throw new Error('Hidden tab or browser errors');
    if (enabled) {
      if (sockets.length !== 1 || result.sockets[0] !== '/portal/mux' || sockets[0].readyState !== WebSocket.OPEN) {
        throw new Error('Expected one open mux socket');
      }
      for (let { api } of [result.switches, result.idle]) {
        if (api['/api/workflow-board'] || api['/api/projects/tabs/summary']) throw new Error('Redundant board or summary fetch');
      }
    } else if (!result.sockets.includes('/ws/state') || result.sockets.includes('/portal/mux')) {
      throw new Error('Expected the fallback transport');
    }
    if (result.switches.p95Ms >= 300) throw new Error('p95 outside the target');
    result.ok = true;
  } catch (error) {
    result.failure = error.message;
  }
  // Keep the report in the browser fragment. Only the pass/fail bit goes to the server.
  location.replace('/comparison.html?ok=' + Number(result.ok) + '#' + encodeURIComponent(JSON.stringify(result, null, 2)));
}
