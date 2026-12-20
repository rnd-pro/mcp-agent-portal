import { postJson, RequestError } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';

const CHAT_TAB = 'chat';
const CHAT_PANEL = 'agent-chat';

/**
 * @typedef {object} ChatTicket
 * @property {string} key Request scope key
 * @property {AbortSignal} signal Aborted when the request becomes obsolete
 * @property {() => boolean} isCurrent False once the answer must be ignored
 */

/**
 * Request guards of one chat panel, built on the scoped latest-request guard.
 *
 * - `open(chatId, project)` starts a new chat view. Everything begun for the previous view (history,
 *   older pages, pulls) is aborted and its late answer ignored, also after switching A, B, A.
 * - `pull(chatId)` refreshes the window of the open chat; the latest pull wins.
 * - `older(chatId)` loads an older page; its answer applies only to the window it was asked for.
 * - `isOpen(chatId)` tells socket callbacks whether their chat is still the open one.
 * `pull` and `older` return null for a chat that is not open.
 */
export function createChatRequests() {
  let views = createLatest();
  let pulls = createLatest();
  let olderPages = createLatest();
  /** @type {{ chatId: string | null, project: string, ticket: ChatTicket } | null} */
  let view = null;
  let windowRevision = 0;

  let scope = (project, operation) => ({
    project,
    tab: CHAT_TAB,
    panel: CHAT_PANEL,
    operation,
  });

  /**
   * @param {ChatTicket} viewTicket
   * @param {ChatTicket} ticket
   * @param {() => boolean} [stillValid]
   * @returns {ChatTicket}
   */
  let withinView = (viewTicket, ticket, stillValid = () => true) => ({
    key: ticket.key,
    signal: AbortSignal.any([
      viewTicket.signal,
      ticket.signal,
    ]),
    isCurrent: () => viewTicket.isCurrent() && ticket.isCurrent() && stillValid(),
  });

  let openView = (chatId) => (chatId && view?.chatId === chatId && view.ticket.isCurrent() ? view : null);

  return {
    /**
     * @param {string | null} chatId
     * @param {string} project Project id, or 'global'
     * @returns {ChatTicket}
     */
    open(chatId, project) {
      let ticket = views.begin(scope(project, `open:${chatId || 'none'}`));
      view = {
        chatId: chatId || null,
        project,
        ticket,
      };
      windowRevision += 1;
      return ticket;
    },

    /**
     * @param {string} chatId
     * @returns {ChatTicket | null}
     */
    pull(chatId) {
      let current = openView(chatId);
      if (!current) return null;
      return withinView(current.ticket, pulls.begin(scope(current.project, `pull:${chatId}`)));
    },

    /**
     * @param {string} chatId
     * @returns {ChatTicket | null}
     */
    older(chatId) {
      let current = openView(chatId);
      if (!current) return null;
      let revision = windowRevision;
      return withinView(
        current.ticket,
        olderPages.begin(scope(current.project, `older:${chatId}`)),
        () => revision === windowRevision,
      );
    },

    /** Marks that the shown window was replaced, so a pending older page no longer fits it. */
    windowReplaced() {
      windowRevision += 1;
    },

    /**
     * @param {string | null | undefined} chatId
     * @returns {boolean}
     */
    isOpen(chatId) {
      return Boolean(openView(chatId));
    },

    dispose() {
      views.dispose();
      pulls.dispose();
      olderPages.dispose();
      view = null;
    },
  };
}

/**
 * @param {string} url
 * @param {object} body
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
async function postChatJson(url, body, signal) {
  let data = await postJson(url, body, { signal });
  if (data?.error) throw new RequestError(String(data.error));
  return data;
}

/**
 * @param {string} chatId
 * @param {{ signal?: AbortSignal }} [options]
 */
export function fetchChatMeta(chatId, { signal } = {}) {
  return postChatJson('/api/chats/get', {
    id: chatId,
    includeMessages: false,
  }, signal);
}

/**
 * @param {string} chatId
 * @param {{ signal?: AbortSignal }} [options]
 */
export function fetchFullChat(chatId, { signal } = {}) {
  return postChatJson('/api/chats/get', {
    id: chatId,
  }, signal);
}

/**
 * @param {string} chatId
 * @param {object} page Page request fields, for example `limit` and `before`
 * @param {{ signal?: AbortSignal }} [options]
 */
export function fetchMessagePage(chatId, page, { signal } = {}) {
  return postChatJson('/api/chats/messages/page', {
    chatId,
    ...page,
  }, signal);
}

/**
 * Reuse only rows from this exact chat and selection. A missing key or a stale base
 * invalidates the whole delta, including metadata and message window boundaries.
 * @param {Record<string,any>} page
 * @param {string} key
 * @param {Record<string,any>|null} prior
 * @returns {Record<string,any>|null}
 */
export function mergeWindowPage(page, key, prior = null) {
  if (prior?.key !== key) prior = null;
  if (page.baseRevision != null && page.baseRevision !== prior?.revision) return null;
  if (page.unchanged) return prior ? { ...prior, ...page } : null;
  if (!page.keys || page.messages) return { ...page, key };
  if (!Array.isArray(page.changes)) return null;
  let cache = new Map(prior?.keys?.map((hash, index) => [hash, prior.messages[index]]));
  for (let [index, row] of page.changes) {
    if (!Number.isInteger(index) || index < 0 || index >= page.keys.length || !row) return null;
    cache.set(page.keys[index], row);
  }
  if (page.keys.some(hash => !cache.has(hash))) return null;
  return { ...page, key, messages: page.keys.map(hash => cache.get(hash)) };
}

/**
 * The first frame already includes the visible window. Older rows and tool bodies
 * stay demand-loaded. Only a gap requires a bounded HTTP read of the current page.
 * @param {string} chatId
 * @param {ChatTicket} view
 * @param {{follow: Function, refresh: Function, show: Function, failed: Function, options: {selection?: string, limit: number}}} handlers
 * @returns {Promise<any>}
 */
export function followWindow(chatId, view, { follow, refresh, show, failed, options }) {
  let key = JSON.stringify([chatId, options.selection]);
  let sessionId;
  let current;
  let observed = 0;
  let repairing = false;
  let resolve;
  let reject;
  let ready = new Promise((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });

  function fail(error, invalidated = false) {
    if (!view.isCurrent()) return;
    if (!current) reject(error);
    if (current || invalidated) failed(error, invalidated);
  }

  function apply(page) {
    if (!view.isCurrent() || page.control.lastJournalSeq < current?.control.lastJournalSeq) return;
    if (page.control.sessionId !== sessionId || (page.chatId && page.chatId !== chatId)) {
      fail(new Error('Chat session changed.'), true);
      return;
    }
    show(page);
    current = page;
    resolve(page);
  }

  async function repair() {
    if (repairing) return;
    repairing = true;
    let requested = observed;
    try {
      let page = await refresh();
      if (!view.isCurrent() || page.control.lastJournalSeq <= current?.control.lastJournalSeq) return;
      apply(page);
    } catch (error) {
      fail(error);
    } finally {
      repairing = false;
      if (view.isCurrent() && observed > requested && observed > (current?.control.lastJournalSeq ?? -1)) repair();
    }
  }

  let unsubscribe = follow(chatId, packet => {
    if (!view.isCurrent()) return;
    if (!packet.control || (sessionId && sessionId !== packet.sessionId)) {
      fail(new Error('Chat session changed.'), true);
      return;
    }
    sessionId = packet.sessionId;
    let seq = packet.control.lastJournalSeq;
    if (current && seq < current.control.lastJournalSeq) return;
    observed = Math.max(observed, seq);
    try {
      let page = packet.page && mergeWindowPage({ ...packet.page, control: packet.control }, key, current);
      if (page) apply(page);
      else if (!current || seq > current.control.lastJournalSeq) repair();
    } catch (error) {
      fail(error);
    }
  }, error => fail(error, true), options);
  view.signal.addEventListener('abort', () => {
    unsubscribe();
    reject(view.signal.reason);
  }, { once: true });
  return ready;
}

/**
 * The same request id is used for recovery. Never retry an ambiguous effect with a fresh id.
 * @param {Function} send
 * @param {Record<string, any>} control
 * @param {Record<string, any>} command
 * @returns {Promise<Record<string, any>>}
 */
export async function editHistory(send, control, command) {
  if (!control?.sessionId) throw new Error('Missing session checkpoint.');
  let request = { ...command, sessionId: control.sessionId, expectedSeq: control.lastJournalSeq };
  let response;
  try {
    response = await send(request);
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    response = await send({ chatId: command.chatId, requestId: command.requestId, sessionId: control.sessionId, lookup: true });
  }
  if (!response?.ok || response.sessionId !== control.sessionId || response.requestId !== command.requestId) {
    throw new Error(response?.error ?? 'Unconfirmed history edit.');
  }
  return response;
}
