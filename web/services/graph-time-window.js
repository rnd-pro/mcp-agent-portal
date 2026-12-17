// Time window of a process graph: the same graph component shows the live picture or any depth of history.
// A running, waiting or failed process stays visible whatever its age; a finished one stays for the window
// and then leaves the view (it is not deleted: a longer window or the whole task brings it back).

export const GRAPH_WINDOWS = {
  live: 60_000,
  '5m': 5 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  all: Infinity,
};

export const DEFAULT_GRAPH_WINDOW = 'live';

/** Default history depth per graph level. */
export const LEVEL_DEFAULT_WINDOW = {
  dashboard: 'live',
  global: '5m',
  project: 'all',
  task: 'all',
  archive: 'all',
};

export function normalizeGraphWindow(value) {
  return Object.hasOwn(GRAPH_WINDOWS, value) ? value : DEFAULT_GRAPH_WINDOW;
}

/**
 * Whether a process (a chat) is shown in the window.
 * @param {object} chat
 * @param {string} window
 * @param {number} now
 * @returns {boolean}
 */
export function chatInWindow(chat, window, now = Date.now()) {
  let span = GRAPH_WINDOWS[normalizeGraphWindow(window)];
  if (span === Infinity) return true;
  if (chat.pendingTaskId || chat.agentState === 'waiting' || chat.agentState === 'needs_decision') return true;
  if (chat.lastTaskStatus === 'error') return true;
  let at = chat.updatedAt || chat.createdAt || 0;
  return now - at <= span;
}

/**
 * The chats a graph shows in the window. The root chat is always kept.
 * @param {object[]} chats
 * @param {{window?: string, now?: number, rootId?: string|null}} [options]
 * @returns {object[]}
 */
export function filterChatsByWindow(chats, { window = DEFAULT_GRAPH_WINDOW, now = Date.now(), rootId = null } = {}) {
  return (chats || []).filter(chat => chat.id === rootId || chatInWindow(chat, window, now));
}

/**
 * Opacity of a finished process fading out at the end of the window (1 while it is fully shown).
 * @param {object} chat
 * @param {string} window
 * @param {number} now
 * @returns {number}
 */
export function fadeOpacity(chat, window, now = Date.now()) {
  let span = GRAPH_WINDOWS[normalizeGraphWindow(window)];
  if (span === Infinity || chat.pendingTaskId || chat.lastTaskStatus === 'error') return 1;
  let age = now - (chat.updatedAt || chat.createdAt || now);
  let fadeStart = span * 0.7;
  if (age <= fadeStart) return 1;
  return Math.max(0.15, 1 - (age - fadeStart) / (span - fadeStart));
}

/**
 * Replay: the chats as they stood at a past moment. A chat created later is not there yet; one whose last
 * activity is later than the moment is shown as it was then (running), without its later result.
 * @param {object[]} chats
 * @param {number} at timestamp
 * @param {string|null} [rootId]
 * @returns {object[]}
 */
export function filterChatsAsOf(chats, at, rootId = null) {
  return (chats || [])
    .filter(chat => chat.id === rootId || (chat.createdAt || 0) <= at)
    .map(chat => (chat.updatedAt || 0) > at && chat.id !== rootId
      ? { ...chat, lastTaskStatus: 'running', pendingTaskId: chat.pendingTaskId || 'replay' }
      : chat);
}

/** Start and end of the history of a set of chats, for the replay slider. */
export function historySpan(chats, now = Date.now()) {
  let starts = (chats || []).map(chat => chat.createdAt).filter(Number.isFinite);
  return { from: starts.length ? Math.min(...starts) : now, to: now };
}
