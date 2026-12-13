import { persistUiValue, readUiValue } from '../../common/ui-state.js';

const GLOBAL_COLLAPSED_PATH = 'ui/sidebar/globalCollapsed';
const GLOBAL_COLLAPSED_KEY = 'pg-sidebar-global-collapsed';
const SCROLL_RESTORE_DELAYS_MS = [
  0,
  150,
  400,
  1000,
  2500,
];

/**
 * @typedef {object} ScrollPosition
 * @property {string} path element path below the workspace root, one `tag:index` step per level
 * @property {number} top
 * @property {number} left
 */

/**
 * @typedef {object} WorkspaceScroll
 * @property {string} hash the route the positions belong to
 * @property {ScrollPosition[]} positions
 */

/** @returns {boolean} whether the pinned Global group of the sidebar is collapsed */
export function readGlobalCollapsed() {
  return readUiValue(GLOBAL_COLLAPSED_PATH, GLOBAL_COLLAPSED_KEY, false) === true;
}

/**
 * @param {boolean} collapsed
 */
export function persistGlobalCollapsed(collapsed) {
  persistUiValue(GLOBAL_COLLAPSED_PATH, Boolean(collapsed), GLOBAL_COLLAPSED_KEY);
}

function scrollPath(workspaceId, section) {
  return `ui/workspaces/${workspaceId}/scroll/${section}`;
}

function scrollKey(workspaceId, section) {
  return `pg-workspace-scroll-${workspaceId}-${section}`;
}

/**
 * The scroll positions a workspace keeps for one of its sections.
 * @param {string} workspaceId
 * @param {string} section
 * @returns {WorkspaceScroll|null}
 */
export function readWorkspaceScroll(workspaceId, section) {
  let value = readUiValue(scrollPath(workspaceId, section), scrollKey(workspaceId, section), null);
  return value && typeof value.hash === 'string' && Array.isArray(value.positions) ? value : null;
}

/**
 * @param {string} workspaceId
 * @param {string} section
 * @param {WorkspaceScroll} scroll
 */
export function persistWorkspaceScroll(workspaceId, section, scroll) {
  persistUiValue(scrollPath(workspaceId, section), scroll, scrollKey(workspaceId, section));
}

/**
 * @param {Element} root
 * @param {Element} element
 * @returns {string}
 */
function elementPath(root, element) {
  let steps = [];
  for (let node = element; node && node !== root; node = node.parentElement) {
    let tag = node.localName;
    let index = 0;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === tag) index += 1;
    }
    steps.unshift(`${tag}:${index}`);
  }
  return steps.join('/');
}

/**
 * @param {Element} root
 * @param {string} path
 * @returns {Element|null}
 */
function elementAtPath(root, path) {
  let node = root;
  for (let step of path.split('/')) {
    let [tag, indexText] = step.split(':');
    let index = Number(indexText);
    node = [...node.children].filter((child) => child.localName === tag)[index] || null;
    if (!node) return null;
  }
  return node;
}

/**
 * The scrolled elements below a workspace root.
 * @param {Element} root
 * @returns {ScrollPosition[]}
 */
export function captureScroll(root) {
  let positions = [];
  for (let element of root.querySelectorAll('*')) {
    let top = Math.round(element.scrollTop || 0);
    let left = Math.round(element.scrollLeft || 0);
    if (!top && !left) continue;
    positions.push({
      path: elementPath(root, element),
      top,
      left,
    });
  }
  return positions;
}

/**
 * Scrolls the elements back to their positions; returns the positions not reached yet (missing elements or
 * content that is still too short).
 * @param {Element} root
 * @param {ScrollPosition[]} positions
 * @returns {ScrollPosition[]}
 */
export function applyScroll(root, positions) {
  return positions.filter((position) => {
    let element = elementAtPath(root, position.path);
    if (!element) return true;
    element.scrollTop = position.top;
    element.scrollLeft = position.left;
    return Math.abs(element.scrollTop - position.top) > 1 || Math.abs(element.scrollLeft - position.left) > 1;
  });
}

/**
 * Restores the positions while the workspace content loads and its layout settles: the panel layout applied on
 * activation can reset an offset that was already restored. Stops when the owner scrolls, clicks or types.
 * @param {Element} root
 * @param {ScrollPosition[]} positions
 * @returns {() => void} cancels the remaining attempts
 */
export function restoreScroll(root, positions) {
  let timers = [];
  let cancel = () => {
    timers.forEach((timer) => clearTimeout(timer));
    timers = [];
    for (let type of ['wheel', 'pointerdown', 'keydown']) root.removeEventListener(type, cancel, true);
  };
  for (let type of ['wheel', 'pointerdown', 'keydown']) root.addEventListener(type, cancel, true);
  for (let delay of SCROLL_RESTORE_DELAYS_MS) {
    timers.push(setTimeout(() => {
      applyScroll(root, positions);
      if (delay === SCROLL_RESTORE_DELAYS_MS.at(-1)) cancel();
    }, delay));
  }
  return cancel;
}
