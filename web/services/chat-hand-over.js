// Page-wide, memory-only state that survives a host switch: unsent chat drafts and queued goal messages that
// are being dispatched. A parked panel hands its drafts here; the panel that shows the chat again takes them.
// Keys: project id (null = no project) and chat id (null = the new-chat composer).

/** @typedef {{ inputVal: string, attachedContext: object[] }} ChatDraft */

/**
 * @param {string|null|undefined} projectId
 * @param {string|null|undefined} chatId
 */
function draftKey(projectId, chatId) {
  return `${projectId || ''}\u0000${chatId || ''}`;
}

export function createDraftStore() {
  /** @type {Map<string, ChatDraft>} */
  let drafts = new Map();
  return {
    /**
     * Keeps a draft that has text or attachments; an empty draft replaces nothing.
     * @param {string|null} projectId
     * @param {string|null} chatId
     * @param {ChatDraft} draft
     */
    put(projectId, chatId, draft) {
      let inputVal = String(draft?.inputVal || '');
      let attachedContext = Array.isArray(draft?.attachedContext) ? draft.attachedContext : [];
      if (!inputVal && !attachedContext.length) return;
      drafts.set(draftKey(projectId, chatId), { inputVal, attachedContext });
    },
    /**
     * Reads and removes the draft, so one draft is returned at most once.
     * @returns {ChatDraft|null}
     */
    take(projectId, chatId) {
      let key = draftKey(projectId, chatId);
      let draft = drafts.get(key) ?? null;
      drafts.delete(key);
      return draft;
    },
    /** @param {string|null} projectId @param {string|null} chatId */
    drop(projectId, chatId) {
      drafts.delete(draftKey(projectId, chatId));
    },
    /** @param {string|null} chatId */
    dropChat(chatId) {
      for (let key of [...drafts.keys()]) {
        if (key.endsWith(`\u0000${chatId || ''}`)) drafts.delete(key);
      }
    },
    size() {
      return drafts.size;
    },
  };
}

export function createDispatchSet() {
  /** @type {Set<string>} */
  let dispatching = new Set();
  return {
    /**
     * @param {string} messageId
     * @returns {boolean} false when another dispatch of the same message is already in progress
     */
    begin(messageId) {
      if (!messageId || dispatching.has(messageId)) return false;
      dispatching.add(messageId);
      return true;
    },
    /** @param {string} messageId */
    end(messageId) {
      dispatching.delete(messageId);
    },
    has(messageId) {
      return dispatching.has(messageId);
    },
  };
}

export const draftStore = createDraftStore();
export const queuedDispatch = createDispatchSet();

/**
 * The draft a chat shows when it is opened: the panel's own draft wins over the page store.
 * @param {ChatDraft|null|undefined} own
 * @param {ChatDraft|null|undefined} stored
 * @returns {ChatDraft|null}
 */
export function chooseDraft(own, stored) {
  return own ?? stored ?? null;
}

/**
 * What a parking panel keeps for its chat. Composer text that is still the text of the captured send is not kept:
 * the send returns it on failure.
 * @param {ChatDraft} composer
 * @param {{ inputVal: string, attachedContext: object[] } | null} capture
 * @returns {ChatDraft|null}
 */
export function parkedComposerDraft(composer, capture) {
  if (capture && composer.inputVal === capture.inputVal && composer.attachedContext === capture.attachedContext) return null;
  return composer;
}

/**
 * @param {ChatDraft} first
 * @param {ChatDraft|null|undefined} second
 * @returns {ChatDraft}
 */
export function mergeDrafts(first, second) {
  if (!second) return first;
  return {
    inputVal: [first.inputVal, second.inputVal].filter(Boolean).join('\n'),
    attachedContext: [...first.attachedContext, ...second.attachedContext],
  };
}

/**
 * Takes the stored new-chat draft once. It goes back to the store when the composer already has content.
 * @param {ReturnType<typeof createDraftStore>} store
 * @param {string|null} projectId
 * @param {boolean} composerEmpty
 * @returns {ChatDraft|null}
 */
export function takeNewChatDraft(store, projectId, composerEmpty) {
  let draft = store.take(projectId, null);
  if (!draft) return null;
  if (composerEmpty) return draft;
  store.put(projectId, null, draft);
  return null;
}

/**
 * @typedef {{ projectId: string|null, chatId: string|null, settled: boolean }} HandOverTicket
 * @typedef {{ type: 'accepted' }
 *   | { type: 'failed', saved: false, inputVal: string, attachedContext: object[], notice: HandOverNotice }
 *   | { type: 'failed', saved: true, notice: HandOverNotice }} HandOverOutcome
 * @typedef {{ key: string, error: Error, retry: boolean, reason: string }} HandOverNotice
 */

/**
 * Sends that a parked panel handed over and that are still in progress. A send is registered when its panel is
 * parked and settled exactly once: accepted by the server, or failed (with its text only when nothing was saved).
 * Outcomes wait here until the chat that owns the key shows them; each outcome is taken once.
 */
export function createHandOverRegister() {
  /** @type {Map<string, Set<HandOverTicket>>} */
  let sends = new Map();
  /** @type {Map<string, HandOverOutcome[]>} */
  let outcomes = new Map();
  let events = new EventTarget();
  /**
   * @param {HandOverTicket} ticket
   * @returns {string}
   */
  let keyOf = (ticket) => draftKey(ticket.projectId, ticket.chatId);
  /**
   * @param {string} key
   * @param {HandOverTicket} ticket
   */
  let unregister = (key, ticket) => {
    let set = sends.get(key);
    if (!set) return;
    set.delete(ticket);
    if (!set.size) sends.delete(key);
  };
  return {
    /**
     * @param {string|null} projectId
     * @param {string|null} chatId null until the send has created its chat
     * @returns {HandOverTicket}
     */
    begin(projectId, chatId) {
      let ticket = { projectId: projectId ?? null, chatId: chatId ?? null, settled: false };
      let key = keyOf(ticket);
      if (!sends.has(key)) sends.set(key, new Set());
      sends.get(key).add(ticket);
      return ticket;
    },
    /**
     * @param {HandOverTicket} ticket
     * @param {string} chatId
     */
    rekey(ticket, chatId) {
      if (ticket.settled) return;
      unregister(keyOf(ticket), ticket);
      ticket.chatId = chatId;
      let key = keyOf(ticket);
      if (!sends.has(key)) sends.set(key, new Set());
      sends.get(key).add(ticket);
    },
    /**
     * @param {string|null} projectId
     * @param {string|null} chatId
     */
    isActive(projectId, chatId) {
      return (sends.get(draftKey(projectId, chatId))?.size ?? 0) > 0;
    },
    /**
     * @param {HandOverTicket} ticket
     * @param {HandOverOutcome} outcome
     */
    settle(ticket, outcome) {
      if (ticket.settled) return;
      ticket.settled = true;
      let key = keyOf(ticket);
      unregister(key, ticket);
      if (!outcomes.has(key)) outcomes.set(key, []);
      outcomes.get(key).push(outcome);
      let reload = outcome.type === 'accepted' || outcome.saved === true;
      events.dispatchEvent(new CustomEvent('settled', { detail: { projectId: ticket.projectId, chatId: ticket.chatId, reload } }));
    },
    /**
     * Takes the outcomes that the selector picks; the others stay for a later take.
     * @param {string|null} projectId
     * @param {string|null} chatId
     * @param {(outcome: HandOverOutcome) => boolean} [select]
     * @returns {HandOverOutcome[]}
     */
    takeOutcomes(projectId, chatId, select = () => true) {
      let key = draftKey(projectId, chatId);
      let list = outcomes.get(key) ?? [];
      let taken = list.filter(select);
      let kept = list.filter(outcome => !select(outcome));
      if (kept.length) outcomes.set(key, kept);
      else outcomes.delete(key);
      return taken;
    },
    /**
     * @param {(event: CustomEvent<{ projectId: string|null, chatId: string|null, reload: boolean }>) => void} listener
     * @param {{ signal?: AbortSignal }} [options]
     */
    onSettled(listener, options) {
      events.addEventListener('settled', listener, options);
    },
  };
}

/**
 * Chats whose run was running when their panel was parked. The id is taken once, when the chat is loaded again.
 */
export function createRunningAtParkSet() {
  /** @type {Set<string>} */
  let ids = new Set();
  return {
    /** @param {string|null} chatId */
    mark(chatId) {
      if (chatId) ids.add(chatId);
    },
    /** @param {string} chatId @returns {boolean} */
    take(chatId) {
      return ids.delete(chatId);
    },
  };
}

export const handOver = createHandOverRegister();
export const runningAtPark = createRunningAtParkSet();

/**
 * A send that created its chat owns that chat while the panel still shows it. The chat was opened early by the
 * sidebar, so the open chat is the created one, not a different chat or project.
 * @param {{ parked: boolean, torn: boolean, projectSame: boolean, openedChatId: string|null, createdChatId: string }} input
 * @returns {boolean}
 */
export function ownsCreatedChat({ parked, torn, projectSame, openedChatId, createdChatId }) {
  if (parked) return true;
  return !torn && projectSame && Boolean(createdChatId) && openedChatId === createdChatId;
}

/**
 * Whether a failed send shows its notice. A send that was saved and lost its socket may still be running or
 * answered on the server; Retry would then send it twice, so the notice is shown only when neither holds.
 * @param {{ reason: string, running: boolean, answered: boolean }} input
 * @returns {boolean}
 */
export function showsSendFailure({ reason, running, answered }) {
  if (reason !== 'connection' && reason !== 'timeout') return true;
  return !(running || answered);
}

/**
 * The composer may be taken back by the send only when it is empty; typed text is never overwritten.
 * @param {{ inputVal: string, attachedContext: object[] }} composer
 * @returns {boolean}
 */
export function composerAcceptsSend(composer) {
  return !composer.inputVal && !composer.attachedContext?.length;
}
