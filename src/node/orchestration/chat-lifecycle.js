// Chat lifecycle: visibility, archiving and restoring, independent of the model context and of how much
// history the UI loads. A subagent chat (executor, consultant, auditor) belongs to one task: it is shown
// while the task is active, archived after the task's FINAL closure and kept in Recent for 24 hours. An
// executor that finished, a wait for audit, a pause and a wait for the owner are not closure. A reopened
// task brings its chats back. Archiving only marks the chat; its history is never deleted.

export const RECENT_WINDOW_MS = 24 * 60 * 60_000;

/**
 * @typedef {'active'|'recent'|'archived'} ChatVisibility
 */

/**
 * Where a chat shows in the sidebar.
 * @param {{archivedAt?: number|null}} chat
 * @param {number} now
 * @returns {ChatVisibility}
 */
export function chatVisibility(chat, now) {
  if (!chat?.archivedAt) return 'active';
  return now - chat.archivedAt < RECENT_WINDOW_MS ? 'recent' : 'archived';
}

/**
 * Agent state for the UI. A waiting agent always names the reason and the object it waits for.
 * @param {object} input
 * @param {boolean} [input.running] a turn is executing
 * @param {boolean} [input.needsOwner] an owner reply is required
 * @param {boolean} [input.paused]
 * @param {boolean} [input.done] the result is handed over
 * @param {{reason: string, waitingFor?: string[]}|null} [input.waiting]
 * @param {string|null} [input.operation] the concrete current action
 * @returns {{state: 'working'|'waiting'|'needs_decision'|'paused'|'done'|'idle', reason?: string, waitingFor?: string[], operation?: string|null}}
 */
export function agentState({ running = false, needsOwner = false, paused = false, done = false, waiting = null, operation = null }) {
  if (needsOwner) return { state: 'needs_decision', reason: 'Owner reply required' };
  if (paused) return { state: 'paused' };
  if (running) return { state: 'working', operation };
  if (waiting) return { state: 'waiting', reason: waiting.reason, waitingFor: waiting.waitingFor ?? [] };
  if (done) return { state: 'done' };
  return { state: 'idle' };
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {() => number} [options.now]
 * @param {string} [options.source]
 */
export function createChatLifecycle({ stateGraph, now = () => Date.now(), source = 'chat-lifecycle' }) {
  function chatsOfCard(card, index) {
    if (index) return index.get(card.id) ?? [];
    return stateGraph.listChats().filter(chat => chat.workItemKey === card.id
      || (chat.parentChatId && chat.id === card.entityRefs?.chatId));
  }

  function mark(chat, patch) {
    stateGraph.merge(`chats/${chat.id}`, patch, source);
  }

  /**
   * Bring a card's subagent chats in line with its state: archive them once the card is finally closed,
   * restore them when it is active again. Orchestrator chats are never touched here.
   * @param {object} card
   * @param {boolean} closed final closure (a done or rejected terminal column)
   * @returns {{archived: string[], restored: string[]}}
   */
  function syncCard(card, closed, index = null) {
    let archived = [];
    let restored = [];
    for (let chat of chatsOfCard(card, index)) {
      if (!chat.parentChatId) continue;
      if (closed && !chat.archivedAt) {
        mark(chat, { archivedAt: now(), archiveReason: 'task_closed' });
        archived.push(chat.id);
      } else if (!closed && chat.archivedAt && chat.archiveReason === 'task_closed') {
        mark(chat, { archivedAt: null, archiveReason: null });
        restored.push(chat.id);
      }
    }
    return { archived, restored };
  }

  /**
   * Archive a project orchestrator chat with its project, or restore it.
   * @param {string} chatId
   * @param {boolean} archived
   */
  function setProjectArchived(chatId, archived) {
    let chat = stateGraph.getChat(chatId);
    if (!chat) return false;
    let metadata = stateGraph.get(`chats/${chatId}`);
    if (metadata?.archivedAt && metadata.archiveReason !== 'project_archived') return false;
    if (Boolean(metadata?.archivedAt) === archived) return false;
    mark(chat, archived
      ? { archivedAt: now(), archiveReason: 'project_archived' }
      : { archivedAt: null, archiveReason: null });
    return true;
  }

  return {
    syncCard,
    setProjectArchived,
    visibility: chat => chatVisibility(chat, now()),
  };
}
