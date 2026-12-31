// How a display changes its picture. The theme writes its new words with `apply` at once; this module only adds the
// light. An LCD takes its new rows from the top while the old dots drain away; an emissive display strikes at once and
// its old glyphs glow after. Each display keeps its own remnants and its own strike time. A change inside the pause of
// an emissive display shows its words at once and lets the running glyphs fade. Remnants are overlays with aria-hidden
// that take no pointer; one set per display, removed when that display changes again, when the page is quiet, when
// the display leaves the page or when the response is disposed.

import { LIGHT_TURN_MS } from './values.js';

/**
 * @typedef {object} DisplayLive
 * @property {ReturnType<typeof import('./values.js').responseOf>} response
 * @property {() => boolean} quiet true when nothing may move
 * @property {Set<Animation>} animations
 * @property {Map<HTMLElement, Map<HTMLElement, Animation>>} remnants the remnants of each display with their fade
 * @property {Map<HTMLElement, () => void>} restore puts back the position of each display the module made relative
 * @property {Map<HTMLElement, Set<Animation>>} rows the running row animations of each display
 * @property {WeakMap<HTMLElement, number>} lastStrike the time of the last strike of each emissive display, in ms
 */

/** Text appearance a remnant keeps, so the old glyphs lie over the same place. No background or border. */
const TEXT_STYLE = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'letterSpacing',
  'lineHeight',
  'textAlign',
  'whiteSpace',
  'color',
  'boxSizing',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
];

/**
 * Rows of a display: its element children, or the element itself when it has none. Remnants of an earlier change are
 * never rows.
 * @param {HTMLElement} el
 */
function rowsOf(el) {
  let children = /** @type {HTMLElement[]} */ ([...el.children]).filter((node) => !node.hasAttribute('data-device-remnant'));
  let textOnly = children.length === 0;
  /** @type {HTMLElement[]} */
  let nodes = textOnly ? [el] : children;
  return nodes.map((node) => ({
    key: textWithoutRemnants(node),
    node,
    textOnly,
    clone: plainCopy(node),
    top: textOnly ? 0 : node.offsetTop,
    left: textOnly ? 0 : node.offsetLeft,
    width: node.offsetWidth,
    height: node.offsetHeight,
  }));
}

/**
 * The text of a node without the remnants that the module placed inside it.
 * @param {HTMLElement} node
 */
function textWithoutRemnants(node) {
  let copy = /** @type {HTMLElement} */ (node.cloneNode(true));
  for (let remnant of copy.querySelectorAll('[data-device-remnant]')) remnant.remove();
  return copy.textContent;
}

/**
 * A copy of a row for a remnant: no id and no data attributes, so it duplicates nothing on the page and no theme
 * selector reaches it. The text appearance is copied as inline values, so the old glyphs keep their look.
 * @param {HTMLElement} node
 * @returns {HTMLElement}
 */
function plainCopy(node) {
  let copy = /** @type {HTMLElement} */ (node.cloneNode(true));
  for (let remnant of copy.querySelectorAll('[data-device-remnant]')) remnant.remove();
  for (let el of [copy, ...copy.querySelectorAll('*')]) {
    el.removeAttribute('id');
    for (let name of [...el.getAttributeNames()]) {
      if (name.startsWith('data-')) el.removeAttribute(name);
    }
  }
  let computed = getComputedStyle(node);
  for (let name of TEXT_STYLE) copy.style[name] = computed[name];
  return copy;
}

/**
 * The content of a display without its own remnants, to tell a real change from an apply that changes nothing.
 * @param {HTMLElement} el
 */
function contentOf(el) {
  let copy = /** @type {HTMLElement} */ (el.cloneNode(true));
  for (let node of copy.querySelectorAll('[data-device-remnant]')) node.remove();
  return copy.innerHTML;
}

/**
 * Puts back the still running remnants of a display that a text write has detached.
 * @param {DisplayLive} live
 * @param {HTMLElement} el
 */
function keepRemnants(live, el) {
  let owned = live.remnants.get(el);
  if (!owned) return;
  for (let remnant of owned.keys()) {
    if (remnant.parentNode !== el) el.append(remnant);
  }
}

/**
 * Makes the words of a display a containing block for its remnants; only where it is static.
 * @param {HTMLElement} el
 * @param {DisplayLive} live
 */
function ensurePositioned(el, live) {
  if (live.restore.has(el) || getComputedStyle(el).position !== 'static') return;
  let before = el.style.position;
  el.style.position = 'relative';
  live.restore.set(el, () => { el.style.position = before; });
}

/**
 * Removes the remnants of one display and cancels their animations.
 * @param {DisplayLive} live
 * @param {HTMLElement} el
 */
export function clearRemnants(live, el) {
  let owned = live.remnants.get(el);
  if (!owned) return;
  for (let [remnant, animation] of owned) {
    live.animations.delete(animation);
    animation.cancel();
    remnant.remove();
  }
  live.remnants.delete(el);
}

/**
 * Plays the change of one display. Unchanged content, a quiet page and a change inside the pause only write `apply`.
 * @param {HTMLElement} el
 * @param {() => void} apply writes the new content
 * @param {'lcd'|'emissive'} kind
 * @param {DisplayLive} live
 */
export function changeDisplay(el, apply, kind, live) {
  if (live.quiet()) {
    settleDisplays(live);
    apply();
    return;
  }
  if (!el.isConnected || !el.offsetWidth) {
    clearRemnants(live, el);
    apply();
    return;
  }
  ensurePositioned(el, live);
  let old = rowsOf(el);
  let before = contentOf(el);
  apply();
  if (contentOf(el) === before) {
    keepRemnants(live, el);
    return;
  }
  let time = performance.now();
  if (kind === 'emissive' && time - (live.lastStrike.get(el) ?? -Infinity) < LIGHT_TURN_MS) {
    keepRemnants(live, el);
    return;
  }
  clearRemnants(live, el);
  if (kind === 'emissive') live.lastStrike.set(el, time);
  let now = rowsOf(el);
  let oldKeys = new Set(old.map((row) => row.key));
  let nowKeys = new Set(now.map((row) => row.key));
  let { rise, fall, sweep } = live.response.display;
  let height = Math.max(el.clientHeight, 1);
  let late = (row) => (kind === 'lcd' ? (sweep * row.top) / height : 0);
  let fadingOld = old.some((row) => !nowKeys.has(row.key));
  let rowAnimations = live.rows.get(el) ?? new Set();
  for (let row of now) {
    if (oldKeys.has(row.key)) continue;
    /** @type {Array<Record<string, any>>} */
    let frames = kind === 'lcd'
      ? [{ opacity: 0.08, clipPath: 'inset(-2px -4px 70% -4px)' }, { opacity: 0.8, clipPath: 'inset(-2px -4px 0% -4px)', offset: 0.6 }, { opacity: 1, clipPath: 'inset(-2px -4px -2px -4px)' }]
      : [{ opacity: 0.35, filter: 'brightness(1.1)' }, { opacity: 1, filter: 'brightness(1.75)', offset: 0.35 }, { opacity: 1, filter: 'brightness(1)' }];
    if (kind === 'emissive' && row.textOnly && fadingOld) frames = frames.map(({ filter, offset }) => ({ filter, offset }));
    trackRow(live, el, rowAnimations, row.node.animate(frames, { duration: rise, delay: late(row), fill: 'backwards' }));
  }
  if (rowAnimations.size) live.rows.set(el, rowAnimations);
  let owned = new Map();
  for (let row of old) {
    if (nowKeys.has(row.key)) continue;
    let remnant = row.clone;
    remnant.setAttribute('aria-hidden', 'true');
    remnant.setAttribute('data-device-remnant', '');
    Object.assign(remnant.style, {
      position: 'absolute', top: `${row.top}px`, left: `${row.left}px`, width: `${row.width}px`, height: `${row.height}px`,
      margin: '0', pointerEvents: 'none', userSelect: 'none',
    });
    if (row.textOnly) {
      Object.assign(remnant.style, { top: '0px', left: '0px', width: `${el.clientWidth}px`, height: `${el.clientHeight}px`, boxSizing: 'border-box' });
    }
    el.append(remnant);
    let frames = kind === 'lcd'
      ? [{ opacity: 1 }, { opacity: 0.22, offset: 0.25 }, { opacity: 0.1, offset: 0.6 }, { opacity: 0 }]
      : [{ opacity: 0.5 }, { opacity: 0.2, offset: 0.2 }, { opacity: 0.08, offset: 0.55 }, { opacity: 0 }];
    let animation = remnant.animate(frames, { duration: fall, fill: 'both' });
    owned.set(remnant, animation);
    trackRemnant(live, el, owned, remnant, animation);
  }
  if (owned.size) live.remnants.set(el, owned);
}

/**
 * A row animation leaves its display's record when it ends; the display forgets its set once none is left.
 * @param {DisplayLive} live
 * @param {HTMLElement} el
 * @param {Set<Animation>} rows
 * @param {Animation} animation
 */
function trackRow(live, el, rows, animation) {
  rows.add(animation);
  track(live, animation, () => {
    rows.delete(animation);
    if (!rows.size) live.rows.delete(el);
  });
}

/**
 * A remnant leaves the page when its fade ends; the display forgets its remnants once none is left.
 * @param {DisplayLive} live
 * @param {HTMLElement} el
 * @param {Map<HTMLElement, Animation>} owned
 * @param {HTMLElement} remnant
 * @param {Animation} animation
 */
function trackRemnant(live, el, owned, remnant, animation) {
  track(live, animation, () => {
    remnant.remove();
    owned.delete(remnant);
    if (!owned.size && live.remnants.get(el) === owned) live.remnants.delete(el);
  });
}

/**
 * Keeps an animation in the record until it ends or is cancelled, then runs `done`.
 * @param {DisplayLive} live
 * @param {Animation} animation
 * @param {() => void} [done]
 */
function track(live, animation, done = () => {}) {
  live.animations.add(animation);
  let end = () => {
    live.animations.delete(animation);
    done();
  };
  animation.finished.then(end, end);
}

/**
 * Ends every display change and removes its remnants; used at disposal and when the page goes quiet.
 * @param {DisplayLive} live
 */
export function settleDisplays(live) {
  for (let animation of live.animations) animation.cancel();
  live.animations.clear();
  for (let el of [...live.remnants.keys()]) clearRemnants(live, el);
}

/**
 * Releases a display that has left the page: its remnants, its running animations and its position, so that nothing
 * keeps the element. A display that the theme attaches again starts from its true state at its next change.
 * @param {DisplayLive} live
 * @param {HTMLElement} el
 */
export function releaseDisplay(live, el) {
  clearRemnants(live, el);
  for (let animation of live.rows.get(el) ?? []) {
    live.animations.delete(animation);
    animation.cancel();
  }
  live.rows.delete(el);
  live.restore.get(el)?.();
  live.restore.delete(el);
}

/**
 * Releases every display of the response that is no longer connected.
 * @param {DisplayLive} live
 */
export function releaseDisplays(live) {
  let displays = new Set([...live.remnants.keys(), ...live.rows.keys(), ...live.restore.keys()]);
  for (let el of displays) {
    if (!el.isConnected) releaseDisplay(live, el);
  }
}

/**
 * Restores the position that each display had before the response made it a containing block; used at disposal.
 * @param {DisplayLive} live
 */
export function restoreDisplays(live) {
  for (let restore of live.restore.values()) restore();
  live.restore.clear();
}
