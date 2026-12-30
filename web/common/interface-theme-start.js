// Page glue for the interface theme sequence. Installs the Portal-owned way back before any theme code can load,
// reads the selection through the Portal routes, imports the approved entry and styles from the digest path, and
// mounts the theme beside the present interface. Decisions live in interface-theme-sequence.js.
import { tPortal } from './localization.js';
import { fetchInterfaceStatus } from './interface-theme-gallery.js';
import { mountInterfaceTheme, unmountInterfaceTheme } from './interface-theme-host.js';
import { hideInterfaceNotice, setWayBackVisible, showInterfaceNotice } from './interface-theme-notice.js';
import { markReturned, newThemeRun, returnToStandardSequence, startThemeSequence } from './interface-theme-sequence.js';
import { installTextEditTracking, unsavedTextFields } from './unsaved-text.js';

/** @typedef {import('./interface-theme-sequence.js').ThemeSelection} ThemeSelection */
/** @typedef {import('./interface-theme-sequence.js').ThemeStatus} ThemeStatus */

const SAFE_START_PARAM = 'interface';
const SAFE_START_VALUE = 'standard';
const START_TIMEOUT_MS = 15000;
const THEME_ROOT_ID = 'interface-theme-root';
const STYLE_ATTRIBUTE = 'data-interface-theme-style';
const API = '/api/interface-themes';
const EMPTY_SELECTION = { selected: null, selectedStatus: null, attempt: null, notice: null };
export const INTERFACE_STATE_EVENT = 'interface-theme-state';

let shortcutInstalled = false;
let currentRun = null;
let switching = null;
let mounted = null;

/**
 * A run also holds the promise of its owner's return, so a start that the return ended waits for the save to finish.
 * @returns {import('./interface-theme-sequence.js').ThemeRun & { returning: Promise<Record<string, any>>|null }}
 */
function newRun() {
  return { ...newThemeRun(), returning: null };
}

/**
 * Ctrl+Alt+Shift+0 (by key position, so every keyboard layout gets the same key). Registered in the capture phase on
 * window, before any theme code is imported, and it does not depend on the theme.
 * @returns {void}
 */
export function installWayBackShortcut() {
  if (shortcutInstalled) return;
  shortcutInstalled = true;
  installTextEditTracking(document);
  window.addEventListener('keydown', (event) => {
    if (!event.ctrlKey || !event.altKey || !event.shiftKey || event.code !== 'Digit0') return;
    event.preventDefault();
    returnToStandardInterface();
  }, { capture: true });
}

/**
 * Called once after the standard interface has mounted its route. With no selected theme it reads the selection and
 * does nothing else.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function startInterfaceTheme() {
  installWayBackShortcut();
  if (new URLSearchParams(location.search).get(SAFE_START_PARAM) === SAFE_START_VALUE) {
    showInterfaceNotice('safe-start');
    return { state: 'standard', reason: 'safe-start' };
  }
  if (switching || currentRun) return { state: 'standard', reason: 'start-already-open' };
  let run = newRun();
  currentRun = run;
  try {
    let read = await readSelection();
    if (run.returned) return finishReturned(run);
    if (!read.ok) {
      showInterfaceNotice('status-unavailable');
      return { state: 'standard', reason: 'status-unavailable', detail: read.detail };
    }
    let selection = read.value;
    if (!selection.selected && !selection.attempt) {
      if (selection.notice) showInterfaceNotice(selection.notice.reason);
      return { state: 'standard', reason: selection.notice?.reason ?? null };
    }
    return await runStart(selection, run);
  } finally {
    if (currentRun === run) currentRun = null;
  }
}

/**
 * Leave paths the user triggers (gallery Use, Return and Revoke, the way-back control) ask first when text was typed
 * but not saved or sent in the interface being left. "Stay" keeps the text and the interface; "Switch anyway" runs the
 * action and its real outcome goes to onDone. Without counted text the action runs at once and its outcome returns.
 * With text the call returns { held: true } at once. The emergency shortcut, a failed start and automatic returns
 * never come through here.
 * @param {() => Promise<Record<string, unknown>>} proceed
 * @param {{ onStay?: () => void, onDone?: (outcome: Record<string, unknown>) => void }} [handlers]
 * @returns {Promise<Record<string, unknown>>}
 */
export function guardedLeave(proceed, { onStay = null, onDone = null } = {}) {
  let fields = unsavedTextFields(mounted?.root ?? document.getElementById('main-layout'));
  if (!fields.length) return settle(proceed);
  showInterfaceNotice('unsaved-text', {
    actionLabel: tPortal('interface.switchAnyway'),
    onAction: () => {
      hideInterfaceNotice();
      settle(proceed).then((outcome) => onDone?.(outcome));
    },
    secondaryLabel: tPortal('interface.stay'),
    onSecondary: () => {
      hideInterfaceNotice();
      let field = fields.find((item) => item.isConnected);
      field?.focus();
      onStay?.();
    },
    focusSecondary: true,
  });
  return Promise.resolve({ state: mounted ? 'theme' : 'standard', reason: 'unsaved-text', held: true, themeId: mounted?.themeId ?? null });
}

/**
 * @param {() => Promise<Record<string, unknown>>} proceed
 * @returns {Promise<Record<string, unknown>>} the outcome, or a failed-action outcome that the page can show
 */
async function settle(proceed) {
  try {
    return await proceed();
  } catch (error) {
    return { state: 'error', reason: 'action-failed', detail: String(error?.message ?? error) };
  }
}

/**
 * @param {string} themeId
 * @returns {Promise<Record<string, unknown>>}
 */
export function requestSwitch(themeId) {
  return guardedLeave(() => switchToInterfaceTheme(themeId));
}

/**
 * @returns {Promise<Record<string, unknown>>}
 */
export function requestReturn() {
  return guardedLeave(returnToStandardInterface);
}

/**
 * Switches the page to an approved theme without a reload. Refused while another switch or start is open, while the
 * server holds an open attempt, or when the theme is not available. A theme that is mounted is removed first.
 * @param {string} themeId
 * @returns {Promise<Record<string, unknown>>}
 */
export async function switchToInterfaceTheme(themeId) {
  if (switching || currentRun) return currentState('start-already-open', themeId);
  let run = newRun();
  switching = run;
  currentRun = run;
  try {
    let read = await readSelection();
    if (run.returned) return finishReturned(run);
    if (!read.ok) {
      showInterfaceNotice('status-unavailable');
      return currentState('status-unavailable', themeId, { detail: read.detail });
    }
    if (read.value.attempt) return currentState('start-already-open', themeId);
    let status = read.themes.find((theme) => theme.id === themeId);
    if (!status || status.status !== 'available') {
      let reason = status?.reason ?? 'theme-unavailable';
      showInterfaceNotice(reason);
      return currentState(reason, themeId);
    }
    removeMountedTheme();
    return await runStart({ selected: { themeId }, selectedStatus: status, attempt: null }, run);
  } finally {
    if (currentRun === run) currentRun = null;
    if (switching === run) switching = null;
  }
}

/**
 * @returns {string|null} the id of the interface theme this page shows now, or null in the standard interface
 */
export function activeInterfaceThemeId() {
  return mounted?.themeId ?? null;
}

/**
 * The real state of the page for a refused switch: a theme that is still mounted stays the state.
 * @param {string} reason
 * @param {string} themeId
 * @param {Record<string, unknown>} [extra]
 * @returns {Record<string, unknown>}
 */
function currentState(reason, themeId, extra = {}) {
  if (mounted) return { state: 'theme', reason, themeId: mounted.themeId, requestedThemeId: themeId, ...extra };
  return { state: 'standard', reason, themeId, ...extra };
}

/**
 * The owner's way back. A start still loading is marked returned, so it neither mounts nor confirms. Removes the
 * theme first; then records the choice. A failed save is shown, not hidden.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function returnToStandardInterface() {
  let run = currentRun;
  if (run) markReturned(run);
  let returning = returnToStandardSequence(sequenceDeps(), null);
  if (run) run.returning = returning;
  let result = await returning;
  if (result.saved) hideInterfaceNotice();
  else showInterfaceNotice('return-not-saved');
  return result;
}

/**
 * The outcome of a start the owner returned. The run stays the open one until the return is saved or has failed, so
 * a new start cannot overlap the return's own request. A failed save is reported by its own notice.
 * @param {ReturnType<typeof newRun>} run
 * @returns {Promise<Record<string, unknown>>}
 */
async function finishReturned(run) {
  let back = await run.returning;
  if (currentRun === run) currentRun = null;
  if (switching === run) switching = null;
  return { state: 'standard', reason: 'returned', saved: back.saved };
}

/**
 * Runs one start with its own run record and shows the outcome. Shared by the page start and the live switch.
 * @param {ThemeSelection} selection
 * @param {ReturnType<typeof newRun>} [run]
 * @returns {Promise<Record<string, unknown>>}
 */
async function runStart(selection, run = newRun()) {
  currentRun = run;
  let result;
  try {
    result = await startThemeSequence(selection, sequenceDeps(), run);
  } catch (error) {
    removeMountedTheme();
    result = { state: 'standard', reason: 'theme-start-failed', detail: String(error?.message ?? error) };
  } finally {
    if (currentRun === run && !run.returned) currentRun = null;
  }
  if (run.returned) return finishReturned(run);
  if (result.state === 'theme') {
    hideInterfaceNotice();
    setWayBackVisible(true, requestReturn);
    return result;
  }
  setWayBackVisible(false, requestReturn);
  if (result.reason === 'start-already-open') {
    let themeId = selection.attempt?.themeId ?? null;
    showInterfaceNotice(result.reason, {
      actionLabel: tPortal('interface.returnToStandard'),
      onAction: returnToStandardInterface,
      secondaryLabel: themeId ? tPortal('interface.tryAgain') : null,
      onSecondary: () => tryAgainOpenStart(themeId),
    });
  } else if (result.reason) {
    showInterfaceNotice(result.reason);
  }
  return result;
}

/**
 * "Try again" for an open attempt: clears the attempt first. Nothing starts when the clear was not saved; the
 * switch keeps all its checks, so a theme revoked or changed in the meantime is refused with its reason.
 * @param {string} themeId
 * @returns {Promise<Record<string, unknown>>}
 */
async function tryAgainOpenStart(themeId) {
  let back = await returnToStandardInterface();
  if (!back.saved) return back;
  return switchToInterfaceTheme(themeId);
}

/**
 * @returns {import('./interface-theme-sequence.js').ThemeSequenceDeps}
 */
function sequenceDeps() {
  return {
    beginAttempt: (themeId, packageDigest) => postJson(`${API}/attempts`, { id: themeId, packageDigest }),
    confirmAttempt: (attemptId) => postJson(`${API}/attempts/confirm`, { attemptId }),
    abandonAttempt: (attemptId) => postJson(`${API}/attempts/abandon`, { attemptId }),
    returnToStandard: () => postJson(`${API}/standard`, {}),
    load: loadTheme,
    mount: mountTheme,
    cleanup: cleanupTheme,
    timeoutMs: START_TIMEOUT_MS,
    schedule: (callback, ms) => setTimeout(callback, ms),
    cancel: (handle) => clearTimeout(handle),
  };
}

/**
 * @returns {Promise<{ ok: boolean, detail?: string, value?: ThemeSelection & { notice: { reason: string }|null }, themes?: ThemeStatus[] }>}
 */
async function readSelection() {
  let read = await fetchInterfaceStatus();
  if (!read.ok) return { ok: false, detail: read.detail };
  return { ok: true, value: read.selection ?? EMPTY_SELECTION, themes: read.themes };
}

/**
 * @param {string} url
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ ok: boolean, reason?: string, attemptId?: string, detail?: string }>}
 */
async function postJson(url, body) {
  let response;
  try {
    response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (error) {
    return { ok: false, reason: 'status-unavailable', detail: error.message };
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    return { ok: false, reason: 'status-unavailable', detail: error.message };
  }
  if (!response.ok || data.ok !== true) {
    return { ok: false, reason: data.reason ?? 'attempt-refused', detail: data.error ?? `HTTP ${response.status}` };
  }
  return { ok: true, attemptId: data.attemptId, ...data };
}
/**
 * @param {string} href
 * @returns {Promise<void>}
 */
function loadStylesheet(href) {
  return new Promise((resolve, reject) => {
    let link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute(STYLE_ATTRIBUTE, '');
    link.onload = () => resolve();
    link.onerror = () => reject(new Error(`stylesheet ${href} failed to load`));
    document.head.append(link);
  });
}

/**
 * @param {string} url
 * @param {string} file
 * @returns {Promise<object>}
 */
async function fetchTree(url, file) {
  let response = await fetch(url);
  if (!response.ok) throw new Error(`default tree ${file} answered HTTP ${response.status}`);
  return response.json();
}

/**
 * Entry and styles come from the digest path of the approved package. Only names listed by the approval are requested.
 * @param {Record<string, any>} status
 * @returns {Promise<{ module: Record<string, any>, trees: Record<string, object>, device: Record<string, any>|null }>}
 */
async function loadTheme(status) {
  setWayBackVisible(true, returnToStandardInterface);
  let base = `/interface-themes/${encodeURIComponent(status.id)}/${status.packageDigest}/`;
  let styles = Promise.allSettled(status.files.styles.map((name) => loadStylesheet(base + name)));
  let module = await import(/* @vite-ignore */ base + status.files.entry);
  let device = typeof module.activate === 'function' ? await import('./device-response/index.js') : null;
  let trees = {};
  for (let [section, file] of Object.entries(status.files.defaultTrees)) {
    trees[section] = await fetchTree(base + file, file);
  }
  let settled = await styles;
  let failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return { module, trees, device };
}

/**
 * The device module is loaded in loadTheme, so nothing awaits between mounting and activation: a return during the
 * start removes the theme before activate runs or never mounts it.
 * @param {{ module: Record<string, any>, trees: Record<string, object>, device: Record<string, any>|null }} loaded
 * @param {Record<string, any>} status
 * @returns {Promise<void>}
 */
async function mountTheme(loaded, status) {
  let root = document.createElement('div');
  root.id = THEME_ROOT_ID;
  document.getElementById('main-layout').parentElement.append(root);
  mountInterfaceTheme(root, { themeId: status.id, trees: loaded.trees });
  let entry = { module: loaded.module, root, themeId: status.id, devices: [], closed: false };
  mounted = entry;
  if (typeof loaded.module.activate === 'function') {
    let device = deviceFactory(entry, loaded.device);
    await loaded.module.activate({ root, themeId: status.id, device });
  }
  if (!entry.closed) announceState();
}

/**
 * The shared device responses are loaded only for a theme that starts. Every instance a theme creates is kept on its
 * mount and disposed by cleanupTheme; an instance asked for after the cleanup is refused.
 * @param {{ root: HTMLElement, devices: Array<{ dispose: () => void }>, closed: boolean }} entry
 * @param {Record<string, any>|null} deviceModule
 * @returns {(options: Record<string, unknown>) => object}
 */
function deviceFactory(entry, deviceModule) {
  let createDeviceResponse = deviceModule?.createDeviceResponse;
  return (options) => {
    if (!createDeviceResponse) throw new Error('The device response module was not loaded for this theme.');
    if (entry.closed) throw new Error('The interface theme was removed; its device response cannot be created.');
    let device = createDeviceResponse({ ...options, root: entry.root });
    entry.devices.push(device);
    return device;
  };
}

/**
 * Disposes what a mount created. A failed disposal is reported; the rest still goes.
 * @param {{ devices: Array<{ dispose: () => void }>, closed: boolean }} entry
 */
function disposeDevices(entry) {
  entry.closed = true;
  for (let device of entry.devices.splice(0)) {
    try {
      device.dispose();
    } catch (error) {
      console.warn(`Interface theme device response failed to dispose. ${error.message}`);
    }
  }
}

/** Tells connected galleries that the page now shows a different interface, so they re-read activeInterfaceThemeId(). */
function announceState() {
  document.dispatchEvent(new CustomEvent(INTERFACE_STATE_EVENT));
}

/**
 * Removes what this page added. Works without theme code, so the way back does not depend on the theme: a theme's
 * deactivate runs inside a guard and its error is only reported.
 * @returns {void}
 */
function cleanupTheme() {
  let current = mounted;
  mounted = null;
  setWayBackVisible(false, requestReturn);
  if (current && typeof current.module.deactivate === 'function') {
    try {
      current.module.deactivate({ root: current.root, themeId: current.themeId });
    } catch (error) {
      console.warn(`Interface theme "${current.themeId}" deactivate failed; the standard interface is restored. ${error.message}`);
    }
  }
  if (current) disposeDevices(current);
  unmountInterfaceTheme();
  document.getElementById(THEME_ROOT_ID)?.remove();
  for (let link of document.querySelectorAll(`link[${STYLE_ATTRIBUTE}]`)) link.remove();
  announceState();
}

/**
 * Removes a mounted theme before another one starts; the present interface is restored by the same cleanup.
 * @returns {void}
 */
function removeMountedTheme() {
  if (mounted || document.getElementById(THEME_ROOT_ID)) cleanupTheme();
}
