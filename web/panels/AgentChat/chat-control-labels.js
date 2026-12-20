import { tPortal } from '../../common/localization.js';
import '../../common/chat-control-locales.js';

/**
 * Host text for the icon buttons of the chat transcript and composer (symbiote-ui setControlLabels), so they carry
 * a name and a title in the page language.
 * @param {object} parts
 * @param {any} [parts.composer] chat-composer
 * @param {any} [parts.transcript] chat-transcript
 */
export function labelChatControls({ composer, transcript }) {
  composer?.setControlLabels?.({
    voiceApprove: tPortal('chat.voiceApprove'),
    voiceSend: tPortal('chat.voiceSend'),
    wakeListen: tPortal('chat.wakeListen'),
    voiceResponse: tPortal('chat.voiceResponse'),
    voicePresent: tPortal('chat.voicePresent'),
    voiceCommand: tPortal('chat.voiceCommand'),
    voiceInput: tPortal('chat.voiceInput'),
    removeContext: tPortal('chat.removeContext'),
  });
  transcript?.setControlLabels?.({
    scrollBottom: tPortal('chat.scrollToBottom'),
  });
}
