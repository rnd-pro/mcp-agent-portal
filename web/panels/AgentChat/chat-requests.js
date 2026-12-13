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
