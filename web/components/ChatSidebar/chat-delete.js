import { updateParams } from 'symbiote-ui/layout';
import { uiConfirm } from 'symbiote-ui/ui/helpers';
import { ToastRegion } from 'symbiote-ui/ui/display';
import { state as dashState, emit as dashEmit } from '../../dashboard-state.js';
import { postJson } from '../../common/http.js';
import { tPortal } from '../../common/localization.js';
import '../../common/async-feedback-locales.js';

/** @type {Set<string>} */
let deletingIds = new Set();

/**
 * @param {string} message
 */
function showDeleteError(message) {
  ToastRegion.show({
    variant: 'error',
    message,
    dismissLabel: tPortal('text.close'),
  });
}

/**
 * Deletes a chat of the sidebar or the chat list after the user confirmed it in the app dialog. The chat stays
 * listed and selected until the server confirmed the delete; a failure shows the server's text. A second request
 * for a chat whose dialog or delete is pending does nothing, so a double click opens one dialog.
 * @param {{ id?: string, name?: string }} chat
 * @returns {Promise<boolean>} true once the server deleted the chat
 */
export async function deleteChatAfterConfirm({ id, name }) {
  if (!id || deletingIds.has(id)) return false;
  deletingIds.add(id);
  try {
    if (!(await uiConfirm(tPortal('text.deleteNamedChatConfirm', { name: name || id })))) return false;
    await postJson('/api/chats/delete', { id });
  } catch (error) {
    showDeleteError(tPortal('chat.deleteFailed', { error: error.message }));
    return false;
  } finally {
    deletingIds.delete(id);
  }
  dashEmit('chat-deleted', { id });
  if (dashState.activeChatId === id) {
    dashState.activeChatId = null;
    updateParams({ chat: null });
    dashEmit('active-chat-changed', { id: null });
  }
  return true;
}
