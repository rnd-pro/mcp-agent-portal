import { configureLocalization } from 'symbiote-ui/locale';

// Names of the chat icon buttons: transcript, composer voice controls, attached context and the chat list toggle.
// The keys are read with tPortal('<key without portal.>'); importing this module adds them to the configured catalogs.
export const CHAT_CONTROL_LOCALE_MESSAGES = Object.freeze({
  en: {
    'portal.chat.scrollToBottom': 'Scroll to bottom',
    'portal.chat.voiceApprove': 'Approve and send',
    'portal.chat.voiceSend': 'Send',
    'portal.chat.wakeListen': 'Wake listening',
    'portal.chat.voiceResponse': 'Voice response',
    'portal.chat.voicePresent': 'Present',
    'portal.chat.voiceCommand': 'Voice command mode',
    'portal.chat.voiceInput': 'Voice input',
    'portal.chat.removeContext': 'Remove from the context',
    'portal.chat.collapseList': 'Collapse the chat list',
    'portal.chat.expandList': 'Expand the chat list',
  },
  ru: {
    'portal.chat.scrollToBottom': 'Прокрутить вниз',
    'portal.chat.voiceApprove': 'Подтвердить и отправить',
    'portal.chat.voiceSend': 'Отправить',
    'portal.chat.wakeListen': 'Ожидание команды запуска',
    'portal.chat.voiceResponse': 'Голосовой ответ',
    'portal.chat.voicePresent': 'Презентация',
    'portal.chat.voiceCommand': 'Режим голосовых команд',
    'portal.chat.voiceInput': 'Голосовой ввод',
    'portal.chat.removeContext': 'Убрать из контекста',
    'portal.chat.collapseList': 'Свернуть список чатов',
    'portal.chat.expandList': 'Развернуть список чатов',
  },
  es: {
    'portal.chat.scrollToBottom': 'Desplazar al final',
    'portal.chat.voiceApprove': 'Aprobar y enviar',
    'portal.chat.voiceSend': 'Enviar',
    'portal.chat.wakeListen': 'Escucha de activación',
    'portal.chat.voiceResponse': 'Respuesta de voz',
    'portal.chat.voicePresent': 'Presentar',
    'portal.chat.voiceCommand': 'Modo de comandos de voz',
    'portal.chat.voiceInput': 'Entrada de voz',
    'portal.chat.removeContext': 'Quitar del contexto',
    'portal.chat.collapseList': 'Contraer la lista de chats',
    'portal.chat.expandList': 'Expandir la lista de chats',
  },
});

configureLocalization({ messages: CHAT_CONTROL_LOCALE_MESSAGES });
