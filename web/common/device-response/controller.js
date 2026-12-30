// The device response of one theme root: its parts, its displays and the one frame loop that moves them. The loop runs
// only while something is moving or a calm pattern runs in a visible, in-view page without reduced motion. Anything
// else is written in its true state at once and draws nothing.

import { advance, newPart } from './motion.js';
import { changeDisplay, releaseDisplays, restoreDisplays, settleDisplays } from './displays.js';
import { CSS_TIMES, checkKind, checkState, checkValue, responseOf } from './values.js';

const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';
const KEYS_THAT_PRESS = new Set(['Enter', ' ']);
/** The time writers of the living responses of each root, in creation order; the last one holds the times on the root. */
const timeWriters = new WeakMap();

/**
 * @param {HTMLElement} root
 */
function publishTimes(root) {
  timeWriters.get(root)?.at(-1)?.();
}

/**
 * Takes one response's time writer off its root. The latest writer left writes its times again; without any, the
 * times are removed from the root.
 * @param {HTMLElement} root
 * @param {() => void} writer
 */
function withdrawTimes(root, writer) {
  let writers = timeWriters.get(root) ?? [];
  writers.splice(writers.indexOf(writer), 1);
  if (writers.length) {
    publishTimes(root);
    return;
  }
  timeWriters.delete(root);
  for (let name of Object.keys(CSS_TIMES)) root.style.removeProperty(`--device-${name}`);
}

/**
 * True when a mutation removes something other than the module's own remnants.
 * @param {MutationRecord[]} records
 */
function removesPage(records) {
  return records.some((record) => [...record.removedNodes].some((node) => !(node instanceof Element && node.hasAttribute('data-device-remnant'))));
}

/**
 * True when an element is inside the root, or is connected to the page outside it, such as a portal.
 * @param {HTMLElement} root
 * @param {Element} el
 */
function placed(root, el) {
  return root.contains(el) || el.isConnected;
}

/**
 * @typedef {object} PartOptions
 * @property {'indicator'|'backlight'|'key'|'knob'|'meter'} kind
 * @property {string} state one of the states of values.js
 * @property {boolean} [lit] for a key: the accepted state; for an indicator or backlight: false keeps it dark
 * @property {number} [value] for a knob or a meter, 0 to 1
 */

/**
 * @param {{ root: HTMLElement, response?: Record<string, unknown> }} options
 * @returns {{
 *   part: (el: HTMLElement, options: PartOptions) => void,
 *   display: (el: HTMLElement, apply: () => void, kind?: 'lcd'|'emissive') => void,
 *   dispose: () => void,
 * }}
 */
export function createDeviceResponse({ root, response = {} }) {
  if (!(root instanceof HTMLElement)) throw new Error('createDeviceResponse needs the root element of the theme.');
  let values = responseOf(response);
  let reduced = typeof matchMedia === 'function' ? matchMedia(REDUCED_QUERY) : null;
  let controller = new AbortController();
  let { signal } = controller;
  let parts = new Map();
  /** Parts of elements that are not placed yet: they write nothing and keep no frame going until they are. */
  let pending = new WeakMap();
  let hasPending = false;
  let live = {
    response: values,
    quiet: () => isQuiet(),
    animations: new Set(),
    remnants: new Map(),
    restore: new Map(),
    rows: new Map(),
    lastStrike: new WeakMap(),
  };
  let frame = 0;
  let last = 0;
  let drawn = 0;
  let inView = true;
  let disposed = false;
  let written = new Map();
  let leaves = new Map();
  /** @type {IntersectionObserver | null} */
  let observer = null;

  let timesOn = root.style;
  let writeTimes = () => {
    for (let [name, time] of Object.entries(CSS_TIMES)) timesOn.setProperty(`--device-${name}`, `${reduced?.matches ? 0 : time(values)}ms`);
  };
  let writers = timeWriters.get(root) ?? [];
  timeWriters.set(root, writers);
  writers.push(writeTimes);
  writeTimes();

  /** The page is quiet when reduced motion is on, the page is hidden, or the root is detached or out of view. */
  function isQuiet() {
    return disposed || Boolean(reduced?.matches) || document.hidden || !root.isConnected || !inView;
  }

  /** Writes the values of one part only where they changed. */
  function paint(part) {
    let { el } = part;
    let next = {
      '--device-light': part.light.toFixed(3),
      '--device-press': part.kind === 'key' ? part.press.toFixed(3) : null,
      '--device-latch': part.kind === 'key' ? part.latch.toFixed(3) : null,
      '--device-value': part.kind === 'meter' || part.kind === 'knob' ? part.value.toFixed(3) : null,
    };
    let known = written.get(el) ?? {};
    for (let [name, text] of Object.entries(next)) {
      if (text === null || known[name] === text) continue;
      el.style.setProperty(name, text);
      known[name] = text;
    }
    written.set(el, known);
  }

  /** Puts every part in its true state at once. */
  function snap() {
    settleDisplays(live);
    for (let part of parts.values()) {
      advance(part, values, { dt: 0, now: performance.now(), still: true });
      paint(part);
    }
  }

  /** @returns {boolean} whether anything still moves or a calm pattern goes on */
  function step(now) {
    let dt = last ? Math.min(now - last, 100) : 16;
    last = now;
    let moved = false;
    let going = false;
    for (let part of [...parts.values()]) {
      if (!placed(root, part.el)) {
        drop(part.el, part);
        continue;
      }
      let result = advance(part, values, { dt, now, still: false });
      moved ||= result.moving;
      going ||= result.going;
    }
    let keeps = moved || going;
    let calmDue = now - drawn >= 1000 / values.rate;
    if (moved || calmDue || !keeps) {
      drawn = now;
      for (let part of parts.values()) paint(part);
    }
    return keeps;
  }

  /** Takes off what the module wrote on one part: its attributes, its properties and its pointer listener. */
  function drop(el, part) {
    part.held = false;
    if (holding === part) holding = null;
    el.removeEventListener('pointerleave', leaves.get(el));
    leaves.delete(el);
    for (let name of Object.keys(written.get(el) ?? {})) el.style.removeProperty(name);
    el.removeAttribute('data-device-state');
    el.removeAttribute('data-device-part');
    el.removeAttribute('data-device-key');
    parts.delete(el);
    written.delete(el);
  }

  /** Writes the attributes and the pointer listener of a part and enters it into the loop. */
  function register(el, part) {
    parts.set(el, part);
    el.setAttribute('data-device-part', part.kind);
    if (part.kind === 'key') {
      el.setAttribute('data-device-key', '');
      let leave = () => hold(el, false);
      leaves.set(el, leave);
      el.addEventListener('pointerleave', leave);
    }
    el.setAttribute('data-device-state', part.state);
  }

  /**
   * Registers pending parts that are now placed, in the added nodes of one batch. Scans nothing until a part was pending.
   * @returns {boolean} whether a part was registered
   */
  function registerArrivals(records) {
    if (!hasPending) return false;
    let arrived = false;
    for (let record of records) {
      for (let node of record.addedNodes) {
        if (!(node instanceof Element) || node.hasAttribute('data-device-remnant')) continue;
        for (let el of [node, ...node.querySelectorAll('*')]) {
          let part = pending.get(el);
          if (!part || !placed(root, el)) continue;
          pending.delete(el);
          register(el, part);
          arrived = true;
        }
      }
    }
    return arrived;
  }

  function tick(now) {
    frame = 0;
    if (isQuiet()) {
      last = 0;
      snap();
      return;
    }
    if (step(now)) frame = requestAnimationFrame(tick);
    else last = 0;
  }

  /** Starts the loop when something can move; in a quiet page it snaps instead. */
  function wake() {
    if (disposed) return;
    if (isQuiet()) {
      snap();
      return;
    }
    if (!frame) frame = requestAnimationFrame(tick);
  }

  let onVisibility = () => {
    if (document.hidden) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    wake();
  };
  document.addEventListener('visibilitychange', onVisibility, { signal });
  reduced?.addEventListener('change', () => {
    publishTimes(root);
    wake();
  }, { signal });
  let detacher = new MutationObserver((records) => {
    if (disposed) return;
    let arrived = registerArrivals(records);
    if (removesPage(records)) {
      for (let [el, part] of [...parts]) {
        if (!placed(root, el)) drop(el, part);
      }
      releaseDisplays(live);
    }
    if (arrived) wake();
  });
  detacher.observe(root, { childList: true, subtree: true });
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      inView = entries[entries.length - 1].isIntersecting;
      if (!inView && frame) cancelAnimationFrame(frame);
      if (!inView) frame = 0;
      wake();
    });
    observer.observe(root);
  }

  /** Holds a key down by pointer or by Enter and Space; the lamp follows the accepted state, not this. */
  let holding = null;
  let hold = (el, down) => {
    let part = parts.get(el);
    if (!part || part.kind !== 'key') return;
    if (down) {
      if (part.state === 'disabled' || part.state === 'disconnected') return;
      if (holding && holding !== part) holding.held = false;
      part.held = true;
      holding = part;
    } else if (holding === part) {
      part.held = false;
      holding = null;
    }
    wake();
  };
  root.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    let key = event.target instanceof Element ? event.target.closest('[data-device-key]') : null;
    if (key) hold(key, true);
  }, { capture: true, signal });
  root.addEventListener('keydown', (event) => {
    if (!KEYS_THAT_PRESS.has(event.key) || event.repeat) return;
    let key = document.activeElement instanceof Element ? document.activeElement.closest('[data-device-key]') : null;
    if (key && root.contains(key)) hold(key, true);
  }, { capture: true, signal });
  for (let type of ['pointerup', 'pointercancel', 'keyup']) {
    document.addEventListener(type, () => { if (holding) hold(holding.el, false); }, { capture: true, signal });
  }
  window.addEventListener('blur', () => { if (holding) hold(holding.el, false); }, { signal });

  return {
    part(el, options) {
      if (disposed) throw new Error('This device response is disposed. Create a new one for a new theme start.');
      let kind = checkKind(options.kind);
      let state = checkState(options.state);
      let goal = options.value === undefined ? undefined : checkValue(options.value);
      let part = parts.get(el) ?? pending.get(el) ?? newPart(el, kind);
      if (part.kind !== kind) {
        throw new Error(`A device part keeps its kind. The element is "${part.kind}", not "${kind}".`);
      }
      part.state = state;
      if (state === 'disabled' || state === 'disconnected') part.held = false;
      if (options.lit !== undefined) part.lit = Boolean(options.lit);
      if (goal !== undefined) part.goal = goal;
      if (!placed(root, el)) {
        if (parts.has(el)) drop(el, part);
        pending.set(el, part);
        hasPending = true;
        return;
      }
      pending.delete(el);
      if (parts.get(el) === part) el.setAttribute('data-device-state', state);
      else register(el, part);
      wake();
    },

    display(el, apply, kind = 'lcd') {
      if (disposed) throw new Error('This device response is disposed. Create a new one for a new theme start.');
      if (kind !== 'lcd' && kind !== 'emissive') throw new Error(`Unknown display kind "${kind}". Supported: lcd, emissive.`);
      changeDisplay(el, apply, kind, live);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      observer?.disconnect();
      detacher.disconnect();
      cancelAnimationFrame(frame);
      settleDisplays(live);
      restoreDisplays(live);
      for (let [el, part] of [...parts]) drop(el, part);
      withdrawTimes(root, writeTimes);
    },
  };
}
