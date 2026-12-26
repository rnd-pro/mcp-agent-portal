// Which element hosts the project workspaces right now, and which theme scope (if any) it uses.
// The present interface is the default host; a mounted interface theme replaces it until unmounted.
// Each change dispatches two phases: `host-leave` first (panels now outside the host park), then `host-enter`
// (panels now inside it resume). Two phases keep a present chat from resuming before a theme chat has parked.
let current = null;

export const hostEvents = new EventTarget();

/**
 * @param {HTMLElement} element
 * @param {string} themeId
 * @param {Record<string, object>|null} [trees] default layout tree per section
 */
export function setInterfaceHost(element, themeId, trees = null) {
  current = { element, themeId, trees };
  dispatchHostChange();
}

export function clearInterfaceHost() {
  if (!current) return;
  current = null;
  dispatchHostChange();
}

function dispatchHostChange() {
  hostEvents.dispatchEvent(new Event('host-leave'));
  hostEvents.dispatchEvent(new Event('host-enter'));
}

/**
 * A panel is parked when its project workspace is outside the current workspace host: the present interface while a
 * theme is mounted, or a theme's own chat after the theme is removed. A panel outside any project workspace is never parked.
 * @param {Element|null} panel
 * @returns {boolean}
 */
export function isPanelParked(panel) {
  let workspace = panel?.closest?.('pg-workspace');
  if (!workspace) return false;
  let host = getWorkspaceHost();
  if (!host) return false;
  return !host.contains(workspace);
}

/** @returns {HTMLElement|null} */
export function getWorkspaceHost() {
  if (current) return current.element;
  return /** @type {HTMLElement|null} */ (document.getElementById('main-layout'));
}

/** @returns {HTMLElement|null} */
export function getThemeHost() {
  return current?.element ?? null;
}

/** @returns {string|null} */
export function getThemeScope() {
  return current?.themeId ?? null;
}

/** @returns {Record<string, object>|null} */
export function getThemeTrees() {
  return current?.trees ?? null;
}

/** @returns {HTMLElement|null} */
export function getPresentHost() {
  return /** @type {HTMLElement|null} */ (document.getElementById('main-layout'));
}
