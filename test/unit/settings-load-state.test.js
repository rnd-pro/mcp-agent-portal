// Settings first load and single-control saves (P8): the form stays locked until the stored settings loaded, a
// failed load says why and offers Retry, and a failed language or LAN save puts the stored value back.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#settings'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};

const { SettingsPanel } = await import('../../web/panels/SettingsPanel/SettingsPanel.js');
const { tPortal } = await import('../../web/common/localization.js');
const { createSettingsLoadState } = await import('../../web/panels/SettingsPanel/settings-load.js');

const realFetch = globalThis.fetch;
let panels = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  for (let panel of panels) panel._settingsLoad?.dispose();
  panels = [];
});

/** A server whose answers the test releases by hand. */
function createServer() {
  let requests = [];
  globalThis.fetch = (url, init = {}) => new Promise((resolve) => {
    requests.push({
      url,
      method: init.method || 'GET',
      answer(status, body) {
        resolve({
          ok: status < 400,
          status,
          json: async () => body,
          text: async () => JSON.stringify(body),
        });
      },
    });
  });
  return {
    requests,
    async next() {
      for (let attempt = 0; attempt < 100 && !requests.length; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return requests.shift();
    },
  };
}

function element(tag, attributes = {}) {
  let node = document.createElement(tag);
  for (let [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

/** The panel's settings logic on plain elements: the cards hold the inputs the template puts there. */
function createPanel() {
  let panel = new SettingsPanel();
  panels.push(panel);
  let voiceCard = element('div');
  let agentPortalCard = element('div');
  let ref = {
    languageCard: element('div'),
    voiceCard,
    networkCard: element('div'),
    integrationsCard: element('div'),
    agentPortalCard,
    // linkedom's select has a read-only value; an input stands in for it.
    localeModeInput: element('input'),
    lanAccessInput: element('input', { type: 'checkbox' }),
    telegramTokenInput: element('input'),
    telegramChatIdInput: element('input'),
    saveSettingsBtn: element('button'),
    loadNotice: element('div', { hidden: '' }),
    loadNoticeText: element('span'),
    loadRetryBtn: element('button'),
    languageStatus: element('div'),
    restartStatus: element('div'),
    networkStatus: element('div'),
    networkLinks: element('div'),
  };
  for (let name of ['SendCommand', 'WakeCommand', 'CancelCommand', 'DeleteCommand', 'OffCommand']) {
    for (let lang of ['En', 'Ru', 'Es']) {
      ref[`voice${name}${lang}Input`] = voiceCard.appendChild(element('input'));
    }
  }
  for (let name of ['teamMemoryRoot', 'openLibraryPath', 'teamLibraryRepo', 'teamLibraryBranch']) {
    ref[`${name}Input`] = agentPortalCard.appendChild(element('input'));
  }
  ref.proposalRecordingInput = agentPortalCard.appendChild(element('input', { type: 'checkbox' }));
  ref.proposalRowsInput = agentPortalCard.appendChild(element('input', { type: 'checkbox' }));
  Object.defineProperty(panel, 'ref', { value: ref });
  panel._renderLocaleModeOptions = (mode) => { ref.localeModeInput.value = mode; };
  return { panel, ref };
}

/** Wires the load state as renderCallback does, without the panel's other start-up requests. */
function wireLoad(panel, ref) {
  panel._settingsLoad = createSettingsLoadState({
    controls: () => panel._settingsControls(),
    cards: () => [ref.languageCard, ref.voiceCard, ref.networkCard, ref.integrationsCard, ref.agentPortalCard],
    notice: ref.loadNotice,
    noticeText: ref.loadNoticeText,
    retry: ref.loadRetryBtn,
  });
}

const STORED = {
  localization: {
    mode: 'en',
  },
  agentPortal: {
    networkAccess: {
      lanEnabled: false,
    },
  },
};

describe('Settings first load (P8)', () => {
  it('keeps the form locked and busy until the stored settings arrived', async () => {
    let server = createServer();
    let { panel, ref } = createPanel();
    wireLoad(panel, ref);

    let loading = panel.fetchSettings();
    let request = await server.next();
    let controls = panel._settingsControls();
    assert.equal(controls.length, 26);
    assert.ok(controls.every((control) => control.disabled), 'every settings control is disabled while loading');
    assert.equal(ref.integrationsCard.getAttribute('aria-busy'), 'true');

    request.answer(200, {
      ...STORED,
      telegramChatId: '-100',
    });
    await loading;
    assert.ok(controls.every((control) => !control.disabled));
    assert.equal(ref.integrationsCard.getAttribute('aria-busy'), 'false');
    assert.equal(ref.telegramChatIdInput.value, '-100');
    assert.equal(ref.loadNotice.hidden, true);
  });

  it('shows a failed load with the server text and Retry, keeps the fields locked, and recovers on Retry', async () => {
    let server = createServer();
    let { panel, ref } = createPanel();
    wireLoad(panel, ref);

    let loading = panel.fetchSettings();
    (await server.next()).answer(500, { error: 'settings file unreadable' });
    await loading;
    assert.equal(ref.loadNotice.hidden, false);
    assert.equal(ref.loadNotice.getAttribute('variant'), 'error');
    assert.match(ref.loadNoticeText.textContent, /settings file unreadable/);
    assert.ok(ref.loadNoticeText.textContent.startsWith(tPortal('settings.loadFailed')));
    assert.equal(ref.loadRetryBtn.hidden, false);
    assert.equal(ref.saveSettingsBtn.disabled, true, 'Save cannot overwrite stored settings with blank fields');
    assert.equal(ref.integrationsCard.getAttribute('aria-busy'), 'false');

    let retry = panel.fetchSettings();
    (await server.next()).answer(200, STORED);
    await retry;
    assert.equal(ref.loadNotice.hidden, true, ref.loadNoticeText.textContent);
    assert.equal(ref.saveSettingsBtn.disabled, false);
  });
});

describe('Settings of the improvement proposals trial', () => {
  it('stores the tracker rows switch apart from the recording and keeps the other row settings', () => {
    let { panel, ref } = createPanel();
    panel._settings = {
      agentPortal: {
        improvementProposals: {
          trackerRows: {
            enabled: true,
            statuses: {
              idle: 'Rejected',
            },
          },
        },
      },
    };
    panel._applyAgentPortalSettings(panel._settings.agentPortal);
    assert.deepEqual([ref.proposalRowsInput.checked, ref.proposalRecordingInput.checked], [true, false]);
    ref.proposalRowsInput.checked = false;
    assert.deepEqual(panel._readAgentPortalSettings().improvementProposals, {
      recording: false,
      trackerRows: {
        enabled: false,
        statuses: {
          idle: 'Rejected',
        },
      },
    });
  });

  it('shows the trial as off until it is stored as on, and saves the choice', () => {
    let { panel, ref } = createPanel();
    panel._applyAgentPortalSettings({});
    assert.equal(ref.proposalRecordingInput.checked, false);
    assert.equal(panel._readAgentPortalSettings().improvementProposals.recording, false);
    panel._applyAgentPortalSettings({
      improvementProposals: {
        recording: true,
      },
    });
    assert.equal(ref.proposalRecordingInput.checked, true);
    assert.equal(panel._readAgentPortalSettings().improvementProposals.recording, true);
  });
});

describe('Settings single-control saves (P8)', () => {
  it('disables the language select while saving and puts the stored language back when the save failed', async () => {
    let server = createServer();
    let { panel, ref } = createPanel();
    panel._settings = STORED;
    ref.localeModeInput.value = 'es';

    let saving = panel.saveLocalizationSettings();
    let post = await server.next();
    assert.equal(ref.localeModeInput.disabled, true);
    post.answer(500, { error: 'disk full' });
    await saving;
    assert.equal(ref.localeModeInput.value, 'en');
    assert.equal(ref.localeModeInput.disabled, false);
    assert.match(ref.languageStatus.textContent, /disk full/);
  });

  it('disables the LAN switch while saving and puts the stored value back when the save failed', async () => {
    let server = createServer();
    let { panel, ref } = createPanel();
    panel._settings = STORED;
    ref.lanAccessInput.checked = true;

    let saving = panel.saveNetworkAccessSettings();
    let post = await server.next();
    assert.equal(ref.lanAccessInput.disabled, true);
    post.answer(500, { error: 'disk full' });
    await saving;
    assert.equal(ref.lanAccessInput.checked, false);
    assert.equal(ref.lanAccessInput.disabled, false);
    assert.match(ref.restartStatus.textContent, /disk full/);
  });
});
