import fs from 'node:fs';
import path from 'node:path';
// Page helpers of the desktop panel rehearsal. Functions named readPanel, buttonCentre, focusSource and
// simulateDrainTimeout run inside the page through page.evaluate and must not reference module scope.
/**
 * Reads the rendered Runtime Control panel: text of the bound nodes in template order, and the buttons by label.
 * Runs inside the page; walks shadow roots so that it works whether Symbiote renders shadow or light DOM.
 */
export function readPanel() {
  let walk = (root, acc) => {
    for (let el of root.querySelectorAll('*')) {
      acc.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, acc);
    }
    return acc;
  };
  let host = walk(document, []).find((el) => el.localName === 'rc-desktop-release');
  if (!host) return { found: false, bodyText: (document.body?.innerText ?? '').slice(0, 300) };
  let inside = walk(host.shadowRoot ?? host, []);
  let textOf = (el) => (el.innerText ?? el.textContent ?? '').trim();
  let visibleOf = (el) => {
    let rect = el.getBoundingClientRect();
    return !el.closest('[hidden]') && rect.width > 0 && rect.height > 0;
  };
  let bound = inside.filter((el) => el.matches('div.rtc-summary-note, div.rtc-instance-name, pre.rtc-summary-note, sn-banner'));
  let names = ['runtimeInfo', 'runtimeWarning', 'stagedText', 'notes', 'previewText', 'status', 'error'];
  let texts = {};
  names.forEach((name, index) => {
    let el = bound[index];
    texts[name] = el ? { text: textOf(el), visible: visibleOf(el) } : null;
  });
  let buttons = inside.filter((el) => el.localName === 'sn-button').map((el) => ({
    label: textOf(el),
    visible: visibleOf(el),
    enabled: !(el.hasAttribute('disabled') || el.disabled === true),
  }));
  let input = inside.find((el) => el.localName === 'input');
  let allText = inside.map(textOf).join('\n');
  return {
    found: true,
    texts,
    buttons,
    source: input ? { visible: visibleOf(input), enabled: !input.disabled, value: input.value } : null,
    missingKey: /\bportal\.[a-zA-Z]+\.[a-zA-Z.]+/.test(allText),
    bundles: performance.getEntriesByType('resource').map((entry) => entry.name)
      .filter((name) => /\/app-[^/]+\.js$/.test(name)),
  };
}

/**
 * Centre of the visible button with the given label, after scrolling it into view. Runs inside the page.
 * @param {string} label
 */
export function buttonCentre(label) {
  let walk = (root, acc) => {
    for (let el of root.querySelectorAll('*')) {
      acc.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, acc);
    }
    return acc;
  };
  let host = walk(document, []).find((el) => el.localName === 'rc-desktop-release');
  if (!host) return null;
  let button = walk(host.shadowRoot ?? host, []).find((el) => el.localName === 'sn-button'
    && (el.innerText ?? el.textContent ?? '').trim() === label);
  if (!button) return null;
  button.scrollIntoView({ block: 'center' });
  let rect = button.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/**
 * Focuses the panel source input and selects its whole content. Runs inside the page.
 */
export function focusSource() {
  let walk = (root, acc) => {
    for (let el of root.querySelectorAll('*')) {
      acc.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, acc);
    }
    return acc;
  };
  let host = walk(document, []).find((el) => el.localName === 'rc-desktop-release');
  let input = host && walk(host.shadowRoot ?? host, []).find((el) => el.localName === 'input');
  if (!input) return null;
  input.scrollIntoView({ block: 'center' });
  input.focus();
  input.select();
  let rect = input.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/**
 * Answers the start request of the panel with the body the real route returns for drain_timeout
 * (desktop-runtime-routes.js: json(res, { error, code }, 409)). No other request is changed. Runs inside the page.
 */
export function simulateDrainTimeout() {
  let original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    let url = typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/runtime/continuity/desktop/start')) {
      return Promise.resolve(new Response(JSON.stringify({
        error: 'The runtime did not drain before the deadline.',
        code: 'drain_timeout',
      }), { status: 409, headers: { 'content-type': 'application/json' } }));
    }
    return original(input, init);
  };
  return true;
}

/**
 * Dispatches a real left click at the given viewport point.
 * @param {{send: (method: string, params: object) => Promise<any>}} page
 * @param {{x: number, y: number}} point
 */
export async function clickAt(page, point) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

/** Only directories created by a rehearsal run may be changed by this driver. */
export function underRehearsalRoot(target) {
  return fs.realpathSync(target).split(path.sep).some((segment) => segment.startsWith('install-rehearsal-'));
}
