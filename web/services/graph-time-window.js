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
 * @param {object[]} chats
 * @param {number} at
 * @returns {object[]}
 */
export function filterChatsAsOf(chats, at) {
  return chats.filter(chat => chat.createdAt <= at).map(chat => {
    let messages = (chat.messages ?? []).filter(message => message.ts <= at).map(message =>
      message.resultTs > at ? { role: message.role, name: message.name, ts: message.ts, status: 'running' } : message);
    let finished = chat.updatedAt <= at;
    return {
      id: chat.id, parentChatId: chat.parentChatId, agent: chat.agent, createdAt: chat.createdAt,
      messages, lastTaskStatus: finished ? chat.lastTaskStatus : 'unknown',
      updatedAt: messages.at(-1)?.ts ?? chat.createdAt,
    };
  });
}

/**
 * @param {object} history
 * @param {{at?: number, from?: number, live?: boolean}} options
 * @returns {object}
 */
export function processFrame(history, { at = history.at, from = 0, live = false } = {}) {
  let eventsAt = events => events.filter(event => event.ts <= at && (event.end ?? event.ts) >= from)
    .map(event => event.end > at ? { ...event, status: 'running', end: null } : event);
  let runs = [];
  let resolved = new Map();
  for (let row of history.runs) {
    if (!row.end || row.end > at || !['completed', 'done'].includes(row.status)) continue;
    let key = JSON.stringify([row.cardId, row.stage, row.role]);
    resolved.set(key, Math.max(row.end, resolved.get(key) ?? 0));
  }
  for (let row of history.runs) {
    if (row.start > at) continue;
    let ended = row.end && row.end <= at;
    let recorded = !row.end && (live || row.recordedAt <= at);
    let key = JSON.stringify([row.cardId, row.stage, row.role]);
    let unresolved = live && ['error', 'failed'].includes(row.status) && !(resolved.get(key) > row.end);
    if (ended && row.end < from && !unresolved) continue;
    let status = ended || recorded ? row.status : row.end ? 'running' : 'unknown';
    let events = eventsAt(row.events);
    runs.push({
      ...row, events, status, end: ended ? row.end : null,
      usage: ended || recorded ? row.usage : null, messageIndex: events[0]?.messageIndex ?? (ended ? row.messageIndex : null),
    });
  }
  return { runs, events: eventsAt(history.events), at };
}

/** Start and end of the history of a set of chats, for the replay slider. */
export function historySpan(chats, now = Date.now()) {
  let starts = (chats || []).map(chat => chat.createdAt).filter(Number.isFinite);
  return { from: starts.length ? Math.min(...starts) : now, to: now };
}
