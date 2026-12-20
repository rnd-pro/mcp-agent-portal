// Chat icon buttons and the goal status title. Before: the transcript and composer buttons kept library English
// titles (Scroll to bottom, Voice input ...) in ru and es, the chat list toggle and the context remove button had no
// name, and a long goal title was cut with an ellipsis without a title to read it in full.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#dashboard'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

customElements.define('chat-sidebar', class extends HTMLElement {});
customElements.define('chat-workspace', class extends HTMLElement {});

const { configurePortalLocalization } = await import('../../web/common/localization.js');
const { CHAT_CONTROL_LOCALE_MESSAGES } = await import('../../web/common/chat-control-locales.js');
const { labelChatControls } = await import('../../web/panels/AgentChat/chat-control-labels.js');
const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');

/**
 * @param {string} mode
 */
function useLocale(mode) {
  configurePortalLocalization({
    settings: {
      localization: {
        mode,
      },
    },
    storage: {
      getItem: () => null,
    },
    document,
  });
}

describe('chat control names', () => {
  it('keeps the same keys in en, ru and es', () => {
    let english = Object.keys(CHAT_CONTROL_LOCALE_MESSAGES.en).sort();
    for (let locale of [
      'ru',
      'es',
    ]) {
      assert.deepEqual(Object.keys(CHAT_CONTROL_LOCALE_MESSAGES[locale]).sort(), english, locale);
    }
  });

  it('gives the composer and transcript buttons their names in the page language', () => {
    useLocale('ru');
    let composerLabels = null;
    let transcriptLabels = null;
    labelChatControls({
      composer: {
        setControlLabels: (labels) => {
          composerLabels = labels;
        },
      },
      transcript: {
        setControlLabels: (labels) => {
          transcriptLabels = labels;
        },
      },
    });
    assert.equal(transcriptLabels.scrollBottom, 'Прокрутить вниз');
    assert.equal(composerLabels.voiceInput, 'Голосовой ввод');
    assert.equal(composerLabels.voiceApprove, 'Подтвердить и отправить');
    assert.equal(composerLabels.removeContext, 'Убрать из контекста');
    for (let [key, label] of Object.entries(composerLabels)) {
      assert.ok(label && !label.startsWith('portal.'), `${key} resolves`);
    }
    useLocale('en');
  });

  it('keeps a cut goal title readable through its title attribute', () => {
    let goalStatusTitle = document.createElement('span');
    let goalStatus = document.createElement('div');
    let chat = {
      $: {
        activeGoal: {
          id: 'goal-1',
          status: 'active',
          title: 'Payment form with saved cards and validation messages',
        },
      },
      ref: {
        goalStatus,
        goalStatusTitle,
      },
      _isGoalIntentActive: () => false,
      _isOrchestratorChat: () => false,
      _orchestratorView: () => 'active',
      _goalStatusLabel: (status) => status,
      _goalQueueMode: () => 'after',
      _syncGoalWorkflowDom: () => {},
      _queueOverlayStackSync: () => {},
    };
    AgentChat.prototype._syncGoalStatusDom.call(chat);
    assert.equal(goalStatusTitle.textContent, 'Payment form with saved cards and validation messages');
    assert.equal(goalStatusTitle.getAttribute('title'), 'Payment form with saved cards and validation messages');
  });
});
